import { randomUUID, createHash } from 'node:crypto'
import type { ClickHouseClient } from '../db/client.ts'
import { normalizeAddress } from './addressIdentity.ts'
import { foreignMemberRef, isForeignMember, parseForeignAddress } from './foreignAddress.ts'
import { UserDataError, profileForAccount } from './userProfileService.ts'
import { accountIcon } from './omniwatchIdentity.ts'
// explorerService.ts does not import this module (checked: no import cycle),
// so this stays a direct import rather than an init-time injected function.
import { resolveDisplayAccountId } from './explorerService.ts'
// tagService's in-memory system-tag index — the reverse direction of the same
// deliberate boundary: explorerService.ts never reads this module's maps
// directly (see its "User-tag aggregate view" comment), so the accounts
// directory's per-viewer fold is resolved HERE and handed to explorerService
// as plain data (directoryFoldFor's return value), not by explorerService
// reaching back in. tagForAccount is an O(1) in-memory lookup — no ClickHouse
// round trip — so walking a viewer's whole tag membership against it costs
// nothing beyond the Map/Set work already living in this file.
import { tagForAccount } from './tagService.ts'

// User tag lists: named collections of tags, each tag holding member
// accounts and, by a prefixed id (foreignAddress.ts), addresses on Solana and
// Sui. Owned by one account; shareable by invite or publicly; prioritized per
// viewer. The api process is the single writer —
// these maps ARE the model, ClickHouse is their durability. Every mutation
// updates memory first, then persists; every row uses the ReplacingMergeTree
// soft-delete idiom (insert with deleted=1 to remove).

// `members` stays a Set for O(1) has/add/delete (the one-tag-per-account-per-
// list move check does this on every write); `order` is the same
// membership as a display-ordered array, the only field a drag/keyboard
// reorder actually changes. `nextPosition` is a monotonic per-tag counter
// (never rewound by a removal — see setTagMembers) so an appended member
// always sorts after every row already persisted, exactly like
// userProfileService's avatarCounter avoids reissuing a stale version.
export interface UserTagDef { tagId: string; name: string; color: string; icon: string; note: string; members: Set<string>; order: string[]; nextPosition: number }
export interface UserList {
  listId: string; owner: string; name: string; note: string
  visibility: 'private' | 'public'; isPersonal: boolean
  tags: Map<string, UserTagDef>
  memberTag: Map<string, string>
}
export interface ListSummary {
  listId: string; name: string; note: string; visibility: 'private' | 'public'; isPersonal: boolean
  ownerAccountId: string; tagCount: number; accountCount: number; subscriberCount: number
}

// Every membership is held in memory and reloaded at boot, so the totals are
// capped as well as the per-list sizes: one account's lists together hold at
// most `membersPerAccount` tagged accounts, and all accounts together at most
// `membersTotal`, a safety ceiling that keeps the process's memory bounded
// however many accounts fill their own allowance. The caps only refuse new
// additions; a load always keeps every stored membership.
export const LIMITS = {
  listsPerUser: 50, tagsPerList: 5_000, membersPerTag: 2_000, membersPerList: 20_000,
  membersPerAccount: 20_000, membersTotal: 1_000_000,
  subscriptionsPerUser: 200, nameLen: 48, noteLen: 280,
} as const

interface Subscription { status: 'invited' | 'active' | 'declined'; origin: 'invite' | 'public' }

export const SYSTEM_LIST_ID = 'system'

let client: ClickHouseClient
const lists = new Map<string, UserList>()
const byOwner = new Map<string, Set<string>>()
const subsByList = new Map<string, Map<string, Subscription>>()   // listId -> account -> sub
const subsByAccount = new Map<string, Set<string>>()                 // account -> listIds (any status)
const orderByAccount = new Map<string, string[]>()                   // raw stored arrays; resolution happens in listOrderFor

// Bumped by bumpMutation() below, itself called from every write path that
// could change a viewer's directoryFoldFor() result (membership, tag
// presentation, list/order/subscription changes) — this file's own writes
// all funnel through one of a handful of low-level persistence calls
// (persistList, persistTag, persistMembers, setSub, setListOrder's insert),
// so bumping there catches every mutating export without instrumenting each
// one. directoryFoldFor memoizes per viewer against this counter: recomputing
// it is an O(candidates log candidates) sort-and-hash pass (see
// directoryFoldFingerprint) on top of the priority walk, so a viewer idling
// on /accounts and polling every 60s must not pay that on every single poll.
let mutationCounter = 0
function bumpMutation(): void { mutationCounter++ }
const foldCache = new Map<string, { atMutation: number; fold: DirectoryFold | null }>()

export function initUserListService(c: ClickHouseClient): void {
  client = c; lists.clear(); byOwner.clear(); subsByList.clear(); subsByAccount.clear(); orderByAccount.clear()
  mutationCounter = 0; foldCache.clear()
  activeEdits = 0; editsDone = null; reloading = null
}

// Edits and a reload exclude each other. An edit changes memory first and
// writes its rows after, in several inserts, so a reload that read between
// them would put back the state before the edit. A reload therefore waits for
// the edits under way, and an edit that arrives during one waits for it. Every
// exported function that writes runs its whole body through `edit`; none of
// them calls another, since the inner one would wait for a reload that waits
// for the outer.
let activeEdits = 0
let editsDone: (() => void) | null = null
let reloading: Promise<unknown> | null = null

async function edit<T>(run: () => Promise<T>): Promise<T> {
  while (reloading) await reloading.catch(() => {})
  activeEdits++
  try {
    return await run()
  } finally {
    if (--activeEdits === 0) editsDone?.()
  }
}

export interface UserListCounts { lists: number; tags: number; members: number }

// Takes in rows written to the user list tables by something other than this
// process, without a restart (server.ts runs it on SIGHUP). Requests keep
// reading the old lists until the new ones are complete, and a failed read
// leaves the old ones in place. A call during a reload waits and reads again,
// since the rows it is about may be newer than the read under way.
export async function reloadUserLists(): Promise<UserListCounts> {
  while (reloading) await reloading.catch(() => {})
  const run = (async () => {
    if (activeEdits) await new Promise<void>(resolve => { editsDone = resolve })
    editsDone = null
    await loadUserLists()
    let tags = 0
    for (const list of lists.values()) tags += list.tags.size
    return { lists: lists.size, tags, members: totalMembershipCount() }
  })()
  reloading = run
  try {
    return await run
  } finally {
    reloading = null
  }
}

// AGENTS.md's idempotent-schema rule: `CREATE TABLE IF NOT EXISTS` never
// re-runs the declaration in `clickhouse/schema/004_user.sql` against a
// database that already has the table, so a column added to that
// declaration (here: `position`) needs its own guard to reach a database
// created before the column existed. `ADD COLUMN IF NOT EXISTS` is
// metadata-only on MergeTree (instant regardless of table size) and old
// parts read the missing column as its `DEFAULT 0`, so this is safe and
// cheap to run unconditionally on every start — called once from the
// server bootstrap, before loadUserLists() first SELECTs `position`.
export async function ensureTagMemberPositionColumn(c: ClickHouseClient): Promise<void> {
  await c.command({ query: `ALTER TABLE price_data.user_tag_members ADD COLUMN IF NOT EXISTS position UInt32 DEFAULT 0` })
}

export async function loadUserLists(): Promise<void> {
  const [listRes, tagRes, memberRes, subRes, orderRes] = [
    await client.query({ query: `SELECT list_id, owner_account_id, name, note, visibility, is_personal FROM price_data.user_lists FINAL WHERE deleted = 0`, format: 'JSONEachRow' }),
    await client.query({ query: `SELECT list_id, tag_id, name, color, icon, note FROM price_data.user_tags FINAL WHERE deleted = 0`, format: 'JSONEachRow' }),
    await client.query({ query: `SELECT list_id, tag_id, account_id, position FROM price_data.user_tag_members FINAL WHERE deleted = 0 ORDER BY list_id, tag_id, position, account_id`, format: 'JSONEachRow' }),
    await client.query({ query: `SELECT list_id, account_id, status, origin FROM price_data.user_list_subscriptions FINAL WHERE deleted = 0`, format: 'JSONEachRow' }),
    await client.query({ query: `SELECT account_id, list_ids FROM price_data.user_list_order FINAL WHERE deleted = 0`, format: 'JSONEachRow' }),
  ]
  const listRows = await listRes.json<{ list_id: string; owner_account_id: string; name: string; note: string; visibility: string; is_personal: number }>()
  const tagRows = await tagRes.json<{ list_id: string; tag_id: string; name: string; color: string; icon: string; note: string }>()
  const membershipRows = await memberRes.json<{ list_id: string; tag_id: string; account_id: string; position: number }>()
  const subRows = await subRes.json<{ list_id: string; account_id: string; status: string; origin: string }>()
  const orderRows = await orderRes.json<{ account_id: string; list_ids: string[] }>()

  // Nothing below waits, so no request sees the lists half filled.
  lists.clear(); byOwner.clear(); subsByList.clear(); subsByAccount.clear(); orderByAccount.clear()
  bumpMutation()
  for (const r of listRows) {
    const list: UserList = {
      listId: r.list_id, owner: r.owner_account_id, name: r.name, note: r.note ?? '',
      visibility: r.visibility === 'public' ? 'public' : 'private', isPersonal: r.is_personal === 1,
      tags: new Map(), memberTag: new Map(),
    }
    lists.set(list.listId, list)
    if (!byOwner.has(list.owner)) byOwner.set(list.owner, new Set())
    byOwner.get(list.owner)!.add(list.listId)
  }
  for (const r of tagRows) {
    lists.get(r.list_id)?.tags.set(r.tag_id, { tagId: r.tag_id, name: r.name, color: r.color ?? '', icon: r.icon ?? '', note: r.note ?? '', members: new Set(), order: [], nextPosition: 0 })
  }
  // The SQL ORDER BY above already sorts by position, but a re-sort here
  // costs nothing at this table's size and keeps correctness independent of
  // the query text — every row a pre-migration deployment left at the
  // column's DEFAULT 0 still comes out in a deterministic (tag, account)
  // order rather than whatever order ClickHouse happened to return them in.
  const memberRows = [...membershipRows]
    .sort((a, b) => a.list_id.localeCompare(b.list_id) || a.tag_id.localeCompare(b.tag_id) || Number(a.position) - Number(b.position) || a.account_id.localeCompare(b.account_id))
  const maxPositionByTag = new Map<UserTagDef, number>()
  for (const r of memberRows) {
    const list = lists.get(r.list_id)
    const tag = list?.tags.get(r.tag_id)
    if (!list || !tag) continue
    tag.members.add(r.account_id)
    tag.order.push(r.account_id)
    list.memberTag.set(r.account_id, r.tag_id)
    maxPositionByTag.set(tag, Math.max(maxPositionByTag.get(tag) ?? -1, Number(r.position)))
  }
  for (const [tag, maxPosition] of maxPositionByTag) tag.nextPosition = maxPosition + 1
  for (const r of subRows) {
    if (!lists.has(r.list_id)) continue
    setSub(r.list_id, r.account_id, { status: r.status as Subscription['status'], origin: r.origin as Subscription['origin'] }, false)
  }
  for (const r of orderRows) orderByAccount.set(r.account_id, r.list_ids)
}

export function getList(listId: string): UserList | null { return lists.get(listId) ?? null }
export function ownedListsFor(owner: string): ListSummary[] {
  return [...(byOwner.get(owner) ?? [])].map(id => listSummary(lists.get(id)!))
}
export function listSummary(list: UserList): ListSummary {
  return {
    listId: list.listId, name: list.name, note: list.note, visibility: list.visibility, isPersonal: list.isPersonal,
    ownerAccountId: list.owner, tagCount: list.tags.size, accountCount: list.memberTag.size,
    subscriberCount: subscriberCountFor(list.listId),
  }
}
async function setSub(listId: string, account: string, sub: Subscription | null, persist = true): Promise<void> {
  if (sub) {
    if (!subsByList.has(listId)) subsByList.set(listId, new Map())
    subsByList.get(listId)!.set(account, sub)
    if (!subsByAccount.has(account)) subsByAccount.set(account, new Set())
    subsByAccount.get(account)!.add(listId)
  } else {
    subsByList.get(listId)?.delete(account)
    subsByAccount.get(account)?.delete(listId)
  }
  if (!persist) return
  bumpMutation()
  await client.insert({
    table: 'price_data.user_list_subscriptions',
    values: [{ list_id: listId, account_id: account, status: sub?.status ?? 'active', origin: sub?.origin ?? 'public', deleted: sub ? 0 : 1 }],
    format: 'JSONEachRow',
  })
}

function subscriberCountFor(listId: string): number {
  let n = 0
  for (const s of subsByList.get(listId)?.values() ?? []) if (s.status === 'active') n++
  return n
}

// Owner-only view of a list's subscription state (Subscribers tab): every
// account with a live invite or an active subscription, in the order they were
// first shared with. 'declined' is filtered defensively for Subscription's full
// status union — in practice respondToInvite(..., false) deletes the entry via
// setSub(..., null) rather than ever persisting 'declined', so this never
// actually sees one today, but a future caller that DID record a declined
// status rather than deleting it must not leak it here.
export function sharesFor(listId: string): { accountId: string; status: 'invited' | 'active' }[] {
  const out: { accountId: string; status: 'invited' | 'active' }[] = []
  for (const [account, sub] of subsByList.get(listId) ?? []) {
    if (sub.status === 'declined') continue
    out.push({ accountId: account, status: sub.status })
  }
  return out
}

function checkText(value: string, max: number, what: string): string {
  const v = value.trim()
  if (!v && what.endsWith('name')) throw new UserDataError(422, `A ${what} is required`)
  if (v.length > max) throw new UserDataError(422, `A ${what} is limited to ${max} characters`)
  return v
}
// v1 keeps user tag icons to emoji so no third-party URL is ever rendered into
// other viewers' pages. Anything URL-shaped is rejected outright.
function checkIcon(icon: string): string {
  const v = icon.trim()
  if (v.length > 16 || v.includes('/') || v.includes(':') || v.includes('.')) throw new UserDataError(422, 'Tag icons are limited to an emoji')
  return v
}

// Mirrors tagService.ts's iconFor for SYSTEM tags: an unset icon derives from
// the first member (by display order, so a drag reorder can change which
// member's face a tag shows) rather than rendering a blank pill. A user
// list's first member is far more likely to be another explorer user than
// a system tag's is, so this adds one precedence step ahead of the emoji
// derivation — their own uploaded profile avatar. checkIcon above still keeps
// an EXPLICITLY set icon emoji-only (v1's no-third-party-URL rule); this only
// ever fires when the owner left the icon unset, so it never conflicts.
export function tagDisplayIcon(icon: string, order: string[]): string {
  if (icon) return icon
  const first = order.find(id => !isForeignMember(id)) ?? order[0]
  if (!first) return '🏷️'
  if (isForeignMember(first)) { const ref = foreignMemberRef(first); return ref.emojiUrl || ref.emoji }
  const profile = profileForAccount(first)
  if (profile && profile.avatarVersion > 0) return `/api/explorer/profile-avatar/${first}?v=${profile.avatarVersion}`
  const memberIcon = accountIcon(first)
  return memberIcon.emojiUrl || memberIcon.emoji
}

function requireOwned(owner: string, listId: string): UserList {
  const list = lists.get(listId)
  if (!list) throw new UserDataError(404, 'List not found')
  if (list.owner !== owner) throw new UserDataError(403, 'Not your list')
  return list
}

async function persistList(list: UserList, deleted = 0): Promise<void> {
  bumpMutation()
  await client.insert({
    table: 'price_data.user_lists',
    values: [{ list_id: list.listId, owner_account_id: list.owner, name: list.name, note: list.note, visibility: list.visibility, is_personal: list.isPersonal ? 1 : 0, deleted }],
    format: 'JSONEachRow',
  })
}
async function persistTag(listId: string, tag: UserTagDef, deleted = 0): Promise<void> {
  bumpMutation()
  await client.insert({
    table: 'price_data.user_tags',
    values: [{ list_id: listId, tag_id: tag.tagId, name: tag.name, color: tag.color, icon: tag.icon, note: tag.note, deleted }],
    format: 'JSONEachRow',
  })
}
// `position` is meaningless on a tombstone (deleted=1) row — nothing ever
// reads it back once `deleted = 0` is filtered out on load — so removal/move
// callers just pass 0. An add or reorder always passes the real slot.
async function persistMembers(listId: string, tagId: string, rows: { accountId: string; position: number }[], deleted: number): Promise<void> {
  if (!rows.length) return
  bumpMutation()
  await client.insert({
    table: 'price_data.user_tag_members',
    values: rows.map(({ accountId, position }) => ({ list_id: listId, tag_id: tagId, account_id: accountId, position, deleted })),
    format: 'JSONEachRow',
  })
}
const tombstoneRows = (accountIds: string[]) => accountIds.map(accountId => ({ accountId, position: 0 }))

function addList(list: UserList): void {
  lists.set(list.listId, list)
  if (!byOwner.has(list.owner)) byOwner.set(list.owner, new Set())
  byOwner.get(list.owner)!.add(list.listId)
}

export function ensurePersonalList(accountId: string): Promise<UserList> {
  return edit(async () => {
    const existing = [...(byOwner.get(accountId) ?? [])].map(id => lists.get(id)!).find(l => l.isPersonal)
    if (existing) return existing
    const list: UserList = { listId: randomUUID(), owner: accountId, name: 'Personal', note: '', visibility: 'private', isPersonal: true, tags: new Map(), memberTag: new Map() }
    addList(list)
    await persistList(list)
    return list
  })
}

export function createList(owner: string, name: string, note: string, visibility: 'private' | 'public'): Promise<UserList> {
  return edit(async () => {
    if ((byOwner.get(owner)?.size ?? 0) >= LIMITS.listsPerUser) throw new UserDataError(422, `Limited to ${LIMITS.listsPerUser} lists`)
    const list: UserList = {
      listId: randomUUID(), owner, name: checkText(name, LIMITS.nameLen, 'list name'),
      note: checkText(note, LIMITS.noteLen, 'list note'), visibility, isPersonal: false, tags: new Map(), memberTag: new Map(),
    }
    addList(list)
    await persistList(list)
    return list
  })
}

export function updateList(owner: string, listId: string, patch: { name?: string; note?: string; visibility?: 'private' | 'public' }): Promise<UserList> {
  return edit(async () => {
    const list = requireOwned(owner, listId)
    if (patch.name !== undefined) list.name = checkText(patch.name, LIMITS.nameLen, 'list name')
    if (patch.note !== undefined) list.note = checkText(patch.note, LIMITS.noteLen, 'list note')
    // Visibility only governs who can find and newly subscribe to the list:
    // going private keeps every existing subscriber, whether they arrived by
    // invite or through Discover. The owner removes one explicitly (revokeShare).
    if (patch.visibility !== undefined) list.visibility = patch.visibility
    await persistList(list)
    return list
  })
}

export function deleteList(owner: string, listId: string): Promise<void> {
  return edit(async () => {
    const list = requireOwned(owner, listId)
    if (list.isPersonal) throw new UserDataError(403, 'The personal list cannot be deleted')
    lists.delete(listId)
    byOwner.get(owner)?.delete(listId)
    for (const account of [...(subsByList.get(listId)?.keys() ?? [])]) await setSub(listId, account, null)
    await persistList(list, 1)
  })
}

export function inviteToList(owner: string, listId: string, grantee: string): Promise<void> {
  return edit(async () => {
    const list = requireOwned(owner, listId)
    if (grantee === owner) throw new UserDataError(422, 'You already own this list')
    const existing = subsByList.get(listId)?.get(grantee)
    if (existing?.status === 'active') return
    await setSub(list.listId, grantee, { status: 'invited', origin: 'invite' })
  })
}

export function revokeShare(owner: string, listId: string, grantee: string): Promise<void> {
  return edit(async () => {
    requireOwned(owner, listId)
    await setSub(listId, grantee, null)
  })
}

export function respondToInvite(accountId: string, listId: string, accept: boolean): Promise<void> {
  return edit(async () => {
    const sub = subsByList.get(listId)?.get(accountId)
    if (!sub || sub.status !== 'invited') throw new UserDataError(404, 'No pending invite')
    if (!accept) { await setSub(listId, accountId, null); return }
    if (activeSubscriptionCount(accountId) >= LIMITS.subscriptionsPerUser) throw new UserDataError(422, `Limited to ${LIMITS.subscriptionsPerUser} subscriptions`)
    await setSub(listId, accountId, { status: 'active', origin: 'invite' })
  })
}

export function subscribePublic(accountId: string, listId: string): Promise<void> {
  return edit(async () => {
    const list = lists.get(listId)
    if (!list) throw new UserDataError(404, 'List not found')
    if (list.owner === accountId) throw new UserDataError(422, 'You already own this list')
    if (list.visibility !== 'public') throw new UserDataError(403, 'This list is not public')
    const existing = subsByList.get(listId)?.get(accountId)
    if (existing?.status === 'active') return
    if (activeSubscriptionCount(accountId) >= LIMITS.subscriptionsPerUser) throw new UserDataError(422, `Limited to ${LIMITS.subscriptionsPerUser} subscriptions`)
    await setSub(listId, accountId, { status: 'active', origin: existing?.origin === 'invite' ? 'invite' : 'public' })
  })
}

export function unsubscribe(accountId: string, listId: string): Promise<void> {
  return edit(async () => {
    const sub = subsByList.get(listId)?.get(accountId)
    if (!sub || sub.status !== 'active') throw new UserDataError(404, 'Not subscribed')
    await setSub(listId, accountId, null)
  })
}

function activeSubscriptionCount(accountId: string): number {
  let n = 0
  for (const listId of subsByAccount.get(accountId) ?? []) if (subsByList.get(listId)?.get(accountId)?.status === 'active') n++
  return n
}

// The aggregate-view seam: everything a tag's own combined portfolio/activity page
// needs, gated by the SAME rule listDetailResponse's tag contents use — owner or
// active subscriber. Mere public visibility does not open a list's curation to
// BROWSING (see listDetailResponse's comment); a public list's tag is reachable
// by a link to that tag alone, which is publicTagById below, not this. Returns
// null for "not visible or missing" so the route can answer both with the same
// 404 — a private list's tag and an unknown one must be indistinguishable from
// outside.
// `members` are the Hydration accounts, the only ones an aggregate can read; `foreign`
// are the tag's addresses on other chains, which its page only lists.
export interface TagContents { name: string; color: string; icon: string; note: string; members: string[]; foreign: string[] }
export function splitMembers(order: string[]): Pick<TagContents, 'members' | 'foreign'> {
  return { members: order.filter(id => !isForeignMember(id)), foreign: order.filter(isForeignMember) }
}
export function visibleTagMembers(viewer: string, listId: string, tagId: string): TagContents | null {
  const list = lists.get(listId)
  if (!list) return null
  const isOwner = list.owner === viewer
  const isActiveSubscriber = subsByList.get(listId)?.get(viewer)?.status === 'active'
  if (!isOwner && !isActiveSubscriber) return null
  const tag = list.tags.get(tagId)
  if (!tag) return null
  return { name: tag.name, color: tag.color, icon: tagDisplayIcon(tag.icon, tag.order), note: tag.note, ...splitMembers(tag.order) }
}

// The same tag, reached the other way: a PUBLIC list's tag addressed by tag id
// alone, for anyone who was given the link. A viewer who followed one was never
// told which list it belongs to, so the list id cannot be part of the address —
// tag ids are UUIDs minted here, unique across every list, so the id alone
// identifies it. Only public lists are searched, so a private list's tag is
// exactly as unfindable as a made-up id.
//
// This is the ONE place mere public visibility opens a tag's contents. The
// list's own detail page still shows nothing but statistics to a non-subscriber
// (see listDetailResponse) — a link that was handed out works, browsing to the
// curation does not — and nothing here makes a tag NAME appear on a member's
// account page, which stays the per-viewer tag map's business.
//
// A plain scan over the resident public lists, like publicListsTagging: every
// list is in memory, and an index would be one more thing to keep true across
// create/delete/visibility changes and the reload path.
export function publicTagById(tagId: string): (TagContents & { listId: string }) | null {
  for (const list of lists.values()) {
    if (list.visibility !== 'public') continue
    const tag = list.tags.get(tagId)
    if (!tag) continue
    return {
      listId: list.listId, name: tag.name, color: tag.color,
      icon: tagDisplayIcon(tag.icon, tag.order), note: tag.note, ...splitMembers(tag.order),
    }
  }
  return null
}

// Every tag of every PUBLIC list, for the sitemap. The same visibility rule
// publicTagById applies one tag at a time, applied to all of them: a private
// list contributes nothing, so a tag can only be advertised to a search engine
// if a link to it would already have opened.
//
// `memberCount` rather than the members themselves — the caller decides whether
// a tag is worth listing, and an empty one is a page about nothing. A plain scan
// over the resident lists, like publicLists and publicListsTagging beside it.
export function publicListTags(): { listId: string; tagId: string; name: string; memberCount: number }[] {
  const out: { listId: string; tagId: string; name: string; memberCount: number }[] = []
  for (const list of lists.values()) {
    if (list.visibility !== 'public') continue
    for (const tag of list.tags.values()) {
      out.push({ listId: list.listId, tagId: tag.tagId, name: tag.name, memberCount: splitMembers(tag.order).members.length })
    }
  }
  return out
}

// A public list's own name and owner, for the provenance line on the tag page
// above. Already public — it is what /explorer/list/:id and /explorer/lists
// answer with — and deliberately nothing about the list's other tags.
export function publicListSummary(listId: string): ListSummary | null {
  const list = lists.get(listId)
  return list && list.visibility === 'public' ? listSummary(list) : null
}

export function invitesFor(accountId: string): ListSummary[] {
  const out: ListSummary[] = []
  for (const listId of subsByAccount.get(accountId) ?? []) {
    if (subsByList.get(listId)?.get(accountId)?.status !== 'invited') continue
    const list = lists.get(listId)
    if (list) out.push(listSummary(list))
  }
  return out
}

export function subscriptionsFor(accountId: string): ListSummary[] {
  const out: ListSummary[] = []
  for (const listId of subsByAccount.get(accountId) ?? []) {
    if (subsByList.get(listId)?.get(accountId)?.status !== 'active') continue
    const list = lists.get(listId)
    if (list) out.push(listSummary(list))
  }
  return out
}

// Who may READ a list's contents: its owner, an active subscriber, or —
// for public lists — anyone.
export function canView(accountId: string, listId: string): boolean {
  const list = lists.get(listId)
  if (!list) return false
  if (list.visibility === 'public') return true
  if (list.owner === accountId) return true
  return subsByList.get(listId)?.get(accountId)?.status === 'active'
}

export function createTag(owner: string, listId: string, def: { name: string; color?: string; icon?: string; note?: string }): Promise<UserTagDef> {
  return edit(async () => {
    const list = requireOwned(owner, listId)
    if (list.tags.size >= LIMITS.tagsPerList) throw new UserDataError(422, `Limited to ${LIMITS.tagsPerList} tags per list`)
    const tag: UserTagDef = {
      tagId: randomUUID(), name: checkText(def.name, LIMITS.nameLen, 'tag name'),
      color: checkText(def.color ?? '', 32, 'tag color'), icon: checkIcon(def.icon ?? ''),
      note: checkText(def.note ?? '', LIMITS.noteLen, 'tag note'), members: new Set(), order: [], nextPosition: 0,
    }
    list.tags.set(tag.tagId, tag)
    await persistTag(listId, tag)
    return tag
  })
}

export function updateTag(owner: string, listId: string, tagId: string, patch: { name?: string; color?: string; icon?: string; note?: string }): Promise<UserTagDef> {
  return edit(async () => {
    const list = requireOwned(owner, listId)
    const tag = list.tags.get(tagId)
    if (!tag) throw new UserDataError(404, 'Tag not found')
    if (patch.name !== undefined) tag.name = checkText(patch.name, LIMITS.nameLen, 'tag name')
    if (patch.color !== undefined) tag.color = checkText(patch.color, 32, 'tag color')
    if (patch.icon !== undefined) tag.icon = checkIcon(patch.icon)
    if (patch.note !== undefined) tag.note = checkText(patch.note, LIMITS.noteLen, 'tag note')
    await persistTag(listId, tag)
    return tag
  })
}

export function deleteTag(owner: string, listId: string, tagId: string): Promise<void> {
  return edit(async () => {
    const list = requireOwned(owner, listId)
    const tag = list.tags.get(tagId)
    if (!tag) throw new UserDataError(404, 'Tag not found')
    const members = [...tag.order]
    list.tags.delete(tagId)
    for (const m of members) list.memberTag.delete(m)
    await persistTag(listId, tag, 1)
    await persistMembers(listId, tagId, tombstoneRows(members), 1)
  })
}

let membershipCeiling: number = LIMITS.membersTotal
export function __setMembershipCeilingForTests(n: number = LIMITS.membersTotal): void { membershipCeiling = n }
let membersPerAccountCap: number = LIMITS.membersPerAccount
export function __setMembersPerAccountForTests(n: number = LIMITS.membersPerAccount): void { membersPerAccountCap = n }

function ownedMembershipCount(owner: string): number {
  let n = 0
  for (const id of byOwner.get(owner) ?? []) n += lists.get(id)?.memberTag.size ?? 0
  return n
}
function totalMembershipCount(): number {
  let n = 0
  for (const list of lists.values()) n += list.memberTag.size
  return n
}

// Which of the 32-byte ids among `texts` are Sui addresses. A Sui address and a raw
// AccountId32 are written alike, so what is known of the id decides: it is what the list
// already holds it as, else the Hydration account when it ever held a balance or signed
// there, or is a runtime account. Being named in an activity does not count, since a
// transfer to Sui names its recipient. A 20-byte EVM address is never in question.
async function bareSuiAddresses(texts: string[], list: UserList): Promise<Set<string>> {
  const open = texts.map(text => ({ text, id: text.trim().toLowerCase() }))
    .filter(({ id }) => /^0x(?!6d6f646c|7369626c|70617261|45544800)[0-9a-f]{64}$/.test(id) && !list.memberTag.has(id))
  const accounts = [...new Set(open.map(({ id }) => id).filter(id => !list.memberTag.has(`sui:${id}`)))]
  const known = new Set(accounts.length ? (await (await client.query({
    query: `
      SELECT account_id AS account FROM price_data.account_asset_latest_balances WHERE account_id IN {accounts:Array(String)}
      UNION DISTINCT
      SELECT account FROM price_data.extrinsics_by_signer WHERE account IN {accounts:Array(String)}`,
    query_params: { accounts },
    format: 'JSONEachRow',
  })).json<{ account: string }>()).map(r => r.account) : [])
  return new Set(open.filter(({ id }) => !known.has(id)).map(({ text }) => text))
}

export function setTagMembers(owner: string, listId: string, tagId: string, add: string[], remove: string[]): Promise<UserTagDef> {
  return edit(async () => {
    const owned = requireOwned(owner, listId)
    const sui = await bareSuiAddresses(add, owned)
    // Read again after the lookup: nothing below waits before memory is changed.
    const list = requireOwned(owner, listId)
    const tag = list.tags.get(tagId)
    if (!tag) throw new UserDataError(404, 'Tag not found')
    const bad: string[] = []
    // Canonicalize exactly like login/accountRef: a bound-EVM member must be
    // stored under the SAME accountId pills carry, or a tag on a bound-EVM
    // account never matches any pill on the page.
    // Deduped: `trulyNew` below filters against the PRE-mutation Set, so a
    // caller-supplied duplicate (e.g. a double-submitted `add`) would otherwise
    // pass the "not already a member" check twice and get pushed into `order`
    // (and persisted with two different positions) for one Set entry — order
    // and membership silently desync until the next full reload.
    const memberId = (a: string): string => {
      const foreign = parseForeignAddress(a)
      if (foreign) return foreign.id
      const n = normalizeAddress(a)
      if (!n) bad.push(a)
      return n ? resolveDisplayAccountId(n.accountId) : ''
    }
    const addIds = [...new Set(add.map(a => memberId(sui.has(a) ? `sui:${a.trim()}` : a)).filter(Boolean))]
    // A removal names what the tag holds.
    const heldAsSui = (a: string): boolean => tag.members.has(`sui:${a.trim().toLowerCase()}`) && !tag.members.has(a.trim().toLowerCase())
    const removeIds = [...new Set(remove.map(a => memberId(heldAsSui(a) ? `sui:${a.trim()}` : a)).filter(Boolean))]
    if (bad.length) throw new UserDataError(400, `Not valid addresses: ${bad.slice(0, 3).join(', ')}${bad.length > 3 ? '…' : ''}`)
    const trulyNew = addIds.filter(id => !tag.members.has(id))
    if (tag.members.size + trulyNew.length > LIMITS.membersPerTag) throw new UserDataError(422, `Limited to ${LIMITS.membersPerTag} accounts per tag`)
    const netNew = trulyNew.filter(id => !list.memberTag.has(id))
    if (list.memberTag.size + netNew.length > LIMITS.membersPerList) throw new UserDataError(422, `Limited to ${LIMITS.membersPerList} accounts per list`)
    if (netNew.length) {
      if (ownedMembershipCount(owner) + netNew.length > membersPerAccountCap) {
        throw new UserDataError(422, `Limited to ${membersPerAccountCap.toLocaleString('en-US')} tagged accounts across all your lists`)
      }
      if (totalMembershipCount() + netNew.length > membershipCeiling) {
        throw new UserDataError(503, 'Lists cannot take more tagged accounts right now — try again later')
      }
    }

    // One tag per account per list: adding an account MOVES it out of its
    // current tag in this list (tombstoning that membership row). New
    // members always land at the END of display order, at a position past
    // every row already persisted for this tag (see UserTagDef.nextPosition).
    const moves = new Map<string, string[]>()   // fromTagId -> accountIds
    const added: { accountId: string; position: number }[] = []
    for (const id of trulyNew) {
      const from = list.memberTag.get(id)
      if (from && from !== tagId) {
        const fromTag = list.tags.get(from)
        if (fromTag) { fromTag.members.delete(id); fromTag.order = fromTag.order.filter(m => m !== id) }
        if (!moves.has(from)) moves.set(from, [])
        moves.get(from)!.push(id)
      }
      tag.members.add(id)
      tag.order.push(id)
      added.push({ accountId: id, position: tag.nextPosition++ })
      list.memberTag.set(id, tagId)
    }
    const removedHere = removeIds.filter(id => tag.members.delete(id))
    if (removedHere.length) {
      const removedSet = new Set(removedHere)
      tag.order = tag.order.filter(id => !removedSet.has(id))
    }
    for (const id of removedHere) list.memberTag.delete(id)

    await persistMembers(listId, tagId, added, 0)
    await persistMembers(listId, tagId, tombstoneRows(removedHere), 1)
    for (const [fromTag, ids] of moves) await persistMembers(listId, fromTag, tombstoneRows(ids), 1)
    return tag
  })
}

// Owner-only reorder: `accountIds` must name exactly the tag's current
// members, once each — a client-computed drag/keyboard order that dropped or
// duplicated an id would silently corrupt the tag's membership, so this
// rejects anything that isn't a permutation instead of best-effort applying
// it. Every row is re-inserted with its new position — ReplacingMergeTree
// replaces by (list_id, tag_id, account_id), so this is a full rewrite of
// the tag's positions, not an addition — and `nextPosition` resets to the
// list length so the next plain append still lands after every reordered row.
export function setMemberOrder(owner: string, listId: string, tagId: string, accountIds: string[]): Promise<UserTagDef> {
  return edit(async () => {
    const list = requireOwned(owner, listId)
    const tag = list.tags.get(tagId)
    if (!tag) throw new UserDataError(404, 'Tag not found')
    const seen = new Set<string>()
    const isPermutation = accountIds.length === tag.members.size && accountIds.every(id => tag.members.has(id) && !seen.has(id) && seen.add(id))
    if (!isPermutation) throw new UserDataError(400, 'Member order must list every current member exactly once')
    tag.order = [...accountIds]
    tag.nextPosition = accountIds.length
    await persistMembers(listId, tagId, accountIds.map((accountId, position) => ({ accountId, position })), 0)
    return tag
  })
}

export function setListOrder(accountId: string, listIds: string[]): Promise<string[]> {
  return edit(async () => {
    if (listIds.length > 500) throw new UserDataError(422, 'Order list too long')
    // An order is a permutation, so a repeated id is meaningless. A repeated
    // ORDINARY id is also harmless (the second pass fails the `visible` check
    // below), but SYSTEM_LIST_ID bypasses `visible` entirely and would emit the
    // system slot twice — client-controlled, and persisted.
    const order = [...new Set(listIds)]
    orderByAccount.set(accountId, order)
    bumpMutation()
    await client.insert({ table: 'price_data.user_list_order', values: [{ account_id: accountId, list_ids: order, deleted: 0 }], format: 'JSONEachRow' })
    return listOrderFor(accountId)
  })
}

// The RESOLVED order: stored entries that are still visible (or 'system'),
// then everything visible-but-unlisted — personal first, 'system' next (when
// unlisted), then subscription/creation order. Stale stored ids vanish here,
// never at write time, so a revoked-then-reshared list keeps its old slot.
export function listOrderFor(accountId: string): string[] {
  const visible = visibleListIds(accountId)
  const stored = orderByAccount.get(accountId) ?? []
  const out: string[] = []
  const emitted = new Set<string>()
  for (const id of stored) {
    if (emitted.has(id)) continue
    if (id === SYSTEM_LIST_ID || visible.has(id)) { out.push(id); emitted.add(id); visible.delete(id) }
  }
  if (!stored.includes(SYSTEM_LIST_ID)) {
    // unlisted defaults: personal ahead of system, everything else after
    const personal = [...visible].find(id => lists.get(id)?.isPersonal && lists.get(id)?.owner === accountId)
    if (personal) { out.push(personal); visible.delete(personal) }
    out.push(SYSTEM_LIST_ID)
  }
  out.push(...visible)
  return out
}

function visibleListIds(accountId: string): Set<string> {
  const ids = new Set<string>(byOwner.get(accountId) ?? [])
  for (const listId of subsByAccount.get(accountId) ?? []) {
    if (subsByList.get(listId)?.get(accountId)?.status === 'active' && lists.has(listId)) ids.add(listId)
  }
  return ids
}

export function visibleListsFor(accountId: string): UserList[] {
  return listOrderFor(accountId).filter(id => id !== SYSTEM_LIST_ID).map(id => lists.get(id)!).filter(Boolean)
}

export interface TagMapList { listId: string; name: string; tags: { tagId: string; name: string; color: string; icon: string; members: string[] }[] }

// One payload with everything the client needs to resolve labels: every
// visible list in priority order, tags with member account-ids. The
// 'system' slot is a marker — the client already has the system tag on each
// accountRef, so shipping members again would be pure duplication.
export function tagMapFor(accountId: string): TagMapList[] {
  return listOrderFor(accountId).map(id => {
    if (id === SYSTEM_LIST_ID) return { listId: SYSTEM_LIST_ID, name: 'Hydration', tags: [] }
    const list = lists.get(id)!
    return {
      listId: list.listId, name: list.name,
      tags: [...list.tags.values()].map(t => ({ tagId: t.tagId, name: t.name, color: t.color, icon: tagDisplayIcon(t.icon, t.order), members: [...t.order] })),
    }
  })
}

// One winning group per account: the presentation the accounts-directory
// fold shows a viewer's own tag under (see explorerService's ViewerFold).
export interface DirectoryFoldGroup { tagId: string; listId: string; name: string; color: string; icon: string; memberCount: number }
export interface DirectoryFold {
  ids: string[]     // account_id, parallel to keys
  keys: string[]    // this account's winning group key, `u:<tagId>` — never collides with a system label_id (those are short hand-picked slugs; tag ids are uuids)
  groups: Map<string, DirectoryFoldGroup>   // group key -> presentation, keyed the same way
  fingerprint: string
}

// The accounts directory's per-viewer override: which of a viewer's OWN (or
// subscribed) tags should fold the directory's rows, exactly as if it were
// another system tag — computed once here and handed to explorerService as
// plain account_id -> group-key pairs (see the import comment above for why
// this isn't computed the other way around).
//
// Walks the SAME priority order tagMapFor ships to the client and the
// client's own resolveTag() (userTags.ts) walks: the first list in priority
// order that "contains" an account wins it, where the reserved 'system' slot
// "contains" an account when it carries a system tag (tagForAccount), and any
// other list "contains" it when it is a member of one of THAT list's tags.
// An account whose winner is the system slot is deliberately left out of the
// returned pairs — the directory SQL's own `tags` CTE already folds it under
// its system tag, and this must never re-fold it under a user tag instead.
//
// Only accounts already tagged somewhere in the viewer's own visible lists
// can possibly change the directory's grouping, so the walk is bounded by
// that (typically tiny) membership footprint, not by the directory itself —
// EXCEPT that "typically tiny" is not a real bound: LIMITS allows 20,000
// members per list across up to 200 subscriptions, so 4,000,000 pairs is
// reachable on paper and the fold needs a ceiling of its own.
//
// The fold rides the query text in the POST body (viewerFoldWithSql in
// explorerService), bounded only by max_query_size, which the same call raises
// per request — never query_params, which @clickhouse/client puts in the request
// URI against a 1 MiB max_uri_size that is server config. So the ceiling is not a
// transport limit but a plain budget on how much SQL one page build may carry:
// roughly 110 bytes per pair across fold_ids and fold_keys, putting 50,000
// pairs at ~5.5 MB of literals — comfortably inside the 64 MiB the query
// asks for, and well past any real viewer (the largest today folds ~6,000).
//
// Past it this still returns null — no fold AT ALL, not a truncated,
// viewer-invisible subset of "some of your tags fold, some silently don't" —
// so the caller falls back to the shared page whole. Checked against
// `candidates` (an upper bound on `winner.size`) so an oversized viewer skips
// the O(n) priority walk entirely, not just its output.
export const MAX_DIRECTORY_FOLD_PAIRS = 50_000

// Returns null when nothing in it would actually win — the common case for a
// viewer with no tags yet — so the caller can skip the whole per-viewer path.
// Memoized per viewer against `mutationCounter`: recomputing is an
// O(n log n) sort-and-hash (directoryFoldFingerprint) on top of the priority
// walk, and a tagged viewer's own client polls /user/accounts every 60s
// (useAccounts's SLOW_POLL_MS) — nothing here changes between polls unless
// something in this file actually wrote.
// Every account this viewer has tagged, across their own lists and the ones
// they subscribe to — the set the activity feed's named/unnamed filter treats
// as named alongside the public ones (system tag, on-chain identity, profile,
// verified contract). Unlike directoryFoldFor this needs no priority
// resolution: the question is only "is this account tagged by me", so a tag
// losing to another list still counts. Cheap and cached against the same
// mutation counter, so a tag edit invalidates it immediately.
const viewerTaggedCache = new Map<string, { atMutation: number; ids: Set<string> }>()
export function viewerTaggedAccounts(viewer: string): Set<string> {
  const hit = viewerTaggedCache.get(viewer)
  if (hit && hit.atMutation === mutationCounter) return hit.ids
  const ids = new Set<string>()
  for (const list of visibleListsFor(viewer)) for (const accountId of list.memberTag.keys()) if (!isForeignMember(accountId)) ids.add(accountId.toLowerCase())
  viewerTaggedCache.set(viewer, { atMutation: mutationCounter, ids })
  return ids
}

export function directoryFoldFor(viewer: string): DirectoryFold | null {
  const hit = foldCache.get(viewer)
  if (hit && hit.atMutation === mutationCounter) return hit.fold
  const fold = computeDirectoryFold(viewer)
  foldCache.set(viewer, { atMutation: mutationCounter, fold })
  return fold
}

function computeDirectoryFold(viewer: string): DirectoryFold | null {
  const order = listOrderFor(viewer)
  const candidates = new Set<string>()
  for (const list of visibleListsFor(viewer)) for (const accountId of list.memberTag.keys()) if (!isForeignMember(accountId)) candidates.add(accountId)
  if (!candidates.size) return null
  if (candidates.size > MAX_DIRECTORY_FOLD_PAIRS) return null

  const winner = new Map<string, DirectoryFoldGroup>()
  const claimed = new Set<string>()   // decided one way or the other — a win below, or a system win here
  for (const listId of order) {
    if (listId === SYSTEM_LIST_ID) {
      for (const accountId of candidates) {
        if (!claimed.has(accountId) && tagForAccount(accountId)) claimed.add(accountId)
      }
      continue
    }
    const list = lists.get(listId)
    if (!list) continue
    for (const tag of list.tags.values()) {
      for (const accountId of tag.order) {
        if (claimed.has(accountId) || isForeignMember(accountId)) continue
        // The tag's FULL member count, not how many of its members are
        // candidates here — the pill shows the whole tag, not this slice.
        winner.set(accountId, { tagId: tag.tagId, listId, name: tag.name, color: tag.color, icon: tagDisplayIcon(tag.icon, tag.order), memberCount: tag.members.size })
        claimed.add(accountId)
      }
    }
  }
  if (!winner.size) return null

  const ids: string[] = []
  const keys: string[] = []
  const groups = new Map<string, DirectoryFoldGroup>()
  for (const [accountId, group] of winner) {
    const key = `u:${group.tagId}`
    ids.push(accountId)
    keys.push(key)
    groups.set(key, group)
  }
  return { ids, keys, groups, fingerprint: directoryFoldFingerprint(ids, keys, groups) }
}

// A stable identity for what a fold would actually SHOW, order-independent
// (Map iteration order is insertion order, not anything meaningful here) —
// the per-viewer cache key component that changes exactly when the fold
// would produce different rows. Membership pairs alone are not enough: a
// tag rename/recolor/re-icon changes what a cached row shows without moving
// a single winner, and so does a memberCount change from a member the fold
// itself doesn't win (memberCount above is the tag's FULL count, not just
// its winning members) — so the presentation each group key carries is
// folded in too, not just which accounts map to it.
function directoryFoldFingerprint(ids: string[], keys: string[], groups: Map<string, DirectoryFoldGroup>): string {
  const pairs = ids.map((id, i) => `${id}:${keys[i]}`).sort()
  const presentation = [...groups.entries()]
    .map(([key, g]) => `${key}:${g.tagId}:${g.listId}:${g.name}:${g.color}:${g.icon}:${g.memberCount}`)
    .sort()
  return createHash('sha256').update(`${pairs.join('|')}||${presentation.join('|')}`).digest('hex').slice(0, 16)
}

export function publicLists(): ListSummary[] {
  return [...lists.values()].filter(l => l.visibility === 'public').map(listSummary)
    .sort((a, b) => b.subscriberCount - a.subscriberCount || a.name.localeCompare(b.name))
}
export function publicListsByOwner(owner: string): ListSummary[] {
  return ownedListsFor(owner).filter(l => l.visibility === 'public')
}

// Which PUBLIC lists tag `accountId` as a member of ANY of their tags — the
// teaser a non-subscriber's own account page may reveal ("this account is
// tagged somewhere public"), never a tag's name or its other members (same
// privacy boundary listDetailResponse holds for a public list's own detail
// page: curation stays with the owner/subscribers, only statistics are
// public). `list.memberTag` already carries exactly one entry per account
// currently tagged anywhere in that list, so this is a plain in-memory scan
// over the resident public lists — no ClickHouse round trip. `accountId`
// must already be canonicalized the way setTagMembers stores members
// (resolveDisplayAccountId) — the route caller owns that.
export function publicListsTagging(accountId: string): ListSummary[] {
  return [...lists.values()].filter(l => l.visibility === 'public' && l.memberTag.has(accountId))
    .map(listSummary)
    .sort((a, b) => b.subscriberCount - a.subscriberCount || a.name.localeCompare(b.name))
}

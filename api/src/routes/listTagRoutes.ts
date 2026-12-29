import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  getAccountsForMembers,
  getListTagDetail, getListTagHistoryWindow, getListTagLiquidityHistory, getListTagVolumeHistory, getListTagActivity, getListTagExtrinsics, getListTagEvents,
  getListTagVotes, getListTagRevenueBreakdown, getListTagUserRevenue, USER_REVENUE_RANGES, getListTagVotesByReferendum, getListTagTabCounts,
  getListTagListTotal, getListTagValueEvents, membershipFingerprint,
  type TagDetail, type ValueListFilters,
} from '../services/explorerService.ts'
import {
  limitParam, offsetParam, badOffset, textParam, activityTypeParam,
  extrinsicFilters, eventFilters, dateParam, activityOffsetParam, boundedActivityOffset,
  maxActivityOffsetFor, maxScopedActivityOffsetFor, scopedListQuery, listTabSchema,
  accountSortParam, historyWindowSchema, optionalHistoryWindow, orderHistoryQuery, overviewListQueries,
} from './explorer.ts'
import { buildScopeOverview, overviewComplete } from '../services/scopeOverview.ts'
import { foreignMemberRef } from '../services/foreignAddress.ts'
import { getMembersGovernance } from '../services/governanceRead.ts'
import { convictionSnapshotReady } from '../services/convictionState.ts'
import { getMembersForum } from '../services/forumRead.ts'
import { forumReady } from '../services/forumStore.ts'
import { FORUM_CACHE, MAX_LIMIT, notReady, pageParams } from './forumPage.ts'
import { getListTagLiquidityRewards, getListTagOrderHistory, getListTagPositionsPresence } from '../services/positionsPresence.ts'

// A list tag resolved to the two things every route below needs: which tag it
// is (listId + tagId together key the aggregate models' caches) and who is in
// it. How a request is allowed to GET here is the surface's business, not any
// handler's — see ListTagReadSurface.
export interface ResolvedListTag {
  listId: string
  tagId: string
  tag: { name: string; color: string; icon: string; note: string; members: string[]; foreign?: string[] }
}

// The two ways the same reads are served. A list tag's aggregate view is
// one page, so it must not become two drifting sets of handlers — the surface
// carries only what genuinely differs between them:
//
//   /user/list-tag/:listId/:tagId — the viewer's own or subscribed tag, private
//     and never shared-cacheable, with the viewer's own tagged accounts counting
//     as names in the `identity` filter.
//   /explorer/list-tag/:tagId — a PUBLIC list's tag, addressed by tag id alone
//     because a viewer who was never told the list id still followed a link
//     here. Identical for every viewer, so it caches like the rest of /explorer.
export interface ListTagReadSurface {
  // Route path for the tag itself; every subpath below extends it.
  base: string
  // Params + permission in one step. Replies itself on a miss (404 for "not
  // visible or missing" — the two must stay indistinguishable from outside) and
  // returns null, so every handler just returns on a null.
  resolve: (req: FastifyRequest, reply: FastifyReply) => ResolvedListTag | null
  // The value filters a request carries. Only the `identity` one can depend on
  // who is asking, which is why this is the surface's call and not a handler's.
  valueFilters: (req: FastifyRequest, q: Record<string, unknown>) => ValueListFilters
  // How long an edited membership may keep being served as it was (see
  // membershipSettler). Defaults to PUBLIC_MEMBERSHIP_SETTLE_MS for a surface
  // under /explorer/ and to 0 — every edit seen at once — for any other.
  membershipSettleMs?: number
}

// Every aggregate cache behind these reads is keyed by the membership's
// fingerprint, so a membership edit makes all of them cold at once, and the next
// reads recompute the whole portfolio, history and feeds over up to the tag's full
// member set. On the anonymous surface anyone who can edit a public list could
// otherwise force that recompute as often as they can toggle a member. So there a
// tag keeps serving the membership it last adopted — whose caches stay warm — and
// adopts an edited one at most once per window: a viewer sees an edit within
// PUBLIC_MEMBERSHIP_SETTLE_MS, and a tag costs at most one cold recompute per
// window however often it is edited. Visibility is not settled: a tag whose list
// goes private or is deleted stops answering at once (`resolve`). The viewer's own
// /user/ surface sees every edit at once.
export const PUBLIC_MEMBERSHIP_SETTLE_MS = 60_000

/**
 * The membership to serve for a tag (keyed by `key`) given its live `members`:
 * the live list when it is the one adopted, or when the adopted one is at least
 * `settleMs` old (the live list is then adopted); otherwise the adopted list.
 * A reorder of the same members is not a change, so it shows at once.
 */
export function membershipSettler(settleMs: number, now: () => number = () => Date.now()): (key: string, members: string[]) => string[] {
  const adopted = new Map<string, { fingerprint: string; members: string[]; at: number }>()
  return (key, members) => {
    if (settleMs <= 0) return members
    const at = now()
    // Adoption order is insertion order. An adoption older than the window holds
    // nothing back any more, so it is forgotten, which keeps this map to the tags
    // adopted within the last window.
    for (const [k, entry] of adopted) {
      if (at - entry.at < settleMs) break
      adopted.delete(k)
    }
    const fingerprint = membershipFingerprint(members)
    const held = adopted.get(key)
    if (!held) {
      adopted.set(key, { fingerprint, members, at })
      return members
    }
    return held.fingerprint === fingerprint ? members : held.members
  }
}

const foreignOnlyDetail = (tagId: string, tag: ResolvedListTag['tag']): TagDetail => ({
  tagId, name: tag.name, color: tag.color, icon: tag.icon, note: tag.note, members: [],
  balances: [], topAssets: [], portfolioUsd: 0, userRevenueUsd: null, moneyMarket: [],
  portfolioSeries: [], portfolioSeriesExHdx: [], portfolioDates: [], portfolioBlocks: [], balanceHistory: [],
})

// A list tag's own combined portfolio/activity page — the same shape as the
// system /explorer/tag/:id routes, over a user list's tag instead.
export function listTagReadRoutes(fastify: FastifyInstance, surface: ListTagReadSurface): void {
  const { base } = surface
  const settle = membershipSettler(surface.membershipSettleMs ?? (base.startsWith('/explorer/') ? PUBLIC_MEMBERSHIP_SETTLE_MS : 0))
  const resolve = (req: FastifyRequest, reply: FastifyReply): ResolvedListTag | null => {
    const resolved = surface.resolve(req, reply)
    if (!resolved) return null
    const members = settle(`${resolved.listId}:${resolved.tagId}`, resolved.tag.members)
    return members === resolved.tag.members ? resolved : { ...resolved, tag: { ...resolved.tag, members } }
  }
  const query = (req: FastifyRequest) => req.query as Record<string, unknown>

  // `series=1` leaves `balanceHistory` empty, as on the system tag's detail.
  fastify.get(base, async (req, reply) => {
    const resolved = resolve(req, reply)
    if (!resolved) return
    const { listId, tagId, tag } = resolved
    const q = query(req)
    const summary = q.summary === '1'
    const detail = await getListTagDetail(listId, { tagId, name: tag.name, color: tag.color, icon: tag.icon, note: tag.note }, tag.members, { summary })
    // A tag of nothing but addresses on other chains has no portfolio here, only its addresses.
    const foreign = tag.foreign ?? []
    if (!detail && !foreign.length) return reply.status(404).send({ error: 'Tag not found' })
    const found = { ...(detail ?? foreignOnlyDetail(tagId, tag)), foreignMembers: foreign.map(foreignMemberRef) }
    return q.series === '1' ? { ...found, balanceHistory: [] } : found
  })

  // Chart-zoom refinement over the list tag's member set (block window).
  fastify.get(`${base}/history`, async (req, reply) => {
    const resolved = resolve(req, reply)
    if (!resolved) return
    const q = query(req)
    const w = historyWindowSchema.safeParse(q)
    if (!w.success) return reply.status(400).send({ error: 'Invalid block window' })
    const windowed = await getListTagHistoryWindow(resolved.listId, resolved.tagId, resolved.tag.members, w.data.fromBlock, w.data.toBlock, { seriesOnly: q.series === '1' })
    if (!windowed) return reply.status(404).send({ error: 'Tag not found' })
    return windowed
  })

  // LP history over the list tag's member set — the same wire shape and optional
  // block window as the address and system-tag routes.
  fastify.get(`${base}/liquidity-history`, async (req, reply) => {
    const resolved = resolve(req, reply)
    if (!resolved) return
    const w = optionalHistoryWindow(query(req))
    if (!w) return reply.status(400).send({ error: 'Invalid block window' })
    const history = await getListTagLiquidityHistory(resolved.listId, resolved.tagId, resolved.tag.members, w.window)
    if (!history) return reply.status(404).send({ error: 'Tag not found' })
    return history
  })

  // Trading volume over the list tag's members (a trade between two members counts
  // for both) — the same wire shape and optional block window as the address and
  // system-tag routes; its all-time total is the detail's "Trading" figure.
  fastify.get(`${base}/volume-history`, async (req, reply) => {
    const resolved = resolve(req, reply)
    if (!resolved) return
    const w = optionalHistoryWindow(query(req))
    if (!w) return reply.status(400).send({ error: 'Invalid block window' })
    const history = await getListTagVolumeHistory(resolved.listId, resolved.tagId, resolved.tag.members, w.window)
    if (!history) return reply.status(404).send({ error: 'Tag not found' })
    return history
  })

  // Order history, positions presence and claimed LP rewards over the list tag's
  // members — the same wire shapes as the address and system-tag routes.
  fastify.get(`${base}/order-history`, async (req, reply) => {
    const resolved = resolve(req, reply)
    if (!resolved) return
    const q = orderHistoryQuery(query(req))
    if (!q) return reply.status(400).send({ error: 'Invalid order-history query' })
    const page = await getListTagOrderHistory(resolved.listId, resolved.tagId, resolved.tag.members, q)
    if (!page) return reply.status(404).send({ error: 'Tag not found' })
    return page
  })
  fastify.get(`${base}/positions-presence`, async (req, reply) => {
    const resolved = resolve(req, reply)
    if (!resolved) return
    const presence = await getListTagPositionsPresence(resolved.listId, resolved.tagId, resolved.tag.members)
    if (!presence) return reply.status(404).send({ error: 'Tag not found' })
    return presence
  })
  fastify.get(`${base}/liquidity-rewards`, async (req, reply) => {
    const resolved = resolve(req, reply)
    if (!resolved) return
    const claimed = await getListTagLiquidityRewards(resolved.listId, resolved.tagId, resolved.tag.members)
    if (!claimed) return reply.status(404).send({ error: 'Tag not found' })
    return claimed
  })

  // The list tag's members as DIRECTORY rows — same shape and same renderer as
  // /explorer/accounts, so a user tag reads like the system tags beside it.
  fastify.get(`${base}/members`, async (req, reply) => {
    const resolved = resolve(req, reply)
    if (!resolved) return
    // The owner's own arrangement is the default order; an explicit ?sort
    // (a column header click) still re-ranks like the directory.
    const q = query(req)
    return getAccountsForMembers(resolved.tag.members, accountSortParam(q), typeof q.sort !== 'string')
  })

  fastify.get(`${base}/activity`, async (req, reply) => {
    const resolved = resolve(req, reply)
    if (!resolved) return
    const q = query(req)
    const activityType = activityTypeParam(q)
    const maxOffset = maxScopedActivityOffsetFor(q, activityType)
    const offset = boundedActivityOffset(q, maxOffset)
    if (offset == null) return reply.status(400).send({ error: `Activity offset must be between 0 and ${maxOffset}` })
    return getListTagActivity(resolved.listId, resolved.tagId, resolved.tag.members, activityType, limitParam(q, 40), offset, textParam(q, 'action', 32), surface.valueFilters(req, q), dateParam(q, 'from'), dateParam(q, 'to'))
  })

  fastify.get(`${base}/extrinsics`, async (req, reply) => {
    const resolved = resolve(req, reply)
    if (!resolved) return
    const q = query(req)
    const offset = offsetParam(q)
    if (offset == null) return badOffset(reply)
    return getListTagExtrinsics(resolved.listId, resolved.tagId, resolved.tag.members, limitParam(q, 25), offset, extrinsicFilters(q), dateParam(q, 'from'), dateParam(q, 'to'))
  })

  fastify.get(`${base}/events`, async (req, reply) => {
    const resolved = resolve(req, reply)
    if (!resolved) return
    const q = query(req)
    const offset = offsetParam(q)
    if (offset == null) return badOffset(reply)
    return getListTagEvents(resolved.listId, resolved.tagId, resolved.tag.members, limitParam(q, 25), offset, eventFilters(q), dateParam(q, 'from'), dateParam(q, 'to'))
  })

  fastify.get(`${base}/votes`, async (req, reply) => {
    const resolved = resolve(req, reply)
    if (!resolved) return
    const q = query(req)
    const offset = activityOffsetParam(q, 'vote')
    if (offset == null) return reply.status(400).send({ error: `Votes offset must be between 0 and ${maxActivityOffsetFor('vote')}` })
    return getListTagVotes(resolved.listId, resolved.tagId, resolved.tag.members, limitParam(q, 25), offset, dateParam(q, 'from'), dateParam(q, 'to'))
  })

  // The Protocol Revenue tab: where the revenue this tag's members generated
  // came from — per stream, per asset within the stream.
  fastify.get(`${base}/revenue-breakdown`, async (req, reply) => {
    const resolved = resolve(req, reply)
    if (!resolved) return
    return getListTagRevenueBreakdown(resolved.listId, resolved.tagId, resolved.tag.members)
  })

  // The User Revenue tab over the list tag's members.
  fastify.get(`${base}/user-revenue`, async (req, reply) => {
    const resolved = resolve(req, reply)
    if (!resolved) return
    const range = (query(req) as Record<string, unknown>).range ?? 'all'
    if (!(USER_REVENUE_RANGES as readonly unknown[]).includes(range)) return reply.status(400).send({ error: 'Invalid range' })
    return getListTagUserRevenue(resolved.listId, resolved.tagId, resolved.tag.members, range as (typeof USER_REVENUE_RANGES)[number])
  })

  // Grouped-mode counterpart of the votes route above — one row per referendum.
  fastify.get(`${base}/votes-by-referendum`, async (req, reply) => {
    const resolved = resolve(req, reply)
    if (!resolved) return
    const q = query(req)
    const offset = offsetParam(q)
    if (offset == null) return badOffset(reply)
    return getListTagVotesByReferendum(resolved.listId, resolved.tagId, resolved.tag.members, limitParam(q, 25), offset)
  })

  // The Governance tab: the members' locks, delegations, proxies, deposits and running
  // votes, together.
  fastify.get(`${base}/governance`, async (req, reply) => {
    const resolved = resolve(req, reply)
    if (!resolved) return
    if (!convictionSnapshotReady()) return notReady(reply, 'conviction-state')
    const { listId, tagId, tag } = resolved
    return getMembersGovernance(tag.members, `list-tag:${listId}:${tagId}:${membershipFingerprint(tag.members)}`)
  })

  // What the members wrote in the forum, in one list, newest first. The public surface
  // caches it as every other forum read; the viewer's own is never cached.
  fastify.get(`${base}/forum`, async (req, reply) => {
    const resolved = resolve(req, reply)
    if (!resolved) return
    if (!forumReady()) return notReady(reply, 'forum')
    const page = pageParams(query(req))
    if (!page) return reply.status(400).send({ error: `cursor must be a non-negative integer and limit 1-${MAX_LIMIT}` })
    if (base.startsWith('/explorer/')) reply.header('cache-control', FORUM_CACHE)
    const { listId, tagId, tag } = resolved
    return getMembersForum(tag.members, `list-tag:${listId}:${tagId}:${membershipFingerprint(tag.members)}`, page.offset, page.limit)
  })

  fastify.get(`${base}/counts`, async (req, reply) => {
    const resolved = resolve(req, reply)
    if (!resolved) return
    return getListTagTabCounts(resolved.listId, resolved.tagId, resolved.tag.members)
  })

  fastify.get(`${base}/list-count`, async (req, reply) => {
    const resolved = resolve(req, reply)
    if (!resolved) return
    const q = query(req)
    const listQuery = scopedListQuery(q)
    if (!listQuery) return reply.status(400).send({ error: `List tab must be one of ${listTabSchema.options.join(', ')}` })
    return getListTagListTotal(resolved.listId, resolved.tagId, resolved.tag.members, listQuery)
  })

  // The page's first reads in one request (services/scopeOverview.ts), each part the
  // standalone route's own call on the resolved membership.
  fastify.get(`${base}/overview`, async (req, reply) => {
    const resolved = resolve(req, reply)
    if (!resolved) return
    const { listId, tagId, tag } = resolved
    const lists = overviewListQueries()
    const overview = await buildScopeOverview({
      counts: () => getListTagTabCounts(listId, tagId, tag.members),
      activity: () => getListTagListTotal(listId, tagId, tag.members, lists.activity),
      votes: () => getListTagListTotal(listId, tagId, tag.members, lists.votes),
      presence: () => getListTagPositionsPresence(listId, tagId, tag.members),
    })
    if (!overviewComplete(overview)) reply.header('cache-control', 'no-store')
    return overview
  })

  fastify.get(`${base}/value-events`, async (req, reply) => {
    const resolved = resolve(req, reply)
    if (!resolved) return
    const q = query(req)
    return getListTagValueEvents(resolved.listId, resolved.tagId, resolved.tag.members, dateParam(q, 'from'), dateParam(q, 'to'))
  })
}

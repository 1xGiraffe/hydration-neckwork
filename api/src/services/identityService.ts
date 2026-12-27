import type { ClickHouseClient } from '../db/client.ts'
import { asJob } from './runningJobs.ts'
import { nameRank } from './searchNames.ts'

// On-chain identities snapshotted into price_data.account_identities from the
// Identity pallet of Hydration and of every other configured chain (the Polkadot
// and Kusama People chains, where both relays' identities now live). The set is
// small (~thousands) and changes slowly, so it lives in memory keyed by canonical
// account_id (0x + 64 hex) for O(1) display resolution on every accountRef.
// Refreshed on an interval so a re-snapshot is picked up without a restart.
//
// The pallet is keyed by AccountId, so one public key can hold a registration on
// several chains. The snapshot stamps each row with its chain's display priority
// (0 = Hydration) and the lowest one wins here, collapsing the table to a single
// name per account. Nothing downstream learns which chain that name came from.
//
// A testnet's names are free to mint, so a row from a testnet chain is never shown,
// whatever the configuration once snapshotted.
export interface AccountIdentity { display: string; verified: boolean; email: string; web: string; twitter: string }

/** Identity chain keys naming a Polkadot test network (Westend, Paseo, Rococo, Wococo). */
export function isTestnetIdentityChain(chain: string): boolean {
  return /(^|-)(westend|paseo|rococo|wococo)(-|$)/.test(chain)
}

/**
 * The chains whose registrar judgements count as standing (the forum's gates):
 * Hydration's own Identity pallet and the Polkadot and Kusama People chains.
 */
export const STANDING_IDENTITY_CHAINS: ReadonlySet<string> = new Set(['hydration', 'polkadot-people', 'kusama-people'])

let client: ClickHouseClient
const byAccount = new Map<string, AccountIdentity>()
const verifiedAccounts = new Set<string>()
let refreshTimer: ReturnType<typeof setInterval> | null = null
let loadInflight: Promise<void> | null = null

export function initIdentityService(c: ClickHouseClient): void { client = c }

// A display is any bytes its owner registered. Control characters draw as boxes and
// direction marks can reorder the text around a name, so neither is shown.
export function printableDisplay(display: string): string {
  return display.replace(/[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '').trim()
}

async function loadIdentitiesUncached(): Promise<void> {
  const res = await client.query({
    query: `
      SELECT chain, account_id, display, verified, email, web, twitter, priority
      FROM price_data.account_identities FINAL
      WHERE display != ''`,
    format: 'JSONEachRow',
  })
  const rows = await res.json<{ chain: string; account_id: string; display: string; verified: number; email: string; web: string; twitter: string; priority: number }>()
  // Winning (priority, chain) per account, so a second row for the same key can be
  // compared against the one already kept.
  const winner = new Map<string, { priority: number; chain: string }>()
  byAccount.clear()
  verifiedAccounts.clear()
  for (const r of rows) {
    if (!r.account_id) continue
    const accountId = r.account_id.toLowerCase()
    const priority = Number(r.priority ?? 0)
    const chain = r.chain ?? ''
    if (isTestnetIdentityChain(chain)) continue
    const display = printableDisplay(r.display)
    if (!display) continue
    if (r.verified === 1 && STANDING_IDENTITY_CHAINS.has(chain) && ownRegistration(r)) verifiedAccounts.add(accountId)
    // Chain key breaks a priority tie, so the resolved name never depends on the
    // order ClickHouse returned the rows in.
    const kept = winner.get(accountId)
    if (kept && (kept.priority < priority || (kept.priority === priority && kept.chain <= chain))) continue
    winner.set(accountId, { priority, chain })
    byAccount.set(accountId, { display, verified: r.verified === 1, email: r.email ?? '', web: r.web ?? '', twitter: r.twitter ?? '' })
  }
}

// A row is the account's own registration, a sub-identity named "Parent/Sub" that
// inherits its parent's judgement, or a bare username (never verified). Only the
// account's own registration carries contact fields, and a sub's display always
// holds a '/', so a row with contacts or without a '/' is the account's own; a
// verified row with neither is treated as a sub and does not count.
function ownRegistration(r: { display: string; email: string; web: string; twitter: string }): boolean {
  return !r.display.includes('/') || !!(r.email || r.web || r.twitter)
}

export function loadIdentities(): Promise<void> {
  if (loadInflight) return loadInflight
  const request = asJob('identities', loadIdentitiesUncached).finally(() => {
    if (loadInflight === request) loadInflight = null
  })
  loadInflight = request
  return request
}

// Refresh the in-memory identity map on an interval (default 5 min). Idempotent.
export function startIdentityRefresh(intervalMs = 5 * 60 * 1000): void {
  if (refreshTimer) return
  refreshTimer = setInterval(() => { loadIdentities().catch(() => { /* keep stale on error */ }) }, intervalMs)
  refreshTimer.unref()
}

export function stopIdentityRefresh(): void {
  if (!refreshTimer) return
  clearInterval(refreshTimer)
  refreshTimer = null
}

export function identityForAccount(accountId: string): AccountIdentity | null {
  if (!accountId) return null
  return byAccount.get(accountId.toLowerCase()) ?? null
}

/**
 * Whether the account holds its OWN registration with a registrar's Reasonable or
 * KnownGood judgement on Hydration or a Polkadot/Kusama People chain — not a
 * sub-identity, a username or a testnet name, which cost little to obtain. Any one
 * such chain counts, whichever chain's name the explorer displays.
 */
export function hasVerifiedIdentity(accountId: string): boolean {
  return !!accountId && verifiedAccounts.has(accountId.toLowerCase())
}

export function allIdentities(): { accountId: string; identity: AccountIdentity }[] {
  return [...byAccount].map(([accountId, identity]) => ({ accountId, identity }))
}

// Search the in-memory identity map by display name. The set is small (~thousands),
// so a linear scan is cheaper than a ClickHouse query. Ranked first and only then cut
// to `limit`: a cut during the scan dropped the account whose display IS the query
// whenever enough other names merely contained it. Among equal matches a verified name
// goes first, then the account in use (`activityRank`, lower is busier), then the
// shortest name, and the account id decides last, so the map's order never shows.
export function searchIdentitiesByDisplay(q: string, limit = 5, activityRank: (accountId: string) => number = () => 0): { accountId: string; identity: AccountIdentity }[] {
  const ranked: { accountId: string; identity: AccountIdentity; rank: number; activity: number }[] = []
  for (const [accountId, identity] of byAccount) {
    const rank = nameRank(identity.display, q)
    if (rank != null) ranked.push({ accountId, identity, rank, activity: activityRank(accountId) })
  }
  return ranked
    .sort((a, b) => a.rank - b.rank || Number(b.identity.verified) - Number(a.identity.verified)
      || (a.activity === b.activity ? 0 : a.activity - b.activity)
      || a.identity.display.length - b.identity.display.length || a.accountId.localeCompare(b.accountId))
    .slice(0, limit)
    .map(({ accountId, identity }) => ({ accountId, identity }))
}

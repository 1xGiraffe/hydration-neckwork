import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { getCollectiveMotions, getGovernanceOverview, getGovernanceReferenda, getReferenda, getReferendum, getTreasuryTips, parseReferendumPallet } from '../services/governanceService.ts'
import { referendumDeposits } from '../services/governanceDeposits.ts'
import { highlightDiscussions, subjectForumRef } from '../services/forumRead.ts'
import { forumReady } from '../services/forumStore.ts'
import { getNeedsVote } from '../services/governanceRead.ts'
import { extrinsicEncoded } from '../services/extrinsicBytes.ts'
import { evmTransactionReceipt } from '../services/evmReceipt.ts'
import {
  getStats, getRecentBlocks, getBlock, getRecentExtrinsics, getExtrinsic, getExtrinsicAt,
  getExtrinsicActivity, getBlockActivity,
  getHolders, getAddress, getAddressHistory, search, getAssets, getAssetFilterOptions, getFilterNames, getAccounts, getDcaSchedule, getDcaScheduleIdAt, getDcaExecution,
  getIntentOrder,
  getRecentEvents, getEventAt, getTradeDetail, getTradeDetailByEvent, getRecentActivity, getGlobalActivityTotal, getMoneyMarket, getAssetDetail, getAssetDcas, getAssetLimitOrders, getXcDestination, getAssetActivity, getDailyActivity, getDailyAccounts, getListCounts, getTag, getTagMemberAccounts,
  getAddressActivity, getAddressExtrinsics, getAddressEvents, getAddressTabCounts, getTagTabCounts,
  getAddressListTotal, getTagListTotal, getDirectoryActivityCounts, DIRECTORY_ACTIVITY_KEYS_MAX,
  getAddressValueEvents, getTagValueEvents, getAddressActivityMark, getTagActivityMark, tagMembers,
  getAssetPriceWindow, getAddressHistoryWindow, getAddressLiquidityHistory, getAddressMoneyMarketHistory, getTagHistoryWindow, getTagLiquidityHistory, getAddressVolumeHistory, getTagVolumeHistory,
  getTagActivity, getTagExtrinsics, getTagEvents,
  getAddressVotes, getTagVotes, getTagVotesByReferendum,
  getAddressRevenueBreakdown, getTagRevenueBreakdown, getAddressUserRevenue, getTagUserRevenue, USER_REVENUE_RANGES, getAddressMoneyMarketEarned,
  describeLookupMiss,
  isLocatedActivityRequest,
  mmMarkets,
  mmMarketByKey,
  normalizeAccountSort,
  type AccountSort,
  type ActivityPageOptions,
  blockFloorBound,
  blockTimestampOf,
  activitySettledHead,
  ACTIVITY_CEILING_SETTLE_BLOCKS,
  type EventListFilters,
  type ExtrinsicListFilters,
  type ScopedListQuery,
  type ScopedListTab,
  type ValueListFilters,
} from '../services/explorerService.ts'
import { accountFlightScope, findCrosschain, flightRows, getJourney, tagFlightScope, withFlights } from '../services/crosschainFlights.ts'
import { journeyIdOf } from '../services/crosschainJourneys.ts'
import { HDX_WINDOW_CHARTS, getHdxChartWindow, getHdxDashboard } from '../services/hdxService.ts'
import { FLOW_CURSOR_RE, REVENUE_RANGES, getRevenueDashboard, getRevenueFlow, getStakerDistributions, getUserRevenueDashboard, getUserRevenueFlow, getUserRevenueSummary } from '../services/revenueService.ts'
import { withAssetVolume24h } from '../services/volumeHistory.ts'
import { HOLLAR_WINDOW_CHARTS, getHollarChartWindow, getHollarDashboard } from '../services/hollarService.ts'
import { DEFAULT_WINDOW_POINTS, windowSchema } from './windowQuery.ts'
import { markUnfinishedShared } from './unfinishedPage.ts'
import { getExplorerYields } from '../services/positionYield.ts'
import { getAccountJuicerPositions, getJuicerDashboard } from '../services/juicerService.ts'
import { getAccountBilPositions, getBilDashboard } from '../services/bilService.ts'
import { getAccountBondPositions, getBondDashboard } from '../services/bondService.ts'
import {
  getAddressLiquidityRewards, getAddressOrderHistory, getAddressPositionsPresence,
  getTagLiquidityRewards, getTagOrderHistory, getTagPositionsPresence, type OrderHistoryQuery,
} from '../services/positionsPresence.ts'
import { ORDER_HISTORY_MAX_LIMIT } from '../services/orderHistory.ts'
import { OVERVIEW_LIST_QUERIES, buildScopeOverview, overviewComplete } from '../services/scopeOverview.ts'
import { normalizeAddress } from '../services/addressIdentity.ts'
import { getIceDashboard, getOpenIntents } from '../services/iceService.ts'
import { getSecurityDashboard, getTechCommittee } from '../services/securityService.ts'
import { getWithdrawLimitBreakdown } from '../services/withdrawLimitBreakdown.ts'
import { getWormholeBridgeDetail } from '../services/wormholeNttService.ts'
import { countLiquiditySources } from '../services/poolService.ts'
import { ACCOUNT_AFFINITY_BUSY_CODE, getCloseAccounts, getCloseAccountsForTag } from '../services/accountAffinityService.ts'

// The wire vocabulary the explorer sends. 'stake' is the URL/product word; the
// activity builders below still speak the row type 'staking', so it is translated
// once here rather than in the eight places the service branches on it.
// Exported so the notification rule registry's own copy (which must stay free
// of this module's route/service imports) can be pinned equal to it by test.
export const activityTypes = ['all', 'transfer', 'trade', 'dca', 'liquidity', 'mm', 'xcm', 'stake', 'vote', 'otc', 'bond', 'intent', 'xcswap', 'juicer', 'bil']
const ACTIVITY_TYPE_ALIASES: Record<string, string> = { stake: 'staking' }
export const uint32Param = z.coerce.number().int().min(0).max(0xffff_ffff)

// Public list endpoints never render more than 100 rows at once. A modest hard
// cap prevents a single request from multiplying the feed candidate scans.
const limitSchema = z.coerce.number().int().min(1).max(250).optional()
// `updates` is an accepted alias for this sort, from when the column was
// labelled for the balance-observation count, so an old link still resolves.
const accountSortSchema = z.enum(['value', 'supplied', 'borrowed', 'health', 'identity', 'activity', 'updates', 'volume', 'liquidation', 'revenue', 'user-revenue'])
// The User Revenue tabs' range (account, tag and list-tag routes share it).
export const userRevenueRangeQuery = z.object({ range: z.enum(USER_REVENUE_RANGES).default('all') })

// Exported so the viewer-fold accounts route (routes/user.ts) validates `sort` the
// exact same way the public directory does — same precedent as offsetParam/limitParam.
export function accountSortParam(q: Record<string, unknown>): AccountSort {
  const sort = accountSortSchema.safeParse(q.sort)
  return (sort.success ? normalizeAccountSort(sort.data) : 'value') as AccountSort
}
const addressParam = z.object({ address: z.string().min(1).max(128) })
// Chart-zoom refinement window, in exact block space (the base series carries
// its end-of-bucket block heights, so no timestamp->height scan is needed).
export const historyWindowSchema = z.object({
  fromBlock: z.coerce.number().int().min(0).max(0xffff_ffff),
  toBlock: z.coerce.number().int().min(1).max(0xffff_ffff),
}).refine(w => w.toBlock > w.fromBlock, { message: 'toBlock must exceed fromBlock' })
// The same window where it is optional (the address value, LP and money-market
// histories, the tag LP history):
// neither bound → the whole range (`{}`), a valid pair → that window, anything
// else → null (400).
export function optionalHistoryWindow(q: Record<string, unknown>): { window?: { fromBlock: number; toBlock: number } } | null {
  if (q.fromBlock == null && q.toBlock == null) return {}
  const w = historyWindowSchema.safeParse(q)
  return w.success ? { window: w.data } : null
}
const analyzableAddressParam = z.object({ address: z.string().min(3).max(128) })
const tagParam = z.object({ tagId: z.string().min(1).max(64) })
// The multi-source categories assemble one candidate window per source, classify
// it and page in Node, so their cost grows with depth and the window they need
// grows with it too. This is the deepest offset every one of them was measured to
// answer, with and without the page's default $10 floor — at offset 2500: trade
// 0.3/0.8s, mm 1.5/1.8s, liquidity 1.2/4.7s, transfer 1.9/6.6s, xcm 3.3/8.1s,
// all 10.0/9.9s. At 5000 the merged and trade feeds already refuse (their windows
// widen past the candidate ceiling), so pages past this one were advertised and
// then answered 503 — 10,000 offered four times the pages the feed can serve.
const MAX_ACTIVITY_OFFSET = 2_500
// A single bound across every category either starves the cheap tabs or lets the
// expensive ones time out. The deep set is the categories the feed pages in SQL
// from one small source — vote_activity 121,092 rows, staking_activity 192,060,
// otc_activity 4,473 — so a deep offset cannot explode no matter how far it is
// pushed: measured at offset 190,000, vote 0.11s, staking 1.26s, otc 0.19s.
//
// `vote` merges a SECOND source into that page (the collective Council/Technical
// Committee votes, a few thousand events all-time), which costs a deep page the
// small source's own depth on top of the page size — bounded by that source, never
// by the offset, because the merge translates ranks instead of reading both
// sources to `offset + limit` (getVoteFeedRows).
//
// This is what withheld /activity?tab=vote&page=490: the vote feed is 4,844 pages of
// 25 and 92% of them sat behind a cap that costs it 51ms to serve.
const MAX_NARROW_ACTIVITY_OFFSET = 250_000
const NARROW_ACTIVITY_TYPES = new Set(['vote', 'staking', 'otc', 'bond', 'intent', 'xcswap', 'juicer', 'bil'])
export const maxActivityOffsetFor = (type: string) =>
  NARROW_ACTIVITY_TYPES.has(type) ? MAX_NARROW_ACTIVITY_OFFSET : MAX_ACTIVITY_OFFSET
// A WINDOWED account/tag activity request — one carrying a min-USD floor, the single
// filter no count arm states, so it is still assembled by growing one candidate window
// until the classified feed ends or the ceiling is reached, and paged only from the rows
// above that window's frontier. Those are the same rows its published (partial) total
// counts, so the bound only has to stay above any length that total can reach: ten
// sources at the 90k candidate ceiling each.
const MAX_WINDOWED_ACTIVITY_OFFSET = 900_000
// A LOCATED request is not bounded by depth at all: SQL counts the feed and finds the
// ≤ limit blocks the page's ranks sit in, so the work is the feed's own size and an
// offset near the end costs what one near the start does. The bound only has to stay
// above any total this path publishes — the longest feeds indexed are the busiest
// trader's 1.22M merged activities (counted in 7.7s, pages 3.3s at every depth) and the
// routerex pallet's 1.70M liquidity rows (0.106s / 0.232s at offset 899,999) — and a
// pool account read as its venue, which locates its ranks by block-bucket counts over
// its own keyed sources: the Omnipool's ~8.1M trades and liquidity actions, growing by
// ~50k a week.
const MAX_LOCATED_ACTIVITY_OFFSET = 20_000_000
// An action or a token does not change which bound applies: both are counted exactly,
// so a filtered feed is servable to the end of the total it publishes just like the
// unfiltered one. A per-account refusal (a structural pot whose transfer subordination
// exceeds the query memory ceiling) still falls back to the window at request time, and
// that request answers 503 "narrow the filter" past the window's reach rather than the
// 400 a static bound would have given it — the same answer the unfiltered feed of those
// pots already gives.
export const maxScopedActivityOffsetFor = (q: Record<string, unknown>, type: string) =>
  isLocatedActivityRequest(type, valueFilters(q))
    ? MAX_LOCATED_ACTIVITY_OFFSET : MAX_WINDOWED_ACTIVITY_OFFSET
const activityOffsetSchema = z.coerce.number().int().min(0).max(MAX_LOCATED_ACTIVITY_OFFSET).optional()
const dateRe = /^\d{4}-\d{2}-\d{2}$/
export function dateParam(q: Record<string, unknown>, key: string): string | undefined {
  const v = q[key]
  return typeof v === 'string' && isCalendarDay(v) ? v : undefined
}
// The plain SQL-paged lists (blocks, extrinsics, events, accounts, holders,
// referenda, DCA executions) page by ClickHouse LIMIT/OFFSET, whose cost is linear
// in the offset: skipping N rows still reads N rows of the projection. Measured on
// the events feed's own columns — offset 20M 2.4s, 50M 5.9s, 100M 11.0s — so the
// bound keeps a page inside the client's 20s execution budget with room to spare.
// Every block (13.3M) and signed extrinsic (4.5M) is reachable; the 302.9M-row
// events feed is not, which its pager states rather than offering the pages.
const MAX_LIST_OFFSET = 20_000_000
const listOffsetSchema = z.coerce.number().int().min(0).max(MAX_LIST_OFFSET).optional()
// null = out of range. Refused rather than quietly answered with page one, which
// would serve a stale or hand-edited page number the newest rows under the
// reader's page number.
// Exported (with the parsers below it) so the user-tag aggregate routes
// (routes/user.ts) accept and validate the same query params the system
// tag/address routes do, through the exact same code — see that file's
// list-tag routes for why sharing beats reimplementing.
export function offsetParam(q: Record<string, unknown>): number | null {
  const n = listOffsetSchema.safeParse(q.offset)
  return n.success ? n.data ?? 0 : null
}
export function badOffset(reply: FastifyReply): FastifyReply {
  return reply.status(400).send({ error: `Offset must be between 0 and ${MAX_LIST_OFFSET}` })
}
export function limitParam(q: Record<string, unknown>, fallback: number): number {
  const n = limitSchema.safeParse(q.limit)
  return n.success ? n.data ?? fallback : fallback
}
// The order-history page query (address, tag and list-tag twins): `kind` all|dca|limit,
// `offset`, `limit` (default 25, at most ORDER_HISTORY_MAX_LIMIT). Null on a bad value.
const orderHistoryQuerySchema = z.object({
  kind: z.enum(['all', 'dca', 'limit']).default('all'),
  offset: listOffsetSchema.default(0),
  limit: z.coerce.number().int().min(1).max(ORDER_HISTORY_MAX_LIMIT).default(25),
})
export function orderHistoryQuery(q: Record<string, unknown>): OrderHistoryQuery | null {
  const parsed = orderHistoryQuerySchema.safeParse(q)
  return parsed.success ? { kind: parsed.data.kind, offset: parsed.data.offset ?? 0, limit: parsed.data.limit } : null
}
export function textParam(q: Record<string, unknown>, key: string, max = 128): string | undefined {
  const v = q[key]
  return typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : undefined
}
export function numParam(q: Record<string, unknown>, key: string): number | undefined {
  const n = z.coerce.number().finite().min(0).safeParse(q[key])
  return n.success ? n.data : undefined
}
export function valueFilters(q: Record<string, unknown>): ValueListFilters {
  const unit = q.unit === 'token' ? 'token' : 'usd'
  // named / unnamed: whether the explorer can put a name to the row's actor
  // (see accountIsNamed). Anything else is no filter at all.
  const identity = q.identity === 'named' || q.identity === 'unnamed' ? q.identity : undefined
  // A configured market key, money-market type only — unusableFilterParam refuses
  // any other value before a reader gets here.
  const market = typeof q.market === 'string' && mmMarketByKey(q.market) ? q.market : undefined
  return {
    token: textParam(q, 'token', 64),
    min: numParam(q, 'min'),
    // Always in USD — protocol revenue has no token denomination to choose, so it
    // deliberately does not read `unit`.
    minRevenue: numParam(q, 'minRevenue'),
    unit,
    ...(identity ? { identity } : {}),
    ...(market ? { market } : {}),
  }
}

export function activityTypeParam(query: Record<string, unknown>): string {
  const t = typeof query.type === 'string' && activityTypes.includes(query.type) ? query.type : 'all'
  return ACTIVITY_TYPE_ALIASES[t] ?? t
}

// The daily bars take the same wire type as the feed, translated the same way: the
// histogram branches on the row type ('staking'), so an untranslated 'stake' fell
// through to the merged count and the Stake chart drew every category's bars.
export function dailyActivityFilters<T extends { type?: string }>(filters: T): T {
  return filters.type == null ? filters : { ...filters, type: ACTIVITY_TYPE_ALIASES[filters.type] ?? filters.type }
}

// A supplied filter the server cannot honour is never dropped in silence: an
// unrecognized `type` falling back to `all` would answer with the UNFILTERED total
// under the caller's own filtered parameters, and a malformed `min`/`unit`/`from`/
// `to` would simply vanish. Silently widening a request is a wrong answer wearing the
// caller's query string — strictly worse than refusing it — so every shared list
// filter is validated once, here, for every route this plugin owns.
//
// Only a value that was SUPPLIED and cannot be honoured is an error; an absent or
// empty parameter still means "unfiltered", which is what the UI sends when it
// clears a chip. The parsers below are the exact acceptance rules the readers
// (`activityTypeParam`, `valueFilters`, `dateParam`) apply, so a value that passes
// here is a value that reaches ClickHouse.
const FILTER_PARAM_RULES: { key: string; accepts: (raw: string) => boolean; expected: string }[] = [
  { key: 'type', accepts: raw => activityTypes.includes(raw), expected: activityTypes.join(', ') },
  { key: 'unit', accepts: raw => raw === 'usd' || raw === 'token', expected: 'usd, token' },
  // Any finite number is honourable: a negative floor selects every row, which is
  // exactly what `numParam` already resolves it to. Only a value that is not a
  // number at all would silently disappear.
  { key: 'min', accepts: raw => z.coerce.number().finite().safeParse(raw).success, expected: 'a number' },
  // Same rule as `min`, and for the same reason: a floor that is not a number at all
  // would silently widen the request to every row.
  { key: 'minRevenue', accepts: raw => z.coerce.number().finite().safeParse(raw).success, expected: 'a number' },
  { key: 'from', accepts: raw => isCalendarDay(raw), expected: 'YYYY-MM-DD' },
  { key: 'to', accepts: raw => isCalendarDay(raw), expected: 'YYYY-MM-DD' },
  // `asset` is the activity feed's SCOPE, not one of its filters, which makes
  // dropping it the worst failure of the set: an unparseable id falls through to
  // the chain-wide builder, and an asset-scoped question comes back answered
  // globally under the caller's own `asset=`.
  { key: 'asset', accepts: raw => uint32Param.safeParse(raw).success, expected: 'an asset id' },
]

// A real calendar day, not merely the shape of one: `2025-02-30` matches the regex
// but round-trips to March, and `dateParam` drops it. Same rule, one definition.
function isCalendarDay(raw: string): boolean {
  if (!dateRe.test(raw)) return false
  const parsed = new Date(`${raw}T00:00:00.000Z`)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === raw
}

// null = every supplied filter is usable.
export function unusableFilterParam(query: Record<string, unknown>): { key: string; expected: string } | null {
  for (const rule of FILTER_PARAM_RULES) {
    const raw = query[rule.key]
    if (raw == null || raw === '') continue
    if (typeof raw !== 'string' || !rule.accepts(raw)) return { key: rule.key, expected: rule.expected }
  }
  // `market` names one isolated money market, so it only means something on the
  // money-market feed: a configured key (MM_MARKETS) under `type=mm`. A market on
  // any other type (or none) would be a filter that silently empties or ignores.
  const market = query.market
  if (market != null && market !== '') {
    const expected = `${mmMarkets().map(m => m.key).join(', ')} (with type=mm)`
    if (typeof market !== 'string' || !mmMarketByKey(market) || query.type !== 'mm') return { key: 'market', expected }
  }
  return null
}

// The global feed's opt-in reader options, both off unless asked for: `finalized=1`
// serves settled rows only (no pending-head or transaction-pool rows on page 0) and
// `revenue=0` skips the protocol-revenue enrichment. A consumer that wants neither
// (the public API's trade feed) asks for both; every other value leaves the default,
// so nothing changes for an existing caller.
export function activityPageOptionsParam(query: Record<string, unknown>): ActivityPageOptions {
  return {
    ...(query.finalized === '1' || query.finalized === 'true' ? { finalizedOnly: true } : {}),
    ...(query.revenue === '0' || query.revenue === 'false' ? { revenue: false } : {}),
  }
}

// `toBlock=<height>`: the global TRADE feed's block ceiling — the window ends with that
// block (inclusive), so a cursor reader walks history backwards one bounded window at a
// time instead of paging an ever deeper one. Only at or below the indexed head (the
// window under it can then no longer gain rows, so it is cached as a closed window), only
// for `type=trade` (the family whose sources all bound by the shared time window), and
// in place of a `to` day, and only for the UNFILTERED family: a value, token, identity or
// action filter sends the sources to their exact walks, which a bounded window does not
// make cheap (a ceiling with a $50k floor measured 25.8 s). The ceiling must also sit
// ACTIVITY_CEILING_SETTLE_BLOCKS below the settled head (activitySettledHead), so
// the closed window it opens can no longer gain a row. `fromBlock=<height>` (with toBlock, in place of a `from` day)
// floors the same window: the sources read newest-first by block height, and a ceiling
// alone leaves each of them a top-N over every block below it, where a block range
// reads that range's granules only. null = no ceiling asked for.
export async function activityCeilingParam(query: Record<string, unknown>, type: string): Promise<{ to: string; from?: string } | { error: string } | null> {
  if ((query.toBlock == null || query.toBlock === '') && query.fromBlock != null && query.fromBlock !== '') return { error: 'fromBlock needs toBlock' }
  if (query.toBlock == null || query.toBlock === '') return null
  const parsed = uint32Param.safeParse(query.toBlock)
  if (!parsed.success) return { error: 'toBlock must be a block height' }
  if (type !== 'trade') return { error: "toBlock pages the trade feed only (type=trade)" }
  if (query.to != null && query.to !== '') return { error: 'toBlock replaces to; send one of them' }
  for (const key of ['min', 'minRevenue', 'token', 'action', 'identity', 'market']) {
    if (query[key] != null && query[key] !== '') return { error: `toBlock pages the unfiltered trade feed only (no ${key})` }
  }
  if (query.unit === 'token') return { error: 'toBlock pages the unfiltered trade feed only (no unit)' }
  if (parsed.data > await activitySettledHead() - ACTIVITY_CEILING_SETTLE_BLOCKS) return { error: 'toBlock is not yet settled (too close to the indexed head)' }
  const timestamp = await blockTimestampOf(parsed.data)
  if (!timestamp) return { error: 'toBlock names a block that is not indexed' }
  const to = blockFloorBound({ height: parsed.data, timestamp })
  if (!to) return { error: 'toBlock names a block that is not indexed' }
  if (query.fromBlock == null || query.fromBlock === '') return { to }
  const floor = uint32Param.safeParse(query.fromBlock)
  if (!floor.success || floor.data > parsed.data) return { error: 'fromBlock must be a block height at or below toBlock' }
  if (query.from != null && query.from !== '') return { error: 'fromBlock replaces from; send one of them' }
  const floorTimestamp = await blockTimestampOf(floor.data)
  const from = floorTimestamp ? blockFloorBound({ height: floor.data, timestamp: floorTimestamp }) : null
  return from ? { to, from } : { error: 'fromBlock names a block that is not indexed' }
}

// null = out of range for this feed. The bound depends on the category, so callers
// that know their type pass it; the rest get the conservative wide-feed bound.
export function activityOffsetParam(query: Record<string, unknown>, type = 'all'): number | null {
  return boundedActivityOffset(query, maxActivityOffsetFor(type))
}

export function boundedActivityOffset(query: Record<string, unknown>, max: number): number | null {
  const parsed = activityOffsetSchema.safeParse(query.offset)
  if (!parsed.success) return null
  const offset = parsed.data ?? 0
  return offset <= max ? offset : null
}

// The list a detail-page pager is sizing itself against.
export const listTabSchema = z.enum(['activity', 'extrinsics', 'events', 'votes'])
export function scopedListQuery(q: Record<string, unknown>): ScopedListQuery | null {
  const tab = listTabSchema.safeParse(q.tab)
  if (!tab.success) return null
  return {
    tab: tab.data satisfies ScopedListTab,
    type: activityTypeParam(q),
    action: textParam(q, 'action', 32),
    value: valueFilters(q),
    extrinsic: extrinsicFilters(q),
    event: eventFilters(q),
    from: dateParam(q, 'from'),
    to: dateParam(q, 'to'),
  }
}

export function extrinsicFilters(query: Record<string, unknown>): ExtrinsicListFilters {
  const result = query.result === 'success' || query.result === 'failed' ? query.result : undefined
  const origin = query.origin === 'signed' || query.origin === 'proxy' || query.origin === 'multisig' ? query.origin : undefined
  return { call: textParam(query, 'call', 128), result, origin }
}

export function eventFilters(query: Record<string, unknown>): EventListFilters {
  return { event: textParam(query, 'event', 128) }
}

/** The two list totals a detail page's overview badges its tabs with, as the page asks them. */
export function overviewListQueries(): { activity: ScopedListQuery; votes: ScopedListQuery } {
  return {
    activity: scopedListQuery({ ...OVERVIEW_LIST_QUERIES.activity })!,
    votes: scopedListQuery({ ...OVERVIEW_LIST_QUERIES.votes })!,
  }
}

// A detail payload with its scope's activity mark beside it (getAddressActivityMark):
// read concurrently, outside the payload's own cache, and left off when it cannot be
// read, so the page falls back to polling its lists rather than holding them still.
async function withActivityMark<T extends object>(detail: Promise<T | null>, mark: Promise<number | null> | null): Promise<(T & { activityMark?: number }) | null> {
  const [value, activityMark] = await Promise.all([detail, mark ? mark.catch(() => null) : null])
  if (!value) return null
  return activityMark != null && activityMark > 0 ? { ...value, activityMark } : value
}

async function closeAccountsResponse<T>(reply: FastifyReply, load: () => Promise<T | null>, notFoundError: string): Promise<T | FastifyReply> {
  try {
    const result = await load()
    return result ?? reply.status(404).send({ error: notFoundError })
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === ACCOUNT_AFFINITY_BUSY_CODE) {
      reply.header('Retry-After', '5')
      return reply.status(503).send({ error: 'Close-account analysis is busy; retry shortly' })
    }
    throw error
  }
}

export async function explorerRoutes(fastify: FastifyInstance) {
  // Refuse a filter this plugin cannot honour before any route reads it, so no
  // response can carry the caller's filter parameters over a wider answer.
  fastify.addHook('preHandler', async (req, reply) => {
    const bad = unusableFilterParam(req.query as Record<string, unknown>)
    if (bad) return reply.status(400).send({ error: `Invalid ${bad.key}; expected ${bad.expected}` })
  })

  fastify.get('/explorer/stats', async () => getStats())

  // `fields=filter` serves the id/symbol/name projection the activity token combo
  // needs; every other value (and an absent one) serves the full directory the
  // Assets page renders. Both shapes are the same ordered option list, so a caller
  // can narrow the payload without changing what it can offer.
  // The full directory carries each row's 24h asset volume (volumeHistory.ts).
  fastify.get('/explorer/assets', async req =>
    (req.query as { fields?: string })?.fields === 'filter' ? getAssetFilterOptions() : withAssetVolume24h(await getAssets()))

  // The call/event names present in the indexed data, so the Extrinsics/Events
  // filter boxes and the alert form can offer them. Shared across every caller
  // and cached an hour server-side (and the same in the browser — see
  // CACHE_CONTROL in server.ts): a name list moves only with a runtime upgrade.
  fastify.get('/explorer/filter-names', async () => getFilterNames())

  fastify.get('/explorer/accounts', async (req, reply) => {
    const q = req.query as Record<string, unknown>
    const limit = limitParam(q, 50)
    const offset = offsetParam(q)
    if (offset == null) return badOffset(reply)
    return getAccounts(offset, limit, accountSortParam(q))
  })

  // Activity totals for directory rows the swept ranking has not counted, asked
  // for by the table for exactly the rows it renders (see getDirectoryActivityCounts).
  // `keys` is a comma list of row keys (account ids / system tag ids). Never cached
  // by the browser: the answer changes as the lane finishes, and the table polls
  // with the keys still pending.
  fastify.get('/explorer/accounts/activity-counts', async (req, reply) => {
    const raw = (req.query as { keys?: unknown }).keys
    if (typeof raw !== 'string' || raw.length > 6_000) return reply.status(400).send({ error: 'Invalid keys' })
    const keys = raw.split(',').map(k => k.trim().toLowerCase()).filter(Boolean)
    if (!keys.length || keys.length > DIRECTORY_ACTIVITY_KEYS_MAX) return reply.status(400).send({ error: `keys must list 1–${DIRECTORY_ACTIVITY_KEYS_MAX} row keys` })
    reply.header('cache-control', 'no-store')
    return getDirectoryActivityCounts(keys)
  })

  fastify.get('/explorer/daily/:scope', async (req, reply) => {
    const params = z.object({ scope: z.enum(['extrinsics', 'events', 'activity']) }).safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid scope' })
    // Optional filters so the chart can mirror the activity page's tab + filters.
    const q = z.object({ type: z.string().max(20).optional(), action: z.string().max(40).optional(), token: z.string().max(40).optional(), market: z.string().max(40).optional() }).safeParse(req.query)
    return getDailyActivity(params.data.scope, q.success ? dailyActivityFilters(q.data) : {})
  })

  fastify.get('/explorer/accounts-daily', async () => getDailyAccounts())

  // Row totals for the Blocks/Extrinsics/Events pagers, plus the deepest offset
  // those lists serve, so a pager numbers only pages it can actually fetch instead
  // of dividing a 302.9M-row total by the page size and offering the rest.
  fastify.get('/explorer/counts', async () => ({ ...await getListCounts(), maxOffset: MAX_LIST_OFFSET }))

  fastify.get('/explorer/blocks', async (req, reply) => {
    const q = req.query as Record<string, unknown>
    const offset = offsetParam(q)
    if (offset == null) return badOffset(reply)
    return getRecentBlocks(limitParam(q, 25), offset)
  })

  // A lookup addressed by block coordinates found nothing. The body says
  // whether the BLOCK is in the index yet (describeLookupMiss), because a
  // client cannot otherwise tell the two misses apart: raw-live follows the
  // FINALIZED head, so a page linked from a wallet the moment it acted is
  // asking about a block that is ~46s of finality (plus <1s of indexing) from
  // being readable, while a mistyped
  // or stale id is asking about a block that is already there. The first is
  // worth waiting for and the second must fail fast — see
  // explorer-ui/src/queryRetry.ts for the other half of this contract.
  const notIndexedYet = async (reply: FastifyReply, height: number, error: string) =>
    reply.status(404).send({ error, ...(await describeLookupMiss(height)) })

  fastify.get('/explorer/block/:height', async (req, reply) => {
    const params = z.object({ height: uint32Param }).safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid block height' })
    const block = await getBlock(params.data.height)
    if (!block) return notIndexedYet(reply, params.data.height, 'Block not found')
    return block
  })

  fastify.get('/explorer/block/:height/activity', async (req, reply) => {
    const params = z.object({ height: uint32Param }).safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid block height' })
    const block = await getBlock(params.data.height)
    if (!block) return notIndexedYet(reply, params.data.height, 'Block not found')
    return getBlockActivity(params.data.height)
  })

  fastify.get('/explorer/extrinsics', async (req, reply) => {
    const q = req.query as Record<string, unknown>
    const limit = limitParam(q, 25)
    const signedOnly = q.signedOnly === 'true' || q.signedOnly === '1'
    const offset = offsetParam(q)
    if (offset == null) return badOffset(reply)
    return getRecentExtrinsics(limit, signedOnly, dateParam(q, 'from'), dateParam(q, 'to'), offset, extrinsicFilters(q))
  })

  // Referendum detail. Hydration has voted through two pallets that both index from
  // 0 (Democracy 0-206, OpenGov 0-369), so the pallet is part of the identity — an
  // index alone would show two different referenda under one URL.
  fastify.get('/explorer/referendum/:pallet/:index', async (req, reply) => {
    const params = z.object({ pallet: z.string(), index: uint32Param }).safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid referendum reference' })
    const pallet = parseReferendumPallet(params.data.pallet)
    if (!pallet) return reply.status(400).send({ error: "Referendum pallet must be 'opengov' or 'democracy'" })
    const limit = limitParam(req.query as Record<string, unknown>, 500)
    const detail = await getReferendum(pallet, params.data.index, limit)
    if (!detail) return reply.status(404).send({ error: 'Referendum not found' })
    // The forum record (description post, thread, counts) from the in-memory forum
    // store; the body itself is /explorer/forum/post/:postId.
    // null until the forum store has loaded — never an empty record that reads as real.
    // Its deposits are read at serve time from their one-block ledger (a refund lands long
    // after the detail's own cache window began); Democracy predates them.
    const deposits = pallet === 'opengov' ? await referendumDeposits(params.data.index) : null
    return { ...detail, forum: forumReady() ? subjectForumRef(`${pallet}:${params.data.index}`) : null, deposits }
  })

  // The /governance page: live OpenGov cards + per-body counts, and the latest
  // discussions from the forum store.
  fastify.get('/explorer/governance', async () => ({
    ...await getGovernanceOverview(),
    discussions: forumReady() ? highlightDiscussions(5) : null,
    // The live referenda by their next deadline (decision/confirm end, or timeout).
    endingSoon: (await getNeedsVote([])).referenda,
  }))

  // The unified referendum directory (OpenGov + the historical Democracy),
  // filterable and exactly counted — the page's tables.
  fastify.get('/explorer/governance/referenda', async (req, reply) => {
    const q = req.query as Record<string, unknown>
    const pallet = parseReferendumPallet(q.pallet ?? 'opengov')
    if (!pallet) return reply.status(400).send({ error: "Referendum pallet must be 'opengov' or 'democracy'" })
    const offset = offsetParam(q)
    if (offset == null) return badOffset(reply)
    const status = typeof q.status === 'string' && q.status.length <= 24 ? q.status : undefined
    const track = typeof q.track === 'string' && /^\d+$/.test(q.track) ? Number(q.track) : undefined
    const page = await getGovernanceReferenda(pallet, status, track, limitParam(q, 25), offset)
    // Each row's comment count from the in-memory forum store.
    return {
      ...page,
      rows: page.rows.map(row => {
        if (!forumReady()) return { ...row, commentsCount: null }
        const f = subjectForumRef(`${row.pallet}:${row.index}`)
        return { ...row, commentsCount: f.commentsCount }
      }),
    }
  })

  fastify.get('/explorer/governance/motions', async (req, reply) => {
    const q = req.query as Record<string, unknown>
    const body = q.body === 'council' ? 'council' as const : q.body === 'tc' ? 'tc' as const : null
    if (!body) return reply.status(400).send({ error: "Motion body must be 'tc' or 'council'" })
    const offset = offsetParam(q)
    if (offset == null) return badOffset(reply)
    return getCollectiveMotions(body, limitParam(q, 25), offset)
  })

  fastify.get('/explorer/governance/tips', async (req, reply) => {
    const q = req.query as Record<string, unknown>
    const offset = offsetParam(q)
    if (offset == null) return badOffset(reply)
    return getTreasuryTips(limitParam(q, 25), offset)
  })

  fastify.get('/explorer/referenda', async (req, reply) => {
    const q = req.query as Record<string, unknown>
    const offset = offsetParam(q)
    if (offset == null) return badOffset(reply)
    return getReferenda(limitParam(q, 100), offset)
  })

  fastify.get('/explorer/extrinsic/:hash', async (req, reply) => {
    const params = z.object({ hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) }).safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid extrinsic hash' })
    const ext = await getExtrinsic(params.data.hash)
    // A hash names no block, so this miss cannot say whether the block is
    // indexed yet. It barely needs to: getExtrinsic answers from the pending
    // layer and the transaction pool, which cover the whole pre-finality window.
    if (!ext) return reply.status(404).send({ error: 'Extrinsic not found' })
    return ext
  })

  fastify.get('/explorer/extrinsic/:hash/activity', async (req, reply) => {
    const params = z.object({ hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) }).safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid extrinsic hash' })
    const ext = await getExtrinsic(params.data.hash)
    if (!ext) return reply.status(404).send({ error: 'Extrinsic not found' })
    return getExtrinsicActivity(ext.blockHeight, ext.index)
  })

  // Design routes extrinsics as height-index (#/extrinsic/12345-2).
  fastify.get('/explorer/dca/:scheduleId', async (req, reply) => {
    // Schedule ids start at 0 on-chain.
    const params = z.object({ scheduleId: z.coerce.number().int().nonnegative() }).safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid schedule id' })
    const q = req.query as Record<string, unknown>
    const offset = offsetParam(q)
    if (offset == null) return badOffset(reply)
    const detail = await getDcaSchedule(params.data.scheduleId, offset, limitParam(q, 25))
    if (!detail) return reply.status(404).send({ error: 'DCA schedule not found' })
    return detail
  })

  // An ICE intent (limit order / DCA intent), addressed by its u128 id as a decimal
  // string. A miss is described, never negatively cached (see getIntentOrder).
  fastify.get('/explorer/intent/:intentId', async (req, reply) => {
    // A u128 spans 39 decimal digits without filling them: '9'×39 passes the width
    // check and reaches toUInt128 in getIntentOrders, which ClickHouse refuses — a
    // 500 for a malformed id. Bound the value too. The refinement repeats the digit
    // test because zod still runs it over a value the regex already rejected, and
    // BigInt throws on a non-numeral.
    const params = z.object({
      intentId: z.string().regex(/^\d{1,39}$/).refine(id => /^\d+$/.test(id) && BigInt(id) <= 2n ** 128n - 1n, { message: 'Invalid intent id' }),
    }).safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid intent id' })
    const q = req.query as Record<string, unknown>
    const offset = offsetParam(q)
    if (offset == null) return badOffset(reply)
    const detail = await getIntentOrder(params.data.intentId, offset, limitParam(q, 25))
    if (!detail) return reply.status(404).send({ error: 'Intent not found', intentId: params.data.intentId, hint: 'not indexed yet, or never existed' })
    return detail
  })

  // A single DCA execution, addressed by its execution event (block + event
  // index). Reached from the schedule page's per-execution rows.
  fastify.get('/explorer/dca/exec/:height/:index', async (req, reply) => {
    const params = z.object({ height: uint32Param, index: uint32Param }).safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid execution reference' })
    const detail = await getDcaExecution(params.data.height, params.data.index)
    if (!detail) return notIndexedYet(reply, params.data.height, 'DCA execution not found')
    return detail
  })

  fastify.get('/explorer/dca-at/:height/:index', async (req, reply) => {
    const params = z.object({ height: uint32Param, index: uint32Param }).safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid reference' })
    const kind = (req.query as Record<string, unknown>).kind === 'extrinsic' ? 'extrinsic' : 'event'
    const scheduleId = await getDcaScheduleIdAt(params.data.height, params.data.index, kind)
    if (scheduleId == null) return notIndexedYet(reply, params.data.height, 'No DCA execution there')
    return { scheduleId }
  })

  fastify.get('/explorer/extrinsic-at/:height/:index', async (req, reply) => {
    const params = z.object({ height: uint32Param, index: uint32Param }).safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid extrinsic id' })
    const ext = await getExtrinsicAt(params.data.height, params.data.index)
    if (!ext) return notIndexedYet(reply, params.data.height, 'Extrinsic not found')
    return ext
  })

  // The extrinsic's own SCALE bytes. Not indexed (extrinsics are stored decoded), so
  // they come from the chain — one targeted lookup, cached, and only when a reader asks
  // for the encoded form. 404 rather than a guess when the node cannot answer.
  fastify.get('/explorer/extrinsic-at/:height/:index/encoded', async (req, reply) => {
    const params = z.object({ height: uint32Param, index: uint32Param }).safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid extrinsic reference' })
    const encoded = await extrinsicEncoded(params.data.height, params.data.index)
    if (!encoded) return reply.status(404).send({ error: 'Encoded extrinsic unavailable' })
    return { encoded }
  })

  fastify.get('/explorer/extrinsic-at/:height/:index/activity', async (req, reply) => {
    const params = z.object({ height: uint32Param, index: uint32Param }).safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid extrinsic id' })
    const ext = await getExtrinsicAt(params.data.height, params.data.index)
    if (!ext) return notIndexedYet(reply, params.data.height, 'Extrinsic not found')
    return getExtrinsicActivity(params.data.height, params.data.index)
  })

  // Gas used and the effective gas price of one EVM transaction. Not indexed (see
  // evmReceipt.ts), so they come from the chain — one targeted lookup, cached, and
  // only when a reader opens an EVM extrinsic. 404 rather than a guess when the
  // node cannot answer; the extrinsic page renders completely without it.
  fastify.get('/explorer/evm-tx/:hash/receipt', async (req, reply) => {
    const params = z.object({ hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) }).safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid transaction hash' })
    const receipt = await evmTransactionReceipt(params.data.hash.toLowerCase())
    if (!receipt) return reply.status(404).send({ error: 'Transaction receipt unavailable' })
    return receipt
  })

  // Trade detail (route + slippage) for the swap events of one extrinsic.
  fastify.get('/explorer/trade/:height/:index', async (req, reply) => {
    const params = z.object({ height: uint32Param, index: uint32Param }).safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid trade id' })
    const trade = await getTradeDetail(params.data.height, params.data.index)
    if (!trade) return notIndexedYet(reply, params.data.height, 'Trade not found')
    return trade
  })

  // Trade detail for pallet/block-hook swap events that do not belong to an
  // extrinsic. Identified by block_height + event_index (/trade/12345-e67).
  fastify.get('/explorer/trade-event/:height/:index', async (req, reply) => {
    const params = z.object({ height: uint32Param, index: uint32Param }).safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid trade event id' })
    const trade = await getTradeDetailByEvent(params.data.height, params.data.index)
    if (!trade) return notIndexedYet(reply, params.data.height, 'Trade not found')
    return trade
  })

  fastify.get('/explorer/events', async (req, reply) => {
    const q = req.query as Record<string, unknown>
    const offset = offsetParam(q)
    if (offset == null) return badOffset(reply)
    return getRecentEvents(limitParam(q, 25), dateParam(q, 'from'), dateParam(q, 'to'), offset, {
      event: textParam(q, 'event', 128),
    })
  })

  // Events are identified by block_height + event_index (#/event/12345-2).
  fastify.get('/explorer/event/:height/:index', async (req, reply) => {
    const params = z.object({ height: uint32Param, index: uint32Param }).safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid event id' })
    const ev = await getEventAt(params.data.height, params.data.index)
    if (!ev) return notIndexedYet(reply, params.data.height, 'Event not found')
    return ev
  })

  // One activity endpoint for the global feed AND asset-scoped activities: with
  // `asset` set, the asset-scoped builder serves the same filters over the
  // asset's full history (the global feed only carries a recent window).
  fastify.get('/explorer/activity', async (req, reply) => {
    const q = req.query as Record<string, unknown>
    const type = activityTypeParam(q)
    const offset = activityOffsetParam(q, type)
    if (offset == null) return reply.status(400).send({ error: `Activity offset must be between 0 and ${maxActivityOffsetFor(type)} for type '${type}'` })
    const asset = uint32Param.optional().safeParse(q.asset)
    if (asset.success && asset.data != null) {
      if (q.toBlock != null || q.fromBlock != null) return reply.status(400).send({ error: 'toBlock/fromBlock page the unfiltered trade feed only' })
      return getAssetActivity(asset.data, type, limitParam(q, 40), offset, textParam(q, 'action', 32), valueFilters(q), dateParam(q, 'from'), dateParam(q, 'to'))
    }
    const ceiling = await activityCeilingParam(q, type)
    if (ceiling && 'error' in ceiling) return reply.status(400).send({ error: ceiling.error })
    const to = ceiling?.to ?? dateParam(q, 'to')
    const from = ceiling?.from ?? dateParam(q, 'from')
    const limit = limitParam(q, 25)
    const filters = valueFilters(q)
    const action = textParam(q, 'action', 32)
    const options = activityPageOptionsParam(q)
    const rows = await getRecentActivity(limit, from, to, offset, type, filters, action, options)
    return withFlights(rows, { limit, offset, type, action, filters, from, to, finalizedOnly: options.finalizedOnly })
  })

  // The cross-chain transfers under way right now, both directions, newest first: what a
  // cross-chain list leads with. `address` or `tag` narrows it to one account's or tag's.
  fastify.get('/explorer/journeys/under-way', async (req, reply) => {
    const q = req.query as Record<string, unknown>
    const address = textParam(q, 'address', 128)
    const tag = textParam(q, 'tag', 64)
    const asset = uint32Param.optional().safeParse(q.asset)
    const scope = address ? await accountFlightScope(address) : tag ? tagFlightScope(tag) : {}
    if (!scope) return reply.status(404).send({ error: address ? 'Address not recognized' : 'Tag not found' })
    return flightRows({ ...scope, ...(asset.success && asset.data != null ? { assetId: asset.data } : {}) }, limitParam(q, 25))
  })

  // One cross-chain transfer from its origin to its destination, by message id: an XCM
  // topic (0x + 64 hex) or a Wormhole VAA id (chain/emitter/sequence, hence the wildcards).
  fastify.get('/explorer/journey/*', async (req, reply) => {
    const id = journeyIdOf((req.params as { '*': string })['*'])
    if (!id) return reply.status(400).send({ error: 'Invalid message id' })
    return (await getJourney(id, false)) ?? reply.status(404).send({ error: 'No cross-chain transfer with this id has been seen' })
  })

  // One cross-chain transfer by any id it has: its message id, the digest Wormhole's token
  // managers know it by, or the hash of the transaction that made it, here or on another
  // chain. `activity` is where it is an activity here, once our index holds it.
  fastify.get('/explorer/cross-chain/*', async (req, reply) => {
    const id = journeyIdOf((req.params as { '*': string })['*'])
    if (!id) return reply.status(400).send({ error: 'Invalid cross-chain id' })
    return (await findCrosschain(id)) ?? reply.status(404).send({ error: 'No cross-chain transfer with this id has been seen' })
  })

  // What the Activity page's pager needs to offer only real pages: how long the
  // chain-wide feed is under exactly the filters shown, and how deep it can be
  // paged. `total: null` means this category cannot be counted without classifying
  // chain-wide history (see getGlobalActivityTotal), and the pager then walks it by
  // `maxOffset` and the last full page rather than numbering pages it cannot reach.
  // `maxOffset` is the same bound the feed endpoint enforces, so no offered page
  // can answer 400.
  fastify.get('/explorer/activity/count', async (req) => {
    const q = req.query as Record<string, unknown>
    const type = activityTypeParam(q)
    const total = await getGlobalActivityTotal(type, textParam(q, 'action', 32), valueFilters(q), dateParam(q, 'from'), dateParam(q, 'to'))
    return { ...total, maxOffset: maxActivityOffsetFor(type) }
  })

  // The isolated money markets this deployment configures, in display order — the
  // options of the money-market activity feeds' `market` filter.
  fastify.get('/explorer/mm-markets', async () => mmMarkets().map(m => ({ key: m.key, label: m.label, role: m.role })))

  fastify.get('/explorer/money-market', async (req) => {
    const limit = limitParam(req.query as Record<string, unknown>, 50)
    return getMoneyMarket(limit)
  })

  fastify.get('/explorer/asset/:assetId', async (req, reply) => {
    const params = z.object({ assetId: uint32Param }).safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid asset id' })
    // Additive: the Liquidity tab's count chip. Both reads are cached; the
    // count comes from the same current-pools loader the tab renders from.
    // A failed count is omitted, never shown as 0 — the chip is optional and
    // the UI drops it, where a zero would claim the asset has no liquidity.
    const [detail, liquiditySourceCount] = await Promise.all([
      getAssetDetail(params.data.assetId),
      countLiquiditySources(params.data.assetId).catch(err => {
        req.log.warn({ err }, 'liquidity source count failed; the tab renders without its chip')
        return null
      }),
    ])
    return { ...detail, liquiditySourceCount }
  })

  // Chart-zoom refinement: the asset's closes over [from, to] (unix seconds) at
  // the finest OHLC interval whose candle count fits `points`. Additive — the
  // detail payload keeps serving the full daily series.
  fastify.get('/explorer/asset/:assetId/prices', async (req, reply) => {
    const params = z.object({ assetId: uint32Param }).safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid asset id' })
    // fromTs/toTs, not from/to: the plugin-wide filter guard reserves those
    // names for calendar-day list filters.
    const q = z.object({
      fromTs: z.coerce.number().int().min(0).max(0xffff_ffff),
      toTs: z.coerce.number().int().min(1).max(0xffff_ffff),
      points: z.coerce.number().int().min(10).max(400).default(180),
    }).safeParse(req.query)
    if (!q.success || q.data.toTs <= q.data.fromTs) return reply.status(400).send({ error: 'Invalid window' })
    return getAssetPriceWindow(params.data.assetId, q.data.fromTs, q.data.toTs, q.data.points)
  })

  // Ongoing DCA orders trading one asset — pallet-DCA schedules and runtime-443
  // DCA intents together — split into buys (orders acquiring it) and sells
  // (orders disposing of it). Chain-wide there are only a few dozen live orders,
  // so the list is unpaginated.
  fastify.get('/explorer/asset/:assetId/dcas', async (req, reply) => {
    const params = z.object({ assetId: uint32Param }).safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid asset id' })
    return getAssetDcas(params.data.assetId)
  })

  // A cross-chain destination — an asset a swap delivers on another chain, which
  // Hydration never holds. Addressed by its platform slug, not an asset id.
  fastify.get('/explorer/xc-destination/:slug', async (req, reply) => {
    const params = z.object({ slug: z.string().min(2).max(64) }).safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid destination' })
    const detail = await getXcDestination(params.data.slug)
    if (!detail) return reply.status(404).send({ error: 'Unknown cross-chain destination', slug: params.data.slug })
    return detail
  })

  // One asset's resting limit orders (unfilled swap intents) as a book: bids buy
  // the asset, asks sell it, each side ranked by the price it offers the asset
  // at. Unpaginated for the same reason as the DCA list above.
  fastify.get('/explorer/asset/:assetId/limit-orders', async (req, reply) => {
    const params = z.object({ assetId: uint32Param }).safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid asset id' })
    return getAssetLimitOrders(params.data.assetId)
  })

  fastify.get('/explorer/holders/:assetId', async (req, reply) => {
    const params = z.object({ assetId: uint32Param }).safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid asset id' })
    const q = req.query as Record<string, unknown>
    const limit = limitParam(q, 100)
    const offset = offsetParam(q)
    if (offset == null) return badOffset(reply)
    return getHolders(params.data.assetId, limit, offset)
  })

  // `series=1` leaves `balanceHistory` empty, like the address history route: it is
  // most of a large tag's payload, and only the Balances treemap draws it.
  fastify.get('/explorer/tag/:tagId', async (req, reply) => {
    const params = tagParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid tag id' })
    const q = req.query as { summary?: string; series?: string }
    const summary = q.summary === '1'
    const tag = await withActivityMark(getTag(params.data.tagId, { summary }), summary ? null : getTagActivityMark(params.data.tagId))
    if (!tag) return reply.status(404).send({ error: 'Tag not found' })
    return q.series === '1' ? { ...tag, balanceHistory: [] } : tag
  })

  // The tag's members as DIRECTORY rows — the same shape /explorer/accounts
  // returns, so a tag page can render the directory table rather than a second,
  // thinner list of the same accounts.
  fastify.get('/explorer/tag/:tagId/members', async (req, reply) => {
    const params = tagParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid tag id' })
    const page = getTagMemberAccounts(params.data.tagId, accountSortParam(req.query as Record<string, unknown>))
    if (!page) return reply.status(404).send({ error: 'Tag not found' })
    return page
  })

  // Chart-zoom refinement over a tag's member set. The tag payload itself
  // carries the full history, so only block windows are served here.
  fastify.get('/explorer/tag/:tagId/history', async (req, reply) => {
    const params = tagParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid tag' })
    const q = req.query as Record<string, unknown>
    const w = historyWindowSchema.safeParse(q)
    if (!w.success) return reply.status(400).send({ error: 'Invalid block window' })
    const windowed = await getTagHistoryWindow(params.data.tagId, w.data.fromBlock, w.data.toBlock, { seriesOnly: q.series === '1' })
    if (!windowed) return reply.status(404).send({ error: 'Tag not recognized' })
    return windowed
  })

  // The tag twin of /explorer/address/:a/liquidity-history: the same wire shape
  // over the tag's member set, with the same optional `fromBlock`+`toBlock` window.
  // Money-market history is deliberately not aggregated to tags.
  fastify.get('/explorer/tag/:tagId/liquidity-history', async (req, reply) => {
    const params = tagParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid tag' })
    const w = optionalHistoryWindow(req.query as Record<string, unknown>)
    if (!w) return reply.status(400).send({ error: 'Invalid block window' })
    const history = await getTagLiquidityHistory(params.data.tagId, w.window)
    if (!history) return reply.status(404).send({ error: 'Tag not recognized' })
    return history
  })

  // The tag twin of /explorer/address/:a/volume-history: the members' summed trading
  // volume (a trade between two members counts for both), same optional window.
  fastify.get('/explorer/tag/:tagId/volume-history', async (req, reply) => {
    const params = tagParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid tag' })
    const w = optionalHistoryWindow(req.query as Record<string, unknown>)
    if (!w) return reply.status(400).send({ error: 'Invalid block window' })
    const history = await getTagVolumeHistory(params.data.tagId, w.window)
    if (!history) return reply.status(404).send({ error: 'Tag not recognized' })
    return history
  })

  // The tag twins of the address order-history / positions-presence / liquidity-rewards
  // routes, over the tag's members (see services/positionsPresence.ts).
  fastify.get('/explorer/tag/:tagId/order-history', async (req, reply) => {
    const params = tagParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid tag' })
    const q = orderHistoryQuery(req.query as Record<string, unknown>)
    if (!q) return reply.status(400).send({ error: 'Invalid order-history query' })
    const page = await getTagOrderHistory(params.data.tagId, q)
    if (!page) return reply.status(404).send({ error: 'Tag not recognized' })
    return page
  })
  fastify.get('/explorer/tag/:tagId/positions-presence', async (req, reply) => {
    const params = tagParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid tag' })
    const presence = await getTagPositionsPresence(params.data.tagId)
    if (!presence) return reply.status(404).send({ error: 'Tag not recognized' })
    return presence
  })
  fastify.get('/explorer/tag/:tagId/liquidity-rewards', async (req, reply) => {
    const params = tagParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid tag' })
    const claimed = await getTagLiquidityRewards(params.data.tagId)
    if (!claimed) return reply.status(404).send({ error: 'Tag not recognized' })
    return claimed
  })

  fastify.get('/explorer/tag/:tagId/close-accounts', async (req, reply) => {
    const params = tagParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid tag id' })
    return closeAccountsResponse(reply, () => getCloseAccountsForTag(params.data.tagId), 'Tag not found')
  })

  fastify.get('/explorer/tag/:tagId/activity', async (req, reply) => {
    const params = tagParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid tag id' })
    const q = req.query as Record<string, unknown>
    const activityType = activityTypeParam(q)
    const maxOffset = maxScopedActivityOffsetFor(q, activityType)
    const offset = boundedActivityOffset(q, maxOffset)
    if (offset == null) return reply.status(400).send({ error: `Activity offset must be between 0 and ${maxOffset}` })
    const page = { limit: limitParam(q, 40), offset, type: activityType, action: textParam(q, 'action', 32), filters: valueFilters(q), from: dateParam(q, 'from'), to: dateParam(q, 'to') }
    const rows = await getTagActivity(params.data.tagId, page.type, page.limit, offset, page.action, page.filters, page.from, page.to, { onUnfinished: () => markUnfinishedShared(reply) })
    if (!rows) return reply.status(404).send({ error: 'Tag not found' })
    return withFlights(rows, page, () => tagFlightScope(params.data.tagId))
  })

  fastify.get('/explorer/tag/:tagId/extrinsics', async (req, reply) => {
    const params = tagParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid tag id' })
    const q = req.query as Record<string, unknown>
    const offset = offsetParam(q)
    if (offset == null) return badOffset(reply)
    const rows = await getTagExtrinsics(params.data.tagId, limitParam(q, 25), offset, extrinsicFilters(q), dateParam(q, 'from'), dateParam(q, 'to'))
    if (!rows) return reply.status(404).send({ error: 'Tag not found' })
    return rows
  })

  fastify.get('/explorer/tag/:tagId/events', async (req, reply) => {
    const params = tagParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid tag id' })
    const q = req.query as Record<string, unknown>
    const offset = offsetParam(q)
    if (offset == null) return badOffset(reply)
    const rows = await getTagEvents(params.data.tagId, limitParam(q, 25), offset, eventFilters(q), dateParam(q, 'from'), dateParam(q, 'to'))
    if (!rows) return reply.status(404).send({ error: 'Tag not found' })
    return rows
  })

  fastify.get('/explorer/tag/:tagId/votes', async (req, reply) => {
    const params = tagParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid tag id' })
    const q = req.query as Record<string, unknown>
    const offset = activityOffsetParam(q, 'vote')
    if (offset == null) return reply.status(400).send({ error: `Votes offset must be between 0 and ${maxActivityOffsetFor('vote')}` })
    const rows = await getTagVotes(params.data.tagId, limitParam(q, 25), offset, dateParam(q, 'from'), dateParam(q, 'to'))
    if (!rows) return reply.status(404).send({ error: 'Tag not found' })
    return rows
  })

  // The Protocol Revenue tab: where the revenue this tag's members generated
  // came from — per stream, per asset within the stream.
  fastify.get('/explorer/tag/:tagId/revenue-breakdown', async (req, reply) => {
    const params = tagParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid tag id' })
    const breakdown = await getTagRevenueBreakdown(params.data.tagId)
    if (!breakdown) return reply.status(404).send({ error: 'Tag not found' })
    return breakdown
  })

  // The User Revenue tab over the tag's members.
  fastify.get('/explorer/tag/:tagId/user-revenue', async (req, reply) => {
    const params = tagParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid tag id' })
    const q = userRevenueRangeQuery.safeParse(req.query)
    if (!q.success) return reply.status(400).send({ error: 'Invalid range' })
    const breakdown = await getTagUserRevenue(params.data.tagId, q.data.range)
    if (!breakdown) return reply.status(404).send({ error: 'Tag not found' })
    return breakdown
  })

  // The Votes tab's grouped mode: one row per referendum the tag's members
  // voted on, members' latest votes combined.
  fastify.get('/explorer/tag/:tagId/votes-by-referendum', async (req, reply) => {
    const params = tagParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid tag id' })
    const q = req.query as Record<string, unknown>
    const offset = offsetParam(q)
    if (offset == null) return badOffset(reply)
    const page = await getTagVotesByReferendum(params.data.tagId, limitParam(q, 25), offset)
    if (!page) return reply.status(404).send({ error: 'Tag not found' })
    return page
  })

  fastify.get('/explorer/address/:address', async (req, reply) => {
    const params = addressParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid address' })
    const summary = (req.query as { summary?: string })?.summary === '1'
    const detail = await withActivityMark(getAddress(params.data.address, { summary }), summary ? null : getAddressActivityMark(params.data.address))
    if (!detail) return reply.status(404).send({ error: 'Address not recognized' })
    return detail
  })

  fastify.get('/explorer/address/:address/close-accounts', async (req, reply) => {
    const params = analyzableAddressParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid address' })
    return closeAccountsResponse(reply, () => getCloseAccounts(params.data.address), 'Address not recognized')
  })

  // `series=1` returns the value series with an empty `balanceHistory` — the shape
  // the Overview chart uses. Absent (or any other value) returns the full history
  // the Balances treemap needs. `fromBlock`+`toBlock` (chart-zoom refinement)
  // re-bucket the same reconstruction over that block window instead.
  fastify.get('/explorer/address/:address/history', async (req, reply) => {
    const params = addressParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid address' })
    const seriesOnly = (req.query as { series?: string })?.series === '1'
    const w = optionalHistoryWindow(req.query as Record<string, unknown>)
    if (!w) return reply.status(400).send({ error: 'Invalid block window' })
    if (w.window) {
      const windowed = await getAddressHistoryWindow(params.data.address, w.window.fromBlock, w.window.toBlock, { seriesOnly })
      if (!windowed) return reply.status(404).send({ error: 'Address not recognized' })
      return windowed
    }
    const history = await getAddressHistory(params.data.address, { seriesOnly })
    if (!history) return reply.status(404).send({ error: 'Address not recognized' })
    return history
  })

  // Per-position LP history on the value chart's grid (getAddressLiquidityHistory);
  // `fromBlock`+`toBlock` re-bucket it over that block window, like /history.
  fastify.get('/explorer/address/:address/liquidity-history', async (req, reply) => {
    const params = addressParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid address' })
    const w = optionalHistoryWindow(req.query as Record<string, unknown>)
    if (!w) return reply.status(400).send({ error: 'Invalid block window' })
    const history = await getAddressLiquidityHistory(params.data.address, w.window)
    if (!history) return reply.status(404).send({ error: 'Address not recognized' })
    return history
  })

  // The header's "Trading" figure per bucket of the value chart's grid, with 24h/7d/30d
  // and all-time totals (getAddressVolumeHistory); `fromBlock`+`toBlock` re-bucket it
  // over that block window, like /history.
  fastify.get('/explorer/address/:address/volume-history', async (req, reply) => {
    const params = addressParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid address' })
    const w = optionalHistoryWindow(req.query as Record<string, unknown>)
    if (!w) return reply.status(400).send({ error: 'Invalid block window' })
    const history = await getAddressVolumeHistory(params.data.address, w.window)
    if (!history) return reply.status(404).send({ error: 'Address not recognized' })
    return history
  })

  // Finished DCA schedules and intents over the related set, paged deterministically
  // (services/orderHistory.ts); `kind` all|dca|limit.
  fastify.get('/explorer/address/:address/order-history', async (req, reply) => {
    const params = addressParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid address' })
    const q = orderHistoryQuery(req.query as Record<string, unknown>)
    if (!q) return reply.status(400).send({ error: 'Invalid order-history query' })
    const page = await getAddressOrderHistory(params.data.address, q)
    if (!page) return reply.status(404).send({ error: 'Address not recognized' })
    return page
  })
  // Whether the Orders / Liquidity / Borrow tabs have history behind them (cheap probes).
  fastify.get('/explorer/address/:address/positions-presence', async (req, reply) => {
    const params = addressParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid address' })
    const presence = await getAddressPositionsPresence(params.data.address)
    if (!presence) return reply.status(404).send({ error: 'Address not recognized' })
    return presence
  })
  // Claimed liquidity-mining rewards, all-time, valued at each claim's event time.
  fastify.get('/explorer/address/:address/liquidity-rewards', async (req, reply) => {
    const params = addressParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid address' })
    const claimed = await getAddressLiquidityRewards(params.data.address)
    if (!claimed) return reply.status(404).send({ error: 'Address not recognized' })
    return claimed
  })

  // Per-market money-market history on the same grid (getAddressMoneyMarketHistory);
  // `fromBlock`+`toBlock` re-bucket it over that block window, like /history.
  fastify.get('/explorer/address/:address/money-market-history', async (req, reply) => {
    const params = addressParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid address' })
    const w = optionalHistoryWindow(req.query as Record<string, unknown>)
    if (!w) return reply.status(400).send({ error: 'Invalid block window' })
    const history = await getAddressMoneyMarketHistory(params.data.address, w.window)
    if (!history) return reply.status(404).send({ error: 'Address not recognized' })
    return history
  })

  // An account's Juicer positions and open withdrawal requests, from the juicer-state
  // refresher's current snapshot alone (no per-request chain read, no dashboard build).
  fastify.get('/explorer/address/:address/juicer', async (req, reply) => {
    const params = addressParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid address' })
    const positions = await getAccountJuicerPositions(params.data.address)
    if (!positions) return reply.status(404).send({ error: 'Address not recognized' })
    return positions
  })

  // An account's BIL position (uBIL, BIL and what is in the redemption queue), from the
  // bil-state refresher's current snapshot alone.
  fastify.get('/explorer/address/:address/bil', async (req, reply) => {
    const params = addressParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid address' })
    const positions = await getAccountBilPositions(params.data.address)
    if (!positions) return reply.status(404).send({ error: 'Address not recognized' })
    return positions
  })

  // An account's bonds (every family): balance, maturity, what it is worth now and what
  // the account paid in the primary sale — from the bond-state snapshot alone.
  fastify.get('/explorer/address/:address/bonds', async (req, reply) => {
    const params = addressParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid address' })
    const positions = await getAccountBondPositions(params.data.address)
    if (!positions) return reply.status(404).send({ error: 'Address not recognized' })
    return positions
  })

  // The Borrow tab card's Earned / Interest paid per market: a per-market slice of
  // the User Revenue facts (getAddressMoneyMarketEarned, services/mmEarned.ts).
  // Per account only, like the history — a tag's cards read each member's.
  fastify.get('/explorer/address/:address/money-market-earned', async (req, reply) => {
    const params = addressParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid address' })
    const earned = await getAddressMoneyMarketEarned(params.data.address)
    if (!earned) return reply.status(404).send({ error: 'Address not recognized' })
    return earned
  })

  fastify.get('/explorer/address/:address/activity', async (req, reply) => {
    const params = addressParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid address' })
    const q = req.query as Record<string, unknown>
    const activityType = activityTypeParam(q)
    const maxOffset = maxScopedActivityOffsetFor(q, activityType)
    const offset = boundedActivityOffset(q, maxOffset)
    if (offset == null) return reply.status(400).send({ error: `Activity offset must be between 0 and ${maxOffset}` })
    const page = { limit: limitParam(q, 40), offset, type: activityType, action: textParam(q, 'action', 32), filters: valueFilters(q), from: dateParam(q, 'from'), to: dateParam(q, 'to') }
    const rows = await getAddressActivity(params.data.address, page.type, page.limit, offset, page.action, page.filters, page.from, page.to, { onUnfinished: () => markUnfinishedShared(reply) })
    if (!rows) return reply.status(404).send({ error: 'Address not recognized' })
    return withFlights(rows, page, () => accountFlightScope(params.data.address))
  })

  fastify.get('/explorer/address/:address/extrinsics', async (req, reply) => {
    const params = addressParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid address' })
    const q = req.query as Record<string, unknown>
    const offset = offsetParam(q)
    if (offset == null) return badOffset(reply)
    const rows = await getAddressExtrinsics(params.data.address, limitParam(q, 25), offset, extrinsicFilters(q), dateParam(q, 'from'), dateParam(q, 'to'))
    if (!rows) return reply.status(404).send({ error: 'Address not recognized' })
    return rows
  })

  fastify.get('/explorer/address/:address/events', async (req, reply) => {
    const params = addressParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid address' })
    const q = req.query as Record<string, unknown>
    const offset = offsetParam(q)
    if (offset == null) return badOffset(reply)
    const rows = await getAddressEvents(params.data.address, limitParam(q, 25), offset, eventFilters(q), dateParam(q, 'from'), dateParam(q, 'to'))
    if (!rows) return reply.status(404).send({ error: 'Address not recognized' })
    return rows
  })

  fastify.get('/explorer/address/:address/votes', async (req, reply) => {
    const params = addressParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid address' })
    const q = req.query as Record<string, unknown>
    const offset = activityOffsetParam(q, 'vote')
    if (offset == null) return reply.status(400).send({ error: `Votes offset must be between 0 and ${maxActivityOffsetFor('vote')}` })
    const rows = await getAddressVotes(params.data.address, limitParam(q, 25), offset, dateParam(q, 'from'), dateParam(q, 'to'))
    if (!rows) return reply.status(404).send({ error: 'Address not recognized' })
    return rows
  })

  // The Protocol Revenue tab: where the revenue this account generated came
  // from — per stream, per asset within the stream.
  fastify.get('/explorer/address/:address/revenue-breakdown', async (req, reply) => {
    const params = addressParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid address' })
    const breakdown = await getAddressRevenueBreakdown(params.data.address)
    if (!breakdown) return reply.status(404).send({ error: 'Address not recognized' })
    return breakdown
  })

  // The User Revenue tab: what this account earned, per stream / pot / asset,
  // earned, paid and net, with the range's chart.
  fastify.get('/explorer/address/:address/user-revenue', async (req, reply) => {
    const params = addressParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid address' })
    const q = userRevenueRangeQuery.safeParse(req.query)
    if (!q.success) return reply.status(400).send({ error: 'Invalid range' })
    const breakdown = await getAddressUserRevenue(params.data.address, q.data.range)
    if (!breakdown) return reply.status(404).send({ error: 'Address not recognized' })
    return breakdown
  })

  fastify.get('/explorer/address/:address/counts', async (req, reply) => {
    const params = analyzableAddressParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid address' })
    const counts = await getAddressTabCounts(params.data.address)
    if (!counts) return reply.status(404).send({ error: 'Address not recognized' })
    return counts
  })

  // The page's first reads in one request (services/scopeOverview.ts): /counts, the
  // Activity and Governance badges' /list-count, and /positions-presence, each the
  // standalone route's own call, so the values and cache entries are theirs. A part
  // still running at the budget is `pending` and the page asks its own route.
  fastify.get('/explorer/address/:address/overview', async (req, reply) => {
    const params = analyzableAddressParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid address' })
    const address = params.data.address
    if (!normalizeAddress(address)) return reply.status(404).send({ error: 'Address not recognized' })
    const lists = overviewListQueries()
    const overview = await buildScopeOverview({
      counts: () => getAddressTabCounts(address),
      activity: () => getAddressListTotal(address, lists.activity),
      votes: () => getAddressListTotal(address, lists.votes),
      presence: () => getAddressPositionsPresence(address),
    })
    if (!overviewComplete(overview)) reply.header('cache-control', 'no-store')
    return overview
  })

  fastify.get('/explorer/tag/:tagId/overview', async (req, reply) => {
    const params = tagParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid tag id' })
    const tagId = params.data.tagId
    if (!tagMembers(tagId)) return reply.status(404).send({ error: 'Tag not found' })
    const lists = overviewListQueries()
    const overview = await buildScopeOverview({
      counts: () => getTagTabCounts(tagId),
      activity: () => getTagListTotal(tagId, lists.activity),
      votes: () => getTagListTotal(tagId, lists.votes),
      presence: () => getTagPositionsPresence(tagId),
    })
    if (!overviewComplete(overview)) reply.header('cache-control', 'no-store')
    return overview
  })

  fastify.get('/explorer/tag/:tagId/counts', async (req, reply) => {
    const params = tagParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid tag' })
    const counts = await getTagTabCounts(params.data.tagId)
    if (!counts) return reply.status(404).send({ error: 'Tag not found' })
    return counts
  })

  // How many rows one of the detail page's lists holds under exactly the filters it
  // is showing — the total its pager numbers pages from. `complete: false` means the
  // total is exact for the newest rows it covers but the list runs deeper than one
  // candidate window reaches, which the page states rather than implying the list
  // ends at the last page it can offer. `total: null` means no prefix could be
  // established at all.
  fastify.get('/explorer/address/:address/list-count', async (req, reply) => {
    const params = analyzableAddressParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid address' })
    const query = scopedListQuery(req.query as Record<string, unknown>)
    if (!query) return reply.status(400).send({ error: `List tab must be one of ${listTabSchema.options.join(', ')}` })
    const total = await getAddressListTotal(params.data.address, query)
    if (total === undefined) return reply.status(404).send({ error: 'Address not recognized' })
    return total
  })

  fastify.get('/explorer/tag/:tagId/list-count', async (req, reply) => {
    const params = tagParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid tag id' })
    const query = scopedListQuery(req.query as Record<string, unknown>)
    if (!query) return reply.status(400).send({ error: `List tab must be one of ${listTabSchema.options.join(', ')}` })
    const total = await getTagListTotal(params.data.tagId, query)
    if (total === undefined) return reply.status(404).send({ error: 'Tag not found' })
    return total
  })

  // Largest value-changing events (big transfers/swaps/liquidations) for the
  // value-history chart's markers. Optional from/to day bounds; the default is
  // the account's full indexed range — the same span the chart draws.
  fastify.get('/explorer/address/:address/value-events', async (req, reply) => {
    const params = addressParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid address' })
    const q = req.query as Record<string, unknown>
    const rows = await getAddressValueEvents(params.data.address, dateParam(q, 'from'), dateParam(q, 'to'))
    if (!rows) return reply.status(404).send({ error: 'Address not recognized' })
    return rows
  })

  fastify.get('/explorer/tag/:tagId/value-events', async (req, reply) => {
    const params = tagParam.safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Invalid tag id' })
    const q = req.query as Record<string, unknown>
    const rows = await getTagValueEvents(params.data.tagId, dateParam(q, 'from'), dateParam(q, 'to'))
    if (!rows) return reply.status(404).send({ error: 'Tag not found' })
    return rows
  })

  // A build published before its history landed is replaced within seconds, and the
  // page polls for it: it must not sit in the edge's or a browser's cache for the
  // route's five minutes (server.ts CACHE_CONTROL).
  fastify.get('/explorer/hdx', async (_req, reply) => {
    const dashboard = await getHdxDashboard()
    if (dashboard.historyPending) reply.header('cache-control', 'no-store')
    return dashboard
  })

  fastify.get('/explorer/revenue', async (req, reply) => {
    const q = z.object({ range: z.enum(REVENUE_RANGES).default('30d') }).safeParse(req.query)
    if (!q.success) return reply.status(400).send({ error: 'Invalid range' })
    return getRevenueDashboard(q.data.range)
  })

  fastify.get('/explorer/revenue/flow', async (req, reply) => {
    const q = z.object({ after: z.string().regex(FLOW_CURSOR_RE).optional() }).safeParse(req.query)
    if (!q.success) return reply.status(400).send({ error: 'Invalid cursor' })
    return getRevenueFlow(q.data.after ?? null)
  })

  // User Revenue (what users earn; services/userRevenueRead.ts): the headline
  // windows the /revenue overview's user river shows, the /revenue/users
  // dashboard, and the river's feed (live events after `after` with the user share
  // of their pot, live lending drips, revisable streams at their 24h mean).
  fastify.get('/explorer/revenue/users/summary', async () => getUserRevenueSummary())
  fastify.get('/explorer/revenue/users', async (req, reply) => {
    const q = z.object({ range: z.enum(REVENUE_RANGES).default('30d') }).safeParse(req.query)
    if (!q.success) return reply.status(400).send({ error: 'Invalid range' })
    return getUserRevenueDashboard(q.data.range)
  })
  // The cursor is opaque: one the service cannot parse (none, an older client's plain
  // "<block>-<event>-<leg>", or garbage) re-seeds the river rather than failing the pull.
  fastify.get('/explorer/revenue/user-flow', async req => {
    const after = (req.query as { after?: unknown } | undefined)?.after
    return getUserRevenueFlow(typeof after === 'string' && after.length <= 80 ? after : null)
  })

  // The staker-distributions section carries its own timeframe (defaults to the
  // full history), so it reads its own endpoint rather than the dashboard's.
  fastify.get('/explorer/revenue/stakers', async (req, reply) => {
    const q = z.object({ range: z.enum(REVENUE_RANGES).default('all') }).safeParse(req.query)
    if (!q.success) return reply.status(400).send({ error: 'Invalid range' })
    return getStakerDistributions(q.data.range)
  })

  fastify.get('/explorer/hollar', async () => {
    return getHollarDashboard()
  })

  // Chart zoom for /hdx, the /hollar contract below: one history chart rebuilt
  // over [fromTs, toTs] on the finest ladder grain that fits `points`, by the
  // builder behind its dashboard series. The holder-structure charts read hourly
  // balances only while the window's rows stay bounded, else whole weeks.
  fastify.get('/explorer/hdx/window', async (req, reply) => {
    const q = windowSchema.extend({ chart: z.enum(HDX_WINDOW_CHARTS) }).safeParse(req.query)
    if (!q.success) return reply.status(400).send({ error: `Invalid window: chart must be one of ${HDX_WINDOW_CHARTS.join(', ')}, fromTs < toTs in unix seconds` })
    if (q.data.toTs <= q.data.fromTs) return reply.status(400).send({ error: 'Invalid window: fromTs must be before toTs' })
    return getHdxChartWindow(q.data.chart, { fromSec: q.data.fromTs, toSec: q.data.toTs, points: q.data.points ?? DEFAULT_WINDOW_POINTS })
  })

  // Chart zoom for /hollar: one trend chart rebuilt over [fromTs, toTs] on the
  // finest ladder grain that fits `points` (hourly for a few days), by the same
  // builder as the dashboard's coarse series. `{ stepSec, buckets, series }`,
  // series keyed like the chart's bands; empty when nothing of the window is
  // indexed. Cached per resolved grid under the bucketed-history finality rule.
  fastify.get('/explorer/hollar/window', async (req, reply) => {
    const q = windowSchema.extend({ chart: z.enum(HOLLAR_WINDOW_CHARTS) }).safeParse(req.query)
    if (!q.success) return reply.status(400).send({ error: `Invalid window: chart must be one of ${HOLLAR_WINDOW_CHARTS.join(', ')}, fromTs < toTs in unix seconds` })
    if (q.data.toTs <= q.data.fromTs) return reply.status(400).send({ error: 'Invalid window: fromTs must be before toTs' })
    return getHollarChartWindow(q.data.chart, { fromSec: q.data.fromTs, toSec: q.data.toTs, points: q.data.points ?? DEFAULT_WINDOW_POINTS })
  })

  // Current yield composition of every liquidity venue and money-market reserve
  // (services/positionYield.ts). Global; SWR-cached ten minutes.
  fastify.get('/explorer/yields', async () => getExplorerYields())

  // The Intents page (/intents): the venue's 30-day model, SWR-cached five minutes…
  fastify.get('/explorer/ice', async () => {
    return getIceDashboard()
  })
  // …and its open book, which moves with every solution: cached 15s.
  fastify.get('/explorer/intents/open', async () => getOpenIntents())

  // The Juicer page (/juicer): the strategy vaults' current state from the
  // juicer-state refresher's pinned snapshot, and their indexed history.
  fastify.get('/explorer/juicer', async () => getJuicerDashboard())
  // The Brazilian Invoice Loans page (/bil): the vault's current state from the bil-state
  // refresher's pinned snapshot, and its indexed history.
  fastify.get('/explorer/bil', async () => getBilDashboard())
  // A bond family's page (/hollar-bonds): every round's terms, sale, redemptions and
  // holders, from the bond-state snapshot (bonds.ts, bondState.ts).
  fastify.get('/explorer/bonds/:family', async (req, reply) => {
    const { family } = req.params as { family: string }
    const d = getBondDashboard(String(family))
    if (!d) return reply.status(404).send({ error: 'Unknown bond family' })
    return d
  })

  fastify.get('/explorer/security', async () => {
    return getSecurityDashboard()
  })

  fastify.get('/explorer/security/committee', async () => getTechCommittee())

  fastify.get('/explorer/security/wormhole', async () => {
    return getWormholeBridgeDetail()
  })

  // What makes up the global withdraw limit's accumulator now: an in-memory ledger the
  // background refresher keeps (withdrawLimitBreakdown.ts); this read only filters
  // and pages it.
  fastify.get('/explorer/security/withdraw-limit', async (req, reply) => {
    const q = z.object({
      dir: z.enum(['all', 'out', 'in']).default('all'),
      kind: z.enum(['transfers', 'fees', 'all']).default('transfers'),
      sort: z.enum(['remaining', 'time']).default('remaining'),
      offset: z.coerce.number().int().min(0).max(100_000).default(0),
      limit: z.coerce.number().int().min(1).max(100).default(25),
    }).safeParse(req.query)
    if (!q.success) return reply.status(400).send({ error: 'Invalid query' })
    return getWithdrawLimitBreakdown(q.data)
  })

  fastify.get('/explorer/search', async (req) => {
    const q = z.object({ q: z.string().min(1).max(128) }).safeParse(req.query)
    if (!q.success) return []
    return search(q.data.q)
  })
}

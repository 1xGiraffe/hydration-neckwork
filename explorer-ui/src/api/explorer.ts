import type { CrosschainMatch, JourneyDetail, MmMarketOption, JuicerDashboard, AccountJuicer, BilDashboard, AccountBil, BondDashboard, AccountBonds,
  PairChart,
  ExplorerStats, BlockSummary, BlockDetail, ExtrinsicSummary, ExtrinsicDetail,
  HoldersResponse, AddressDetail, SearchResult, Tag, AssetListItem, AssetFilterItem, FilterNames,
  AccountsPage, AccountSort, DirectoryActivityCounts, ContractsPage, ContractSort, ContractAbiPayload, ContractSourcesPayload, ContractTransactionsPage, ContractEventsPage, VerificationJob, DailyPoint, EventRow, EventDetail, ActivityRow, VoteRow, VotesByReferendumPage, AssetDetail, TagDetail, RevenueBreakdown, GovernanceOverview, GovernanceReferendaPage, CollectiveMotionsPage, TreasuryTipsPage,
  AccountHistoryResponse, CloseAccountsResponse, HdxDashboard,
  RevenueDashboard, RevenueFlowResponse, RevenueRange, StakerDistributions, UserRevenueBreakdown, UserRevenueDashboard, UserRevenueFlowResponse, UserRevenueSummary, AssetPriceWindow, HollarDashboard, HollarWindowChart, HdxWindowChart, ChartWindowPayload, IceDashboard, IceOpenIntents, SecurityDashboard, TechCommitteeView, WormholeBridgeDetail, WithdrawBreakdown, WithdrawBreakdownQuery, TradeDetail, DcaScheduleDetail, DcaExecutionDetail, AssetDcas, AssetLimitOrderBook, XcDestinationDetail, IntentOrderDetail,
  AssetLiquidity, PoolDetail, UniswapV3PoolDetail, UniswapV3PoolHistory, UniswapV3PoolLiquidity, UniswapV3PoolLpsResponse, OmnipoolDetail, PoolLpsResponse, OmnipoolAssetLpsResponse,
  ValueEvent, ReferendumDetail,
  ListSummaryRef, ListDetailResponse, ListTagDetail, MeResponse, ProfileRef, LoginChallengeResponse, LoginResponse,
  AccountRef, DeviceLinkResponse, DeviceLinkStatus, DeviceSession, EvmReceipt, PoolsIndexResponse,
  ApiTokensResponse, CreatedApiToken, ApiUsersResponse,
  NotificationChannel, NotificationRule, NotificationRuleInput, NotificationRulePatch,
  NotificationsOverview, NotificationInboxPage, NotificationTelegramLink, NotificationLinkStatus,
  WebPushSubscriptionInput,
  PositionScope, VolumeScope, VolumeHistory, ExplorerYields, OrderHistoryKind, OrderHistoryPage, PositionsPresence, LiquidityRewardsClaimed, LiquidityHistory, MoneyMarketHistory, MoneyMarketEarned,
  AssetFamily,
} from '../types'
import type {
  AccountForumPage, AccountGovernance, MembersGovernance, DiscussionsPage, ForumPost, ForumRevisions, ForumThread,
  ForumMe, ForumPermissions, ForumPostWrite, ForumCommentWrite, ModerationQueue, ModerationLogPage,
  GovernanceCalendar, GovernanceConvictionsResponse, GovernanceTracksResponse, ListedPostKind, NeedsVote, TallyHistory, ThreadFilter, ThreadSort,
} from '../governanceTypes'
import type { GovClock } from '../governanceClock'
import type { GovernanceStats, ReferendumVotesPage } from '../governanceTypes'
import { getSession, setSession } from '../session'
import { readTagMap } from '../tagMapCopy'
// Live feeds stamp the pushed head onto their URLs (`h=`): the nginx
// micro-cache keys on the URI alone, so a push-triggered refetch would
// otherwise HIT the entry cached for the previous head — and with interval
// polling paused while streaming, that staleness would last until the NEXT
// block. Per-head URIs keep the shared cache (same head → same entry) while
// making a new head a guaranteed cache MISS. 0 (not streaming) omits the tag.
import { filedHeadTag, finalHeadTag, headTagWait, liveHeadTag, priceHeadTag } from '../live'
import { unsentReads } from '../pushRefetch'

// A failed request carries the API's own explanation (Fastify puts it in
// `message`, hand-written rejections in `error`). Keeping it on the error lets a
// list surface actionable guidance — "narrow the filters" for a too-broad
// activity window — instead of a bare status.
export class ApiError extends Error {
  status: number
  /**
   * The rejection body's own fields. A 404 from a lookup addressed by block
   * coordinates carries `blockIndexed`/`headBound` (see the API's
   * `describeLookupMiss`), which is what tells a "not indexed yet" miss apart
   * from a bad id — the retry policy in `queryRetry.ts` reads them.
   */
  body: ApiErrorBody
  constructor(status: number, message: string, body: ApiErrorBody = {}) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.body = body
  }
}
export interface ApiErrorBody { error?: string; message?: string; blockIndexed?: boolean; headBound?: number; reason?: string; retryAfterSec?: number }

/** A snapshot-backed route answering 503 `{reason: 'not-ready'}`: its data is still loading, not empty. */
export function isNotReady(error: unknown): boolean {
  return error instanceof ApiError && error.status === 503 && error.body.reason === 'not-ready'
}

// ── Path segments ────────────────────────────────────────────────────────
// Every value written into an api path goes through seg(): encoded as ONE segment,
// and refused — an ApiError 400, before any request is made — when it is a `.` or
// `..` segment (the browser's URL parser resolves those against the path) or holds
// anything outside its id's shape. Ids come from the address bar, the router decodes
// them, and nginx decodes `%2F` and resolves `..` before choosing a location: a
// value like `x/../../sessions` must never address a different endpoint, least of
// all with the reader's session attached.
export const SEGMENT = {
  /** Any api id: addresses, hashes, tag/list/forum ids, slugs. No slash, backslash, `%` or whitespace. */
  id: /^[A-Za-z0-9_:@.#~+-]{1,200}$/,
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  /** A moderation report id. */
  hex32: /^[0-9a-f]{32}$/,
  /** An oracle feed id: the one id holding a slash (a DIA key, `dia:<contract>:DOT/USD`), sent encoded as one segment. */
  oracleFeed: /^(?!.*\\)[!-~]{1,200}$/,
} as const

function isDotSegment(s: string): boolean {
  return s === '.' || s === '..'
}

export function seg(value: string, shape: RegExp = SEGMENT.id): string {
  if (!shape.test(value) || value.split('/').some(isDotSegment)) throw new ApiError(400, 'Invalid id in the request path')
  return encodeURIComponent(value)
}

// The same refusal over a finished path, for whatever reaches getJson/authedJson:
// no segment may decode to `.`/`..`, and a credentialed request's segments may not
// decode to anything holding a slash or backslash (nginx refuses those on /api/user/).
function checkedPath(path: string, credentialed: boolean): string {
  const segments = path.split('?')[0].split('/')
  const bad = segments.some(raw => {
    let s: string
    try { s = decodeURIComponent(raw) } catch { return true }
    return isDotSegment(s) || (credentialed && /[/\\]/.test(s))
  })
  if (bad) throw new ApiError(400, 'Invalid id in the request path')
  return path
}

// The answers the api marked as possibly lacking a row of a moment ago: an activity page it
// built while a source was still catching up (api/src/routes/unfinishedPage.ts).
const unfinishedPages = new WeakSet<object>()
/** Whether a list page is worth asking for again shortly. Only for the object a read returned. */
export function isUnfinishedPage(page: unknown): boolean {
  return typeof page === 'object' && page !== null && unfinishedPages.has(page)
}
async function readBody<T>(response: Response): Promise<T> {
  const body = await response.json() as T
  if (response.headers.get('x-page-unfinished') && typeof body === 'object' && body !== null) unfinishedPages.add(body)
  return body
}

// A plain same-origin GET (default mode and credentials, no headers): the head
// renderer preloads a page's first reads with `crossorigin="anonymous"`
// (api/src/routes/pageReads.ts), and the browser hands a preload over only to a
// request with the same URL, mode and credentials.
async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api${checkedPath(path, false)}`, { signal })
  if (!response.ok) {
    const body = await response.json().catch(() => null) as ApiErrorBody | null
    throw new ApiError(response.status, body?.message || body?.error || `${response.status} ${response.statusText}`, body ?? {})
  }
  return readBody<T>(response)
}

// A live read: its URL carries the pushed head or price generation (`h=`, `pg=`),
// so it is built only once the stream's first frame has set them (headTagWait,
// bounded; immediate once settled). A read cancelled while it waited — the frame's
// own refetch replaces it — is never sent.
export async function getTagged<T>(path: () => string, signal?: AbortSignal): Promise<T> {
  const wait = headTagWait()
  if (wait) {
    if (signal) unsentReads.add(signal)
    await wait
    if (signal) unsentReads.delete(signal)
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
  }
  return getJson<T>(path(), signal)
}

// Authenticated JSON. A 401 on a request that actually carried a bearer token
// means THAT session died server-side (expired, revoked) — drop it locally so
// the UI falls back to logged-out everywhere. Never clear on a 401 from
// /user/auth/* though: challenge/verify are pre-auth (never carry the session
// they'd be clearing), so a bad-signature verify during an account SWITCH must
// not log the still-valid original session out across every tab; logout
// clears its own session unconditionally in its caller regardless of this.
async function authedJson<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  return readBody<T>(await authedFetch(path, {
    method, signal,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }))
}

// The request behind it. A 304 is an answer only to a caller that sent a tag.
async function authedFetch(path: string, init: RequestInit & { headers: Record<string, string> }): Promise<Response> {
  const token = getSession()?.token
  const response = await fetch(`/api${checkedPath(path, true)}`, { ...init, headers: { ...init.headers, ...(token ? { authorization: `Bearer ${token}` } : {}) } })
  if (response.status === 401 && token && !path.startsWith('/user/auth/')) setSession(null)
  if (!response.ok && !(response.status === 304 && init.headers['if-none-match'])) {
    const errBody = await response.json().catch(() => null) as ApiErrorBody | null
    throw new ApiError(response.status, errBody?.message || errBody?.error || `${response.status} ${response.statusText}`, errBody ?? {})
  }
  return response
}

// A list tag is served by two surfaces with the same twelve reads (one
// registration server-side, so they cannot drift): the owner's or subscriber's
// authed one, and — for a PUBLIC list's tag — an anonymous one addressed by tag
// id alone, because whoever followed the link was never told the list id.
// PUBLIC_LIST_TAG is that second address written as a listId, so one set of api
// functions and one set of hooks cover both; the page picks which by how the tag
// resolved (see TagDetail).
export const PUBLIC_LIST_TAG = ''
const listTagPath = (listId: string, tagId: string, suffix = ''): string =>
  listId === PUBLIC_LIST_TAG
    ? `/explorer/list-tag/${seg(tagId)}${suffix}`
    : `/user/list-tag/${seg(listId)}/${seg(tagId)}${suffix}`

type QueryValue = string | number | boolean | null | undefined

function withQuery(path: string, values: Record<string, QueryValue>): string {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(values)) {
    if (value == null || value === '' || value === false) continue
    query.set(key, value === true ? '1' : String(value))
  }
  const encoded = query.toString()
  return encoded ? `${path}?${encoded}` : path
}

// `minRevenue` is a floor on what the PROTOCOL earned on the row's extrinsic, which
// is a different question from `min` (the row's own value) and always in USD — it has
// no token denomination, so the unit toggle does not apply to it.
// `market` is one isolated money market's key (core, gigahdx, …) and is only ever
// sent on the money-market (`mm`) feed — the API refuses it anywhere else.
export interface ValueFilters { token?: string; min?: string; minRevenue?: string; identity?: string; market?: string }
export interface ExtrinsicFilters { call?: string; result?: string; origin?: string }
export interface EventFilters { event?: string }
// Which list on an account/tag detail page a total is being asked for, plus the
// filters that list is showing. The total must move with the filters, so every
// filter field a list can apply travels with the request.
export type ListTab = 'activity' | 'extrinsics' | 'events' | 'votes'
// Tab badges: the exact length of each list, unfiltered.
export interface TabCounts { extrinsics: number; extrinsicsOnBehalf?: number; events: number; votes: number }
export interface ListCountQuery extends ValueFilters, ExtrinsicFilters, EventFilters {
  tab: ListTab
  type?: string
  action?: string
  from?: string
  to?: string
}
// One list's length. `complete: false` = `total` counts only the newest rows of a
// list that runs deeper than one candidate window reaches, so the pages it numbers
// are real but are not all the list has.
export interface ListCount { total: number | null; complete: boolean }
// GET …/overview: the detail page's first reads in one request (the api's
// services/scopeOverview.ts). Each part is its standalone route's answer, or `pending`
// (still running at the api's budget) / `failed`, which the page asks for alone.
export type OverviewPart<T> = { state: 'ready'; value: T } | { state: 'pending' } | { state: 'failed' }
export interface ScopeOverview {
  counts: OverviewPart<TabCounts>
  listCounts: { activity: OverviewPart<ListCount>; votes: OverviewPart<ListCount> }
  positionsPresence: OverviewPart<PositionsPresence>
}
// The chain-wide Activity feed's length under the filters shown, plus the deepest
// offset the API serves it at. `total: null` = this category is assembled from
// several sources and cannot be counted without classifying chain-wide history, so
// its pager walks by `maxOffset` instead of numbering pages.
export interface ActivityCount extends ListCount { maxOffset: number }
// Global list totals, plus the deepest offset those lists serve — the events feed
// is far longer than its servable depth, so its pager needs both numbers.
export interface ListCounts { blocks: number; extrinsics: number; events: number; transfers: number; maxOffset: number }

export const api = {
  stats: (signal?: AbortSignal) => getTagged<ExplorerStats>(() => withQuery('/explorer/stats', { h: liveHeadTag() || undefined }), signal),
  blocks: (limit = 25, offset = 0, signal?: AbortSignal) => getTagged<BlockSummary[]>(() => withQuery('/explorer/blocks', { limit, offset, h: liveHeadTag() || undefined }), signal),
  block: (height: number, signal?: AbortSignal) => getJson<BlockDetail>(`/explorer/block/${height}`, signal),
  blockActivity: (height: number, signal?: AbortSignal) => getJson<ActivityRow[]>(`/explorer/block/${height}/activity`, signal),
  extrinsics: (limit = 25, signedOnly = false, from?: string, to?: string, offset = 0, filters?: ExtrinsicFilters, signal?: AbortSignal) =>
    getTagged<ExtrinsicSummary[]>(() => withQuery('/explorer/extrinsics', { limit, offset, signedOnly, from, to, ...filters, h: liveHeadTag() || undefined }), signal),
  extrinsic: (hash: string, signal?: AbortSignal) => getJson<ExtrinsicDetail>(`/explorer/extrinsic/${seg(hash)}`, signal),
  extrinsicAt: (height: number, index: number, signal?: AbortSignal) => getJson<ExtrinsicDetail>(`/explorer/extrinsic-at/${height}/${index}`, signal),
  extrinsicActivity: (hash: string, signal?: AbortSignal) => getJson<ActivityRow[]>(`/explorer/extrinsic/${seg(hash)}/activity`, signal),
  extrinsicAtActivity: (height: number, index: number, signal?: AbortSignal) => getJson<ActivityRow[]>(`/explorer/extrinsic-at/${height}/${index}/activity`, signal),
  extrinsicEncoded: (height: number, index: number, signal?: AbortSignal) =>
    getJson<{ encoded: string }>(`/explorer/extrinsic-at/${height}/${index}/encoded`, signal),
  // Gas for one EVM transaction, from the chain's own receipt (nothing indexes it).
  // 404 when the node cannot answer — the extrinsic page then omits the gas rows.
  evmReceipt: (txHash: string, signal?: AbortSignal) => getJson<EvmReceipt>(`/explorer/evm-tx/${seg(txHash)}/receipt`, signal),
  // The head renderer preloads this read, the post, the thread's first page and the
  // page's other path-determined reads with exactly these URLs
  // (api/src/routes/pageReads.ts, pinned by tests/page-reads.test.ts).
  referendum: (pallet: 'opengov' | 'democracy', index: number, signal?: AbortSignal, limit?: number) =>
    getJson<ReferendumDetail>(withQuery(`/explorer/referendum/${seg(pallet)}/${index}`, limit == null ? {} : { limit }), signal),
  dcaSchedule: (scheduleId: number, offset = 0, limit = 25, signal?: AbortSignal) => getJson<DcaScheduleDetail>(withQuery(`/explorer/dca/${scheduleId}`, { offset, limit }), signal),
  dcaScheduleAt: (height: number, index: number, kind: 'event' | 'extrinsic', signal?: AbortSignal) => getJson<{ scheduleId: number }>(withQuery(`/explorer/dca-at/${height}/${index}`, { kind }), signal),
  dcaExecution: (height: number, index: number, signal?: AbortSignal) => getJson<DcaExecutionDetail>(`/explorer/dca/exec/${height}/${index}`, signal),
  // The id is the u128 as a decimal string and travels as text end to end.
  // One cross-chain transfer from origin to destination, and those still under way.
  journey: (id: string, signal?: AbortSignal) => getJson<JourneyDetail>(`/explorer/journey/${id}`, signal),
  crosschain: (id: string, signal?: AbortSignal) => getJson<CrosschainMatch>(`/explorer/cross-chain/${id}`, signal),
  journeysUnderWay: (scope: { address?: string; tag?: string }, limit = 25, signal?: AbortSignal) => getJson<ActivityRow[]>(withQuery('/explorer/journeys/under-way', { ...scope, limit }), signal),
  intentOrder: (intentId: string, offset = 0, limit = 25, signal?: AbortSignal) => getJson<IntentOrderDetail>(withQuery(`/explorer/intent/${seg(intentId)}`, { offset, limit }), signal),
  // One pair's candles (quote per base), ending with the bucket in progress. Priced
  // from both pipelines, so its URL names the finalized head beside the price.
  pairChart: (base: number, quote: number, interval: string, count: number, signal?: AbortSignal) =>
    getTagged<PairChart>(() => withQuery('/explorer/pair-chart', { base, quote, interval, count, pg: priceHeadTag() || undefined, h: finalHeadTag() || undefined }), signal),
  trade: (height: number, index: number, signal?: AbortSignal) => getJson<TradeDetail>(`/explorer/trade/${height}/${index}`, signal),
  tradeEvent: (height: number, index: number, signal?: AbortSignal) => getJson<TradeDetail>(`/explorer/trade-event/${height}/${index}`, signal),
  events: (limit = 25, from?: string, to?: string, offset = 0, filters?: EventFilters, signal?: AbortSignal) => getTagged<EventRow[]>(() => withQuery('/explorer/events', { limit, offset, from, to, ...filters, h: liveHeadTag() || undefined }), signal),
  eventAt: (height: number, index: number, signal?: AbortSignal) => getJson<EventDetail>(`/explorer/event/${height}/${index}`, signal),
  activity: (limit = 25, from?: string, to?: string, offset = 0, type = 'all', filters?: ValueFilters, action?: string, signal?: AbortSignal) => getTagged<ActivityRow[]>(() => withQuery('/explorer/activity', { limit, offset, type, action, from, to, ...filters, h: liveHeadTag() || undefined }), signal),
  // What the Activity pager sizes itself against: the feed's length under exactly
  // these filters where it can be counted, and always the servable depth.
  activityCount: (type = 'all', from?: string, to?: string, filters?: ValueFilters, action?: string, signal?: AbortSignal) =>
    getJson<ActivityCount>(withQuery('/explorer/activity/count', { type, action, from, to, ...filters }), signal),
  counts: (signal?: AbortSignal) => getJson<ListCounts>('/explorer/counts', signal),
  // The isolated money markets the deployment configures, in display order — the
  // options of the money-market feeds' market filter.
  mmMarkets: (signal?: AbortSignal) => getJson<MmMarketOption[]>('/explorer/mm-markets', signal),
  // `pg` — the pushed price generation (priceHeadTag), on every price-bearing read.
  asset: (assetId: number, signal?: AbortSignal) => getTagged<AssetDetail>(() => withQuery(`/explorer/asset/${assetId}`, { pg: priceHeadTag() || undefined }), signal),
  // Which registry entries are one asset, and the one page each such family has.
  assetFamilies: (signal?: AbortSignal) => getJson<{ families: AssetFamily[] }>('/explorer/asset-families', signal),
  assetDcas: (assetId: number, signal?: AbortSignal) => getJson<AssetDcas>(`/explorer/asset/${assetId}/dcas`, signal),
  assetLimitOrders: (assetId: number, signal?: AbortSignal) => getJson<AssetLimitOrderBook>(`/explorer/asset/${assetId}/limit-orders`, signal),
  xcDestination: (slug: string, signal?: AbortSignal) => getJson<XcDestinationDetail>(`/explorer/xc-destination/${seg(slug)}`, signal),
  assetLiquidity: (assetId: number, signal?: AbortSignal) => getJson<AssetLiquidity>(`/explorer/asset/${assetId}/liquidity`, signal),
  poolDetail: (poolId: number, signal?: AbortSignal) => getJson<PoolDetail>(`/explorer/pool/${poolId}`, signal),
  // A concentrated-liquidity pool by its contract, and its own activity (swaps in it,
  // positions and vault acts on it).
  v3Pool: (address: string, signal?: AbortSignal) => getJson<UniswapV3PoolDetail>(`/explorer/pool/v3/${seg(address)}`, signal),
  v3PoolActivity: (address: string, limit = 25, signal?: AbortSignal) => getJson<ActivityRow[]>(withQuery(`/explorer/pool/v3/${seg(address)}/activity`, { limit }), signal),
  // The pool's series: whole life at a ladder grain, or a fromTs/toTs window refined
  // down to the swaps (same parameters as the other windowed pool histories).
  v3PoolHistory: (address: string, signal?: AbortSignal) => getJson<UniswapV3PoolHistory>(`/explorer/pool/v3/${seg(address)}/history`, signal),
  v3PoolLiquidity: (address: string, signal?: AbortSignal) => getJson<UniswapV3PoolLiquidity>(`/explorer/pool/v3/${seg(address)}/liquidity`, signal),
  v3PoolLps: (address: string, offset = 0, limit = 10, signal?: AbortSignal) => getJson<UniswapV3PoolLpsResponse>(withQuery(`/explorer/pool/v3/${seg(address)}/lps`, { offset, limit }), signal),
  v3PoolHistoryWindow: (address: string, fromTs: number, toTs: number, points: number, signal?: AbortSignal) =>
    getJson<UniswapV3PoolHistory>(withQuery(`/explorer/pool/v3/${seg(address)}/history`, { fromTs, toTs, points }), signal),
  omnipool: (signal?: AbortSignal) => getJson<OmnipoolDetail>('/explorer/omnipool', signal),
  // Chart-zoom refinement for the pool histories: the same models rebuilt on the
  // finest ladder grain that fits `points` (never below an hour) instead of the
  // daily default. fromTs/toTs — `from`/`to` are reserved by the API's filter guard.
  assetLiquidityWindow: (assetId: number, fromTs: number, toTs: number, points: number, signal?: AbortSignal) =>
    getJson<AssetLiquidity>(withQuery(`/explorer/asset/${assetId}/liquidity`, { fromTs, toTs, points }), signal),
  poolDetailWindow: (poolId: number, fromTs: number, toTs: number, points: number, signal?: AbortSignal) =>
    getJson<PoolDetail>(withQuery(`/explorer/pool/${poolId}`, { fromTs, toTs, points }), signal),
  omnipoolWindow: (fromTs: number, toTs: number, points: number, signal?: AbortSignal) =>
    getJson<OmnipoolDetail>(withQuery('/explorer/omnipool', { fromTs, toTs, points }), signal),
  // Same endpoint as the global activities feed, with the asset id pinned. Its newest
  // page is refetched when the finalized head moves (FINAL_PUSH_KEYS) and names that
  // head, as a pool's activity does, so the answer is never the previous head's. The
  // first read does not wait for the stream: it goes out untagged if no frame is in yet.
  assetActivity: (assetId: number, type = 'all', offset = 0, limit = 40, action?: string, from?: string, to?: string, min?: string, minRevenue?: string, signal?: AbortSignal) =>
    getJson<ActivityRow[]>(withQuery('/explorer/activity', { asset: assetId, type, offset, limit, action, from, to, min, minRevenue, h: offset === 0 ? finalHeadTag() || undefined : undefined }), signal),
  pools: (signal?: AbortSignal) => getJson<PoolsIndexResponse>('/explorer/pools', signal),
  // A pool's own activity: the swaps that happened IN it, merged with what its
  // share token did. The asset-pinned activity feed cannot answer this — a
  // routed swap's hops name the pool's members, not its share token.
  poolActivity: (poolId: number, limit = 25, signal?: AbortSignal) =>
    getJson<ActivityRow[]>(withQuery(`/explorer/pool/${poolId}/activity`, { limit, h: finalHeadTag() || undefined }), signal),
  // A pool's liquidity providers (share-token holders, farm principal
  // attributed), and one omnipool asset's LP ranking (position owners plus the
  // protocol's own shares). Both paged server-side over the full ranking.
  poolLps: (poolId: number, offset = 0, limit = 10, signal?: AbortSignal) =>
    getJson<PoolLpsResponse>(withQuery(`/explorer/pool/${poolId}/lps`, { offset, limit }), signal),
  omnipoolLps: (assetId: number, offset = 0, limit = 10, signal?: AbortSignal) =>
    getJson<OmnipoolAssetLpsResponse>(withQuery(`/explorer/omnipool/${assetId}/lps`, { offset, limit }), signal),
  holders: (assetId: number, offset = 0, limit = 100, signal?: AbortSignal) => getTagged<HoldersResponse>(() => withQuery(`/explorer/holders/${assetId}`, { offset, limit, pg: priceHeadTag() || undefined }), signal),
  // Refetched for a new price and for a new filed head, and names both.
  address: (address: string, signal?: AbortSignal) => getTagged<AddressDetail>(() => withQuery(`/explorer/address/${seg(address)}`, { pg: priceHeadTag() || undefined, h: filedHeadTag() || undefined }), signal),
  // Lightweight variant for the hover card: the API skips LP/DCA/proxy/multisig so
  // the preview loads fast (the card only shows name, value, holdings, volumes).
  addressSummary: (address: string, signal?: AbortSignal) => getJson<AddressDetail>(withQuery(`/explorer/address/${seg(address)}`, { summary: '1' }), signal),
  addressHistory: (address: string, signal?: AbortSignal) => getJson<AccountHistoryResponse>(`/explorer/address/${seg(address)}/history`, signal),
  // Value-chart variant: `series=1` leaves out the per-asset balance history, 98-99%
  // of the full payload and read only by the Balances treemap.
  addressHistorySeries: (address: string, signal?: AbortSignal) => getJson<AccountHistoryResponse>(withQuery(`/explorer/address/${seg(address)}/history`, { series: '1' }), signal),
  closeAccounts: (address: string, signal?: AbortSignal) => getJson<CloseAccountsResponse>(`/explorer/address/${seg(address)}/close-accounts`, signal),
  tagCloseAccounts: (tagId: string, signal?: AbortSignal) => getJson<CloseAccountsResponse>(`/explorer/tag/${seg(tagId)}/close-accounts`, signal),
  // `mark` (`m=`) names the activity mark a newest page is read for (markStamp in
  // hooks/useActivityMark.ts). The api ignores it: it gives the read a URL that no
  // cached answer from before the mark can match.
  accountActivity: (address: string, type = 'all', offset = 0, limit = 25, action?: string, from?: string, to?: string, filters?: ValueFilters, signal?: AbortSignal, mark?: string) =>
    getJson<ActivityRow[]>(withQuery(`/explorer/address/${seg(address)}/activity`, { type, offset, limit, action, from, to, ...filters, m: mark }), signal),
  accountExtrinsics: (address: string, offset = 0, limit = 25, from?: string, to?: string, filters?: ExtrinsicFilters, signal?: AbortSignal, mark?: string) =>
    getJson<ExtrinsicSummary[]>(withQuery(`/explorer/address/${seg(address)}/extrinsics`, { offset, limit, from, to, ...filters, m: mark }), signal),
  accountEvents: (address: string, offset = 0, limit = 25, from?: string, to?: string, filters?: EventFilters, signal?: AbortSignal, mark?: string) =>
    getJson<EventRow[]>(withQuery(`/explorer/address/${seg(address)}/events`, { offset, limit, from, to, ...filters, m: mark }), signal),
  // Governance votes cast by the account (OpenGov + Democracy + collectives).
  accountVotes: (address: string, offset = 0, limit = 25, from?: string, to?: string, signal?: AbortSignal) =>
    getJson<VoteRow[]>(withQuery(`/explorer/address/${seg(address)}/votes`, { offset, limit, from, to }), signal),
  // Where the protocol revenue this account generated came from (stream × asset).
  accountRevenueBreakdown: (address: string, signal?: AbortSignal) =>
    getJson<RevenueBreakdown>(`/explorer/address/${seg(address)}/revenue-breakdown`, signal),
  accountActivityCounts: (address: string, signal?: AbortSignal) => getJson<TabCounts>(`/explorer/address/${seg(address)}/counts`, signal),
  accountOverview: (address: string, signal?: AbortSignal) => getJson<ScopeOverview>(`/explorer/address/${seg(address)}/overview`, signal),
  // How many rows one list holds under exactly the filters it is showing. `total` is
  // exact for the rows it covers; `complete: false` = the list runs deeper than the
  // pages that total can number. `total: null` = no countable prefix at all.
  accountListCount: (address: string, query: ListCountQuery, signal?: AbortSignal) =>
    getJson<ListCount>(withQuery(`/explorer/address/${seg(address)}/list-count`, { ...query }), signal),
  // Largest value-changing events (big transfers/swaps/liquidations) for the
  // value-history chart's markers; defaults to the account's full indexed range.
  accountValueEvents: (address: string, from?: string, to?: string, signal?: AbortSignal) =>
    getJson<ValueEvent[]>(withQuery(`/explorer/address/${seg(address)}/value-events`, { from, to }), signal),
  tagValueEvents: (tagId: string, from?: string, to?: string, signal?: AbortSignal) =>
    getJson<ValueEvent[]>(withQuery(`/explorer/tag/${seg(tagId)}/value-events`, { from, to }), signal),
  tag: (tagId: string, signal?: AbortSignal) => getTagged<TagDetail>(() => withQuery(`/explorer/tag/${seg(tagId)}`, { h: filedHeadTag() || undefined }), signal),
  // Everything of the detail but `balanceHistory`, which is most of a large tag's payload.
  tagSeries: (tagId: string, signal?: AbortSignal) => getTagged<TagDetail>(() => withQuery(`/explorer/tag/${seg(tagId)}`, { series: '1', h: filedHeadTag() || undefined }), signal),
  // Which PUBLIC list a shared tag link belongs to — the tag page's provenance
  // line, and the probe that tells a public list tag apart from an unknown id
  // for a viewer with no tag map of their own (anonymous, or simply not
  // subscribed). 404 means neither: not public, or not a tag at all.
  publicListTagList: (tagId: string, signal?: AbortSignal) =>
    getJson<ListSummaryRef>(`/explorer/list-tag/${seg(tagId)}/list`, signal),
  // The tag's members as directory rows — the same shape /explorer/accounts
  // returns, so a tag page renders the directory table rather than its own list.
  tagMembers: (tagId: string, signal?: AbortSignal) =>
    getJson<AccountsPage>(`/explorer/tag/${seg(tagId)}/members`, signal),
  // Lightweight variant for the hover card (skips the heavy portfolio-history walk).
  tagSummary: (tagId: string, signal?: AbortSignal) => getJson<TagDetail>(withQuery(`/explorer/tag/${seg(tagId)}`, { summary: '1' }), signal),
  tagActivity: (tagId: string, type = 'all', offset = 0, limit = 25, action?: string, from?: string, to?: string, filters?: ValueFilters, signal?: AbortSignal, mark?: string) =>
    getJson<ActivityRow[]>(withQuery(`/explorer/tag/${seg(tagId)}/activity`, { type, offset, limit, action, from, to, ...filters, m: mark }), signal),
  tagExtrinsics: (tagId: string, offset = 0, limit = 25, from?: string, to?: string, filters?: ExtrinsicFilters, signal?: AbortSignal, mark?: string) =>
    getJson<ExtrinsicSummary[]>(withQuery(`/explorer/tag/${seg(tagId)}/extrinsics`, { offset, limit, from, to, ...filters, m: mark }), signal),
  tagEvents: (tagId: string, offset = 0, limit = 25, from?: string, to?: string, filters?: EventFilters, signal?: AbortSignal, mark?: string) =>
    getJson<EventRow[]>(withQuery(`/explorer/tag/${seg(tagId)}/events`, { offset, limit, from, to, ...filters, m: mark }), signal),
  tagVotes: (tagId: string, offset = 0, limit = 25, from?: string, to?: string, signal?: AbortSignal) =>
    getJson<VoteRow[]>(withQuery(`/explorer/tag/${seg(tagId)}/votes`, { offset, limit, from, to }), signal),
  governance: (signal?: AbortSignal) => getJson<GovernanceOverview>('/explorer/governance', signal),
  governanceReferenda: (pallet: 'opengov' | 'democracy', status?: string, offset = 0, limit = 25, signal?: AbortSignal) =>
    getJson<GovernanceReferendaPage>(withQuery('/explorer/governance/referenda', { pallet, status, offset, limit }), signal),
  governanceMotions: (body: 'tc' | 'council', offset = 0, limit = 25, signal?: AbortSignal) =>
    getJson<CollectiveMotionsPage>(withQuery('/explorer/governance/motions', { body, offset, limit }), signal),
  governanceTips: (offset = 0, limit = 25, signal?: AbortSignal) =>
    getJson<TreasuryTipsPage>(withQuery('/explorer/governance/tips', { offset, limit }), signal),
  // What this account / tag EARNED (User Revenue), per stream / pot / asset.
  accountUserRevenue: (address: string, range: RevenueRange, signal?: AbortSignal) =>
    getJson<UserRevenueBreakdown>(withQuery(`/explorer/address/${seg(address)}/user-revenue`, { range }), signal),
  tagUserRevenue: (tagId: string, range: RevenueRange, signal?: AbortSignal) =>
    getJson<UserRevenueBreakdown>(withQuery(`/explorer/tag/${seg(tagId)}/user-revenue`, { range }), signal),
  tagRevenueBreakdown: (tagId: string, signal?: AbortSignal) =>
    getJson<RevenueBreakdown>(`/explorer/tag/${seg(tagId)}/revenue-breakdown`, signal),
  // Grouped mode of the votes tab: one row per referendum, members combined.
  tagVotesByReferendum: (tagId: string, offset = 0, limit = 25, signal?: AbortSignal) =>
    getJson<VotesByReferendumPage>(withQuery(`/explorer/tag/${seg(tagId)}/votes-by-referendum`, { offset, limit }), signal),
  tagActivityCounts: (tagId: string, signal?: AbortSignal) => getJson<TabCounts>(`/explorer/tag/${seg(tagId)}/counts`, signal),
  tagOverview: (tagId: string, signal?: AbortSignal) => getJson<ScopeOverview>(`/explorer/tag/${seg(tagId)}/overview`, signal),
  tagListCount: (tagId: string, query: ListCountQuery, signal?: AbortSignal) =>
    getJson<ListCount>(withQuery(`/explorer/tag/${seg(tagId)}/list-count`, { ...query }), signal),
  search: (query: string, signal?: AbortSignal) => getJson<SearchResult[]>(withQuery('/explorer/search', { q: query }), signal),
  assets: (signal?: AbortSignal) => getTagged<AssetListItem[]>(() => withQuery('/explorer/assets', { pg: priceHeadTag() || undefined }), signal),
  // Token-filter variant: the same ordered directory without prices, totals or
  // sparklines — 74 kB down to 5.8 kB, since the combo reads ids and symbols only.
  assetFilterOptions: (signal?: AbortSignal) => getJson<AssetFilterItem[]>(withQuery('/explorer/assets', { fields: 'filter' }), signal),
  // The call/event names the data actually holds, for the name filters and the
  // alert form's pallet/name pickers. Cached an hour on both ends — a name list
  // moves only with a runtime upgrade.
  filterNames: (signal?: AbortSignal) => getJson<FilterNames>('/explorer/filter-names', signal),
  hdx: (signal?: AbortSignal) => getJson<HdxDashboard>('/explorer/hdx', signal),
  // Chart zoom: one /hdx history chart rebuilt over [fromTs, toTs] on the finest
  // ladder grain that fits `points` (hourly for a few days).
  hdxWindow: (chart: HdxWindowChart, fromTs: number, toTs: number, points: number, signal?: AbortSignal) =>
    getJson<ChartWindowPayload>(withQuery('/explorer/hdx/window', { chart, fromTs, toTs, points }), signal),
  revenue: (range: RevenueRange = '30d', signal?: AbortSignal) => getJson<RevenueDashboard>(withQuery('/explorer/revenue', { range }), signal),
  userRevenueSummary: (signal?: AbortSignal) => getJson<UserRevenueSummary>('/explorer/revenue/users/summary', signal),
  userRevenue: (range: RevenueRange = '30d', signal?: AbortSignal) => getJson<UserRevenueDashboard>(withQuery('/explorer/revenue/users', { range }), signal),
  userRevenueFlow: (after: string | null, signal?: AbortSignal) => getTagged<UserRevenueFlowResponse>(() => withQuery('/explorer/revenue/user-flow', { after: after || undefined, h: liveHeadTag() || undefined }), signal),
  // The staker-distributions section carries its own timeframe, so it reads its
  // own endpoint rather than the dashboard's.
  revenueStakers: (range: RevenueRange = 'all', signal?: AbortSignal) => getJson<StakerDistributions>(withQuery('/explorer/revenue/stakers', { range }), signal),
  // Chart-zoom refinement loaders: a finer series for a zoomed window. The
  // history windows are named in exact block space (the base series carries its
  // end-of-bucket block heights).
  assetPrices: (assetId: number, from: number, to: number, points: number, signal?: AbortSignal) => getJson<AssetPriceWindow>(withQuery(`/explorer/asset/${assetId}/prices`, { fromTs: from, toTs: to, points }), signal),
  addressHistoryWindow: (address: string, fromBlock: number, toBlock: number, signal?: AbortSignal) => getJson<AccountHistoryResponse>(withQuery(`/explorer/address/${seg(address)}/history`, { fromBlock, toBlock }), signal),
  tagHistoryWindow: (tagId: string, fromBlock: number, toBlock: number, signal?: AbortSignal) => getJson<AccountHistoryResponse>(withQuery(`/explorer/tag/${seg(tagId)}/history`, { fromBlock, toBlock }), signal),
  // The same windows as the value chart reads them: `series=1` leaves out the per-asset
  // balance history, which only the Balances treemap's zoom draws.
  addressHistorySeriesWindow: (address: string, fromBlock: number, toBlock: number, signal?: AbortSignal) => getJson<AccountHistoryResponse>(withQuery(`/explorer/address/${seg(address)}/history`, { fromBlock, toBlock, series: '1' }), signal),
  tagHistorySeriesWindow: (tagId: string, fromBlock: number, toBlock: number, signal?: AbortSignal) => getJson<AccountHistoryResponse>(withQuery(`/explorer/tag/${seg(tagId)}/history`, { fromBlock, toBlock, series: '1' }), signal),
  // Trading volume on the value chart's grid; the window (zoom) form takes the same block
  // range. A list tag reads its own surface (authed, or the public one — see listTagPath).
  volumeHistory: (scope: VolumeScope, window?: { fromBlock: number; toBlock: number }, signal?: AbortSignal) =>
    scopedJson<VolumeHistory>(scope, '/volume-history', window ? { fromBlock: window.fromBlock, toBlock: window.toBlock } : {}, signal),
  // Live feed: the head tag busts the edge micro-cache the moment a block lands.
  revenueFlow: (after?: string | null, signal?: AbortSignal) => getTagged<RevenueFlowResponse>(() => withQuery('/explorer/revenue/flow', { after: after || undefined, h: liveHeadTag() || undefined }), signal),
  hollar: (signal?: AbortSignal) => getJson<HollarDashboard>('/explorer/hollar', signal),
  // Chart zoom: one /hollar trend chart rebuilt over [fromTs, toTs] on the finest
  // ladder grain that fits `points` (hourly for a few days).
  hollarWindow: (chart: HollarWindowChart, fromTs: number, toTs: number, points: number, signal?: AbortSignal) =>
    getJson<ChartWindowPayload>(withQuery('/explorer/hollar/window', { chart, fromTs, toTs, points }), signal),
  ice: (signal?: AbortSignal) => getJson<IceDashboard>('/explorer/ice', signal),
  openIntents: (signal?: AbortSignal) => getJson<IceOpenIntents>('/explorer/intents/open', signal),
  juicer: (signal?: AbortSignal) => getJson<JuicerDashboard>('/explorer/juicer', signal),
  bil: (signal?: AbortSignal) => getJson<BilDashboard>('/explorer/bil', signal),
  bonds: (family: string, signal?: AbortSignal) => getJson<BondDashboard>(`/explorer/bonds/${seg(family)}`, signal),
  security: (signal?: AbortSignal) => getJson<SecurityDashboard>('/explorer/security', signal),
  // The Technical Committee alone; an api without the slim route answers 404, and
  // the dashboard carries the same view.
  techCommittee: (signal?: AbortSignal): Promise<TechCommitteeView> =>
    getJson<TechCommitteeView>('/explorer/security/committee', signal)
      .catch(async (e: unknown) => {
        if (!(e instanceof ApiError && e.status === 404)) throw e
        const d = await getJson<SecurityDashboard>('/explorer/security', signal)
        return { techCommittee: d.guardians.techCommittee, memberSetAtBlock: d.guardians.memberSetAtBlock }
      }),
  securityWormhole: (signal?: AbortSignal) => getJson<WormholeBridgeDetail>('/explorer/security/wormhole', signal),
  securityWithdrawLimit: (q: WithdrawBreakdownQuery, signal?: AbortSignal) => getJson<WithdrawBreakdown>(withQuery('/explorer/security/withdraw-limit', { ...q }), signal),
  accounts: (offset = 0, limit = 50, sort: AccountSort = 'value', signal?: AbortSignal) => getJson<AccountsPage>(withQuery('/explorer/accounts', { offset, limit, sort }), signal),
  contracts: (offset = 0, limit = 50, sort: ContractSort = 'created', signal?: AbortSignal) => getJson<ContractsPage>(withQuery('/explorer/contracts', { offset, limit, sort }), signal),
  // Lazy verified-contract artifacts (Code/Read sub-tabs); 404 when unverified.
  contractAbi: (address: string, signal?: AbortSignal) => getJson<ContractAbiPayload>(`/explorer/contract/${seg(address)}/abi`, signal),
  /** The verified ABI, or null for an unverified contract (200 either way, so no failed request is logged). */
  contractAbiIfAny: (address: string, signal?: AbortSignal) => getJson<ContractAbiPayload | null>(`/explorer/contract/${seg(address)}/abi?optional=1`, signal),
  contractSources: (address: string, signal?: AbortSignal) => getJson<ContractSourcesPayload>(`/explorer/contract/${seg(address)}/sources`, signal),
  compilerVersions: (signal?: AbortSignal) => getJson<{ versions: string[] }>('/explorer/contract/compiler-versions', signal),
  // Contract-tab activity: the contract's own transactions and events with
  // page-bounded verified-ABI decoding (method chips, named log params).
  contractTransactions: (address: string, offset = 0, limit = 25, signal?: AbortSignal) =>
    getJson<ContractTransactionsPage>(withQuery(`/explorer/contract/${seg(address)}/transactions`, { offset, limit }), signal),
  contractEvents: (address: string, offset = 0, limit = 25, signal?: AbortSignal) =>
    getJson<ContractEventsPage>(withQuery(`/explorer/contract/${seg(address)}/events`, { offset, limit }), signal),
  // Sourcify V2 verification (the same surface `forge verify-contract` uses).
  // The api mounts these under /v2 — nginx/vite strip the /api prefix — and a
  // failed submit answers with {customCode, message}, which ApiError surfaces.
  verifySubmit: async (address: string, body: { stdJsonInput: unknown; compilerVersion: string; contractIdentifier: string }): Promise<{ verificationId: string }> => {
    const response = await fetch(`/api/v2/verify/222222/${seg(address)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (response.status !== 202) {
      const errBody = await response.json().catch(() => null) as { message?: string; error?: string } | null
      throw new ApiError(response.status, errBody?.message || errBody?.error || `${response.status} ${response.statusText}`)
    }
    return response.json() as Promise<{ verificationId: string }>
  },
  verifyPoll: (verificationId: string, signal?: AbortSignal) => getJson<VerificationJob>(`/v2/verify/${seg(verificationId)}`, signal),
  // The daily histogram can mirror the activity page's tab + filters.
  daily: (scope: string, params?: { type?: string; action?: string; token?: string; market?: string }, signal?: AbortSignal) => getJson<DailyPoint[]>(withQuery(`/explorer/daily/${seg(scope)}`, { ...params }), signal),
  directoryActivityCounts: (keys: string[], signal?: AbortSignal) => getJson<DirectoryActivityCounts>(withQuery('/explorer/accounts/activity-counts', { keys: keys.join(',') }), signal),
  accountsDaily: (signal?: AbortSignal) => getJson<{ date: string; active: number; new: number }[]>('/explorer/accounts-daily', signal),
  tags: (signal?: AbortSignal) => getJson<Tag[]>('/explorer/tags', signal),
  // Public, shared-cacheable tag-list directory — no auth, no per-viewer
  // fields (subscribed etc. come only from the authenticated userApi.list).
  lists: (signal?: AbortSignal) => getJson<ListSummaryRef[]>('/explorer/lists', signal),
  // Display refs for wallet addresses (connect dialog): input order, null per
  // unparseable entry, canonical Polkadot/H160 display form + identity/profile.
  accountRefs: (addresses: string[], signal?: AbortSignal) =>
    getJson<(AccountRef | null)[]>(withQuery('/explorer/account-refs', { addresses: addresses.join(',') }), signal),
  list: (id: string, signal?: AbortSignal) => getJson<ListDetailResponse>(`/explorer/list/${seg(id)}`, signal),
  addressLists: (address: string, signal?: AbortSignal) => getJson<ListSummaryRef[]>(`/explorer/address/${seg(address)}/lists`, signal),
  // Public lists that TAG this address as a member — distinct from
  // addressLists above (lists the address itself OWNS). Same summary shape,
  // never tag names/other members (see the route's own comment).
  addressTaggedIn: (address: string, signal?: AbortSignal) => getJson<ListSummaryRef[]>(`/explorer/address/${seg(address)}/tagged-in`, signal),
}

export const userApi = {
  challenge: (address: string) => authedJson<LoginChallengeResponse>('POST', '/user/auth/challenge', { address }),
  verify: (address: string, nonce: string, signature: string) => authedJson<LoginResponse>('POST', '/user/auth/verify', { address, nonce, signature }),
  logout: () => authedJson<{ ok: true }>('POST', '/user/auth/logout'),
  // QR device-link handoff (see deviceLink.ts). All four live under
  // /user/auth/ so authedJson's 401 carve-out applies: a rejected code never
  // clears a session this device already holds.
  createDeviceLink: () => authedJson<DeviceLinkResponse>('POST', '/user/auth/device-link'),
  deviceLinkStatus: (linkId: string, signal?: AbortSignal) => authedJson<{ status: DeviceLinkStatus }>('GET', `/user/auth/device-link/${seg(linkId, SEGMENT.uuid)}`, undefined, signal),
  // Which account a code signs into, read before the claim and without consuming it.
  previewDeviceLink: (code: string) => authedJson<{ account: AccountRef }>('POST', '/user/auth/device-link/preview', { code }),
  claimDeviceLink: (code: string) => authedJson<LoginResponse>('POST', '/user/auth/device-link/claim', { code }),
  sessions: (signal?: AbortSignal) => authedJson<{ sessions: DeviceSession[] }>('GET', '/user/sessions', undefined, signal),
  revokeSession: (id: string) => authedJson<{ ok: true }>('DELETE', `/user/sessions/${seg(id)}`),
  // Data API tokens (the hydration-data host authenticates with these; CRUD
  // lives here where the wallet session is). The create response is the ONLY
  // place the raw secret ever appears.
  apiTokens: (signal?: AbortSignal) => authedJson<ApiTokensResponse>('GET', '/user/api-tokens', undefined, signal),
  createApiToken: (label: string) => authedJson<CreatedApiToken>('POST', '/user/api-tokens', { label }),
  revokeApiToken: (id: string) => authedJson<{ ok: true }>('DELETE', `/user/api-tokens/${seg(id)}`),
  // Admin (allowlist-gated server-side; 404 for everyone else).
  apiUsers: (signal?: AbortSignal) => authedJson<ApiUsersResponse>('GET', '/user/admin/api-users', undefined, signal),
  setApiUserLimits: (accountId: string, body: { perMinute: number; perDay: number; note?: string }) =>
    authedJson<{ ok: true }>('PUT', `/user/admin/api-users/${seg(accountId)}/limits`, body),
  clearApiUserLimits: (accountId: string) => authedJson<{ ok: true }>('DELETE', `/user/admin/api-users/${seg(accountId)}/limits`),
  adminRevokeApiToken: (id: string) => authedJson<{ ok: true }>('DELETE', `/user/admin/api-tokens/${seg(id)}`),
  me: (signal?: AbortSignal) => authedJson<MeResponse>('GET', '/user/me', undefined, signal),
  tagMap: (signal?: AbortSignal) => readTagMap(headers => authedFetch('/user/tag-map', { method: 'GET', signal, cache: 'no-store', headers })),
  setProfileName: (name: string) => authedJson<ProfileRef>('PUT', '/user/profile', { name }),
  setAvatar: (data: string) => authedJson<ProfileRef>('PUT', '/user/profile/avatar', { data }),
  clearAvatar: () => authedJson<ProfileRef>('DELETE', '/user/profile/avatar'),
  list: (id: string, signal?: AbortSignal) => authedJson<ListDetailResponse>('GET', `/user/lists/${seg(id)}`, undefined, signal),
  createList: (body: { name: string; note?: string; visibility: 'private' | 'public' }) => authedJson<ListDetailResponse>('POST', '/user/lists', body),
  updateList: (id: string, body: { name?: string; note?: string; visibility?: 'private' | 'public' }) => authedJson<ListDetailResponse>('PATCH', `/user/lists/${seg(id)}`, body),
  deleteList: (id: string) => authedJson<{ ok: true }>('DELETE', `/user/lists/${seg(id)}`),
  createTag: (id: string, body: { name: string; color?: string; icon?: string; note?: string }) => authedJson<ListTagDetail>('POST', `/user/lists/${seg(id)}/tags`, body),
  updateTag: (id: string, tagId: string, body: { name?: string; color?: string; icon?: string; note?: string }) => authedJson<ListTagDetail>('PATCH', `/user/lists/${seg(id)}/tags/${seg(tagId)}`, body),
  deleteTag: (id: string, tagId: string) => authedJson<{ ok: true }>('DELETE', `/user/lists/${seg(id)}/tags/${seg(tagId)}`),
  setTagMembers: (id: string, tagId: string, body: { add?: string[]; remove?: string[] }) => authedJson<ListTagDetail>('PUT', `/user/lists/${seg(id)}/tags/${seg(tagId)}/members`, body),
  // Drag/keyboard reorder: `accountIds` must be a permutation of the tag's
  // current members — the server 400s otherwise (see setMemberOrder).
  setMemberOrder: (id: string, tagId: string, accountIds: string[]) =>
    authedJson<ListTagDetail>('PUT', `/user/lists/${seg(id)}/tags/${seg(tagId)}/member-order`, { accountIds }),
  // A list tag's own aggregate view (combined balances/history/activity of all
  // its members) — same TagDetail shape the system /tag/:id page uses. Reaches
  // the authed surface or the public one depending on listId (see
  // listTagPath/PUBLIC_LIST_TAG): a private list's tag is owner/subscriber-only,
  // a public list's tag opens to whoever holds a link to it.
  listTag: (listId: string, tagId: string, signal?: AbortSignal) =>
    authedJson<TagDetail>('GET', listTagPath(listId, tagId), undefined, signal),
  listTagSeries: (listId: string, tagId: string, signal?: AbortSignal) =>
    authedJson<TagDetail>('GET', withQuery(listTagPath(listId, tagId), { series: '1' }), undefined, signal),
  // Chart-zoom refinement over the list tag's member set (block window).
  listTagHistoryWindow: (listId: string, tagId: string, fromBlock: number, toBlock: number, signal?: AbortSignal) =>
    authedJson<AccountHistoryResponse>('GET', withQuery(listTagPath(listId, tagId, '/history'), { fromBlock, toBlock }), undefined, signal),
  // Its value-chart form, without the per-asset balance history.
  listTagHistorySeriesWindow: (listId: string, tagId: string, fromBlock: number, toBlock: number, signal?: AbortSignal) =>
    authedJson<AccountHistoryResponse>('GET', withQuery(listTagPath(listId, tagId, '/history'), { fromBlock, toBlock, series: '1' }), undefined, signal),
  // The same activity feeds as the public ones, with the viewer's OWN and
  // subscribed tags counting as names for the identity filter. Identical params
  // and response shape, so a caller swaps endpoints and reads it unchanged.
  activity: (limit = 25, from?: string, to?: string, offset = 0, type = 'all', filters?: ValueFilters, action?: string, signal?: AbortSignal) =>
    authedJson<ActivityRow[]>('GET', withQuery('/user/activity', { limit, offset, type, action, from, to, ...filters }), undefined, signal),
  activityCount: (type = 'all', from?: string, to?: string, filters?: ValueFilters, action?: string, signal?: AbortSignal) =>
    authedJson<ActivityCount>('GET', withQuery('/user/activity/count', { type, action, from, to, ...filters }), undefined, signal),
  // Page size matches the anonymous twin's exactly: a hook that lets both
  // default steps the pager by one number and fills the page from the other,
  // which repeats rows and hides the › arrow for signed-in readers alone.
  accountActivity: (address: string, type = 'all', offset = 0, limit = 25, action?: string, from?: string, to?: string, filters?: ValueFilters, signal?: AbortSignal) =>
    authedJson<ActivityRow[]>('GET', withQuery(`/user/address/${seg(address)}/activity`, { type, offset, limit, action, from, to, ...filters }), undefined, signal),
  tagActivity: (tagId: string, type = 'all', offset = 0, limit = 25, action?: string, from?: string, to?: string, filters?: ValueFilters, signal?: AbortSignal) =>
    authedJson<ActivityRow[]>('GET', withQuery(`/user/tag/${seg(tagId)}/activity`, { type, offset, limit, action, from, to, ...filters }), undefined, signal),
  listTagMembers: (listId: string, tagId: string, signal?: AbortSignal) =>
    authedJson<AccountsPage>('GET', listTagPath(listId, tagId, '/members'), undefined, signal),
  listTagSummary: (listId: string, tagId: string, signal?: AbortSignal) =>
    authedJson<TagDetail>('GET', withQuery(listTagPath(listId, tagId), { summary: '1' }), undefined, signal),
  listTagActivity: (listId: string, tagId: string, type = 'all', offset = 0, limit = 25, action?: string, from?: string, to?: string, filters?: ValueFilters, signal?: AbortSignal) =>
    authedJson<ActivityRow[]>('GET', withQuery(listTagPath(listId, tagId, '/activity'), { type, offset, limit, action, from, to, ...filters }), undefined, signal),
  listTagExtrinsics: (listId: string, tagId: string, offset = 0, limit = 25, from?: string, to?: string, filters?: ExtrinsicFilters, signal?: AbortSignal) =>
    authedJson<ExtrinsicSummary[]>('GET', withQuery(listTagPath(listId, tagId, '/extrinsics'), { offset, limit, from, to, ...filters }), undefined, signal),
  listTagEvents: (listId: string, tagId: string, offset = 0, limit = 25, from?: string, to?: string, filters?: EventFilters, signal?: AbortSignal) =>
    authedJson<EventRow[]>('GET', withQuery(listTagPath(listId, tagId, '/events'), { offset, limit, from, to, ...filters }), undefined, signal),
  listTagUserRevenue: (listId: string, tagId: string, range: RevenueRange, signal?: AbortSignal) =>
    authedJson<UserRevenueBreakdown>('GET', withQuery(listTagPath(listId, tagId, '/user-revenue'), { range }), undefined, signal),
  listTagRevenueBreakdown: (listId: string, tagId: string, signal?: AbortSignal) =>
    authedJson<RevenueBreakdown>('GET', listTagPath(listId, tagId, '/revenue-breakdown'), undefined, signal),
  listTagVotes: (listId: string, tagId: string, offset = 0, limit = 25, from?: string, to?: string, signal?: AbortSignal) =>
    authedJson<VoteRow[]>('GET', withQuery(listTagPath(listId, tagId, '/votes'), { offset, limit, from, to }), undefined, signal),
  listTagVotesByReferendum: (listId: string, tagId: string, offset = 0, limit = 25, signal?: AbortSignal) =>
    authedJson<VotesByReferendumPage>('GET', withQuery(listTagPath(listId, tagId, '/votes-by-referendum'), { offset, limit }), undefined, signal),
  listTagGovernance: (listId: string, tagId: string, signal?: AbortSignal) =>
    authedJson<MembersGovernance>('GET', listTagPath(listId, tagId, '/governance'), undefined, signal),
  listTagActivityCounts: (listId: string, tagId: string, signal?: AbortSignal) =>
    authedJson<TabCounts>('GET', listTagPath(listId, tagId, '/counts'), undefined, signal),
  listTagListCount: (listId: string, tagId: string, query: ListCountQuery, signal?: AbortSignal) =>
    authedJson<ListCount>('GET', withQuery(listTagPath(listId, tagId, '/list-count'), { ...query }), undefined, signal),
  listTagValueEvents: (listId: string, tagId: string, from?: string, to?: string, signal?: AbortSignal) =>
    authedJson<ValueEvent[]>('GET', withQuery(listTagPath(listId, tagId, '/value-events'), { from, to }), undefined, signal),
  invite: (id: string, address: string) => authedJson<{ ok: true }>('POST', `/user/lists/${seg(id)}/invites`, { address }),
  revokeInvite: (id: string, address: string) => authedJson<{ ok: true }>('DELETE', `/user/lists/${seg(id)}/invites/${seg(address)}`),
  invites: (signal?: AbortSignal) => authedJson<ListSummaryRef[]>('GET', '/user/invites', undefined, signal),
  respondInvite: (listId: string, accept: boolean) => authedJson<{ ok: true }>('POST', `/user/invites/${seg(listId)}/${accept ? 'accept' : 'decline'}`),
  subscribe: (listId: string) => authedJson<{ ok: true }>('POST', '/user/subscriptions', { listId }),
  unsubscribe: (listId: string) => authedJson<{ ok: true }>('DELETE', `/user/subscriptions/${seg(listId)}`),
  setOrder: (listIds: string[]) => authedJson<{ order: string[] }>('PUT', '/user/list-order', { listIds }),
  // Same shape as api.accounts, folded under the caller's own tags too — see
  // useAccounts (useExplorerData.ts) for when this is used instead of the
  // public endpoint.
  accounts: (offset = 0, limit = 50, sort: AccountSort = 'value', signal?: AbortSignal) =>
    authedJson<AccountsPage>('GET', withQuery('/user/accounts', { offset, limit, sort }), undefined, signal),
  // Same shape as api.holders, folded under the caller's own tags too — see
  // useHolders (useExplorerData.ts) for when this replaces the public endpoint.
  holders: (assetId: number, offset = 0, limit = 100, signal?: AbortSignal) =>
    authedJson<HoldersResponse>('GET', withQuery(`/user/holders/${assetId}`, { offset, limit }), undefined, signal),

  // ── Notifications ────────────────────────────────────────────────────
  // Channels, alert rules and the inbox. Everything lives under
  // /user/notifications/, so nginx's uncached /api/user/ location and the
  // API's own no-store stamping cover it without a rule of their own.
  notificationsOverview: (signal?: AbortSignal) =>
    authedJson<NotificationsOverview>('GET', '/user/notifications/overview', undefined, signal),
  // 503 when the deployment carries no VAPID keys — the overview says so
  // first (vapidPublicKey === ''), so this is the race, not the normal path.
  registerWebPush: (subscription: WebPushSubscriptionInput, label?: string) =>
    authedJson<NotificationChannel>('POST', '/user/notifications/channels/webpush', { subscription, ...(label ? { label } : {}) }),
  createTelegramLink: () =>
    authedJson<NotificationTelegramLink>('POST', '/user/notifications/channels/telegram/link'),
  telegramLinkStatus: (linkId: string, signal?: AbortSignal) =>
    authedJson<{ status: NotificationLinkStatus }>('GET', `/user/notifications/channels/telegram/link/${seg(linkId, SEGMENT.uuid)}`, undefined, signal),
  deleteNotificationChannel: (id: string) =>
    authedJson<{ ok: true }>('DELETE', `/user/notifications/channels/${seg(id)}`),
  // Dispatches a real message through the real renderer, so a green reply means
  // the whole path works — not merely that the channel row exists.
  testNotificationChannel: (id: string) =>
    authedJson<{ ok: true }>('POST', `/user/notifications/channels/${seg(id)}/test`),
  createNotificationRule: (body: NotificationRuleInput) =>
    authedJson<NotificationRule>('POST', '/user/notifications/rules', body),
  updateNotificationRule: (id: string, body: NotificationRulePatch) =>
    authedJson<NotificationRule>('PATCH', `/user/notifications/rules/${seg(id)}`, body),
  deleteNotificationRule: (id: string) =>
    authedJson<{ ok: true }>('DELETE', `/user/notifications/rules/${seg(id)}`),
  notificationInbox: (limit = 50, offset = 0, signal?: AbortSignal) =>
    authedJson<NotificationInboxPage>('GET', withQuery('/user/notifications/inbox', { limit, offset }), undefined, signal),
  // No `ids` marks everything read — the inbox's own "you have seen these" call.
  markNotificationsRead: (ids?: string[]) =>
    authedJson<{ ok: true; marked: number; unread: number }>('POST', '/user/notifications/inbox/read', ids ? { ids } : {}),
  // Empties the history in one write. The rules are untouched and keep firing —
  // this is not unsubscribing, which is why the UI puts it behind a confirm.
  clearNotificationInbox: () =>
    authedJson<{ ok: true; cleared: number; unread: number }>('POST', '/user/notifications/inbox/clear', {}),
}

// ── Orders · Liquidity · Borrow tabs ─────────────────────────────────────
// One read per scope: an account, a system tag, or a list tag (authed for an
// owner/subscriber, anonymous for a public list's tag — see listTagPath).
function scopedJson<T>(scope: PositionScope, suffix: string, query: Record<string, QueryValue> = {}, signal?: AbortSignal): Promise<T> {
  if (scope.kind === 'account') return getJson<T>(withQuery(`/explorer/address/${seg(scope.address)}${suffix}`, query), signal)
  if (scope.kind === 'tag') return getJson<T>(withQuery(`/explorer/tag/${seg(scope.tagId)}${suffix}`, query), signal)
  return authedJson<T>('GET', withQuery(listTagPath(scope.listId, scope.tagId, suffix), query), undefined, signal)
}

export const positionsApi = {
  yields: (signal?: AbortSignal) => getJson<ExplorerYields>('/explorer/yields', signal),
  orderHistory: (scope: PositionScope, offset = 0, limit = 25, kind: OrderHistoryKind = 'all', signal?: AbortSignal) =>
    scopedJson<OrderHistoryPage>(scope, '/order-history', { offset, limit, kind: kind === 'all' ? null : kind }, signal),
  presence: (scope: PositionScope, signal?: AbortSignal) => scopedJson<PositionsPresence>(scope, '/positions-presence', {}, signal),
  liquidityRewards: (scope: PositionScope, signal?: AbortSignal) => scopedJson<LiquidityRewardsClaimed>(scope, '/liquidity-rewards', {}, signal),
  liquidityHistory: (scope: PositionScope, signal?: AbortSignal) => scopedJson<LiquidityHistory>(scope, '/liquidity-history', {}, signal),
  liquidityHistoryWindow: (scope: PositionScope, fromBlock: number, toBlock: number, signal?: AbortSignal) =>
    scopedJson<LiquidityHistory>(scope, '/liquidity-history', { fromBlock, toBlock }, signal),
  // Money-market history is per account only: markets are isolated and a tag's
  // members are never blended, so a tag reads each member's own.
  moneyMarketHistory: (address: string, signal?: AbortSignal) =>
    getJson<MoneyMarketHistory>(`/explorer/address/${seg(address)}/money-market-history`, signal),
  accountJuicer: (address: string, signal?: AbortSignal) =>
    getJson<AccountJuicer>(`/explorer/address/${seg(address)}/juicer`, signal),
  accountBil: (address: string, signal?: AbortSignal) =>
    getJson<AccountBil>(`/explorer/address/${seg(address)}/bil`, signal),
  accountBonds: (address: string, signal?: AbortSignal) =>
    getJson<AccountBonds>(`/explorer/address/${seg(address)}/bonds`, signal),
  moneyMarketEarned: (address: string, signal?: AbortSignal) =>
    getJson<MoneyMarketEarned>(`/explorer/address/${seg(address)}/money-market-earned`, signal),
  moneyMarketHistoryWindow: (address: string, fromBlock: number, toBlock: number, signal?: AbortSignal) =>
    getJson<MoneyMarketHistory>(withQuery(`/explorer/address/${seg(address)}/money-market-history`, { fromBlock, toBlock }), signal),
}

// Governance and forum reads (api/src/routes/governance.ts). Forum responses carry the
// store's `generation`; they are micro-cached two seconds at the edge.
// After the reader's own forum write, reads carry `g=<generation the write returned>`:
// a key the two-second edge micro-cache has never seen, so the author's next read is
// fresh (see api/src/routes/governance.ts). Until a write, the plain URLs stay shared.
let forumGeneration: string | null = null
export function setForumGeneration(g: string | null | undefined): void { if (g) forumGeneration = g }
const gen = () => forumGeneration ?? undefined

export const govApi = {
  clock: (signal?: AbortSignal) => getJson<GovClock>('/explorer/governance/clock', signal),
  referendumVotes: (pallet: 'opengov' | 'democracy', index: number, opts: { sort: 'power' | 'time'; side: 'all' | 'aye' | 'nay' | 'abstain'; q?: string; offset: number; limit: number }, signal?: AbortSignal) =>
    getJson<ReferendumVotesPage>(withQuery(`/explorer/referendum/${seg(pallet)}/${index}/votes`, { sort: opts.sort, side: opts.side === 'all' ? undefined : opts.side, q: opts.q, offset: opts.offset || undefined, limit: opts.limit }), signal),
  tracks: (signal?: AbortSignal) => getJson<GovernanceTracksResponse>('/explorer/governance/tracks', signal),
  // The conviction table alone; an api without the slim route answers 404, and the
  // full tracks read carries the same table.
  convictions: (signal?: AbortSignal): Promise<GovernanceConvictionsResponse> =>
    getJson<GovernanceConvictionsResponse>('/explorer/governance/convictions', signal)
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 404) return getJson<GovernanceTracksResponse>('/explorer/governance/tracks', signal)
        throw e
      }),
  tallyHistory: (pallet: 'opengov' | 'democracy', index: number, signal?: AbortSignal) =>
    getJson<TallyHistory>(`/explorer/referendum/${seg(pallet)}/${index}/tally-history`, signal),
  calendar: (from: string, to: string, signal?: AbortSignal) => getJson<GovernanceCalendar>(withQuery('/explorer/governance/calendar', { from, to }), signal),
  tagGovernance: (tagId: string, signal?: AbortSignal) => getJson<MembersGovernance>(`/explorer/tag/${seg(tagId)}/governance`, signal),
  accountGovernance: (address: string, signal?: AbortSignal) => getJson<AccountGovernance>(`/explorer/address/${seg(address)}/governance`, signal),
  stats: (signal?: AbortSignal) => getJson<GovernanceStats>('/explorer/governance/stats', signal),
  // POST: a reader's account set never goes into a URL (access logs keep URLs beside
  // the IP). An api without the POST route answers 404/405, and only then is the
  // older GET form used.
  needsVote: async (accounts: string[], signal?: AbortSignal): Promise<NeedsVote> => {
    const response = await fetch('/api/explorer/governance/needs-vote', {
      method: 'POST', signal, cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accounts }),
    })
    if (response.status === 404 || response.status === 405) return getJson<NeedsVote>(withQuery('/explorer/governance/needs-vote', { accounts: accounts.join(',') }), signal)
    if (!response.ok) {
      const body = await response.json().catch(() => null) as ApiErrorBody | null
      throw new ApiError(response.status, body?.message || body?.error || `${response.status} ${response.statusText}`, body ?? {})
    }
    return response.json() as Promise<NeedsVote>
  },
  discussions: (opts: { q?: string; kind?: ListedPostKind; cursor?: string | null; limit?: number }, signal?: AbortSignal) =>
    getJson<DiscussionsPage>(withQuery('/explorer/forum/discussions', { q: opts.q, kind: opts.kind === 'discussion' ? undefined : opts.kind, cursor: opts.cursor ?? undefined, limit: opts.limit, g: gen() }), signal),
  post: (postId: string, signal?: AbortSignal) => getJson<ForumPost>(withQuery(`/explorer/forum/post/${seg(postId)}`, { g: gen() }), signal),
  thread: (threadKey: string, opts: { sort?: ThreadSort; filter?: ThreadFilter; cursor?: string | null; limit?: number }, signal?: AbortSignal) =>
    getJson<ForumThread>(withQuery(`/explorer/forum/thread/${seg(threadKey)}`, { sort: opts.sort, filter: opts.filter ?? undefined, cursor: opts.cursor ?? undefined, limit: opts.limit, g: gen() }), signal),
  revisions: (targetId: string, signal?: AbortSignal) => getJson<ForumRevisions>(withQuery(`/explorer/forum/revisions/${seg(targetId)}`, { g: gen() }), signal),
  moderationLog: (cursor: string | null, signal?: AbortSignal) =>
    getJson<ModerationLogPage>(withQuery('/explorer/forum/moderation-log', { cursor: cursor ?? undefined, limit: 50, g: gen() }), signal),
  accountForumCount: (address: string, signal?: AbortSignal) =>
    getJson<AccountForumPage>(withQuery(`/explorer/address/${seg(address)}/forum`, { limit: 1 }), signal),
  accountForum: (address: string, cursor?: string | null, signal?: AbortSignal) =>
    getJson<AccountForumPage>(withQuery(`/explorer/address/${seg(address)}/forum`, { cursor: cursor ?? undefined, limit: 25 }), signal),
  /** What a tag's or list tag's members wrote, in one list; every row names its author. */
  membersForum: (scope: PositionScope, cursor?: string | null, limit = 25, signal?: AbortSignal) =>
    scopedJson<AccountForumPage>(scope, '/forum', { cursor: cursor ?? undefined, limit }, signal),
}

// The forum's writes (api/src/routes/forum.ts): bearer session, never cached. Every
// write returns the forum generation it produced, which the reads above then carry.
export const forumApi = {
  me: (signal?: AbortSignal) => authedJson<ForumMe>('GET', '/user/forum/me', undefined, signal),
  permissions: (postId: string, signal?: AbortSignal) => authedJson<ForumPermissions>('GET', `/user/forum/permissions/${seg(postId)}`, undefined, signal),
  createDiscussion: (body: { title: string; body: string; labels: string[] }) => authedJson<ForumPostWrite>('POST', '/user/forum/discussions', body),
  editPost: (postId: string, body: { title?: string; body?: string; tldr?: string; labels?: string[] }) => authedJson<ForumPostWrite>('PATCH', `/user/forum/posts/${seg(postId)}`, body),
  deletePost: (postId: string) => authedJson<{ ok: true; generation: string }>('DELETE', `/user/forum/posts/${seg(postId)}`),
  addUpdate: (postId: string, body: string) => authedJson<ForumCommentWrite>('POST', `/user/forum/posts/${seg(postId)}/updates`, { body }),
  createComment: (body: { threadKey: string; parentId?: string | null; body: string }) => authedJson<ForumCommentWrite>('POST', '/user/forum/comments', body),
  editComment: (id: string, body: string) => authedJson<ForumCommentWrite>('PATCH', `/user/forum/comments/${seg(id)}`, { body }),
  deleteComment: (id: string) => authedJson<{ ok: true; generation: string }>('DELETE', `/user/forum/comments/${seg(id)}`),
  report: (body: { targetId: string; reason: string; note?: string }) => authedJson<{ ok: true; autoHidden: boolean }>('POST', '/user/forum/reports', body),
  queue: (signal?: AbortSignal) => authedJson<ModerationQueue>('GET', '/user/admin/forum/queue', undefined, signal),
  moderate: (body: { targetId: string; action: string; reasonCode: string }) => authedJson<{ ok: true; generation: string }>('POST', '/user/admin/forum/moderate', body),
  setReport: (reportId: string, status: 'resolved' | 'dismissed') => authedJson<{ ok: true }>('POST', `/user/admin/forum/reports/${seg(reportId, SEGMENT.hex32)}`, { status }),
  mute: (body: { account: string; until: string | null; reason: string }) => authedJson<{ ok: true }>('POST', '/user/admin/forum/sanctions', body),
}

// The fetch helpers, for the feature modules that keep their own clients (api/volume.ts).
export { getJson, withQuery }

import type { FastifyPluginAsync, FastifyRequest } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import type { ClickHouseClient } from '../../db/client.ts'
import { MAX_UINT32, badRequest, zAssetId, zHexAddress, zIsoTimestamp, zQueryInt } from '../schemas/common.ts'
import { EXPLORER_UPSTREAM_MAX_INFLIGHT, explorerGet, explorerUpstreamInflight, upstreamPath } from '../services/explorerUpstream.ts'
import { tradeFeedHeads } from '../services/tradeFeedHead.ts'
import {
  TRADE_KINDS, TRADE_KIND_DESCRIPTION, parseUpstreamTradePage, type UpstreamTradeEntry, type UpstreamTradePage,
} from '../services/tradeActivity.ts'

// GET /v1/activity/trades — the chain-wide trade activity feed (the explorer's Activity
// page, Trade tab), read from the explorer api over the internal network
// (services/explorerUpstream.ts) and mapped into the row below.
//
// It pages by CURSOR only. The first page (no `before`) is the newest rows. A next page
// whose cursor is SETTLED (TRADE_CURSOR_LIVE_BLOCKS below the sources' watermark,
// tradeFeedHead.ts) asks the explorer for one bounded window ENDING at a ceiling
// aligned up from the cursor's block (`toBlock`, floored by `fromBlock`) and keeps the
// rows strictly older than the cursor: every reader whose cursor falls in the same
// aligned stretch shares one upstream read, a page costs the same however deep it is,
// and it is final, so it is cached long. A cursor nearer the head is read from the live,
// head-keyed feed — the same upstream page the first page reads — and held for seconds,
// so a row that lands late still appears. Either way a moving head can neither
// duplicate nor skip a row. There is no offset: a deep offset page is a window the
// explorer must grow to that depth (seconds cold) and shifts as rows arrive.
//
// Every upstream read is a fixed-size page (UPSTREAM_PAGE rows), sliced here, so a
// page's key does not depend on the reader's `limit`.

export const TRADE_FEED_MAX_LIMIT = 100
// Larger than the largest page plus its look-ahead row, so a page is one upstream read
// even when the cursor's aligned stretch still holds rows the page steps over.
export const UPSTREAM_PAGE = 200
// The explorer's offset bound for the trade family (a test pins it).
export const EXPLORER_MAX_OFFSET = 2_500
const MAX_CURSOR_PAGES = 5
// A settled cursor's ceiling is its block rounded UP to a multiple of this, so readers
// whose cursors fall in one stretch share the upstream read (~128 blocks ≈ 5 minutes of
// chain, a few dozen trade rows, well inside one upstream page).
export const CURSOR_ALIGN_BLOCKS = 128
// A cursor this close to the sources' settled watermark is read from the live feed:
// twice the margin the explorer requires below it for a ceiling, so the two never disagree.
export const TRADE_CURSOR_LIVE_BLOCKS = 64
// A settled page reads the block range just below its ceiling: the explorer's sources
// read newest-first by block height, and a range bounds each of them to its own
// granules, where a ceiling alone would sort everything below it. The range widens
// (×8 each step, then to the start of history) only when it holds too few rows — a
// quiet stretch. 14,336 blocks is about nine hours at today's ~37,000 blocks a day and
// holds a few thousand trade rows. Multiples of CURSOR_ALIGN_BLOCKS, so the floors align too.
export const CURSOR_SPANS: ReadonlyArray<number | null> = [14_336, 114_688, 917_504, null]
// The newest page and a near-head cursor page follow the head; a settled cursor page
// cannot change.
export const NEWEST_PAGE_MAX_AGE_S = 3
export const CURSOR_PAGE_MAX_AGE_S = 3_600
// In-process holding is bounded below the shared cache's: an hour of every cursor a
// walker visits is the sidecar's job, not this process's memory.
const CURSOR_PAGE_HELD_MS = 300_000
// At most this many next-page reads run ahead of their reader, and only while the
// upstream has room to spare for readers who are waiting.
const MAX_PREFETCH = 2
let prefetching = 0

const CURSOR_RE = /^(\d{1,10})-(\d{1,10}|x)$/
// Paging parameters other endpoints take that this one does not: refused, so a client
// paging by offset or date gets an error instead of page 0 on every request.
const NOT_TAKEN = ['offset', 'from', 'to']

const zTradeActivityRow = z.object({
  id: z.string().describe('Stable row id: `<blockHeight>-<eventIndex>` (the event the row is read from), or `<blockHeight>-x<extrinsicIndex>` for a row without an event index.'),
  kind: z.enum(TRADE_KINDS).describe(TRADE_KIND_DESCRIPTION),
  blockHeight: z.number().int(),
  eventIndex: z.number().int().nullable(),
  extrinsicIndex: z.number().int().nullable().describe('Null for a block-hook action (a DCA execution, a scheduled settlement).'),
  timestamp: zIsoTimestamp,
  account: zHexAddress.nullable().describe('Who acted: the trader (the proxied or multisig account when the extrinsic ran on behalf of one), the order owner for OTC and intent rows. Null when the explorer names nobody.'),
  assetIn: zAssetId.nullable(),
  amountIn: z.string().nullable().describe('Raw on-chain integer units of `assetIn`.'),
  assetOut: zAssetId.nullable(),
  amountOut: z.string().nullable().describe('Raw on-chain integer units of `assetOut`.'),
  valueUsd: z.string().nullable().describe('USD value at event time (2 decimals), as the explorer values the row; null when no price was known.'),
  dcaScheduleId: z.number().int().nullable().describe('`dca` and `dcaFailed` rows: the DCA schedule.'),
  intent: z.object({
    id: z.string().describe('The intent id (u128, decimal string).'),
    kind: z.enum(['swap', 'dca']).describe('`swap`: a limit order; `dca`: a DCA intent.'),
    partiallyFillable: z.boolean().describe('The ORDER may be filled in parts (its own flag, the same on every row of the intent).'),
    partialFill: z.boolean().describe('This row is a fill that resolved only part of the order (the chain\'s partial-resolution event).'),
  }).nullable().describe('Intent rows only.'),
  otc: z.object({
    orderId: z.number().int(),
    partial: z.boolean().describe('A partial fill (OTC.PartiallyFilled).'),
  }).nullable().describe('OTC rows only.'),
  crossChain: z.object({
    destinationChain: z.string().nullable(),
    destinationSymbol: z.string().nullable(),
    destinationAmount: z.string().nullable().describe('Raw units of the destination asset, in `destinationDecimals`.'),
    destinationDecimals: z.number().int().nullable(),
    status: z.string().nullable().describe('The settlement status as the cross-chain solver reports it: KNOWN_DEPOSIT_TX, PENDING_DEPOSIT, INCOMPLETE_DEPOSIT, PROCESSING, SUCCESS, REFUNDED or FAILED.'),
  }).nullable().describe('`crossChainSwap` rows only. Resolved off chain after the fact; null fields until it is, and a page held in a cache can show an earlier state for as long as it is held.'),
  explorerPath: z.string().nullable().describe('The explorer page this row links to, as the explorer\'s own Activity table links it — a path relative to the explorer site\'s origin, starting with `/` (shapes in the route description); null when the explorer has none.'),
})

const zTradeActivityPage = z.object({
  items: z.array(zTradeActivityRow),
  limit: z.number().int(),
  hasMore: z.boolean().describe('Older rows exist after this page. False only at the start of the indexed history.'),
  nextCursor: z.string().nullable().describe('Pass as `before` to read the next (older) page; null exactly when `hasMore` is false.'),
})

const DESCRIPTION = [
  'Every trade activity on chain, newest first — the row set of the explorer\'s Activity page, Trade tab: market swaps (Router routes, direct pool trades, Hollar Stability Module trades, direct concentrated-liquidity swaps), DCA executions (and failed ones), OTC orders (placed, filled, pulled), ICE intents (placed, filled, cancelled, expired, DCA-intent trades) and cross-chain swaps. Classified exactly as the explorer classifies them, so a router hop, a fee purchase or a DCA keeper leg is never a row of its own.',
  'HOW IT DIFFERS FROM /v1/trades: that route lists market swaps only, pages by offset with a `totalCount`, and filters by account and asset. This one lists the explorer\'s whole trade family, pages by cursor, links every row to its explorer page, and takes no filter.',
  'WHO THE ROWS ARE: everyone who trades, the protocol included — roughly half of all rows are the protocol\'s own small conversions (the fee processor and the referral pot converting collected fees, typically under $1 each). Every row is returned; there is no filter.',
  'FINALIZED ONLY: every row is in a finalized block, so a served row never changes or disappears. The newest page therefore trails wall-clock time by the chain\'s finality plus the explorer\'s rebuild of the shared window — typically about 40–100 s.',
  'PAGING (cursor only): read the first page without `before` — the newest rows — then pass each response\'s `nextCursor` as `before` until `hasMore` is false. Order is (block, event) descending, and a cursor page holds exactly the rows strictly older than the cursor, so a walk visits every row once — no duplicate and no gap however the head moves meanwhile — and reaches the start of the indexed history. A cursor page more than a few minutes below the head is final and cached for an hour; one nearer the head follows the head like the first page. There is no offset and no total: the trade family cannot be counted without classifying the chain\'s whole history, so none is published rather than an estimate. `offset`, `from` and `to` are refused.',
  'LINKS: `explorerPath` is the page the explorer\'s own Activity table links the row to, as a path relative to the explorer site\'s origin (it starts with `/`; prefix the origin to link it): a DCA execution or failed execution → `/dca/<scheduleId>`; an intent row → `/intent/<intentId>`; a cross-chain swap → `/extrinsic/<block>-<extrinsicIndex>`; a swap → `/swap/<block>-e<eventIndex>`; an OTC row → `/otc-place/…`, `/otc-fill/…` or `/otc-pull/<block>-e<eventIndex>`. A row without an event index takes `/<slug>/<block>-<extrinsicIndex>`; null when the explorer offers no page.',
  'No protocol revenue is attached.',
].join('\n\n')

const zQuery = z.object({
  limit: zQueryInt(1, TRADE_FEED_MAX_LIMIT).default(20),
  before: z.string().regex(CURSOR_RE, 'expected a cursor <blockHeight>-<eventIndex> (or <blockHeight>-x)').optional()
    .describe('A `nextCursor` from a previous page: return the rows strictly older than it. Omit for the newest rows.'),
})

// A cursor names the last row served: its block and event index, or `x` for a row
// without an event index (which sorts after every indexed event of its block, and whose
// page always ends with every such row of the block — see the route).
export interface TradeCursor { blockHeight: number; eventIndex: number }
export function parseTradeCursor(value: string): TradeCursor | null {
  const m = CURSOR_RE.exec(value)
  return m ? { blockHeight: Number(m[1]), eventIndex: m[2] === 'x' ? -1 : Number(m[2]) } : null
}
export function tradeCursorOf(row: { blockHeight: number; eventIndex: number }): string {
  return `${row.blockHeight}-${row.eventIndex < 0 ? 'x' : row.eventIndex}`
}
/** Strictly older than the cursor; a `-x` cursor has served its whole block. */
export function olderThan(cursor: TradeCursor) {
  return (row: { blockHeight: number; eventIndex: number }): boolean =>
    row.blockHeight < cursor.blockHeight || (cursor.eventIndex >= 0 && row.blockHeight === cursor.blockHeight && row.eventIndex < cursor.eventIndex)
}

/** The ceiling a settled cursor's read ends at: its block aligned up, never past `maxCeiling`. */
export function alignedCeiling(cursorBlock: number, maxCeiling: number): number {
  const up = Math.ceil(cursorBlock / CURSOR_ALIGN_BLOCKS) * CURSOR_ALIGN_BLOCKS
  return up <= maxCeiling ? up : cursorBlock
}

/**
 * The rows a page shows: the first `limit`, extended through every remaining row of the
 * last block that has no event index — those share one cursor (`<block>-x`), so a page
 * may not end between them.
 */
export function pageSlice<T extends { blockHeight: number; eventIndex: number }>(rows: T[], limit: number): T[] {
  let end = Math.min(limit, rows.length)
  const last = rows[end - 1]
  if (last && last.eventIndex < 0) while (end < rows.length && rows[end].blockHeight === last.blockHeight && rows[end].eventIndex < 0) end++
  return rows.slice(0, end)
}

// `exhausted`: the upstream feed ended inside what was read.
interface Collected { rows: UpstreamTradeEntry[]; exhausted: boolean }

function refuseUntakenParams(request: FastifyRequest): void {
  const search = new URLSearchParams(request.url.split('?')[1] ?? '')
  const given = NOT_TAKEN.filter(key => search.has(key))
  if (given.length) throw badRequest(`${given.join(', ')} ${given.length > 1 ? 'are' : 'is'} not taken here: page with before=<nextCursor> from the previous page`)
}

export const activityRoutes: FastifyPluginAsync<{ client: ClickHouseClient }> = async (fastify, opts) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>()

  const upstream = (base: Record<string, string | number | undefined>, offset: number): string =>
    upstreamPath('/explorer/activity', { ...base, type: 'trade', finalized: 1, revenue: 0, limit: UPSTREAM_PAGE, offset })

  // Up to `need` upstream rows `keep` accepts, read as consecutive fixed-size pages.
  const collect = async (base: Record<string, string | number | undefined>, need: number, ttlMs: number, keep: (row: UpstreamTradeEntry) => boolean, maxPages: number): Promise<Collected> => {
    const out: Collected['rows'] = []
    for (let pages = 0, offset = 0; out.length < need && pages < maxPages && offset <= EXPLORER_MAX_OFFSET; pages++, offset += UPSTREAM_PAGE) {
      const page = (await explorerGet<UpstreamTradePage>(upstream(base, offset), ttlMs, parseUpstreamTradePage))?.rows ?? []
      out.push(...page.filter(keep))
      if (page.length < UPSTREAM_PAGE) return { rows: out, exhausted: true }
    }
    return { rows: out, exhausted: false }
  }

  // The settled read of the rows strictly older than `c`: the narrowest range below its
  // aligned ceiling that holds `wanted` of them, or everything down to the start of history.
  const settledBase = (ceiling: number, span: number | null) => {
    const fromBlock = span == null ? 0 : ceiling - span
    return { toBlock: ceiling, fromBlock: fromBlock > 0 ? fromBlock : undefined }
  }
  const afterSettledCursor = async (c: TradeCursor, wanted: number, maxCeiling: number): Promise<Collected> => {
    const ceiling = alignedCeiling(c.blockHeight, maxCeiling)
    for (const span of CURSOR_SPANS) {
      const base = settledBase(ceiling, span)
      const got = await collect(base, wanted, CURSOR_PAGE_HELD_MS, olderThan(c), MAX_CURSOR_PAGES)
      // Enough rows, the read stopped on its page bound, or nothing lies below the range.
      if (got.rows.length >= wanted || !got.exhausted || base.fromBlock == null) return got
    }
    return { rows: [], exhausted: true }
  }

  // Start the read the reader's next page will make, so that page is usually warm. Only
  // the first range's first page, only a few at a time, and only while the upstream has
  // room for readers who are waiting; a failure is the next page's to report.
  const prefetch = (next: TradeCursor, maxCeiling: number): void => {
    if (prefetching >= MAX_PREFETCH || explorerUpstreamInflight() >= EXPLORER_UPSTREAM_MAX_INFLIGHT - 2) return
    prefetching++
    const base = settledBase(alignedCeiling(next.blockHeight, maxCeiling), CURSOR_SPANS[0])
    explorerGet<UpstreamTradePage>(upstream(base, 0), CURSOR_PAGE_HELD_MS, parseUpstreamTradePage)
      .catch(() => null)
      .finally(() => { prefetching-- })
  }

  app.get('/v1/activity/trades', {
    schema: {
      tags: ['activity'],
      summary: 'Trade activity, newest first (finalized, cursor-paged)',
      description: DESCRIPTION,
      querystring: zQuery,
      response: { 200: zTradeActivityPage },
    },
  }, async (request, reply) => {
    refuseUntakenParams(request)
    const { limit } = request.query
    const cursor = request.query.before ? parseTradeCursor(request.query.before) : null
    if (cursor && cursor.blockHeight > MAX_UINT32) throw badRequest(`before names block ${cursor.blockHeight}, past the largest block number`)
    const heads = cursor ? await tradeFeedHeads(opts.client) : null
    if (cursor && heads && cursor.blockHeight > heads.head) throw badRequest(`before names block ${cursor.blockHeight}, above the newest indexed block`)
    // The explorer accepts a ceiling only well below the sources' watermark; a cursor
    // nearer than this reads the live feed. The first page reads the live feed anyway.
    const maxCeiling = heads ? heads.settled - TRADE_CURSOR_LIVE_BLOCKS : -1
    const settled = cursor != null && cursor.blockHeight <= maxCeiling
    const need = limit + 1
    let collected: Collected
    try {
      collected = !cursor
        ? await collect({}, need, NEWEST_PAGE_MAX_AGE_S * 1000, () => true, 1)
        : settled
          ? await afterSettledCursor(cursor, need, maxCeiling)
          : await collect({}, need, NEWEST_PAGE_MAX_AGE_S * 1000, olderThan(cursor), Number.POSITIVE_INFINITY)
    } catch (err) {
      // The explorer refused the ceiling the cursor maps to: say so in this route's terms.
      if ((err as { statusCode?: number }).statusCode === 400 && cursor) throw badRequest(`before (${request.query.before}) cannot be paged from yet; retry shortly`)
      throw err
    }
    if (cursor && !collected.exhausted && collected.rows.length < need) {
      throw badRequest(`before (${request.query.before}) names a block that holds more rows than one page can step over`)
    }
    const pageRows = pageSlice(collected.rows, limit)
    const hasMore = collected.rows.length > pageRows.length || (!collected.exhausted && collected.rows.length >= need)
    const items = pageRows.flatMap(entry => (entry.row ? [entry.row] : []))
    if (items.length < pageRows.length) request.log.warn({ skipped: pageRows.length - items.length }, 'trade activity rows of an unknown shape were left out')
    const next = hasMore && pageRows.length ? pageRows[pageRows.length - 1] : null
    if (next && next.blockHeight <= maxCeiling) prefetch(next, maxCeiling)
    reply.header('cache-control', `public, max-age=${settled ? CURSOR_PAGE_MAX_AGE_S : NEWEST_PAGE_MAX_AGE_S}`)
    return { items, limit, hasMore, nextCursor: next ? tradeCursorOf(next) : null }
  })
}

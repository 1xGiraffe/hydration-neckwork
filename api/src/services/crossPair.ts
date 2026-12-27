import type { ClickHouseClient } from '../db/client.ts'
import { knownExplorerAsset } from './explorerAssets.ts'
import type { OHLCVInterval } from './ohlcvService.ts'
import { carryCandleOpens, queryOHLCV, toClickHouseDateTime } from './ohlcvService.ts'
import { bucketStart, overlayRouteCandles, pairPriceSource, queryRouteCandles, type PairPriceSource, type RouteReadHeads, type Sourced } from './pairPriceSource.ts'

/**
 * Cross-pair OHLC, computed from the per-block ratio.
 *
 * The one place a pair's candles are derived, for every surface that serves them.
 *
 * WHY PER BLOCK, and not from the two assets' stored candles: min and max do not
 * survive division. `ohlc_*` aggregates each ASSET separately, so a bucket keeps
 * `max(base)` and `min(quote)` without any record of which observation went with
 * which — and `max(base)/min(quote)` is a rate formed from two different moments,
 * one that need never have existed. Given base 10→12 and quote 1→2 across two
 * blocks, the ratio truly ranged 10→6, while the stored aggregates imply 12/1 = 12
 * and 10/2 = 5. The error is not small and it is not symmetric: it only ever
 * widens the candle, without bound on a pair whose ratio is near-constant (BIL
 * quoted in HOLLAR measured a 0.0134 % hourly wick against a true range of zero).
 * Joining the legs at the block restores the pairing, which is the only way to get
 * a high and a low that were really quoted.
 *
 * WHY THE BUCKET COMES FROM `blocks`: `prices.block_timestamp` is declared
 * `DEFAULT toDateTime(0)` and is only populated from block 13,067,140
 * (2026-07-10) on, when the writer began refusing a price without one. 89 % of
 * the table's 184 M rows still carry the default, so bucketing or filtering on
 * that column silently drops nearly all history — measured on one 50 k-block
 * slice of HDX/DOT, 486 of 16,113 paired blocks survived it. `blocks` is the
 * only trustworthy source of a block's time, which is also why the `ohlc_*`
 * repair path joins it. Nothing here may read `prices.block_timestamp`.
 *
 * COST is bounded by five things, none of them optional:
 *  - the block range, resolved once and applied to `prices.block_height`, its sort
 *    key. Filtering on `block_timestamp` alone reads every row the asset ever had:
 *    measured on a 2 h window, 3.65 M rows against 78 k with the bound. It is also
 *    the window itself: block time is strictly monotonic in height (0 inversions
 *    over all 14.7 M blocks), so the height bound IS the time bound, and no
 *    timestamp predicate on `prices` is needed on top of it.
 *  - resolving the bucket through a GRID — one row per candle — rather than
 *    joining `blocks` per block. The per-block join hashes all 14.7 M blocks and
 *    peaks at 1.44 GiB over full history, above this module's own ceiling; the
 *    grid is at most one row per candle the route will return, so ASOF binary-
 *    searches a handful of rows: same candles to the digit, 746 MiB and 3.43 s.
 *  - reading a finished partition of `prices` once: its candles are held while its
 *    parts stay the same (partitionedCandles), so a long window mostly reads its
 *    newest partition.
 *  - MAX_CROSS_BLOCKS and the explicit per-query ceilings below, so a window wider
 *    than anything the chain holds is refused rather than read.
 */

/** Digits kept on the quotient — enough for a ratio of two 12-decimal prices. */
export const CROSS_SCALE = 18

/**
 * The per-block ratio: `base / quote` at CROSS_SCALE digits.
 *
 * Widening the DIVIDEND to CROSS_SCALE first is what lets the plain operator
 * stand in for `divideDecimal(base, quote, CROSS_SCALE)`. A decimal quotient takes
 * the dividend's scale, so dividing the raw Decimal(38,12) columns would answer at
 * 12 digits and quietly drop six; cast to scale 18 the operator computes
 * `base_raw × 10^18 ÷ quote_raw`, which is `divideDecimal`'s own integer
 * expression, truncated toward zero the same way, and vectorised where the
 * adaptive-scale function works row by row.
 *
 * `quote.usd_price > 0` in the WHERE is load-bearing for this: it is what keeps a
 * zero divisor out of the division.
 */
const wideRatioSql = `(toDecimal256(base.usd_price, ${CROSS_SCALE}) / quote.usd_price)`

/**
 * The base price from which the ratio needs 256 bits. In 128 bits the division is
 * exact below it and several times cheaper, but an overflow there is SILENT: the
 * operator returns a wrong number, not an error. The dividend it forms is
 * `base_raw × 10^18` (six digits from the cast, twelve from the quote's scale), with
 * `base_raw` the price × 10^12, and must stay under 2^127 ≈ 1.70 × 10^38: a price
 * under 1.70 × 10^8. The quotient is never larger than that dividend, since
 * `quote_raw` is at least 1.
 */
const NARROW_RATIO_LIMIT = 100_000_000

/** The same ratio in 128 bits. A price at the limit or past it is divided as zero, and the read is then repeated in 256 bits. */
const narrowRatioSql = `(toDecimal128(if(abs(base.usd_price) < ${NARROW_RATIO_LIMIT}, base.usd_price, toDecimal128(0, 12)), ${CROSS_SCALE}) / quote.usd_price)`

/**
 * The widest block span a single cross request may read. Full chain history is
 * ~14.7 M blocks and costs 81 MiB, so this leaves roughly a doubling of headroom
 * and refuses only a window no data could fill. `max_memory_usage` below is the
 * hard backstop; this is the one that gives the caller a sentence instead of an
 * error.
 */
export const MAX_CROSS_BLOCKS = 25_000_000

/** Thrown when a request asks for a wider block span than MAX_CROSS_BLOCKS. */
export class CrossWindowTooWideError extends Error {
  constructor(readonly blocks: number) {
    super(`the requested window spans ${blocks} blocks; at most ${MAX_CROSS_BLOCKS} are read per cross-pair request`)
    this.name = 'CrossWindowTooWideError'
  }
}

/** Interval to the ClickHouse bucketing expression over a block's own timestamp. */
const INTERVAL_BUCKET: Record<OHLCVInterval, string> = {
  '5min': 'toStartOfFiveMinute(block_timestamp)',
  '15min': 'toStartOfInterval(block_timestamp, toIntervalMinute(15))',
  '30min': 'toStartOfInterval(block_timestamp, toIntervalMinute(30))',
  '1h': 'toStartOfHour(block_timestamp)',
  '4h': 'toStartOfInterval(block_timestamp, toIntervalHour(4))',
  '1d': 'toStartOfDay(block_timestamp)',
  '1w': 'toStartOfWeek(block_timestamp, 1)',
  '1M': 'toStartOfMonth(block_timestamp)',
}

/**
 * One bucket's exact cross rate. Every price field is decimal TEXT at CROSS_SCALE
 * digits, never a double: the division happens in ClickHouse's decimal arithmetic
 * and the client quotes the result, so the value a caller receives is the value
 * that was computed. Callers that publish numbers narrow at their own edge.
 */
export interface CrossCandle {
  /** The bucket's opening instant, unix seconds. */
  intervalStart: number
  open: string
  high: string
  low: string
  close: string
  volumeBuy: string
  volumeSell: string
  volumeTotal: string
}

interface CrossRow {
  price_partition: number | string
  top_base_price: string
  interval_start: string
  open: string
  high: string
  low: string
  close: string
  volume_buy: string
  volume_sell: string
  volume_total: string
}

/**
 * The block range a time window covers. Resolved separately so the main read can
 * prune on `prices`' sort key, and so a window that lies outside the chain's own
 * history is answered without reading `prices` at all.
 */
async function blockRange(
  client: ClickHouseClient,
  startTime: string,
  endTime: string,
): Promise<{ from: number; to: number } | null> {
  const res = await client.query({
    query: `SELECT min(block_height) AS from_block, max(block_height) AS to_block
            FROM price_data.blocks
            WHERE block_timestamp >= {start_time:DateTime} AND block_timestamp < {end_time:DateTime}`,
    query_params: { start_time: startTime, end_time: endTime },
    format: 'JSONEachRow',
  })
  const row = (await res.json<{ from_block: number | null; to_block: number | null }>())[0]
  if (row?.from_block == null || row.to_block == null || row.to_block < row.from_block) return null
  return { from: Number(row.from_block), to: Number(row.to_block) }
}

/** One bucket's cross candle over the blocks of one `prices` partition: a bucket spanning two partitions has a piece in each. */
interface CrossPiece extends CrossCandle { partition: number }

/** The per-block cross rate over [fromBlock, toBlock], aggregated per bucket and partition, in block order. */
async function readCrossPieces(
  client: ClickHouseClient,
  options: { baseId: number; quoteId: number; interval: OHLCVInterval },
  fromBlock: number,
  toBlock: number,
): Promise<CrossPiece[]> {
  const narrow = await readCrossRows(client, options, fromBlock, toBlock, narrowRatioSql)
  const rows = narrow.every(r => Number(r.top_base_price.split('.')[0]) < NARROW_RATIO_LIMIT)
    ? narrow
    : await readCrossRows(client, options, fromBlock, toBlock, wideRatioSql)
  return rows.map(r => ({
    partition: Number(r.price_partition),
    intervalStart: Math.floor(new Date(`${r.interval_start.replace(' ', 'T')}Z`).getTime() / 1000),
    open: r.open,
    high: r.high,
    low: r.low,
    close: r.close,
    volumeBuy: r.volume_buy,
    volumeSell: r.volume_sell,
    volumeTotal: r.volume_total,
  }))
}

async function readCrossRows(
  client: ClickHouseClient,
  options: { baseId: number; quoteId: number; interval: OHLCVInterval },
  fromBlock: number,
  toBlock: number,
  ratioSql: string,
): Promise<CrossRow[]> {
  const result = await client.query({
    query: `
      WITH grid AS (
        -- One row per candle and partition: the bucket, and the first block of the
        -- partition that falls in it. Block time is strictly monotonic in height, so
        -- the ASOF match below — the greatest row whose first block is at or before
        -- this one — names exactly the bucket the block belongs to.
        SELECT
          ${INTERVAL_BUCKET[options.interval]} AS bucket,
          ${PRICES_PARTITION_SQL} AS price_partition,
          {base_id:UInt32} AS anchor,
          min(block_height) AS bucket_first_block
        FROM price_data.blocks
        WHERE block_height BETWEEN {from_block:UInt32} AND {to_block:UInt32}
        GROUP BY bucket, price_partition
      )
      SELECT
        g.bucket AS interval_start,
        g.price_partition AS price_partition,
        argMin(${ratioSql}, base.block_height) AS open,
        max(${ratioSql}) AS high,
        min(${ratioSql}) AS low,
        argMax(${ratioSql}, base.block_height) AS close,
        sum(base.usd_volume_buy) AS volume_buy,
        sum(base.usd_volume_sell) AS volume_sell,
        sum(base.usd_volume_buy) + sum(base.usd_volume_sell) AS volume_total,
        max(abs(base.usd_price)) AS top_base_price
      FROM price_data.prices AS base
      INNER JOIN price_data.prices AS quote ON base.block_height = quote.block_height
      -- ASOF needs one equality to key on; \`anchor\` is the base asset on both
      -- sides, constant, so the inequality does all the work.
      ASOF INNER JOIN grid AS g
        ON base.asset_id = g.anchor AND base.block_height >= g.bucket_first_block
      WHERE base.asset_id = {base_id:UInt32}
        AND quote.asset_id = {quote_id:UInt32}
        AND base.block_height BETWEEN {from_block:UInt32} AND {to_block:UInt32}
        AND quote.block_height BETWEEN {from_block:UInt32} AND {to_block:UInt32}
        AND quote.usd_price > 0
      GROUP BY interval_start, price_partition
      ORDER BY interval_start, price_partition
    `,
    query_params: {
      base_id: options.baseId,
      quote_id: options.quoteId,
      from_block: fromBlock,
      to_block: toBlock,
    },
    // The decimal quotient must reach the caller as text; rendered as a JSON number
    // it would be parsed back as a double and lose the digits this path exists for.
    clickhouse_settings: {
      output_format_json_quote_decimals: 1,
      max_memory_usage: '1000000000',
      max_threads: 4,
      // Both legs come out of `prices` in block order, which a merge join uses in place
      // of a hash table. It reads one leg even when the other is empty, which the
      // default join does not: an asset outside the registry keeps that one.
      ...(knownExplorerAsset(options.baseId) && knownExplorerAsset(options.quoteId) ? { join_algorithm: 'full_sorting_merge' as const } : {}),
    },
    format: 'JSONEachRow',
  })
  return result.json<CrossRow>()
}

/** Decimal text as an integer at `scale` digits. */
function scaled(text: string, scale: number): bigint {
  const [whole, fraction = ''] = text.split('.')
  return BigInt(whole + fraction.padEnd(scale, '0'))
}
const fractionDigits = (text: string): number => { const dot = text.indexOf('.'); return dot < 0 ? 0 : text.length - dot - 1 }
const greater = (a: string, b: string): boolean => { const s = Math.max(fractionDigits(a), fractionDigits(b)); return scaled(a, s) > scaled(b, s) }
/** The exact sum of two non-negative decimals, written as ClickHouse writes one (no trailing zeros). */
function addDecimals(a: string, b: string): string {
  const scale = Math.max(fractionDigits(a), fractionDigits(b))
  const digits = (scaled(a, scale) + scaled(b, scale)).toString().padStart(scale + 1, '0')
  return scale ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}`.replace(/\.?0+$/, '') : digits
}

/** Pieces in block order as whole candles: the first piece's open, the last one's close, the widest range, the summed volume. */
export function joinCrossPieces(pieces: ReadonlyArray<CrossCandle & { partition?: number }>): CrossCandle[] {
  const out: CrossCandle[] = []
  for (const { partition: _, ...piece } of pieces) {
    const last = out[out.length - 1]
    if (last?.intervalStart !== piece.intervalStart) { out.push(piece); continue }
    last.high = greater(piece.high, last.high) ? piece.high : last.high
    last.low = greater(last.low, piece.low) ? piece.low : last.low
    last.close = piece.close
    last.volumeBuy = addDecimals(last.volumeBuy, piece.volumeBuy)
    last.volumeSell = addDecimals(last.volumeSell, piece.volumeSell)
    last.volumeTotal = addDecimals(last.volumeTotal, piece.volumeTotal)
  }
  return out
}

/* ---------------- finished partitions ---------------- */

/** `prices` is partitioned by the month of a nominal 12-second clock over the height: 216,000 blocks for a 30-day month. */
const PRICES_PARTITION_SQL = 'toYYYYMM(toDateTime(block_height * 12))'
const partitionOf = (block: number): number => {
  const d = new Date(block * 12_000)
  return d.getUTCFullYear() * 100 + d.getUTCMonth() + 1
}
/** The first block of the partition `months` after the one named. */
const partitionStart = (partition: number, months = 0): number =>
  Date.UTC(Math.floor(partition / 100), (partition % 100) - 1 + months, 1) / 12_000

/** The intervals whose pieces are held: a partition is at most 744 of the smallest one's candles. */
const HELD_INTERVALS: ReadonlySet<OHLCVInterval> = new Set(['1h', '4h', '1d', '1w', '1M'])
/** Candles held over all pairs (about 0.4 KiB each); the pair read longest ago goes first. */
export const HELD_CANDLES_MAX = 50_000

interface HeldPartition { signature: string; pieces: CrossPiece[] }
const heldSeries = new Map<string, Map<number, HeldPartition>>()
let heldCandles = 0
const weight = (h: HeldPartition | undefined): number => (h ? h.pieces.length + 1 : 0)
/** Partitions whose every block is in `blocks`, per version of that table (see partitionSignatures). */
let completeBlocks = { version: '', partitions: new Set<number>() }

export function resetHeldCrossCandlesForTests(): void {
  heldSeries.clear()
  heldCandles = 0
  completeBlocks = { version: '', partitions: new Set() }
}
export const heldCrossCandleCount = (): number => heldCandles

/**
 * What the pieces of a partition depend on. For `prices`, the names and checksums
 * of its active parts: a part never changes, so an insert, a replacement not merged
 * yet, the merge that later drops the replaced row and a delete each show here.
 * For `blocks`, which only places a block in its bucket, the newest mutation: once
 * a partition's blocks are all present (allBlocksPresent) no insert can move a
 * bucket's first block.
 */
async function partitionSignatures(client: ClickHouseClient): Promise<{ prices: Map<number, string>; blocks: string }> {
  const res = await client.query({
    query: `-- cross-pair:partitions
      SELECT table AS t, if(t = 'prices', toUInt32OrZero(splitByChar('-', partition_id)[-1]), 0) AS p,
        if(t = 'prices',
          toString(cityHash64(arraySort(groupArray((name, hash_of_all_files))))),
          toString(max(toUInt64OrZero(splitByChar('_', name)[5])))) AS signature
      FROM system.parts
      WHERE database = 'price_data' AND table IN ('prices', 'blocks') AND active
      GROUP BY t, p`,
    format: 'JSONEachRow',
  })
  const rows = await res.json<{ t: string; p: number; signature: string }>()
  return {
    prices: new Map(rows.filter(r => r.t === 'prices').map(r => [Number(r.p), r.signature])),
    blocks: rows.find(r => r.t === 'blocks')?.signature ?? '',
  }
}

/** Which of `partitions` have every one of their blocks in `blocks`. */
async function allBlocksPresent(client: ClickHouseClient, partitions: readonly number[], version: string): Promise<ReadonlySet<number>> {
  if (completeBlocks.version !== version) completeBlocks = { version, partitions: new Set() }
  const known = completeBlocks.partitions
  const unknown = partitions.filter(p => !known.has(p))
  if (unknown.length) {
    const res = await client.query({
      query: `-- cross-pair:complete-blocks
        SELECT ${PRICES_PARTITION_SQL} AS p, groupBitmap(block_height) AS n
        FROM price_data.blocks WHERE block_height BETWEEN {from_block:UInt32} AND {to_block:UInt32} GROUP BY p`,
      query_params: { from_block: partitionStart(unknown[0]!), to_block: partitionStart(unknown[unknown.length - 1]!, 1) - 1 },
      format: 'JSONEachRow',
    })
    for (const r of await res.json<{ p: number; n: number | string }>()) {
      const p = Number(r.p)
      if (Number(r.n) === partitionStart(p, 1) - partitionStart(p)) known.add(p)
    }
  }
  return known
}

/**
 * The pieces of [range.from, range.to] and, before them, the rest of the first
 * partition's. Every partition before the newest one is held per pair and interval
 * for as long as its signature stands; the read starts at the first partition that
 * is not held. The signatures are read BEFORE the data, so a change landing in
 * between is stored under the old one and read again next time.
 */
async function partitionedCandles(
  client: ClickHouseClient,
  options: { baseId: number; quoteId: number; interval: OHLCVInterval },
  range: { from: number; to: number },
): Promise<CrossPiece[]> {
  const newest = partitionOf(range.to)
  const finished: number[] = []
  for (let p = partitionOf(range.from); p < newest; p = partitionOf(partitionStart(p, 1))) finished.push(p)
  const signatures = await partitionSignatures(client)
  const signatureOf = (p: number) => `${signatures.blocks}|${signatures.prices.get(p) ?? ''}`

  const key = `${options.baseId}:${options.quoteId}:${options.interval}`
  const before = heldSeries.get(key)
  const held: CrossPiece[] = []
  let firstRead = 0
  for (; firstRead < finished.length; firstRead++) {
    const h = before?.get(finished[firstRead]!)
    if (h?.signature !== signatureOf(finished[firstRead]!)) break
    held.push(...h.pieces)
  }
  const missing = finished.slice(firstRead)
  const complete = missing.length ? await allBlocksPresent(client, missing, signatures.blocks) : new Set<number>()
  const from = missing.length ? partitionStart(missing[0]!) : Math.max(range.from, partitionStart(newest))
  const read = await readCrossPieces(client, options, from, range.to)

  // Another request may have changed or dropped this pair's series meanwhile.
  const series = heldSeries.get(key) ?? new Map<number, HeldPartition>()
  for (const p of missing) {
    const fresh = complete.has(p) ? { signature: signatureOf(p), pieces: read.filter(r => r.partition === p) } : undefined
    heldCandles += weight(fresh) - weight(series.get(p))
    if (fresh) series.set(p, fresh)
    else series.delete(p)
  }
  heldSeries.delete(key)
  if (series.size) heldSeries.set(key, series)
  for (const [oldest, partitions] of heldSeries) {
    if (heldCandles <= HELD_CANDLES_MAX) break
    heldSeries.delete(oldest)
    for (const h of partitions.values()) heldCandles -= weight(h)
  }
  return [...held, ...read]
}

export async function queryCrossPairCandles(
  client: ClickHouseClient,
  options: { baseId: number; quoteId: number; startTime: Date; endTime: Date; interval: OHLCVInterval },
): Promise<CrossCandle[]> {
  const range = await blockRange(client, toClickHouseDateTime(options.startTime), toClickHouseDateTime(options.endTime))
  // A window the chain has no blocks in has no candles in it either — an empty
  // series, the same answer a pre-listing window gets, not an error.
  if (range == null) return []
  const blocks = range.to - range.from + 1
  if (blocks > MAX_CROSS_BLOCKS) throw new CrossWindowTooWideError(blocks)

  const holds = HELD_INTERVALS.has(options.interval) && partitionOf(range.from) !== partitionOf(range.to)
  const pieces = holds
    ? await partitionedCandles(client, options, range)
    : await readCrossPieces(client, options, range.from, range.to)
  // A bucket straddling the window start would otherwise be emitted under its
  // full bucket timestamp while holding only the part inside the window, so its
  // open/low/volume would depend on the request. The USD candle views drop that
  // leading partial bucket; match them so every path answers one request with
  // the same first candle.
  const start = Math.floor(options.startTime.getTime() / 1000)
  return joinCrossPieces(pieces.filter(p => p.intervalStart >= start))
}

/**
 * How far before a window a pair series is read to find the close its first candle
 * opens at (the carry rule, ohlcvService.carryCandleOpens). A pair has no stored
 * series to look the prior close up in — the cross rate is per block, the route
 * price per stored row, and in route mode the candle before the window may be either
 * — so the window is read from this far back, carried as one series, and the extra
 * candles dropped. Bounded: a pair that printed nothing in the lookback keeps its
 * first candle's own open, as at a series start.
 */
export const CARRY_LOOKBACK_SECONDS: Record<OHLCVInterval, number> = {
  '5min': 86_400, '15min': 86_400, '30min': 86_400, '1h': 86_400, '4h': 86_400,
  '1d': 7 * 86_400, '1w': 28 * 86_400, '1M': 62 * 86_400,
}

/** The bucket-aligned start a window is read from so its first candle can carry (see CARRY_LOOKBACK_SECONDS). */
export function carryReadStart(interval: OHLCVInterval, startSec: number): number {
  return bucketStart(interval, Math.max(0, startSec - CARRY_LOOKBACK_SECONDS[interval]))
}

/**
 * One pair series' raw candles over [startTime, endTime): per bucket, each bucket's
 * candle depending only on the blocks inside it, BEFORE the carry rule. The two
 * pair series below are this read carried from the lookback (readCarried); a
 * caller that keeps the closed buckets of a window can carry the newest one on
 * from their last close instead (readCarriedBefore).
 */
export type PairSeriesRead = (startTime: Date, endTime: Date) => Promise<Array<Sourced<CrossCandle>>>

/**
 * Reads a pair series from the carry lookback (carryReadStart), carries it as one
 * series and returns the candles at or after the window's own start — exactly the
 * buckets a read from `startTime` returns (both paths drop a bucket straddling the
 * start), each opening at the close before it.
 */
async function readCarried(startTime: Date, endTime: Date, interval: OHLCVInterval, read: PairSeriesRead): Promise<Array<Sourced<CrossCandle>>> {
  const startSec = Math.floor(startTime.getTime() / 1000)
  const series = await read(new Date(carryReadStart(interval, startSec) * 1000), endTime)
  return carryCandleOpens(series).filter(c => c.intervalStart >= startSec)
}

/**
 * The first part of a window split at a bucket boundary `splitSec`: its candles
 * before the split, read and carried exactly as readCarried reads the whole window,
 * and the close the bucket at the split opens at (the series' last close before
 * it, lookback included; null when it has none). Because every raw bucket depends
 * only on its own blocks and the carry only on the candle before, these candles
 * followed by `read(splitSec, end)` carried on from `lastClose` (carryCandleOpens)
 * are the whole window's readCarried, candle for candle.
 */
export async function readCarriedBefore(
  read: PairSeriesRead, interval: OHLCVInterval, startSec: number, splitSec: number,
): Promise<{ candles: Array<Sourced<CrossCandle>>; lastClose: string | null }> {
  const series = carryCandleOpens(await read(new Date(carryReadStart(interval, startSec) * 1000), new Date(splitSec * 1000)))
  return { candles: series.filter(c => c.intervalStart >= startSec), lastClose: series.length ? series[series.length - 1]!.close : null }
}

/**
 * readCarriedBefore and the `read(splitSec, endSec)` that follows it, from one read
 * of the whole window: a caller that needs both parts at once reads the window once.
 */
export async function readCarriedAndRest(
  read: PairSeriesRead, interval: OHLCVInterval, startSec: number, splitSec: number, endSec: number,
): Promise<{ closed: Awaited<ReturnType<typeof readCarriedBefore>>; rest: Array<Sourced<CrossCandle>> }> {
  const all = await read(new Date(carryReadStart(interval, startSec) * 1000), new Date(endSec * 1000))
  const before: PairSeriesRead = async () => all.filter(c => c.intervalStart < splitSec)
  return { closed: await readCarriedBefore(before, interval, startSec, splitSec), rest: all.filter(c => c.intervalStart >= splitSec) }
}

/**
 * The raw read behind queryPairCandles: the per-block cross rate, with — in
 * 'route' mode — every bucket the route-priced fold covers taking the route's
 * price. Volumes stay the cross candle's (the base asset's USD volume; '0' for a
 * bucket only the route covers).
 */
export function pairCandlesRead(
  client: ClickHouseClient,
  options: RouteReadHeads & { baseId: number; quoteId: number; interval: OHLCVInterval },
  source: PairPriceSource = pairPriceSource(),
): PairSeriesRead {
  return async (startTime, endTime) => {
    const window = { ...options, startTime, endTime }
    if (source !== 'route') return queryCrossPairCandles(client, window)
    const [cross, route] = await Promise.all([queryCrossPairCandles(client, window), queryRouteCandles(client, window)])
    return overlayRouteCandles(cross, route, c => c.intervalStart, (rc, existing) => ({
      intervalStart: rc.intervalStart,
      open: rc.open,
      high: rc.high,
      low: rc.low,
      close: rc.close,
      volumeBuy: existing?.volumeBuy ?? '0',
      volumeSell: existing?.volumeSell ?? '0',
      volumeTotal: existing?.volumeTotal ?? '0',
    }))
  }
}

/**
 * A pair's candles under the configured price source (services/pairPriceSource.ts):
 * pairCandlesRead carried from the lookback. In 'usd-ratio' mode the prices are
 * queryCrossPairCandles', candle for candle, except each candle's open is the close
 * before it (the carry rule, applied to the finished series — route and ratio
 * candles alike — with its high/low widened).
 */
export async function queryPairCandles(
  client: ClickHouseClient,
  options: RouteReadHeads & { baseId: number; quoteId: number; startTime: Date; endTime: Date; interval: OHLCVInterval },
  source: PairPriceSource = pairPriceSource(),
): Promise<Array<Sourced<CrossCandle>>> {
  return readCarried(options.startTime, options.endTime, options.interval, pairCandlesRead(client, options, source))
}

/**
 * The raw read behind queryUsdQuotedRouteCandles: the base asset's own USD
 * candles, with every bucket the pair's route prices taking the route price
 * against the token (pairPriceSource). `endTime` is half-open (the USD view's
 * inclusive bound is read one second short of it). Volumes are the USD candle's
 * ('0' where only the route has the bucket); every candle names its `priceSource`.
 */
export function usdQuotedRouteCandlesRead(
  client: ClickHouseClient,
  options: RouteReadHeads & { baseId: number; quoteId: number; interval: OHLCVInterval },
): PairSeriesRead {
  return async (startTime, endTime) => {
    const [usd, route] = await Promise.all([
      queryOHLCV(client, { assetId: options.baseId, startTime, endTime: new Date(endTime.getTime() - 1000), interval: options.interval }),
      queryRouteCandles(client, { ...options, startTime, endTime }),
    ])
    const candles: CrossCandle[] = usd.map(c => ({
      intervalStart: Math.floor(Date.parse(`${c.interval_start.replace(' ', 'T')}Z`) / 1000),
      open: c.open, high: c.high, low: c.low, close: c.close,
      volumeBuy: c.volume_buy, volumeSell: c.volume_sell, volumeTotal: c.volume_total,
    }))
    return overlayRouteCandles(candles, route, c => c.intervalStart, (rc, existing) => ({
      intervalStart: rc.intervalStart,
      open: rc.open, high: rc.high, low: rc.low, close: rc.close,
      volumeBuy: existing?.volumeBuy ?? '0',
      volumeSell: existing?.volumeSell ?? '0',
      volumeTotal: existing?.volumeTotal ?? '0',
    }))
  }
}

/**
 * A USD-pegged quote's pair while pairs are route-priced: usdQuotedRouteCandlesRead
 * carried from the lookback like queryPairCandles. One series, so the carry rule
 * runs over the mixed candles — a route candle opens at the USD close before it
 * and vice versa.
 */
export async function queryUsdQuotedRouteCandles(
  client: ClickHouseClient,
  options: RouteReadHeads & { baseId: number; quoteId: number; startTime: Date; endTime: Date; interval: OHLCVInterval },
): Promise<Array<Sourced<CrossCandle>>> {
  return readCarried(options.startTime, options.endTime, options.interval, usdQuotedRouteCandlesRead(client, options))
}

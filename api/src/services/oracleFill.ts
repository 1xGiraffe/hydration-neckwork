import type { ClickHouseClient } from '../db/client.ts'
import { CORE_MM_MARKET, assetIdFromMmAddress, isStableswapShareToken, mmReserveAddressForAsset, priceAssetId } from './explorerAssets.ts'
import { PRICE_LOOKBACK_DAYS } from './valuation.ts'

// The HISTORICAL oracle fill: the primary money market's own AaveOracle price as the
// event-time price of a reserve no venue prices at that moment — the twin of the
// current-price fallback (mmOraclePrices.ts, withMmOraclePrices), under the same
// precedence: a venue close that is fresh always wins, the oracle only fills the gap
// it leaves, and an alias (an aToken) reaches it through the reserve it aliases to.
// A pool share never takes it (its redeemable value is the rule).
//
// The series is the oracle's CHANGES (`raw_money_market_oracle_prices`, is_change = 1,
// the primary market only), each labelled with the moment it was observed, so the
// staleness rule (valuation.ts PRICE_LOOKBACK_DAYS, explorerService freshCloseSql,
// priceIsFresh) reads it exactly as it reads a close: the oracle values a moment only
// while its price moved within the bound — a feed that stopped moving is no price, as
// the current fallback refuses a source whose last update is too old. A change is part
// of the series only when the reserve's own venue had no close in the bound before it,
// so wherever the venue is fresh nothing of the oracle is ever matched.
//
// Which reserves can take it at all is read once per FILL_IDS_TTL_MS per process (the
// explorer api and the Data API each hold their own): the non-share primary-market
// reserves with an oracle change their venue left uncovered. The SQL builders read
// that set synchronously; every async valuation path awaits a fresh load first.

const ORACLE_TABLE = 'price_data.raw_money_market_oracle_prices'
const FILL_IDS_TTL_MS = 10 * 60_000
// A failed read is retried after this, not on every valuation in the meantime.
const FILL_IDS_RETRY_MS = 60_000
// The core market's AaveOracle quotes USD in 1e8 base units (readMmOraclePrices refuses
// any other base), so a raw answer is the price times 1e8.
const BASE_UNIT_SQL = `toDecimal128('0.00000001', 12)`

/** A reserve the fill can apply to, and the price series it values (its alias walk's end). */
export interface OracleFillReserve { reserveId: number; priceId: number }
let fillReserves: readonly OracleFillReserve[] = []
let fillIds: readonly number[] = []
let fillGeneration = 0
let loadedAt = 0
let retryAt = 0
let inflight: Promise<readonly number[]> | null = null

/** The price series the historical oracle fill can apply to, as last loaded (empty before the first load). */
export function oracleFillIds(): readonly number[] {
  return fillIds
}
/** The reserves behind them. */
export function oracleFillReserves(): readonly OracleFillReserve[] {
  return fillReserves
}
/** Advances whenever the fill set changes, so a cache of matched closes can drop what it held. */
export function oracleFillGeneration(): number {
  return fillGeneration
}

/** Test seam: forget the loaded set, as a fresh process starts. */
export function resetOracleFill(): void {
  if (fillReserves.length) fillGeneration++
  fillReserves = []
  fillIds = []
  loadedAt = 0
  retryAt = 0
}

/** Test seam: install a fill set as a load would (reserve ids; each values its alias walk's end). */
export function setOracleFillReserves(reserveIds: readonly number[]): void {
  const next = [...new Set(reserveIds)].sort((a, b) => a - b).map(reserveId => ({ reserveId, priceId: priceAssetId(reserveId) }))
  const key = (rs: readonly OracleFillReserve[]) => rs.map(r => `${r.reserveId}:${r.priceId}`).join(',')
  if (key(next) !== key(fillReserves)) fillGeneration++
  fillReserves = next
  fillIds = [...new Set(next.map(r => r.priceId))].sort((a, b) => a - b)
  loadedAt = Date.now()
}

/**
 * Load (or reuse, within its TTL) the fill set. A failed read keeps the previous set
 * rather than dropping every oracle-filled value.
 */
export async function loadOracleFillIds(client: ClickHouseClient): Promise<readonly number[]> {
  if (loadedAt && Date.now() - loadedAt < FILL_IDS_TTL_MS) return fillIds
  if (Date.now() < retryAt) return fillIds
  inflight ??= readOracleFillIds(client)
    .then(ids => { setOracleFillReserves(ids); return fillIds })
    .catch(error => {
      retryAt = Date.now() + FILL_IDS_RETRY_MS
      console.warn('[oracle-fill] fill set unavailable, keeping the previous one:', error instanceof Error ? error.message : error)
      return fillIds
    })
    .finally(() => { inflight = null })
  return inflight
}

async function readOracleFillIds(client: ClickHouseClient): Promise<number[]> {
  const res = await client.query({
    query: `-- oracle-fill:reserves
      SELECT DISTINCT reserve_address AS reserve FROM ${ORACLE_TABLE} WHERE pool_address = {pool:String}`,
    query_params: { pool: CORE_MM_MARKET.poolProxy },
    format: 'JSONEachRow',
  })
  const candidates = [...new Set((await res.json<{ reserve: string }>())
    .map(r => assetIdFromMmAddress(r.reserve))
    .filter((id): id is number => id != null && !isStableswapShareToken(id) && !isStableswapShareToken(priceAssetId(id))))]
    .map(reserveId => ({ reserveId, priceId: priceAssetId(reserveId) }))
  if (!candidates.length) return []
  const covered = await client.query({
    query: `-- oracle-fill:uncovered
      SELECT DISTINCT reserve_id FROM ${oracleFillRowsSql(candidates)}`,
    format: 'JSONEachRow',
  })
  return (await covered.json<{ reserve_id: number | string }>()).map(r => Number(r.reserve_id)).sort((a, b) => a - b)
}

const sqlString = (s: string) => `'${s.replace(/[^0-9a-fx]/gi, '')}'`

/**
 * The oracle fill as rows (asset_id UInt32 — the PRICE series the reserve values, the
 * id every historical reader keys on —, reserve_id UInt32, t DateTime, close
 * Decimal(38,12)): every oracle change of `reserves` the venue left uncovered — no
 * close of that price series in the PRICE_LOOKBACK_DAYS before it. `from` / `to` (SQL
 * DateTime expressions) bound the changes read; the venue side reads the bound before
 * `from`. No reserves yields a relation with no rows.
 */
export function oracleFillRowsSql(reserves: readonly OracleFillReserve[] = fillReserves, window: { from?: string; to?: string } = {}): string {
  const rows = reserves.flatMap(r => mmReserveAddressForAsset(r.reserveId).map(address => ({ address: address.toLowerCase(), ...r })))
  if (!rows.length) return `(SELECT toUInt32(0) AS asset_id, toUInt32(0) AS reserve_id, toDateTime(0) AS t, toDecimal128(0, 12) AS close WHERE 0)`
  const addresses = rows.map(r => sqlString(r.address)).join(',')
  const reserveOf = `transform(reserve_address, [${addresses}], [${rows.map(r => r.reserveId).join(',')}], toUInt32(0))`
  const idOf = `transform(reserve_address, [${addresses}], [${rows.map(r => r.priceId).join(',')}], toUInt32(0))`
  const idList = [...new Set(rows.map(r => r.priceId))].join(',')
  const oracleTime = [window.from ? `block_timestamp >= ${window.from}` : '', window.to ? `block_timestamp <= ${window.to}` : ''].filter(Boolean)
  const venueTime = [window.from ? `interval_start >= ${window.from} - INTERVAL ${PRICE_LOOKBACK_DAYS + 1} DAY` : '', window.to ? `interval_start <= ${window.to}` : ''].filter(Boolean)
  return `(
      SELECT o.asset_id AS asset_id, o.reserve_id AS reserve_id, o.t AS t, o.close AS close
      FROM (
        SELECT toUInt32(${idOf}) AS asset_id, toUInt32(${reserveOf}) AS reserve_id, block_timestamp AS t,
               toDecimal128(toString(price), 0) * ${BASE_UNIT_SQL} AS close
        FROM ${ORACLE_TABLE}
        WHERE pool_address = ${sqlString(CORE_MM_MARKET.poolProxy)} AND reserve_address IN (${addresses})
          AND is_change = 1 AND price > 0${oracleTime.map(c => ` AND ${c}`).join('')}
      ) AS o
      ASOF LEFT JOIN (
        SELECT asset_id, interval_start + INTERVAL 1 HOUR AS price_time FROM price_data.ohlc_1h
        WHERE asset_id IN (${idList})${venueTime.map(c => ` AND ${c}`).join('')}
        GROUP BY asset_id, interval_start
      ) AS v ON v.asset_id = o.asset_id AND v.price_time <= o.t
      WHERE v.price_time < o.t - INTERVAL ${PRICE_LOOKBACK_DAYS} DAY
    )`
}

const LITERAL_IDS = /^\(?\d+(?:,\d+)*\)?$/

/**
 * The reserves of `fill` a reader of `idsSql` can take a row from. A literal id list
 * names its price series, and the fill's rows of any other series would only be read to
 * be filtered away; a parameter or a subquery is not known here, so it keeps them all.
 */
export function oracleFillFor(idsSql: string, fill: readonly OracleFillReserve[] = fillReserves): readonly OracleFillReserve[] {
  if (!fill.length || !LITERAL_IDS.test(idsSql)) return fill
  const ids = new Set(idsSql.replace(/[()]/g, '').split(',').map(Number))
  return fill.filter(r => ids.has(r.priceId))
}

export type CandleGrain = '1h' | '1d' | '1w'
const GRAIN_TABLE: Record<CandleGrain, string> = { '1h': 'price_data.ohlc_1h', '1d': 'price_data.ohlc_1d', '1w': 'price_data.ohlc_1w' }
// The same bucketing the candle views apply (ohlc_*_mv), so a filled bucket lines up with a venue one.
const GRAIN_START: Record<CandleGrain, (expr: string) => string> = {
  '1h': e => `toStartOfHour(${e})`,
  '1d': e => `toStartOfDay(${e})`,
  '1w': e => `toStartOfWeek(${e}, 1)`,
}

/**
 * Closes per candle — (asset_id, interval_start, close) — of the venue candles at
 * `grain` plus the oracle fill's, bucketed the way the candle views bucket: what every
 * candle reader reads in place of `SELECT … argMaxMerge(close_state) … GROUP BY
 * asset_id, interval_start`. `idsSql` is the reader's id list (a literal list or a
 * query parameter), `from` / `to` its bounds on interval_start (SQL DateTime
 * expressions). A filled bucket never meets a venue one: the fill starts only once the
 * venue has been silent for the staleness bound.
 */
export function candleClosesSql(grain: CandleGrain, idsSql: string, from: string, to: string, fill: readonly OracleFillReserve[] = fillReserves): string {
  const venue = `SELECT asset_id, interval_start, argMaxMerge(close_state) AS close FROM ${GRAIN_TABLE[grain]}
                WHERE asset_id IN ${idsSql} AND interval_start >= ${from} AND interval_start <= ${to}
                GROUP BY asset_id, interval_start`
  const reserves = oracleFillFor(idsSql, fill)
  if (!reserves.length) return `(${venue})`
  const start = GRAIN_START[grain]('t')
  return `(${venue}
           UNION ALL
           SELECT asset_id, ${start} AS interval_start, argMax(close, t) AS close
           FROM ${oracleFillRowsSql(reserves, { from, to: `${to} + INTERVAL ${grain === '1w' ? 7 : grain === '1d' ? 1 : 0} DAY + INTERVAL 1 HOUR` })}
           WHERE asset_id IN ${idsSql} AND ${start} >= ${from} AND ${start} <= ${to}
           GROUP BY asset_id, interval_start)`
}

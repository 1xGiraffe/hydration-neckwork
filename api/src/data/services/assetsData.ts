import type { ClickHouseClient } from '../../db/client.ts'
import { cached } from '../../services/cache.ts'
import { allExplorerAssets, assetDecimalsOrNull, isStableswapShareToken, type ExplorerAsset } from '../../services/explorerAssets.ts'
import { SHARE_POOL_MAX_AGE_SECONDS } from '../../services/lpMath.ts'
import { STRATEGY_SHARE_ASSET_IDS, loadStrategyShareRates, withDerivedSharePrices } from '../../services/strategySharePrice.ts'
import { queryOHLCV, type OHLCVInterval } from '../../services/ohlcvService.ts'
import { PRICE_LOOKBACK_SEC, erc20WalletPotSql, formatUnits, scaledUsd } from '../../services/valuation.ts'
import { iso } from '../schemas/common.ts'
import { dataStatus } from './head.ts'
import { poolSnapshot, type PoolSnapshot } from './poolSnapshot.ts'

// Asset registry + price reads for /v1/assets*. The registry itself is the
// shared in-memory snapshot (explorerAssets, refreshed every 5 minutes); prices
// come from price_data.prices, asset-first keyed, so a per-asset read is a
// reverse key read, and the all-assets fold is asset_price_latest's ~190 merged
// rows (~2 ms) read once per indexed head.

export interface AssetItem {
  assetId: string
  symbol: string
  name: string | null
  decimals: number
  parachainId: number | null
  origin: { ecosystem: string; chainId: string; assetId: string | null } | null
  priceUsd: string | null
  priceUpdatedAt: string | null
  /** Strategy share tokens only (jETH, jBTC, uBIL, BIL): the vault's rate times its underlying's price — what /v1/accounts/{address}/balances values them at. */
  navPriceUsd?: string | null
}

interface PriceEntry { price: string; block: number; time: string | null }

// The staleness rule for a CURRENT price is the house rule (PRICE_LOOKBACK_DAYS in
// services/valuation.ts, the explorer's current-price rule too): a feed whose last
// tick is older than the bound is unpriced, not priced at an arbitrarily old value.
// Rows from before the prices table carried timestamps report epoch 0; those fall
// back to the bound's span of blocks at the slowest block time the chain has run
// (6 s), so such a row is never accepted older than the bound.
const PRICE_STALE_BLOCKS = Math.floor(PRICE_LOOKBACK_SEC / 6)

const EPOCH = '1970-01-01 00:00:00'

export async function currentPrices(client: ClickHouseClient): Promise<Map<number, PriceEntry>> {
  // Keyed on the indexed head (head.ts, itself held 1.5 s) and held no longer
  // than that probe, so a current price is never older than the block it is
  // served beside: the routes advertise max-age=5, and a price-indexer row that
  // lands just after its raw block is picked up within the TTL.
  const { indexedHead } = await dataStatus(client)
  return cached(`data:assets:current-prices:h${indexedHead}`, 1_500, async () => {
    // asset_price_latest (009_data.sql) is the argMax twin of prices keyed by
    // asset: the whole "newest price of every asset" is ~120 merged rows.
    const res = await client.query({
      query: `-- data:assets:current-prices
          SELECT asset_id, toString(argMaxMerge(price_state)) AS price,
                 maxMerge(block_state) AS block, toString(argMaxMerge(time_state)) AS ts
          FROM price_data.asset_price_latest
          GROUP BY asset_id`,
      format: 'JSONEachRow',
      clickhouse_settings: { output_format_json_quote_decimals: 1 },
    })
    const map = new Map<number, PriceEntry>()
    for (const row of await res.json<{ asset_id: number; price: string; block: number; ts: string }>()) {
      map.set(Number(row.asset_id), { price: row.price, block: Number(row.block), time: row.ts === EPOCH ? null : row.ts })
    }
    return map
  })
}

// The fresh current price per asset as a scaled USD integer (the valuation
// module's fixed-point form), for valuing CURRENT holdings: a feed outside the
// freshness bound is absent, never its final close.
//
// A stableswap share token's entry is what one share redeems for (its pro-rata
// reserves in the newest pool snapshot, valued at these same fresh leg prices —
// lpMath.stableswapSharePrices, the definition the explorer and the public API
// state too), replacing whatever feed the share has; a share with an unpriced leg,
// or with a snapshot over an hour old, is absent. Look entries up through
// currentPriceOf, which never walks a share on to an underlying.
export async function freshPriceMap(client: ClickHouseClient): Promise<Map<number, bigint>> {
  return (await currentPriceState(client)).fresh
}

interface CurrentPriceState {
  prices: Map<number, PriceEntry>
  head: number
  fresh: Map<number, bigint>
  /** The snapshot the share prices were derived from; null when none could be (every share unpriced). */
  shareSnapshot: PoolSnapshot | null
}

async function currentPriceState(client: ClickHouseClient): Promise<CurrentPriceState> {
  // An unreadable pool snapshot leaves every share token unpriced, never the
  // rest of the map (nor the request) failed.
  const [prices, status, snapshot] = await Promise.all([currentPrices(client), dataStatus(client), poolSnapshot(client).catch(() => null)])
  const feeds = new Map<number, bigint>()
  for (const [assetId, entry] of prices) {
    const { priceUsd } = freshPrice(entry, status.indexedHead)
    if (priceUsd != null) feeds.set(assetId, scaledUsd(priceUsd))
  }
  const shareSnapshot = snapshot && snapshot.blockHeight > 0 && Date.now() - Date.parse(snapshot.timestamp) <= SHARE_POOL_MAX_AGE_SECONDS * 1000 ? snapshot : null
  const pools = shareSnapshot ? [...shareSnapshot.stableswap.values()] : null
  // Pool shares at what they redeem for and strategy shares (jETH, jBTC, uBIL, BIL) at their
  // vault's rate, in the one shared order (strategySharePrice.ts withDerivedSharePrices).
  const fresh = withDerivedSharePrices(feeds, pools, await loadStrategyShareRates(client).catch(() => []), assetDecimalsOrNull, isStableswapShareToken)
  return { prices, head: status.indexedHead, fresh, shareSnapshot }
}

// A share token's published price: its derived redeemable value from `fresh`
// (at the 1e-12 USD scale), dated by the pool snapshot it was derived from; both
// null when the share is unpriced. A share's own price feed is never published as
// its current price. Null for an asset that is not a share token.
const USD_DECIMALS = 12
function sharePrice(assetId: number, state: CurrentPriceState): { priceUsd: string | null; block: number | null; time: string | null } | null {
  if (!isStableswapShareToken(assetId) && !state.shareSnapshot?.stableswap.has(assetId)) return null
  const derived = state.fresh.get(assetId)
  if (derived == null || !state.shareSnapshot) return { priceUsd: null, block: null, time: null }
  return { priceUsd: formatUnits(derived.toString(), USD_DECIMALS), block: state.shareSnapshot.blockHeight, time: state.shareSnapshot.timestamp }
}

function freshPrice(entry: PriceEntry | undefined, head: number): { priceUsd: string | null; priceUpdatedAt: string | null } {
  if (!entry) return { priceUsd: null, priceUpdatedAt: null }
  const fresh = entry.time != null
    ? Date.parse(iso(entry.time)) >= Date.now() - PRICE_LOOKBACK_SEC * 1000
    : entry.block >= head - PRICE_STALE_BLOCKS
  return {
    priceUsd: fresh ? entry.price : null,
    priceUpdatedAt: entry.time ? iso(entry.time) : null,
  }
}

function assetItem(asset: ExplorerAsset, state: CurrentPriceState): AssetItem {
  const share = sharePrice(asset.assetId, state)
  return {
    assetId: String(asset.assetId),
    symbol: asset.symbol,
    name: asset.name,
    decimals: asset.decimals,
    parachainId: asset.parachainId,
    origin: asset.origin ? { ecosystem: asset.origin.ecosystem, chainId: asset.origin.chainId, assetId: asset.origin.assetId } : null,
    ...(share ? { priceUsd: share.priceUsd, priceUpdatedAt: share.time } : freshPrice(state.prices.get(asset.assetId), state.head)),
    // A strategy share keeps its market price and states its NAV beside it.
    ...(STRATEGY_SHARE_ASSET_IDS.has(asset.assetId) ? { navPriceUsd: navPrice(asset.assetId, state) } : {}),
  }
}

/** A strategy share's NAV price (`fresh` holds rate × underlying for it); null when its rate is stale or its underlying unpriced. */
function navPrice(assetId: number, state: CurrentPriceState): string | null {
  const v = state.fresh.get(assetId)
  return v == null ? null : formatUnits(v.toString(), USD_DECIMALS)
}

export async function listAssets(client: ClickHouseClient): Promise<AssetItem[]> {
  const state = await currentPriceState(client)
  return allExplorerAssets()
    .sort((a, b) => a.assetId - b.assetId)
    .map(asset => assetItem(asset, state))
}

export async function getAsset(client: ClickHouseClient, assetId: number): Promise<AssetItem | null> {
  const registered = allExplorerAssets().find(asset => asset.assetId === assetId)
  if (!registered) return null
  return assetItem(registered, await currentPriceState(client))
}

// ---------------------------------------------------------------------------
// Point-in-time price: ASOF ≤ the requested block (or the newest block at or
// before the requested time). NO staleness bound here, deliberately and
// documented on the route: the answer is "the last price known at that point",
// and for an asset whose feed died that is its final close, however old.
// ---------------------------------------------------------------------------

export interface PriceAt {
  assetId: string
  priceUsd: string | null
  atBlock: number | null
  atTime: string | null
}

export async function priceAtBlock(client: ClickHouseClient, assetId: number, block: number): Promise<PriceAt> {
  const res = await client.query({
    query: `-- data:assets:price-at-block
        SELECT toString(usd_price) AS price, block_height, toString(block_timestamp) AS ts
        FROM price_data.prices
        WHERE asset_id = {assetId:UInt32} AND block_height <= {block:UInt32}
        ORDER BY block_height DESC
        LIMIT 1`,
    query_params: { assetId, block },
    format: 'JSONEachRow',
    clickhouse_settings: { output_format_json_quote_decimals: 1 },
  })
  const [row] = await res.json<{ price: string; block_height: number; ts: string }>()
  return {
    assetId: String(assetId),
    priceUsd: row?.price ?? null,
    atBlock: row ? Number(row.block_height) : null,
    atTime: row && row.ts !== EPOCH ? iso(row.ts) : null,
  }
}

// The newest block at or before a time. blocks is keyed by height, so the
// time predicate alone scans every earlier partition (12.6 M rows for a recent
// time); a one-day window before the time finds the block in a few thousand
// rows, and only a time inside a longer gap (or before the chain) falls back
// to the unbounded read.
async function blockAtTime(client: ClickHouseClient, epochSeconds: number): Promise<number> {
  for (const bounded of [true, false]) {
    const res = await client.query({
      query: `-- data:assets:price-at-time
          SELECT max(block_height) AS block
          FROM price_data.blocks
          WHERE block_timestamp <= toDateTime({t:UInt32})${bounded ? ' AND block_timestamp > toDateTime({t:UInt32}) - INTERVAL 1 DAY' : ''}`,
      query_params: { t: epochSeconds },
      format: 'JSONEachRow',
    })
    const [row] = await res.json<{ block: number | null }>()
    const block = Number(row?.block ?? 0)
    if (block) return block
  }
  return 0
}

export async function priceAtTime(client: ClickHouseClient, assetId: number, epochSeconds: number): Promise<PriceAt> {
  const block = await blockAtTime(client, epochSeconds)
  if (!block) return { assetId: String(assetId), priceUsd: null, atBlock: null, atTime: null }
  return priceAtBlock(client, assetId, block)
}

export async function currentPrice(client: ClickHouseClient, assetId: number): Promise<PriceAt> {
  const state = await currentPriceState(client)
  const share = sharePrice(assetId, state)
  if (share) return { assetId: String(assetId), priceUsd: share.priceUsd, atBlock: share.block, atTime: share.time }
  const entry = state.prices.get(assetId)
  const { priceUsd } = freshPrice(entry, state.head)
  return {
    assetId: String(assetId),
    priceUsd,
    atBlock: entry ? entry.block : null,
    atTime: entry?.time ? iso(entry.time) : null,
  }
}

// ---------------------------------------------------------------------------
// Candles, via the parameterized *_query views (002_views.sql). NOTE the
// naming trap the views inherit from the tables: `ohlc_1m` is MONTHLY
// (toStartOfMonth) — the minute-family tables are ohlc_5min/15min/30min. There
// are no 1-minute candles anywhere in the schema.
// ---------------------------------------------------------------------------

// This surface's wire bucket names, each mapped to the shared candle interval and
// to the window this API is willing to read for it. The interval is the shared
// service's own key, so which VIEW answers a bucket is stated once for the whole
// codebase (ohlcvService.INTERVAL_VIEW_MAP) — a second copy here is how the two
// would come to disagree about which table `1M` means. `maxSpanDays` is this
// API's alone: it meters per account, so it caps a window where the explorer and
// the public API do not.
export const CANDLE_BUCKETS = {
  '5m': { interval: '5min', maxSpanDays: 14 },
  '15m': { interval: '15min', maxSpanDays: 30 },
  '30m': { interval: '30min', maxSpanDays: 60 },
  '1h': { interval: '1h', maxSpanDays: 120 },
  '4h': { interval: '4h', maxSpanDays: 366 },
  '1d': { interval: '1d', maxSpanDays: 1830 },
  '1w': { interval: '1w', maxSpanDays: 3660 },
  '1M': { interval: '1M', maxSpanDays: 3660 },
} as const satisfies Record<string, { interval: OHLCVInterval; maxSpanDays: number }>

export type CandleBucket = keyof typeof CANDLE_BUCKETS

export interface Candle {
  time: string
  open: string
  high: string
  low: string
  close: string
  volumeBuy: string
  volumeSell: string
  volumeTotal: string
}

/**
 * One asset's USD candles, read through the shared candle service and renamed onto
 * this API's wire. Only the naming is local: the view, the window semantics and the
 * decimal quoting that keeps a Decimal(38,12) out of a double all belong to
 * ohlcvService, so a candle here is the same candle the explorer and the public API
 * serve rather than a second reading of the same tables.
 */
export async function assetCandles(client: ClickHouseClient, assetId: number, bucket: CandleBucket, fromTime: number, toTime: number): Promise<Candle[]> {
  const rows = await queryOHLCV(client, {
    assetId,
    startTime: new Date(fromTime * 1000),
    endTime: new Date(toTime * 1000),
    interval: CANDLE_BUCKETS[bucket].interval,
    tag: 'data:assets:candles',
  })
  return rows.map(row => ({
    time: iso(row.interval_start),
    open: row.open,
    high: row.high,
    low: row.low,
    close: row.close,
    volumeBuy: row.volume_buy,
    volumeSell: row.volume_sell,
    volumeTotal: row.volume_total,
  }))
}

// ---------------------------------------------------------------------------
// Holders: top-N by current balance, over both balance pots the explorer's
// holder page sums: the asset-first Tokens-side projection
// (asset_account_latest_balances) plus the ERC-20 wallet snapshot
// (erc20_wallet_balances) for the contract-backed assets — HOLLAR has holders
// on both sides, uBIL and the Gamma vault share only in the contract. The two
// pots are separate on-chain balances, so an account's amount is their sum.
// ---------------------------------------------------------------------------

export interface HolderRow { accountId: string; amount: string; lastBlock: number | null }
export interface HoldersResult { rows: HolderRow[]; holderCount: number }

// The route's limit is 1-100; the ranking is computed once per asset for the
// full 100 and sliced, so limit=10 and limit=100 share one fold. The holder
// count rides on the same read as a window aggregate over the filtered set,
// so "how many hold it" costs nothing beyond the ranking.
export const HOLDERS_RANK_DEPTH = 100

export async function assetHolders(client: ClickHouseClient, assetId: number, limit: number): Promise<HoldersResult> {
  const res = await client.query({
    query: `-- data:assets:holders
        SELECT account_id, toString(bal) AS amount, last_block, count() OVER () AS holder_count
        FROM (
          SELECT account_id, sum(pot_bal) AS bal, max(pot_block) AS last_block
          FROM (
            SELECT account_id, toUInt256OrZero(ifNull(argMaxMerge(total_state), '0')) AS pot_bal, maxMerge(last_block_state) AS pot_block
            FROM price_data.asset_account_latest_balances
            WHERE asset_id = {assetId:String}
            GROUP BY account_id
            UNION ALL
            -- The ERC-20-side pot carries no observation block. The currency
            -- reserve keeps only what the owners' receipts above do not name
            -- (erc20WalletPotSql), so reserved tokens are listed once, at their owners.
            SELECT account_id, bal AS pot_bal, toUInt32(0) AS pot_block
            FROM (${erc20WalletPotSql('asset_id = {assetId:String}')})
          )
          GROUP BY account_id
          HAVING bal > 0
        )
        ORDER BY bal DESC, account_id
        LIMIT {limit:UInt32}`,
    query_params: { assetId: String(assetId), limit },
    format: 'JSONEachRow',
  })
  const rows = await res.json<{ account_id: string; amount: string; last_block: number | string; holder_count: string | number }>()
  return {
    rows: rows.map(row => ({ accountId: row.account_id, amount: row.amount, lastBlock: Number(row.last_block) || null })),
    holderCount: Number(rows[0]?.holder_count ?? 0),
  }
}

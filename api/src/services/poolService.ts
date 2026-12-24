import type { ClickHouseClient } from '../db/client.ts'
import { POOL_VOLUME_HOURLY_TABLE } from './volumeHourly.ts'
import { DAILY_GRAIN, keySeconds, type HistoryGrain } from './historyGrain.ts'
import { cachedSwr, peekCached } from './cache.ts'
import {
  accountRef, ensurePrices, hasExplorerClient, initExplorerService,
  omnipoolRemoveLiquidity, reconstructAllOmnipoolPositions, resolveDisplayAccountId, v3Registry, windowedHistoryTtlMs,
  type AccountRef, type AssetRef, type PriceInfo,
} from './explorerService.ts'
import { cached } from './cache.ts'
import {
  MAX_EXACT_BLOCKS, SNAPSHOT_GRID_BLOCKS, alignToAssets, bucketKeyOf, bucketSlots, countSlots, gridSlots, headerAssetIds,
  missingSlots, normalizeStride, resolutionDescriptor, snapshotSemantics, strideFor,
  type PoolSnapshotPoint, type PoolSnapshotsResponse, type SnapshotRequest,
} from './poolSnapshots.ts'
import { v3PoolHistory, v3PoolLiquidity, type V3History, type V3HistoryPool, type V3PoolLiquidity } from './uniswapV3History.ts'
import { v3VaultTotals, vaultShareLegs } from './uniswapV3Positions.ts'
import { ethPrefixedAccountId, feeTierLabel, initUniswapV3Service, sqrtPriceX96ToPrice, tickToPrice, v3ManagerPositions, v3PoolStats, v3PoolName, v3PricePoints, v3VaultStats, type V3Pool, type V3Registry } from './uniswapV3Service.ts'
import { H2O_ASSET_ID, isMoneyMarketAToken, assetDescriptor, currentPriceOf, displayDescriptor, priceAssetId } from './explorerAssets.ts'
import { usdAtPrice } from './assetValue.ts'
import { xykReserveAssets } from './lpMath.ts'
import { OMNIPOOL_ACCOUNT } from './valuation.ts'
import { stableswapPoolAccount } from './tagService.ts'
import { hasDriftingPegs, parseStableswapPools, pegPrice, type StableswapPoolSnapshot } from './stableswapSnapshot.ts'
import {
  FEE_SALE_MIN_OUT, anyListedAt, paramReadBlocks, invertAssetFeePermill, isListedAt, listingIntervals, omnipoolSnapshotSemantics, parseOmnipoolSection, unlistedBetween,
  type ListingEventRow, type OmnipoolAssetFee, type OmnipoolPayloadAsset, type OmnipoolListing, type OmnipoolListingInterval, type OmnipoolSnapshotPoint, type OmnipoolSnapshotsResponse,
} from './omnipoolSnapshots.ts'
import { RareEventLedger } from './rareEventLedger.ts'
import { indexNesting } from './poolNesting.ts'

// Liquidity-pool read models: the asset Liquidity tab, the stableswap/XYK pool
// detail pages and the Omnipool page. Current state comes from the latest
// raw_block_snapshots row (one cached read shared by all three surfaces, so an
// asset card and the pool page it links to can never disagree); history comes
// from the MV-backed state-history tables on the shared 600-block grid
// (omnipool_pool_state_history, stableswap_pool_state_history,
// xyk_pool_reserve_history), bucketed daily by default and on the finest ladder
// grain that fits when a window is given (see historyGrain). Bucketed USD uses
// only candles fully closed by the bucket boundary — day candles for a day
// grain, hour candles below it — so the daily series end at yesterday —
// current values live in the current-state sections. Pool TVL is null unless
// every leg is priced; peg multipliers scale the internal trading curve and are
// displayed, never applied to USD.

let client: ClickHouseClient
/**
 * Wires this service's ClickHouse handle.
 *
 * TRANSITIVE COUPLING, stated on purpose: every value this service produces is
 * priced through `explorerService.ensurePrices`, so a process that initializes only
 * this service gets an EMPTY price map — `refreshPrices` swallows the failure — and
 * silently reports every pool as unpriced instead of failing. That is what the
 * public API's platform TVL first did. So a handle is supplied for a process that
 * has none, and only then: repointing an explorerService that is already wired
 * would let a caller with a scratch or long-op client take over the live price
 * loader's connection, which nothing would surface.
 */
export function initPoolService(c: ClickHouseClient): void {
  client = c
  if (!hasExplorerClient()) initExplorerService(c)
  // The concentrated-liquidity registry is read by every pool surface (index, asset
  // sources, detail, the public/CoinGecko/DexScreener venues), so it is wired here
  // rather than in each process's boot: a process that has pools has v3 pools.
  initUniswapV3Service(c)
}

// XYK trade fee is a runtime constant: Permill 0.3% (3/1000).
const XYK_FEE_PERMILL = 3000

const asset = (id: number): AssetRef => displayDescriptor(id)

// currentPriceOf: own entry first, else the alias (stopped at a share token — a
// share's price is its own derived entry or none).
function priceOf(prices: Map<number, PriceInfo>, assetId: number): number | null {
  return currentPriceOf(prices, assetId)?.price ?? null
}

function usdOf(prices: Map<number, PriceInfo>, assetId: number, raw: bigint): number | null {
  return usdAtPrice(priceOf(prices, assetId), raw, asset(assetId).decimals)
}

// response shapes

export interface PoolCompositionEntry {
  asset: AssetRef
  amount: string
  usd: number | null
  sharePct: number | null
  /**
   * Set on a pools-index leg that is a claim on another listed pool (its share, or
   * the money-market aToken over it — poolNesting.ts): that pool's reserves are
   * already in the total, which subtracts `usd` (this leg's value, capped at what
   * the claimed pool counted). Absent everywhere else.
   */
  nested?: { poolId: number; usd: number }
}
export interface AssetLiquiditySource {
  kind: 'omnipool' | 'stableswap' | 'xyk' | 'uniswapv3'
  poolId: number | null
  // A concentrated-liquidity pool is addressed by its contract, not a share token.
  address?: string
  name: string
  tvlUsd: number | null
  assetAmount: string
  assetUsd: number | null
  assetSharePct: number | null
  // Per-asset reserves of the pool. Empty for the Omnipool source — its full
  // 40-asset composition lives on /explorer/omnipool, the card renders the
  // asset-vs-rest split from assetSharePct instead.
  composition: PoolCompositionEntry[]
  hasPegs: boolean
}
export interface FormerLiquiditySource {
  kind: 'omnipool' | 'stableswap' | 'xyk'
  poolId: number | null
  name: string
  lastActiveBlock: number | null
  lastActiveAt: string | null
}
export interface AssetLiquiditySeries { key: string; label: string; amounts: (number | null)[]; usd: (number | null)[] }
export interface AssetLiquidityResponse {
  asset: AssetRef
  totalAmount: string
  totalUsd: number | null
  sources: AssetLiquiditySource[]
  former: FormerLiquiditySource[]
  history: { buckets: string[]; series: AssetLiquiditySeries[] }
}

export interface PegSourceInfo { kind: 'value' | 'oracle' | 'mmOracle'; source?: string; period?: string; oracleAsset?: AssetRef; address?: string }
export interface PoolDetailAsset {
  asset: AssetRef
  amount: string
  usd: number | null
  sharePct: number | null
  peg: { num: string; den: string; price: number } | null
  pegSource: PegSourceInfo | null
}
export interface PoolParamEvent {
  blockHeight: number
  timestamp: string
  kind: 'created' | 'amplification' | 'fee' | 'peg-source' | 'max-peg-update' | 'destroyed'
  summary: string
}
export interface PoolDetailResponse {
  kind: 'stableswap' | 'xyk'
  poolId: number
  name: string
  account: AccountRef
  shareToken: AssetRef
  createdBlock: number | null
  createdAt: string | null
  destroyed: boolean
  tvlUsd: number | null
  totalIssuance: string
  feePermill: number | null
  amplification: { current: number; initial: number; final: number; initialBlock: number; finalBlock: number } | null
  maxPegUpdatePerbill: number | null
  assets: PoolDetailAsset[]
  paramEvents: PoolParamEvent[]
  history: {
    buckets: string[]
    tvlUsd: (number | null)[]
    composition: { asset: AssetRef; amounts: (number | null)[]; usd: (number | null)[] }[]
    pegs: { asset: AssetRef; prices: (number | null)[] }[] | null
    issuance: (number | null)[] | null
  }
}

export interface OmnipoolAssetRow {
  asset: AssetRef
  reserve: string
  reserveUsd: number | null
  hubReserve: string
  weightPct: number | null
  capPct: number | null
  tradable: string[]
}
export interface OmnipoolResponse {
  account: AccountRef
  tvlUsd: number | null
  assetCount: number
  hubReserveTotal: string
  lrnaPrice: number | null
  assets: OmnipoolAssetRow[]
  history: { buckets: string[]; tvlUsd: (number | null)[]; composition: { asset: AssetRef; usd: (number | null)[] }[] }
}

// current state (latest snapshot, shared by all pool surfaces)

export interface OmnipoolAssetSnapshot { assetId: number; reserve: bigint; hub: bigint; shares: bigint; protocolShares: bigint; cap: bigint; tradable: number }
export interface XykPoolSnapshot {
  lpAssetId: number | null
  poolAccount: string
  assetA: number
  assetB: number
  reserveA: bigint
  reserveB: bigint
  createdBlock: number | null
}
export interface CurrentPools {
  blockHeight: number
  omnipool: Map<number, OmnipoolAssetSnapshot>
  stableswap: Map<number, StableswapPoolSnapshot>
  xykByLp: Map<number, XykPoolSnapshot>
  xykByAccount: Map<string, XykPoolSnapshot>
}

interface SnapshotOmniAsset { asset_id: number; hub_reserve: string; reserve: string; shares: string; protocol_shares?: string; cap?: string; tradable?: number }
interface SnapshotXykPool { pool_account: string; asset_a?: number; asset_b?: number; reserve_a: string; reserve_b: string }

function safeJson(s: string | null | undefined): unknown {
  if (!s) return null
  try { return JSON.parse(s) } catch { return null }
}

export async function loadCurrentPools(): Promise<CurrentPools> {
  return cachedSwr('explorer:pools:current', 30_000, 300_000, async () => {
    const [snapRes, regRes] = await Promise.all([
      client.query({
        query: `SELECT block_height,
                       JSONExtractRaw(payload_json, 'omnipool') AS o,
                       JSONExtractRaw(payload_json, 'stableswap') AS ss,
                       JSONExtractRaw(payload_json, 'xyk') AS x
                FROM price_data.raw_block_snapshots
                WHERE block_height = (SELECT max(block_height) FROM price_data.raw_block_snapshots)
                LIMIT 1`,
        format: 'JSONEachRow',
      }),
      client.query({
        query: `SELECT lp_asset_id, pool_account, asset_a, asset_b, created_block FROM price_data.xyk_pool_registry FINAL`,
        format: 'JSONEachRow',
      }),
    ])
    const snap = (await snapRes.json<{ block_height: number; o: string; ss: string; x: string }>())[0]
    const registry = await regRes.json<{ lp_asset_id: number; pool_account: string; asset_a: number; asset_b: number; created_block: number }>()

    const omnipool = new Map<number, OmnipoolAssetSnapshot>()
    const omniAssets = (safeJson(snap?.o) as { assets?: SnapshotOmniAsset[] } | null)?.assets ?? []
    for (const a of omniAssets) {
      omnipool.set(a.asset_id, {
        assetId: a.asset_id,
        reserve: BigInt(a.reserve),
        hub: BigInt(a.hub_reserve),
        shares: BigInt(a.shares),
        protocolShares: BigInt(a.protocol_shares ?? '0'),
        cap: BigInt(a.cap ?? '0'),
        tradable: Number(a.tradable ?? 0),
      })
    }

    const stableswap = new Map<number, StableswapPoolSnapshot>()
    for (const p of parseStableswapPools(safeJson(snap?.ss))) stableswap.set(p.poolId, p)

    // A pool pair account can be reused across create → destroy → recreate
    // cycles; the live incarnation is the newest registry row for the account.
    const regByAccount = new Map<string, { lp: number; createdBlock: number; assetA: number; assetB: number }>()
    for (const r of registry) {
      const prev = regByAccount.get(r.pool_account)
      if (!prev || r.created_block > prev.createdBlock) regByAccount.set(r.pool_account, { lp: r.lp_asset_id, createdBlock: r.created_block, assetA: Number(r.asset_a), assetB: Number(r.asset_b) })
    }
    const xykByLp = new Map<number, XykPoolSnapshot>()
    const xykByAccount = new Map<string, XykPoolSnapshot>()
    const xykPools = (safeJson(snap?.x) as { pools?: SnapshotXykPool[] } | null)?.pools ?? []
    for (const p of xykPools) {
      const reg = regByAccount.get(p.pool_account)
      // A legacy row without asset ids pairs by the registry order (presence, never
      // truthiness: HDX is asset 0); one the registry does not name is left out.
      const hasIds = p.asset_a != null && p.asset_b != null
      if (!hasIds && !reg) continue
      const [assetA, assetB] = xykReserveAssets(hasIds, Number(p.asset_a), Number(p.asset_b), reg?.assetA ?? 0, reg?.assetB ?? 0)
      const pool: XykPoolSnapshot = {
        lpAssetId: reg?.lp ?? null,
        poolAccount: p.pool_account,
        assetA,
        assetB,
        reserveA: BigInt(p.reserve_a),
        reserveB: BigInt(p.reserve_b),
        createdBlock: reg?.createdBlock ?? null,
      }
      xykByAccount.set(p.pool_account, pool)
      if (pool.lpAssetId != null) xykByLp.set(pool.lpAssetId, pool)
    }

    return { blockHeight: Number(snap?.block_height ?? 0), omnipool, stableswap, xykByLp, xykByAccount }
  })
}

// pure helpers (unit-tested)

// Composition entries valued at current prices. sharePct is a USD share and is
// only computable when every leg is priced — the same all-legs rule as tvlUsd,
// so a bar and its TVL cap can never disagree.
export function buildComposition(prices: Map<number, PriceInfo>, legs: { assetId: number; raw: bigint }[]): { entries: PoolCompositionEntry[]; tvlUsd: number | null } {
  const usd = legs.map(l => usdOf(prices, l.assetId, l.raw))
  const tvlUsd = usd.every(u => u != null) ? (usd as number[]).reduce((s, u) => s + u, 0) : null
  const entries = legs.map((l, i) => ({
    asset: asset(l.assetId),
    amount: l.raw.toString(),
    usd: usd[i],
    sharePct: tvlUsd != null && tvlUsd > 0 ? (usd[i]! / tvlUsd) * 100 : null,
  }))
  return { entries, tvlUsd }
}

// Omnipool Tradability bitflags (pallets/omnipool/src/types.rs), named the way
// the pallet names its permissions. ONE implementation: the Security page and
// the pool pages both label the ALLOWED operations, so two spellings only meant
// one bitmask read "Add liquidity" on /explorer/security and "Add" on
// /explorer/omnipool. `tradabilityStateName` reads the blocked side by passing
// the complement, not by a second function.
export function tradableFlags(bits: number): string[] {
  if (!bits) return ['Frozen']
  const out: string[] = []
  if (bits & 1) out.push('Sell')
  if (bits & 2) out.push('Buy')
  if (bits & 4) out.push('Add liquidity')
  if (bits & 8) out.push('Remove liquidity')
  return out
}

// Align sparse day→value points onto the grid, carrying the last value forward
// only between the series' first sample and `lastDay` (default: its last
// sample). Outside that range the series is null — a delisted asset or
// destroyed pool ends at its last real sample instead of forward-filling to
// now, and never gets a fabricated zero.
export function carrySeries(grid: string[], points: Map<string, number>, lastDay?: string): (number | null)[] {
  let first: string | null = null
  let lastPoint: string | null = null
  for (const d of points.keys()) {
    if (first == null || d < first) first = d
    if (lastPoint == null || d > lastPoint) lastPoint = d
  }
  const end = lastDay ?? lastPoint
  const out: (number | null)[] = []
  let current: number | null = null
  for (const d of grid) {
    if (first == null || d < first || (end != null && d > end)) { out.push(null); continue }
    const v = points.get(d)
    if (v != null) current = v
    out.push(current)
  }
  return out
}

/**
 * Only the sources with something to draw. A series can be all-null: a pool that
 * died before a requested window, or one created after the last closed bucket (a
 * brand-new concentrated-liquidity pool, whose first mint is today). Published, it
 * puts a legend entry and a flat band at the baseline on the chart for a pool that
 * was not there over the range drawn — so it is dropped instead. A zero value is a
 * measurement and stays.
 */
export function drawableSeries(series: AssetLiquiditySeries[]): AssetLiquiditySeries[] {
  return series.filter(s => s.amounts.some(v => v != null))
}

// Keep the N series with the largest peak value and fold the rest into one
// 'other' series (per-bucket sum of the folded series, null when none of them
// has a value). Ties break by key so the fold is deterministic.
export function foldTopSeries(series: AssetLiquiditySeries[], topN: number): AssetLiquiditySeries[] {
  if (series.length <= topN) return series
  const peak = (s: AssetLiquiditySeries) => s.amounts.reduce<number>((m, v) => (v != null && v > m ? v : m), 0)
  const ranked = [...series].sort((a, b) => peak(b) - peak(a) || (a.key < b.key ? -1 : 1))
  const top = ranked.slice(0, topN)
  const rest = ranked.slice(topN)
  const n = rest[0]?.amounts.length ?? 0
  const amounts: (number | null)[] = []
  const usd: (number | null)[] = []
  for (let i = 0; i < n; i++) {
    let a: number | null = null
    let u: number | null = null
    for (const s of rest) {
      if (s.amounts[i] != null) a = (a ?? 0) + s.amounts[i]!
      if (s.usd[i] != null) u = (u ?? 0) + s.usd[i]!
    }
    amounts.push(a)
    usd.push(u)
  }
  // Preserve the original (value-ordered) top series order, then Other.
  const keep = new Set(top.map(s => s.key))
  return [...series.filter(s => keep.has(s.key)), { key: 'other', label: 'Other', amounts, usd }]
}

// Peg-source decoding from SQD-decoded Stableswap event args.
const ORACLE_SOURCE_NAMES: Record<string, string> = {
  bifrosto: 'Bifrost',
  omnipool: 'Omnipool',
  stablesw: 'Stableswap',
  hydraxyk: 'XYK',
  gigahdxs: 'GigaHDX',
}
function hexToAscii(hex: string): string {
  const h = hex.startsWith('0x') ? hex.slice(2) : hex
  let out = ''
  for (let i = 0; i + 1 < h.length; i += 2) {
    const c = parseInt(h.slice(i, i + 2), 16)
    if (c >= 32 && c < 127) out += String.fromCharCode(c)
  }
  return out
}
type RawPegSource =
  | { __kind: 'Value'; value: [string, string] }
  | { __kind: 'Oracle'; value: [string, { __kind: string }, number] }
  | { __kind: 'MMOracle'; value: string }
export function decodePegSource(raw: unknown): PegSourceInfo | null {
  const src = raw as RawPegSource | null | undefined
  if (!src || typeof src !== 'object' || !('__kind' in src)) return null
  if (src.__kind === 'Value') return { kind: 'value' }
  if (src.__kind === 'Oracle') {
    const [sourceHex, period, oracleAssetId] = src.value
    const name = hexToAscii(sourceHex)
    return {
      kind: 'oracle',
      source: ORACLE_SOURCE_NAMES[name] ?? name,
      period: period?.__kind ?? undefined,
      oracleAsset: asset(Number(oracleAssetId)),
    }
  }
  if (src.__kind === 'MMOracle') return { kind: 'mmOracle', source: 'Money market', address: src.value }
  return null
}

const pctOfPermill = (permill: number) => `${(permill / 10_000).toLocaleString('en-US', { maximumFractionDigits: 4 })}%`
const pctOfPerbill = (perbill: number) => `${(perbill / 10_000_000).toLocaleString('en-US', { maximumFractionDigits: 7 })}%`

function pegSourceSummary(info: PegSourceInfo | null): string {
  if (!info) return 'unknown source'
  if (info.kind === 'value') return 'a constant value'
  if (info.kind === 'mmOracle') return `the money-market oracle ${info.address ?? ''}`.trim()
  const parts = [info.source, info.oracleAsset?.symbol, info.period ? `(${info.period})` : null].filter(Boolean)
  return `the ${parts.join(' ')} oracle`
}

interface ParamEventRow { block_height: number; block_timestamp: string; event_name: string; args_json: string }
export function buildParamEvents(rows: ParamEventRow[]): PoolParamEvent[] {
  const out: PoolParamEvent[] = []
  for (const r of rows) {
    const args = (safeJson(r.args_json) ?? {}) as Record<string, unknown>
    const base = { blockHeight: r.block_height, timestamp: r.block_timestamp }
    switch (r.event_name) {
      case 'Stableswap.PoolCreated': {
        const ids = Array.isArray(args.assets) || typeof args.assets === 'string'
          ? parseStableswapAssetsArg(args.assets as string | number[])
          : []
        const syms = ids.map(id => asset(id).symbol).join(', ')
        const peg = args.peg as { source?: unknown[] } | undefined
        out.push({
          ...base,
          kind: 'created',
          summary: `Pool created with ${syms || `${ids.length} assets`} — amplification ${args.amplification}, fee ${pctOfPermill(Number(args.fee ?? 0))}${peg ? ', with price pegs' : ''}`,
        })
        break
      }
      case 'Stableswap.AmplificationChanging':
        // A call that restates the current value changes nothing.
        if (String(args.currentAmplification) === String(args.finalAmplification)) break
        out.push({
          ...base,
          kind: 'amplification',
          summary: `Amplification changing from ${args.currentAmplification} to ${args.finalAmplification} over blocks ${args.startBlock}–${args.endBlock}`,
        })
        break
      case 'Stableswap.FeeUpdated':
        out.push({ ...base, kind: 'fee', summary: `Fee set to ${pctOfPermill(Number(args.fee ?? 0))}` })
        break
      case 'Stableswap.PoolPegSourceUpdated': {
        const info = decodePegSource(args.pegSource)
        const sym = asset(Number(args.assetId)).symbol
        out.push({ ...base, kind: 'peg-source', summary: `Peg source for ${sym} set to ${pegSourceSummary(info)}` })
        break
      }
      case 'Stableswap.PoolMaxPegUpdateUpdated':
        out.push({ ...base, kind: 'max-peg-update', summary: `Max peg update set to ${pctOfPerbill(Number(args.maxPegUpdate ?? 0))} per block` })
        break
      case 'Stableswap.PoolDestroyed':
        out.push({ ...base, kind: 'destroyed', summary: 'Pool destroyed' })
        break
    }
  }
  return out.sort((a, b) => b.blockHeight - a.blockHeight)
}
// Event args reuse the snapshot's two `assets` serializations.
function parseStableswapAssetsArg(raw: string | number[]): number[] {
  try {
    if (Array.isArray(raw)) return raw.map(Number)
    if (typeof raw === 'string' && raw.startsWith('0x')) {
      const h = raw.slice(2)
      const out: number[] = []
      for (let i = 0; i + 1 < h.length; i += 2) out.push(parseInt(h.slice(i, i + 2), 16))
      return out
    }
  } catch { /* fall through */ }
  return []
}

// The last day whose 1d candle is fully closed (yesterday, UTC).
function lastClosedDay(): string {
  return new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
}

// Closes for a set of assets (price-alias applied), bucket key → close, at the
// grain the history is built on. A day bucket reads the 1d candle, which for day
// D closes at D+1 00:00 UTC and so is fully closed for every bucket the daily
// histories chart (they end at yesterday); an hour bucket reads the 1h candle
// for the same reason one step down. Valuing an hourly bucket at a DAY close
// would price a zoomed window at up to 23 hours stale.
async function gridCloses(assetIds: number[], grain: HistoryGrain): Promise<Map<number, Map<string, number>>> {
  const out = new Map<number, Map<string, number>>()
  if (!assetIds.length) return out
  const aliasByPrice = new Map<number, number[]>()
  for (const id of assetIds) {
    const pid = priceAssetId(id)
    aliasByPrice.set(pid, [...(aliasByPrice.get(pid) ?? []), id])
  }
  const res = await client.query({
    query: `SELECT asset_id, ${grain.keySql('interval_start')} AS d, toFloat64(argMaxMerge(close_state)) AS close
            FROM price_data.${grain.daily ? 'ohlc_1d' : 'ohlc_1h'}
            WHERE asset_id IN {ids:Array(UInt32)}
            GROUP BY asset_id, d`,
    query_params: { ids: [...aliasByPrice.keys()] },
    format: 'JSONEachRow',
  })
  for (const r of await res.json<{ asset_id: number; d: string; close: number }>()) {
    if (!(r.close > 0)) continue
    for (const id of aliasByPrice.get(r.asset_id) ?? []) {
      let m = out.get(id)
      if (!m) { m = new Map(); out.set(id, m) }
      m.set(r.d, r.close)
    }
  }
  return out
}

// asset liquidity (the Liquidity tab)

function currentSourcesForAsset(pools: CurrentPools, prices: Map<number, PriceInfo>, assetId: number): AssetLiquiditySource[] {
  const out: AssetLiquiditySource[] = []
  const omniTvl = omnipoolTvl(pools, prices)

  if (assetId === H2O_ASSET_ID) {
    // H2O is the Omnipool hub: its pooled form is the total hub reserve.
    let hubTotal = 0n
    for (const a of pools.omnipool.values()) hubTotal += a.hub
    if (hubTotal > 0n) {
      const usd = usdOf(prices, H2O_ASSET_ID, hubTotal)
      out.push({
        kind: 'omnipool', poolId: null, name: 'Omnipool (hub)', tvlUsd: omniTvl,
        assetAmount: hubTotal.toString(), assetUsd: usd, assetSharePct: null,
        composition: [], hasPegs: false,
      })
    }
  } else {
    const omni = pools.omnipool.get(assetId)
    if (omni) {
      const usd = usdOf(prices, assetId, omni.reserve)
      out.push({
        kind: 'omnipool', poolId: null, name: 'Omnipool', tvlUsd: omniTvl,
        assetAmount: omni.reserve.toString(), assetUsd: usd,
        assetSharePct: usd != null && omniTvl != null && omniTvl > 0 ? (usd / omniTvl) * 100 : null,
        composition: [], hasPegs: false,
      })
    }
  }

  for (const pool of pools.stableswap.values()) {
    const idx = pool.assetIds.indexOf(assetId)
    if (idx === -1) continue
    const { entries, tvlUsd } = buildComposition(prices, pool.assetIds.map((id, i) => ({ assetId: id, raw: pool.reserves[i] })))
    out.push({
      kind: 'stableswap', poolId: pool.poolId, name: asset(pool.poolId).symbol,
      tvlUsd,
      assetAmount: pool.reserves[idx].toString(),
      assetUsd: entries[idx].usd,
      assetSharePct: entries[idx].sharePct,
      composition: entries,
      hasPegs: hasDriftingPegs(pool.pegs),
    })
  }

  for (const pool of pools.xykByAccount.values()) {
    if (pool.assetA !== assetId && pool.assetB !== assetId) continue
    const { entries, tvlUsd } = buildComposition(prices, [
      { assetId: pool.assetA, raw: pool.reserveA },
      { assetId: pool.assetB, raw: pool.reserveB },
    ])
    const idx = pool.assetA === assetId ? 0 : 1
    out.push({
      kind: 'xyk', poolId: pool.lpAssetId, name: xykName(pool.assetA, pool.assetB),
      tvlUsd,
      assetAmount: (idx === 0 ? pool.reserveA : pool.reserveB).toString(),
      assetUsd: entries[idx].usd,
      assetSharePct: entries[idx].sharePct,
      composition: entries,
      hasPegs: false,
    })
  }

  out.sort((a, b) => (b.assetUsd ?? -1) - (a.assetUsd ?? -1))
  // Long tails exist (DOT sits in 100+ dust XYK pools): the card grid renders
  // the top sources with their composition bars, everything below folds into
  // compact rows that keep every value field — the full breakdown stays one
  // click away on the pool page, so nothing is silently dropped.
  for (const s of out.slice(COMPOSITION_CARD_LIMIT)) s.composition = []
  return out
}

// How many sources keep their inline composition (the tab's card grid).
export const COMPOSITION_CARD_LIMIT = 12

function xykName(a: number, b: number): string {
  return `${asset(a).symbol} / ${asset(b).symbol}`
}

function omnipoolTvl(pools: CurrentPools, prices: Map<number, PriceInfo>): number | null {
  let tvl = 0
  for (const a of pools.omnipool.values()) {
    const usd = usdOf(prices, a.assetId, a.reserve)
    if (usd == null) return null
    tvl += usd
  }
  return pools.omnipool.size ? tvl : null
}

export async function countLiquiditySources(assetId: number): Promise<number> {
  const [pools, prices] = await Promise.all([loadCurrentPools(), ensurePrices()])
  // The same union getAssetLiquidity serves, so the tab's count and its rows agree
  // (the concentrated-liquidity pools made the count read 2 against 3 rows).
  const v3 = await uniswapV3SourcesForAsset(prices, assetId)
  return currentSourcesForAsset(pools, prices, assetId).length + v3.length
}

async function formerSourcesForAsset(pools: CurrentPools, assetId: number): Promise<FormerLiquiditySource[]> {
  const out: FormerLiquiditySource[] = []
  const [omniRes, ssRes, xykRegRes] = await Promise.all([
    pools.omnipool.has(assetId) || assetId === H2O_ASSET_ID
      ? null
      : client.query({
          query: `SELECT max(block_height) AS b, toString(argMax(block_timestamp, block_height)) AS ts
                  FROM price_data.omnipool_pool_state_history WHERE asset_id = {id:Int32} HAVING count() > 0`,
          query_params: { id: assetId }, format: 'JSONEachRow',
        }),
    client.query({
      query: `SELECT pool_id, max(block_height) AS b, toString(argMax(block_timestamp, block_height)) AS ts
              FROM price_data.stableswap_pool_state_history WHERE has(asset_ids, {id:UInt32}) GROUP BY pool_id`,
      query_params: { id: assetId }, format: 'JSONEachRow',
    }),
    client.query({
      query: `SELECT lp_asset_id, pool_account, asset_a, asset_b FROM price_data.xyk_pool_registry FINAL
              WHERE asset_a = {id:Int32} OR asset_b = {id:Int32}`,
      query_params: { id: assetId }, format: 'JSONEachRow',
    }),
  ])

  if (omniRes) {
    const row = (await omniRes.json<{ b: number; ts: string }>())[0]
    if (row) out.push({ kind: 'omnipool', poolId: null, name: 'Omnipool', lastActiveBlock: Number(row.b), lastActiveAt: row.ts })
  }

  for (const r of await ssRes.json<{ pool_id: number; b: number; ts: string }>()) {
    if (pools.stableswap.has(r.pool_id)) continue
    out.push({ kind: 'stableswap', poolId: r.pool_id, name: asset(r.pool_id).symbol, lastActiveBlock: Number(r.b), lastActiveAt: r.ts })
  }

  const goneXyk = (await xykRegRes.json<{ lp_asset_id: number; pool_account: string; asset_a: number; asset_b: number }>())
    .filter(r => !pools.xykByAccount.has(r.pool_account))
  if (goneXyk.length) {
    const lastRes = await client.query({
      query: `SELECT pool_account, max(block_height) AS b, toString(argMax(block_timestamp, block_height)) AS ts
              FROM price_data.xyk_pool_reserve_history WHERE pool_account IN {accs:Array(String)} GROUP BY pool_account`,
      query_params: { accs: goneXyk.map(r => r.pool_account) }, format: 'JSONEachRow',
    })
    const lastByAccount = new Map<string, { b: number; ts: string }>()
    for (const r of await lastRes.json<{ pool_account: string; b: number; ts: string }>()) lastByAccount.set(r.pool_account, { b: Number(r.b), ts: r.ts })
    // A pair account is reused across incarnations — one former entry per account.
    const seen = new Set<string>()
    for (const r of goneXyk) {
      if (seen.has(r.pool_account)) continue
      seen.add(r.pool_account)
      const last = lastByAccount.get(r.pool_account)
      out.push({
        kind: 'xyk', poolId: r.lp_asset_id, name: xykName(r.asset_a, r.asset_b),
        // Pools that died before snapshot coverage have no sampled history —
        // explicit null, never an invented amount or date.
        lastActiveBlock: last?.b ?? null, lastActiveAt: last?.ts ?? null,
      })
    }
  }

  return out.sort((a, b) => (b.lastActiveBlock ?? -1) - (a.lastActiveBlock ?? -1))
}

async function assetLiquidityHistory(
  pools: CurrentPools,
  assetId: number,
  grain: HistoryGrain = DAILY_GRAIN,
  win?: { fromSec: number; toSec: number },
): Promise<AssetLiquidityResponse['history']> {
  const dec = asset(assetId).decimals
  // A windowed request ends at the window, not at yesterday's close: its buckets
  // are hours, so waiting for a day to close would drop the whole window.
  const end = win ? grain.keyOf(win.toSec) : lastClosedDay()
  const upTo = win ? ` AND block_timestamp <= toDateTime(${win.toSec})` : ''

  // Per-day last sample per source. Amounts are parsed from raw strings and
  // display-normalized once, at the edge.
  const seriesPoints: { key: string; label: string; live: boolean; points: Map<string, number>; lastTs: number }[] = []

  if (assetId === H2O_ASSET_ID) {
    const res = await client.query({
      query: `SELECT d, toString(sum(hub)) AS v, max(last_ts) AS last_ts FROM (
                SELECT asset_id, ${grain.keySql('block_timestamp')} AS d, toUnixTimestamp(max(block_timestamp)) AS last_ts,
                       argMax(toUInt256OrZero(hub_reserve_raw), block_height) AS hub
                FROM price_data.omnipool_pool_state_history WHERE 1 ${upTo} GROUP BY asset_id, d
              ) GROUP BY d ORDER BY d`,
      format: 'JSONEachRow',
    })
    const points = new Map<string, number>()
    let lastTs = 0
    for (const r of await res.json<{ d: string; v: string; last_ts: number }>()) { points.set(r.d, Number(BigInt(r.v)) / 10 ** dec); lastTs = Math.max(lastTs, Number(r.last_ts)) }
    if (points.size) seriesPoints.push({ key: 'omnipool', label: 'Omnipool (hub)', live: true, points, lastTs })
  } else {
    const res = await client.query({
      query: `SELECT ${grain.keySql('block_timestamp')} AS d, toString(argMax(toUInt256OrZero(reserve_raw), block_height)) AS v, toUnixTimestamp(max(block_timestamp)) AS last_ts
              FROM price_data.omnipool_pool_state_history WHERE asset_id = {id:Int32} ${upTo} GROUP BY d ORDER BY d`,
      query_params: { id: assetId }, format: 'JSONEachRow',
    })
    const points = new Map<string, number>()
    let lastTs = 0
    for (const r of await res.json<{ d: string; v: string; last_ts: number }>()) { points.set(r.d, Number(BigInt(r.v)) / 10 ** dec); lastTs = Math.max(lastTs, Number(r.last_ts)) }
    if (points.size) seriesPoints.push({ key: 'omnipool', label: 'Omnipool', live: pools.omnipool.has(assetId), points, lastTs })
  }

  const ssRes = await client.query({
    query: `SELECT pool_id, ${grain.keySql('block_timestamp')} AS d,
                   argMax(asset_ids, block_height) AS ids, argMax(reserves_raw, block_height) AS rs,
                   toUnixTimestamp(max(block_timestamp)) AS last_ts
            FROM price_data.stableswap_pool_state_history WHERE has(asset_ids, {id:UInt32}) ${upTo}
            GROUP BY pool_id, d ORDER BY pool_id, d`,
    query_params: { id: assetId }, format: 'JSONEachRow',
  })
  const ssPoints = new Map<number, Map<string, number>>()
  const ssLast = new Map<number, number>()
  for (const r of await ssRes.json<{ pool_id: number; d: string; ids: number[]; rs: string[]; last_ts: number }>()) {
    ssLast.set(r.pool_id, Math.max(ssLast.get(r.pool_id) ?? 0, Number(r.last_ts)))
    const idx = r.ids.indexOf(assetId)
    if (idx === -1 || !r.rs[idx]) continue
    let m = ssPoints.get(r.pool_id)
    if (!m) { m = new Map(); ssPoints.set(r.pool_id, m) }
    m.set(r.d, Number(BigInt(r.rs[idx])) / 10 ** dec)
  }
  for (const [poolId, points] of ssPoints) {
    seriesPoints.push({ key: `ss:${poolId}`, label: asset(poolId).symbol, live: pools.stableswap.has(poolId), points, lastTs: ssLast.get(poolId) ?? 0 })
  }

  // XYK: every pool (live or destroyed) that ever contained the asset, from the
  // registry; the asset-side reserve is picked per sampled row because the
  // snapshot's pair order is authoritative per row.
  const xykRegRes = await client.query({
    query: `SELECT DISTINCT pool_account FROM price_data.xyk_pool_registry FINAL WHERE asset_a = {id:Int32} OR asset_b = {id:Int32}`,
    query_params: { id: assetId }, format: 'JSONEachRow',
  })
  const xykAccounts = (await xykRegRes.json<{ pool_account: string }>()).map(r => r.pool_account)
  if (xykAccounts.length) {
    const res = await client.query({
      // One row per pool: DOT's pools have over 100k daily samples together, more rows than
      // one result may hold (max_result_rows in db/client.ts).
      query: `SELECT pool_account, groupArray(d) AS ds, groupArray(v) AS vs, argMax(pair, d) AS partner, max(ts) AS last_ts
              FROM (
                SELECT pool_account, ${grain.keySql('block_timestamp')} AS d,
                       toString(argMax(if(asset_a = {id:Int32}, toUInt256OrZero(reserve_a_raw), toUInt256OrZero(reserve_b_raw)), block_height)) AS v,
                       argMax(if(asset_a = {id:Int32}, asset_b, asset_a), block_height) AS pair,
                       toUnixTimestamp(max(block_timestamp)) AS ts
                FROM price_data.xyk_pool_reserve_history
                WHERE pool_account IN {accs:Array(String)} AND (asset_a = {id:Int32} OR asset_b = {id:Int32}) ${upTo}
                GROUP BY pool_account, d ORDER BY pool_account, d
              ) GROUP BY pool_account ORDER BY pool_account`,
      query_params: { id: assetId, accs: xykAccounts }, format: 'JSONEachRow',
    })
    for (const r of await res.json<{ pool_account: string; ds: string[]; vs: string[]; partner: number; last_ts: number }>()) {
      seriesPoints.push({
        key: `xyk:${r.pool_account.slice(2, 10)}`,
        label: xykName(assetId, r.partner),
        live: pools.xykByAccount.has(r.pool_account),
        points: new Map(r.ds.map((d, i) => [d, Number(BigInt(r.vs[i])) / 10 ** dec])),
        lastTs: Number(r.last_ts),
      })
    }
  }

  // Concentrated-liquidity pools holding the asset: the balance the pool's own logs
  // imply (mints and swaps in, collects out — v3PoolStats's definition), as a running
  // total sampled at each bucket's close. The venue is a few thousand rows, read
  // pool-first. Yield an aToken side accrues is booked by no log and stays out.
  for (const pool of (await resolvedV3Pools()).filter(p => p.asset0 === assetId || p.asset1 === assetId)) {
    const side = pool.asset0 === assetId ? 0 : 1
    const res = await client.query({
      query: `SELECT ${grain.keySql('block_timestamp')} AS d, toString(sum(delta)) AS v, toUnixTimestamp(max(block_timestamp)) AS last_ts
              FROM (
                SELECT block_timestamp,
                       multiIf(event_name IN ('Mint', 'Swap'), amount${side},
                               event_name IN ('Collect', 'CollectProtocol'), -amount${side},
                               event_name = 'Flash', toInt256(aux${side}) - amount${side}, toInt256(0)) AS delta
                FROM price_data.uniswap_v3_events FINAL
                WHERE kind = 'pool' AND contract_address = {pool:String}
                  AND event_name IN ('Mint', 'Swap', 'Collect', 'CollectProtocol', 'Flash') ${upTo}
              ) GROUP BY d ORDER BY d`,
      query_params: { pool: pool.address }, format: 'JSONEachRow',
    })
    const points = new Map<string, number>()
    let running = 0n
    let lastTs = 0
    for (const r of await res.json<{ d: string; v: string; last_ts: number }>()) {
      running += BigInt(r.v)
      lastTs = Math.max(lastTs, Number(r.last_ts))
      points.set(r.d, Number(running > 0n ? running : 0n) / 10 ** dec)
    }
    if (points.size) seriesPoints.push({ key: `v3:${pool.address.slice(2, 10)}`, label: v3PoolName(pool), live: true, points, lastTs })
  }

  if (!seriesPoints.length) return { buckets: [], series: [] }

  let firstDay: string | null = null
  for (const s of seriesPoints) {
    for (const d of s.points.keys()) if (firstDay == null || d < firstDay) firstDay = d
  }
  const buckets = grain.grid(win ? win.fromSec : keySeconds(firstDay!), keySeconds(end))

  const closes = (await gridCloses([assetId], grain)).get(assetId) ?? new Map<string, number>()
  const series: AssetLiquiditySeries[] = seriesPoints.map(s => {
    // A source whose last sample predates the window died before it. Its value
    // would otherwise land in the carry-in bucket and draw a single point at the
    // window's left edge, implying liquidity that had been gone for years.
    if (win && s.lastTs < win.fromSec) {
      return { key: s.key, label: s.label, amounts: buckets.map(() => null), usd: buckets.map(() => null) }
    }
    const amounts = carrySeries(buckets, s.points, s.live ? end : undefined)
    const usd = amounts.map((a, i) => {
      if (a == null) return null
      const px = closes.get(buckets[i])
      return px != null ? a * px : null
    })
    return { key: s.key, label: s.label, amounts, usd }
  })

  return { buckets, series: foldTopSeries(drawableSeries(series), 5) }
}

// ── Every pool, largest first ─────────────────────────────────────────────────
//
// The chain's liquidity is spread across three venues that behave differently —
// the Omnipool's shared reserve, the stableswaps' pegged baskets, and the XYK
// pairs — listed here together. A pool is not a single
// number though: it is a MIXTURE, so each entry carries its own composition and
// the page draws it, which is what tells a 50/50 basket apart from a venue
// holding twenty slivers.
//
// Everything here comes from the snapshot loadCurrentPools already caches, so
// the whole index is one pass over data the asset and pool pages share.
export interface PoolListEntry {
  kind: 'omnipool' | 'stableswap' | 'xyk' | 'uniswapv3'
  poolId: number | null            // share/LP asset id; null for the Omnipool and for a v3 pool
  address?: string                 // a concentrated-liquidity pool's contract
  name: string
  tvlUsd: number | null
  sharePct: number | null          // of the listed pools' summed TVL
  composition: PoolCompositionEntry[]
  hasPegs: boolean
}
export interface PoolListResponse {
  /** Every listed pool's TVL summed, each pool's liquidity once: the nested legs are out. */
  totalTvlUsd: number | null
  /** What the total leaves out as pool liquidity another listed pool holds (the legs marked `nested`). */
  nestedTvlUsd: number | null
  pools: PoolListEntry[]
}

/** The pool index as the cache holds it now, without building it (null before any reader asked). */
export function peekPoolsIndex(): PoolListResponse | null {
  return peekCached<PoolListResponse>('explorer:pools:index') ?? null
}

export async function getPoolsIndex(): Promise<PoolListResponse> {
  return cachedSwr('explorer:pools:index', 60_000, 300_000, async () => {
    const [pools, prices] = await Promise.all([loadCurrentPools(), ensurePrices()])
    const entries: PoolListEntry[] = []

    const omni = [...pools.omnipool.values()].map(a => ({ assetId: a.assetId, raw: a.reserve }))
    if (omni.length) {
      const { entries: composition, tvlUsd } = buildComposition(prices, omni)
      entries.push({
        kind: 'omnipool', poolId: null, name: 'Omnipool', tvlUsd, sharePct: null,
        // Largest leg first, so the drawn bar reads as a ranking too.
        composition: [...composition].sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0)),
        hasPegs: false,
      })
    }

    for (const pool of pools.stableswap.values()) {
      const { entries: composition, tvlUsd } = buildComposition(prices,
        pool.assetIds.map((id, i) => ({ assetId: id, raw: pool.reserves[i] })))
      entries.push({
        kind: 'stableswap', poolId: pool.poolId, name: asset(pool.poolId).symbol, tvlUsd, sharePct: null,
        composition, hasPegs: hasDriftingPegs(pool.pegs),
      })
    }

    for (const pool of pools.xykByLp.values()) {
      const { entries: composition, tvlUsd } = buildComposition(prices, [
        { assetId: pool.assetA, raw: pool.reserveA },
        { assetId: pool.assetB, raw: pool.reserveB },
      ])
      entries.push({
        kind: 'xyk', poolId: pool.lpAssetId, name: `${asset(pool.assetA).symbol} / ${asset(pool.assetB).symbol}`,
        tvlUsd, sharePct: null, composition, hasPegs: false,
      })
    }

    entries.push(...await uniswapV3IndexEntries(prices))

    return rankPools(entries)
  })
}

// Largest first, and each pool's share of everything pooled. A pool whose legs
// cannot all be priced has no TVL to rank by and sorts last rather than being
// dropped — it still holds tokens, they just have nothing to be worth, and the
// page says so. Kept pure so both rules stay pinned: 278 of the chain's 307
// pools are unpriced, so "drop the unpriced" would quietly delete most of the
// list, and "treat unpriced as zero" would rank them among the empty ones as if
// that were measured.
//
// The total counts each pool's liquidity once: a leg that is another listed pool's
// share (the Omnipool's GETH over stableswap 4200) is that pool's reserves again,
// so it is marked `nested` and left out of the total (poolNesting.ts, the rule
// every venue-wide total applies). Each row keeps its own TVL, and its share is of
// the rows as listed, so the shares still add up to 100 %.
export function rankPools(entries: PoolListEntry[]): PoolListResponse {
  const pools = [...entries].sort((a, b) => (b.tvlUsd ?? -1) - (a.tvlUsd ?? -1))
  const summed = pools.reduce((s, e) => s + (e.tvlUsd ?? 0), 0)
  for (const e of pools) {
    e.sharePct = summed > 0 && e.tvlUsd != null ? (e.tvlUsd / summed) * 100 : null
  }
  const nesting = indexNesting(pools)
  for (const c of nesting.claims) {
    // A copy: a leg object may be shared with another cached model.
    const e = pools[c.pool]
    e.composition = e.composition.map((leg, i) => (i === c.leg ? { ...leg, nested: { poolId: c.shareId, usd: c.usd } } : leg))
  }
  if (!summed) return { totalTvlUsd: null, nestedTvlUsd: null, pools }
  return { totalTvlUsd: summed - nesting.total, nestedTvlUsd: nesting.total, pools }
}

export async function getAssetLiquidity(assetId: number, grain: HistoryGrain = DAILY_GRAIN, win?: { fromSec: number; toSec: number }): Promise<AssetLiquidityResponse> {
  const wk = win ? `:w:${grain.stepSec}:${win.fromSec}-${win.toSec}` : ''
  return cachedSwr(`explorer:asset-liquidity:${assetId}${wk}`, 60_000, 300_000, async () => {
    const [pools, prices] = await Promise.all([loadCurrentPools(), ensurePrices()])
    const sources = [...currentSourcesForAsset(pools, prices, assetId), ...await uniswapV3SourcesForAsset(prices, assetId)]
    const [former, history] = await Promise.all([
      formerSourcesForAsset(pools, assetId),
      assetLiquidityHistory(pools, assetId, grain, win),
    ])
    let totalAmount = 0n
    for (const s of sources) totalAmount += BigInt(s.assetAmount)
    const totalUsd = usdOf(prices, assetId, totalAmount)
    return { asset: asset(assetId), totalAmount: totalAmount.toString(), totalUsd, sources, former, history }
  })
}

// pool detail (stableswap + XYK, keyed by the share/LP asset id)

async function blockTimestamp(block: number): Promise<string | null> {
  const res = await client.query({
    query: `SELECT toString(block_timestamp) AS ts FROM price_data.blocks WHERE block_height = {b:UInt32} LIMIT 1`,
    query_params: { b: block }, format: 'JSONEachRow',
  })
  return (await res.json<{ ts: string }>())[0]?.ts ?? null
}

interface SsHistoryRow { d: string; ids: number[]; rs: string[]; peg_num: string[]; peg_den: string[]; issuance: string }

async function stableswapDetail(
  poolId: number, pools: CurrentPools, prices: Map<number, PriceInfo>,
  grain: HistoryGrain = DAILY_GRAIN, win?: { fromSec: number; toSec: number },
): Promise<PoolDetailResponse | null> {
  const upTo = win ? ` AND block_timestamp <= toDateTime(${win.toSec})` : ''
  const [paramRes, histRes] = await Promise.all([
    client.query({
      query: `SELECT block_height, toString(block_timestamp) AS block_timestamp, event_name, args_json
              FROM price_data.stableswap_pool_params FINAL WHERE pool_id = {id:UInt32}
              ORDER BY block_height, event_index`,
      query_params: { id: poolId }, format: 'JSONEachRow',
    }),
    client.query({
      query: `SELECT ${grain.keySql('block_timestamp')} AS d,
                     argMax(asset_ids, block_height) AS ids, argMax(reserves_raw, block_height) AS rs,
                     argMax(peg_num, block_height) AS peg_num, argMax(peg_den, block_height) AS peg_den,
                     argMax(total_issuance_raw, block_height) AS issuance
              FROM price_data.stableswap_pool_state_history WHERE pool_id = {id:UInt32} ${upTo}
              GROUP BY d ORDER BY d`,
      query_params: { id: poolId }, format: 'JSONEachRow',
    }),
  ])
  const paramRows = await paramRes.json<ParamEventRow & { block_timestamp: string }>()
  const histRows = await histRes.json<SsHistoryRow>()
  const current = pools.stableswap.get(poolId)
  if (!paramRows.length && !histRows.length && !current) return null

  const destroyed = !current
  // Last known state: live pools read the snapshot; destroyed pools keep their
  // final sampled composition, deliberately unvalued (stale amounts must not be
  // priced at current prices).
  const lastHist = histRows[histRows.length - 1]
  const assetIds = current?.assetIds ?? lastHist?.ids ?? []
  const reserves = current?.reserves ?? (lastHist?.rs ?? []).map(r => BigInt(r))
  const pegs = current?.pegs ?? (lastHist && lastHist.peg_num.length
    ? lastHist.peg_num.map((n, i) => ({ num: BigInt(n), den: BigInt(lastHist.peg_den[i]) }))
    : null)
  const totalIssuance = current?.totalIssuance ?? BigInt(lastHist?.issuance ?? '0')

  const { entries, tvlUsd } = destroyed
    ? { entries: assetIds.map((id, i) => ({ asset: asset(id), amount: reserves[i].toString(), usd: null, sharePct: null })), tvlUsd: null }
    : buildComposition(prices, assetIds.map((id, i) => ({ assetId: id, raw: reserves[i] })))

  // Effective peg source per asset: creation config, then any later per-asset updates.
  const pegSourceByAsset = new Map<number, PegSourceInfo>()
  let maxPegUpdatePerbill: number | null = null
  for (const r of paramRows) {
    const args = (safeJson(r.args_json) ?? {}) as Record<string, unknown>
    if (r.event_name === 'Stableswap.PoolCreated') {
      const peg = args.peg as { source?: unknown[]; maxPegUpdate?: number } | undefined
      if (peg?.source) {
        const createdIds = parseStableswapAssetsArg(args.assets as string | number[])
        peg.source.forEach((s, i) => {
          const info = decodePegSource(s)
          if (info && createdIds[i] != null) pegSourceByAsset.set(createdIds[i], info)
        })
        maxPegUpdatePerbill = Number(peg.maxPegUpdate ?? 0)
      }
    } else if (r.event_name === 'Stableswap.PoolPegSourceUpdated') {
      const info = decodePegSource(args.pegSource)
      if (info) pegSourceByAsset.set(Number(args.assetId), info)
    } else if (r.event_name === 'Stableswap.PoolMaxPegUpdateUpdated') {
      maxPegUpdatePerbill = Number(args.maxPegUpdate ?? 0)
    }
  }

  const detailAssets: PoolDetailAsset[] = assetIds.map((id, i) => ({
    ...entries[i],
    peg: pegs ? { num: pegs[i].num.toString(), den: pegs[i].den.toString(), price: pegPrice(pegs[i].num, pegs[i].den) } : null,
    pegSource: pegSourceByAsset.get(id) ?? null,
  }))

  const created = paramRows.find(r => r.event_name === 'Stableswap.PoolCreated')
  const shareDec = asset(poolId).decimals

  // History: composition, TVL (all-legs rule per day), drifting pegs, LP issuance.
  const end = win ? grain.keyOf(win.toSec) : lastClosedDay()
  const histAssetIds = [...new Set(histRows.flatMap(r => r.ids))]
  const closes = await gridCloses(histAssetIds, grain)
  const firstDay = histRows[0]?.d
  const lastKey = destroyed ? (lastHist?.d ?? end) : end
  const buckets = firstDay
    ? grain.grid(win ? win.fromSec : keySeconds(firstDay), keySeconds(lastKey))
    : []
  const history = buildStableswapHistory(buckets, histRows, histAssetIds, closes, shareDec)

  return {
    kind: 'stableswap',
    poolId,
    name: asset(poolId).symbol,
    account: accountRef(stableswapPoolAccount(poolId)),
    shareToken: asset(poolId),
    createdBlock: created?.block_height ?? null,
    createdAt: created?.block_timestamp ?? null,
    destroyed,
    tvlUsd,
    totalIssuance: totalIssuance.toString(),
    feePermill: current?.feePermill ?? currentFeeFromParams(paramRows),
    amplification: current
      ? { current: current.amplification, initial: current.initialAmplification, final: current.finalAmplification, initialBlock: current.initialBlock, finalBlock: current.finalBlock }
      : null,
    maxPegUpdatePerbill,
    assets: detailAssets,
    paramEvents: buildParamEvents(paramRows),
    history,
  }
}

// Fee for a destroyed pool: the last FeeUpdated, else the creation fee.
function currentFeeFromParams(rows: ParamEventRow[]): number | null {
  let fee: number | null = null
  for (const r of rows) {
    const args = (safeJson(r.args_json) ?? {}) as Record<string, unknown>
    if (r.event_name === 'Stableswap.PoolCreated' && fee == null) fee = Number(args.fee ?? 0)
    if (r.event_name === 'Stableswap.FeeUpdated') fee = Number(args.fee ?? 0)
  }
  return fee
}

function buildStableswapHistory(
  buckets: string[],
  rows: SsHistoryRow[],
  assetIds: number[],
  closes: Map<number, Map<string, number>>,
  shareDec: number,
): PoolDetailResponse['history'] {
  if (!buckets.length) return { buckets: [], tvlUsd: [], composition: [], pegs: null, issuance: null }

  const compPoints = new Map<number, Map<string, number>>()
  const pegPoints = new Map<number, Map<string, number>>()
  const issuancePoints = new Map<string, number>()
  for (const r of rows) {
    r.ids.forEach((id, i) => {
      const dec = assetDescriptor(id).decimals
      if (r.rs[i] != null) {
        let m = compPoints.get(id)
        if (!m) { m = new Map(); compPoints.set(id, m) }
        m.set(r.d, Number(BigInt(r.rs[i])) / 10 ** dec)
      }
      if (r.peg_num.length === r.ids.length && r.peg_num[i] != null) {
        let m = pegPoints.get(id)
        if (!m) { m = new Map(); pegPoints.set(id, m) }
        m.set(r.d, pegPrice(BigInt(r.peg_num[i]), BigInt(r.peg_den[i])))
      }
    })
    issuancePoints.set(r.d, Number(BigInt(r.issuance || '0')) / 10 ** shareDec)
  }

  const composition = assetIds.map(id => {
    const amounts = carrySeries(buckets, compPoints.get(id) ?? new Map())
    const dayCloses = closes.get(id)
    const usd = amounts.map((a, i) => {
      if (a == null) return null
      const px = dayCloses?.get(buckets[i])
      return px != null ? a * px : null
    })
    return { asset: asset(id), amounts, usd }
  })

  const tvlUsd = buckets.map((_, i) => {
    let sum = 0
    for (const c of composition) {
      if (c.amounts[i] == null) continue
      if (c.usd[i] == null) return null
      sum += c.usd[i]!
    }
    return composition.some(c => c.amounts[i] != null) ? sum : null
  })

  // Only drifting pegs make a chart — constant 1/1 legs are noise.
  const pegSeries = [...pegPoints.entries()]
    .filter(([, points]) => [...points.values()].some(v => v !== 1))
    .map(([id, points]) => ({ asset: asset(id), prices: carrySeries(buckets, points) }))

  return {
    buckets,
    tvlUsd,
    composition,
    pegs: pegSeries.length ? pegSeries : null,
    issuance: carrySeries(buckets, issuancePoints),
  }
}

async function xykDetail(
  lpAssetId: number, pools: CurrentPools, prices: Map<number, PriceInfo>,
  grain: HistoryGrain = DAILY_GRAIN, win?: { fromSec: number; toSec: number },
): Promise<PoolDetailResponse | null> {
  const upTo = win ? ` AND block_timestamp <= toDateTime(${win.toSec})` : ''
  const regRes = await client.query({
    query: `SELECT lp_asset_id, pool_account, asset_a, asset_b, created_block FROM price_data.xyk_pool_registry FINAL WHERE lp_asset_id = {id:Int32} LIMIT 1`,
    query_params: { id: lpAssetId }, format: 'JSONEachRow',
  })
  const reg = (await regRes.json<{ lp_asset_id: number; pool_account: string; asset_a: number; asset_b: number; created_block: number }>())[0]
  if (!reg) return null

  const current = pools.xykByAccount.get(reg.pool_account)
  // The account is shared across incarnations: this lp is only live if it is
  // the incarnation the snapshot maps to.
  const live = current != null && current.lpAssetId === lpAssetId
  const [histRes, sharesRes, createdAt] = await Promise.all([
    client.query({
      query: `SELECT ${grain.keySql('block_timestamp')} AS d,
                     argMax(asset_a, block_height) AS aa, argMax(asset_b, block_height) AS ab,
                     toString(argMax(toUInt256OrZero(reserve_a_raw), block_height)) AS ra,
                     toString(argMax(toUInt256OrZero(reserve_b_raw), block_height)) AS rb
              FROM price_data.xyk_pool_reserve_history WHERE pool_account = {acc:String} ${upTo}
              GROUP BY d ORDER BY d`,
      query_params: { acc: reg.pool_account }, format: 'JSONEachRow',
    }),
    client.query({
      query: `SELECT toString(argMax(total_shares_raw, block_height)) AS total FROM price_data.xyk_lp_total_shares_history WHERE lp_asset_id = {id:Int32} HAVING count() > 0`,
      query_params: { id: lpAssetId }, format: 'JSONEachRow',
    }),
    blockTimestamp(reg.created_block),
  ])
  const histRows = await histRes.json<{ d: string; aa: number; ab: number; ra: string; rb: string }>()
  const totalShares = (await sharesRes.json<{ total: string }>())[0]?.total ?? '0'

  const legs = live
    ? [{ assetId: current.assetA, raw: current.reserveA }, { assetId: current.assetB, raw: current.reserveB }]
    : [{ assetId: reg.asset_a, raw: 0n }, { assetId: reg.asset_b, raw: 0n }]
  const lastHist = histRows[histRows.length - 1]
  if (!live && lastHist) {
    legs[0] = { assetId: lastHist.aa, raw: BigInt(lastHist.ra) }
    legs[1] = { assetId: lastHist.ab, raw: BigInt(lastHist.rb) }
  }
  const { entries, tvlUsd } = live
    ? buildComposition(prices, legs)
    : { entries: legs.map(l => ({ asset: asset(l.assetId), amount: l.raw.toString(), usd: null, sharePct: null })), tvlUsd: null }

  const end = win ? grain.keyOf(win.toSec) : lastClosedDay()
  const histAssetIds = [...new Set(histRows.flatMap(r => [r.aa, r.ab]))]
  const closes = await gridCloses(histAssetIds, grain)
  const buckets = histRows.length
    ? grain.grid(win ? win.fromSec : keySeconds(histRows[0].d), keySeconds(live ? end : lastHist.d))
    : []

  const compPoints = new Map<number, Map<string, number>>()
  for (const r of histRows) {
    for (const [id, raw] of [[r.aa, r.ra], [r.ab, r.rb]] as [number, string][]) {
      const dec = assetDescriptor(id).decimals
      let m = compPoints.get(id)
      if (!m) { m = new Map(); compPoints.set(id, m) }
      m.set(r.d, Number(BigInt(raw)) / 10 ** dec)
    }
  }
  const composition = histAssetIds.map(id => {
    const amounts = carrySeries(buckets, compPoints.get(id) ?? new Map())
    const dayCloses = closes.get(id)
    const usd = amounts.map((a, i) => {
      if (a == null) return null
      const px = dayCloses?.get(buckets[i])
      return px != null ? a * px : null
    })
    return { asset: asset(id), amounts, usd }
  })
  const tvlSeries = buckets.map((_, i) => {
    let sum = 0
    let any = false
    for (const c of composition) {
      if (c.amounts[i] == null) continue
      any = true
      if (c.usd[i] == null) return null
      sum += c.usd[i]!
    }
    return any ? sum : null
  })

  return {
    kind: 'xyk',
    poolId: lpAssetId,
    name: xykName(legs[0].assetId, legs[1].assetId),
    account: accountRef(reg.pool_account),
    shareToken: asset(lpAssetId),
    createdBlock: reg.created_block,
    createdAt,
    destroyed: !live,
    tvlUsd,
    totalIssuance: totalShares,
    feePermill: XYK_FEE_PERMILL,
    amplification: null,
    maxPegUpdatePerbill: null,
    assets: entries.map(e => ({ ...e, peg: null, pegSource: null })),
    paramEvents: [],
    history: { buckets, tvlUsd: tvlSeries, composition, pegs: null, issuance: null },
  }
}

export async function getPoolDetail(poolId: number, grain: HistoryGrain = DAILY_GRAIN, win?: { fromSec: number; toSec: number }): Promise<PoolDetailResponse | null> {
  const wk = win ? `:w:${grain.stepSec}:${win.fromSec}-${win.toSec}` : ''
  return cachedSwr(`explorer:pool:${poolId}:model${wk}`, 30_000, 300_000, async () => {
    const [pools, prices] = await Promise.all([loadCurrentPools(), ensurePrices()])
    // Live or destroyed stableswap pool first (params/history rows survive
    // destruction), otherwise an XYK LP token; ids never collide (XYK share
    // tokens are ≥ 1,000,000).
    const ss = await stableswapDetail(poolId, pools, prices, grain, win)
    if (ss) return ss
    return xykDetail(poolId, pools, prices, grain, win)
  })
}

// Omnipool page

// Which assets deserve their own band in a composition-over-time chart, ranked
// by PEAK SHARE of the (priced) pool total per bucket. Share is scale-free, so
// an asset that was a third of the pool years ago (DOT before its delisting)
// and a young asset that is large today both qualify — endpoint or peak-USD
// ranking each erase one era when the composition rotates under a shrinking
// TVL. Selected bands are ordered by total contribution (integral), so
// long-lived assets sit at the bottom of the stack and the rotation reads
// top-down; the rest folds into Other.
// `pin` ids are always selected when present (the Omnipool pins HDX: the
// protocol's own token holds a steady ~10% that never peaks above the era
// leaders, yet is the band readers look for first).
export function selectCompositionSeries(usdByAsset: Map<number, (number | null)[]>, bucketCount: number, topN: number, pin: number[] = []): { ids: number[]; restIds: number[] } {
  const totals = new Array<number>(bucketCount).fill(0)
  for (const series of usdByAsset.values()) {
    for (let i = 0; i < bucketCount; i++) if (series[i] != null) totals[i] += series[i]!
  }
  const peakShare = new Map<number, number>()
  const integral = new Map<number, number>()
  for (const [id, series] of usdByAsset) {
    let peak = 0
    let sum = 0
    for (let i = 0; i < bucketCount; i++) {
      const v = series[i]
      if (v == null) continue
      sum += v
      if (totals[i] > 0 && v / totals[i] > peak) peak = v / totals[i]
    }
    peakShare.set(id, peak)
    integral.set(id, sum)
  }
  const pinned = pin.filter(id => usdByAsset.has(id))
  const ranked = [...usdByAsset.keys()].filter(id => !pinned.includes(id))
    .sort((a, b) => (peakShare.get(b)! - peakShare.get(a)!) || a - b)
  const byRank = ranked.slice(0, Math.max(0, topN - pinned.length))
  const ids = [...pinned, ...byRank].sort((a, b) => (integral.get(b)! - integral.get(a)!) || a - b)
  return { ids, restIds: ranked.slice(Math.max(0, topN - pinned.length)) }
}

export async function getOmnipoolDetail(grain: HistoryGrain = DAILY_GRAIN, win?: { fromSec: number; toSec: number }): Promise<OmnipoolResponse> {
  const wk = win ? `:w:${grain.stepSec}:${win.fromSec}-${win.toSec}` : ''
  const upTo = win ? ` AND block_timestamp <= toDateTime(${win.toSec})` : ''
  return cachedSwr(`explorer:omnipool:model${wk}`, 30_000, 300_000, async () => {
    const [pools, prices] = await Promise.all([loadCurrentPools(), ensurePrices()])

    let hubTotal = 0n
    for (const a of pools.omnipool.values()) hubTotal += a.hub
    const rows: OmnipoolAssetRow[] = [...pools.omnipool.values()].map(a => {
      const usd = usdOf(prices, a.assetId, a.reserve)
      return {
        asset: asset(a.assetId),
        reserve: a.reserve.toString(),
        reserveUsd: usd,
        hubReserve: a.hub.toString(),
        weightPct: hubTotal > 0n ? Number((a.hub * 1_000_000n) / hubTotal) / 10_000 : null,
        // Weight cap is a FixedU128 fraction of the pool (1e18 = 100%).
        capPct: a.cap > 0n ? Number(a.cap / 10n ** 12n) / 10_000 : null,
        tradable: tradableFlags(a.tradable),
      }
    }).sort((a, b) => (b.reserveUsd ?? -1) - (a.reserveUsd ?? -1))

    const tvlUsd = omnipoolTvl(pools, prices)

    // History: per-asset daily reserves valued at daily closes; top 8 by
    // current USD + Other. Series terminate at each asset's last sample, so
    // delisted assets end instead of forward-filling stale reserves.
    const histRes = await client.query({
      query: `SELECT asset_id, ${grain.keySql('block_timestamp')} AS d,
                     toString(argMax(toUInt256OrZero(reserve_raw), block_height)) AS v,
                     toUnixTimestamp(max(block_timestamp)) AS last_ts
              FROM price_data.omnipool_pool_state_history ${upTo ? `WHERE 1 ${upTo}` : ''} GROUP BY asset_id, d ORDER BY asset_id, d`,
      format: 'JSONEachRow',
    })
    const pointsByAsset = new Map<number, Map<string, number>>()
    const lastByAsset = new Map<number, number>()
    for (const r of await histRes.json<{ asset_id: number; d: string; v: string; last_ts: number }>()) {
      let m = pointsByAsset.get(r.asset_id)
      if (!m) { m = new Map(); pointsByAsset.set(r.asset_id, m) }
      m.set(r.d, Number(BigInt(r.v)) / 10 ** assetDescriptor(r.asset_id).decimals)
      lastByAsset.set(r.asset_id, Math.max(lastByAsset.get(r.asset_id) ?? 0, Number(r.last_ts)))
    }
    // An asset DELISTED before the window still has a last pre-window row, and the
    // carry-in folds it into bucket 0 — so the first bucket alone showed assets
    // that had left the pool years earlier and its total came out nearly double
    // (22.4M against 12.5M, from USDT/DOT/2-Pool/CFG/4-Pool). The state history is
    // sampled on a 600-block grid, so anything still in the pool has rows INSIDE
    // any multi-hour window; no rows there means it is gone.
    if (win) for (const [id, last] of lastByAsset) if (last < win.fromSec) pointsByAsset.delete(id)

    const end = win ? grain.keyOf(win.toSec) : lastClosedDay()
    let firstDay: string | null = null
    for (const m of pointsByAsset.values()) for (const d of m.keys()) if (firstDay == null || d < firstDay) firstDay = d
    const buckets = firstDay
      ? grain.grid(win ? win.fromSec : keySeconds(firstDay), keySeconds(end))
      : []
    const closes = await gridCloses([...pointsByAsset.keys()], grain)

    const amountsByAsset = new Map<number, (number | null)[]>()
    const usdByAsset = new Map<number, (number | null)[]>()
    for (const [id, points] of pointsByAsset) {
      const amounts = carrySeries(buckets, points, pools.omnipool.has(id) ? end : undefined)
      const dayCloses = closes.get(id)
      amountsByAsset.set(id, amounts)
      usdByAsset.set(id, amounts.map((a, i) => {
        if (a == null) return null
        const px = dayCloses?.get(buckets[i])
        return px != null ? a * px : null
      }))
    }

    const tvlSeries = buckets.map((_, i) => {
      let sum = 0
      let any = false
      for (const [id, usdSeries] of usdByAsset) {
        // Only assets active that day count; an active-but-unpriced asset
        // makes the day's total unknowable rather than silently smaller.
        if (amountsByAsset.get(id)![i] == null) continue
        any = true
        if (usdSeries[i] == null) return null
        sum += usdSeries[i]!
      }
      return any ? sum : null
    })

    const { ids: topIds, restIds } = selectCompositionSeries(usdByAsset, buckets.length, 14, [0])
    const composition = topIds.map(id => ({ asset: asset(id), usd: usdByAsset.get(id)! }))
    if (restIds.length) {
      const other: (number | null)[] = buckets.map((_, i) => {
        let sum: number | null = null
        for (const id of restIds) {
          const v = usdByAsset.get(id)![i]
          if (v != null) sum = (sum ?? 0) + v
        }
        return sum
      })
      composition.push({ asset: { ...assetDescriptor(-1), assetId: -1, symbol: 'Other', name: 'Other assets' }, usd: other })
    }

    // The pool predates the earliest daily closes, so the first months of
    // sampled state cannot be valued at all — trim that dead lead-in instead
    // of charting months of empty axis (this chart is USD-only; there is no
    // common amount unit across the pool's assets).
    let firstPriced = 0
    while (firstPriced < buckets.length && composition.every(c => c.usd[firstPriced] == null)) firstPriced++
    const chartBuckets = buckets.slice(firstPriced)
    const chartTvl = tvlSeries.slice(firstPriced)
    const chartComposition = composition.map(c => ({ asset: c.asset, usd: c.usd.slice(firstPriced) }))

    return {
      account: accountRef(OMNIPOOL_ACCOUNT),
      tvlUsd,
      assetCount: pools.omnipool.size,
      hubReserveTotal: hubTotal.toString(),
      lrnaPrice: priceOf(prices, H2O_ASSET_ID),
      assets: rows,
      history: { buckets: chartBuckets, tvlUsd: chartTvl, composition: chartComposition },
    }
  })
}

// ── Liquidity providers ───────────────────────────────────────────────────────
//
// Who owns a pool. Stableswap/XYK LPs are the holders of the pool's fungible
// share token; Omnipool LPs are the economic owners of the per-asset position
// NFTs (bare collection-1337 holders, or collection-2584 deposit holders while
// the position sits in a liquidity-mining farm). Both lists rank by shares and
// reconcile EXACTLY against the pool's own totals, verified on the live data:
// Σ share balances = total issuance for every live stableswap pool, and
// Σ position shares + protocol_shares = the snapshot's total shares for all
// omnipool assets (gap 0 to the raw unit).
//
// Custody that this list deliberately does NOT re-attribute: share tokens the
// Omnipool itself holds (a stableswap share listed as an omnipool asset) and
// money-market aToken vault custody appear as their custodial accounts, which
// are tagged — the deep breakdown is the custodian's own LP list, one click
// away. XYK farm principal IS re-attributed (below), because the intervals
// table gives the per-owner split exactly.

// modl + "XYK///LM" — the XYK liquidity-mining pot that holds farm-deposited LP
// share tokens (its balance matches the open farm principal to the raw unit).
const XYK_LM_ACCOUNT = ('0x' + Buffer.from('modlXYK///LM', 'latin1').toString('hex')).padEnd(66, '0')

export interface PoolLpRow {
  rank: number
  account: AccountRef
  shares: string
  // Share-token principal currently deposited in an XYK liquidity-mining farm,
  // attributed to its economic owner. Already included in `shares`.
  farmedShares: string | null
  sharePct: number | null
  valueUsd: number | null
}
export interface PoolLpsResponse {
  poolId: number
  shareToken: AssetRef
  totalShares: string
  tvlUsd: number | null
  total: number
  lps: PoolLpRow[]
}

export interface PoolLpEntry { accountId: string; shares: bigint; farmedShares: bigint }

// Fold direct share-token balances with farm-attributed principal. Attributed
// custody REPLACES the LM pot's balance — never adds to it — so the fold
// conserves the total exactly; any pot remainder the intervals do not cover
// (normally zero, possibly a mid-block race between the balance snapshot and
// the interval rebuild) stays visible on the tagged pot account rather than
// being scaled away or fabricated onto owners.
export function foldPoolLpEntries(
  direct: { accountId: string; balance: bigint }[],
  farmed: { accountId: string; shares: bigint }[],
  potAccountId: string,
  resolve: (id: string) => string = id => id,
): PoolLpEntry[] {
  const byAccount = new Map<string, PoolLpEntry>()
  const entry = (id: string): PoolLpEntry => {
    let e = byAccount.get(id)
    if (!e) { e = { accountId: id, shares: 0n, farmedShares: 0n }; byAccount.set(id, e) }
    return e
  }
  for (const d of direct) entry(resolve(d.accountId)).shares += d.balance
  let farmedTotal = 0n
  for (const f of farmed) farmedTotal += f.shares
  if (farmedTotal > 0n) {
    const pot = byAccount.get(resolve(potAccountId))
    if (pot) pot.shares -= pot.shares < farmedTotal ? pot.shares : farmedTotal
    for (const f of farmed) {
      const e = entry(resolve(f.accountId))
      e.shares += f.shares
      e.farmedShares += f.shares
    }
  }
  return [...byAccount.values()]
    .filter(e => e.shares > 0n)
    .sort((a, b) => (a.shares === b.shares ? (a.accountId < b.accountId ? -1 : 1) : (b.shares > a.shares ? 1 : -1)))
}

// Fraction of `total` that `shares` is, exact to 1e-12 via integer scaling —
// share amounts exceed 2^53, so a float division of the raw values would drift.
const SHARE_FRACTION_SCALE = 10n ** 12n
export function shareFraction(shares: bigint, total: bigint): number | null {
  if (total <= 0n) return null
  return Number((shares * SHARE_FRACTION_SCALE) / total) / 1e12
}

async function loadPoolLpEntries(poolId: number, kind: 'stableswap' | 'xyk'): Promise<PoolLpEntry[]> {
  const [balRes, farmRes] = await Promise.all([
    client.query({
      // Latest-balance aggregate only (the same source the holders page reads):
      // share tokens are plain substrate Tokens balances, and Σ balances equals
      // the pool's total issuance exactly, so there is nothing to top up.
      query: `SELECT account_id, toString(bal) AS balance FROM (
                SELECT account_id, toUInt256OrZero(argMaxMerge(total_state)) AS bal
                FROM price_data.account_asset_latest_balances
                WHERE asset_id = {asset:String} GROUP BY account_id
              ) WHERE bal > 0`,
      query_params: { asset: String(poolId) }, format: 'JSONEachRow',
    }),
    kind === 'xyk'
      ? client.query({
          query: `SELECT account_id, toString(sum(toInt256(principal_shares_raw))) AS shares
                  FROM price_data.xyk_farm_principal_intervals FINAL
                  WHERE lp_asset_id = {id:Int32} AND valid_to_block = 0
                  GROUP BY account_id`,
          query_params: { id: poolId }, format: 'JSONEachRow',
        })
      : null,
  ])
  const direct = (await balRes.json<{ account_id: string; balance: string }>())
    .map(r => ({ accountId: r.account_id, balance: BigInt(r.balance) }))
  const farmed = farmRes
    ? (await farmRes.json<{ account_id: string; shares: string }>())
        .map(r => ({ accountId: r.account_id, shares: BigInt(r.shares) }))
        .filter(f => f.shares > 0n)
    : []
  return foldPoolLpEntries(direct, farmed, XYK_LM_ACCOUNT, resolveDisplayAccountId)
}

// Paginated LP list for a stableswap/XYK pool, ranked by shares. Share % and
// value are fractions of the SAME totalIssuance/tvlUsd the pool page shows, so
// the two surfaces can never disagree. The full ranked fold is cached once per
// pool; pages are deterministic slices of it.
export async function getPoolLps(poolId: number, limit: number, offset: number): Promise<PoolLpsResponse | null> {
  const detail = await getPoolDetail(poolId)
  if (!detail) return null
  const entries = await cachedSwr(`explorer:pool-lps:${poolId}`, 30_000, 300_000, () => loadPoolLpEntries(poolId, detail.kind))
  const totalShares = BigInt(detail.totalIssuance || '0')
  const lps = entries.slice(offset, offset + limit).map((e, i) => {
    const frac = shareFraction(e.shares, totalShares)
    return {
      rank: offset + i + 1,
      account: accountRef(e.accountId),
      shares: e.shares.toString(),
      farmedShares: e.farmedShares > 0n ? e.farmedShares.toString() : null,
      sharePct: frac != null ? frac * 100 : null,
      valueUsd: frac != null && detail.tvlUsd != null ? detail.tvlUsd * frac : null,
    }
  })
  return {
    poolId,
    shareToken: detail.shareToken,
    totalShares: detail.totalIssuance,
    tvlUsd: detail.tvlUsd,
    total: entries.length,
    lps,
  }
}

// One omnipool asset's LP ranking. `account` is null exactly once — the
// protocol's own shares (`protocol_shares`), which have no position NFT.
export interface OmnipoolLpRow {
  rank: number
  account: AccountRef | null
  protocol?: true
  positions: number
  farmedPositions: number
  shares: string
  sharePct: number | null
  amount: string     // current withdrawable asset leg (Σ over the owner's positions)
  hubAmount: string  // current withdrawable H2O leg
  valueUsd: number | null
}
export interface OmnipoolAssetLpsResponse {
  asset: AssetRef
  totalShares: string
  protocolShares: string
  lpCount: number        // distinct LP owners, protocol row excluded
  positionCount: number
  total: number          // pageable rows, protocol row included
  lps: OmnipoolLpRow[]
}

export interface OmnipoolLpPositionInput { accountId: string; shares: bigint; liquidity: bigint; hub: bigint; farmed: boolean }
export interface OmnipoolLpGroup { accountId: string | null; positions: number; farmedPositions: number; shares: bigint; liquidity: bigint; hub: bigint }

// Group one asset's positions by economic owner and rank by shares. The
// protocol's shares participate in the ranking as an accountless row: they are
// real pool ownership (for some assets the largest), so hiding them would make
// the visible shares sum to a fraction nobody could reconcile. Their value is
// the proportional reserve claim — protocol shares carry no position entry
// price, so the NFT withdraw math (and its hub leg) does not apply.
export function groupOmnipoolLps(
  positions: OmnipoolLpPositionInput[],
  protocolShares: bigint,
  reserve: bigint,
  totalShares: bigint,
): OmnipoolLpGroup[] {
  const byAccount = new Map<string, OmnipoolLpGroup>()
  for (const p of positions) {
    let g = byAccount.get(p.accountId)
    if (!g) { g = { accountId: p.accountId, positions: 0, farmedPositions: 0, shares: 0n, liquidity: 0n, hub: 0n }; byAccount.set(p.accountId, g) }
    g.positions += 1
    if (p.farmed) g.farmedPositions += 1
    g.shares += p.shares
    g.liquidity += p.liquidity
    g.hub += p.hub
  }
  const out = [...byAccount.values()]
  if (protocolShares > 0n) {
    out.push({
      accountId: null, positions: 0, farmedPositions: 0, shares: protocolShares,
      liquidity: totalShares > 0n ? (reserve * protocolShares) / totalShares : 0n, hub: 0n,
    })
  }
  return out.sort((a, b) => (a.shares === b.shares
    ? ((a.accountId ?? '') < (b.accountId ?? '') ? -1 : 1)
    : (b.shares > a.shares ? 1 : -1)))
}

// Paginated LP ranking for one omnipool asset. The position reconstruction is
// the exact query the account directory's claim refresher runs (owner-resolved,
// bare/farmed deduplicated), cached once and shared by every asset; per-owner
// value is the position withdraw math the account pages use, so an LP's row
// here and their account page agree.
export async function getOmnipoolAssetLps(assetId: number, limit: number, offset: number): Promise<OmnipoolAssetLpsResponse | null> {
  const [pools, prices, positions] = await Promise.all([
    loadCurrentPools(),
    ensurePrices(),
    cachedSwr('explorer:omnipool-lps:positions', 60_000, 300_000, reconstructAllOmnipoolPositions),
  ])
  const st = pools.omnipool.get(assetId)
  if (!st) return null
  const state = { reserve: st.reserve, hub: st.hub, shares: st.shares }
  const inputs: OmnipoolLpPositionInput[] = positions
    .filter(p => p.dec.assetId === assetId)
    .map(p => {
      const { liquidity, hub } = omnipoolRemoveLiquidity(state, p.dec)
      return { accountId: p.accountId, shares: p.dec.shares, liquidity, hub, farmed: p.venue === 'Omnipool Farm' }
    })
  const groups = groupOmnipoolLps(inputs, st.protocolShares, st.reserve, st.shares)
  const lps = groups.slice(offset, offset + limit).map((g, i) => {
    const frac = shareFraction(g.shares, st.shares)
    const assetUsd = usdOf(prices, assetId, g.liquidity)
    const hubUsd = g.hub > 0n ? usdOf(prices, H2O_ASSET_ID, g.hub) : 0
    return {
      rank: offset + i + 1,
      account: g.accountId != null ? accountRef(g.accountId) : null,
      ...(g.accountId == null ? { protocol: true as const } : {}),
      positions: g.positions,
      farmedPositions: g.farmedPositions,
      shares: g.shares.toString(),
      sharePct: frac != null ? frac * 100 : null,
      amount: g.liquidity.toString(),
      hubAmount: g.hub.toString(),
      // Unknowable legs make the value unknown, never silently smaller.
      valueUsd: assetUsd == null || hubUsd == null ? null : assetUsd + hubUsd,
    }
  })
  return {
    asset: asset(assetId),
    totalShares: st.shares.toString(),
    protocolShares: st.protocolShares.toString(),
    lpCount: groups.filter(g => g.accountId != null).length,
    positionCount: inputs.length,
    total: groups.length,
    lps,
  }
}

// ---------------------------------------------------------------------------
// Concentrated-liquidity (Uniswap v3) pools. State is what the pool's own logs
// imply (uniswapV3Service): balances from mints, swaps and collects; price and
// in-range liquidity from the last Swap/Initialize. An aToken side accrues yield
// the pool never books, so a balance can run slightly under the contract's.
// ---------------------------------------------------------------------------

export interface UniswapV3PositionRow {
  manager: string
  tokenId: string
  owner: AccountRef | null
  tickLower: number
  tickUpper: number
  priceLower: number
  priceUpper: number
  inRange: boolean
  liquidity: string
  amount0: string
  amount1: string
  usd: number | null
  openedBlock: number
  openedAt: string
  lastBlock: number
}
export interface UniswapV3VaultInfo {
  address: string
  account: AccountRef
  createdBlock: number
  createdAt: string
  shares: string
  depositors: number
  deposits: number
  withdrawals: number
  rebalances: number
  total0: string
  total1: string
  tvlUsd: number | null
  fees0: string
  fees1: string
  feesUsd: number | null
  /** 1/feeDivisor of the vault's earned fees goes to the fee recipient (the Treasury). */
  feeDivisor: number | null
  feeSharePct: number | null
  lastRebalanceBlock: number | null
  lastRebalanceAt: string | null
  lastRebalanceTick: number | null
  /** Compounds (fees collected and reinvested by the keeper) — the vault's Compound activity rows. */
  compounds: number
  lastCompoundBlock: number | null
  lastCompoundAt: string | null
  ranges: { tickLower: number; tickUpper: number; priceLower: number; priceUpper: number; liquidity: string; inRange: boolean }[]
}
export interface UniswapV3PoolDetail {
  kind: 'uniswapv3'
  address: string
  account: AccountRef
  name: string
  factory: string
  fee: number
  feeTier: string
  tickSpacing: number
  createdBlock: number
  createdAt: string
  createdExtrinsic: number | null
  token0: AssetRef
  token1: AssetRef
  assets: PoolCompositionEntry[]
  tvlUsd: number | null
  price: { token1PerToken0: number | null; token0PerToken1: number | null; tick: number | null; sqrtPriceX96: string | null }
  /** Liquidity of the ranges straddling the current tick (the pool's L), null before the pool was initialised. */
  liquidity: string | null
  /** The protocol's share of every swap fee: 1/feeProtocol per token side (0 = off). Set by referendum 403 to 1/4. */
  protocolFee: { feeProtocol0: number; feeProtocol1: number; sharePct: number | null }
  swaps: number
  volume: { all0: string; all1: string; allUsd: number | null; day0: string; day1: string; dayUsd: number | null; feesAllUsd: number | null; feesDayUsd: number | null }
  feesCollected: { amount0: string; amount1: string; usd: number | null }
  firstSwapAt: string | null
  lastSwapAt: string | null
  lastSwapBlock: number | null
  positions: UniswapV3PositionRow[]
  vault: UniswapV3VaultInfo | null
  priceHistory: { ts: string; blockHeight: number; price: number }[]
}

function nonNegative(raw: string): bigint {
  try { const v = BigInt(raw); return v > 0n ? v : 0n } catch { return 0n }
}

// A swap's volume is one side of it; the two sides are (near) equal in value, so the
// venue's volume is their mean when both are priced and the priced side otherwise.
function sidedUsd(prices: Map<number, PriceInfo>, asset0: number, raw0: string, asset1: number, raw1: string): number | null {
  const u0 = usdOf(prices, asset0, nonNegative(raw0))
  const u1 = usdOf(prices, asset1, nonNegative(raw1))
  if (u0 != null && u1 != null) return (u0 + u1) / 2
  return u0 ?? u1
}

/** What a v3 pool traded and paid its LPs over its whole life, each swap at its own moment's prices. */
export interface V3PoolLife { volumeUsd: number; lpFeeUsd: number }

/**
 * The hourly volume model's totals for one pool: the figures the pool's volume section
 * states as "all time". Lifetime token amounts at today's prices are not that — a pool
 * whose token fell since reads as having traded less than it did. Null before the
 * model holds the pool.
 */
export async function v3PoolLife(ch: Pick<ClickHouseClient, 'query'>, pool: string): Promise<V3PoolLife | null> {
  const res = await ch.query({
    query: `SELECT toString(sum(volume_usd)) AS v, toString(sum(lp_fee_usd)) AS lp, toString(sum(fills)) AS f
            FROM ${POOL_VOLUME_HOURLY_TABLE}
            WHERE venue = 'uniswapv3' AND pool_key = {pool:String}`,
    query_params: { pool }, format: 'JSONEachRow',
  })
  const [r] = await res.json<{ v: string; lp: string; f: string }>()
  return r && Number(r.f) > 0 ? { volumeUsd: Number(r.v), lpFeeUsd: Number(r.lp) } : null
}

function v3PoolAccount(address: string): AccountRef {
  return accountRef(ethPrefixedAccountId(address) ?? address)
}

async function resolvedV3Pools(registry?: V3Registry): Promise<V3Pool[]> {
  const reg = registry ?? await v3Registry()
  return [...reg.pools.values()].filter(p => p.asset0 != null && p.asset1 != null)
}

/** The /liquidity index rows for every v3 pool whose tokens the registry knows. */
async function uniswapV3IndexEntries(prices: Map<number, PriceInfo>): Promise<PoolListEntry[]> {
  const out: PoolListEntry[] = []
  for (const pool of await resolvedV3Pools()) {
    const stats = await v3PoolStats(pool.address)
    if (!stats) continue
    const { entries: composition, tvlUsd } = buildComposition(prices, [
      { assetId: pool.asset0 as number, raw: nonNegative(stats.balance0) },
      { assetId: pool.asset1 as number, raw: nonNegative(stats.balance1) },
    ])
    out.push({ kind: 'uniswapv3', poolId: null, address: pool.address, name: v3PoolName(pool), tvlUsd, sharePct: null, composition, hasPegs: false })
  }
  return out
}

/** The v3 pools an asset (or its aToken / reserve alias) sits in, as asset-page liquidity sources. */
async function uniswapV3SourcesForAsset(prices: Map<number, PriceInfo>, assetId: number): Promise<AssetLiquiditySource[]> {
  const out: AssetLiquiditySource[] = []
  for (const pool of await resolvedV3Pools()) {
    const idx = pool.asset0 === assetId ? 0 : pool.asset1 === assetId ? 1 : -1
    if (idx === -1) continue
    const stats = await v3PoolStats(pool.address)
    if (!stats) continue
    const { entries, tvlUsd } = buildComposition(prices, [
      { assetId: pool.asset0 as number, raw: nonNegative(stats.balance0) },
      { assetId: pool.asset1 as number, raw: nonNegative(stats.balance1) },
    ])
    out.push({
      kind: 'uniswapv3', poolId: null, address: pool.address, name: v3PoolName(pool), tvlUsd,
      assetAmount: entries[idx].amount, assetUsd: entries[idx].usd, assetSharePct: entries[idx].sharePct,
      composition: entries, hasPegs: false,
    })
  }
  return out
}

/** Token ids and fee per v3 pool, for surfaces that key volumes by pool address (the public API). */
export async function uniswapV3PoolMeta(): Promise<Map<string, { token0: number | null; token1: number | null; fee: number }>> {
  const reg = await v3Registry()
  return new Map([...reg.pools.values()].map(p => [p.address, { token0: p.asset0, token1: p.asset1, fee: p.fee }]))
}

export async function getUniswapV3PoolDetail(address: string): Promise<UniswapV3PoolDetail | null> {
  const addr = address.toLowerCase()
  return cachedSwr(`explorer:v3-pool:${addr}`, 30_000, 300_000, async () => {
    const registry = await v3Registry()
    const pool = registry.pools.get(addr)
    if (!pool || pool.asset0 == null || pool.asset1 == null) return null
    const [prices, stats, positions, points, life] = await Promise.all([
      ensurePrices(), v3PoolStats(pool.address), v3ManagerPositions(registry, pool.address), v3PricePoints(pool.address),
      v3PoolLife(client, pool.address).catch(() => null),
    ])
    if (!stats) return null
    const a0 = asset(pool.asset0), a1 = asset(pool.asset1)
    const priceOfSqrt = (sqrt: string | null) => sqrt && sqrt !== '0' ? sqrtPriceX96ToPrice(BigInt(sqrt), a0.decimals, a1.decimals) : null
    const tickPrice = (tick: number) => tickToPrice(tick, a0.decimals, a1.decimals)
    const p10 = priceOfSqrt(stats.lastSqrtPriceX96)
    const tick = stats.lastTick
    const { entries, tvlUsd } = buildComposition(prices, [
      { assetId: pool.asset0, raw: nonNegative(stats.balance0) },
      { assetId: pool.asset1, raw: nonNegative(stats.balance1) },
    ])
    const allUsd = life?.volumeUsd ?? sidedUsd(prices, pool.asset0, stats.volume0, pool.asset1, stats.volume1)
    const dayUsd = sidedUsd(prices, pool.asset0, stats.volume24h0, pool.asset1, stats.volume24h1)
    const feeRate = pool.fee / 1_000_000
    // Uniswap semantics: feeProtocol n means 1/n of the swap fee goes to the protocol,
    // the rest to LPs; the two token sides can differ, the share shown is the mean.
    const protoShare = [stats.feeProtocol0, stats.feeProtocol1].map(n => (n > 0 ? 1 / n : 0))
    const protocolSharePct = protoShare.some(x => x > 0) ? ((protoShare[0] + protoShare[1]) / 2) * 100 : null
    const lpShare = 1 - (protoShare[0] + protoShare[1]) / 2
    const feesCollectedUsd = (() => {
      const u0 = usdOf(prices, pool.asset0 as number, nonNegative(stats.fees0))
      const u1 = usdOf(prices, pool.asset1 as number, nonNegative(stats.fees1))
      return u0 == null && u1 == null ? null : (u0 ?? 0) + (u1 ?? 0)
    })()
    const positionRows: UniswapV3PositionRow[] = positions.map(pos => {
      const u0 = usdOf(prices, pool.asset0 as number, nonNegative(pos.amount0))
      const u1 = usdOf(prices, pool.asset1 as number, nonNegative(pos.amount1))
      return {
        manager: pos.manager, tokenId: pos.tokenId, owner: pos.owner ? v3PoolAccount(pos.owner) : null,
        tickLower: pos.tickLower, tickUpper: pos.tickUpper, priceLower: tickPrice(pos.tickLower), priceUpper: tickPrice(pos.tickUpper),
        inRange: tick != null && pos.tickLower <= tick && tick < pos.tickUpper,
        liquidity: pos.liquidity, amount0: nonNegative(pos.amount0).toString(), amount1: nonNegative(pos.amount1).toString(),
        usd: u0 == null && u1 == null ? null : (u0 ?? 0) + (u1 ?? 0),
        openedBlock: pos.openedBlock, openedAt: pos.openedAt, lastBlock: pos.lastBlock,
      }
    })
    let vault: UniswapV3VaultInfo | null = null
    if (pool.vault) {
      const vs = await v3VaultStats(pool.vault)
      if (vs) {
        const u0 = usdOf(prices, pool.asset0, nonNegative(vs.total0))
        const u1 = usdOf(prices, pool.asset1, nonNegative(vs.total1))
        const f0 = usdOf(prices, pool.asset0, nonNegative(vs.fees0))
        const f1 = usdOf(prices, pool.asset1, nonNegative(vs.fees1))
        vault = {
          address: pool.vault.address, account: v3PoolAccount(pool.vault.address), createdBlock: pool.vault.createdBlock, createdAt: pool.vault.createdAt,
          shares: vs.shares, depositors: vs.depositors, deposits: vs.deposits, withdrawals: vs.withdrawals, rebalances: vs.rebalances,
          total0: nonNegative(vs.total0).toString(), total1: nonNegative(vs.total1).toString(),
          tvlUsd: u0 == null && u1 == null ? null : (u0 ?? 0) + (u1 ?? 0),
          fees0: vs.fees0, fees1: vs.fees1, feesUsd: f0 == null && f1 == null ? null : (f0 ?? 0) + (f1 ?? 0),
          feeDivisor: vs.feeDivisor, feeSharePct: vs.feeDivisor ? 100 / vs.feeDivisor : null,
          lastRebalanceBlock: vs.lastRebalanceBlock, lastRebalanceAt: vs.lastRebalanceAt, lastRebalanceTick: vs.lastRebalanceTick,
          compounds: vs.compounds, lastCompoundBlock: vs.lastCompoundBlock, lastCompoundAt: vs.lastCompoundAt,
          ranges: vs.ranges.map(r => ({
            ...r, priceLower: tickPrice(r.tickLower), priceUpper: tickPrice(r.tickUpper),
            inRange: tick != null && r.tickLower <= tick && tick < r.tickUpper,
          })),
        }
      }
    }
    return {
      kind: 'uniswapv3', address: pool.address, account: v3PoolAccount(pool.address), name: v3PoolName(pool), factory: pool.factory,
      fee: pool.fee, feeTier: feeTierLabel(pool.fee), tickSpacing: pool.tickSpacing,
      createdBlock: pool.createdBlock, createdAt: pool.createdAt, createdExtrinsic: pool.createdExtrinsic,
      token0: a0, token1: a1, assets: entries, tvlUsd,
      price: { token1PerToken0: p10, token0PerToken1: p10 != null && p10 > 0 ? 1 / p10 : null, tick, sqrtPriceX96: stats.lastSqrtPriceX96 },
      liquidity: stats.inRangeLiquidity, swaps: stats.swapCount,
      protocolFee: { feeProtocol0: stats.feeProtocol0, feeProtocol1: stats.feeProtocol1, sharePct: protocolSharePct },
      volume: {
        all0: stats.volume0, all1: stats.volume1, allUsd, day0: stats.volume24h0, day1: stats.volume24h1, dayUsd,
        feesAllUsd: life?.lpFeeUsd ?? (allUsd != null ? allUsd * feeRate * lpShare : null), feesDayUsd: dayUsd != null ? dayUsd * feeRate * lpShare : null,
      },
      feesCollected: { amount0: stats.fees0, amount1: stats.fees1, usd: feesCollectedUsd },
      firstSwapAt: stats.firstSwapAt, lastSwapAt: stats.lastSwapAt, lastSwapBlock: stats.lastSwapBlock,
      positions: positionRows, vault,
      priceHistory: points.map(pt => ({ ts: pt.ts, blockHeight: pt.blockHeight, price: priceOfSqrt(pt.sqrtPriceX96) ?? 0 })).filter(pt => pt.price > 0),
    }
  })
}

export interface UniswapV3PoolLpRow {
  rank: number
  account: AccountRef
  /** How the liquidity is held: shares of the pool's vault, or positions through the manager. */
  via: 'vault' | 'position'
  amount0: string
  amount1: string
  /** Vault shares held (via 'vault') or the summed position liquidity (via 'position'). */
  shares: string
  valueUsd: number | null
  /** Share of every listed LP's value; null while the pool is unpriced. */
  sharePct: number | null
}
export interface UniswapV3PoolLpsResponse { token0: AssetRef; token1: AssetRef; total: number; totalUsd: number | null; lps: UniswapV3PoolLpRow[] }

/**
 * Who provides a v3 pool's liquidity: the vault's shareholders (from its ERC-20 share
 * Transfers, redeemed pro-rata over v3VaultTotals — the account pages' own math) and
 * the owners of positions opened through the manager (the pool page's position list),
 * one row per account and way of holding, largest value first.
 */
export async function getUniswapV3PoolLps(address: string, limit: number, offset: number): Promise<UniswapV3PoolLpsResponse | null> {
  const addr = address.toLowerCase()
  const all = await cachedSwr(`explorer:v3-pool-lps:${addr}`, 30_000, 300_000, async () => {
    const registry = await v3Registry()
    const pool = registry.pools.get(addr)
    if (!pool || pool.asset0 == null || pool.asset1 == null) return null
    const asset0 = pool.asset0, asset1 = pool.asset1
    const vault = pool.vault?.address ?? null
    const [prices, positions, holderRows, totals] = await Promise.all([
      ensurePrices(),
      v3ManagerPositions(registry, pool.address),
      vault ? client.query({
        query: `-- explorer:v3-vault-holders
          SELECT holder, toString(sum(delta)) AS shares FROM (
            SELECT counterparty AS holder, toInt256(liquidity) AS delta FROM price_data.uniswap_v3_events FINAL
            WHERE kind = 'vault' AND event_name = 'Transfer' AND contract_address = {v:String}
            UNION ALL
            SELECT actor AS holder, -toInt256(liquidity) AS delta FROM price_data.uniswap_v3_events FINAL
            WHERE kind = 'vault' AND event_name = 'Transfer' AND contract_address = {v:String}
          ) WHERE holder != '0x0000000000000000000000000000000000000000'
          GROUP BY holder HAVING sum(delta) > 0`,
        query_params: { v: vault }, format: 'JSONEachRow',
      }).then(r => r.json<{ holder: string; shares: string }>()) : Promise.resolve([]),
      vault ? v3VaultTotals(client, [vault]) : Promise.resolve(new Map()),
    ])
    const usd = (a0: bigint, a1: bigint): number | null => {
      const u0 = usdOf(prices, asset0, a0), u1 = usdOf(prices, asset1, a1)
      return u0 == null && u1 == null ? null : (u0 ?? 0) + (u1 ?? 0)
    }
    const rows: Omit<UniswapV3PoolLpRow, 'rank' | 'sharePct'>[] = []
    const t = vault ? totals.get(vault) : undefined
    for (const h of holderRows) {
      const shares = BigInt(h.shares)
      const legs = t ? vaultShareLegs(shares, t.shares, t.total0, t.total1) : { amount0: 0n, amount1: 0n }
      rows.push({ account: v3PoolAccount(h.holder), via: 'vault', amount0: legs.amount0.toString(), amount1: legs.amount1.toString(), shares: h.shares, valueUsd: t ? usd(legs.amount0, legs.amount1) : null })
    }
    const byOwner = new Map<string, { a0: bigint; a1: bigint; liq: bigint }>()
    for (const p of positions) {
      if (!p.owner) continue
      const cur = byOwner.get(p.owner) ?? { a0: 0n, a1: 0n, liq: 0n }
      byOwner.set(p.owner, { a0: cur.a0 + nonNegative(p.amount0), a1: cur.a1 + nonNegative(p.amount1), liq: cur.liq + BigInt(p.liquidity) })
    }
    for (const [owner, v] of byOwner) {
      rows.push({ account: v3PoolAccount(owner), via: 'position', amount0: v.a0.toString(), amount1: v.a1.toString(), shares: v.liq.toString(), valueUsd: usd(v.a0, v.a1) })
    }
    rows.sort((a, b) => (b.valueUsd ?? -1) - (a.valueUsd ?? -1) || Number(BigInt(b.shares) - BigInt(a.shares) > 0n) - Number(BigInt(b.shares) - BigInt(a.shares) < 0n))
    const totalUsd = rows.some(r => r.valueUsd != null) ? rows.reduce((s, r) => s + (r.valueUsd ?? 0), 0) : null
    return {
      token0: asset(asset0), token1: asset(asset1), total: rows.length, totalUsd,
      lps: rows.map((r, i) => ({ ...r, rank: i + 1, sharePct: totalUsd && r.valueUsd != null ? (r.valueUsd / totalUsd) * 100 : null })),
    }
  })
  if (!all) return null
  return { ...all, lps: all.lps.slice(offset, offset + limit) }
}

/** The tokens and decimals the history builder needs for a v3 pool, or null for an unknown / unresolved pool. */
export async function uniswapV3HistoryPool(address: string): Promise<(V3HistoryPool & { vault: string | null; tickSpacing: number }) | null> {
  const registry = await v3Registry()
  const pool = registry.pools.get(address.toLowerCase())
  if (!pool || pool.asset0 == null || pool.asset1 == null) return null
  return {
    address: pool.address, asset0: pool.asset0, asset1: pool.asset1,
    decimals0: asset(pool.asset0).decimals, decimals1: asset(pool.asset1).decimals, fee: pool.fee,
    vault: pool.vault?.address ?? null, tickSpacing: pool.tickSpacing,
  }
}

export type V3RangeOwnerKind = 'vault' | 'manager' | 'direct'
export interface UniswapV3PoolLiquidityResponse extends Omit<V3PoolLiquidity, 'ranges'> {
  token0: AssetRef
  token1: AssetRef
  fee: number
  tickSpacing: number
  /** Open positions by owner and range, deepest first; `ownerKind` says whether the owner is a Gamma vault, the position manager (the NFT holders' positions) or a contract minting for itself. */
  ranges: (V3PoolLiquidity['ranges'][number] & { ownerKind: V3RangeOwnerKind })[]
}

/**
 * The pool's liquidity distribution now — the tick table and segments the Hydration
 * UI's "Liquidity distribution" chart draws, and the open ranges behind them. Served
 * to the explorer's pool page and to /v1/pools/uniswapv3/{pool}/liquidity alike.
 */
export async function getUniswapV3PoolLiquidity(address: string): Promise<UniswapV3PoolLiquidityResponse | null> {
  const pool = await uniswapV3HistoryPool(address)
  if (!pool) return null
  return cachedSwr(`explorer:v3-liquidity:${pool.address}`, 30_000, 300_000, async () => {
    const [dist, registry] = await Promise.all([v3PoolLiquidity(client, pool), v3Registry()])
    const kindOf = (owner: string): V3RangeOwnerKind => {
      const o = owner.toLowerCase()
      if (registry.vaults.has(o)) return 'vault'
      if (registry.managers.has(o)) return 'manager'
      return 'direct'
    }
    return {
      ...dist, token0: asset(pool.asset0), token1: asset(pool.asset1), fee: pool.fee, tickSpacing: pool.tickSpacing,
      ranges: dist.ranges.map(r => ({ ...r, ownerKind: kindOf(r.owner) })),
    }
  })
}

export interface UniswapV3PoolHistoryResponse extends V3History {
  token0: AssetRef
  token1: AssetRef
  fee: number
  /** The vault's live tick ranges as prices, so the chart can draw where its liquidity sits. */
  vaultRanges: { priceLower: number; priceUpper: number; liquidity: string }[]
}

/**
 * The pool page's series: the whole life at the coarsest ladder grain that fits the
 * point budget, or a zoomed window on the finest grain that does — down to the swaps
 * themselves. Windowed reads are keyed on their bounds; the full view is SWR-cached
 * like every other pool history.
 */
export async function getUniswapV3PoolHistory(address: string, win?: { fromSec: number; toSec: number }, points = 180): Promise<UniswapV3PoolHistoryResponse | null> {
  const pool = await uniswapV3HistoryPool(address)
  if (!pool) return null
  const key = `explorer:v3-history:${pool.address}:${points}${win ? `:w:${win.fromSec}-${win.toSec}` : ''}`
  return cachedSwr(key, win ? 30_000 : 60_000, win ? 60_000 : 600_000, async () => {
    const [history, detail] = await Promise.all([
      v3PoolHistory(client, pool, win ? { fromSec: win.fromSec, toSec: win.toSec, points } : { points }),
      getUniswapV3PoolDetail(pool.address),
    ])
    return {
      ...history, token0: asset(pool.asset0), token1: asset(pool.asset1), fee: pool.fee,
      vaultRanges: (detail?.vault?.ranges ?? []).map(r => ({ priceLower: r.priceLower, priceUpper: r.priceUpper, liquidity: r.liquidity })),
    }
  })
}

// ── Bounded state snapshots ───────────────────────────────────────────────────
//
// `/explorer/pool/:poolId/snapshots`: a pool's state as EXACT observations —
// raw integer reserves per asset, peg rationals, share issuance, amplification
// and fee — each stamped with the block it was read at (height, hash, time),
// over a bounded window at a declared resolution. The pool page's daily
// `history` is the same source scaled and carried forward for a chart; this is
// the series a simulation calibrates on. The rules of the shape (stride,
// coverage, alignment, the sentences every response carries) live in
// poolSnapshots.ts; this half only asks the database.
//
// Sources, every one bounded by the pool's own rows: the 600-block grid tables
// (stableswap_pool_state_history by pool_id, xyk_pool_reserve_history by pool
// account) for `grid`/`hour`/`day`, and raw_block_snapshots itself for `block`
// — the indexer stores EVERY block's payload, so an exact replay is a bounded
// read over a short height range (MAX_EXACT_BLOCKS) rather than an RPC. Hashes
// come from raw_block_snapshots by height. A response is cached per resolved
// block window under the bucketed-history finality rule (windowedHistoryTtlMs):
// a window the head is an hour past cannot change short of a backfill.

interface SnapshotLife { first: number; last: number; first_t: number; last_t: number; assetIds: number[] }
interface GridEdge { block: number; t: number }

/** Where a pool's grid rows live, as the two predicates every bounded read here starts with. */
type GridSource =
  | { kind: 'stableswap'; poolId: number }
  | { kind: 'xyk'; account: string; createdBlock: number }

function gridTable(src: GridSource): { table: string; where: string; params: Record<string, unknown> } {
  return src.kind === 'stableswap'
    ? { table: 'price_data.stableswap_pool_state_history', where: 'pool_id = {pid:UInt32}', params: { pid: src.poolId } }
    : { table: 'price_data.xyk_pool_reserve_history', where: 'pool_account = {acc:String} AND block_height >= {created:UInt32}', params: { acc: src.account, created: src.createdBlock } }
}

/** The pool's first and last grid observation, or null when it was never sampled. */
async function gridLife(src: GridSource): Promise<SnapshotLife | null> {
  const g = gridTable(src)
  const res = await client.query({
    query: `-- pool-snapshots:life
            SELECT min(block_height) AS first, max(block_height) AS last,
                   toUnixTimestamp(min(block_timestamp)) AS first_t, toUnixTimestamp(max(block_timestamp)) AS last_t,
                   ${src.kind === 'stableswap' ? 'argMax(asset_ids, block_height)' : '[argMax(asset_a, block_height), argMax(asset_b, block_height)]'} AS ids
            FROM ${g.table} WHERE ${g.where} HAVING count() > 0`,
    query_params: g.params, format: 'JSONEachRow',
  })
  const row = (await res.json<{ first: number; last: number; first_t: number; last_t: number; ids: number[] }>())[0]
  return row ? { first: Number(row.first), last: Number(row.last), first_t: Number(row.first_t), last_t: Number(row.last_t), assetIds: row.ids.map(Number) } : null
}

/**
 * The first grid observation at or after a bound, or the last at or before one.
 * A time bound resolves to the nearest observation inside it, which is what a
 * window given in seconds can mean on a table keyed by height.
 */
async function gridEdge(src: GridSource, side: 'first' | 'last', bound: { block?: number; ts?: number }): Promise<GridEdge | null> {
  const g = gridTable(src)
  const agg = side === 'first' ? 'min' : 'max'
  const cmp = side === 'first' ? '>=' : '<='
  const cond = bound.block != null ? `block_height ${cmp} {edge:UInt32}` : `block_timestamp ${cmp} toDateTime({edge:UInt32})`
  const res = await client.query({
    query: `-- pool-snapshots:edge
            SELECT ${agg}(block_height) AS block, toUnixTimestamp(${agg}(block_timestamp)) AS t
            FROM ${g.table} WHERE ${g.where} AND ${cond} HAVING count() > 0`,
    query_params: { ...g.params, edge: bound.block ?? bound.ts }, format: 'JSONEachRow',
  })
  const row = (await res.json<GridEdge>())[0]
  return row ? { block: Number(row.block), t: Number(row.t) } : null
}

/** One observation before it is laid out under the header's asset columns. */
interface Observation {
  block: number
  time: string
  t: number
  specVersion: number | null
  assetIds: number[]
  reserves: string[]
  pegs: { num: bigint; den: bigint }[] | null
  issuance: string | null
  amplification: number | null
  ramp: PoolSnapshotPoint['amplificationRamp']
  feePermill: number | null
}

interface SsGridRow {
  block_height: number; block_timestamp: string; t: number; asset_ids: number[]; reserves_raw: string[]
  amplification: number; initial_amplification: number; final_amplification: number; initial_block: number; final_block: number
  fee_permill: number; total_issuance_raw: string; peg_num: string[]; peg_den: string[]; spec_version: number
}
interface XykGridRow { block_height: number; block_timestamp: string; t: number; asset_a: number; asset_b: number; reserve_a_raw: string; reserve_b_raw: string }

function stableswapObservation(s: {
  block: number; time: string; t: number; specVersion: number | null; assetIds: number[]; reserves: string[]
  amplification: number; initialAmplification: number; finalAmplification: number; initialBlock: number; finalBlock: number
  feePermill: number; totalIssuance: string; pegs: { num: bigint; den: bigint }[] | null
}): Observation {
  const ramping = s.initialAmplification !== s.finalAmplification
  return {
    block: s.block, time: s.time, t: s.t, specVersion: s.specVersion,
    assetIds: s.assetIds, reserves: s.reserves,
    pegs: s.pegs,
    issuance: s.totalIssuance,
    amplification: s.amplification,
    ramp: ramping ? { initial: s.initialAmplification, final: s.finalAmplification, initialBlock: s.initialBlock, finalBlock: s.finalBlock } : null,
    feePermill: s.feePermill,
  }
}

const SS_GRID_COLUMNS = `block_height, toString(block_timestamp) AS block_timestamp, toUnixTimestamp(block_timestamp) AS t,
  asset_ids, reserves_raw, amplification, initial_amplification, final_amplification, initial_block, final_block,
  fee_permill, total_issuance_raw, peg_num, peg_den, spec_version`
const XYK_GRID_COLUMNS = `block_height, toString(block_timestamp) AS block_timestamp, toUnixTimestamp(block_timestamp) AS t,
  asset_a, asset_b, reserve_a_raw, reserve_b_raw`

/**
 * The grid observations of a window: every `step`-th grid block, or the last
 * observation of each calendar bucket. `FINAL` is bounded by the pool predicate
 * on the sort key; it is what makes a replayed grid row appear once.
 */
async function gridObservations(src: GridSource, fromBlock: number, toBlock: number, sel: { step: number } | { bucket: 'hour' | 'day' }, n: number): Promise<Observation[]> {
  const g = gridTable(src)
  const selection = 'step' in sel
    ? `block_height % {step:UInt32} = 0`
    : `block_height IN (SELECT max(block_height) FROM ${g.table} WHERE ${g.where} AND block_height BETWEEN {f:UInt32} AND {t:UInt32}
                        GROUP BY toStartOfInterval(block_timestamp, INTERVAL 1 ${sel.bucket === 'day' ? 'DAY' : 'HOUR'}))`
  const res = await client.query({
    query: `-- pool-snapshots:points
            SELECT ${src.kind === 'stableswap' ? SS_GRID_COLUMNS : XYK_GRID_COLUMNS}
            FROM ${g.table} FINAL
            WHERE ${g.where} AND block_height BETWEEN {f:UInt32} AND {t:UInt32} AND ${selection}
            ORDER BY block_height LIMIT {n:UInt32}`,
    query_params: { ...g.params, f: fromBlock, t: toBlock, step: 'step' in sel ? sel.step : 0, n },
    format: 'JSONEachRow',
  })
  if (src.kind === 'stableswap') {
    return (await res.json<SsGridRow>()).map(r => stableswapObservation({
      block: Number(r.block_height), time: r.block_timestamp, t: Number(r.t), specVersion: Number(r.spec_version) || null,
      assetIds: r.asset_ids.map(Number), reserves: r.reserves_raw,
      amplification: Number(r.amplification), initialAmplification: Number(r.initial_amplification), finalAmplification: Number(r.final_amplification),
      initialBlock: Number(r.initial_block), finalBlock: Number(r.final_block),
      feePermill: Number(r.fee_permill), totalIssuance: r.total_issuance_raw,
      pegs: r.peg_num.length === r.asset_ids.length && r.peg_num.length > 0 ? r.peg_num.map((num, i) => ({ num: BigInt(num), den: BigInt(r.peg_den[i]) })) : null,
    }))
  }
  return (await res.json<XykGridRow>()).map(r => ({
    block: Number(r.block_height), time: r.block_timestamp, t: Number(r.t), specVersion: null,
    assetIds: [Number(r.asset_a), Number(r.asset_b)], reserves: [r.reserve_a_raw, r.reserve_b_raw],
    pegs: null, issuance: null, amplification: null, ramp: null, feePermill: XYK_FEE_PERMILL,
  }))
}

/**
 * The exact replay: one observation per block, decoded from each block's own
 * snapshot payload. The pool's entry is parsed by the same reader the current-
 * state surfaces use (parseStableswapPools), so an exact point and the live
 * page can never read one payload two ways. A block whose payload lacks the
 * pool yields no observation — the coverage names it.
 */
async function exactObservations(src: GridSource, fromBlock: number, toBlock: number): Promise<{ observations: Observation[]; hashes: Map<number, string | null> }> {
  const family = src.kind === 'stableswap' ? 'stableswap' : 'xyk'
  const res = await client.query({
    query: `-- pool-snapshots:exact
            SELECT block_height, argMax(block_hash, ingested_at) AS hash,
                   toString(max(block_timestamp)) AS time, toUnixTimestamp(max(block_timestamp)) AS t,
                   max(spec_version) AS spec,
                   argMax(JSONExtractRaw(payload_json, '${family}'), ingested_at) AS section
            FROM price_data.raw_block_snapshots
            WHERE block_height BETWEEN {f:UInt32} AND {t:UInt32}
            GROUP BY block_height ORDER BY block_height`,
    query_params: { f: fromBlock, t: toBlock }, format: 'JSONEachRow',
  })
  const observations: Observation[] = []
  const hashes = new Map<number, string | null>()
  for (const r of await res.json<{ block_height: number; hash: string; time: string; t: number; spec: number; section: string }>()) {
    const block = Number(r.block_height)
    hashes.set(block, r.hash || null)
    const section = safeJson(r.section)
    if (src.kind === 'stableswap') {
      const pool = parseStableswapPools(section).find(p => p.poolId === src.poolId)
      if (!pool) continue
      observations.push(stableswapObservation({
        block, time: r.time, t: Number(r.t), specVersion: Number(r.spec) || null,
        assetIds: pool.assetIds, reserves: pool.reserves.map(x => x.toString()),
        amplification: pool.amplification, initialAmplification: pool.initialAmplification, finalAmplification: pool.finalAmplification,
        initialBlock: pool.initialBlock, finalBlock: pool.finalBlock,
        feePermill: pool.feePermill, totalIssuance: pool.totalIssuance.toString(), pegs: pool.pegs,
      }))
    } else {
      const pools = (section as { pools?: SnapshotXykPool[] } | null)?.pools
      const pool = Array.isArray(pools) ? pools.find(p => p.pool_account === src.account) : undefined
      if (!pool || pool.asset_a == null || pool.asset_b == null) continue
      observations.push({
        block, time: r.time, t: Number(r.t), specVersion: Number(r.spec) || null,
        assetIds: [Number(pool.asset_a), Number(pool.asset_b)], reserves: [String(pool.reserve_a), String(pool.reserve_b)],
        pegs: null, issuance: null, amplification: null, ramp: null, feePermill: XYK_FEE_PERMILL,
      })
    }
  }
  return { observations, hashes }
}

/** Block hashes by height, from the snapshot rows themselves. */
async function snapshotHashes(blocks: number[]): Promise<Map<number, string | null>> {
  const out = new Map<number, string | null>()
  if (!blocks.length) return out
  const res = await client.query({
    query: `-- pool-snapshots:hashes
            SELECT block_height, argMax(block_hash, ingested_at) AS block_hash
            FROM price_data.raw_block_snapshots WHERE block_height IN {blocks:Array(UInt32)} GROUP BY block_height`,
    query_params: { blocks }, format: 'JSONEachRow',
  })
  for (const r of await res.json<{ block_height: number; block_hash: string }>()) out.set(Number(r.block_height), r.block_hash || null)
  return out
}

/**
 * XYK LP supply standing at each observation's block: the last supply change at
 * or before it. Block-exact, because the supply moves only on liquidity events
 * and xyk_lp_total_shares_history records every one.
 */
async function xykIssuanceAt(lpAssetId: number, observations: Observation[]): Promise<void> {
  if (!observations.length) return
  const res = await client.query({
    query: `-- pool-snapshots:xyk-issuance
            SELECT block_height, total_shares_raw FROM price_data.xyk_lp_total_shares_history
            WHERE lp_asset_id = {id:Int32} AND block_height <= {t:UInt32} ORDER BY block_height`,
    query_params: { id: lpAssetId, t: observations[observations.length - 1].block }, format: 'JSONEachRow',
  })
  const changes = (await res.json<{ block_height: number; total_shares_raw: string }>()).map(r => ({ block: Number(r.block_height), total: r.total_shares_raw }))
  let i = 0
  let standing: string | null = null
  for (const o of observations) {
    while (i < changes.length && changes[i].block <= o.block) { standing = changes[i].total; i += 1 }
    o.issuance = standing
  }
}

function layOut(observations: Observation[], assets: number[], hashes: Map<number, string | null>, bucket?: 'hour' | 'day'): PoolSnapshotPoint[] {
  return observations.map(o => ({
    block: o.block,
    hash: hashes.get(o.block) ?? null,
    time: o.time,
    t: o.t,
    ...(bucket ? { bucket: bucketKeyOf(bucket, o.t) } : {}),
    reserves: alignToAssets(assets, o.assetIds, o.reserves),
    pegs: o.pegs ? alignToAssets(assets, o.assetIds, o.pegs.map(p => ({ num: p.num.toString(), den: p.den.toString(), price: pegPrice(p.num, p.den) }))) : null,
    issuance: o.issuance,
    amplification: o.amplification,
    amplificationRamp: o.ramp,
    feePermill: o.feePermill,
    specVersion: o.specVersion,
  }))
}

/**
 * A pool's state observations over a bounded window. Null when no stableswap or
 * XYK pool carries the share-token id. The request's own consistency
 * (snapshotRequestProblem) is the route's to check before calling.
 */
export async function getPoolSnapshots(poolId: number, req: SnapshotRequest): Promise<PoolSnapshotsResponse | null> {
  const ssLife = await gridLife({ kind: 'stableswap', poolId })
  let src: GridSource
  let life: SnapshotLife | null
  let identity: { kind: 'stableswap' | 'xyk'; name: string; account: AccountRef; assetIds: number[] }
  if (ssLife) {
    src = { kind: 'stableswap', poolId }
    life = ssLife
    identity = { kind: 'stableswap', name: asset(poolId).symbol, account: accountRef(stableswapPoolAccount(poolId)), assetIds: ssLife.assetIds }
  } else {
    const regRes = await client.query({
      query: `-- pool-snapshots:xyk-registry
              SELECT pool_account, asset_a, asset_b, created_block FROM price_data.xyk_pool_registry FINAL WHERE lp_asset_id = {id:Int32} LIMIT 1`,
      query_params: { id: poolId }, format: 'JSONEachRow',
    })
    const reg = (await regRes.json<{ pool_account: string; asset_a: number; asset_b: number; created_block: number }>())[0]
    if (!reg) return null
    src = { kind: 'xyk', account: reg.pool_account, createdBlock: Number(reg.created_block) }
    life = await gridLife(src)
    identity = { kind: 'xyk', name: xykName(Number(reg.asset_a), Number(reg.asset_b)), account: accountRef(reg.pool_account), assetIds: [Number(reg.asset_a), Number(reg.asset_b)] }
  }

  const limit = Math.max(1, req.limit)
  const resolution = req.resolution
  const semanticsFor = (assetIds: number[], stepBlocks: number | null) =>
    snapshotSemantics(identity.kind, resolution, stepBlocks, assetIds.filter(isMoneyMarketAToken).map(asset))
  const empty = (fromBlock: number, toBlock: number, stepBlocks: number | null): PoolSnapshotsResponse => ({
    kind: identity.kind, poolId, name: identity.name, shareToken: asset(poolId), account: identity.account,
    assets: identity.assetIds.map(asset),
    window: { fromBlock, toBlock },
    resolution: resolutionDescriptor(resolution, stepBlocks),
    semantics: semanticsFor(identity.assetIds, stepBlocks),
    coverage: { firstObservedBlock: life?.first ?? null, lastObservedBlock: life?.last ?? null, expected: 0, returned: 0, missingCount: 0, missing: [], remaining: 0, truncated: false, nextFromBlock: null },
    points: [],
  })

  /* --- the exact replay: every block of a short height range --- */
  if (resolution === 'block') {
    const head = (await loadCurrentPools()).blockHeight
    const cap = Math.min(limit, MAX_EXACT_BLOCKS)
    const toRequested = Math.min(req.toBlock ?? head, head)
    const fromBlock = Math.max(0, req.fromBlock ?? (toRequested - cap + 1))
    if (fromBlock > toRequested) return empty(fromBlock, toRequested, 1)
    const toBlock = Math.min(toRequested, fromBlock + cap - 1)
    const key = `explorer:pool-snapshots:${poolId}:block:${fromBlock}-${toBlock}`
    return cached(key, await windowedHistoryTtlMs(toBlock), async () => {
      const { observations, hashes } = await exactObservations(src, fromBlock, toBlock)
      if (src.kind === 'xyk') await xykIssuanceAt(poolId, observations)
      const assets = observations.length ? headerAssetIds(observations) : identity.assetIds
      const points = layOut(observations, assets, hashes)
      const slots = gridSlots(fromBlock, toBlock, 1)
      const { missingCount, missing } = missingSlots(slots, points.map(p => p.block))
      const truncated = toBlock < toRequested
      return {
        ...empty(fromBlock, toBlock, 1),
        assets: assets.map(asset),
        semantics: semanticsFor(assets, 1),
        window: { fromBlock, toBlock },
        coverage: {
          firstObservedBlock: life?.first ?? null, lastObservedBlock: life?.last ?? null,
          expected: slots.length, returned: points.length, missingCount, missing,
          remaining: truncated ? toRequested - toBlock : 0,
          truncated, nextFromBlock: truncated ? toBlock + 1 : null,
        },
        points,
      }
    })
  }

  /* --- the grid: every Nth sampled block, or one observation per calendar bucket --- */
  const gridStride = resolution === 'grid' ? (req.stepBlocks != null ? normalizeStride(req.stepBlocks) : SNAPSHOT_GRID_BLOCKS) : null
  if (!life) return empty(req.fromBlock ?? 0, req.toBlock ?? 0, gridStride)
  const last = req.toBlock != null
    ? (req.toBlock >= life.last ? { block: life.last, t: life.last_t } : await gridEdge(src, 'last', { block: req.toBlock }))
    : req.toTs != null ? await gridEdge(src, 'last', { ts: req.toTs }) : { block: life.last, t: life.last_t }
  if (!last) return empty(req.fromBlock ?? life.first, req.toBlock ?? life.first, gridStride)
  const toBlock = last.block
  let fromBlock: number
  let stride: number | null = null
  if (resolution === 'grid') {
    // The window's stride is fixed before its lower bound is defaulted, because
    // the default IS "the newest `limit` points at that stride".
    const requestedStride = req.stepBlocks != null ? normalizeStride(req.stepBlocks) : null
    if (req.fromBlock != null) fromBlock = Math.max(req.fromBlock, life.first)
    else if (req.fromTs != null) fromBlock = (await gridEdge(src, 'first', { ts: req.fromTs }))?.block ?? toBlock + 1
    else fromBlock = Math.max(life.first, toBlock - (limit - 1) * (requestedStride ?? SNAPSHOT_GRID_BLOCKS))
    stride = requestedStride ?? (fromBlock <= toBlock ? strideFor(fromBlock, toBlock, limit) : SNAPSHOT_GRID_BLOCKS)
  } else {
    const stepSec = resolution === 'hour' ? 3_600 : 86_400
    if (req.fromBlock != null) fromBlock = Math.max(req.fromBlock, life.first)
    else if (req.fromTs != null) fromBlock = (await gridEdge(src, 'first', { ts: req.fromTs }))?.block ?? toBlock + 1
    else {
      const firstBucketStart = Math.floor(last.t / stepSec) * stepSec - (limit - 1) * stepSec
      fromBlock = (await gridEdge(src, 'first', { ts: firstBucketStart }))?.block ?? life.first
    }
  }
  if (fromBlock > toBlock) return empty(fromBlock, toBlock, stride)

  const key = `explorer:pool-snapshots:${poolId}:${resolution}:${stride ?? ''}:${fromBlock}-${toBlock}:${limit}`
  return cached(key, await windowedHistoryTtlMs(toBlock), async () => {
    const bucket = resolution === 'grid' ? undefined : resolution
    const fetched = await gridObservations(src, fromBlock, toBlock, bucket ? { bucket } : { step: stride! }, limit + 1)
    const truncated = fetched.length > limit
    const observations = truncated ? fetched.slice(0, limit) : fetched
    const next = truncated ? fetched[limit] : null
    if (src.kind === 'xyk') await xykIssuanceAt(poolId, observations)
    const assets = observations.length ? headerAssetIds(observations) : identity.assetIds
    const hashes = await snapshotHashes(observations.map(o => o.block))
    const points = layOut(observations, assets, hashes, bucket)
    // Coverage is judged over the span the page actually examined: up to the
    // last returned point when the window continues past it.
    const spanTo = truncated ? observations[observations.length - 1].block : toBlock
    let expected: (number | string)[]
    let remaining = 0
    if (!bucket) {
      expected = gridSlots(fromBlock, spanTo, stride!)
      remaining = next ? countSlots(next.block, toBlock, stride!) : 0
    } else {
      // Buckets are judged between the first and last observation the span
      // holds: a bucket outside that has no observation to be missing.
      const firstT = observations[0]?.t ?? last.t
      const lastT = observations[observations.length - 1]?.t ?? last.t
      expected = observations.length ? bucketSlots(bucket, firstT, lastT) : []
      remaining = next ? bucketSlots(bucket, next.t, last.t).length : 0
    }
    const { missingCount, missing } = missingSlots(expected, bucket ? points.map(p => p.bucket!) : points.map(p => p.block))
    return {
      ...empty(fromBlock, toBlock, stride),
      assets: assets.map(asset),
      semantics: semanticsFor(assets, stride),
      window: { fromBlock, toBlock: spanTo },
      coverage: {
        firstObservedBlock: life.first, lastObservedBlock: life.last,
        expected: expected.length, returned: points.length, missingCount, missing, remaining,
        truncated, nextFromBlock: next ? next.block : null,
      },
      points,
    }
  })
}

// ── Omnipool state snapshots ──────────────────────────────────────────────────
//
// `/explorer/omnipool/snapshots?asset=…`: the Omnipool twin of the pool
// snapshots above, per listed asset — the same window, resolution, limit,
// coverage and caching contract, with the shape's rules in omnipoolSnapshots.ts.
//
// Sources, each bounded: the omnipool_pool_state_history grid (asset-first)
// chooses the points — the requested assets' grid heights, thinned by stride or
// the last of each calendar bucket — and serves their per-asset state and the
// pool-wide hub total (omnipoolGridObservations: the MV's extraction of the
// block's own payload, with cap and tradability from the payload at the few
// points where they can have changed); the exact replay decodes each block's
// raw_block_snapshots payload. Both read the same per-block snapshot, verified
// point-for-point identical over 3,000+ grid, hour and day points spanning
// listings, removals, relistings and cap/tradability changes. The grid table
// keeps a delisted asset's last row forever, which is why a point is laid out
// against the listing history. Listing history comes from the Omnipool's own add/remove events
// through a RareEventLedger (~80 rows over the chain's life); the asset fee from
// each asset's newest sale out of the pool at or before each point
// (asset_swap_activity, asset-first, then the few events by primary key).

const OMNI_GRID = 'price_data.omnipool_pool_state_history'
/** event_index packed under the height, so one ASOF key orders (block, event). */
const EVENT_KEY_SHIFT = 1_048_576
/**
 * Only a sale whose output is at least 1e6 base units fixes a single fee rate
 * (invertAssetFeePermill): below that, neighbouring Permill values produce the
 * same split, so such sales are passed over rather than guessed at.
 */
const FEE_SALE_SIZE_SQL = `toUInt256OrZero(amount_out) >= ${FEE_SALE_MIN_OUT}`

const omnipoolListingLedger = new RareEventLedger<ListingEventRow>({
  eventNames: ['Omnipool.TokenAdded', 'Omnipool.TokenRemoved'],
  columnsSql: `block_height, event_index, toString(event_name) AS event_name, toUInt32(JSONExtractUInt(args_json, 'assetId')) AS asset_id`,
  head: async () => (await loadCurrentPools()).blockHeight,
  client: () => client,
})

interface OmniLife { first: number; last: number; first_t: number; last_t: number }

/** Each requested asset's first and last grid observation. */
async function omnipoolGridLives(ids: number[]): Promise<Map<number, OmniLife>> {
  const res = await client.query({
    query: `-- omnipool-snapshots:life
            SELECT asset_id, min(block_height) AS first, max(block_height) AS last,
                   toUnixTimestamp(min(block_timestamp)) AS first_t, toUnixTimestamp(max(block_timestamp)) AS last_t
            FROM ${OMNI_GRID} WHERE asset_id IN {ids:Array(Int32)} GROUP BY asset_id`,
    query_params: { ids }, format: 'JSONEachRow',
  })
  const out = new Map<number, OmniLife>()
  for (const r of await res.json<{ asset_id: number; first: number; last: number; first_t: number; last_t: number }>()) {
    out.set(Number(r.asset_id), { first: Number(r.first), last: Number(r.last), first_t: Number(r.first_t), last_t: Number(r.last_t) })
  }
  return out
}

/** The first grid observation of any requested asset at or after a bound, or the last at or before one. */
async function omnipoolGridEdge(ids: number[], side: 'first' | 'last', bound: { block?: number; ts?: number }): Promise<GridEdge | null> {
  const agg = side === 'first' ? 'min' : 'max'
  const cmp = side === 'first' ? '>=' : '<='
  const cond = bound.block != null ? `block_height ${cmp} {edge:UInt32}` : `block_timestamp ${cmp} toDateTime({edge:UInt32})`
  const res = await client.query({
    query: `-- omnipool-snapshots:edge
            SELECT ${agg}(block_height) AS block, toUnixTimestamp(${agg}(block_timestamp)) AS t
            FROM ${OMNI_GRID} WHERE asset_id IN {ids:Array(Int32)} AND ${cond} HAVING count() > 0`,
    query_params: { ids, edge: bound.block ?? bound.ts }, format: 'JSONEachRow',
  })
  const row = (await res.json<GridEdge>())[0]
  return row ? { block: Number(row.block), t: Number(row.t) } : null
}

/** The grid heights a window's points stand on: every `step`-th, or the last of each calendar bucket. */
async function omnipoolGridBlocks(ids: number[], fromBlock: number, toBlock: number, sel: { step: number } | { bucket: 'hour' | 'day' }, n: number): Promise<GridEdge[]> {
  const selection = 'step' in sel
    ? `block_height % {step:UInt32} = 0`
    : `block_height IN (SELECT max(block_height) FROM ${OMNI_GRID} WHERE asset_id IN {ids:Array(Int32)} AND block_height BETWEEN {f:UInt32} AND {t:UInt32}
                        GROUP BY toStartOfInterval(block_timestamp, INTERVAL 1 ${sel.bucket === 'day' ? 'DAY' : 'HOUR'}))`
  const res = await client.query({
    query: `-- omnipool-snapshots:points
            SELECT block_height AS block, toUnixTimestamp(any(block_timestamp)) AS t FROM ${OMNI_GRID}
            WHERE asset_id IN {ids:Array(Int32)} AND block_height BETWEEN {f:UInt32} AND {t:UInt32} AND ${selection}
            GROUP BY block_height ORDER BY block_height LIMIT {n:UInt32}`,
    query_params: { ids, f: fromBlock, t: toBlock, step: 'step' in sel ? sel.step : 0, n },
    format: 'JSONEachRow',
  })
  return (await res.json<GridEdge>()).map(r => ({ block: Number(r.block), t: Number(r.t) }))
}

interface OmniObservation { block: number; hash: string | null; time: string; t: number; specVersion: number | null; section: ReturnType<typeof parseOmnipoolSection> }

/** Every change of an asset's cap or tradability is one of these (or a listing, or a runtime upgrade). */
const omnipoolParamLedger = new RareEventLedger<{ block_height: number; event_index: number; asset_id: number }>({
  eventNames: ['Omnipool.TradableStateUpdated', 'Omnipool.AssetWeightCapUpdated'],
  columnsSql: `block_height, event_index, toUInt32(JSONExtractUInt(args_json, 'assetId')) AS asset_id`,
  head: async () => (await loadCurrentPools()).blockHeight,
  client: () => client,
})

/**
 * Grid points without decoding a payload per point. A whole-block payload is
 * ~270 KB and a thousand scattered heights read ~7 GiB, so the per-asset state
 * and the pool-wide hub total come from the grid table — the MV's own
 * extraction of the same payload at the same height, one row per asset in the
 * pool there — and hashes from the snapshot rows' hash column. Cap and
 * tradability are not on the grid; storage changes them only in add_token,
 * set_asset_tradable_state and set_asset_weight_cap (a TokenAdded /
 * TradableStateUpdated / AssetWeightCapUpdated event), so the payload is read at
 * the first point and at the first point at or after each such event (or a
 * runtime upgrade), and carried between — exactly the values a payload read at
 * every point would give.
 */
async function omnipoolGridObservations(ids: number[], blocks: number[], listingRows: readonly ListingEventRow[]): Promise<OmniObservation[]> {
  if (!blocks.length) return []
  const [stateRes, hubRes, hashes, paramRows] = await Promise.all([
    client.query({
      query: `-- omnipool-snapshots:grid-states
              SELECT block_height, asset_id, argMax(reserve_raw, ingested_at) AS reserve, argMax(hub_reserve_raw, ingested_at) AS hub,
                     argMax(shares_raw, ingested_at) AS shares, argMax(protocol_shares_raw, ingested_at) AS protocol_shares
              FROM ${OMNI_GRID} WHERE asset_id IN {ids:Array(Int32)} AND block_height IN {blocks:Array(UInt32)}
              GROUP BY block_height, asset_id`,
      query_params: { ids, blocks }, format: 'JSONEachRow',
    }),
    client.query({
      query: `-- omnipool-snapshots:grid-hub
              SELECT block_height, toString(sum(toUInt256OrZero(hub))) AS total, count() AS n, max(spec) AS spec,
                     toString(max(ts)) AS time, toUnixTimestamp(max(ts)) AS t
              FROM (SELECT block_height, asset_id, argMax(hub_reserve_raw, ingested_at) AS hub, argMax(spec_version, ingested_at) AS spec, max(block_timestamp) AS ts
                    FROM ${OMNI_GRID} WHERE block_height IN {blocks:Array(UInt32)} GROUP BY block_height, asset_id)
              GROUP BY block_height ORDER BY block_height`,
      query_params: { blocks }, format: 'JSONEachRow',
    }),
    snapshotHashes(blocks),
    omnipoolParamLedger.rows(),
  ])
  const states = new Map<number, Map<number, { reserve: string; hub: string; shares: string; protocol_shares: string }>>()
  for (const r of await stateRes.json<{ block_height: number; asset_id: number; reserve: string; hub: string; shares: string; protocol_shares: string }>()) {
    const b = Number(r.block_height)
    if (!states.has(b)) states.set(b, new Map())
    states.get(b)!.set(Number(r.asset_id), r)
  }
  const hubRows = await hubRes.json<{ block_height: number; total: string; n: number; spec: number; time: string; t: number }>()

  // The payload reads: the first point, and the first point at or after each
  // parameter change of a requested asset or runtime upgrade inside the span.
  const wanted = new Set(ids)
  const changeBlocks = [
    ...paramRows.filter(r => wanted.has(Number(r.asset_id))).map(r => Number(r.block_height)),
    ...listingRows.filter(r => wanted.has(Number(r.asset_id)) && r.event_name === 'Omnipool.TokenAdded').map(r => Number(r.block_height)),
  ]
  const reads = paramReadBlocks(hubRows.map(h => ({ block: Number(h.block_height), specVersion: Number(h.spec) })), changeBlocks)
  const params = new Map<number, Map<number, { cap: string; tradable: number }>>()
  for (const o of await omnipoolPayloads(reads)) {
    params.set(o.block, new Map([...o.section.assets].filter(([id]) => wanted.has(id)).map(([id, a]) => [id, { cap: a.cap, tradable: a.tradable }])))
  }

  let standing = new Map<number, { cap: string; tradable: number }>()
  return hubRows.map(h => {
    const block = Number(h.block_height)
    standing = params.get(block) ?? standing
    const assets = new Map<number, OmnipoolPayloadAsset>()
    for (const [id, r] of states.get(block) ?? []) {
      const p = standing.get(id)
      // A parameter the carried read does not hold (an asset absent from it) is
      // not guessed: the asset is left out of the point, and coverage counts it.
      if (!p) continue
      assets.set(id, { reserve: r.reserve, hubReserve: r.hub, shares: r.shares, protocolShares: r.protocol_shares, cap: p.cap, tradable: p.tradable })
    }
    return {
      block, hash: hashes.get(block) ?? null, time: h.time, t: Number(h.t), specVersion: Number(h.spec) || null,
      section: { assets, hubReserveTotal: BigInt(h.total), assetCount: Number(h.n) },
    }
  })
}

/**
 * Each block's own snapshot payload, Omnipool section only: a list of heights,
 * or every block of a short range. A block with no snapshot row yields no
 * observation — the coverage names it.
 */
async function omnipoolPayloads(blocks: number[] | { from: number; to: number }): Promise<OmniObservation[]> {
  if (Array.isArray(blocks) && !blocks.length) return []
  const range = !Array.isArray(blocks)
  const res = await client.query({
    query: `-- omnipool-snapshots:payload
            SELECT block_height, argMax(block_hash, ingested_at) AS hash,
                   toString(max(block_timestamp)) AS time, toUnixTimestamp(max(block_timestamp)) AS t,
                   max(spec_version) AS spec,
                   argMax(JSONExtractRaw(payload_json, 'omnipool'), ingested_at) AS section
            FROM price_data.raw_block_snapshots
            WHERE ${range ? 'block_height BETWEEN {f:UInt32} AND {t:UInt32}' : 'block_height IN {blocks:Array(UInt32)}'}
            GROUP BY block_height ORDER BY block_height`,
    query_params: range ? { f: blocks.from, t: blocks.to } : { blocks },
    format: 'JSONEachRow',
  })
  return (await res.json<{ block_height: number; hash: string; time: string; t: number; spec: number; section: string }>()).map(r => ({
    block: Number(r.block_height), hash: r.hash || null, time: r.time, t: Number(r.t), specVersion: Number(r.spec) || null,
    section: parseOmnipoolSection(safeJson(r.section)),
  }))
}

/**
 * The asset fee standing at each point for each asset: the newest Omnipool sale
 * with the asset OUT at or before the point (an ASOF join over the asset's own
 * rows, seeded with the last sale before the first point), read back from that
 * event by primary key. Keyed `${assetId}:${block}`.
 */
async function omnipoolAssetFees(ids: number[], blocks: number[]): Promise<Map<string, OmnipoolAssetFee>> {
  const out = new Map<string, OmnipoolAssetFee>()
  if (!blocks.length) return out
  const lo = blocks[0]
  const hi = blocks[blocks.length - 1]
  const picks = await Promise.all(ids.map(async id => {
    const res = await client.query({
      query: `-- omnipool-snapshots:fee-asof
              SELECT p.b AS point, intDiv(s.k, ${EVENT_KEY_SHIFT}) AS block, s.k % ${EVENT_KEY_SHIFT} AS event_index
              FROM (SELECT arrayJoin({blocks:Array(UInt32)}) AS b, toUInt64(b) * ${EVENT_KEY_SHIFT} + ${EVENT_KEY_SHIFT - 1} AS k, 1 AS one) AS p
              ASOF LEFT JOIN (
                SELECT toUInt64(block_height) * ${EVENT_KEY_SHIFT} + event_index AS k, 1 AS one
                FROM price_data.asset_swap_activity
                WHERE asset_id = {id:UInt32} AND asset_out = {id:UInt32} AND event_name = 'Omnipool.SellExecuted' AND ${FEE_SALE_SIZE_SQL}
                  AND block_height <= {hi:UInt32}
                  AND block_height >= (SELECT block_height FROM price_data.asset_swap_activity
                                       WHERE asset_id = {id:UInt32} AND asset_out = {id:UInt32} AND event_name = 'Omnipool.SellExecuted' AND ${FEE_SALE_SIZE_SQL}
                                         AND block_height <= {lo:UInt32}
                                       ORDER BY block_height DESC LIMIT 1)
              ) AS s ON p.one = s.one AND p.k >= s.k`,
      query_params: { blocks, id, lo, hi }, format: 'JSONEachRow',
    })
    return { id, rows: (await res.json<{ point: number; block: number; event_index: number }>()).filter(r => Number(r.block) > 0) }
  }))
  const keys = new Set<number>()
  const heights = new Set<number>()
  for (const p of picks) for (const r of p.rows) { keys.add(Number(r.block) * EVENT_KEY_SHIFT + Number(r.event_index)); heights.add(Number(r.block)) }
  if (!keys.size) return out
  const res = await client.query({
    query: `-- omnipool-snapshots:fee-events
            SELECT block_height, event_index,
                   any(JSONExtractString(args_json, 'amountOut')) AS amount_out, any(JSONExtractString(args_json, 'assetFeeAmount')) AS fee
            FROM price_data.raw_events
            WHERE block_height IN {heights:Array(UInt32)} AND event_name = 'Omnipool.SellExecuted'
              AND toUInt64(block_height) * ${EVENT_KEY_SHIFT} + event_index IN {keys:Array(UInt64)}
            GROUP BY block_height, event_index`,
    query_params: { heights: [...heights], keys: [...keys] }, format: 'JSONEachRow',
  })
  const rates = new Map<number, number | null>()
  for (const r of await res.json<{ block_height: number; event_index: number; amount_out: string; fee: string }>()) {
    const rate = /^\d+$/.test(r.amount_out) && /^\d+$/.test(r.fee) ? invertAssetFeePermill(BigInt(r.amount_out), BigInt(r.fee)) : null
    rates.set(Number(r.block_height) * EVENT_KEY_SHIFT + Number(r.event_index), rate)
  }
  for (const p of picks) {
    for (const r of p.rows) {
      const rate = rates.get(Number(r.block) * EVENT_KEY_SHIFT + Number(r.event_index))
      if (rate != null) out.set(`${p.id}:${Number(r.point)}`, { permill: rate, block: Number(r.block), eventIndex: Number(r.event_index) })
    }
  }
  return out
}

function layOutOmnipool(
  observations: OmniObservation[], ids: number[], intervals: (OmnipoolListingInterval[] | undefined)[],
  fees: Map<string, OmnipoolAssetFee>, bucket?: 'hour' | 'day',
): { points: OmnipoolSnapshotPoint[]; assetGaps: { assetId: number; count: number }[] } {
  const gaps = ids.map(() => 0)
  const points = observations.map(o => ({
    block: o.block,
    hash: o.hash,
    time: o.time,
    t: o.t,
    ...(bucket ? { bucket: bucketKeyOf(bucket, o.t) } : {}),
    specVersion: o.specVersion,
    hub: { reserveTotal: o.section.hubReserveTotal.toString(), assetCount: o.section.assetCount },
    assets: ids.map((id, i) => {
      const a = o.section.assets.get(id)
      if (!a) {
        if (isListedAt(intervals[i], o.block)) gaps[i] += 1
        return null
      }
      return { ...a, tradableFlags: tradableFlags(a.tradable), assetFee: fees.get(`${id}:${o.block}`) ?? null }
    }),
  }))
  return { points, assetGaps: ids.map((assetId, i) => ({ assetId, count: gaps[i] })) }
}

/**
 * The Omnipool's per-asset state observations over a bounded window.
 * `neverListed` names requested ids the Omnipool has never held (the hub asset
 * included), which the route answers with a 404. The request's own consistency
 * (snapshotRequestProblem) is the route's to check before calling.
 */
export async function getOmnipoolSnapshots(ids: number[], req: SnapshotRequest): Promise<OmnipoolSnapshotsResponse | { neverListed: number[] }> {
  const [lives, ledger] = await Promise.all([omnipoolGridLives(ids), omnipoolListingLedger.rows()])
  const byAsset = listingIntervals(ledger)
  const neverListed = ids.filter(id => id === H2O_ASSET_ID || (!lives.has(id) && !byAsset.has(id)))
  if (neverListed.length) return { neverListed }
  const intervals = ids.map(id => byAsset.get(id))

  let life: OmniLife | null = null
  for (const l of lives.values()) {
    life = life
      ? { first: Math.min(life.first, l.first), last: Math.max(life.last, l.last), first_t: Math.min(life.first_t, l.first_t), last_t: Math.max(life.last_t, l.last_t) }
      : { ...l }
  }
  const listings: OmnipoolListing[] = ids.map((id, i) => {
    const iv = intervals[i] ?? []
    return {
      assetId: id,
      status: iv.length && iv[iv.length - 1].removedAt == null ? 'listed' : 'delisted',
      intervals: iv,
      firstObservedBlock: lives.get(id)?.first ?? null,
      lastObservedBlock: lives.get(id)?.last ?? null,
    }
  })

  const limit = Math.max(1, req.limit)
  const resolution = req.resolution
  const atokens = ids.filter(isMoneyMarketAToken).map(asset)
  const empty = (fromBlock: number, toBlock: number, stepBlocks: number | null): OmnipoolSnapshotsResponse => ({
    kind: 'omnipool', name: 'Omnipool', account: accountRef(OMNIPOOL_ACCOUNT), hubAsset: asset(H2O_ASSET_ID),
    assets: ids.map(asset), listings,
    window: { fromBlock, toBlock },
    resolution: resolutionDescriptor(resolution, stepBlocks),
    semantics: omnipoolSnapshotSemantics(resolution, stepBlocks, atokens),
    coverage: {
      firstObservedBlock: life?.first ?? null, lastObservedBlock: life?.last ?? null,
      expected: 0, returned: 0, missingCount: 0, missing: [], remaining: 0, truncated: false, nextFromBlock: null,
      assetGaps: ids.map(assetId => ({ assetId, count: 0 })),
    },
    points: [],
  })
  const idKey = ids.join(',')

  /* --- the exact replay: every block of a short height range --- */
  if (resolution === 'block') {
    const head = (await loadCurrentPools()).blockHeight
    // With no upper bound, a request whose assets have all left the pool ends at
    // the last block that still held one of them, not at a run of empty blocks.
    const lastHeld = intervals.every(iv => iv?.length && iv[iv.length - 1].removedAt != null)
      ? Math.max(...intervals.map(iv => iv![iv!.length - 1].removedAt! - 1))
      : head
    const cap = Math.min(limit, MAX_EXACT_BLOCKS)
    const toRequested = Math.min(req.toBlock ?? lastHeld, head)
    const fromBlock = Math.max(0, req.fromBlock ?? (toRequested - cap + 1))
    if (fromBlock > toRequested) return empty(fromBlock, toRequested, 1)
    const toBlock = Math.min(toRequested, fromBlock + cap - 1)
    const key = `explorer:omnipool-snapshots:${idKey}:block:${fromBlock}-${toBlock}`
    return cached(key, await windowedHistoryTtlMs(toBlock), async () => {
      const observations = await omnipoolPayloads({ from: fromBlock, to: toBlock })
      const fees = await omnipoolAssetFees(ids, observations.map(o => o.block))
      const { points, assetGaps } = layOutOmnipool(observations, ids, intervals, fees)
      const slots = gridSlots(fromBlock, toBlock, 1)
      const { missingCount, missing } = missingSlots(slots, points.map(p => p.block))
      const truncated = toBlock < toRequested
      return {
        ...empty(fromBlock, toBlock, 1),
        coverage: {
          firstObservedBlock: life?.first ?? null, lastObservedBlock: life?.last ?? null,
          expected: slots.length, returned: points.length, missingCount, missing,
          remaining: truncated ? toRequested - toBlock : 0,
          truncated, nextFromBlock: truncated ? toBlock + 1 : null,
          assetGaps,
        },
        points,
      }
    })
  }

  /* --- the grid: every Nth sampled block, or one observation per calendar bucket --- */
  const gridStride = resolution === 'grid' ? (req.stepBlocks != null ? normalizeStride(req.stepBlocks) : SNAPSHOT_GRID_BLOCKS) : null
  if (!life) return empty(req.fromBlock ?? 0, req.toBlock ?? 0, gridStride)
  const last = req.toBlock != null
    ? (req.toBlock >= life.last ? { block: life.last, t: life.last_t } : await omnipoolGridEdge(ids, 'last', { block: req.toBlock }))
    : req.toTs != null ? await omnipoolGridEdge(ids, 'last', { ts: req.toTs }) : { block: life.last, t: life.last_t }
  if (!last) return empty(req.fromBlock ?? life.first, req.toBlock ?? life.first, gridStride)
  const toBlock = last.block
  let fromBlock: number
  let stride: number | null = null
  if (resolution === 'grid') {
    const requestedStride = req.stepBlocks != null ? normalizeStride(req.stepBlocks) : null
    if (req.fromBlock != null) fromBlock = Math.max(req.fromBlock, life.first)
    else if (req.fromTs != null) fromBlock = (await omnipoolGridEdge(ids, 'first', { ts: req.fromTs }))?.block ?? toBlock + 1
    else fromBlock = Math.max(life.first, toBlock - (limit - 1) * (requestedStride ?? SNAPSHOT_GRID_BLOCKS))
    stride = requestedStride ?? (fromBlock <= toBlock ? strideFor(fromBlock, toBlock, limit) : SNAPSHOT_GRID_BLOCKS)
  } else {
    const stepSec = resolution === 'hour' ? 3_600 : 86_400
    if (req.fromBlock != null) fromBlock = Math.max(req.fromBlock, life.first)
    else if (req.fromTs != null) fromBlock = (await omnipoolGridEdge(ids, 'first', { ts: req.fromTs }))?.block ?? toBlock + 1
    else {
      const firstBucketStart = Math.floor(last.t / stepSec) * stepSec - (limit - 1) * stepSec
      fromBlock = (await omnipoolGridEdge(ids, 'first', { ts: firstBucketStart }))?.block ?? life.first
    }
  }
  if (fromBlock > toBlock) return empty(fromBlock, toBlock, stride)

  const key = `explorer:omnipool-snapshots:${idKey}:${resolution}:${stride ?? ''}:${fromBlock}-${toBlock}:${limit}`
  const lifeNow = life
  return cached(key, await windowedHistoryTtlMs(toBlock), async () => {
    const bucket = resolution === 'grid' ? undefined : resolution
    const fetched = await omnipoolGridBlocks(ids, fromBlock, toBlock, bucket ? { bucket } : { step: stride! }, limit + 1)
    const truncated = fetched.length > limit
    const chosen = truncated ? fetched.slice(0, limit) : fetched
    const observations = await omnipoolGridObservations(ids, chosen.map(c => c.block), ledger)
    const fees = await omnipoolAssetFees(ids, observations.map(o => o.block))
    const { points, assetGaps } = layOutOmnipool(observations, ids, intervals, fees, bucket)
    // Coverage is judged over the span the page actually examined: up to the
    // last chosen point when the window continues past it.
    const spanTo = truncated ? chosen[chosen.length - 1].block : toBlock
    const next = truncated ? fetched[limit] : null
    let expected: (number | string)[]
    let remaining = 0
    if (!bucket) {
      // A grid slot at which none of the assets was in the pool has nothing to be missing.
      expected = gridSlots(fromBlock, spanTo, stride!).filter(b => anyListedAt(intervals, b))
      remaining = next ? countSlots(next.block, toBlock, stride!) : 0
    } else {
      // Buckets between consecutive observations are expected unless the assets
      // were all out of the pool somewhere between them.
      const seen = new Set<string>()
      expected = []
      const add = (keys: string[]) => { for (const k of keys) if (!seen.has(k)) { seen.add(k); expected.push(k) } }
      observations.forEach((o, i) => {
        const prev = observations[i - 1]
        if (!prev || unlistedBetween(intervals, prev.block, o.block)) add([bucketKeyOf(bucket, o.t)])
        else add(bucketSlots(bucket, prev.t, o.t))
      })
      remaining = next ? bucketSlots(bucket, next.t, last.t).length : 0
    }
    const { missingCount, missing } = missingSlots(expected, bucket ? points.map(p => p.bucket!) : points.map(p => p.block))
    return {
      ...empty(fromBlock, toBlock, stride),
      window: { fromBlock, toBlock: spanTo },
      coverage: {
        firstObservedBlock: lifeNow.first, lastObservedBlock: lifeNow.last,
        expected: expected.length, returned: points.length, missingCount, missing, remaining,
        truncated, nextFromBlock: next ? next.block : null,
        assetGaps,
      },
      points,
    }
  })
}

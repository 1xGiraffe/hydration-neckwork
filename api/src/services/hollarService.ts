import type { ClickHouseClient } from '../db/client.ts'
import { cacheRefresh, cachedSwr } from './cache.ts'
import type { WarmedDashboard } from './dashboardWarmup.ts'
import { bindCteSql, boundAccountSql, ensurePrices, getAtokenSuppliedHistory, getMoneyMarketReserves, mmMarkets, type AssetRef, type PriceInfo } from './explorerService.ts'
import { displayDescriptor, priceAssetId } from './explorerAssets.ts'
import { usdOfRaw } from './assetValue.ts'
import { HOLLAR_ASSET_ID, PROTOCOL_REVENUE_PREDICATE_SQL, TREASURY_H160 } from './revenueStreams.ts'
import { CURRENCY_RESERVE_ACCOUNT, OMNIPOOL_ACCOUNT, erc20WalletPotSql, scaledUsd } from './valuation.ts'
import { PAIR_VOLUME_5MIN_TABLE } from './pairVolume.ts'
import { parsePoolAssetIds } from './stableswapSnapshot.ts'
import { nestedLiquidityUsd } from './poolNesting.ts'
import { alignToGrid, carryForwardValues, fullChartGrid, serveChartWindow, sumCarriedStates, type ChartGrid, type ChartWindowRequest, type ChartWindowResponse } from './chartWindow.ts'
import { DAILY_GRAIN, MONTHLY_GRAIN, WEEKLY_MONDAY_GRAIN, grainBucketEndSec } from './historyGrain.ts'

// HOLLAR (asset 222) dashboard — peg, HSM (HOLLAR Stability Module) state and
// stableswap-pool liquidity. CH-only: no substrate RPC. HSM collateral params
// come from events; pool reserves from the block-snapshot payload; and the
// HSM's aToken holdings from the same anchor+event-forward reconstruction the
// account pages use — aTokens rebase in EVM contract storage and never appear
// in the event-folded balance tables.

let client: ClickHouseClient
export function initHollarService(c: ClickHouseClient): void { client = c }

// modl + "py/hsmod" — the HSM pallet's holding account for approved collaterals.
const HSM_ACCOUNT = '0x6d6f646c70792f68736d6f640000000000000000000000000000000000000000'
const PEG_WINDOW_DAYS = 30
const CHART_WINDOW_DAYS = 60

const asset = (id: number): AssetRef => displayDescriptor(id)

function safeJsonObj(s: string | null | undefined): Record<string, unknown> {
  if (!s) return {}
  try {
    const v = JSON.parse(s)
    return v && typeof v === 'object' ? v as Record<string, unknown> : {}
  } catch { return {} }
}

const usdOf = (prices: Map<number, PriceInfo>, assetId: number, raw: string, decimals: number): number | null =>
  usdOfRaw(prices, assetId, raw, decimals)

// Emit a continuous `n`-day axis (today inclusive), same idiom as the explorer's
// other daily charts — sparse days (arb/trade quiet periods) render as zero
// rather than compressing the timeline.
function fillDays<T>(n: number, make: (date: string) => T): T[] {
  const day = 86_400_000
  const today = Math.floor(Date.now() / day) * day
  return Array.from({ length: n }, (_, i) => make(new Date(today - (n - 1 - i) * day).toISOString().slice(0, 10)))
}

// pure helpers (unit-tested)

// HSM.ArbitrageExecuted `arbitrage` byte → direction:
// 1 = HollarOut (pool short of HOLLAR → HSM mints/sells HOLLAR into the
// pool), 2 = HollarIn (pool oversupplied → HSM buys HOLLAR back and burns).
export function arbDirectionFromRaw(raw: number): 'in' | 'out' | null {
  if (raw === 1) return 'out'
  if (raw === 2) return 'in'
  return null
}

export interface RawHsmCollateralEvent { block: number; name: string; args: Record<string, unknown> }
export interface FoldedHsmCollateral {
  assetId: number
  poolId: number | null
  purchaseFeePermill: number
  maxBuyPriceCoefficientRaw: string
  buyBackFeePermill: number
  buybackRatePerbill: number
  maxInHoldingRaw: string | null
}

// Option<T> as serialized by the indexer: `{ __kind: 'Some', value }` | `{ __kind: 'None' }`.
function optionValue(opt: unknown): string | null {
  if (opt && typeof opt === 'object' && '__kind' in (opt as Record<string, unknown>)) {
    const o = opt as { __kind?: string; value?: unknown }
    return o.__kind === 'Some' && o.value != null ? String(o.value) : null
  }
  return null
}

// Folds HSM.CollateralAdded + HSM.CollateralUpdated + HSM.CollateralRemoved
// (ordered ascending by
// block/event index) into each collateral's CURRENT parameters. CollateralUpdated
// only carries the fields that were touched by that call (Option<T> per field —
// an absent key means "unchanged"); maxInHolding is Option<Option<Balance>>, so
// an explicit `{__kind:'None'}` clears a previously-set cap.
//
// CollateralRemoved deletes the entry outright: a delisted collateral is not a
// collateral with different parameters, and the HSM will neither buy nor sell
// it. Deleting (rather than flagging) is also what makes a later re-add start
// from defaults instead of inheriting the retired parameters. The event name is
// the only possible discriminator here — CollateralRemoved carries just
// `assetId`, which is byte-identical to a no-op CollateralUpdated.
//
// buyBackFee is Permill (1e6 denom) and buybackRate is Perbill (1e9 denom).
// Folding every update chronologically yields the current values even when an
// older event assigned the two fields differently. This is covered by
// hollarService.test.ts.
// At values 100 and 100000 respectively, both rates are 0.01%.
export function foldHsmCollateralParams(events: RawHsmCollateralEvent[]): Map<number, FoldedHsmCollateral> {
  const byAsset = new Map<number, FoldedHsmCollateral>()
  for (const e of events) {
    const a = e.args
    const assetId = Number(a.assetId)
    if (!Number.isFinite(assetId)) continue
    if (e.name === 'HSM.CollateralRemoved') { byAsset.delete(assetId); continue }
    const prev = byAsset.get(assetId)
    byAsset.set(assetId, {
      assetId,
      poolId: typeof a.poolId === 'number' ? a.poolId : prev?.poolId ?? null,
      purchaseFeePermill: typeof a.purchaseFee === 'number' ? a.purchaseFee : prev?.purchaseFeePermill ?? 0,
      maxBuyPriceCoefficientRaw: typeof a.maxBuyPriceCoefficient === 'string' ? a.maxBuyPriceCoefficient : prev?.maxBuyPriceCoefficientRaw ?? '0',
      buyBackFeePermill: typeof a.buyBackFee === 'number' ? a.buyBackFee : prev?.buyBackFeePermill ?? 0,
      buybackRatePerbill: typeof a.buybackRate === 'number' ? a.buybackRate : prev?.buybackRatePerbill ?? 0,
      maxInHoldingRaw: 'maxInHolding' in a ? optionValue(a.maxInHolding) : (prev?.maxInHoldingRaw ?? null),
    })
  }
  return byAsset
}

export interface HsmSwapArgs {
  fillerType?: { __kind?: string } | null
  inputs?: { asset: number; amount: string }[]
  outputs?: { asset: number; amount: string }[]
}
export interface HsmSwapClassification { direction: 'bought' | 'sold'; hollarAmountRaw: string }

// Broadcast.Swapped3 classification for HSM-filled user trades (no dedicated
// HSM pallet event exists for these). HOLLAR (222) on the `inputs` side means
// the user sold HOLLAR to HSM (burn); on `outputs` means the user bought
// HOLLAR from HSM (mint). Non-HSM fillers are ignored.
export function classifyHsmSwap(args: HsmSwapArgs): HsmSwapClassification | null {
  if (args.fillerType?.__kind !== 'HSM') return null
  const sold = args.inputs?.find(i => i.asset === HOLLAR_ASSET_ID)
  if (sold) return { direction: 'sold', hollarAmountRaw: sold.amount }
  const bought = args.outputs?.find(o => o.asset === HOLLAR_ASSET_ID)
  if (bought) return { direction: 'bought', hollarAmountRaw: bought.amount }
  return null
}

// response shape

export interface HollarPegPoint { ts: string; close: number }
export interface HollarCollateral {
  asset: AssetRef
  poolId: number
  holdings: string
  holdingsUsd: number | null
  purchaseFeePct: number
  buyBackFeePct: number
  maxBuyPrice: number
  buybackRatePct: number
  maxInHolding: string | null
  lastArbTs: string | null
  lastArbDirection: 'in' | 'out' | null
}
// One collateral's balance in the HSM, daily since launch (null before the
// reconstruction reaches back — see getAtokenSuppliedHistory).
export interface HollarReserveSeries { asset: AssetRef; values: (number | null)[] }
export interface HollarArbDay { date: string; hollarIn: number; hollarOut: number }
export interface HollarTradeDay { date: string; bought: number; sold: number }
export interface HollarPool {
  poolId: number
  tvlUsd: number | null
  hollar: { amount: number; usd: number | null }
  // One entry per non-HOLLAR asset in the pool — most pools have exactly one
  // partner, but N-asset pools exist (e.g. pool 105 = HOLLAR/USDC/USDT).
  partners: { asset: AssetRef; amount: number; usd: number | null }[]
  hollarSharePct: number | null
}
// Full-era weekly/monthly trend series (HOLLAR launched 2025-09-22). All
// balance-shaped series come from erc20_transfer_deltas — HOLLAR lives almost
// entirely on its ERC-20 side (the substrate Tokens tables see < 0.3% of it),
// and the zero address's running balance is minted supply. Debt is
// reconstructed Aave-style: scaled Borrow/Repay/LiquidationCall amounts × the
// variable borrow index. Nulls mark weeks before a series starts.
export interface HollarTrends {
  weeks: string[]
  composition: { stableswap: number[]; omnipool: number[]; protocol: number[]; bridged: number[]; wallets: number[] }
  holders: (number | null)[]            // accounts holding > 0.01 HOLLAR
  peg: { close: (number | null)[]; low: (number | null)[]; high: (number | null)[] } // weekly USD price band
  debt: (number | null)[]               // HOLLAR owed, all markets (principal + accrued interest)
  // Total supply split by minter: money-market facilitators (borrowed principal
  // outstanding) and every other facilitator (the HSM, the Treasury, the rest).
  // Sums to total supply.
  supplyByMinter: HollarSupplyByMinter
  borrowers: (number | null)[]          // accounts with > 0.5 HOLLAR open debt
  revenueCumUsd: (number | null)[]      // cumulative hollar_borrow revenue
  depth: { stableswap: (number | null)[]; omnipool: (number | null)[] } // HOLLAR in pools
  months: string[]
  stableSharePct: (number | null)[]     // % of stable-to-stable traded volume with HOLLAR as a side (each trade once)
  pegStats: { uptime50Pct: number; uptime25Pct: number; maxAbsDevBps: number } | null
  // Borrow-rate step history per market, ordered by market launch (core first).
  rates: { label: string; pct: number; prevPct: number | null; since: string }[]
}

export interface HollarDashboard {
  price: number | null
  change24h: number | null
  pegDeviationBps: number | null
  peg: { hourly: HollarPegPoint[]; within25bpsPct: number | null; maxDevBps: number | null; min30d: number | null; max30d: number | null }
  supply: { total: number; holders: number; inStablepools: number; inOmnipool: number; other: number }
  hsm: {
    totalHoldingsUsd: number
    collaterals: HollarCollateral[]
    reserveHistory: { days: string[]; series: HollarReserveSeries[] }
    arbitrageDaily: HollarArbDay[]
    tradesDaily: HollarTradeDay[]
    lastArb: { ts: string; direction: 'in' | 'out'; asset: AssetRef; hollarAmount: number } | null
  }
  pools: HollarPool[]
  /** The pools' TVL as one total: every priced pool once, a leg that is another listed pool's share subtracted (stablepoolTvlUsd). */
  stablepoolTvlUsd: number
  trends: HollarTrends
  /** When this build began (ISO): the payload is served from cache, so a reader is told its age. */
  generatedAt: string
}

// ClickHouse loaders

async function loadPeg(): Promise<HollarDashboard['peg']> {
  const res = await client.query({
    query: `
      SELECT toString(interval_start) AS ts, toFloat64(argMaxMerge(close_state)) AS close
      FROM price_data.ohlc_1h
      WHERE asset_id = {id:UInt32} AND interval_start >= now() - INTERVAL ${PEG_WINDOW_DAYS} DAY
      GROUP BY interval_start ORDER BY interval_start`,
    query_params: { id: HOLLAR_ASSET_ID },
    format: 'JSONEachRow',
  })
  const hourly = (await res.json<{ ts: string; close: number }>()).map(r => ({ ts: r.ts, close: Number(r.close) }))
  if (!hourly.length) return { hourly, within25bpsPct: null, maxDevBps: null, min30d: null, max30d: null }
  const devs = hourly.map(h => (h.close - 1) * 10000)
  const within25bpsPct = devs.filter(d => Math.abs(d) <= 25).length / devs.length * 100
  const maxDevBps = devs.reduce((worst, d) => (Math.abs(d) > Math.abs(worst) ? d : worst), devs[0])
  const closes = hourly.map(h => h.close)
  return { hourly, within25bpsPct, maxDevBps, min30d: Math.min(...closes), max30d: Math.max(...closes) }
}

// HOLLAR balances can exist on both the EVM ERC-20 and Substrate Tokens sides, so
// the current ERC-20 snapshot combines with indexed Tokens balances. Each account's
// two pots are folded before it is counted, so a holder with both is one holder,
// and an account's bound EVM-side pot folds onto it — the explorer's one holder
// definition (HoldersPage in explorerService), which getAssetHolderCounts gives
// the asset directory and the asset page states. HOLLAR reserved by an order or an
// intent sits in the currency reserve's ERC-20 balance AND as its owner's Tokens
// receipt; the receipt is the owner's, so the reserve keeps only its residual and
// the total is the contract's totalSupply.
export function hollarSupplySql(): string {
  return `
      WITH bind AS (
        ${bindCteSql()}
      )
      SELECT
        toString(sum(bal)) AS total,
        count() AS holders,
        toString(sumIf(bal, account_id = {omnipool:String})) AS omnipool_bal
      FROM (
        SELECT ${boundAccountSql('l')} AS account_id, sum(l.bal) AS bal FROM (
          SELECT account_id, toUInt256OrZero(argMaxMerge(total_state)) AS bal
          FROM price_data.account_asset_latest_balances WHERE asset_id = {id:String}
          GROUP BY account_id
          UNION ALL
          -- The ERC-20 side, the currency reserve's custody of reserved HOLLAR
          -- left to the owners' receipts above (erc20WalletPotSql).
          SELECT account_id, bal FROM (${erc20WalletPotSql('asset_id = {id:String}')})
        ) l
        LEFT JOIN bind b ON b.eth_id = l.account_id
        GROUP BY account_id
      )
      WHERE bal > 0`
}

async function loadSupply(): Promise<{ total: number; holders: number; omnipool: number }> {
  const res = await client.query({
    query: hollarSupplySql(),
    query_params: { id: String(HOLLAR_ASSET_ID), omnipool: OMNIPOOL_ACCOUNT },
    format: 'JSONEachRow',
  })
  const row = (await res.json<{ total: string; holders: string; omnipool_bal: string }>())[0]
  return {
    total: Number(row?.total ?? 0) / 1e18,
    holders: Number(row?.holders ?? 0),
    omnipool: Number(row?.omnipool_bal ?? 0) / 1e18,
  }
}

interface HollarStablePool { poolId: number; hollarRaw: bigint; partners: { assetId: number; raw: bigint }[] }
export { parsePoolAssetIds }

// Every stableswap pool containing HOLLAR (110/HUSDC, 111/HUSDT, 112/HUSDS,
// 113/HUSDe, 105/HOLLAR-USDC-USDT today, plus any future pool — discovered
// dynamically from the latest block-snapshot payload rather than a fixed
// list). Pools of any size are supported: every non-HOLLAR asset becomes a
// `partners` entry (most HOLLAR pools pair it with exactly one collateral,
// but pool 105 is a live 3-asset pool holding ~255k HOLLAR against USDC+USDT).
async function loadHollarStablePools(): Promise<HollarStablePool[]> {
  const res = await client.query({
    query: `SELECT JSONExtractRaw(payload_json, 'stableswap') AS ss FROM price_data.raw_block_snapshots
            WHERE block_height = (SELECT max(block_height) FROM price_data.raw_block_snapshots) LIMIT 1`,
    format: 'JSONEachRow',
  })
  const row = (await res.json<{ ss: string }>())[0]
  const pools = (safeJsonObj(row?.ss).pools as { pool_id: number; assets: string | number[]; reserves: string[] }[] | undefined) ?? []
  const out: HollarStablePool[] = []
  for (const p of pools) {
    try {
      const ids = parsePoolAssetIds(p.assets)
      if (!p.reserves || p.reserves.length !== ids.length) continue
      const hollarIdx = ids.indexOf(HOLLAR_ASSET_ID)
      if (hollarIdx === -1) continue
      const partners = ids
        .map((assetId, i) => ({ assetId, raw: BigInt(p.reserves[i]) }))
        .filter((_, i) => i !== hollarIdx)
      out.push({ poolId: p.pool_id, hollarRaw: BigInt(p.reserves[hollarIdx]), partners })
    } catch { /* malformed pool entry — skip */ }
  }
  return out
}

/**
 * The HOLLAR stablepools' TVL as one figure, under the Liquidity page's nesting
 * rule (poolNesting.ts): each priced pool counts what it holds, and a leg that is
 * the share of another pool in this set (or the aToken over one) is subtracted
 * once, so a pool holding a sibling's share does not count that pool's reserves
 * twice. An unpriced pool (tvlUsd null) adds nothing, as on the Liquidity page.
 */
export function stablepoolTvlUsd(pools: readonly HollarPool[]): number {
  let total = 0
  for (const p of pools) total += p.tvlUsd ?? 0
  const nested = nestedLiquidityUsd(pools.map(p => ({
    shareId: p.poolId,
    usd: p.tvlUsd,
    legs: [{ assetId: HOLLAR_ASSET_ID, usd: p.hollar.usd }, ...p.partners.map(pt => ({ assetId: pt.asset.assetId, usd: pt.usd }))],
  })))
  return total - nested.total
}

async function loadHsmCollateralEvents(): Promise<RawHsmCollateralEvent[]> {
  const res = await client.query({
    query: `SELECT block_height AS block, event_name AS name, args_json
            FROM price_data.hsm_activity FINAL
            WHERE event_name IN ('HSM.CollateralAdded', 'HSM.CollateralUpdated', 'HSM.CollateralRemoved')
            ORDER BY block_height ASC, event_index ASC`,
    format: 'JSONEachRow',
  })
  return (await res.json<{ block: number; name: string; args_json: string }>()).map(r => ({ block: r.block, name: r.name, args: safeJsonObj(r.args_json) }))
}

// Reconstructed aToken balances win where present, because the event fold is
// blind to aToken movements (EVM-side transfers + rebasing interest); the fold
// covers everything else and is the fallback when the reconstruction has no
// entry (non-aToken collaterals, emptied reserves, missing anchor).
export function mergeHsmHoldings(assetIds: number[], reconstructed: Map<number, bigint>, folded: Map<number, string>): Map<number, string> {
  const m = new Map<number, string>()
  for (const id of assetIds) {
    const rec = reconstructed.get(id)
    m.set(id, rec != null ? rec.toString() : folded.get(id) ?? '0')
  }
  return m
}

async function loadHsmHoldings(assetIds: number[]): Promise<Map<number, string>> {
  if (!assetIds.length) return new Map()
  // The HSM pallet account's EVM alias (address truncation) — its aToken
  // holdings are money-market "supplied" positions in the indexed anchor+delta
  // reconstruction, keyed by the display aToken asset id.
  const hsmH160 = '0x' + HSM_ACCOUNT.slice(2, 42)
  const [reserves, res] = await Promise.all([
    getMoneyMarketReserves(hsmH160),
    client.query({
      query: `SELECT asset_id, toString(toUInt256OrZero(argMaxMerge(total_state))) AS bal
              FROM price_data.account_asset_latest_balances
              WHERE account_id = {hsm:String} AND asset_id IN {ids:Array(String)}
              GROUP BY asset_id`,
      query_params: { hsm: HSM_ACCOUNT, ids: assetIds.map(String) },
      format: 'JSONEachRow',
    }),
  ])
  const reconstructed = new Map<number, bigint>()
  for (const r of reserves) if (r.assetId >= 0 && r.supplied !== '0') reconstructed.set(r.assetId, BigInt(r.supplied))
  const folded = new Map<number, string>()
  for (const r of await res.json<{ asset_id: string; bal: string }>()) folded.set(Number(r.asset_id), r.bal)
  return mergeHsmHoldings(assetIds, reconstructed, folded)
}

// The HSM's collateral reserves through time. Every approved collateral is held
// as an aToken (the pallet's substrate pots are empty — supplying the collateral
// to the money market is what earns on it), so the whole balance is the aToken
// reconstruction for the pallet account's EVM alias, per day. Includes a delisted
// collateral's history: the series follow what the account HELD, not the current
// collateral list. Largest current holding first, the order the stacked chart
// draws bottom-up.
async function loadHsmReserveHistory(g: ChartGrid): Promise<HollarReserveSeries[]> {
  const hsmH160 = '0x' + HSM_ACCOUNT.slice(2, 42)
  const series = await getAtokenSuppliedHistory(hsmH160, g.grain, g.keys, g.endSec)
  const last = (values: (number | null)[]): number => {
    for (let i = values.length - 1; i >= 0; i--) if (values[i] != null) return values[i]!
    return 0
  }
  return series
    .map(s => ({
      asset: s.asset,
      values: s.values.map(v => (v == null ? null : Number(v) / 10 ** s.asset.decimals)),
    }))
    .sort((a, b) => last(b.values) - last(a.values))
}

interface LastArb { ts: string; direction: 'in' | 'out'; hollarAmount: number }
// True (unbounded) last-arbitrage-per-asset — the 60d chart window can miss a
// collateral that simply hasn't needed rebalancing recently, so this is a
// separate argMax query rather than derived from the bounded daily series.
async function loadLastArbByAsset(): Promise<Map<number, LastArb>> {
  const res = await client.query({
    query: `SELECT JSONExtractInt(args_json, 'assetId') AS asset_id,
              argMax(toString(block_timestamp), block_height) AS ts,
              argMax(JSONExtractInt(args_json, 'arbitrage'), block_height) AS dir,
              argMax(JSONExtractString(args_json, 'hollarAmount'), block_height) AS amt
            FROM price_data.hsm_activity FINAL WHERE event_name = 'HSM.ArbitrageExecuted'
            GROUP BY asset_id`,
    format: 'JSONEachRow',
  })
  const m = new Map<number, LastArb>()
  for (const r of await res.json<{ asset_id: number; ts: string; dir: number; amt: string }>()) {
    const direction = arbDirectionFromRaw(r.dir)
    if (direction) m.set(r.asset_id, { ts: r.ts, direction, hollarAmount: Number(r.amt) / 1e18 })
  }
  return m
}

// HSM flows per bucket: a FLOW, so a bucket holds only its own rows, a bucket
// without one is a real zero (inside the indexed range, the grid never passes
// the head), and there is no carry-in. Bounded by time and block height.
const flowBoundsSql = `block_timestamp >= toDateTime({from:UInt32}) AND block_timestamp < toDateTime({end:UInt32})
              AND block_height >= {lo:UInt32} AND block_height <= {hi:UInt32}`
const gridParams = (g: ChartGrid) => ({ from: g.fromSec, end: g.endSec, lo: g.fromHeight, hi: g.toHeight })

export function hsmArbitrageSql(g: ChartGrid): string {
  return `SELECT ${g.grain.keySql('block_timestamp')} AS k, JSONExtractInt(args_json, 'arbitrage') AS dir,
              toString(sum(toUInt256OrZero(JSONExtractString(args_json, 'hollarAmount')))) AS raw
            FROM price_data.hsm_activity FINAL
            WHERE event_name = 'HSM.ArbitrageExecuted' AND ${flowBoundsSql}
            GROUP BY k, dir`
}

async function hsmArbitrageSeries(g: ChartGrid): Promise<{ hollarIn: number[]; hollarOut: number[] }> {
  const res = await client.query({ query: hsmArbitrageSql(g), query_params: gridParams(g), format: 'JSONEachRow' })
  const index = new Map(g.keys.map((k, i) => [k, i]))
  const hollarIn = new Array<number>(g.keys.length).fill(0)
  const hollarOut = new Array<number>(g.keys.length).fill(0)
  for (const r of await res.json<{ k: string; dir: number; raw: string }>()) {
    const i = index.get(r.k)
    const direction = arbDirectionFromRaw(Number(r.dir))
    if (i == null || !direction) continue
    if (direction === 'in') hollarIn[i] += Number(r.raw) / 1e18
    else hollarOut[i] += Number(r.raw) / 1e18
  }
  return { hollarIn, hollarOut }
}

async function hsmTradeSeries(g: ChartGrid): Promise<{ bought: number[]; sold: number[] }> {
  const res = await client.query({
    query: `SELECT ${g.grain.keySql('block_timestamp')} AS k, args_json
            FROM price_data.hsm_activity FINAL
            WHERE event_name = 'Broadcast.Swapped3' AND ${flowBoundsSql}
              AND args_json LIKE '%"HSM"%'`,
    query_params: gridParams(g),
    format: 'JSONEachRow',
  })
  const index = new Map(g.keys.map((k, i) => [k, i]))
  const bought = new Array<number>(g.keys.length).fill(0)
  const sold = new Array<number>(g.keys.length).fill(0)
  for (const r of await res.json<{ k: string; args_json: string }>()) {
    const i = index.get(r.k)
    const cls = classifyHsmSwap(safeJsonObj(r.args_json) as unknown as HsmSwapArgs)
    if (i == null || !cls) continue
    const amt = Number(cls.hollarAmountRaw) / 1e18
    if (cls.direction === 'bought') bought[i] += amt
    else sold[i] += amt
  }
  return { bought, sold }
}

// The dashboard's HSM bars: the last CHART_WINDOW_DAYS UTC days, today inclusive.
function hsmBarsGrid(): ChartGrid {
  return fullChartGrid(DAILY_GRAIN, fillDays(CHART_WINDOW_DAYS, d => d))
}

async function loadArbitrageDaily(): Promise<HollarArbDay[]> {
  const g = hsmBarsGrid()
  const s = await hsmArbitrageSeries(g)
  return g.keys.map((date, i) => ({ date, hollarIn: s.hollarIn[i], hollarOut: s.hollarOut[i] }))
}

async function loadTradesDaily(): Promise<HollarTradeDay[]> {
  const g = hsmBarsGrid()
  const s = await hsmTradeSeries(g)
  return g.keys.map((date, i) => ({ date, bought: s.bought[i], sold: s.sold[i] }))
}

// full-era trends

const HOLLAR_LAUNCH_MONDAY = '2025-09-22' // the genesis mint's week (a Monday)
const HOLLAR_ERC20 = '0x531a654d1696ed52e7275a8cede955e82620f99a'
const ZERO_H160 = '0x0000000000000000000000000000000000000000'
/** The currency reserve's H160, the key its ERC-20 balance is indexed under. */
const CURRENCY_RESERVE_H160 = CURRENCY_RESERVE_ACCOUNT.slice(0, 42)
// The stablecoins HOLLAR competes with: USDC and USDT in every bridged form the
// registry carries (native Polkadot 22/10, Wormhole 21/23 and the older
// Acala-Wormhole USDC 7, Snowbridge 1000766/1000767), HOLLAR itself, and their
// money-market aTokens (aUSDT 1002/1023, aUSDC 1003/1021; HOLLAR's aTokens carry
// no registry id). Yield-bearing dollars (sUSDe, sUSDS, sUSDat, apyUSD), the
// Hydrated pool wrappers (HUSD*), DAI and PRIME are not in it, and neither is a
// plain LP share token, so a deposit into a pool is no stable-to-stable trade.
export const STABLE_SET: readonly number[] = [7, 10, 21, 22, 23, 222, 1002, 1003, 1021, 1023, 1000766, 1000767]

/**
 * The stable set as the pair fold keys a trade's endpoints: each id's price series
 * (priceAssetId), so aUSDT is USDT and a Hydrated wrapper the share it wraps or is.
 * Read at query time — the registry load completes the alias map.
 */
export function stableSeriesIds(): number[] {
  return [...new Set(STABLE_SET.map(priceAssetId))].sort((a, b) => a - b)
}

// ── trend series: one builder per metric, over any ChartGrid ────────────────
//
// The dashboard builds each on its whole-history grid (Monday weeks from launch,
// calendar months, launch days); a chart zoom builds the same one on the window's
// ladder grid (chartWindow.ts). State series carry the state at each bucket's
// END and open a window at the value already standing (the grain folds every
// earlier row into bucket 0); flow series hold their bucket's own rows.

const LAUNCH_SEC = Date.parse(`${HOLLAR_LAUNCH_MONDAY}T00:00:00Z`) / 1000

function hollarWeekGrid(): string[] {
  return WEEKLY_MONDAY_GRAIN.grid(LAUNCH_SEC, Date.now() / 1000)
}
// The HSM reserve history is a stock that moves with every arbitrage, so a
// weekly close would hide most of its motion: days, on the same launch anchor.
function hollarDayGrid(): string[] {
  return DAILY_GRAIN.grid(LAUNCH_SEC, Date.now() / 1000)
}
function hollarMonthChartGrid(): ChartGrid {
  return fullChartGrid(MONTHLY_GRAIN, MONTHLY_GRAIN.grid(LAUNCH_SEC, Date.now() / 1000))
}

// Rows at or after the grid's end are never read; the block bound only prunes.
const stateBoundsSql = (ts: string, height: string) =>
  `${ts} < toDateTime({end:UInt32}) AND ${height} <= {hi:UInt32}`

const raw18 = (s: string | number | null | undefined): number => Math.round(Number(s ?? 0) / 1e18)

/** Weekly/hourly peg band: last close, lowest low, highest high per bucket — day candles on a day-multiple grain, hour candles below. */
export function hollarPegSql(g: ChartGrid): string {
  const table = g.grain.stepSec % 86_400 === 0 ? 'ohlc_1d' : 'ohlc_1h'
  return `
    SELECT k, round(toFloat64(argMax(c, t)), 6) AS close, round(toFloat64(min(l)), 6) AS low, round(toFloat64(max(h)), 6) AS high
    FROM (
      SELECT interval_start AS t, ${g.grain.keySql('interval_start')} AS k,
        argMaxMerge(close_state) AS c, minMerge(low_state) AS l, maxMerge(high_state) AS h
      FROM price_data.${table}
      WHERE asset_id = {id:UInt32} AND interval_start >= toDateTime({from:UInt32}) AND interval_start < toDateTime({end:UInt32})
      GROUP BY interval_start)
    GROUP BY k ORDER BY k`
}

async function pegSeries(g: ChartGrid): Promise<{ close: (number | null)[]; low: (number | null)[]; high: (number | null)[] }> {
  const res = await client.query({ query: hollarPegSql(g), query_params: { ...gridParams(g), id: HOLLAR_ASSET_ID }, format: 'JSONEachRow' })
  const rows = (await res.json<{ k: string; close: number; low: number; high: number }>())
  return {
    close: alignToGrid(g.keys, rows.map(r => ({ k: r.k, v: Number(r.close) }))),
    low: alignToGrid(g.keys, rows.map(r => ({ k: r.k, v: Number(r.low) }))),
    high: alignToGrid(g.keys, rows.map(r => ({ k: r.k, v: Number(r.high) }))),
  }
}

const COMPOSITION_KEYS = ['stableswap', 'omnipool', 'protocol', 'bridged', 'wallets'] as const
type CompositionKey = typeof COMPOSITION_KEYS[number]

/**
 * Supply composition: the running ERC-20 balance per destination class. Tags
 * match on the H160 truncation (first 20 bytes of the substrate account id);
 * modl/sibl prefixes survive the truncation, so bridge sovereigns and pallet pots
 * classify even without a tag row. The deltas are a ReplacingMergeTree read
 * FINAL (a replayed range holds a transfer twice until merged), summed as Int256.
 */
export function hollarCompositionSql(g: ChartGrid): string {
  return `
    WITH tags AS (
      SELECT substring(account_id, 1, 42) AS h, any(label_id) AS lbl
      FROM price_data.account_tags FINAL
      WHERE label_id IN ('stableswap-pools','omnipool','money-market','pallet-pots','treasury','liquidity-mining','incentive-pot','contracts','sovereigns','xyk-pools','lbp-pools')
      GROUP BY h)
    SELECT k,
      ${COMPOSITION_KEYS.map(c => `toString(sum(sumIf(d, cat = '${c}')) OVER (ORDER BY k)) AS ${c}`).join(',\n      ')}
    FROM (
      SELECT
        -- The currency reserve's HOLLAR is its owners' reserved HOLLAR (their
        -- Tokens receipts; CURRENCY_RESERVE_ACCOUNT): wallets, not the protocol.
        multiIf(b.holder = '${CURRENCY_RESERVE_H160}', 'wallets',
                t.lbl = 'stableswap-pools', 'stableswap',
                t.lbl = 'omnipool', 'omnipool',
                t.lbl = 'sovereigns', 'bridged',
                t.lbl != '' OR startsWith(b.holder, '0x6d6f646c') OR startsWith(b.holder, '0x7369626c'), 'protocol',
                'wallets') AS cat,
        ${g.grain.keySql('b.block_timestamp')} AS k, sum(b.balance_delta) AS d
      FROM price_data.erc20_transfer_deltas AS b FINAL
      LEFT JOIN tags t ON b.holder = t.h
      WHERE b.holder != '${ZERO_H160}' AND b.contract_address = '${HOLLAR_ERC20}' AND ${stateBoundsSql('b.block_timestamp', 'b.block_height')}
      GROUP BY cat, k
    ) GROUP BY k ORDER BY k`
}

async function compositionSeries(g: ChartGrid): Promise<Record<CompositionKey, number[]>> {
  const res = await client.query({ query: hollarCompositionSql(g), query_params: gridParams(g), format: 'JSONEachRow' })
  const rows = await res.json<Record<'k' | CompositionKey, string>>()
  const band = (c: CompositionKey) =>
    carryForwardValues(alignToGrid(g.keys, rows.map(r => ({ k: r.k, v: raw18(r[c]) })))).map(v => v ?? 0)
  return Object.fromEntries(COMPOSITION_KEYS.map(c => [c, band(c)])) as Record<CompositionKey, number[]>
}

/**
 * Holders over 0.01 HOLLAR at each bucket end: per-holder running balance, then
 * a running sum of the 0/1 threshold crossings. Integer balances; the threshold
 * is 10^16 wei. The currency reserve is no holder: it holds its owners' reserved
 * HOLLAR (CURRENCY_RESERVE_ACCOUNT).
 */
export function hollarHoldersSql(g: ChartGrid): string {
  return `
    WITH per AS (
      SELECT holder, ${g.grain.keySql('block_timestamp')} AS k, sum(balance_delta) AS d
      FROM price_data.erc20_transfer_deltas FINAL
      WHERE holder NOT IN ('${ZERO_H160}', '${CURRENCY_RESERVE_H160}') AND contract_address = '${HOLLAR_ERC20}' AND ${stateBoundsSql('block_timestamp', 'block_height')}
      GROUP BY holder, k),
    states AS (
      SELECT holder, k, sum(d) OVER (PARTITION BY holder ORDER BY k) AS bal FROM per),
    flagdelta AS (
      SELECT holder, k,
        toInt8(bal > 10000000000000000)
          - lagInFrame(toInt8(bal > 10000000000000000), 1, toInt8(0)) OVER (PARTITION BY holder ORDER BY k
            ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS df
      FROM states)
    SELECT k, toInt64(sum(sum(df)) OVER (ORDER BY k)) AS v
    FROM flagdelta GROUP BY k ORDER BY k`
}

async function holdersSeries(g: ChartGrid): Promise<(number | null)[]> {
  const res = await client.query({ query: hollarHoldersSql(g), query_params: gridParams(g), format: 'JSONEachRow' })
  return carryForwardValues(alignToGrid(g.keys, (await res.json<{ k: string; v: number }>()).map(r => ({ k: r.k, v: Number(r.v) }))))
}

/**
 * HOLLAR debt from the money market's own ledger: every market's HOLLAR
 * variable-debt token keeps each borrower's SCALED debt, which the indexer holds
 * as integer deltas (atoken_scaled_deltas_by_contract, the money-market history's
 * source, sorted by contract so these reads are prefix-bounded) on top of the
 * chain's own balances at the anchor block B0. A debt at a bucket end is that
 * scaled balance times the variable borrow index last emitted at or before the
 * end — the same figure money_market_reserve_state_current states for the head.
 * Borrow, repay, liquidation and the interest accrued in between are all in it;
 * nothing is re-derived from event amounts. The deltas are a ReplacingMergeTree
 * read FINAL; an index resolves duplicates by its argMax over the full key.
 *
 * A bucket ending at or before B0's own block has no stated debt (null): the
 * deltas start after it.
 */
const HOLLAR_DEBT_TOKENS_SQL = `SELECT lower(vdebt) AS vdebt, lower(pool_proxy) AS pool FROM price_data.atoken_reserve_map FINAL WHERE lower(asset_address) = '${HOLLAR_ERC20}'`

function debtDeltasSql(g: ChartGrid): string {
  return `
      tokens AS (${HOLLAR_DEBT_TOKENS_SQL}),
      deltas AS (
        SELECT contract_address AS c, holder, ${g.grain.keySql('block_timestamp')} AS k, scaled_delta AS d
        FROM price_data.atoken_scaled_deltas_by_contract FINAL
        WHERE contract_address IN (SELECT vdebt FROM tokens) AND block_height > {b0:UInt32}
          AND ${stateBoundsSql('block_timestamp', 'block_height')}
        UNION ALL
        SELECT lower(contract_address) AS c, holder, ${g.grain.keySql('toDateTime({b0ts:UInt32})')} AS k, toInt256(argMax(scaled_balance, updated_at)) AS d
        FROM price_data.atoken_scaled_anchor
        WHERE anchor_block = {b0:UInt32} AND holder != '' AND lower(contract_address) IN (SELECT vdebt FROM tokens)
        GROUP BY c, holder
      )`
}

export function hollarDebtSql(g: ChartGrid): string {
  return `
    WITH ${debtDeltasSql(g)}
    SELECT 's' AS kind, t.pool AS pool, x.k AS k, toString(sum(sum(x.d)) OVER (PARTITION BY t.pool ORDER BY x.k)) AS v
    FROM deltas AS x INNER JOIN tokens AS t ON t.vdebt = x.c
    GROUP BY pool, k
    UNION ALL
    SELECT 'i' AS kind, pool_address AS pool, ${g.grain.keySql('block_timestamp')} AS k,
      toString(argMax(variable_borrow_index, tuple(block_height, event_index, ingested_at))) AS v
    FROM price_data.money_market_reserve_indices
    WHERE reserve_address = '${HOLLAR_ERC20}' AND pool_address IN (SELECT pool FROM tokens)
      AND ${stateBoundsSql('block_timestamp', 'block_height')}
    GROUP BY pool, k`
}

/** B0 and its block time: the scaled-debt deltas start after it. */
async function debtAnchor(): Promise<{ b0: number; b0ts: number }> {
  const res = await client.query({
    query: `SELECT toUInt32(max(anchor_block)) AS b0,
              toUInt32((SELECT toUnixTimestamp(max(block_timestamp)) FROM price_data.blocks WHERE block_height = (SELECT max(anchor_block) FROM price_data.atoken_scaled_anchor))) AS b0ts
            FROM price_data.atoken_scaled_anchor`,
    format: 'JSONEachRow',
  })
  const row = (await res.json<{ b0: number; b0ts: number }>())[0]
  return { b0: Number(row?.b0 ?? 0), b0ts: Number(row?.b0ts ?? 0) }
}

const RAY = 10n ** 27n

async function debtSeries(g: ChartGrid): Promise<(number | null)[]> {
  const anchor = await debtAnchor()
  const res = await client.query({ query: hollarDebtSql(g), query_params: { ...gridParams(g), ...anchor }, format: 'JSONEachRow' })
  const rows = await res.json<{ kind: 's' | 'i'; pool: string; k: string; v: string }>()
  const index = new Map(g.keys.map((k, i) => [k, i]))
  const per = new Map<string, { s: (bigint | null)[]; i: (bigint | null)[] }>()
  for (const r of rows) {
    const at = index.get(r.k)
    if (at == null) continue
    let p = per.get(r.pool)
    if (!p) { p = { s: new Array(g.keys.length).fill(null), i: new Array(g.keys.length).fill(null) }; per.set(r.pool, p) }
    p[r.kind][at] = BigInt(r.v)
  }
  const out: (bigint | null)[] = new Array(g.keys.length).fill(null)
  for (const p of per.values()) {
    const idx = carryForwardValues(p.i)
    carryForwardValues(p.s).forEach((scaled, at) => {
      // Aave's rayMul: scaled × index / RAY, half-up.
      if (scaled == null || idx[at] == null) return
      out[at] = (out[at] ?? 0n) + (scaled * idx[at]! + RAY / 2n) / RAY
    })
  }
  return out.map((v, at) => (v == null || grainBucketEndSec(g.grain, g.keys[at]) <= anchor.b0ts ? null : raw18(v.toString())))
}

/**
 * Accounts owing more than 0.5 HOLLAR of scaled debt in any market at each
 * bucket end, on the same ledger. Per (market, borrower): the running scaled
 * balance per bucket and its 0/1 threshold crossings; per borrower: the running
 * count of markets it owes in and ITS crossings; summed, a running count. No grid
 * × borrower cross join — one pass over the deltas.
 */
export function hollarBorrowersSql(g: ChartGrid): string {
  return `
    WITH ${debtDeltasSql(g)},
    per AS (SELECT c, holder, k, sum(d) AS d FROM deltas GROUP BY c, holder, k),
    states AS (SELECT c, holder, k, sum(d) OVER (PARTITION BY c, holder ORDER BY k) AS bal FROM per),
    pf AS (
      SELECT c, holder, k,
        toInt8(bal > 500000000000000000) - lagInFrame(toInt8(bal > 500000000000000000), 1, toInt8(0)) OVER (PARTITION BY c, holder ORDER BY k
          ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS df
      FROM states),
    hn AS (SELECT holder, k, sum(sum(df)) OVER (PARTITION BY holder ORDER BY k) AS markets FROM pf GROUP BY holder, k),
    hflag AS (
      SELECT holder, k,
        toInt8(markets > 0) - lagInFrame(toInt8(markets > 0), 1, toInt8(0)) OVER (PARTITION BY holder ORDER BY k
          ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS df
      FROM hn)
    SELECT k, toInt64(sum(sum(df)) OVER (ORDER BY k)) AS v FROM hflag GROUP BY k ORDER BY k`
}

async function borrowersSeries(g: ChartGrid): Promise<(number | null)[]> {
  const anchor = await debtAnchor()
  const res = await client.query({ query: hollarBorrowersSql(g), query_params: { ...gridParams(g), ...anchor }, format: 'JSONEachRow' })
  return carryForwardValues(alignToGrid(g.keys, (await res.json<{ k: string; v: number }>()).map(r => ({ k: r.k, v: Number(r.v) }))))
    .map((v, at) => (grainBucketEndSec(g.grain, g.keys[at]) <= anchor.b0ts ? null : v))
}

/**
 * Supply by minter: HOLLAR is a GHO-style token, and every mint and burn moves
 * the minting facilitator's bucket level (`FacilitatorBucketLevelUpdated` carries
 * the NEW level), so the levels sum to total supply at every instant. The money
 * market's facilitators are its HOLLAR aTokens — their level is the borrowed
 * PRINCIPAL still outstanding (interest accrues as debt, is never minted, and on
 * repayment goes to the treasury rather than being burned) — and the rest is
 * HOLLAR minted without debt behind it: the HSM's, sold for stablecoins it holds;
 * the Treasury's own, which nothing was sold for; and any other facilitator's (the
 * flash minter's is zero between transactions). Integer levels; a level is
 * absolute, so a replayed event resolves to the same argMax.
 */
export function hollarFacilitatorLevelsSql(g: ChartGrid): string {
  return `
    SELECT lower(JSONExtractString(decoded_args_json, 'facilitatorAddress')) AS f,
      toUInt8(f IN (SELECT lower(atoken) FROM price_data.atoken_reserve_map FINAL WHERE lower(asset_address) = '${HOLLAR_ERC20}')) AS mm,
      ${g.grain.keySql('block_timestamp')} AS k,
      toString(argMax(toUInt256OrZero(JSONExtractString(decoded_args_json, 'newLevel')), tuple(block_height, event_index))) AS lvl
    FROM price_data.raw_money_market_reserves
    WHERE event_name = 'FacilitatorBucketLevelUpdated' AND contract_address = '${HOLLAR_ERC20}'
      AND ${stateBoundsSql('block_timestamp', 'block_height')}
    GROUP BY f, mm, k`
}

const HSM_FACILITATOR = HSM_ACCOUNT.slice(0, 42)

export type HollarSupplyByMinter = {
  borrowed: (number | null)[]
  /** Every facilitator without debt behind it: hsm + treasury + rest. */
  other: (number | null)[]
  hsm: (number | null)[]
  treasury: (number | null)[]
  rest: (number | null)[]
}

async function supplyByMinterSeries(g: ChartGrid): Promise<HollarSupplyByMinter> {
  const res = await client.query({ query: hollarFacilitatorLevelsSql(g), query_params: gridParams(g), format: 'JSONEachRow' })
  const rows = (await res.json<{ f: string; mm: number; k: string; lvl: string }>()).map(r => ({ entity: r.f, mm: Number(r.mm) === 1, k: r.k, raw: BigInt(r.lvl) }))
  const toUnits = (v: bigint | null) => (v == null ? null : raw18(v.toString()))
  const levels = (of: (r: { entity: string; mm: boolean }) => boolean) => sumCarriedStates(g.keys, rows.filter(of)).map(toUnits)
  const borrowed = levels(r => r.mm)
  const other = levels(r => !r.mm)
  // Once any facilitator has a level, another's absent level is a zero, not an unknown.
  const known = (values: (number | null)[]) => values.map((v, i) => v ?? (borrowed[i] != null || other[i] != null ? 0 : null))
  return {
    borrowed: known(borrowed),
    other: known(other),
    hsm: known(levels(r => r.entity === HSM_FACILITATOR)),
    treasury: known(levels(r => r.entity === TREASURY_H160)),
    rest: known(levels(r => !r.mm && r.entity !== HSM_FACILITATOR && r.entity !== TREASURY_H160)),
  }
}

/**
 * Cumulative USD the protocol earned from HOLLAR borrow interest, folded onto the rows'
 * replacement key first: the /revenue figure, so the interest the protocol's own loans
 * owe it (internal_payer) is left out.
 */
export function hollarRevenueSql(g: ChartGrid): string {
  return `
    SELECT k, round(toFloat64(sum(sum(usd)) OVER (ORDER BY k)), 0) AS v
    FROM (
      SELECT ${g.grain.keySql('block_timestamp')} AS k, argMax(amount_usd, computed_at) AS usd
      FROM price_data.revenue_events
      WHERE stream = 'hollar_borrow' AND ${PROTOCOL_REVENUE_PREDICATE_SQL} AND ${stateBoundsSql('block_timestamp', 'block_height')}
      GROUP BY block_height, event_index, leg_index, k)
    GROUP BY k ORDER BY k`
}

async function revenueSeries(g: ChartGrid): Promise<(number | null)[]> {
  const res = await client.query({ query: hollarRevenueSql(g), query_params: gridParams(g), format: 'JSONEachRow' })
  return carryForwardValues(alignToGrid(g.keys, (await res.json<{ k: string; v: number }>()).map(r => ({ k: r.k, v: Number(r.v) }))))
}

/**
 * HOLLAR sitting in its stableswap pools (discovered by has(asset_ids, 222),
 * never a hardcoded pool list) and in the Omnipool: each pool's last sampled
 * reserve per bucket on the 600-block state-history grid, carried forward per
 * pool, summed.
 */
export function hollarDepthSql(g: ChartGrid): string {
  return `
    SELECT 'ss' AS venue, toString(pool_id) AS pool, ${g.grain.keySql('block_timestamp')} AS k,
      argMax(reserves_raw[indexOf(asset_ids, {id:UInt32})], block_height) AS raw
    FROM price_data.stableswap_pool_state_history
    WHERE has(asset_ids, {id:UInt32}) AND ${stateBoundsSql('block_timestamp', 'block_height')}
    GROUP BY pool, k
    UNION ALL
    SELECT 'om' AS venue, '0' AS pool, ${g.grain.keySql('block_timestamp')} AS k, argMax(reserve_raw, block_height) AS raw
    FROM price_data.omnipool_pool_state_history
    WHERE asset_id = {id:UInt32} AND ${stateBoundsSql('block_timestamp', 'block_height')}
    GROUP BY k`
}

async function depthSeries(g: ChartGrid): Promise<{ stableswap: (number | null)[]; omnipool: (number | null)[] }> {
  const res = await client.query({ query: hollarDepthSql(g), query_params: { ...gridParams(g), id: HOLLAR_ASSET_ID }, format: 'JSONEachRow' })
  const rows = (await res.json<{ venue: string; pool: string; k: string; raw: string }>()).map(r => ({ venue: r.venue, entity: r.pool, k: r.k, raw: BigInt(r.raw || '0') }))
  const venue = (v: string) => sumCarriedStates(g.keys, rows.filter(r => r.venue === v)).map(x => (x == null ? null : raw18(x.toString())))
  return { stableswap: venue('ss'), omnipool: venue('om') }
}

/**
 * HOLLAR's share of stable-vs-stable trading per bucket: of the trades that swap
 * one stablecoin for another, the part in which HOLLAR is one of the two sides.
 *
 * A trade is the pair fold's (pair_volume_5min, services/pairVolume.ts): the routed
 * volume's netted trade — fills grouped into their Router operation, the
 * Omnipool's hub hop folded into its partner, intermediates cancelled — belonging
 * to the pair of its two net endpoints, valued once at event time (the larger of
 * its two sides), whole-trade aToken wraps dropped. So a route through several
 * pools counts once, at its boundaries, and a DOT → USDT → HOLLAR route is no
 * stable trade at all. Both sides of the ratio are the same trades of the same
 * window: the numerator the pairs with HOLLAR as an endpoint, the denominator
 * every pair with both endpoints in the stable set — HOLLAR beside USDT, and
 * USDT beside USDC, at equal size is 50 %. Summing each stable's own legs instead
 * counts a HOLLAR → USDT trade for HOLLAR and again for USDT, so HOLLAR in every
 * stable trade read 50 % (and any DOT → USDT trade padded the denominator).
 *
 * A FLOW: only the window's 5-minute rows are read, FINAL resolving the fold's
 * replacement key. The fold runs hourly, so the hours it has not folded yet (an
 * hour or two behind the head) are in no bucket: a ratio of the folded trades,
 * and an unfolded hour reads as no share rather than as zero.
 */
export function hollarStableShareSql(g: ChartGrid = hollarMonthChartGrid(), stableIds: readonly number[] = stableSeriesIds()): string {
  const ids = stableIds.join(',')
  return `
        SELECT ${g.grain.keySql('interval_start')} AS k, asset_lo AS lo, asset_hi AS hi, toString(sum(volume_usd)) AS usd
        FROM ${PAIR_VOLUME_5MIN_TABLE} FINAL
        WHERE asset_lo IN (${ids}) AND asset_hi IN (${ids})
          AND interval_start >= toDateTime({from:UInt32}) AND interval_start < toDateTime({end:UInt32})
        GROUP BY k, lo, hi`
}

/**
 * The share per bucket from the pair rows: the volume of the stable-to-stable
 * pairs with `hollarId` as an endpoint over the volume of every stable-to-stable
 * pair, in percent to one decimal. Each row is a pair's trades, each trade in
 * exactly one row, so no trade is counted twice. A bucket whose stable trades
 * carry no value states no share.
 */
export function foldStableShare(
  rows: readonly { k: string; lo: number | string; hi: number | string; usd: string }[],
  stableIds: ReadonlySet<number>,
  hollarId: number,
): { k: string; v: number }[] {
  const byKey = new Map<string, { hollar: bigint; all: bigint }>()
  for (const r of rows) {
    const lo = Number(r.lo), hi = Number(r.hi)
    if (!stableIds.has(lo) || !stableIds.has(hi)) continue
    const usd = scaledUsd(r.usd)
    const acc = byKey.get(r.k) ?? { hollar: 0n, all: 0n }
    acc.all += usd
    if (lo === hollarId || hi === hollarId) acc.hollar += usd
    byKey.set(r.k, acc)
  }
  const out: { k: string; v: number }[] = []
  for (const [k, { hollar, all }] of byKey) {
    if (all <= 0n) continue
    // Exact to the 1e-6 percent, then rounded to the one decimal shown.
    out.push({ k, v: Math.round(Number((hollar * 100_000_000n) / all) / 100_000) / 10 })
  }
  return out
}

async function stableShareSeries(g: ChartGrid): Promise<(number | null)[]> {
  const ids = stableSeriesIds()
  const res = await client.query({ query: hollarStableShareSql(g, ids), query_params: gridParams(g), format: 'JSONEachRow' })
  const rows = await res.json<{ k: string; lo: number | string; hi: number | string; usd: string }>()
  return alignToGrid(g.keys, foldStableShare(rows.map(r => ({ ...r, k: String(r.k) })), new Set(ids), priceAssetId(HOLLAR_ASSET_ID)))
}

async function loadHollarTrends(): Promise<HollarTrends> {
  return cachedSwr('explorer:hollar-trends:model', 3_600_000, 48 * 3_600_000, async () => {
    const weeks = hollarWeekGrid()
    const wg = fullChartGrid(WEEKLY_MONDAY_GRAIN, weeks)
    const mg = hollarMonthChartGrid()
    const pegStatsQuery = client.query({
      query: `
        SELECT
          round(100 * countIf(abs(c - 1) <= 0.0050) / count(), 1) AS up50,
          round(100 * countIf(abs(c - 1) <= 0.0025) / count(), 1) AS up25,
          round(max(greatest(abs(l - 1), abs(h - 1))) * 10000, 1) AS maxdev
        FROM (
          SELECT toFloat64(argMaxMerge(close_state)) AS c, toFloat64(minMerge(low_state)) AS l, toFloat64(maxMerge(high_state)) AS h
          FROM price_data.ohlc_1d WHERE asset_id = {id:UInt32} GROUP BY interval_start
        )`,
      query_params: { id: HOLLAR_ASSET_ID },
      format: 'JSONEachRow',
    })
    // Borrow-rate steps per market (3 values ever — cards, not a chart).
    const ratesQuery = client.query({
      query: `
        SELECT contract_address AS pool,
          round(toFloat64(JSONExtractString(decoded_args_json, 'variableBorrowRate')) / 1e25, 3) AS pct,
          toString(min(toDate(block_timestamp))) AS since
        FROM price_data.raw_evm_logs
        WHERE event_name = 'ReserveDataUpdated' AND has(assets, '${HOLLAR_ERC20}')
        GROUP BY pool, pct ORDER BY pool, since`,
      format: 'JSONEachRow',
    })

    const [composition, holders, peg, debt, borrowers, supplyByMinter, revenueCumUsd, depth, stableSharePct, pegStatsRes, ratesRes] = await Promise.all([
      compositionSeries(wg), holdersSeries(wg), pegSeries(wg), debtSeries(wg), borrowersSeries(wg), supplyByMinterSeries(wg),
      revenueSeries(wg), depthSeries(wg), stableShareSeries(mg), pegStatsQuery, ratesQuery,
    ])
    const pegStatsRow = (await pegStatsRes.json<{ up50: number; up25: number; maxdev: number }>())[0]
    const ratesRows = (await ratesRes.json<{ pool: string; pct: number; since: string }>())
      .map(r => ({ pool: String(r.pool), pct: Number(r.pct), since: String(r.since) }))

    // Rate cards, one per market that lists HOLLAR — named and ordered by the
    // configured market set, the same names the money-market pages use, because
    // every isolated market sets its own borrow rate. A pool the deployment does
    // not configure is still shown, under its address, rather than borrowing a
    // neighbour's name. Within a market the last step is current.
    const marketOrder = new Map(mmMarkets().map((m, i) => [m.poolProxy, { label: m.label, order: i }]))
    const marketOf = (pool: string) =>
      marketOrder.get(pool.toLowerCase()) ?? { label: `${pool.slice(0, 8)}…`, order: marketOrder.size }
    const rates = [...new Set(ratesRows.map(r => r.pool))]
      .sort((a, b) => marketOf(a).order - marketOf(b).order || (a < b ? -1 : 1))
      .map(pool => {
        const steps = ratesRows.filter(r => r.pool === pool).sort((a, b) => (a.since < b.since ? -1 : 1))
        const cur = steps[steps.length - 1]
        return {
          label: marketOf(pool).label,
          pct: cur.pct,
          prevPct: steps.length > 1 ? steps[steps.length - 2].pct : null,
          since: cur.since,
        }
      })

    return {
      weeks,
      composition,
      holders,
      peg,
      debt,
      borrowers,
      supplyByMinter,
      revenueCumUsd,
      depth,
      months: mg.keys,
      stableSharePct,
      pegStats: pegStatsRow ? { uptime50Pct: Number(pegStatsRow.up50), uptime25Pct: Number(pegStatsRow.up25), maxAbsDevBps: Number(pegStatsRow.maxdev) } : null,
      rates,
    }
  })
}

// ── chart-zoom windows ──────────────────────────────────────────────────────

/** Every zoomable /hollar chart, by the id the window route takes. */
export const HOLLAR_WINDOW_CHARTS = [
  'peg', 'supply', 'holders', 'hsmReserves', 'supplyByMinter', 'borrowers', 'revenue', 'share', 'depth', 'hsmArbitrage', 'hsmTrades',
] as const
export type HollarWindowChart = typeof HOLLAR_WINDOW_CHARTS[number]

const WINDOW_BUILDERS: Record<HollarWindowChart, (g: ChartGrid) => Promise<Record<string, (number | null)[]>>> = {
  peg: pegSeries,
  supply: compositionSeries,
  holders: async g => ({ holders: await holdersSeries(g) }),
  // Keyed by the display asset id, the key the dashboard's bands carry.
  hsmReserves: async g => Object.fromEntries((await loadHsmReserveHistory(g)).map(s => [String(s.asset.assetId), s.values])),
  supplyByMinter: supplyByMinterSeries,
  borrowers: async g => ({ borrowers: await borrowersSeries(g) }),
  revenue: async g => ({ revenueCumUsd: await revenueSeries(g) }),
  share: async g => ({ stableSharePct: await stableShareSeries(g) }),
  depth: depthSeries,
  hsmArbitrage: hsmArbitrageSeries,
  hsmTrades: hsmTradeSeries,
}

/**
 * One /hollar chart rebuilt over a zoom window on the finest ladder grain that
 * fits `points` (never below an hour), by the same builder the dashboard's coarse
 * series uses.
 */
export function getHollarChartWindow(chart: HollarWindowChart, req: ChartWindowRequest): Promise<ChartWindowResponse> {
  return serveChartWindow(client, 'hollar', chart, req, { startSec: LAUNCH_SEC }, WINDOW_BUILDERS[chart])
}

// dashboard payload

// Fresh five minutes and rebuilt as that closes by the dashboard warm-up
// (dashboardWarmup.ts), so a reader sees a build at most that old; the 48 h stale
// window only covers failing builds, and `generatedAt` states the age either way.
const HOLLAR_DASHBOARD_KEY = 'explorer:hollar-dashboard:model'
export const HOLLAR_DASHBOARD_FRESH_MS = 300_000
const HOLLAR_DASHBOARD_STALE_MS = 48 * 3_600_000

export async function getHollarDashboard(): Promise<HollarDashboard> {
  return cachedSwr(HOLLAR_DASHBOARD_KEY, HOLLAR_DASHBOARD_FRESH_MS, HOLLAR_DASHBOARD_STALE_MS, buildHollarDashboard)
}

/** Rebuild the dashboard now and install it (the warm-up). */
export function refreshHollarDashboard(): Promise<HollarDashboard> {
  return cacheRefresh(HOLLAR_DASHBOARD_KEY, HOLLAR_DASHBOARD_FRESH_MS, HOLLAR_DASHBOARD_STALE_MS, buildHollarDashboard)
}

export const hollarDashboardWarmup: WarmedDashboard = { name: 'hollar', key: HOLLAR_DASHBOARD_KEY, refresh: refreshHollarDashboard }

async function buildHollarDashboard(): Promise<HollarDashboard> {
  // When the build began: every section below is read at or after it.
  const generatedAt = new Date().toISOString()
  const reserveGrid = fullChartGrid(DAILY_GRAIN, hollarDayGrid())
  const [prices, peg, supplyRaw, stablePools, collateralEvents, lastArbByAsset, arbitrageDaily, tradesDaily, trends, reserveSeries] = await Promise.all([
    ensurePrices(), loadPeg(), loadSupply(), loadHollarStablePools(), loadHsmCollateralEvents(), loadLastArbByAsset(), loadArbitrageDaily(), loadTradesDaily(), loadHollarTrends(),
    loadHsmReserveHistory(reserveGrid),
  ])
  const px = prices.get(HOLLAR_ASSET_ID)

  const folded = foldHsmCollateralParams(collateralEvents)
  const holdings = await loadHsmHoldings([...folded.keys()])
  const collaterals: HollarCollateral[] = [...folded.values()]
    .map(c => {
      const a = asset(c.assetId)
      const holdRaw = holdings.get(c.assetId) ?? '0'
      const lastArb = lastArbByAsset.get(c.assetId)
      return {
        asset: a,
        poolId: c.poolId ?? 0,
        holdings: holdRaw,
        holdingsUsd: usdOf(prices, c.assetId, holdRaw, a.decimals),
        purchaseFeePct: c.purchaseFeePermill / 1e6 * 100,
        buyBackFeePct: c.buyBackFeePermill / 1e6 * 100,
        maxBuyPrice: Number(c.maxBuyPriceCoefficientRaw) / 1e18,
        buybackRatePct: c.buybackRatePerbill / 1e9 * 100,
        maxInHolding: c.maxInHoldingRaw,
        lastArbTs: lastArb?.ts ?? null,
        lastArbDirection: lastArb?.direction ?? null,
      }
    })
    .sort((x, y) => x.poolId - y.poolId)
  const totalHoldingsUsd = collaterals.reduce((s, c) => s + (c.holdingsUsd ?? 0), 0)

  let lastArb: HollarDashboard['hsm']['lastArb'] = null
  for (const [assetId, v] of lastArbByAsset) {
    if (!lastArb || v.ts > lastArb.ts) lastArb = { ts: v.ts, direction: v.direction, asset: asset(assetId), hollarAmount: v.hollarAmount }
  }

  const inStablepools = stablePools.reduce((s, p) => s + Number(p.hollarRaw) / 1e18, 0)
  // Clamp — the block-snapshot (pool reserves) and the erc20 balance snapshot
  // (omnipool/total) refresh on independent cadences, so a few seconds of
  // timing skew could otherwise show a small negative "other".
  const other = Math.max(0, supplyRaw.total - inStablepools - supplyRaw.omnipool)

  const pools: HollarPool[] = stablePools
    .map(p => {
      const hollarAmount = Number(p.hollarRaw) / 1e18
      const hollarUsd = px ? hollarAmount * px.price : null
      const partners = p.partners.map(pt => {
        const partnerAsset = asset(pt.assetId)
        const partnerAmount = Number(pt.raw) / 10 ** partnerAsset.decimals
        const partnerPrice = prices.get(pt.assetId)?.price ?? null
        const partnerUsd = partnerPrice != null ? partnerAmount * partnerPrice : null
        return { asset: partnerAsset, amount: partnerAmount, usd: partnerUsd }
      })
      // tvlUsd is only set when hollarUsd AND every partner side is priced,
      // so hollarUsd is guaranteed non-null wherever tvlUsd is truthy (and
      // tvlUsd > 0 rules out a division by zero).
      const allPartnersPriced = partners.every(pt => pt.usd != null)
      const partnersUsd = partners.reduce((s, pt) => s + (pt.usd ?? 0), 0)
      const tvlUsd = hollarUsd != null && allPartnersPriced ? hollarUsd + partnersUsd : null
      const hollarSharePct = tvlUsd && hollarUsd != null ? hollarUsd / tvlUsd * 100 : null
      return {
        poolId: p.poolId,
        tvlUsd,
        hollar: { amount: hollarAmount, usd: hollarUsd },
        partners,
        hollarSharePct,
      }
    })
    .sort((x, y) => x.poolId - y.poolId)

  return {
    price: px?.price ?? null,
    change24h: px?.change24h ?? null,
    pegDeviationBps: px ? (px.price - 1) * 10000 : null,
    peg,
    supply: { total: supplyRaw.total, holders: supplyRaw.holders, inStablepools, inOmnipool: supplyRaw.omnipool, other },
    hsm: {
      totalHoldingsUsd, collaterals,
      reserveHistory: { days: reserveGrid.keys, series: reserveSeries },
      arbitrageDaily, tradesDaily, lastArb,
    },
    pools,
    stablepoolTvlUsd: stablepoolTvlUsd(pools),
    trends,
    generatedAt,
  }
}

import { z } from 'zod'
import { userLine } from '../format/untrusted.ts'
import { formatParam, type ToolContext, type ToolDefinition, type ToolError, type ToolOutput } from '../toolTypes.ts'
import { invalidArgument, toolErrorFromUpstream } from '../errors.ts'
import type {
  AccountRef, AssetRef, PlatformVolume, PoolListEntry, PoolsIndex, RevenueDashboard, StakerDistributions, UserRevenueSummary,
} from '../types.ts'
import { CUT_NOTE, WINDOW_KEYS, WINDOW_LABEL, changeCell, ratioPct, venueLabel } from '../format/volume.ts'
import { DASH, formatAmount, formatCount, formatNumber, formatPercent, formatPercentChange, formatUnitsFixed, formatUsd, scaleAmount } from '../format/units.ts'
import { bilWaitText, formatTime, formatUnixSeconds, relativeAge, type BilWait } from '../format/time.ts'
import { accountLabel, accountUrl, assetLabel, assetLabelWithId, assetUrl, explorerLink, poolUrl, v3PoolUrl } from '../format/refs.ts'
import { bullets, h2, h3, joinBlocks, kv, note, table } from '../format/md.ts'
import { HUB_DECIMALS, HUB_SYMBOL, failure, fit, output, parseInput } from './shared.ts'
// One definition of "is this asset at or over its weight cap", shared with the
// pool tool so the two Omnipool tables cannot disagree.
import { capMarker, nestedTvlNote } from './pools.ts'

/* ============ shapes types.ts does not mirror ============ */

interface RevenueFlowItem { stream: string; block: number; t: number; eventIndex: number; legIndex: number; account: AccountRef | null; assetId: number; usd: number }
interface RevenueFlow { items: RevenueFlowItem[]; drips: { key: string; label: string; stream: string; usdPerBlock: number }[]; cursor: string; head: number; blockSeconds: number }

interface HdxDashboard {
  price: number | null
  change24h: number | null
  supply: {
    totalHdx: number; protocolHdx: number; userHdx: number; holders: number
    // The exact planck figures behind totalHdx and issuanceHdx; absent from an older api.
    totalRaw?: string | null; issuanceRaw?: string | null
    // Absent from an api older than the issuance read.
    issuanceHdx?: number | null; issuanceBlock?: number | null
  }
  cohorts: { key: string; label: string; minPct: number; minHdx: number; accounts: number; totalHdx: number }[]
  locks: { types: { key: string; label: string; accounts: number; totalHdx: number }[]; totalLockedHdx: number; lockedPctOfUser: number; vestedUnclaimedHdx: number; snapshotAt: string }
  unlocks: {
    buckets: { label: string; fromTs: string; toTs: string; gigahdx: number; vesting: number; vote: number; other: number }[]
    laterHdx: Record<string, number>
    unlockableNowHdx: number
    nowHdx: Record<string, number>
    activeVoteHdx: number
    stakingAnytimeHdx: number
    gigaPending: { count: number; totalHdx: number; nextUnlockTs: string | null; maturedCount: number; maturedHdx: number } | null
  }
  flows: {
    daily: { date: string; buyHdx: number; sellHdx: number; buyers: number; sellers: number }[]
    dca: { buy: { orders: number; hdxPerDay: number }; sell: { orders: number; hdxPerDay: number } }
  }
  churn: { weekly: { weekStart: string; newHolders: number; exitedHolders: number }[] }
  topMovers: { accumulators: HdxMover[]; distributors: HdxMover[] }
  gigaMarket: { asset: AssetRef; supplied: number; suppliedUsd: number; debt: number; debtUsd: number; suppliers: number; borrowers: number }[] | null
  generatedAt?: string
}
interface HdxMover { account: AccountRef; balanceHdx: number; boughtHdx: number; soldHdx: number; netHdx: number }

interface HollarDashboard {
  price: number | null
  change24h: number | null
  pegDeviationBps: number | null
  peg: { within25bpsPct: number; maxDevBps: number; min30d: number; max30d: number; hourly: { ts: string; close: number }[] }
  supply: { total: number; holders: number; inStablepools: number; inOmnipool: number; other: number }
  hsm: {
    totalHoldingsUsd: number
    collaterals: {
      asset: AssetRef; poolId: number | null; holdings: string; holdingsUsd: number | null
      purchaseFeePct: number | null; buyBackFeePct: number | null; maxBuyPrice: number | null
      buybackRatePct: number | null; maxInHolding: string | null
      lastArbTs: string | null; lastArbDirection: string | null
    }[]
    lastArb: { ts: string; direction: string; asset: AssetRef; hollarAmount: number } | null
  }
  pools: { poolId: number; tvlUsd: number | null; hollar: { amount: number; usd: number }; partners: { asset: AssetRef; amount: number; usd: number }[]; hollarSharePct: number | null }[]
  generatedAt?: string
}

interface IceBp { p10: number | null; p50: number | null; p90: number | null }
interface IceRoutingEntry { kind: string; assets: AssetRef[][]; contracts: string[]; state: 'Included' | 'Excluded'; block: number }
interface IceDashboard {
  status: { solverMode: string; protocolFeePpm: number | null; dcaMigrationEnabled: boolean; dcaRetiredAtBlock?: number | null; asOfBlock: number | null; uniswapV3?: Record<string, string>; routing?: IceRoutingEntry[] }
  allTime?: { intents: number; limit: number; dca: number; owners: number }
  openOrders: { total: number; limit: number; dca: number; byAsset: { asset: AssetRef; reserved: string; reservedUsd: number | null; orders: number }[] }
  fillsPerDay: { day: string; fills: number; solutions: number; usd: number; matchedUsd: number; routedUsd: number }[]
  traders?: number
  unpricedFills?: number
  topTraders?: { account: AccountRef; fills: number; usd: number }[]
  quality: { medianTimeToFillSec: number | null; medianBlocksToFill?: number | null; partialShare: number | null; cancelRate: number | null; expiryRate: number | null; priceVsLimitBp: IceBp | null; priceVsLimitBpImmediate?: IceBp & { fills: number }; priceVsLimitBpResting?: IceBp & { fills: number } }
  feeRevenue: { perDay: { day: string; usd: number }[]; potHoldings: { asset: AssetRef; amount: string; valueUsd: number | null }[] }
  migration: { migrated: number; cancelled: number; remainingSchedules: number }
  topPairs: { assetIn: AssetRef; assetOut: AssetRef; fills: number; usd: number }[]
  generatedAt: string
}

interface SecurityFuse {
  asset: AssetRef; status: string; limit: string; used: string; limitUsd: number | null; usedUsd: number | null
  headroom: string; usagePct: number | null; untilBlock: number | null; periodEndBlock: number | null
  category: string; lockdownCount: number
}
interface SecurityPerBlockRow {
  asset: AssetRef; reserve: string; reserveUsd: number | null
  tradeLimitPct: number; addLimitPct: number; removeLimitPct: number
  peakPressurePct: number | null; peakBlockHeight: number | null; overridden: boolean; tradable: string[]
}
interface SecurityMarket { key: string; label: string; role: string; borrowers: number; debtUsd: number; collateralUsd: number; badDebtUsd: number; nearLiquidationDebtUsd: number | null }
interface SecurityDashboard {
  head: { blockHeight: number; blockTimestamp: string }
  chainBlock: number | null
  /**
   * The chain-wide egress accumulator. `limit` and `used` are **HDX**, not USD —
   * `WithdrawMeter` in explorer-ui/src/pages/Security.tsx prints them as
   * `used / limit HDX` — and every withdrawal is converted into HDX at its
   * ten-minute oracle price along its route, falling back to the fixed
   * fee-payment price where no route exists.
   */
  withdraw: {
    configured: boolean; limit: number | null; used: number | null; usagePct: number | null
    windowMs: number | null; lastCreditedMs?: number | null; lockdownUntilMs: number | null
    everTripped: boolean; externalAssetCount: number
  }
  fuses: { periodBlocks: number; rows: SecurityFuse[]; lockedCount: number; frozenCount: number; lockdownTotal: number; releaseTotal: number }
  perBlock: { defaultTradePct: number; defaultAddPct: number | null; defaultRemovePct: number | null; rows: SecurityPerBlockRow[]; peakWindowDays: number }
  trips: { total: number; enforcementTotal: number; directTotal: number; nestedTotal: number; byError: { name: string; count: number; enforcement: boolean }[] }
  freezes: { paused: { pallet: string; call: string; pausedAtTimestamp: string }[]; hubTradability: string[]; omnipool: unknown[]; omnipoolAssetCount: number; delisted: unknown[]; stableswap: unknown[] }
  risk: { windowDays: number; markets: SecurityMarket[]; liquidations: { day: number; week: number; month: number; total: number; lastTimestamp: string | null } }
  runtime: { specVersion: number; upgrades: number; lastUpgrade: { blockHeight: number; blockTimestamp: string } | null }
  timeline: { kind: string; label: string; detail: string | null; blockHeight: number; blockTimestamp: string; asset: AssetRef | null }[]
  guardians: { techCommittee: { size: number; majority: number; superMajority: number }; outstandingWhitelisted: { callHash: string; blockTimestamp: string }[] }
  /** `indexBehind`: Hydration's index trailed the chain when supply was read, so a shortfall then is `unverified`, not a deficit. */
  wormhole: { assets: number; lockedUsd: number; issuanceUsd: number; inflightCount: number; queuedCount: number; worstStatus: string; deficitUsd: number; surplusUsd: number; asOf: string; indexBehind?: boolean } | null
}

interface OmnipoolAsset { asset: AssetRef; reserve: string; reserveUsd: number | null; hubReserve: string; weightPct: number | null; capPct: number | null; tradable: string[] }
interface OmnipoolResponse { account: AccountRef; tvlUsd: number | null; assetCount: number; hubReserveTotal: string; lrnaPrice: number | null; assets: OmnipoolAsset[] }

/* ============ constants ============ */

// The bond families' dashboards: one per explorer bond family (bonds.ts BOND_FAMILIES,
// mirrored here because this tree imports nothing outside itself — a test pins the two
// lists equal). The dashboard name is `<family>-bonds`, its page `/<family>-bonds`.
export const BOND_DASHBOARD_FAMILIES = ['hollar', 'hdx'] as const
type BondDashboardName = `${typeof BOND_DASHBOARD_FAMILIES[number]}-bonds`
const BOND_DASHBOARDS = BOND_DASHBOARD_FAMILIES.map(f => `${f}-bonds` as BondDashboardName)
const DASHBOARDS = ['revenue', 'hdx', 'hollar', 'ice', 'juicer', 'bil', ...BOND_DASHBOARDS, 'security', 'liquidity', 'volume'] as [string, ...string[]]
type Dashboard = typeof DASHBOARDS[number]
const RANGES = ['30d', '1y', 'all'] as const


const hdx = (n: number | null | undefined): string =>
  n == null || !Number.isFinite(n) ? DASH : `${formatNumber(n)} HDX`

/**
 * The two HDX supply figures differ by a few thousand HDX on ~6.4B, which the
 * rough scale renders identically, so each is stated to the hundredth beside its
 * rough value and the issuance line names the gap exactly (BigInt over the planck
 * figures; the scaled numbers when an older api sends no raw ones).
 */
const HDX_DECIMALS = 12
const hdxFixed = (raw: string | null | undefined, n: number | null | undefined): string => {
  if (n == null || !Number.isFinite(n)) return DASH
  const fixed = raw ? formatUnitsFixed(raw, HDX_DECIMALS) : DASH
  return `${formatNumber(n)} HDX (${fixed !== DASH ? fixed : n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} HDX)`
}
/** How far the issuance counter stands from the accounts' sum, as a phrase: "4,060.84 HDX below the accounts' sum". */
function hdxSupplyGap(s: HdxDashboard['supply']): string {
  let gap: string | null = null
  let above = false
  if (s.totalRaw && s.issuanceRaw && /^\d+$/.test(s.totalRaw) && /^\d+$/.test(s.issuanceRaw)) {
    const d = BigInt(s.totalRaw) - BigInt(s.issuanceRaw)
    above = d < 0n
    gap = formatUnitsFixed((above ? -d : d).toString(), HDX_DECIMALS)
  } else if (s.issuanceHdx != null && Number.isFinite(s.totalHdx - s.issuanceHdx)) {
    const d = s.totalHdx - s.issuanceHdx
    above = d < 0
    gap = Math.abs(d).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  }
  return gap == null ? "below the accounts' sum" : `${gap} HDX ${above ? 'above' : 'below'} the accounts' sum`
}

const omnipoolPageUrl = (base: string): string => `${base.replace(/\/+$/, '')}/omnipool`
const liquidityPageUrl = (base: string): string => `${base.replace(/\/+$/, '')}/liquidity`
const volumePageUrl = (base: string): string => `${base.replace(/\/+$/, '')}/volume`
const intentsPageUrl = (base: string): string => `${base.replace(/\/+$/, '')}/intents`
const juicerPageUrl = (base: string): string => `${base.replace(/\/+$/, '')}/juicer`
const bilPageUrl = (base: string): string => `${base.replace(/\/+$/, '')}/bil`
const bondsPageUrl = (base: string, family: string): string => `${base.replace(/\/+$/, '')}/${family}-bonds`

/* ============ description ============ */

const DESCRIPTION = `The protocol's own dashboards: headline figures plus top-N tables. 'dashboard' picks one:

- 'revenue' — what the protocol earns: day/week/month/all-time totals, the split by stream (HOLLAR borrow interest net of the Juicer borrow discount, Omnipool asset and protocol fees, liquidation penalties, HSM, Juicer fees, network and XCM fees, Uniswap v3 fees, asset reserve), top generating accounts, live per-block accrual, HDX distributed to stakers from the three pots. 'range' (30d / 1y / all) applies here only.
- 'hdx' — price and 24H move, total/protocol/user supply (the total is every account's HDX summed; the chain's TotalIssuance counter is stated beside it), holder cohorts, every lock type, the unlock schedule (unlockable NOW vs scheduled), buy/sell flow and DCA pressure, top accumulators and distributors.
- 'hollar' — price, peg deviation (bps), share of 30 days within 25 bps, where supply lives, the HSM's collateral with purchase and buy-back parameters, the pools quoting it.
- 'ice' — the intent/solver layer: solver mode, fee and routing overrides, open limit and DCA orders with reserved capital, fills per day (matched vs routed, valued at settlement), execution quality (blocks to fill, partial and cancel rates, price vs limit in bps), top traders and pairs, fee revenue. Individual intents: get_activity type=intent or inspect_entity.
- 'juicer' — the Juicer vaults: TVL and cap, est. APY (official formula), Main and PRIME-loop health, top positions, withdrawals, activity since launch.
- 'bil' — Brazilian Invoice Loans: NAV (BIL and uBIL valued at it), stated vs realized APY, TVL and cap, maturity ladder, redemption queue and wait, borrowing against BIL, pool 10055's premium to NAV.
- 'hollar-bonds'/'hdx-bonds' — Treasury bonds by round: yield, sales, redemptions, holders (HDX's sold for DOT via LBP, yield in HDX). Buys: get_activity type=bond.
- 'security' — egress usage vs limit, per-asset deposit limits and distance to lockdown, the Omnipool's per-block allowances and peak pressure, circuit-breaker trips, what is paused, lending-market solvency, runtime version, the Technical Committee, Wormhole backing.
- 'liquidity' — the TVL split across Omnipool, stableswaps, XYK and Uniswap v3, then the Omnipool asset by asset with each weight against its CAP.
- 'volume' — 24H/7D/30D with change: ROUTED (each trade once, netted — the DefiLlama figure), then per VENUE (each fill in its pool; sums to MORE than routed — never mix them), then 7D top pools (volume/TVL), assets and traders.

Raw series are never returned: they collapse to first/last/high/low with their window, tables to top rows. Revenue timestamps are UNIX SECONDS upstream; all render as UTC.

Prefer get_network_status for liveness, get_money_market for one account's lending risk ('security' never sizes an account), get_pools for one pool, get_asset for one token.`


/* ============ juicer ============ */

interface JuicerPositionRow { account: AccountRef; totalShares: string; totalAssets: string | null; totalUsd: number | null; shares: string; share: number | null; inWithdrawal: string }
interface JuicerWithdrawalRow { requestId: number; owner: AccountRef; shares: string; status: string; requestedAt: string; eligibleAt: string | null; assets: string | null; valueUsd: number | null }
interface JuicerVaultRow {
  vault: AccountRef; name: string; shareAsset: AssetRef; collateral: AssetRef; status: string
  tvl: string | null; tvlUsd: number | null; cap: string | null; remaining: string | null; staying?: string | null; leaving?: string | null
  apyPct: number | null; runRateApyPct: number | null; deployedFraction: number | null; maxLtvBps: number | null; targetLtvBps: number | null
  releverLtvBps: number | null; deleverLtvBps: number | null; liquidationThresholdBps?: number | null
  main: { collateralUsd: number | null; debtUsd: number | null; healthFactor: number | null; ltv: number | null } | null
  protocolFeeBps: number | null; mainDiscountBps: number | null; withdrawalDelaySec: number | null; holders: number | null
  positions: JuicerPositionRow[]; withdrawals: JuicerWithdrawalRow[]
}
interface JuicerDashboard {
  generatedAt: string; asOfBlock: number | null; launchBlock: number | null
  vaults: JuicerVaultRow[]
  loop: { account: AccountRef; collateralUsd: number | null; debtUsd: number | null; healthFactor: number | null; targetHf: number | null; leverage: number | null; targetLeverage: number | null; borrowRatePct: number | null; loopDiscountBps: number | null; primeSupplyApyPct: number | null; emergencyPaused: boolean | null } | null
  totals: { tvlUsd: number | null; depositors: number; deposits: number; depositsUsd: number; withdrawals: number; claims: number; claimsUsd: number; harvests: number; harvestsUsd: number; rebalances: number; unpricedRows: number }
  perDay: { day: string; deposits: number; depositsUsd: number; withdrawals: number; claims: number; claimsUsd: number; harvestsUsd: number; rebalances: number }[]
}
const pctOfBps = (b: number | null | undefined): string | null => b == null ? null : formatPercent(b / 100)

function renderJuicer(d: JuicerDashboard, ctx: ToolContext): string {
  const t = d.totals
  const recent = (d.perDay ?? []).slice(-7)
  return joinBlocks(
    h2('Juicer (leveraged PRIME-loop strategy vaults)'),
    kv([
      ['Page', explorerLink('explorer', juicerPageUrl(ctx.explorerBaseUrl))],
      ['Current state as of block', d.asOfBlock == null ? 'unavailable — no fresh state read; history below still holds' : formatCount(d.asOfBlock)],
      ['TVL', formatUsd(t.tvlUsd)],
      ['Depositors since launch', formatCount(t.depositors)],
      ['Deposits', `${formatCount(t.deposits)} · ${formatUsd(t.depositsUsd)} (valued when deposited)`],
      ['Withdrawal requests', formatCount(t.withdrawals)],
      ['Claims', `${formatCount(t.claims)} · ${formatUsd(t.claimsUsd)}`],
      ['Harvests', `${formatCount(t.harvests)} · ${formatUsd(t.harvestsUsd)} compounded`],
      ['Rebalances', formatCount(t.rebalances)],
      ['Rows without a value', t.unpricedRows ? `${formatCount(t.unpricedRows)} — left out of every USD figure` : null],
      ['Generated', d.generatedAt ? `${formatTime(d.generatedAt)} · ${relativeAge(d.generatedAt)}` : null],
    ]),
    ...(d.vaults ?? []).flatMap(v => [
      h3(`${userLine(v.name, 80)} — ${assetLabel(v.shareAsset)} over ${assetLabel(v.collateral)}`),
      kv([
        ['Vault', explorerLink(accountLabel(v.vault), accountUrl(ctx.explorerBaseUrl, v.vault.address))],
        ['Deposits', v.status],
        ['TVL', v.tvl == null ? null : `${formatAmount(v.tvl, v.collateral.decimals, assetLabel(v.collateral))} · ${formatUsd(v.tvlUsd)}`],
        ['Cap', v.cap == null ? null : `${formatAmount(v.cap, v.collateral.decimals, assetLabel(v.collateral))} · ${formatAmount(v.remaining ?? '0', v.collateral.decimals, assetLabel(v.collateral))} left`
          + (v.leaving != null && v.leaving !== '0' ? ` (the cap counts the holders who stay: ${formatAmount(v.leaving, v.collateral.decimals, assetLabel(v.collateral))} of the TVL is requested or unwinding withdrawals)` : '')],
        ['Est. APY', v.apyPct == null ? null : `${formatPercent(v.apyPct)} — the official estimate: at TARGET leverage and current rates, after borrowing interest and the protocol harvest share; no minimum yield is promised`],
        ['Run-rate APY', v.runRateApyPct == null ? null : `${formatPercent(v.runRateApyPct)} — the same at the loop's LIVE leverage and Main's live LTV: what holders accrue now`],
        ['Borrowing deployed', v.deployedFraction == null ? null : `${formatPercent(v.deployedFraction * 100)} of target`],
        ['Main (collateral position)', v.main ? `collateral ${formatUsd(v.main.collateralUsd)} (synthetic excluded) · HOLLAR debt ${formatUsd(v.main.debtUsd)} · LTV ${v.main.ltv == null ? DASH : formatPercent(v.main.ltv * 100)} · health factor ${v.main.healthFactor == null ? DASH : v.main.healthFactor.toFixed(2)}` : null],
        ['Target LTV', v.targetLtvBps == null ? null : `${pctOfBps(v.targetLtvBps)} (max ${pctOfBps(v.maxLtvBps)}; relever under ${pctOfBps(v.releverLtvBps) ?? DASH}, delever over ${pctOfBps(v.deleverLtvBps) ?? DASH}`
          + (v.liquidationThresholdBps != null ? `; collateral liquidation threshold ${pctOfBps(v.liquidationThresholdBps)}` : '')
          + (v.liquidationThresholdBps != null && v.deleverLtvBps != null && v.deleverLtvBps >= v.liquidationThresholdBps ? ' — the delever point is past it: the synthetic backing, not the collateral, holds Main\'s health factor between the two' : '') + ')'],
        ['Protocol harvest share', v.protocolFeeBps == null ? null : `${pctOfBps(v.protocolFeeBps)} of each harvest's yield (principal excluded)`],
        ['Main HOLLAR discount', pctOfBps(v.mainDiscountBps)],
        ['Withdrawal cooldown', v.withdrawalDelaySec == null ? null : `${formatNumber(v.withdrawalDelaySec / 86_400)} days — requests cannot be cancelled`],
        ['Holders', formatCount(v.holders)],
      ]),
      table(['Holder', 'Shares (total)', 'Worth', 'USD', 'In withdrawal'], (v.positions ?? []).slice(0, 10).map(p => [
        explorerLink(accountLabel(p.account), accountUrl(ctx.explorerBaseUrl, p.account.address)),
        formatAmount(p.totalShares, v.shareAsset.decimals, assetLabel(v.shareAsset)),
        p.totalAssets == null ? DASH : formatAmount(p.totalAssets, v.collateral.decimals, assetLabel(v.collateral)),
        formatUsd(p.totalUsd),
        p.inWithdrawal === '0' ? DASH : formatAmount(p.inWithdrawal, v.shareAsset.decimals, assetLabel(v.shareAsset)),
      ])),
      (v.withdrawals ?? []).length
        ? table(['Request', 'Owner', 'Shares', 'State', 'Requested', 'Unwind from'], v.withdrawals.slice(0, 10).map(w => [
          `#${w.requestId}`, explorerLink(accountLabel(w.owner), accountUrl(ctx.explorerBaseUrl, w.owner.address)),
          formatAmount(w.shares, v.shareAsset.decimals, assetLabel(v.shareAsset)), w.status, formatTime(w.requestedAt), w.eligibleAt ? formatTime(w.eligibleAt) : DASH,
        ]))
        : null,
    ]),
    d.loop ? joinBlocks(h3('PRIME loop (shared by every vault)'), kv([
      ['Contract', explorerLink(accountLabel(d.loop.account), accountUrl(ctx.explorerBaseUrl, d.loop.account.address))],
      ['Collateral / debt', `${formatUsd(d.loop.collateralUsd)} / ${formatUsd(d.loop.debtUsd)}`],
      ['Health factor', d.loop.healthFactor == null ? null : `${d.loop.healthFactor.toFixed(2)} (target ${d.loop.targetHf?.toFixed(2) ?? DASH}) — the loop can be liquidated; deposits are not in it`],
      ['Leverage', d.loop.leverage == null ? null : `${d.loop.leverage.toFixed(2)}x now · ${d.loop.targetLeverage?.toFixed(2) ?? DASH}x at target`],
      ['HOLLAR borrow rate', d.loop.borrowRatePct == null ? null : `${formatPercent(d.loop.borrowRatePct)} less the loop's ${pctOfBps(d.loop.loopDiscountBps) ?? DASH} discount`],
      ['PRIME supply APY', d.loop.primeSupplyApyPct == null ? null : formatPercent(d.loop.primeSupplyApyPct)],
      ['Emergency pause', d.loop.emergencyPaused == null ? null : d.loop.emergencyPaused ? 'ON' : 'off'],
    ])) : null,
    recent.length ? joinBlocks(h3('Last days'), table(['Day', 'Deposits', 'Deposited', 'Withdrawal requests', 'Claimed', 'Harvested', 'Rebalances'], recent.map(r => [
      r.day, formatCount(r.deposits), formatUsd(r.depositsUsd), formatCount(r.withdrawals), formatUsd(r.claimsUsd), formatUsd(r.harvestsUsd), formatCount(r.rebalances),
    ]))) : null,
  )
}

/* ============ bil ============ */

interface BilDashboardResponse {
  generatedAt: string; asOfBlock: number | null; launchBlock: number | null
  bilAsset: AssetRef; ubilAsset: AssetRef; hollarAsset: AssetRef
  status: string; exchangeRate: string | null; navUsd: number | null
  tvl: string | null; tvlUsd: number | null; cap: string | null; remaining: string | null; remainingBinding: string | null
  sharesOutstanding: string | null; idleHollar: string | null; investedPrincipal: string | null; reservedHollar: string | null
  apyPct: number | null; termDays: number | null
  realized: { sinceLaunchPct: number | null; launchDays: number | null; d30Pct: number | null; d30Days: number | null; d7Pct: number | null; d7Days: number | null }
  ladder: { positions: number; principal: string; payout: string; next: { at: string; payout: string } | null; buckets: Array<{ day: string; positions: number; principal: string; payout: string; cumulative: string }> } | null
  queue: {
    requests: Array<{ requestId: number; owner: AccountRef; controller: AccountRef; shares: string; status: string; requestedAt: string; settledShares: string; hollarOwed: string; pendingShares: string; claimableHollar: string | null; worthHollar: string | null; wait: BilWait | null; paidFromIdle: boolean }>
    pendingShares: string; claimableHollar: string | null; quoteHollar: string; quoteWait: BilWait | null; quoteFromIdle: boolean; quoteCovered: boolean; maxWaitSec: number | null
    processing: { samples: number; medianHours: number; p90Hours: number; maxHours: number } | null
  } | null
  borrowing: { borrowedHollar: string | null; bucketCap: string | null; utilization: number | null; maxLtvPct: number | null; liquidationThresholdPct: number | null; borrowApyPct: number | null; maxLeverage: number | null; maxNetApyPct: number | null } | null
  rollover: { drawnHollar: string; repaidHollar: string; paidToVaultHollar: string; investedByVaultHollar: string | null }
  holders: number | null; depositors: number
  positions: Array<{ account: AccountRef; totalHollar: string | null; totalUsd: number | null; bil: string; ubil: string; queuedShares: string; claimableHollar: string; share: number | null }>
  pool: { poolId: number; account: AccountRef; bilReserve: string; hollarReserve: string; feePct: number; mid: number | null; peg: number | null; premiumVsNavPct: number | null; sellQuote: { bil: string; hollar: string; price: number; vsNavPct: number | null } | null; history: Array<{ day: string; premiumVsPegPct: number | null; premiumVsNavPct: number | null }> } | null
  totals: { deposits: number; depositsUsd: number; depositsHollar: string; redeems: number; cancels: number; settlements: number; settledHollar: string; claims: number; claimedHollar: string; reinvests: number; interestHollar: string; principalHollar: string; drawsHollar: string; repaysHollar: string; unpricedRows: number }
  perDay: Array<{ day: string; deposits: number; depositsUsd: number; redeems: number; settledHollar: string; claimedHollar: string; interestHollar: string; principalHollar: string; drawsHollar: string; repaysHollar: string }>
}
const signedPct = (v: number | null | undefined): string | null => v == null ? null : `${v >= 0 ? '+' : ''}${formatPercent(v)}`

function renderBil(d: BilDashboardResponse, ctx: ToolContext): string {
  const base = ctx.explorerBaseUrl
  const H = d.hollarAsset, hol = (raw: string | null | undefined) => raw == null ? DASH : formatAmount(raw, H.decimals, assetLabel(H))
  const shares = (raw: string) => formatAmount(raw, d.ubilAsset.decimals, assetLabel(d.ubilAsset))
  const nav = d.exchangeRate == null ? null : Number(BigInt(d.exchangeRate) / 1_000_000_000n) / 1e9
  const r = d.realized
  const q = d.queue
  const b = d.borrowing
  const t = d.totals
  const ro = d.rollover
  return joinBlocks(
    h2('Brazilian Invoice Loans (BIL)'),
    kv([
      ['Page', explorerLink('explorer', bilPageUrl(base))],
      ['Current state as of block', d.asOfBlock == null ? 'unavailable — no fresh state read; history below still holds' : formatCount(d.asOfBlock)],
      ['Deposits', d.status],
      ['NAV', nav == null ? null : `${nav.toFixed(6)} HOLLAR per BIL (= per uBIL) · ${formatUsd(d.navUsd)} — BIL and uBIL are valued at this on every value surface`],
      ['TVL', d.tvl == null ? null : `${hol(d.tvl)} · ${formatUsd(d.tvlUsd)}`],
      ['Cap', d.cap == null ? null : `${hol(d.cap)} · ${hol(d.remaining)} left (binding: ${d.remainingBinding ?? DASH})`],
      ['Stated APY', d.apyPct == null ? null : `${formatPercent(d.apyPct)} fixed over ${d.termDays ?? DASH}-day Decentral terms (simple interest per position)`],
      ['Realized APY', `${r.sinceLaunchPct == null ? DASH : formatPercent(r.sinceLaunchPct)} since launch (${r.launchDays ?? DASH} d) · ${r.d30Pct == null ? DASH : formatPercent(r.d30Pct)} over ${r.d30Days ?? DASH} d · ${r.d7Pct == null ? DASH : formatPercent(r.d7Pct)} over ${r.d7Days ?? DASH} d — the live rate against the exact rate deposits and settlements executed at, annualised simple`],
      ['Invested / idle / reserved', `${hol(d.investedPrincipal)} principal in Decentral positions · ${hol(d.idleHollar)} idle · ${hol(d.reservedHollar)} reserved for settled claims`],
      ['Holders', d.holders == null ? null : `${formatCount(d.holders)} (pool and custody excluded) · ${formatCount(d.depositors)} ever deposited`],
      ['Generated', d.generatedAt ? `${formatTime(d.generatedAt)} · ${relativeAge(d.generatedAt)}` : null],
    ]),
    d.ladder ? joinBlocks(h3('Maturity ladder'), kv([
      ['Open positions', `${formatCount(d.ladder.positions)} · ${hol(d.ladder.principal)} principal · ${hol(d.ladder.payout)} due at maturity`],
      ['Next maturity', d.ladder.next ? `${formatTime(d.ladder.next.at)} · ${hol(d.ladder.next.payout)}` : DASH],
    ]), table(['Day', 'Positions', 'Payout', 'Cumulative'], d.ladder.buckets.slice(0, 14).map(b => [b.day, formatCount(b.positions), hol(b.payout), hol(b.cumulative)]))) : null,
    q ? joinBlocks(h3('Redemption queue'), kv([
      ['Queued (still accruing)', shares(q.pendingShares)],
      ['Settled, claimable (fixed HOLLAR)', hol(q.claimableHollar)],
      [`A new ${hol(q.quoteHollar)} request`, !q.quoteCovered ? 'beyond the current ladder' : bilWaitText(q.quoteWait, q.quoteFromIdle) + ' — FIFO behind the queue'],
      ['Processing after maturity (measured)', q.processing ? `median ${formatNumber(q.processing.medianHours)} h, 90% within ${formatNumber(q.processing.p90Hours)} h, max ${formatNumber(q.processing.maxHours)} h over ${formatCount(q.processing.samples)} repaid positions (the app says up to 48 h)` : null],
      ['Lockup of a fresh deposit', q.maxWaitSec == null ? null : `about ${Math.round(q.maxWaitSec / 86_400)} days: its ${d.termDays ?? DASH}-day term plus processing`],
    ]), q.requests.length ? table(['Request', 'Owner', 'uBIL', 'State', 'Worth', 'Paid'], q.requests.filter(x => x.status !== 'claimed' && x.status !== 'cancelled').slice(0, 12).map(x => [
      `#${x.requestId}`, explorerLink(accountLabel(x.owner), accountUrl(base, x.owner.address)), shares(x.shares), x.status, hol(x.worthHollar),
      x.pendingShares === '0' ? (x.claimableHollar && x.claimableHollar !== '0' ? 'claimable now' : DASH) : bilWaitText(x.wait, x.paidFromIdle),
    ])) : null) : null,
    b ? joinBlocks(h3('Borrowing HOLLAR against BIL (looping)'), kv([
      ['Borrowed', b.borrowedHollar == null ? null : `${hol(b.borrowedHollar)} of a ${hol(b.bucketCap)} borrow cap (${b.utilization == null ? DASH : formatPercent(b.utilization * 100)})`],
      ['Max LTV · liquidation threshold', `${b.maxLtvPct == null ? DASH : formatPercent(b.maxLtvPct)} · ${b.liquidationThresholdPct == null ? DASH : formatPercent(b.liquidationThresholdPct)}`],
      ['Borrow APY', b.borrowApyPct == null ? null : formatPercent(b.borrowApyPct)],
      ['Max Net APY', b.maxNetApyPct == null ? null : `${formatPercent(b.maxNetApyPct)} at max LTV (${b.maxLeverage?.toFixed(1) ?? DASH}× leverage: BIL supplied, HOLLAR borrowed, re-deposited) — the stated APY less the borrow cost; the borrow rate floats and a looped position is liquidated if its LTV reaches the threshold`],
    ])) : null,
    d.pool ? joinBlocks(h3(`BIL/HOLLAR pool (${d.pool.poolId}) — the instant way out`), kv([
      ['Pool', explorerLink(accountLabel(d.pool.account), accountUrl(base, d.pool.account.address))],
      ['Reserves', `${formatAmount(d.pool.bilReserve, d.bilAsset.decimals, assetLabel(d.bilAsset))} · ${hol(d.pool.hollarReserve)} · fee ${formatPercent(d.pool.feePct)}`],
      ['Mid price', d.pool.mid == null ? null : `${d.pool.mid.toFixed(6)} HOLLAR per BIL · ${signedPct(d.pool.premiumVsNavPct) ?? DASH} vs NAV (peg ${d.pool.peg?.toFixed(6) ?? DASH})`],
      ['Sell 1,000 BIL now', d.pool.sellQuote ? `${hol(d.pool.sellQuote.hollar)} (${d.pool.sellQuote.price.toFixed(6)} per BIL, ${signedPct(d.pool.sellQuote.vsNavPct) ?? DASH} vs NAV, fee and impact included)` : null],
    ])) : null,
    table(['Top holder', 'Worth', 'USD', 'Queued', 'Claimable'], d.positions.slice(0, 10).map(p => [
      explorerLink(accountLabel(p.account), accountUrl(base, p.account.address)), hol(p.totalHollar), formatUsd(p.totalUsd), p.queuedShares === '0' ? DASH : shares(p.queuedShares), p.claimableHollar === '0' ? DASH : hol(p.claimableHollar),
    ])),
    joinBlocks(h3('Since launch'), kv([
      ['Deposits', `${formatCount(t.deposits)} · ${hol(t.depositsHollar)} · ${formatUsd(t.depositsUsd)} (valued when deposited)`],
      ['Redemptions', `${formatCount(t.redeems)} requests · ${formatCount(t.cancels)} cancellations · ${formatCount(t.settlements)} settlements (${hol(t.settledHollar)}) · ${formatCount(t.claims)} claims (${hol(t.claimedHollar)})`],
      ['Decentral', `${formatCount(t.reinvests)} reinvestments · ${hol(t.interestHollar)} interest and ${hol(t.principalHollar)} principal paid back to the vault`],
      ['Rollover', `since the vault's first investment the borrower drew ${hol(ro.drawnHollar)} from the Decentral pool and repaid ${hol(ro.repaidHollar)}; the pool paid the vault ${hol(ro.paidToVaultHollar)} while the vault invested ${hol(ro.investedByVaultHollar)} in it (new deposits and reinvestments) — maturities so far were paid partly out of new investment, not only out of repayments`],
    ])),
  )
}

/* ============ bonds ============ */

const bondFamilyOfDashboard = (d: string): string | null => {
  const key = d.endsWith('-bonds') ? d.slice(0, -'-bonds'.length) : null
  return key && (BOND_DASHBOARD_FAMILIES as readonly string[]).includes(key) ? key : null
}

interface BondSaleResponse {
  venue: string; id: string; kind: 'sale' | 'rollover'; paymentAsset: AssetRef; fromRound: number | null; state: string; openedAt: string; endedAt: string | null
  offered: string | null; sold: string; paid: string; remaining: string; unsold: string; fills: number; buyers: number
  price: number | null; discountPct: number | null; fixedYieldPct: number | null; aprAtOpenPct: number | null; avgPrice: number | null
  avgFacePrice?: number | null; avgAprPct?: number | null; facedAtEventTime?: boolean
  lbp?: {
    pool: AccountRef; feePct: number; paymentWeightStart: number; paymentWeightEnd: number; startAt: string | null; endAt: string | null
    seed: { payment: string; bonds: string }; returned: { at: string; payment: string; bonds: string } | null
    fees: string; sellBacks: number; soldBack: string; reconciled: boolean | null
    curve: Array<{ t: number; pay: number | null; face: number | null }>
  } | null
}
interface BondBuyerStatsResponse {
  buyers: number; sellers: number; purchases: number; medianPurchase: string | null; largestPurchase: string | null; top10SharePct: number | null
  top: Array<{ account: AccountRef; fills: number; bonds: string; facePrice: number | null; aprPct: number | null }>
}
interface BondRoundResponse {
  round: number; bondId: number; asset: AssetRef; status: string; issuer: AccountRef; createdAt: string; maturityAt: string
  issued: string; sales: BondSaleResponse[]; offered: string; soldForMoney: string; rolledOver: string; proceeds: Array<{ asset: AssetRef; raw: string }>
  fixedYieldPct: number | null; aprAtOpenPct: number | null; salePrice: number | null; saleOpen: boolean
  redeemed: string; redemptions: number; outstanding: string; issuerHeld: string | null; publicOutstanding: string | null
  valueFactor: number | null; publicUsd: number | null; issuerUsd: number | null
  holders: { list: Array<{ account: AccountRef | null; tag: { name: string } | null; balance: string; valueUsd?: number | null; share?: number }>; holderCount: number } | null
  buyers: number
  discountPct?: number | null; avgAprPct?: number | null; buyerStats?: BondBuyerStatsResponse
}
interface BondDashboardResponse {
  generatedAt: string; asOfBlock: number | null; family: { key: string; title: string }; underlying: AssetRef
  rounds: BondRoundResponse[]
  fillDays: Array<{ day: string; bondId: number; kind: string; fills: number; aprPct: number | null; returnPct: number | null }>
  totals: { issued: string; soldForMoney: string; rolledOver: string; redeemed: string; outstanding: string; publicOutstanding: string | null; publicUsd: number | null; holders: number | null; buyers: number; fills: number }
  pot: { account: AccountRef; balance: string | null; outstanding: string; reconciled: boolean | null }
}

function renderBonds(d: BondDashboardResponse, ctx: ToolContext): string {
  const base = ctx.explorerBaseUrl
  const U = d.underlying, face = (raw: string | null | undefined) => raw == null ? DASH : formatAmount(raw, U.decimals, `${userLine(U.symbol, 32)} face`)
  const t = d.totals
  const pct = (v: number | null) => v == null ? DASH : formatPercent(v)
  return joinBlocks(
    h2(d.family.title),
    kv([
      ['Page', explorerLink('explorer', bondsPageUrl(base, d.family.key))],
      ['Current state as of block', d.asOfBlock == null ? 'unavailable — no fresh state read' : formatCount(d.asOfBlock)],
      ['Issued · sold for money · rolled over · redeemed', `${face(t.issued)} · ${face(t.soldForMoney)} · ${face(t.rolledOver)} · ${face(t.redeemed)}`],
      ['Owed to holders (public)', `${face(t.publicOutstanding)} · worth ${formatUsd(t.publicUsd)} now · ${face(t.outstanding)} outstanding incl. the Treasury's own`],
      ['Bonds pot', `${d.pot.balance == null ? DASH : formatAmount(d.pot.balance, U.decimals, assetLabel(U))} held for the outstanding bonds${d.pot.reconciled === false ? ' — does NOT equal the outstanding supply' : d.pot.reconciled ? ' (equals the outstanding supply)' : ''}`],
      ['Holders · buyers · fills', `${t.holders == null ? DASH : formatCount(t.holders)} · ${formatCount(t.buyers)} · ${formatCount(t.fills)}`],
    ]),
    ...d.rounds.slice().reverse().map(r => joinBlocks(
      h3(`Round ${r.round} — ${assetLabelWithId(r.asset)} · ${r.status}`),
      kv([
        ['Asset', explorerLink(assetLabel(r.asset), assetUrl(base, r.asset.assetId))],
        ['Issued · matures', `${face(r.issued)} on ${formatTime(r.createdAt)} · matures ${formatTime(r.maturityAt)}`],
        ['Fixed yield', r.fixedYieldPct == null ? null : r.sales.some(o => o.lbp)
          ? `${pct(r.fixedYieldPct)} to maturity at the sale's average price of ${r.salePrice == null ? DASH : r.salePrice.toFixed(4)} ${userLine(U.symbol, 32)} per bond (${pct(r.discountPct ?? null)} discount) · ${pct(r.avgAprPct ?? null)} APR as bought, bonds-weighted`
          : `${pct(r.fixedYieldPct)} to maturity (${pct(r.aprAtOpenPct)} APR from when the sale opened; net of the 0.1% fee)`],
        ['Sold', `${face(r.soldForMoney)} for money (${r.proceeds.map(p => formatAmount(p.raw, p.asset.decimals, assetLabel(p.asset))).join(' + ') || DASH}) · ${face(r.rolledOver)} rolled over · ${formatCount(r.buyers)} buyers`],
        ['Redeemed', `${face(r.redeemed)} in ${formatCount(r.redemptions)} redemptions`],
        ['Outstanding', `${face(r.publicOutstanding)} public (${formatUsd(r.publicUsd)}) · ${face(r.issuerHeld)} the Treasury's own (unsold, fees)`],
        ['Worth now', r.valueFactor == null ? null : `${r.valueFactor.toFixed(6)} ${userLine(U.symbol, 32)} per bond`],
      ]),
      ...r.sales.filter(o => o.lbp).map(o => {
        const l = o.lbp!, P = o.paymentAsset
        const faces = l.curve.map(c => c.face).filter((v): v is number => v != null)
        return kv([
          ['LBP pool', explorerLink(accountLabel(l.pool), accountUrl(base, l.pool.address))],
          ['Sale window', `${l.startAt ? formatTime(l.startAt) : DASH} → ${l.endAt ? formatTime(l.endAt) : DASH} · ${formatPercent(l.feePct)} fee in ${assetLabel(P)} · ${assetLabel(P)} weight ${l.paymentWeightStart}% → ${l.paymentWeightEnd}%`],
          ['Seeded · returned', `${face(l.seed.bonds)} + ${formatAmount(l.seed.payment, P.decimals, assetLabel(P))} · ${l.returned ? `${face(l.returned.bonds)} unsold + ${formatAmount(l.returned.payment, P.decimals, assetLabel(P))} back to the Treasury on ${formatTime(l.returned.at)}` : 'still in the pool'}`],
          ['Sold', `${face(o.sold)} net of ${formatCount(l.sellBacks)} sells back for ${formatAmount(o.paid, P.decimals, assetLabel(P))} (fees ${formatAmount(l.fees, P.decimals, assetLabel(P))}) · ${o.avgPrice == null ? DASH : o.avgPrice.toFixed(6)} ${userLine(P.symbol, 32)} per bond = ${o.avgFacePrice == null ? DASH : o.avgFacePrice.toFixed(4)} ${userLine(U.symbol, 32)} at the time`],
          ['Spot over the sale', faces.length ? `${faces[0].toFixed(4)} → ${faces[faces.length - 1].toFixed(4)} ${userLine(U.symbol, 32)} per bond (low ${Math.min(...faces).toFixed(4)}, high ${Math.max(...faces).toFixed(4)})` : DASH],
          ['Reserves replay', l.reconciled === true ? 'every fill accounted for (lands on what was returned)' : l.reconciled === false ? 'does NOT land on what was returned — curve withheld' : 'pool still holds its reserves'],
        ])
      }),
      r.buyerStats && r.buyerStats.top.length ? table(['Top buyer', 'Bonds', 'Fills', 'Price', 'APR'], r.buyerStats.top.slice(0, 8).map(b => [
        explorerLink(accountLabel(b.account), accountUrl(base, b.account.address)), face(b.bonds), formatCount(b.fills),
        b.facePrice == null ? DASH : `${b.facePrice.toFixed(4)} ${userLine(U.symbol, 32)}`, pct(b.aprPct),
      ])) : null,
      r.buyerStats ? kv([['Buyers', `${formatCount(r.buyerStats.buyers)} buyers in ${formatCount(r.buyerStats.purchases)} purchases (median ${face(r.buyerStats.medianPurchase)}, largest ${face(r.buyerStats.largestPurchase)}) · top 10 bought ${pct(r.buyerStats.top10SharePct)} · ${formatCount(r.buyerStats.sellers)} sold back`]]) : null,
      table(['Sale', 'Pays', 'State', 'Price', 'Fixed yield', 'APR at open', 'Sold', 'Unsold'], r.sales.map(o => [
        `${o.venue === 'lbp' ? 'LBP' : `${o.venue} #${o.id}`}${o.kind === 'rollover' ? ` (rollover${o.fromRound ? ` from round ${o.fromRound}` : ''})` : ''}`, assetLabel(o.paymentAsset), o.state, o.price == null ? DASH : o.price.toFixed(6),
        pct(o.fixedYieldPct), pct(o.aprAtOpenPct), face(o.sold), o.unsold === '0' ? (o.remaining === '0' ? DASH : `${face(o.remaining)} left`) : face(o.unsold),
      ])),
      r.holders?.list.length ? table(['Top holder', 'Bonds', 'USD'], r.holders.list.slice(0, 8).map(h => [
        h.account ? explorerLink(accountLabel(h.account), accountUrl(base, h.account.address)) : userLine(h.tag?.name, 64) || DASH, face(h.balance), formatUsd(h.valueUsd ?? null),
      ])) : null,
    )),
    note(d.rounds.some(r => r.sales.some(o => o.facedAtEventTime))
      ? `A bond redeems 1:1 for its underlying from maturity. Until then it is valued at its sale's price while the sale stands, then at that price accreting to face by maturity (simple interest). These bonds were paid for in another asset, so every price, discount and yield is in ${userLine(U.symbol, 32)} at each purchase's own time: what the payment was worth in ${userLine(U.symbol, 32)} then, against the ${userLine(U.symbol, 32)} it redeems for.`
      : 'A bond redeems 1:1 for its underlying from maturity. Until then it is valued at its sale\'s price (net of the fee) while the sale stands, then at that price accreting to face by maturity (simple interest). Prices and yields are on the sales\' own units (one USDT or USDC per HOLLAR of face).'),
  )
}

/** The structured record, compact enough for the JSON budget: no daily series, asset refs as id + symbol, the top holders only. */
export function bondsJson(d: BondDashboardResponse): unknown {
  const a = (x: AssetRef) => ({ assetId: x.assetId, symbol: x.symbol })
  const acct = (x: AccountRef | null) => x ? { address: x.address, label: x.tag?.name ?? x.identity?.display ?? null } : null
  return {
    generatedAt: d.generatedAt, asOfBlock: d.asOfBlock, family: d.family, underlying: a(d.underlying), totals: d.totals,
    pot: { account: acct(d.pot.account), balance: d.pot.balance, outstanding: d.pot.outstanding, reconciled: d.pot.reconciled },
    rounds: d.rounds.map(r => ({
      round: r.round, bondId: r.bondId, symbol: r.asset.symbol, status: r.status, createdAt: r.createdAt, maturityAt: r.maturityAt,
      issued: r.issued, offered: r.offered, soldForMoney: r.soldForMoney, rolledOver: r.rolledOver,
      proceeds: r.proceeds.map(p => ({ asset: a(p.asset), raw: p.raw })),
      fixedYieldPct: r.fixedYieldPct, aprAtOpenPct: r.aprAtOpenPct, salePrice: r.salePrice, saleOpen: r.saleOpen,
      redeemed: r.redeemed, redemptions: r.redemptions, outstanding: r.outstanding, issuerHeld: r.issuerHeld, publicOutstanding: r.publicOutstanding,
      valueFactor: r.valueFactor, publicUsd: r.publicUsd, issuerUsd: r.issuerUsd, buyers: r.buyers,
      discountPct: r.discountPct ?? null, avgAprPct: r.avgAprPct ?? null,
      buyerStats: r.buyerStats ? { ...r.buyerStats, top: r.buyerStats.top.slice(0, 5).map(b => ({ account: acct(b.account), bonds: b.bonds, fills: b.fills, facePrice: b.facePrice, aprPct: b.aprPct })) } : null,
      sales: r.sales.map(o => ({
        venue: o.venue, id: o.id, kind: o.kind, paymentAsset: a(o.paymentAsset), fromRound: o.fromRound, state: o.state, openedAt: o.openedAt, endedAt: o.endedAt,
        offered: o.offered, sold: o.sold, paid: o.paid, remaining: o.remaining, unsold: o.unsold, fills: o.fills, buyers: o.buyers,
        price: o.price, discountPct: o.discountPct, fixedYieldPct: o.fixedYieldPct, aprAtOpenPct: o.aprAtOpenPct, avgPrice: o.avgPrice,
        avgFacePrice: o.avgFacePrice ?? null, avgAprPct: o.avgAprPct ?? null,
        ...(o.lbp ? { lbp: { pool: acct(o.lbp.pool), feePct: o.lbp.feePct, paymentWeightStart: o.lbp.paymentWeightStart, paymentWeightEnd: o.lbp.paymentWeightEnd, startAt: o.lbp.startAt, endAt: o.lbp.endAt, seed: o.lbp.seed, returned: o.lbp.returned, fees: o.lbp.fees, sellBacks: o.lbp.sellBacks, soldBack: o.lbp.soldBack, reconciled: o.lbp.reconciled } } : {}),
      })),
      holderCount: r.holders?.holderCount ?? null,
      topHolders: (r.holders?.list ?? []).slice(0, 5).map(h => ({ account: acct(h.account), group: h.tag?.name ?? null, balance: h.balance, valueUsd: h.valueUsd ?? null })),
    })),
  }
}

/* ============ revenue ============ */

/** The published-through instant as the surfaces word it: "through 04:00 UTC 4 Oct 2026". */
function throughLabel(iso: string | null): string | null {
  if (!iso) return null
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return null
  const hh = String(d.getUTCHours()).padStart(2, '0')
  return `through ${hh}:00 UTC ${d.toISOString().slice(0, 10)}`
}

function renderUserRevenue(u: UserRevenueSummary): string {
  const amount = (v: number | null) => (v == null ? 'not fully published' : formatUsd(v))
  return joinBlocks(
    h2('User Revenue'),
    kv([
      ['Last 24H (closed hours)', amount(u.totals?.day)],
      ['Last 7D', amount(u.totals?.week)],
      ['Last 30D', amount(u.totals?.month)],
      ['All time', amount(u.totals?.allTime)],
      ['Published', throughLabel(u.publishedThrough) ?? 'nothing yet'],
      ['Unpriced facts, all time (counted, not valued)', u.unpricedCells > 0 ? formatCount(u.unpricedCells) : null],
    ]),
    (u.unmeasured ?? []).length ? `${h3('Not measured')}\n${bullets(u.unmeasured.map(x => `${x.label} — ${x.reason}`))}` : null,
    note('What users EARN on Hydration, net: LP fees, lending interest and incentives, farm rewards, token accrual, staking and GIGAHDX yield, referrer commissions, less borrow interest (HOLLAR interest on HOLLAR loans in every market, and borrow interest on every other asset), exit fees and forfeits — booked when owed, per closed hour. A Juicer vault\'s income (its loop\'s PRIME yield and its Main position, less their HOLLAR interest at the debt token\'s discount) is its share holders\', less the protocol\'s fee share of the loop\'s yield. NOT additive with Protocol Revenue: the two overlap (protocol-owned liquidity earns LP fees too), so never sum them.'),
    note('HDX staking is booked GROSS as it accrues: the payable share depends on governance action points no event states, so the unpaid part is booked as a forfeit (negative) at the claim or exit — a window can hold staking income whose forfeit lands later.'),
  )
}

function renderRevenue(d: RevenueDashboard, stakers: StakerDistributions | null, flow: RevenueFlow | null, ctx: ToolContext): string {
  const streamRows = (d.breakdown ?? []).map(b => [
    b.stream,
    formatUsd(b.usd),
    formatPercent(b.share * 100),
  ])
  const accountRows = (d.topAccounts ?? []).slice(0, 10).map(a => [
    explorerLink(accountLabel(a.account, { withAddress: true }), accountUrl(ctx.explorerBaseUrl, a.account.address)),
    formatUsd(a.usd),
  ])

  const history = d.history
  const window = (() => {
    const points = (history?.series ?? []).flatMap(s => s.points ?? [])
    if (!points.length) return null
    const from = Math.min(...points.map(p => p.t))
    const to = Math.max(...points.map(p => p.t))
    return `${formatUnixSeconds(from)} → ${formatUnixSeconds(to)}, ${formatCount((history?.bucketSeconds ?? 0) / 3600)} h buckets`
  })()

  const stakerBlock = stakers
    ? joinBlocks(
      h3('Staker distributions'),
      kv([
        ['Range', stakers.range],
        ['Distributed in range', `${hdx(stakers.totals?.hdx)} (${formatUsd(stakers.totals?.usd)})`],
        ['Distributed all time', `${hdx(stakers.allTime?.hdx)} (${formatUsd(stakers.allTime?.usd)})`],
      ]),
      table(
        ['Pot', 'Buckets', 'Latest bucket', 'HDX in latest'],
        (stakers.series ?? []).map(s => {
          const last = s.points?.[s.points.length - 1]
          return [s.pot, formatCount(s.points?.length), last ? formatUnixSeconds(last.t) : DASH, last ? `${hdx(last.hdx)} (${formatUsd(last.usd)})` : DASH]
        }),
      ),
      note('Three separate pots: `staking` is the HDX staking reward pot, `gigahdx` and `gigarwd` are the GIGAHDX programme\'s. Bucket timestamps are unix seconds upstream.'),
    )
    : null

  const flowBlock = flow
    ? joinBlocks(
      h3('Live accrual'),
      table(
        ['Drip', 'Stream', 'Per block', 'Per day'],
        (flow.drips ?? []).map(dr => [
          dr.label,
          dr.stream,
          formatUsd(dr.usdPerBlock),
          flow.blockSeconds > 0 ? formatUsd((dr.usdPerBlock * 86_400) / flow.blockSeconds) : DASH,
        ]),
        'nothing is accruing continuously right now',
      ),
      (flow.items ?? []).length
        ? joinBlocks(
          note('The most recent discrete fee legs, newest first:'),
          bullets(flow.items.slice(0, 5).map(i => (
            `${formatUnixSeconds(i.t)} · ${i.stream} · ${formatUsd(i.usd)} · block ${formatCount(i.block)}${i.account ? ` · ${accountLabel(i.account)}` : ''}`
          ))),
        )
        : null,
      note(`Indexed to block ${formatCount(flow.head)}. A drip is a CONTINUOUS accrual (HOLLAR borrow interest, one per isolated market) rather than an event, so it never appears as a fee leg.`),
    )
    : null

  return joinBlocks(
    h2('Protocol Revenue'),
    kv([
      ['Last 24H', formatUsd(d.totals?.day)],
      ['Last 7D', formatUsd(d.totals?.week)],
      ['Last 30D', formatUsd(d.totals?.month)],
      ['All time', formatUsd(d.totals?.allTime)],
      ['As of', formatTime(d.asOf)],
    ]),
    h3(`By stream (${history?.range ?? 'window'})`),
    table(['Stream', 'USD', 'Share'], streamRows),
    window ? note(`History window: ${window}. The per-bucket points are not returned.`) : null,
    h3('Accounts that generated the most'),
    table(['Account', 'Protocol Revenue'], accountRows),
    stakerBlock,
    flowBlock,
  )
}

/* ============ hdx ============ */

function renderHdx(d: HdxDashboard, ctx: ToolContext): string {
  const s = d.supply
  const u = d.unlocks
  const lastFlow = d.flows?.daily?.[d.flows.daily.length - 1] ?? null
  const lastChurn = d.churn?.weekly?.[d.churn.weekly.length - 1] ?? null
  const nextBuckets = (u?.buckets ?? []).slice(0, 4)

  const moverRow = (m: HdxMover) => [
    explorerLink(accountLabel(m.account, { withAddress: true }), accountUrl(ctx.explorerBaseUrl, m.account.address)),
    hdx(m.balanceHdx),
    hdx(m.boughtHdx),
    hdx(m.soldHdx),
    hdx(m.netHdx),
  ]

  return joinBlocks(
    h2('HDX'),
    kv([
      ['Price', `${formatUsd(d.price)} (${formatPercentChange(d.change24h)} in 24H)`],
      ['Total supply', s ? `${hdxFixed(s.totalRaw, s.totalHdx)} — every account's HDX (free + reserved) summed` : null],
      // The chain's own counter, beside the sum it should equal: it runs below it by the
      // native dust the runtime has paid to the Treasury since spec 205 (the dust credit
      // is dropped after the Treasury is paid, which decreases the counter a second time).
      ['Chain total issuance', s?.issuanceHdx != null
        ? `${hdxFixed(s.issuanceRaw, s.issuanceHdx)} — Balances.TotalIssuance${s.issuanceBlock != null ? ` at block ${formatCount(s.issuanceBlock)}` : ''}; ${hdxSupplyGap(s)} — the native dust paid to the Treasury since runtime 205, which the counter dropped`
        : null],
      ['Protocol-held', s ? `${hdx(s.protocolHdx)} (${formatPercent((s.protocolHdx / s.totalHdx) * 100)} of supply)` : null],
      ['User-held', hdx(s?.userHdx)],
      ['Holder addresses', s?.holders == null ? null : `${formatCount(s.holders)} — addresses with a positive balance, the same count \`list_assets\` shows. The asset page and \`get_asset\` report a smaller figure because they fold each system tag into one holder and re-anchor bound EVM addresses onto their substrate owner.`],
      // NOT "market cap": no explorer surface publishes one, and price × TOTAL
      // supply is the fully diluted figure, which differs from the circulating
      // market cap a listing site quotes by whatever the protocol holds (39% of
      // supply today). Named for the arithmetic it is.
      ['Price × total supply', d.price != null && s
        ? `${formatUsd(d.price * s.totalHdx)} — priced on TOTAL supply, so this is the fully diluted figure, not the circulating market cap a listing site quotes${s.userHdx ? ` (price × user-held is ${formatUsd(d.price * s.userHdx)})` : ''}`
        : null],
      ['Generated', d.generatedAt ? `${formatTime(d.generatedAt)} · ${relativeAge(d.generatedAt)}` : null],
    ]),
    h3('Holder cohorts'),
    table(['Cohort', 'Accounts', 'Holds', 'Threshold'], (d.cohorts ?? []).map(c => [
      c.label, formatCount(c.accounts), hdx(c.totalHdx), c.minPct > 0 ? `> ${c.minPct}% of supply (${hdx(c.minHdx)})` : 'any',
    ])),
    note(`Cohorts cover USER-held HDX only — the protocol accounts (treasury, Omnipool, staking pot) holding ${hdx(s?.protocolHdx)} are excluded, so the column sums to user-held supply rather than to total supply.`),
    h3('Locks'),
    table(['Lock', 'Accounts', 'Locked'], (d.locks?.types ?? []).map(t => [t.label, formatCount(t.accounts), hdx(t.totalHdx)])),
    kv([
      ['Total locked', d.locks ? `${hdx(d.locks.totalLockedHdx)} (${formatPercent(d.locks.lockedPctOfUser)} of user-held HDX)` : null],
      // Outside the Vesting row above, not a part of it: that row counts only
      // HDX still on schedule, so the two figures are additive and the larger
      // one carries no lock at all.
      ['Vested but unclaimed', d.locks?.vestedUnclaimedHdx == null ? null
        : `${hdx(d.locks.vestedUnclaimedHdx)} — already vested and NOT counted in the Vesting row above, which holds only HDX still on schedule`],
      ['Lock snapshot', d.locks?.snapshotAt ? `${formatTime(d.locks.snapshotAt)} · ${relativeAge(d.locks.snapshotAt)}` : null],
    ]),
    note('A lock is not a stake: vote locks, the GIGAHDX 28-day lock, staking and vesting are separate mechanisms with separate release rules. Conviction locks take independent maxima rather than accumulating.'),
    h3('Unlocks'),
    kv([
      ['Unlockable now', hdx(u?.unlockableNowHdx)],
      ['Staking (withdrawable any time)', hdx(u?.stakingAnytimeHdx)],
      ['Locked by an ACTIVE vote', hdx(u?.activeVoteHdx)],
      ['GIGAHDX cooldowns pending', u?.gigaPending ? `${formatCount(u.gigaPending.count)} for ${hdx(u.gigaPending.totalHdx)}; ${formatCount(u.gigaPending.maturedCount)} matured (${hdx(u.gigaPending.maturedHdx)})${u.gigaPending.nextUnlockTs ? `, next ${relativeAge(u.gigaPending.nextUnlockTs)}` : ''}` : null],
    ]),
    // "wk 1" names nothing on its own; the bucket carries its own boundaries, so
    // the window is stated rather than left to be counted forward from today.
    table(['Window', 'GIGAHDX', 'Vesting', 'Vote', 'Other'], nextBuckets.map(b => [
      `${b.label}${b.fromTs && b.toTs ? ` (${formatTime(b.fromTs)} → ${formatTime(b.toTs)})` : ''}`,
      hdx(b.gigahdx), hdx(b.vesting), hdx(b.vote), hdx(b.other),
    ])),
    (u?.buckets ?? []).length > nextBuckets.length
      ? note(`The ${formatCount(nextBuckets.length)} nearest of ${formatCount((u?.buckets ?? []).length)} scheduled windows; "Unlockable now" above is the backlog that is already releasable and is NOT in any of them.`)
      : null,
    h3('Flow'),
    kv([
      ['Latest day', lastFlow ? `${lastFlow.date} · ${hdx(lastFlow.buyHdx)} bought by ${formatCount(lastFlow.buyers)}, ${hdx(lastFlow.sellHdx)} sold by ${formatCount(lastFlow.sellers)}` : null],
      ['Standing DCA buys', d.flows?.dca ? `${formatCount(d.flows.dca.buy.orders)} schedules · ${hdx(d.flows.dca.buy.hdxPerDay)}/day` : null],
      ['Standing DCA sells', d.flows?.dca ? `${formatCount(d.flows.dca.sell.orders)} schedules · ${hdx(d.flows.dca.sell.hdxPerDay)}/day` : null],
      ['Holder churn (latest week)', lastChurn ? `${lastChurn.weekStart} · +${formatCount(lastChurn.newHolders)} / −${formatCount(lastChurn.exitedHolders)}` : null],
    ]),
    h3('Largest accumulators'),
    table(['Account', 'Balance', 'Bought', 'Sold', 'Net'], (d.topMovers?.accumulators ?? []).slice(0, 5).map(moverRow)),
    h3('Largest distributors'),
    table(['Account', 'Balance', 'Bought', 'Sold', 'Net'], (d.topMovers?.distributors ?? []).slice(0, 5).map(moverRow)),
    d.gigaMarket?.length
      ? joinBlocks(
        h3('GIGAHDX market'),
        table(['Reserve', 'Supplied', 'Borrowed', 'Suppliers', 'Borrowers'], d.gigaMarket.map(g => [
          assetLabelWithId(g.asset),
          `${formatNumber(g.supplied)} (${formatUsd(g.suppliedUsd)})`,
          `${formatNumber(g.debt)} (${formatUsd(g.debtUsd)})`,
          formatCount(g.suppliers), formatCount(g.borrowers),
        ])),
        note('GIGAHDX is an ISOLATED lending market: its collateral and debt never mix with the primary money market\'s. Use get_money_market for health factors.'),
      )
      : null,
    note('Every HDX figure on this dashboard arrives already scaled — they are token units, not raw integers.'),
  )
}

/* ============ hollar ============ */

function renderHollar(d: HollarDashboard, ctx: ToolContext): string {
  const s = d.supply
  const collateralRows = (d.hsm?.collaterals ?? []).map(c => [
    assetLabelWithId(c.asset),
    `${formatAmount(c.holdings, c.asset.decimals)} (${formatUsd(c.holdingsUsd)})`,
    c.maxInHolding ? formatAmount(c.maxInHolding, c.asset.decimals) : DASH,
    c.purchaseFeePct == null ? DASH : formatPercent(c.purchaseFeePct, 3),
    c.buyBackFeePct == null ? DASH : formatPercent(c.buyBackFeePct, 3),
    // A USD price per unit of collateral, so it carries its currency — the bare
    // number reads as a ratio next to two percentages.
    c.maxBuyPrice == null ? DASH : formatUsd(c.maxBuyPrice),
    c.buybackRatePct == null ? DASH : formatPercent(c.buybackRatePct, 3),
    c.lastArbTs ? `${relativeAge(c.lastArbTs)} (${c.lastArbDirection ?? '?'})` : 'never',
  ])
  // The Explorer's own HOLLAR page names each of these pools by its composition
  // ("HOLLAR / USDC + USDT", `poolLabel` in explorer-ui/src/pages/Hollar.tsx).
  // "pool 111" names nothing a reader can recognise, and this payload already
  // carries the partner assets, so the same label is built here rather than
  // spending a registry read on it.
  const hollarPoolLabel = (p: HollarDashboard['pools'][number]): string =>
    `HOLLAR / ${(p.partners ?? []).map(x => assetLabel(x.asset)).join(' + ') || '—'} (#${p.poolId})`
  const poolRows = [...(d.pools ?? [])]
    .sort((a, b) => (b.tvlUsd ?? 0) - (a.tvlUsd ?? 0))
    .slice(0, 8)
    .map(p => [
      explorerLink(hollarPoolLabel(p), poolUrl(ctx.explorerBaseUrl, p.poolId)),
      formatUsd(p.tvlUsd),
      `${formatNumber(p.hollar?.amount)} HOLLAR (${formatUsd(p.hollar?.usd)})`,
      p.hollarSharePct == null ? DASH : formatPercent(p.hollarSharePct),
      (p.partners ?? []).map(x => assetLabelWithId(x.asset)).join(', '),
    ])

  return joinBlocks(
    h2('HOLLAR'),
    kv([
      ['Price', `${formatUsd(d.price)} (${formatPercentChange(d.change24h)} in 24H)`],
      ['Peg deviation', d.pegDeviationBps == null ? DASH : `${d.pegDeviationBps >= 0 ? '+' : ''}${d.pegDeviationBps.toFixed(1)} bps from $1.00`],
      ['Within 25 bps (30D)', d.peg ? formatPercent(d.peg.within25bpsPct) : null],
      ['Worst deviation (30D)', d.peg ? `${d.peg.maxDevBps.toFixed(1)} bps · range ${formatUsd(d.peg.min30d)} – ${formatUsd(d.peg.max30d)}` : null],
      ['Generated', d.generatedAt ? `${formatTime(d.generatedAt)} · ${relativeAge(d.generatedAt)}` : null],
    ]),
    h3('Supply'),
    kv([
      ['Total', s == null ? null : `${formatNumber(s.total)} HOLLAR`],
      ['Holders', formatCount(s?.holders)],
      ['In stablepools', s ? `${formatNumber(s.inStablepools)} HOLLAR (${formatPercent((s.inStablepools / s.total) * 100)})` : null],
      ['In the Omnipool', s ? `${formatNumber(s.inOmnipool)} HOLLAR (${formatPercent((s.inOmnipool / s.total) * 100)})` : null],
      ['Held elsewhere', s ? `${formatNumber(s.other)} HOLLAR (${formatPercent((s.other / s.total) * 100)})` : null],
    ]),
    h3('HSM (the peg stability module)'),
    kv([
      ['Collateral held', formatUsd(d.hsm?.totalHoldingsUsd)],
      ['Last arbitrage', d.hsm?.lastArb ? `${formatTime(d.hsm.lastArb.ts)} · ${relativeAge(d.hsm.lastArb.ts)} · ${d.hsm.lastArb.direction} · ${formatNumber(d.hsm.lastArb.hollarAmount)} HOLLAR against ${assetLabel(d.hsm.lastArb.asset)}` : null],
    ]),
    table(['Collateral', 'Held', 'Max holding', 'Purchase fee', 'Buy-back fee', 'Max buy price', 'Buy-back rate', 'Last arb'], collateralRows),
    h3('Pools quoting HOLLAR'),
    table(['Pool', 'TVL', 'HOLLAR side', 'HOLLAR share', 'Partners'], poolRows),
    note('HOLLAR is written in uppercase everywhere. A peg deviation is measured in basis points against $1.00; the HSM buys collateral below `maxBuyPrice` and sells it back at the buy-back fee, which is what pulls the price home.'),
  )
}

/* ============ ice ============ */

// A signed basis-point figure, or nothing when the sample is empty.
const bps = (v: number | null | undefined): string => v == null ? DASH : `${v > 0 ? '+' : ''}${v} bps`

function routingTarget(r: IceRoutingEntry): string {
  if (r.contracts.length) return r.contracts.join(', ')
  const sep = r.kind.startsWith('Aave') ? ' ⇄ ' : ' / '
  const pairs = r.assets.map(t => t.map(a => assetLabel(a)).join(sep))
  return pairs.length > 6 ? `${pairs.slice(0, 6).join(', ')} and ${formatCount(pairs.length - 6)} more` : pairs.join(', ')
}

function renderIce(d: IceDashboard, ctx: ToolContext): string {
  const days = d.fillsPerDay ?? []
  const recent = days.slice(-7)
  const fills30 = days.reduce((a, b) => a + (b.fills ?? 0), 0)
  const usd30 = days.reduce((a, b) => a + (b.usd ?? 0), 0)
  const matched30 = days.reduce((a, b) => a + (b.matchedUsd ?? 0), 0)
  const fees30 = (d.feeRevenue?.perDay ?? []).reduce((a, b) => a + (b.usd ?? 0), 0)
  const q = d.quality
  const routing = d.status?.routing ?? []

  return joinBlocks(
    h2('ICE (intents and solving)'),
    kv([
      ['Page', explorerLink('explorer', intentsPageUrl(ctx.explorerBaseUrl))],
      ['Solver mode', d.status?.solverMode],
      ['Protocol fee', d.status?.protocolFeePpm == null ? null : `${d.status.protocolFeePpm} ppm (${(d.status.protocolFeePpm / 10_000).toFixed(3)}%) of the matched volume`],
      ['DCA migration', d.status?.dcaRetiredAtBlock != null
        ? `done — runtime 459 removed the DCA pallet at block ${formatCount(d.status.dcaRetiredAtBlock)}, converting each remaining schedule into a DCA intent or refunding it`
        : d.status?.dcaMigrationEnabled ? 'enabled' : 'disabled — pallet DCA schedules keep running beside the DCA intents'],
      ['Config as of block', formatCount(d.status?.asOfBlock)],
      ['Intents ever placed', d.allTime ? `${formatCount(d.allTime.intents)} (${formatCount(d.allTime.limit)} limit, ${formatCount(d.allTime.dca)} DCA) by ${formatCount(d.allTime.owners)} accounts` : null],
      ['Generated', d.generatedAt ? `${formatTime(d.generatedAt)} · ${relativeAge(d.generatedAt)}` : null],
    ]),
    routing.length
      ? joinBlocks(h3('Solver routing overrides'), table(['Target', 'Covers', 'State', 'Since block'], routing.map(r => [
        r.kind, routingTarget(r), r.state.toLowerCase(), formatCount(r.block),
      ])))
      : null,
    h3('Open orders'),
    kv([
      ['Open', `${formatCount(d.openOrders?.total)} (${formatCount(d.openOrders?.limit)} limit, ${formatCount(d.openOrders?.dca)} DCA)`],
      ['Pallet DCA schedules still running', formatCount(d.migration?.remainingSchedules)],
    ]),
    table(['Asset', 'Reserved', 'USD', 'Orders'], (d.openOrders?.byAsset ?? []).slice(0, 8).map(a => [
      explorerLink(assetLabelWithId(a.asset), assetUrl(ctx.explorerBaseUrl, a.asset.assetId)),
      formatAmount(a.reserved, a.asset.decimals, assetLabel(a.asset)),
      formatUsd(a.reservedUsd),
      formatCount(a.orders),
    ])),
    h3(`Fills (${formatCount(days.length)} days)`),
    kv([
      ['Fills in window', `${formatCount(fills30)} · ${formatUsd(usd30)}`],
      ['Matched intent-to-intent', usd30 > 0 ? `${formatUsd(matched30)} (${formatPercent(matched30 / usd30 * 100)})` : formatUsd(matched30)],
      ['Traders in window', d.traders == null ? null : `${formatCount(d.traders)} intent owners`],
      ['Fills without a value', d.unpricedFills ? `${formatCount(d.unpricedFills)} — counted in fills, left out of every USD figure` : null],
      ['Protocol Revenue from ICE fees in window', formatUsd(fees30)],
    ]),
    table(['Day', 'Fills', 'Solutions', 'USD', 'Matched', 'Routed'], recent.map(r => [
      r.day, formatCount(r.fills), formatCount(r.solutions), formatUsd(r.usd), formatUsd(r.matchedUsd), formatUsd(r.routedUsd),
    ])),
    // The table is the tail of the window, not the window: summing its rows and
    // calling the result the period total would undercount by the days above it.
    note(`The table is the LAST ${formatCount(recent.length)} of the ${formatCount(days.length)} days in the window; the "Fills in window" figure above covers all of them. "Matched" is filled against another intent; "routed" went out to a pool. A solution may carry several fills.`),
    h3('Execution quality'),
    kv([
      ['Median time to fill', q?.medianBlocksToFill != null
        ? `${formatCount(q.medianBlocksToFill)} block${q.medianBlocksToFill === 1 ? '' : 's'}${q.medianTimeToFillSec == null ? '' : ` (~${q.medianTimeToFillSec}s)`}`
        : q?.medianTimeToFillSec == null ? null : `${q.medianTimeToFillSec}s`],
      ['Partially filled', q?.partialShare == null ? null : formatPercent(q.partialShare * 100)],
      ['Cancelled', q?.cancelRate == null ? null : formatPercent(q.cancelRate * 100)],
      ['Expired', q?.expiryRate == null ? null : formatPercent(q.expiryRate * 100)],
      ['Price against limit', q?.priceVsLimitBp?.p50 != null ? `p10 ${bps(q.priceVsLimitBp.p10)} · median ${bps(q.priceVsLimitBp.p50)} · p90 ${bps(q.priceVsLimitBp.p90)} (positive = better than the limit)` : null],
      ['— market-style fills', q?.priceVsLimitBpImmediate?.p50 != null ? `median ${bps(q.priceVsLimitBpImmediate.p50)} over ${formatCount(q.priceVsLimitBpImmediate.fills)} fills within two blocks of placement — the app's swaps, whose limit is the quote less its slippage allowance, so this is that allowance rather than price improvement` : null],
      ['— resting orders', q?.priceVsLimitBpResting?.p50 != null ? `median ${bps(q.priceVsLimitBpResting.p50)} over ${formatCount(q.priceVsLimitBpResting.fills)} fills of orders that waited — they fill at or near their limit` : null],
    ]),
    (d.topTraders ?? []).length
      ? joinBlocks(h3('Top traders'), table(['Owner', 'Fills', 'USD'], (d.topTraders ?? []).slice(0, 8).map(t => [
        explorerLink(accountLabel(t.account, { withAddress: true }), accountUrl(ctx.explorerBaseUrl, t.account.address)), formatCount(t.fills), formatUsd(t.usd),
      ])))
      : null,
    h3('Busiest pairs'),
    table(['Pair', 'Fills', 'USD'], (d.topPairs ?? []).slice(0, 8).map(p => [
      `${assetLabel(p.assetIn)} → ${assetLabel(p.assetOut)}`, formatCount(p.fills), formatUsd(p.usd),
    ])),
    (d.feeRevenue?.potHoldings ?? []).length
      ? joinBlocks(h3('Fee pot holdings'), table(['Asset', 'Amount', 'USD'], d.feeRevenue.potHoldings.map(h => [
        assetLabelWithId(h.asset), formatAmount(h.amount, h.asset.decimals), formatUsd(h.valueUsd),
      ])))
      : null,
  )
}

/* ============ security ============ */

function renderSecurity(d: SecurityDashboard, ctx: ToolContext): string {
  const w = d.withdraw
  const fuses = [...(d.fuses?.rows ?? [])].sort((a, b) => (b.usagePct ?? 0) - (a.usagePct ?? 0)).slice(0, 8)
  const perBlock = [...(d.perBlock?.rows ?? [])].sort((a, b) => (b.peakPressurePct ?? 0) - (a.peakPressurePct ?? 0)).slice(0, 8)
  const wh = d.wormhole

  return joinBlocks(
    h2('Security posture'),
    kv([
      ['Indexed head', `${formatCount(d.head?.blockHeight)} · ${formatTime(d.head?.blockTimestamp)}`],
      ['Chain state as of', formatCount(d.chainBlock)],
      ['Runtime', `spec ${formatCount(d.runtime?.specVersion)} · ${formatCount(d.runtime?.upgrades)} upgrades${d.runtime?.lastUpgrade ? `, last ${relativeAge(d.runtime.lastUpgrade.blockTimestamp)}` : ''}`],
    ]),
    h3('Cross-chain egress'),
    // The accumulator is denominated in HDX. Reading it as dollars overstates it
    // by whatever HDX costs — at $0.0078 the 100M HDX limit is about $780k, not
    // $100M — so these figures go through the HDX renderer and say so.
    kv([
      ['Limit', w?.configured ? `${hdx(w.limit)} — the budget is denominated in HDX, not USD` : 'not configured'],
      ['Used', w?.configured ? `${hdx(w.used)}${w.usagePct == null ? '' : ` (${formatPercent(w.usagePct)})`} — NET of arrivals, not gross outflow` : null],
      ['Headroom', w?.configured && w.limit != null && w.used != null ? `${hdx(w.limit - w.used)} before the next withdrawal is refused` : null],
      ['Decay', w?.configured && w.windowMs
        ? `reaches zero ${Math.round(w.windowMs / 3_600_000)} h after the last charge IF nothing more is charged — every new charge restarts the decay from the reduced figure, so a chain under steady outflow carries a standing balance rather than emptying`
        : null],
      ['Last credited', w?.lastCreditedMs ? `${formatTime(new Date(w.lastCreditedMs).toISOString())} · ${relativeAge(new Date(w.lastCreditedMs).toISOString())}` : null],
      ['Lockdown', w?.configured ? (w.lockdownUntilMs ? `active until ${formatTime(new Date(w.lockdownUntilMs).toISOString())}` : 'not active — reaching the limit refuses the operation; only the Technical Committee or governance arms a lockdown') : null],
      ['Ever tripped', w?.configured ? (w.everTripped ? 'yes' : 'no') : null],
      ['Promoted by governance', w?.configured ? `${formatCount(w.externalAssetCount)} assets carry an External override` : null],
    ]),
    w?.configured
      ? note('Two cautions on this figure. The accounted set is NOT the override count above: the runtime also charges every registry External and Erc20 asset that carries no override at all, an order of magnitude more assets than governance has promoted, while local assets are charged only into a sink. And each withdrawal converts at its asset\'s ten-minute oracle price along its route to HDX — an asset with no such route falls back to the fixed price governance set for paying fees in it, which can sit far from the market and moves only when governance moves it.')
      : null,
    h3('Deposit limits'),
    kv([
      ['Assets locked', formatCount(d.fuses?.lockedCount)],
      ['Assets frozen', formatCount(d.fuses?.frozenCount)],
      ['Lockdowns ever', `${formatCount(d.fuses?.lockdownTotal)} (${formatCount(d.fuses?.releaseTotal)} releases)`],
      ['Limit period', `${formatCount(d.fuses?.periodBlocks)} blocks`],
    ]),
    table(['Asset', 'Status', 'Used', 'Limit', 'Usage', 'Lockdowns'], fuses.map(f => [
      explorerLink(assetLabelWithId(f.asset), assetUrl(ctx.explorerBaseUrl, f.asset.assetId)),
      f.status,
      `${formatAmount(f.used, f.asset.decimals)} (${formatUsd(f.usedUsd)})`,
      `${formatAmount(f.limit, f.asset.decimals)} (${formatUsd(f.limitUsd)})`,
      f.usagePct == null ? DASH : formatPercent(f.usagePct),
      formatCount(f.lockdownCount),
    ])),
    h3('Omnipool per-block allowances'),
    kv([
      // Two digits: the 2s runtime's defaults are 16.7% and 1.67%, which zero
      // digits would round to 17% and 2%.
      ['Defaults', d.perBlock ? `${formatPercent(d.perBlock.defaultTradePct)} trade · ${formatPercent(d.perBlock.defaultAddPct)} add · ${formatPercent(d.perBlock.defaultRemovePct)} remove, each of the asset's reserve` : null],
      ['Peak window', d.perBlock ? `${formatCount(d.perBlock.peakWindowDays)} days` : null],
    ]),
    table(['Asset', 'Reserve', 'Trade / add / remove', 'Peak pressure', 'Tradable'], perBlock.map(r => [
      explorerLink(assetLabelWithId(r.asset), assetUrl(ctx.explorerBaseUrl, r.asset.assetId)),
      formatUsd(r.reserveUsd),
      `${formatPercent(r.tradeLimitPct, 0)} / ${formatPercent(r.addLimitPct, 0)} / ${formatPercent(r.removeLimitPct, 0)}${r.overridden ? ' (overridden)' : ''}`,
      r.peakPressurePct == null ? DASH : `${formatPercent(r.peakPressurePct)}${r.peakBlockHeight ? ` at block ${formatCount(r.peakBlockHeight)}` : ''}`,
      (r.tradable ?? []).length >= 4 ? 'all' : (r.tradable ?? []).join(', ') || 'none',
    ])),
    h3('Circuit-breaker trips'),
    kv([
      ['Trips', `${formatCount(d.trips?.total)} total · ${formatCount(d.trips?.enforcementTotal)} real enforcements`],
      ['Direct / nested', `${formatCount(d.trips?.directTotal)} / ${formatCount(d.trips?.nestedTotal)}`],
    ]),
    table(['Error', 'Count', 'Enforcement'], (d.trips?.byError ?? []).slice(0, 6).map(e => [
      e.name, formatCount(e.count), e.enforcement ? 'yes' : 'no',
    ])),
    h3('What is switched off'),
    bullets([
      `${formatCount(d.freezes?.paused?.length)} call${d.freezes?.paused?.length === 1 ? '' : 's'} paused${(d.freezes?.paused ?? []).length ? `: ${(d.freezes!.paused).slice(0, 6).map(p => `${p.pallet}.${p.call}`).join(', ')}` : ''}`,
      // `hubTradability` is the ALLOWED set, not the blocked one. Printed bare,
      // "Hub asset tradability: Sell" reads as "selling is switched off" under a
      // heading called "What is switched off" — the exact opposite.
      (d.freezes?.hubTradability ?? []).length
        ? `Hub asset (H2O): the only PERMITTED operation${(d.freezes?.hubTradability ?? []).length === 1 ? ' is' : 's are'} ${(d.freezes?.hubTradability ?? []).join(' and ')} — that list is what is allowed, not what is blocked, and it is permanent by design: H2O is sold into the pool and never bought out of it`
        : 'Hub asset (H2O): no tradability restriction recorded',
      `${formatCount(d.freezes?.omnipool?.length)} of ${formatCount(d.freezes?.omnipoolAssetCount)} listed Omnipool assets carry a tradability restriction · ${formatCount(d.freezes?.stableswap?.length)} stableswap assets restricted · ${formatCount(d.freezes?.delisted?.length)} assets wound down (frozen and since removed from the pool, so they are no longer among the listed ones)`,
    ]),
    h3('Lending solvency'),
    table(['Market', 'Role', 'Borrowers', 'Collateral', 'Debt', 'Bad debt'], (d.risk?.markets ?? []).map(m => [
      `${m.label} (\`${m.key}\`)`, m.role, formatCount(m.borrowers), formatUsd(m.collateralUsd), formatUsd(m.debtUsd), m.badDebtUsd > 0 ? formatUsd(m.badDebtUsd) : 'none',
    ])),
    // A chain-wide `Liquidation.Liquidated` count with no market dimension, so it
    // sits BELOW the per-market table and names its own scope — printed beside
    // one market's row it would read as that market's.
    kv([['Liquidations', d.risk?.liquidations ? `${formatCount(d.risk.liquidations.day)} today · ${formatCount(d.risk.liquidations.month)} in 30 days · ${formatCount(d.risk.liquidations.total)} ever — chain-wide, ACROSS ALL the markets above, not the primary market's alone` : null]]),
    note('These markets are ISOLATED — their collateral and debt are never blended. get_money_market carries the per-market and per-account risk.'),
    h3('Guardians'),
    kv([
      ['Technical Committee', d.guardians?.techCommittee ? `${formatCount(d.guardians.techCommittee.size)} members · ${formatCount(d.guardians.techCommittee.majority)} for a majority · ${formatCount(d.guardians.techCommittee.superMajority)} for a super-majority` : null],
      ['Whitelisted calls outstanding', formatCount(d.guardians?.outstandingWhitelisted?.length)],
    ]),
    wh
      ? joinBlocks(h3('Wormhole backing'), kv([
        ['Assets', formatCount(wh.assets)],
        ['Locked vs issued', `${formatUsd(wh.lockedUsd)} custody against ${formatUsd(wh.issuanceUsd)} issued`],
        ['Worst status', wh.indexBehind ? `${wh.worstStatus} — the Hydration index was behind the chain when supply was read, so a shortfall is not graded until indexing catches up` : wh.worstStatus],
        ['Deficit / surplus', `${formatUsd(wh.deficitUsd)} / ${formatUsd(wh.surplusUsd)}`],
        ['In flight / queued', `${formatCount(wh.inflightCount)} / ${formatCount(wh.queuedCount)}`],
        ['Snapshot', wh.asOf ? `${formatTime(wh.asOf)} · ${relativeAge(wh.asOf)}` : null],
      ]))
      : null,
    h3('Latest safety actions'),
    bullets((d.timeline ?? []).slice(0, 6).map(t => (
      `${formatTime(t.blockTimestamp)} · **${t.label}**${t.asset ? ` · ${assetLabel(t.asset)}` : ''}${t.detail ? ` — ${t.detail}` : ''} (block ${formatCount(t.blockHeight)})`
    ))),
  )
}

/**
 * The security dashboard, cut to the depth the rendering shows. The upstream
 * payload is 206 KB and nearly all of it is history an answer never quotes — a
 * 327-entry safety timeline, 60 fuse rows with their lockdown logs, every
 * liquidation and breaker trip on record, the full egress-account roster. Kept
 * whole it would overrun the text budget and hand back JSON that no longer
 * parses, so `format: "json"` gets exactly what `format: "markdown"` states.
 */
function securityJson(d: SecurityDashboard): unknown {
  const drop = <T extends object>(source: T | undefined, keys: string[]): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(source ?? {})) if (!keys.includes(k)) out[k] = v
    return out
  }
  const risk = d.risk as unknown as Record<string, unknown> | undefined
  return {
    ...d,
    withdraw: drop(d.withdraw, ['egressAccounts', 'localAssets']),
    fuses: {
      ...drop(d.fuses, ['rows', 'lockdowns']),
      rows: [...(d.fuses?.rows ?? [])].sort((a, b) => (b.usagePct ?? 0) - (a.usagePct ?? 0)).slice(0, 8),
    },
    perBlock: {
      ...drop(d.perBlock, ['rows']),
      rows: [...(d.perBlock?.rows ?? [])].sort((a, b) => (b.peakPressurePct ?? 0) - (a.peakPressurePct ?? 0)).slice(0, 8),
    },
    trips: { ...drop(d.trips, ['recent']), byError: (d.trips?.byError ?? []).slice(0, 6) },
    freezes: { ...drop(d.freezes, ['paused', 'delisted']), paused: (d.freezes?.paused ?? []).slice(0, 6), delistedCount: (d.freezes?.delisted ?? []).length },
    risk: {
      ...drop(risk, ['liquidations', 'largestMoves']),
      liquidations: drop(risk?.liquidations as object | undefined, ['recent']),
    },
    timeline: (d.timeline ?? []).slice(0, 6),
  }
}

/* ============ volume ============ */

const MAX_VOLUME_ROWS = 10

function renderVolume(d: PlatformVolume, ctx: ToolContext): string {
  const base = ctx.explorerBaseUrl
  const poolHref = (p: PlatformVolume['topPools'][number]): string | null =>
    p.venue === 'omnipool' ? omnipoolPageUrl(base) : p.poolId != null ? poolUrl(base, p.poolId) : p.address ? v3PoolUrl(base, p.address) : null
  const venues = [...(d.venues ?? [])].sort((a, b) => (b.kpis?.d7?.volumeUsd ?? 0) - (a.kpis?.d7?.volumeUsd ?? 0))
  return joinBlocks(
    h2('Volume'),
    kv([
      ['Windows end at', d.asOf ? `${formatTime(d.asOf)} (the volume models' cut: the first hour not yet published)` : 'the volume models are empty'],
      ['Page', explorerLink('explorer', volumePageUrl(base))],
    ]),
    h3('Routed volume — every trade once, netted across its route'),
    table(['Window', 'Routed volume', 'Change vs prior', 'Trades'], WINDOW_KEYS.map(k => [
      WINDOW_LABEL[k], formatUsd(d.routed?.[k]?.volumeUsd), changeCell(d.routed?.[k]), formatCount(d.routedTrades?.[k]),
    ])),
    h3('Venue volume — every fill once, in the pool it executed in'),
    table(['Venue', '24H', '7D', '7D change', '30D'], [
      ...venues.map(v => [
        venueLabel(v.venue), formatUsd(v.kpis?.d1?.volumeUsd), formatUsd(v.kpis?.d7?.volumeUsd), changeCell(v.kpis?.d7), formatUsd(v.kpis?.d30?.volumeUsd),
      ]),
      ['**All venues**', formatUsd(d.venueTotal?.d1?.volumeUsd), formatUsd(d.venueTotal?.d7?.volumeUsd), changeCell(d.venueTotal?.d7), formatUsd(d.venueTotal?.d30?.volumeUsd)],
    ]),
    note('Venue volumes sum to MORE than routed volume: a trade routed through two pools is one routed trade and a fill in each pool. Quote routed volume for "how much traded on Hydration" (it is the DefiLlama figure) and venue/pool volume for "how busy is this pool". The Omnipool counts a user swap once. aToken wraps are in neither.'),
    h3('Top pools — 7D'),
    table(['Pool', 'Venue', '7D volume', 'TVL', '7D volume / TVL'], (d.topPools ?? []).slice(0, MAX_VOLUME_ROWS).map(p => {
      const href = poolHref(p)
      return [href ? explorerLink(userLine(p.name, 80), href) : userLine(p.name, 80), venueLabel(p.venue), formatUsd(p.volume7dUsd), formatUsd(p.tvlUsd), ratioPct(p.volumeTvl7d)]
    }), 'no pool traded in the 7 days'),
    note('7D volume / TVL is the window\'s volume over the pool\'s MEAN daily TVL across the same 7 days — a ratio for the window, not annualised.'),
    h3('Top assets — 7D'),
    table(['Asset', '7D volume', 'Share'], (d.topAssets ?? []).slice(0, MAX_VOLUME_ROWS).map(a => [
      explorerLink(assetLabelWithId(a.asset), assetUrl(base, a.asset.assetId)), formatUsd(a.volume7dUsd), formatPercent(a.sharePct),
    ]), 'no asset traded in the 7 days'),
    note('Asset volume is the value of the asset\'s own legs, sold plus bought, so one swap A→B counts for A and for B; Share is the asset\'s 7D volume over the All venues 7D volume above, so an asset in every swap is at 100 % and the shares add up to about 200 %. The Omnipool hub H2O is plumbing and never listed.'),
    h3('Top traders — 7D'),
    table(['Account', '7D volume', 'Trades'], (d.topTraders ?? []).slice(0, MAX_VOLUME_ROWS).map(t => [
      explorerLink(accountLabel(t.account), accountUrl(base, t.account.address)), formatUsd(t.volume7dUsd), formatCount(t.trades),
    ]), 'no trades in the 7 days'),
    d.tradersWindow
      ? note(`Traders are per account (not per related set) on the netted per-trade model — the Explorer's account "Trading" figure — over blocks ${formatCount(d.tradersWindow.fromBlock)} → ${formatCount(d.tradersWindow.toBlock)}${d.tradersWindow.asOfBlock != null ? `; the model holds trades through block ${formatCount(d.tradersWindow.asOfBlock)}` : ''}.`)
      : null,
    note(CUT_NOTE),
  )
}

function volumeJson(d: PlatformVolume): unknown {
  return {
    asOf: d.asOf,
    routed: d.routed,
    routedTrades: d.routedTrades,
    venues: d.venues,
    venueTotal: d.venueTotal,
    // The chart is a series; its grid is described, never returned raw.
    chart: d.chart ? { stepSec: d.chart.stepSec, buckets: d.chart.buckets?.length ?? 0, from: d.chart.buckets?.[0] ?? null, to: d.chart.buckets?.[d.chart.buckets.length - 1] ?? null } : null,
    topPools: (d.topPools ?? []).slice(0, MAX_VOLUME_ROWS),
    topAssets: (d.topAssets ?? []).slice(0, MAX_VOLUME_ROWS).map(a => ({ asset: { assetId: a.asset.assetId, symbol: a.asset.symbol }, volume7dUsd: a.volume7dUsd, sharePct: a.sharePct })),
    topTraders: (d.topTraders ?? []).slice(0, MAX_VOLUME_ROWS).map(t => ({ account: { address: t.account.address, tag: t.account.tag?.id ?? null, identity: t.account.identity ?? null }, volume7dUsd: t.volume7dUsd, trades: t.trades })),
    tradersWindow: d.tradersWindow,
  }
}

/* ============ liquidity ============ */

function renderLiquidity(omni: OmnipoolResponse | null, pools: PoolsIndex | null, ctx: ToolContext): string {
  const byVenue = new Map<string, { count: number; tvl: number }>()
  for (const p of (pools?.pools ?? []) as PoolListEntry[]) {
    const slot = byVenue.get(p.kind) ?? { count: 0, tvl: 0 }
    slot.count += 1
    slot.tvl += p.tvlUsd ?? 0
    byVenue.set(p.kind, slot)
  }
  const venuesUsd = [...byVenue.values()].reduce((sum, v) => sum + v.tvl, 0)
  const label: Record<string, string> = { omnipool: 'Omnipool', stableswap: 'Stableswap', xyk: 'XYK', uniswapv3: 'Uniswap v3' }
  const hub = omni ? scaleAmount(omni.hubReserveTotal, HUB_DECIMALS) : null
  const assets = [...(omni?.assets ?? [])].sort((a, b) => (b.reserveUsd ?? 0) - (a.reserveUsd ?? 0))
  const overCap = assets.filter(a => a.weightPct != null && a.capPct != null && a.weightPct > a.capPct + 0.01)
  const atCap = assets.filter(a => !overCap.includes(a) && capMarker(a.weightPct, a.capPct) !== '')

  return joinBlocks(
    h2('Liquidity'),
    pools
      ? joinBlocks(
        kv([
          ['Total TVL', formatUsd(pools.totalTvlUsd)],
          ['Pools', `${formatCount((pools.pools ?? []).length)} (${formatCount((pools.pools ?? []).filter(p => (p.tvlUsd ?? 0) <= 0).length)} hold nothing)`],
          ['Directory', explorerLink('explorer', liquidityPageUrl(ctx.explorerBaseUrl))],
        ]),
        // Each venue's share of what the venues hold, so the column adds up to 100 %;
        // the total above counts a pool another pool holds once (nestedTvlNote).
        table(['Venue', 'Pools', 'TVL', 'Share'], [...byVenue.entries()].sort((a, b) => b[1].tvl - a[1].tvl).map(([kind, v]) => [
          label[kind] ?? kind,
          formatCount(v.count),
          formatUsd(v.tvl),
          venuesUsd > 0 ? formatPercent((v.tvl / venuesUsd) * 100) : DASH,
        ])),
        nestedTvlNote(pools),
      )
      : null,
    omni
      ? joinBlocks(
        h3('Omnipool'),
        kv([
          ['TVL', formatUsd(omni.tvlUsd)],
          ['Listed assets', formatCount(omni.assetCount)],
          ['Hub reserve', hub == null ? DASH : `${formatNumber(hub)} ${HUB_SYMBOL}${omni.lrnaPrice != null ? ` (${formatUsd(hub * omni.lrnaPrice)})` : ''}`],
          ['Hub price', formatUsd(omni.lrnaPrice)],
          ['Page', explorerLink('Omnipool', omnipoolPageUrl(ctx.explorerBaseUrl))],
        ]),
        table(['Asset', 'Reserve', 'USD', `Hub (${HUB_SYMBOL})`, 'Weight', 'Cap'], assets.map(a => [
          explorerLink(assetLabelWithId(a.asset), assetUrl(ctx.explorerBaseUrl, a.asset.assetId)),
          formatAmount(a.reserve, a.asset.decimals),
          formatUsd(a.reserveUsd),
          formatAmount(a.hubReserve, HUB_DECIMALS),
          a.weightPct == null ? DASH : formatPercent(a.weightPct),
          a.capPct == null ? DASH : `${formatPercent(a.capPct, 0)}${capMarker(a.weightPct, a.capPct)}`,
        ])),
        overCap.length || atCap.length
          ? note([
            overCap.length ? `Over the weight cap: ${overCap.map(a => assetLabel(a.asset)).join(', ')} — the cap bounds what may be ADDED, so an asset can sit above it without being forced down.` : null,
            atCap.length ? `At the cap: ${atCap.map(a => assetLabel(a.asset)).join(', ')}.` : null,
            'Either way, no further liquidity can be added to that asset until governance raises its cap.',
          ].filter(Boolean).join(' '))
          : note('No Omnipool asset is at or over its weight cap.'),
      )
      : null,
    note('Call get_pools for one pool\'s composition, providers and activity, or for the full directory with filters.'),
  )
}

const INPUT_SHAPE = {
  dashboard: z.enum(DASHBOARDS).describe('Which dashboard; each is described in the tool description\'s list.'),
  range: z.enum(RANGES).optional().describe("Window for the 'revenue' dashboard only: '30d' (default), '1y' or 'all'. Ignored, with a note, on every other dashboard."),
  format: formatParam,
}

/* ============ handler ============ */

async function handler(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  const parsed = parseInput(INPUT_SHAPE, input)
  if (!parsed.ok) {
    return failure(invalidArgument(`get_protocol_stats needs a \`dashboard\` of ${DASHBOARDS.join(', ')}${input.dashboard ? ` (got ${JSON.stringify(input.dashboard)})` : ''}. ${parsed.error.message}`))
  }
  const dashboard: Dashboard = parsed.value.dashboard
  // `/explorer/revenue` defaults to 30d and `/explorer/revenue/stakers` to all;
  // left implicit, one answer would carry two different windows.
  const range = parsed.value.range ?? '30d'
  const errors: ToolError[] = []
  // `range` exists only on the revenue routes; elsewhere it is said to be
  // ignored rather than silently dropped or turned into an upstream 400.
  const rangeNote = parsed.value.range && dashboard !== 'revenue'
    ? note(`\`range\` applies only to the revenue dashboard; the ${dashboard} dashboard has a fixed window, so "${parsed.value.range}" was ignored.`)
    : null

  try {
    if (dashboard === 'revenue') {
      const [revRes, stakersRes, flowRes, userRes] = await Promise.allSettled([
        ctx.upstream.get<RevenueDashboard>('/explorer/revenue', { range }, { ttlMs: 60_000, timeoutMs: 60_000 }),
        ctx.upstream.get<StakerDistributions>('/explorer/revenue/stakers', { range }, { ttlMs: 60_000, timeoutMs: 60_000 }),
        ctx.upstream.get<RevenueFlow>('/explorer/revenue/flow', undefined, { ttlMs: 5_000 }),
        ctx.upstream.get<UserRevenueSummary>('/explorer/revenue/users/summary', undefined, { ttlMs: 60_000 }),
      ])
      if (revRes.status === 'rejected') return failure(toolErrorFromUpstream(revRes.reason, 'The revenue dashboard'))
      if (stakersRes.status === 'rejected') errors.push(toolErrorFromUpstream(stakersRes.reason, 'Staker distributions'))
      if (flowRes.status === 'rejected') errors.push(toolErrorFromUpstream(flowRes.reason, 'The live revenue flow'))
      const stakers = stakersRes.status === 'fulfilled' ? stakersRes.value : null
      const flow = flowRes.status === 'fulfilled' ? flowRes.value : null
      if (userRes.status === 'rejected') errors.push(toolErrorFromUpstream(userRes.reason, 'User Revenue totals'))
      const userRevenue = userRes.status === 'fulfilled' ? userRes.value : null
      const markdown = joinBlocks(renderRevenue(revRes.value, stakers, flow, ctx), userRevenue ? renderUserRevenue(userRevenue) : null)
      return output(ctx, fit(markdown, ctx), {
        revenue: { ...revRes.value, history: revRes.value.history ? { range: revRes.value.history.range, bucketSeconds: revRes.value.history.bucketSeconds } : null },
        stakers: stakers ? { ...stakers, series: (stakers.series ?? []).map(s => ({ pot: s.pot, points: s.points?.length ?? 0 })) } : null,
        flow,
        // Net User Revenue; a null window is not fully published (never 0). Not additive with `revenue`.
        userRevenue,
      }, errors)
    }

    if (dashboard === 'hdx') {
      const d = await ctx.upstream.get<HdxDashboard>('/explorer/hdx', undefined, { ttlMs: 60_000, timeoutMs: 60_000 })
      // `structure` carries a 200-week ownership matrix and `unlocks.buckets`
      // a full schedule; neither is an answer, so neither is returned raw.
      return output(ctx, fit(joinBlocks(rangeNote, renderHdx(d, ctx)), ctx), { ...d, structure: undefined, churn: undefined })
    }

    if (dashboard === 'hollar') {
      const d = await ctx.upstream.get<HollarDashboard>('/explorer/hollar', undefined, { ttlMs: 60_000, timeoutMs: 60_000 })
      return output(ctx, fit(joinBlocks(rangeNote, renderHollar(d, ctx)), ctx), {
        ...d,
        peg: d.peg ? { ...d.peg, hourly: undefined } : null,
        hsm: d.hsm ? { ...d.hsm, reserveHistory: undefined, arbitrageDaily: undefined, tradesDaily: undefined } : null,
        trends: undefined,
      })
    }

    if (dashboard === 'ice') {
      const d = await ctx.upstream.get<IceDashboard>('/explorer/ice', undefined, { ttlMs: 60_000, timeoutMs: 60_000 })
      return output(ctx, fit(joinBlocks(rangeNote, renderIce(d, ctx)), ctx), {
        ...d,
        migration: d.migration ? { migrated: d.migration.migrated, cancelled: d.migration.cancelled, remainingSchedules: d.migration.remainingSchedules } : null,
      })
    }

    if (dashboard === 'juicer') {
      const d = await ctx.upstream.get<JuicerDashboard>('/explorer/juicer', undefined, { ttlMs: 30_000, timeoutMs: 60_000 })
      return output(ctx, fit(joinBlocks(rangeNote, renderJuicer(d, ctx)), ctx), {
        ...d,
        vaults: d.vaults.map(v => ({ ...v, positions: v.positions.slice(0, 25), withdrawals: v.withdrawals.slice(0, 25) })),
        perDay: d.perDay.slice(-30),
      })
    }

    if (dashboard === 'bil') {
      const d = await ctx.upstream.get<BilDashboardResponse>('/explorer/bil', undefined, { ttlMs: 30_000, timeoutMs: 60_000 })
      return output(ctx, fit(joinBlocks(rangeNote, renderBil(d, ctx)), ctx), {
        ...d,
        positions: d.positions.slice(0, 25),
        queue: d.queue ? { ...d.queue, requests: d.queue.requests.filter(r => r.status !== 'claimed' && r.status !== 'cancelled').slice(0, 25) } : null,
        ladder: d.ladder ? { ...d.ladder, buckets: d.ladder.buckets.slice(0, 60) } : null,
        pool: d.pool ? { ...d.pool, history: d.pool.history.slice(-30) } : null,
        perDay: d.perDay.slice(-30),
      })
    }

    const bondFamily = bondFamilyOfDashboard(dashboard)
    if (bondFamily) {
      const d = await ctx.upstream.get<BondDashboardResponse>(`/explorer/bonds/${bondFamily}`, undefined, { ttlMs: 30_000, timeoutMs: 60_000 })
      return output(ctx, fit(joinBlocks(rangeNote, renderBonds(d, ctx)), ctx), bondsJson(d))
    }

    if (dashboard === 'volume') {
      const d = await ctx.upstream.get<PlatformVolume>('/explorer/volume', undefined, { ttlMs: 60_000, timeoutMs: 60_000 })
      return output(ctx, fit(joinBlocks(rangeNote, renderVolume(d, ctx)), ctx), volumeJson(d))
    }

    if (dashboard === 'security') {
      const d = await ctx.upstream.get<SecurityDashboard>('/explorer/security', undefined, { ttlMs: 30_000, timeoutMs: 60_000 })
      // 206 KB upstream, and most of it is depth no answer uses: a 327-entry
      // timeline, 60 fuse rows, the full egress-account roster. The structured
      // record mirrors what was rendered so `format: "json"` stays parseable.
      return output(ctx, fit(joinBlocks(rangeNote, renderSecurity(d, ctx)), ctx), securityJson(d))
    }

    const [omniRes, poolsRes] = await Promise.allSettled([
      ctx.upstream.get<OmnipoolResponse>('/explorer/omnipool', undefined, { ttlMs: 30_000, timeoutMs: 60_000 }),
      ctx.upstream.get<PoolsIndex>('/explorer/pools', undefined, { ttlMs: 30_000, timeoutMs: 60_000 }),
    ])
    if (omniRes.status === 'rejected') errors.push(toolErrorFromUpstream(omniRes.reason, 'The Omnipool'))
    if (poolsRes.status === 'rejected') errors.push(toolErrorFromUpstream(poolsRes.reason, 'The liquidity directory'))
    const omni = omniRes.status === 'fulfilled' ? omniRes.value : null
    const pools = poolsRes.status === 'fulfilled' ? poolsRes.value : null
    if (!omni && !pools) return failure(errors)
    return output(ctx, fit(joinBlocks(rangeNote, renderLiquidity(omni, pools, ctx)), ctx), {
      omnipool: omni ? { ...omni, history: undefined } : null,
      venues: pools ? { totalTvlUsd: pools.totalTvlUsd, nestedTvlUsd: pools.nestedTvlUsd ?? null, poolCount: (pools.pools ?? []).length } : null,
    }, errors)
  } catch (err) {
    return failure([...errors, toolErrorFromUpstream(err, `The ${dashboard} dashboard`)])
  }
}

export const protocolTools: ToolDefinition[] = [{
  name: 'get_protocol_stats',
  title: 'Protocol dashboards',
  description: DESCRIPTION,
  inputSchema: INPUT_SHAPE,
  handler,
}]

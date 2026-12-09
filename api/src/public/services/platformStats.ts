import type { ClickHouseClient } from '../../db/client.ts'
import { cachedSwr } from '../../services/cache.ts'
import { isMoneyMarketAToken } from '../../services/explorerAssets.ts'
import { getPoolsIndex } from '../../services/poolService.ts'
import { indexNesting, type Nesting } from '../../services/poolNesting.ts'
import { protocolRevenueWindows, revenueColdMarks, revenueTailHours, revenueTailRows } from '../../services/revenueStreams.ts'
import { renderUsd } from '../../services/valuation.ts'
import { UNMEASURED_ERAS, unmeasuredText, userRevenueWindows } from '../../services/userRevenueRead.ts'
import { decimalToScaled, formatUsd } from './accountBalances.ts'
import { type MmReserveState, type MoneyMarketSupply, moneyMarketSupply } from './moneyMarketReserves.ts'
import { omnipoolVolumes, poolVolumes, routedTradesUsd } from '../../services/poolVolumes.ts'
import { ensurePoolService } from './poolWiring.ts'
import { SupplyUnresolvableError, totalSupplyRaw } from './coingecko.ts'

// GET /v1/stats/platform: the chain-wide TVL and 24-hour volume headline.
//
// The two halves come from different clocks and say so:
//  * TVL is CURRENT state, read from the shared pool service — the same model the
//    explorer's /liquidity page renders, so the public number and the page can
//    never disagree. Its Omnipool total excludes the H2O hub leg (the hub is the
//    pool's internal accounting unit, not deposited value).
//  * Volume is the rolling 24 hours of `pool_swap_legs`, anchored to the newest
//    indexed block. `asOf`/`blockHeight` describe THAT anchor; the TVL snapshot is
//    the newest block state and may sit a few blocks apart.
//
// `totalUsd` remains the POOLED total — omnipool + stableswap + xyk + the
// concentrated-liquidity (Uniswap v3) pools. The
// money-market figure is reported beside it and deliberately NOT added in,
// because the pooled total and the money-market total OVERLAP IN BOTH
// DIRECTIONS (AGENTS.md, the folded-asset conservation rule):
//
//  * `moneyMarketFoldedUsd` — money market → pools. Stableswap SHARE tokens
//    (2-Pool-GDOT, 3-Pool, …) deposited as money-market collateral. A share token
//    IS a claim on a pool whose reserves are already in `stableswapUsd`.
//  * `pooledATokenUsd` — pools → money market. The pools themselves DEPOSIT into
//    the money market and hold the receipt: pool 690 holds aDOT, 4200 holds aETH,
//    the stablepools hold aUSDT/aUSDC/aEURC/aSOL, 10055 holds BIL, the
//    Omnipool holds aDOT (asset 1001) directly, and the aDOT/HOLLAR Uniswap v3
//    pool holds aDOT as its token0. Every one of those aTokens is
//    also inside `moneyMarketSupplyUsd`, because the pool is one of the reserve's
//    suppliers. Measured 2026-08-13: $8.58 M across ten priced pools, of which
//    aDOT alone is $3.23 M — 74% of the core market's DOT reserve is deposited by
//    Hydration's own pools.
//
// Staking-backed stHDX ($10.9 M in the GIGAHDX market) is NOT an overlap: that HDX
// is locked in its holder's own wallet and no pool holds it.
//
// Both fold components are published so the two surfaces reconcile exactly:
//
//     totalUsd + moneyMarketSupplyUsd - moneyMarketFoldedUsd - pooledATokenUsd
//       == /hydration-web/v1/stats `tvl`
//
// to the cent, because that endpoint folds THESE strings rather than recomputing.
// The identity is per computation: the two routes are held for 600 s and 60 s, so
// two responses fetched minutes apart differ by whatever moved in between.
// A consumer that wants one platform headline should use /hydration-web/v1/stats.
//
// Two more headline figures ride beside them, each from the model that already
// states it elsewhere, so no number here has a second definition:
//
//  * `hollar.totalSupply` — HOLLAR outstanding: minted (money-market borrows and
//    HSM sales) minus burned (repayments and HSM buybacks), i.e. the ERC-20's
//    `totalSupply`, reconstructed from the wallet-balance model. The read
//    /coingecko/v1/totalsupply/hollar renders in whole tokens, published here
//    raw per the /v1 amount convention. Null — never 0 — when unreadable.
//  * `protocolRevenue` — the explorer's /revenue headline totals, from the shared
//    cold/tail composition in services/revenueStreams.ts (protocolRevenueWindows):
//    event-time USD, protocol share only, the protocol's own accounts' payments
//    to itself excluded.
//  * `userRevenue` — what USERS earned (net, accrual basis, holder class `user`),
//    from the shared read of the User Revenue fold (services/userRevenueRead.ts,
//    the totals the explorer's /revenue page shows). Closed hours only, cut at
//    `publishedThrough`; a window the fold has not fully covered is null, never 0.
//    Not additive with `protocolRevenue`.

/** The window the headline reports. */
const VOLUME_WINDOW = '24h' as const

export interface PlatformStats {
  asOf: string | null
  blockHeight: number | null
  tvl: {
    omnipoolUsd: string | null
    stableswapUsd: string | null
    xykUsd: string | null
    /**
     * The concentrated-liquidity (Uniswap v3) pools' event-implied holdings at
     * current prices — part of `totalUsd` like the three pallet venues. A pool
     * whose tokens the registry cannot name has no TVL and contributes nothing.
     */
    uniswapV3Usd: string | null
    /**
     * Every money-market reserve's supplied side at current prices, across all
     * three isolated markets. Null — never 0 — when the reserve-state model has
     * no rows (no aToken anchor) or nothing in it could be priced. Not part of
     * `totalUsd`; see the header.
     */
    moneyMarketSupplyUsd: string | null
    /** The part of `moneyMarketSupplyUsd` that is pool-share collateral, already inside the pooled venues. */
    moneyMarketFoldedUsd: string | null
    /** The part of the pooled venues that is aTokens, already inside `moneyMarketSupplyUsd` (a nested leg excluded). */
    pooledATokenUsd: string | null
    /** The part of the pooled venues that is another counted pool's share (or the aToken over one), left out of `totalUsd`. */
    nestedPoolUsd: string | null
    /** The four venues summed, each pool's liquidity once: `nestedPoolUsd` is out. */
    totalUsd: string | null
  }
  volume24h: {
    omnipoolUsd: string
    stableswapUsd: string
    xykUsd: string
    /** The Uniswap v3 pools' fills, single-counted like the other venues (routed hops and direct EVM swaps alike). */
    uniswapV3Usd: string
    /**
     * Netted end-to-end: a multi-hop route counts once, so per-venue sums exceed
     * it. Trades that are only an aToken wrap are excluded — see `all_aave` in
     * poolVolumes.ts, which this shares with the DefiLlama facade.
     */
    totalRoutedUsd: string
  }
  hollar: {
    /** Raw on-chain units (asset 222, 18 decimals); null — never 0 — when the supply model is unreadable. */
    totalSupply: string | null
  }
  protocolRevenue: {
    last24hUsd: string
    last7dUsd: string
    last30dUsd: string
    allTimeUsd: string
  }
  userRevenue: PlatformUserRevenue
}

export interface PlatformUserRevenue {
  /** Net USD over the last 24 / 168 / 720 closed hours and all time; null while the window is not fully folded. */
  last24hUsd: string | null
  last7dUsd: string | null
  last30dUsd: string | null
  allTimeUsd: string | null
  /** End of the newest folded hour (ISO); every amount is "through" it. */
  publishedThrough: string | null
  coverage: {
    /** Start of the first folded hour (ISO). */
    from: string | null
    /** No unfolded hour between the first and the newest folded one. */
    complete: boolean
    /** What User Revenue does not measure: era gaps, and token gaps with their reason (userRevenueRead.unmeasuredText). */
    unmeasured: string[]
  }
}

const isoOf = (seconds: number | null): string | null => (seconds == null ? null : new Date(seconds * 1000).toISOString())

/** The User Revenue headline; a failed read is all-null (incomplete), never a failed platform response. */
async function userRevenueTotals(client: ClickHouseClient): Promise<PlatformUserRevenue> {
  try {
    const w = await userRevenueWindows(client)
    const usd = (v: bigint | null): string | null => (v == null ? null : renderUsd(v))
    return {
      last24hUsd: usd(w.day),
      last7dUsd: usd(w.week),
      last30dUsd: usd(w.month),
      allTimeUsd: usd(w.allTime),
      publishedThrough: isoOf(w.coverage.publishedThrough),
      coverage: { from: isoOf(w.coverage.firstHour), complete: w.coverage.complete, unmeasured: w.coverage.unmeasured.map(unmeasuredText) },
    }
  } catch (err) {
    console.error('[public-api] platform stats: user revenue unreadable', err instanceof Error ? err.message : err)
    return {
      last24hUsd: null, last7dUsd: null, last30dUsd: null, allTimeUsd: null, publishedThrough: null,
      coverage: { from: null, complete: false, unmeasured: UNMEASURED_ERAS.map(unmeasuredText) },
    }
  }
}

/** HOLLAR's total supply, or null when the ERC-20 balance model cannot state it. */
async function hollarTotalSupply(client: ClickHouseClient): Promise<string | null> {
  try {
    return await totalSupplyRaw(client, 'hollar')
  } catch (err) {
    if (!(err instanceof SupplyUnresolvableError)) throw err
    console.error('[public-api] platform stats: HOLLAR supply unresolvable', err.message)
    return null
  }
}

/** The four trailing windows the explorer's /revenue tiles show, summed over every stream. */
async function protocolRevenueTotals(client: ClickHouseClient): Promise<PlatformStats['protocolRevenue']> {
  const nowSeconds = Math.floor(Date.now() / 1000)
  const marks = await revenueColdMarks(client)
  const tail = await revenueTailRows(client, revenueTailHours(marks, nowSeconds), marks)
  const windows = [...(await protocolRevenueWindows(client, marks, tail, nowSeconds)).values()]
  const sum = (pick: (w: (typeof windows)[number]) => bigint): string => renderUsd(windows.reduce((a, w) => a + pick(w), 0n))
  return {
    last24hUsd: sum(w => w.day),
    last7dUsd: sum(w => w.week),
    last30dUsd: sum(w => w.month),
    allTimeUsd: sum(w => w.allTime),
  }
}

/**
 * TVL as a 2-decimal string, the surface's USD wire shape (spec § Wire
 * conventions) — the same one the volume half arrives in from renderUsd, so both
 * halves of this response and the accounts endpoints all publish cents.
 *
 * Pool TVL is computed in floating point inside poolService (current holdings ×
 * current prices), so `toFixed` is the whole rounding here: the extra digits a
 * Decimal-string convention implies would be noise — cents is already past what
 * that model resolves.
 */
export function tvlUsdString(value: number | null): string | null {
  return value == null || !Number.isFinite(value) ? null : value.toFixed(2)
}

/**
 * A venue's TVL from the pool index.
 *
 * A pool whose legs are not all priced has no TVL at all (poolService's rule) and
 * contributes nothing, rather than making its whole venue unknown — 276 of the
 * chain's 289 XYK pools are unpriced dust. But a venue that HAS pools and not one
 * priced among them is unknown, not empty: reporting 0 there would publish a
 * broken price feed as a collapsed venue.
 */
export function venueTvlUsd(pools: Array<{ kind: string; tvlUsd: number | null }>, kind: 'stableswap' | 'xyk' | 'uniswapv3'): number | null {
  const venue = pools.filter(p => p.kind === kind)
  const priced = venue.filter(p => p.tvlUsd != null)
  if (venue.length > 0 && priced.length === 0) return null
  return priced.reduce((sum, p) => sum + (p.tvlUsd ?? 0), 0)
}

/**
 * The platform total: a sum of knowns, or nothing at all. Silently dropping an
 * unknown venue would understate the platform by that venue's whole value, which
 * reads as a crash in TVL rather than as missing data.
 */
export function sumKnownTvl(parts: Array<number | null>): number | null {
  return parts.some(p => p == null) ? null : parts.reduce((sum: number, p) => sum + (p ?? 0), 0)
}

/** The pool-index shape both folds read. */
export interface FoldablePool {
  kind: string
  poolId: number | null
  tvlUsd: number | null
  composition?: Array<{ asset: { assetId: number }; usd: number | null }>
}

/**
 * The share tokens of every pool THAT CONTRIBUTED TO THE POOLED TOTAL: a
 * Stableswap pool's `poolId` IS its share asset, an XYK pool's is its LP asset
 * (poolService's own keying).
 *
 * Holding one of these IS holding a claim on a pool whose reserves are already in
 * `stableswapUsd`/`xykUsd`, so a surface that folds another value source into the
 * pooled total must subtract the part denominated in them or it counts the same
 * liquidity twice.
 *
 * The `tvlUsd != null` guard is the enforced invariant, and it is the POOL's, not
 * the reserve's: poolService gives a pool no TVL at all unless EVERY leg is
 * priced, so an unpriced pool added nothing and its share token must not be
 * subtracted. Guarding on the money-market reserve's own price instead would be a
 * different, weaker condition — a share token can be priced through its underlying
 * while the pool behind it is not. Pool 10055 (BIL/HOLLAR) is the live near-miss:
 * it is priced today and one delisting away from the mismatch.
 */
export function poolShareAssetIds(pools: FoldablePool[]): Set<number> {
  const ids = new Set<number>()
  for (const pool of pools) {
    if (pool.tvlUsd == null) continue
    if (pool.poolId != null && (pool.kind === 'stableswap' || pool.kind === 'xyk')) ids.add(pool.poolId)
  }
  return ids
}

/**
 * The inverse fold: the money-market aTokens the POOLS hold.
 *
 * Hydration's pools are themselves money-market suppliers — pool 690 holds aDOT,
 * the stablepools hold aUSDT/aUSDC, the Omnipool holds asset 1001 (aDOT) — and each
 * of those receipts is inside `moneyMarketSupplyUsd` too, because the pool is one of
 * the reserve's suppliers. Summed here from the composition the index already
 * carries, over the same priced-pool set the pooled total was built from, so every
 * leg read here is one that WAS added (measured live: zero unpriced legs inside
 * priced pools, which is poolService's rule restated as data).
 *
 * `isMoneyMarketAToken` is every registry aToken the reserve map names — the
 * Hydrated wrappers (GETH, GSOL in the Omnipool) included, whose value is inside
 * `moneyMarketSupplyUsd` as their share reserve's supply exactly like aDOT's — so a
 * newly listed aToken folds without a deploy, the same property
 * `poolShareAssetIds` has. A wrapper whose pool is itself counted is a nested leg
 * first (poolNesting.ts): the pooled total already left it out, so it is not
 * folded again here.
 */
export function pooledATokenUsd(pools: FoldablePool[], nesting: Nesting<number> = indexNesting(pools)): number {
  // An aToken over a listed pool's share (GETH in the Omnipool) is also a NESTED
  // leg: `nestedPoolUsd` already took it out of the pooled total, so only what the
  // nesting did not remove is folded here — never the same value twice.
  const nested = new Map(nesting.claims.map(c => [`${c.pool}:${c.leg}`, c.usd]))
  let total = 0
  pools.forEach((pool, i) => {
    if (pool.tvlUsd == null) return
    ;(pool.composition ?? []).forEach((leg, j) => {
      if (isMoneyMarketAToken(leg.asset.assetId)) total += (leg.usd ?? 0) - (nested.get(`${i}:${j}`) ?? 0)
    })
  })
  return total
}

/** The part of the money market's supplied side that is pool-share collateral. */
export function moneyMarketFoldedUsd(reserves: Array<Pick<MmReserveState, 'assetId' | 'suppliedUsd'>>, shareAssetIds: Set<number>): bigint {
  return reserves.reduce(
    (sum, r) => (r.assetId != null && shareAssetIds.has(r.assetId) ? sum + (r.suppliedUsd ?? 0n) : sum),
    0n,
  )
}

/**
 * A venue whose TVL came back unknown is a null in the response — the honest value
 * — but nothing about a 200 says the price feed died. `refreshPrices` swallows its
 * own failures, so a total outage would publish an all-null TVL indefinitely and
 * quietly. This is the operator-visible half of that contract.
 */
function warnOnUnknownTvl(byVenue: Record<string, number | null>): void {
  const unknown = Object.entries(byVenue).filter(([, value]) => value == null).map(([venue]) => venue)
  if (unknown.length === 0) return
  console.warn(`[public-api] platform TVL unknown for ${unknown.join(', ')} — every pool of `
    + `${unknown.length > 1 ? 'those venues' : 'that venue'} is unpriced (check the price feed, not the pool model)`)
}

/** The TVL half of /v1/stats/platform, exactly as it is published. */
export interface TvlComponents {
  omnipoolUsd: string | null
  stableswapUsd: string | null
  xykUsd: string | null
  uniswapV3Usd: string | null
  moneyMarketSupplyUsd: string | null
  moneyMarketFoldedUsd: string | null
  pooledATokenUsd: string | null
  nestedPoolUsd: string | null
  totalUsd: string | null
}

/**
 * The TVL composition both TVL surfaces read.
 *
 * /v1/stats/platform publishes it as-is; /hydration-web/v1/stats folds these exact
 * STRINGS into one headline rather than recomputing from the underlying floats, so
 * the conservation equation in the header holds to the published cent instead of to
 * within a rounding step.
 */
export function tvlComponents(pools: FoldablePool[], moneyMarket: MoneyMarketSupply): TvlComponents {
  const omnipoolUsd = pools.find(p => p.kind === 'omnipool')?.tvlUsd ?? null
  const stableswapUsd = venueTvlUsd(pools, 'stableswap')
  const xykUsd = venueTvlUsd(pools, 'xyk')
  const uniswapV3Usd = venueTvlUsd(pools, 'uniswapv3')
  const venuesUsd = sumKnownTvl([omnipoolUsd, stableswapUsd, xykUsd, uniswapV3Usd])
  warnOnUnknownTvl({ omnipool: omnipoolUsd, stableswap: stableswapUsd, xyk: xykUsd, uniswapv3: uniswapV3Usd })
  // The venues as they hold, each pool's liquidity once: a pool holding another
  // listed pool's share counts that pool's reserves again (poolNesting.ts).
  const nesting = indexNesting(pools)
  const totalUsd = venuesUsd == null ? null : venuesUsd - nesting.total

  const shareIds = poolShareAssetIds(pools)
  const folded = moneyMarket.suppliedUsd == null ? null : moneyMarketFoldedUsd(moneyMarket.reserves, shareIds)
  return {
    omnipoolUsd: tvlUsdString(omnipoolUsd),
    stableswapUsd: tvlUsdString(stableswapUsd),
    xykUsd: tvlUsdString(xykUsd),
    uniswapV3Usd: tvlUsdString(uniswapV3Usd),
    moneyMarketSupplyUsd: moneyMarket.suppliedUsd == null ? null : formatUsd(moneyMarket.suppliedUsd),
    moneyMarketFoldedUsd: folded == null ? null : formatUsd(folded),
    // Always known when the pooled total is: it is summed over the priced pools
    // the total itself was built from.
    pooledATokenUsd: totalUsd == null ? null : tvlUsdString(pooledATokenUsd(pools, nesting)),
    nestedPoolUsd: totalUsd == null ? null : tvlUsdString(nesting.total),
    totalUsd: tvlUsdString(totalUsd),
  }
}

/**
 * The single de-duplicated platform headline, at the 1e-12 integer scale.
 *
 * THE CONSERVATION EQUATION (AGENTS.md's folded-asset rule). Writing D for direct
 * holdings and C for custody:
 *
 *   pooled(D + C)  +  moneyMarket(D + C)
 *     = headline(D)                                  the value held once
 *     + nestedPoolUsd(C)                             pool shares held BY the pools
 *     + moneyMarketFoldedUsd(C)                      pool shares held BY the market
 *     + pooledATokenUsd(C)                           aTokens held BY the pools
 *
 * where `totalUsd` is already pooled − nestedPoolUsd. No unattributed remainder:
 * every custody term is attributed, and each is SUBTRACTED from the total rather
 * than the beneficial side being scaled to fit. No value is removed twice: the
 * market's term is denominated in pool-share tokens, which are never aTokens, and
 * the pools' aToken term skips every leg the nesting already took (a wrapper over
 * a counted pool's share is both, and only the nesting removes it). Pool 690 is the worked case: its liquidity is
 * counted once in `stableswapUsd`, again as the market's 2-Pool-GDOT collateral, and
 * a third time as the aDOT the pool itself supplies; the two folds remove exactly
 * the second and the third.
 *
 * Null in, null out: a headline missing a whole venue or the whole money market is
 * unknown, not a smaller platform.
 */
export function foldedPlatformTvl(components: TvlComponents): bigint | null {
  const { totalUsd, moneyMarketSupplyUsd, moneyMarketFoldedUsd: folded, pooledATokenUsd: pooled } = components
  if (totalUsd == null || moneyMarketSupplyUsd == null || folded == null || pooled == null) return null
  const cents = (value: string): bigint => decimalToScaled(value, 12)
  return cents(totalUsd) + cents(moneyMarketSupplyUsd) - cents(folded) - cents(pooled)
}

export async function platformStats(client: ClickHouseClient): Promise<PlatformStats> {
  return cachedSwr('pub:stats:platform', 60_000, 300_000, async () => {
    ensurePoolService(client)
    const [index, omniVolume, stableVolume, xykVolume, v3Volume, routed, moneyMarket, hollarSupply, revenue, userRevenue] = await Promise.all([
      getPoolsIndex(),
      omnipoolVolumes(client, VOLUME_WINDOW),
      poolVolumes(client, 'stableswap', VOLUME_WINDOW),
      poolVolumes(client, 'xyk', VOLUME_WINDOW),
      poolVolumes(client, 'uniswapv3', VOLUME_WINDOW),
      routedTradesUsd(client, VOLUME_WINDOW),
      moneyMarketSupply(client),
      hollarTotalSupply(client),
      protocolRevenueTotals(client),
      userRevenueTotals(client),
    ])

    // The pool index already carries the Omnipool's TVL, computed by the same
    // buildComposition rule (reserves at current prices, hub leg excluded) that
    // getOmnipoolDetail applies. Reading it here instead of calling that model
    // avoids a whole-table state-history GROUP BY, a per-asset daily-candle series
    // and an accountRef() lookup into tag/identity caches this process never
    // initializes — for a number that is already in hand.
    return {
      asOf: omniVolume.asOf,
      blockHeight: omniVolume.blockHeight,
      tvl: tvlComponents(index.pools, moneyMarket),
      volume24h: {
        omnipoolUsd: omniVolume.totalVolumeUsd,
        stableswapUsd: stableVolume.totalVolumeUsd,
        xykUsd: xykVolume.totalVolumeUsd,
        uniswapV3Usd: v3Volume.totalVolumeUsd,
        totalRoutedUsd: routed.totalUsd,
      },
      hollar: { totalSupply: hollarSupply },
      protocolRevenue: revenue,
      userRevenue,
    }
  })
}

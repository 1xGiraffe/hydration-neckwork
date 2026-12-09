import { ATOKEN_RESERVE_ID } from './explorerAssets.ts'

// Liquidity nested inside liquidity.
//
// A pool can hold another pool's share: the Omnipool lists GETH and GSOL (the
// money-market aTokens over stableswap shares 4200 and 90001), Uniswap v3 pairs
// HOLLAR with them, and a stableswap or XYK pool could hold a share or an LP token
// outright. Each pool's own TVL rightly counts that holding — it is what the pool
// holds — but a total over several pools then counts the inner pool's reserves
// twice: once in the inner pool, once as the outer pool's claim on it.
//
// ONE rule, for every surface that sums pool TVLs into a venue-wide figure (the
// explorer's pools index and its filtered subtotals, public /v1/stats/platform,
// the Data API's /v1/stats/tvl, and through them the MCP): a leg is NESTED when its
// asset is the share (or LP) token of another pool that contributes to the same
// total, or the money-market aToken minted over such a share (`ATOKEN_RESERVE_ID`,
// the receipt fact for every registry aToken, wrappers included). Its value is
// subtracted once from the total; every per-pool TVL stays as it is.
//
//  * Only a pool IN THE SET counts: a leg claiming a pool that is not summed (an
//    unpriced pool, a filter that leaves it out) is the only place that value is
//    counted, and stays.
//  * A receipt over anything that is not a listed pool's share — aDOT over DOT,
//    BIL over uBIL — is not nested: what it claims is in no pool total.
//  * Chains de-nest without loss: each nested leg is subtracted exactly once, so
//    A holding B's share and B holding C's leaves A's own assets + B's own assets +
//    C, each once.
//  * What a pool's holders can claim is bounded by what the pool counted, so the
//    nested legs claiming one pool are capped at that pool's own contribution
//    (scaled down pro rata when a share's price stands above what it redeems for);
//    the total is never cut below the liquidity it actually holds.

export interface NestingLeg<T> { assetId: number; usd: T | null }

export interface NestingPool<T> {
  /** The share/LP asset this pool issues (a stableswap pool's id, an XYK pool's LP id); null when it has none. */
  shareId: number | null
  /** What the pool adds to the total; null when it adds nothing. */
  usd: T | null
  legs: ReadonlyArray<NestingLeg<T>>
}

export interface NestedClaim<T> {
  /** Index of the holding pool in the input, and of the leg in its `legs`. */
  pool: number
  leg: number
  /** The share id of the pool the leg is a claim on. */
  shareId: number
  /** The part of the leg the total subtracts. */
  usd: T
}

export interface Nesting<T> { claims: NestedClaim<T>[]; total: T }

/** The share id of the summed pool an asset is a claim on, or null. */
export function claimedPoolShare(assetId: number, summedShareIds: { has(id: number): boolean }): number | null {
  if (summedShareIds.has(assetId)) return assetId
  const reserve = Object.hasOwn(ATOKEN_RESERVE_ID, assetId) ? ATOKEN_RESERVE_ID[assetId] : undefined
  return reserve != null && summedShareIds.has(reserve) ? reserve : null
}

interface Arith<T> {
  zero: T
  add: (a: T, b: T) => T
  positive: (a: T) => boolean
  greater: (a: T, b: T) => boolean
  /** a × num ÷ den, den > 0. */
  scale: (a: T, num: T, den: T) => T
}

const FLOAT: Arith<number> = {
  zero: 0,
  add: (a, b) => a + b,
  positive: a => a > 0,
  greater: (a, b) => a > b,
  scale: (a, num, den) => (a * num) / den,
}

const SCALED: Arith<bigint> = {
  zero: 0n,
  add: (a, b) => a + b,
  positive: a => a > 0n,
  greater: (a, b) => a > b,
  // Rounds down: a capped claim is never stated above what the pool counted.
  scale: (a, num, den) => (a * num) / den,
}

function nest<T>(pools: ReadonlyArray<NestingPool<T>>, ar: Arith<T>): Nesting<T> {
  const counted = new Map<number, T>()
  for (const p of pools) {
    if (p.shareId != null && p.usd != null && !counted.has(p.shareId)) counted.set(p.shareId, p.usd)
  }
  const claims: NestedClaim<T>[] = []
  const claimed = new Map<number, T>()
  pools.forEach((p, i) => {
    if (p.usd == null) return
    p.legs.forEach((leg, j) => {
      if (leg.usd == null || !ar.positive(leg.usd)) return
      const shareId = claimedPoolShare(leg.assetId, counted)
      if (shareId == null) return
      claims.push({ pool: i, leg: j, shareId, usd: leg.usd })
      claimed.set(shareId, ar.add(claimed.get(shareId) ?? ar.zero, leg.usd))
    })
  })
  let total = ar.zero
  for (const c of claims) {
    const cap = counted.get(c.shareId) as T
    const sum = claimed.get(c.shareId) as T
    if (ar.greater(sum, cap)) c.usd = ar.positive(cap) ? ar.scale(c.usd, cap, sum) : ar.zero
    total = ar.add(total, c.usd)
  }
  return { claims, total }
}

/** The nested legs of a set of pools valued in floating-point USD (the pools index). */
export function nestedLiquidityUsd(pools: ReadonlyArray<NestingPool<number>>): Nesting<number> {
  return nest(pools, FLOAT)
}

/** The same rule over integer USD at any fixed scale (the Data API's 1e-12). */
export function nestedLiquidityScaled(pools: ReadonlyArray<NestingPool<bigint>>): Nesting<bigint> {
  return nest(pools, SCALED)
}

/** The pools-index shape every reader of `getPoolsIndex` holds. */
export interface IndexedPool {
  kind: string
  poolId: number | null
  tvlUsd: number | null
  composition?: ReadonlyArray<{ asset: { assetId: number }; usd: number | null }>
}

/** A pools-index entry as a nesting input: a stableswap pool's id IS its share, an XYK pool's its LP token. */
export function indexNestingPool(p: IndexedPool): NestingPool<number> {
  return {
    shareId: p.poolId != null && (p.kind === 'stableswap' || p.kind === 'xyk') ? p.poolId : null,
    usd: p.tvlUsd,
    legs: (p.composition ?? []).map(c => ({ assetId: c.asset.assetId, usd: c.usd })),
  }
}

/** The nested legs of a set of pools-index entries. */
export function indexNesting(pools: ReadonlyArray<IndexedPool>): Nesting<number> {
  return nestedLiquidityUsd(pools.map(indexNestingPool))
}

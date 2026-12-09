import { afterEach, describe, expect, it } from 'vitest'
import { ATOKEN_RESERVE_ID } from '../src/services/explorerAssets.ts'
import {
  claimedPoolShare, indexNesting, nestedLiquidityScaled, nestedLiquidityUsd, type NestingPool,
} from '../src/services/poolNesting.ts'

// Liquidity nested inside liquidity: a pool holding another summed pool's share
// (or the money-market aToken over it) counts that pool's reserves a second time
// in any total over both. Every per-pool TVL stays; the total subtracts each
// nested leg once.

const WRAPPER = 9420      // an aToken minted over share 9400
const RECEIPT = 9801      // an aToken over a plain asset, not a pool share
const added: number[] = []
function receipt(aToken: number, reserve: number) {
  ATOKEN_RESERVE_ID[aToken] = reserve
  added.push(aToken)
}
afterEach(() => { for (const id of added.splice(0)) delete ATOKEN_RESERVE_ID[id] })

const pool = (shareId: number | null, usd: number | null, legs: [number, number | null][]): NestingPool<number> =>
  ({ shareId, usd, legs: legs.map(([assetId, v]) => ({ assetId, usd: v })) })
const sumOf = (pools: NestingPool<number>[]) => pools.reduce((s, p) => s + (p.usd ?? 0), 0)

describe('nestedLiquidityUsd', () => {
  it('subtracts a leg that is another summed pool\'s share, once', () => {
    const pools = [
      pool(null, 150, [[5, 100], [9400, 50]]),   // holds $50 of pool 9400's share
      pool(9400, 200, [[10, 120], [22, 80]]),
    ]
    const n = nestedLiquidityUsd(pools)
    expect(n.total).toBe(50)
    expect(n.claims).toEqual([{ pool: 0, leg: 1, shareId: 9400, usd: 50 }])
    expect(sumOf(pools) - n.total).toBe(300)
  })

  it('subtracts the money-market aToken minted over a summed pool\'s share', () => {
    receipt(WRAPPER, 9400)
    const n = nestedLiquidityUsd([pool(null, 70, [[WRAPPER, 30], [5, 40]]), pool(9400, 200, [[10, 200]])])
    expect(n.total).toBe(30)
    expect(n.claims[0].shareId).toBe(9400)
  })

  it('leaves a receipt over a plain asset alone: what it claims is in no pool', () => {
    receipt(RECEIPT, 5)
    const n = nestedLiquidityUsd([pool(9400, 100, [[RECEIPT, 60], [10, 40]]), pool(null, 50, [[5, 50]])])
    expect(n.total).toBe(0)
    expect(n.claims).toEqual([])
  })

  it('subtracts nothing when the claimed pool is not summed or added nothing', () => {
    // Not in the set: the holder's leg is the only place that value is counted.
    expect(nestedLiquidityUsd([pool(null, 50, [[9400, 50]])]).total).toBe(0)
    // In the set but unpriced: it added nothing, so nothing of it is counted twice.
    expect(nestedLiquidityUsd([pool(null, 50, [[9400, 50]]), pool(9400, null, [[10, 1]])]).total).toBe(0)
    // An unpriced HOLDER added nothing either, its share leg included.
    expect(nestedLiquidityUsd([pool(null, null, [[9400, 50], [7, null]]), pool(9400, 200, [[10, 200]])]).total).toBe(0)
  })

  it('de-nests a chain without losing a layer', () => {
    // A holds $40 of B's share; B ($100) holds $30 of C's share; C is $60.
    const pools = [
      pool(null, 100, [[5, 60], [9500, 40]]),
      pool(9500, 100, [[10, 70], [9600, 30]]),
      pool(9600, 60, [[22, 60]]),
    ]
    const n = nestedLiquidityUsd(pools)
    expect(n.total).toBe(70)
    // Each underlying asset once: A's own 60 + B's own 70 + C's 60.
    expect(sumOf(pools) - n.total).toBe(190)
  })

  it('caps what is claimed of one pool at what that pool counted', () => {
    // The share legs are valued above what the pool holds (a share price over its
    // redemption value): together they may remove at most the pool's own $100.
    const pools = [
      pool(null, 90, [[9400, 90]]),
      pool(null, 60, [[9400, 30], [5, 30]]),
      pool(9400, 100, [[10, 100]]),
    ]
    const n = nestedLiquidityUsd(pools)
    expect(n.total).toBeCloseTo(100)
    expect(n.claims.map(c => c.usd)).toEqual([75, 25])
    expect(sumOf(pools) - n.total).toBeCloseTo(150)
  })

  it('reads the pools-index shape: stableswap and XYK ids are shares, the Omnipool and v3 have none', () => {
    const leg = (assetId: number, usd: number) => ({ asset: { assetId }, usd })
    const n = indexNesting([
      { kind: 'omnipool', poolId: null, tvlUsd: 80, composition: [leg(9400, 20), leg(9700, 10), leg(5, 50)] },
      { kind: 'stableswap', poolId: 9400, tvlUsd: 100, composition: [leg(10, 100)] },
      { kind: 'xyk', poolId: 9700, tvlUsd: 40, composition: [leg(5, 20), leg(22, 20)] },
      { kind: 'uniswapv3', poolId: null, tvlUsd: 10, composition: [leg(5, 10)] },
    ])
    expect(n.total).toBe(30)
    expect(n.claims.map(c => c.shareId)).toEqual([9400, 9700])
  })
})

describe('nestedLiquidityScaled', () => {
  it('applies the same rule in integers, rounding a capped claim down', () => {
    const n = nestedLiquidityScaled([
      { shareId: null, usd: 300n, legs: [{ assetId: 9400, usd: 200n }, { assetId: 5, usd: 100n }] },
      { shareId: null, usd: 100n, legs: [{ assetId: 9400, usd: 100n }] },
      { shareId: 9400, usd: 100n, legs: [{ assetId: 10, usd: 100n }] },
    ])
    expect(n.claims.map(c => c.usd)).toEqual([66n, 33n])
    expect(n.total).toBe(99n)
  })
})

describe('claimedPoolShare', () => {
  it('names the share itself or the share under an aToken, never an unlisted one', () => {
    receipt(WRAPPER, 9400)
    const summed = new Set([9400])
    expect(claimedPoolShare(9400, summed)).toBe(9400)
    expect(claimedPoolShare(WRAPPER, summed)).toBe(9400)
    expect(claimedPoolShare(WRAPPER, new Set())).toBeNull()
    expect(claimedPoolShare(5, summed)).toBeNull()
  })
})

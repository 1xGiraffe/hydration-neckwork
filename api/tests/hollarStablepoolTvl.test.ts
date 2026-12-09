import { afterEach, describe, expect, it } from 'vitest'
import { ATOKEN_RESERVE_ID } from '../src/services/explorerAssets.ts'
import { stablepoolTvlUsd, type HollarPool } from '../src/services/hollarService.ts'

// The HOLLAR dashboard's "Stablepool TVL" sums the HOLLAR stablepools under the
// Liquidity page's nesting rule (poolNesting.ts): each pool's own TVL stays, and a
// leg that is the share of another pool in the set (or the aToken over one) is
// subtracted from the total once.

const HOLLAR = 222
const ref = (assetId: number) => ({ assetId, symbol: `A${assetId}`, name: `A${assetId}`, decimals: 18, parachainId: null }) as HollarPool['partners'][number]['asset']
const pool = (poolId: number, hollarUsd: number | null, partners: [number, number | null][]): HollarPool => {
  const legs = partners.map(([id, usd]) => ({ asset: ref(id), amount: usd ?? 0, usd }))
  const priced = hollarUsd != null && legs.every(l => l.usd != null)
  return {
    poolId, hollar: { amount: hollarUsd ?? 0, usd: hollarUsd }, partners: legs, hollarSharePct: null,
    tvlUsd: priced ? hollarUsd! + legs.reduce((s, l) => s + (l.usd ?? 0), 0) : null,
  }
}

const added: number[] = []
afterEach(() => { for (const id of added.splice(0)) delete ATOKEN_RESERVE_ID[id] })

describe('HOLLAR stablepool TVL', () => {
  it('is the plain sum of the priced pools when no pool holds a sibling\'s share', () => {
    const pools = [pool(110, 700, [[1003, 600]]), pool(111, 800, [[1002, 700]]), pool(112, 60, [[1000745, 40]])]
    expect(stablepoolTvlUsd(pools)).toBe(2_900)
  })

  it('subtracts a leg that is another listed pool\'s share, keeping every pool\'s own TVL', () => {
    // Pool 9500 pairs HOLLAR with pool 110's share: 110's reserves are already counted.
    const pools = [pool(110, 700, [[1003, 600]]), pool(9500, 400, [[110, 300]])]
    expect(pools.map(p => p.tvlUsd)).toEqual([1_300, 700])
    expect(stablepoolTvlUsd(pools)).toBe(1_700)
  })

  it('subtracts the aToken minted over a listed pool\'s share the same way', () => {
    ATOKEN_RESERVE_ID[9110] = 110
    added.push(9110)
    const pools = [pool(110, 700, [[1003, 600]]), pool(9500, 400, [[9110, 250]])]
    expect(stablepoolTvlUsd(pools)).toBe(1_300 + 650 - 250)
  })

  it('keeps a claim on a pool that is not summed, and leaves an unpriced pool out', () => {
    // Pool 110 is unpriced, so it adds nothing and the leg claiming it is the only count of it.
    const pools = [pool(110, null, [[1003, 600]]), pool(9500, 400, [[110, 300]])]
    expect(stablepoolTvlUsd(pools)).toBe(700)
    expect(stablepoolTvlUsd([pool(110, 700, [[HOLLAR + 1, null]])])).toBe(0)
  })
})

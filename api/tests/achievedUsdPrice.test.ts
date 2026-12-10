import { describe, expect, it } from 'vitest'
import { achievedUsd, hourlyLegsFrom } from '../src/services/achievedUsdPrice.ts'
import type { HourlyFlowPricer } from '../src/services/eventTimeCloses.ts'

// A pricer from per-(asset, hour) closes in plain dollars; usd() answers 1e-12 USD integers like the real one.
const pricerOf = (closes: Record<string, number>, decimals: Record<number, number>): HourlyFlowPricer => ({
  usd(assetId, amount, hourSec) {
    const c = closes[`${assetId}:${hourSec}`]
    if (c == null) return null
    return (amount * BigInt(Math.round(c * 1e12))) / 10n ** BigInt(decimals[assetId])
  },
})
const H1 = 3_600, H2 = 7_200, H3 = 10_800
const BIL = { assetId: 55, decimals: 18 }, BTC = { assetId: 1006, decimals: 18 }
const e18 = (n: number) => BigInt(Math.round(n * 1e6)) * 10n ** 12n

describe('achievedUsd', () => {
  it('states dollars paid per unit bought and received per unit sold, each hour at its own close', () => {
    // 100 BIL → 0.001 BTC at BTC $100k, then 100 BIL → 0.002 BTC at BTC $50k (BIL $1 both hours)
    const out = achievedUsd(
      [{ hourSec: H1, amountIn: e18(100), amountOut: e18(0.001) }, { hourSec: H2, amountIn: e18(100), amountOut: e18(0.002) }],
      BIL, BTC,
      pricerOf({ [`55:${H1}`]: 1, [`55:${H2}`]: 1, [`1006:${H1}`]: 100_000, [`1006:${H2}`]: 50_000 }, { 55: 18, 1006: 18 }),
    )!
    expect(out.spentUsd).toBeCloseTo(200, 9)
    expect(out.receivedUsd).toBeCloseTo(200, 9)
    // $200 spent for 0.003 BTC: the average cost, not the average of the two closes
    expect(out.perOutUsd).toBeCloseTo(66_666.666666, 4)
    expect(out.perInUsd).toBeCloseTo(1, 9)
    expect(out.pricedShare).toBe(1)
  })

  it('leaves out an hour with an unpriced leg from both prices, and says how much it covers', () => {
    const out = achievedUsd(
      [{ hourSec: H1, amountIn: e18(30), amountOut: e18(0.0003) }, { hourSec: H3, amountIn: e18(10), amountOut: e18(0.0001) }],
      BIL, BTC,
      pricerOf({ [`55:${H1}`]: 1, [`1006:${H1}`]: 100_000, [`55:${H3}`]: 1 }, { 55: 18, 1006: 18 }),
    )!
    expect(out.perOutUsd).toBeCloseTo(100_000, 6)
    expect(out.pricedShare).toBe(0.75)
  })

  it('is null when no hour is priced on both legs, or nothing traded', () => {
    expect(achievedUsd([{ hourSec: H1, amountIn: e18(1), amountOut: e18(1) }], BIL, BTC, pricerOf({ [`55:${H1}`]: 1 }, { 55: 18, 1006: 18 }))).toBeNull()
    expect(achievedUsd([], BIL, BTC, pricerOf({}, { 55: 18, 1006: 18 }))).toBeNull()
  })
})

describe('hourlyLegsFrom', () => {
  it('reads SQL rows, dropping malformed amounts to zero and hourless rows', () => {
    expect(hourlyLegsFrom([{ h: '3600', tin: '5', tout: '7' }, { h: 0, tin: '1', tout: '1' }, { h: 7200, tin: 'x', tout: '2' }]))
      .toEqual([{ hourSec: 3600, amountIn: 5n, amountOut: 7n }, { hourSec: 7200, amountIn: 0n, amountOut: 2n }])
  })
})

describe('loadAchievedUsd', () => {
  it('reads closes in bounded chunks and never fails the page it sits on', async () => {
    const { loadAchievedUsd, ACHIEVED_HOURS_PER_READ } = await import('../src/services/achievedUsdPrice.ts')
    const hours = Array.from({ length: ACHIEVED_HOURS_PER_READ * 2 + 1 }, (_, i) => ({ hourSec: 3_600 * (i + 1), amountIn: 1n, amountOut: 1n }))
    let reads = 0
    // The oracle fill's set (oracleFill.ts) is read first; no reserve needs it here.
    const fill = (q: { query: string }) => q.query.includes('-- oracle-fill:')
    const failing = { query: async (q: { query: string }) => { if (fill(q)) return { json: async () => [] }; reads++; throw new Error('boom') } } as never
    expect(await loadAchievedUsd(failing, hours, BIL, BTC)).toBeNull()
    expect(reads).toBe(1)
    const sizes: number[] = []
    const empty = { query: async (q: { query: string; query_params: { hours: number[] } }) => { if (!fill(q)) sizes.push(q.query_params.hours.length); return { json: async () => [] } } } as never
    expect(await loadAchievedUsd(empty, hours, BIL, BTC)).toBeNull()
    expect(sizes).toEqual([ACHIEVED_HOURS_PER_READ * 2, ACHIEVED_HOURS_PER_READ * 2, 2])
  })
})

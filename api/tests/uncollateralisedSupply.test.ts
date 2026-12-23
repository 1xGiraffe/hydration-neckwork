import { describe, expect, it } from 'vitest'
import type { Bucketing } from '../src/services/bucketLadder.ts'
import { loadHolderCollateralBits } from '../src/services/moneyMarketHistory.ts'
import { uncollateralisedValue } from '../src/services/uncollateralisedSupply.ts'

const P = 'holder|pool'
const all = (n: number, v: boolean) => new Array<boolean>(n + 1).fill(v)
const total = (usd: number[]) => new Map([[P, usd]])

describe('lent money that is not used as collateral', () => {
  it('is added where the pool total leaves it out, and collateral is not', () => {
    const out = uncollateralisedValue([
      { position: P, usd: [100, 100, 100], bits: all(2, true) },
      { position: P, usd: [50, 60, 70], bits: all(2, false) },
    ], total([101, 99, 100]), 2)
    expect(out).toEqual([[0, 0, 0], [50, 60, 70]])
  })
  it('is all of a holder\'s supply when nothing backs a borrow and the pool states no position', () => {
    expect(uncollateralisedValue([{ position: P, usd: [0, 40, 41], bits: null }], new Map(), 2)).toEqual([[0, 40, 41]])
  })
  it('follows the switch from one point to the next', () => {
    const out = uncollateralisedValue([{ position: P, usd: [100, 100, 100, 100], bits: [true, false, false, true] }], total([100, 0, 0, 100]), 3)
    expect(out).toEqual([[0, 100, 100, 0]])
  })
  it('is not counted twice when the switch was turned on without an event', () => {
    const out = uncollateralisedValue([
      { position: P, usd: [100, 100, 100], bits: all(2, true) },
      { position: P, usd: [80, 80, 80], bits: all(2, false) },
    ], total([183, 178, 181]), 2)
    expect(out[1]).toEqual([0, 0, 0])
  })
  it('is decided once for a stretch, so two price sources a little apart do not make it flicker', () => {
    const out = uncollateralisedValue([
      { position: P, usd: [1000, 1000, 1000, 1000], bits: all(3, true) },
      { position: P, usd: [20, 20, 20, 20], bits: all(3, false) },
    ], total([1015, 985, 1012, 990]), 3)
    expect(out[1]).toEqual([20, 20, 20, 20])
  })
  it('reads each holder\'s position by itself', () => {
    const out = uncollateralisedValue([
      { position: 'a|pool', usd: [10], bits: null }, { position: 'b|pool', usd: [10], bits: [true] },
    ], new Map([['b|pool', [10]]]), 0)
    expect(out).toEqual([[10], [0]])
  })
})

describe('the switch\'s history', () => {
  it('is, before its first observation, what that one implies: an event changed it, a read found it', async () => {
    const H = '0x' + '11'.repeat(20)
    const bk = { N: 3, ofHeightCarry: (h: string) => h, endHeight: () => 100 } as unknown as Bucketing
    let sql = ''
    const rows = [
      { holder: H, pool: '0xP', reserve: '0xA', b: 2, enabled_last: 0, before: 1 },
      { holder: H, pool: '0xP', reserve: '0xB', b: 1, enabled_last: 1, before: 0 },
      { holder: H, pool: '0xP', reserve: '0xC', b: -1, enabled_last: 1, before: 0 },
    ]
    const client = { query: async (q: { query: string }) => { sql = q.query; return { json: async () => rows } } }
    const bits = await loadHolderCollateralBits(client as never, [H], bk)
    expect(bits.get(`${H}|0xp:0xa`)).toEqual([true, true, false, false])
    expect(bits.get(`${H}|0xp:0xb`)).toEqual([false, true, true, true])
    expect(bits.get(`${H}|0xp:0xc`)).toEqual([true, true, true, true])
    expect(sql).toContain('argMin(if(tupleElement(observed, 2) = 0, 1 - enabled, enabled), observed) AS before')
    expect(sql).toContain('GROUP BY holder, pool, reserve, b')
  })
})

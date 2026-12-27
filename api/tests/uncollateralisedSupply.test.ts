import { describe, expect, it } from 'vitest'
import type { Bucketing } from '../src/services/bucketLadder.ts'
import { loadHolderCollateralBits } from '../src/services/moneyMarketHistory.ts'
import { uncollateralisedValue } from '../src/services/uncollateralisedSupply.ts'
import { testBucketing } from './support/bucketing.ts'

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
    // An observation past the grid's end gets a bucket after the last, never the last one's.
    expect(sql).toContain('if(block_height > {end:UInt32}, 4, block_height) AS b,')
    expect(sql).toContain('GROUP BY holder, pool, reserve, b')
  })

  // The bitmap read keeps one row per reserve, the newest, and a reserve set by a silent
  // transfer has no event: a zoom into the past ends before the only thing ever observed
  // of it. Read up to its own end alone it would call the reserve never collateral, and
  // the zoomed chart would stand apart from the full one at the very same blocks.
  it('is the same over a window as over the whole range, whatever was observed after it', async () => {
    const H = `0x${'4a'.repeat(20)}`
    type Obs = { reserve: string; block: number; read: 0 | 1; enabled: 0 | 1 }
    const observations: Obs[] = [
      { reserve: '0xread', block: 950, read: 1, enabled: 1 },
      { reserve: '0xoff', block: 950, read: 1, enabled: 0 },
      { reserve: '0xlate', block: 900, read: 0, enabled: 0 }, { reserve: '0xlate', block: 950, read: 1, enabled: 0 },
      { reserve: '0xswitched', block: 250, read: 0, enabled: 1 }, { reserve: '0xswitched', block: 700, read: 0, enabled: 0 },
    ]
    // The statement's own terms over the fixture: rows up to {maxb}, those past {end} in the bucket after the last.
    const store = (bk: Bucketing) => ({
      query: async (q: { query_params: { maxb: number; end?: number } }) => ({
        json: async () => {
          const { maxb, end } = q.query_params
          const groups = new Map<string, Obs[]>()
          for (const o of observations.filter(x => x.block <= maxb).sort((x, y) => x.block - y.block)) {
            const b = end != null && o.block > end ? bk.N + 1 : o.block < bk.floorHeight ? -1 : bk.bucketOfHeight(o.block)
            const key = `${o.reserve}|${b}`
            groups.set(key, [...groups.get(key) ?? [], o])
          }
          return [...groups].map(([key, os]) => ({
            holder: H, pool: '0xp', reserve: key.split('|')[0], b: Number(key.split('|')[1]),
            enabled_last: os[os.length - 1].enabled, before: os[0].read ? os[0].enabled : 1 - os[0].enabled,
          })).sort((x, y) => x.reserve.localeCompare(y.reserve) || x.b - y.b)
        },
      }),
    })
    const full = testBucketing(1, 100, 10)
    const window = testBucketing(201, 100, 3)
    const [whole, zoomed] = [await loadHolderCollateralBits(store(full) as never, [H], full), await loadHolderCollateralBits(store(window) as never, [H], window)]
    for (const reserve of ['0xread', '0xoff', '0xlate', '0xswitched']) {
      const key = `${H}|0xp:${reserve}`
      for (let b = 0; b < window.N; b++) { // the last bucket is the range end's own
        const at = full.bucketOfHeight(window.endHeight(b) - 1)
        expect(full.endHeight(at)).toBe(window.endHeight(b))
        expect(zoomed.get(key)?.[b], `${reserve} at ${window.endHeight(b)}`).toBe(whole.get(key)![at])
      }
    }
    expect(zoomed.get(`${H}|0xp:0xread`)).toEqual([true, true, true, true])
    // A switch turned off after the window was on in it.
    expect(zoomed.get(`${H}|0xp:0xlate`)).toEqual([true, true, true, true])
  })
})

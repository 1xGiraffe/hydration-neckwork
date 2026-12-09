import { describe, expect, it } from 'vitest'
import { fullChartGrid } from '../src/services/chartWindow.ts'
import { MONTHLY_GRAIN } from '../src/services/historyGrain.ts'
import { foldStableShare, hollarStableShareSql, STABLE_SET, stableSeriesIds } from '../src/services/hollarService.ts'

// "Share of stablecoin volume ... now X% of stable-vs-stable trading": the share
// of the trades that swap one stablecoin for another in which HOLLAR is a side.
// Summing each stable's own legs instead counts a HOLLAR → USDT trade once for
// HOLLAR and once for USDT, so HOLLAR in every stable trade read 50 %, not 100 %.
describe('HOLLAR share of stable-vs-stable trading', () => {
  const HOLLAR = 222, USDT = 10, USDC = 22, DOT = 5
  const stables = new Set([HOLLAR, USDT, USDC])
  const row = (k: string, lo: number, hi: number, usd: string) => ({ k, lo, hi, usd })
  const shares = (rows: ReturnType<typeof row>[]) =>
    Object.fromEntries(foldStableShare(rows, stables, HOLLAR).map(r => [r.k, r.v]))

  it('is 100 % when HOLLAR is a side of every stable-to-stable trade', () => {
    expect(shares([row('m', USDT, HOLLAR, '100'), row('m', USDC, HOLLAR, '50.5')])).toEqual({ m: 100 })
  })

  it('is 0 % when HOLLAR is a side of none', () => {
    expect(shares([row('m', USDT, USDC, '100')])).toEqual({ m: 0 })
  })

  it('counts each trade once: HOLLAR↔USDT beside an equal USDT↔USDC is 50 %', () => {
    expect(shares([row('m', USDT, HOLLAR, '100'), row('m', USDT, USDC, '100')])).toEqual({ m: 50 })
  })

  it('leaves a trade with a non-stable side out of both sides of the ratio', () => {
    expect(shares([row('m', DOT, USDT, '1000'), row('m', DOT, HOLLAR, '1000'), row('m', USDT, HOLLAR, '100')])).toEqual({ m: 100 })
  })

  it('states each bucket on its own trades, and no share where nothing is valued', () => {
    expect(shares([
      row('a', USDT, HOLLAR, '30'), row('a', USDT, USDC, '70'),
      row('b', USDT, HOLLAR, '0'),
    ])).toEqual({ a: 30 })
  })

  it('reads the netted pair fold, both endpoints stable, inside the window only', () => {
    const g = fullChartGrid(MONTHLY_GRAIN, ['2026-10-01', '2026-11-01'])
    const sql = hollarStableShareSql(g, [10, 22, 222])
    expect(sql).toContain('FROM price_data.pair_volume_5min FINAL')
    expect(sql).toContain('asset_lo IN (10,22,222) AND asset_hi IN (10,22,222)')
    expect(sql).toContain('interval_start >= toDateTime({from:UInt32})')
    expect(sql).toContain('interval_start < toDateTime({end:UInt32})')
    expect(sql).not.toContain('pool_swap_legs')
  })

  it('is USDC and USDT in every bridged form, HOLLAR and their aTokens, and nothing else', () => {
    expect([...STABLE_SET].sort((a, b) => a - b)).toEqual([7, 10, 21, 22, 23, 222, 1002, 1003, 1021, 1023, 1000766, 1000767])
    // Yield-bearing dollars and the Hydrated wrappers are not stablecoins HOLLAR competes with.
    for (const id of [45, 46, 1046, 1110, 1111, 1112, 1113, 1000625, 1000626, 1000745]) {
      expect(STABLE_SET).not.toContain(id)
      expect(stableSeriesIds()).not.toContain(id)
    }
  })

  it('keys the stable set by price series, the ids the pair fold stores (aUSDT is USDT)', () => {
    const ids = stableSeriesIds()
    expect(ids).toContain(222)
    expect(ids).toContain(10)
    expect(ids).not.toContain(1002)
    expect(ids).not.toContain(1003)
  })
})

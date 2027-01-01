import { describe, expect, it } from 'vitest'
import { dailySpend, gasBalance, oracleSenders, senderRow, type BalancePoint } from '../src/services/oracleSenders.ts'
import type { OraclesOverview } from '../src/services/oracleService.ts'

const DAY = 86_400
const NOW = 100 * DAY
const now = new Date(NOW * 1000).toISOString()
const daysAgo = (d: number) => new Date((NOW - d * DAY) * 1000).toISOString()
const account = (id: string) => ({ accountId: id, address: id }) as never
const feed = (pair: string, pushers: [string, number][], over: object = {}) => ({
  feedId: pair, pair, status: 'live', consumers: [{}], pushers: pushers.map(([id, d]) => ({ account: account(id), updates: 5, lastAt: daysAgo(d) })), ...over,
}) as unknown as OraclesOverview['feeds'][number]
const sendersOf = (...feeds: OraclesOverview['feeds']) => oracleSenders({ feeds, asOf: { now } as OraclesOverview['asOf'] })

/** A balance that falls by `spend(day)` four times a day, oldest day first; day 0 is the last one. */
const spending = (start: number, days: number, spend: (day: number) => number): BalancePoint[] => {
  const points: BalancePoint[] = [[NOW - days * DAY, start]]
  for (let q = days * 4 - 1; q >= 0; q--) points.push([NOW - q * DAY / 4 - 60, points.at(-1)![1] - spend(Math.floor(q / 4)) / 4])
  return points
}
const WETH = { assetId: 20, symbol: 'WETH', decimals: 3 } as never

describe('oracleSenders', () => {
  it('takes whoever delivered a feed in use lately, once, with all its feeds', () => {
    expect(sendersOf(feed('DOT/USD', [['a', 0], ['old', 9]]), feed('ETH/USD', [['a', 1], ['b', 2]])).map(s => [s.account.accountId, s.feeds]))
      .toEqual([['a', ['DOT/USD', 'ETH/USD']], ['b', ['ETH/USD']]])
  })
  it('leaves out feeds nothing uses and values set by hand', () => {
    expect(sendersOf(feed('X', [['a', 0]], { consumers: [] }), feed('Y', [['b', 0]], { status: 'static' }))).toEqual([])
  })
})

describe('dailySpend', () => {
  it('is the usual day: a day of extreme fees does not change it', () => {
    expect(dailySpend(spending(1000, 7, () => 10), NOW)).toBeCloseTo(10)
    expect(dailySpend(spending(1000, 7, d => (d === 1 ? 400 : 10)), NOW)).toBeCloseTo(10)
  })
  it('does not count what comes in', () => {
    const points = spending(1000, 7, () => 10)
    const at = points.length - 4
    expect(dailySpend([...points.slice(0, at), ...points.slice(at).map(([t, v]): BalancePoint => [t, v + 5000])], NOW)).toBeCloseTo(10, 0)
  })
  it('takes the mean of a sender that is idle on most days', () => {
    expect(dailySpend(spending(1000, 7, d => (d === 3 ? 14 : 0)), NOW)).toBeCloseTo(2)
  })
  it('is unknown for a new sender, and for one that spends nothing', () => {
    expect(dailySpend([], NOW)).toBeNull()
    expect(dailySpend(spending(1000, 1, () => 10), NOW)).toBeNull()
    expect(dailySpend(spending(1000, 7, () => 0), NOW)).toBeNull()
  })
  it('judges a sender after two days by its calmer one, as the first is spent setting up', () => {
    expect(dailySpend(spending(1000, 2, d => (d === 1 ? 300 : 10)), NOW)).toBeCloseTo(10)
  })
})

describe('senderRow', () => {
  const sender = { account: account('a'), feeds: ['DOT/USD'] }
  it('says how long the gas lasts, in the asset the fees are paid in', () => {
    const idle = { asset: { assetId: 0, symbol: 'HDX', decimals: 0 } as never, points: [[NOW - 7 * DAY, 9e9]] as BalancePoint[] }
    const row = senderRow(sender, [idle, { asset: WETH, points: spending(90, 7, () => 10) }], NOW)
    expect(row).toMatchObject({ asset: { symbol: 'WETH' }, low: true })
    expect(row.balance).toBeCloseTo(0.02)
    expect(row.dailySpend).toBeCloseTo(0.01)
    expect(row.daysLeft).toBeCloseTo(2)
  })
  it('is not low with more, or while its spending is unknown', () => {
    expect(senderRow(sender, [{ asset: WETH, points: spending(200, 7, () => 10) }], NOW).low).toBe(false)
    expect(senderRow(sender, [{ asset: WETH, points: [[NOW - 60, 1]] }], NOW)).toMatchObject({ daysLeft: null, low: false })
    expect(senderRow(sender, [], NOW)).toMatchObject({ asset: null, balance: null, daysLeft: null, low: false })
    expect(gasBalance([])).toBeNull()
  })
})

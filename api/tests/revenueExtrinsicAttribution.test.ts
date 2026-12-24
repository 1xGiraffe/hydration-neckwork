import { describe, expect, it } from 'vitest'
import { ICE_POT_ACCOUNT, attachRevenue, revenueKey, type ActivityRevenue, type RevenueBearing } from '../src/services/explorerService.ts'

// Revenue is an EXTRINSIC-level fact, but an extrinsic can produce several activity
// rows. A liquidation is the case that matters: it seizes collateral AND swaps it, so
// the same extrinsic yields a LiquidationCall row and a trade row. Putting the figure on
// both showed every liquidation twice with its revenue duplicated, and made the internal
// collateral swap look like a swap that earned $1,037 on its own.
//
// So it is reported once, on the extrinsic's earliest row — which for every liquidation
// checked is the LiquidationCall itself, the thing that actually caused the revenue.
const rev = (protocolUsd: number): ActivityRevenue => ({ protocolUsd, lpUsd: 0, streams: [] })

describe('revenue on an extrinsic with several activity rows', () => {
  const map = new Map([[revenueKey(100, 9), rev(1037.64)]])

  it('reports it once, on the earliest row', () => {
    const rows: RevenueBearing[] = [
      { blockHeight: 100, extrinsicIndex: 9, eventIndex: 231 },
      { blockHeight: 100, extrinsicIndex: 9, eventIndex: 200 },
    ]

    attachRevenue(rows, map, 200)

    expect(rows[1].revenue?.protocolUsd).toBe(1037.64)
    expect(rows[0].revenue).toBeUndefined()
  })

  it('does not depend on the order the rows arrive in', () => {
    const rows: RevenueBearing[] = [
      { blockHeight: 100, extrinsicIndex: 9, eventIndex: 200 },
      { blockHeight: 100, extrinsicIndex: 9, eventIndex: 231 },
    ]

    attachRevenue(rows, map, 200)

    expect(rows[0].revenue?.protocolUsd).toBe(1037.64)
    expect(rows[1].revenue).toBeUndefined()
  })

  it('never counts one extrinsic’s revenue twice', () => {
    const rows: RevenueBearing[] = [
      { blockHeight: 100, extrinsicIndex: 9, eventIndex: 200 },
      { blockHeight: 100, extrinsicIndex: 9, eventIndex: 231 },
      { blockHeight: 100, extrinsicIndex: 9, eventIndex: 260 },
    ]

    attachRevenue(rows, map, 200)

    const total = rows.reduce((sum, r) => sum + (r.revenue?.protocolUsd ?? 0), 0)
    expect(total).toBe(1037.64)
  })

  it('keeps separate extrinsics separate', () => {
    const two = new Map([[revenueKey(100, 9), rev(10)], [revenueKey(100, 4), rev(20)]])
    const rows: RevenueBearing[] = [
      { blockHeight: 100, extrinsicIndex: 9, eventIndex: 231 },
      { blockHeight: 100, extrinsicIndex: 4, eventIndex: 73 },
    ]

    attachRevenue(rows, two, 200)

    expect(rows[0].revenue?.protocolUsd).toBe(10)
    expect(rows[1].revenue?.protocolUsd).toBe(20)
  })

  // A block-level row has no extrinsic to share, so it keeps its own figure.
  it('still reports a block-hook row', () => {
    const hook = new Map([[revenueKey(100, null), rev(0.34)]])
    const rows: RevenueBearing[] = [{ blockHeight: 100, extrinsicIndex: null, eventIndex: 28 }]

    attachRevenue(rows, hook, 200)

    expect(rows[0].revenue?.protocolUsd).toBe(0.34)
  })

  // Several DCA executions run in one block hook; each reports what it earned itself, a
  // failed one nothing, and what no execution earned stays the block's.
  it('gives each DCA execution of a block its own figure', () => {
    const hook = new Map([[revenueKey(100, null, 23), rev(2)], [revenueKey(100, null, 41), rev(5)], [revenueKey(100, null), rev(0.34)]])
    const rows: RevenueBearing[] = [
      { blockHeight: 100, extrinsicIndex: null, eventIndex: 41, dca: true },
      { blockHeight: 100, extrinsicIndex: null, eventIndex: 33, dca: true },
      { blockHeight: 100, extrinsicIndex: null, eventIndex: 23, scheduleId: 7 },
      { blockHeight: 100, extrinsicIndex: null, eventIndex: 12, type: 'trade' },
    ]

    attachRevenue(rows, hook, 200)

    expect(rows.map(r => r.revenue?.protocolUsd)).toEqual([5, 0, 2, 0.34])
  })

  // A single row is the earliest row of its own extrinsic, so a detail page still
  // reports what the extrinsic earned.
  it('reports on a lone row, as a detail page shows', () => {
    const rows: RevenueBearing[] = [{ blockHeight: 100, extrinsicIndex: 9, eventIndex: 231 }]

    attachRevenue(rows, map, 200)

    expect(rows[0].revenue?.protocolUsd).toBe(1037.64)
  })

  // An ICE solution is the other case: the pot's AMM trade (Router.Executed, the earlier
  // event) is how the fill was produced, and the intent row that follows it is what the
  // reader did. The extrinsic's revenue belongs to the fill, not to the settlement leg —
  // on the extrinsic page both rows are shown, so "earliest" alone would hand it to the pot.
  it('prefers the fill over the ICE pot\'s settlement trade, whatever the event order', () => {
    const pot = { accountId: ICE_POT_ACCOUNT, address: '13UVJyLmBA4JGs43RL75dRQbjBNomwPmNBZf9nPyQjZJ3CHF' } as RevenueBearing['who']
    const rows: RevenueBearing[] = [
      { blockHeight: 100, extrinsicIndex: 9, eventIndex: 57, type: 'trade', who: pot },
      { blockHeight: 100, extrinsicIndex: 9, eventIndex: 60, type: 'intent', who: null },
    ]

    attachRevenue(rows, map, 200)

    expect(rows[1].revenue?.protocolUsd).toBe(1037.64)
    expect(rows[0].revenue).toBeUndefined()
  })

  it('still reports a solution with only the pot\'s trade on that trade', () => {
    const pot = { accountId: ICE_POT_ACCOUNT, address: '13UVJyLmBA4JGs43RL75dRQbjBNomwPmNBZf9nPyQjZJ3CHF' } as RevenueBearing['who']
    const rows: RevenueBearing[] = [{ blockHeight: 100, extrinsicIndex: 9, eventIndex: 57, type: 'trade', who: pot }]

    attachRevenue(rows, map, 200)

    expect(rows[0].revenue?.protocolUsd).toBe(1037.64)
  })
})

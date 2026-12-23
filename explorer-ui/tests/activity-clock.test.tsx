import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { ActivityTable } from '../src/components/ActivityTable'
import type { ActivityRow, AssetRef } from '../src/types'

// Table rows are memoized on their data and take the clock from the table, so every
// part of a row that states a relative time has to read it from there.
const now = Date.parse('2026-07-22T08:02:00Z')
const hdx: AssetRef = { assetId: 0, symbol: 'HDX', name: 'Hydration', decimals: 12, parachainId: null }
const row: ActivityRow = {
  type: 'intent', blockHeight: 13267476, timestamp: '2026-07-22 08:01:21', eventIndex: 33, extrinsicIndex: 2,
  who: null, to: null, asset: null, assetIn: null, assetOut: null,
  amount: null, amountIn: null, amountOut: null, valueUsd: null,
}
const html = (r: ActivityRow, at: number) => renderToStaticMarkup(<ActivityTable rows={[r]} now={at} />)

describe('the activity table clock', () => {
  it('ages a row', () => {
    expect(html(row, now)).toContain('39s ago')
    expect(html(row, now + 1000)).toContain('40s ago')
  })

  it('ages a row waiting in the transaction pool', () => {
    expect(html({ ...row, mempool: true }, now)).toContain('waiting 39s')
    expect(html({ ...row, mempool: true }, now + 1000)).toContain('waiting 40s')
  })

  it('counts an order down to its deadline', () => {
    const order = { ...row, intentAction: 'Place', assetIn: hdx, assetOut: { ...hdx, assetId: 10, symbol: 'USDT' }, amountIn: '1', amountOut: '1', intentDeadline: '2026-07-22 08:02:30' }
    expect(html(order, now)).toContain('expires in 30s')
    expect(html(order, now + 1000)).toContain('expires in 29s')
    expect(html(order, now + 31_000)).toContain('deadline passed')
  })
})

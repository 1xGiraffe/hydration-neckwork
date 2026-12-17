import { describe, it, expect } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ActivityDesc } from '../src/components/ActivityTable'
import { LiquidationRows } from '../src/pages/ActivityDetail'
import { activityBadge } from '../src/components/activityColors'
import type { AccountRef, ActivityRow, AssetRef } from '../src/types'

// A money-market liquidation reads as the whole act: the collateral seized, the debt
// repaid for it and who repaid it. A GIGAHDX liquidation is always the protocol's, so it
// names no liquidator and states the HDX the seized stake was unwrapped into instead.

const stHdx: AssetRef = { assetId: 670, symbol: 'GIGAHDX', name: 'GIGAHDX', decimals: 12, parachainId: null }
const hollar: AssetRef = { assetId: 222, symbol: 'HOLLAR', name: 'Hollar', decimals: 18, parachainId: null }
const wbtc: AssetRef = { assetId: 19, symbol: 'WBTC', name: 'Wrapped BTC', decimals: 8, parachainId: null }
const user: AccountRef = { accountId: '0x' + 'f6'.repeat(32), address: '0x' + 'f6'.repeat(20), emoji: '🐝', tag: null, identity: null }
const keeper: AccountRef = { accountId: '0x' + '4b'.repeat(32), address: '0x' + '4b'.repeat(20), emoji: '🦊', tag: { id: 'keeper', name: 'Keeper', color: '#888', icon: '', memberCount: 1 }, identity: null }

const gigahdx: ActivityRow = {
  type: 'mm', blockHeight: 18222659, timestamp: '2026-12-17 01:27:36', eventIndex: 20, extrinsicIndex: 2,
  who: user, to: null, asset: stHdx, assetIn: null, assetOut: null,
  amount: '14029956216104', amountIn: null, amountOut: null, valueUsd: 0.058,
  mmAction: 'LiquidationCall', mmMarketKey: 'gigahdx', mmMarket: 'GIGAHDX',
  mmDebtAsset: hollar, mmDebtAmount: '56936810000000000', mmDebtValueUsd: 0.0568, mmHdxSeized: '14282948076083',
}
const core: ActivityRow = {
  ...gigahdx, asset: wbtc, amount: '152200', mmMarketKey: 'core', mmMarket: 'Money Market',
  mmHdxSeized: undefined, mmLiquidator: keeper,
}

describe('a liquidation row', () => {
  it('states the collateral seized, the debt repaid and the liquidator', () => {
    const html = renderToStaticMarkup(<ActivityDesc now={0} r={core} />)
    expect(html).toContain('WBTC')
    expect(html).toContain('repaid')
    expect(html).toContain('HOLLAR')
    expect(html).toContain('0.0569')
    expect(html).toContain('by')
    expect(html).toContain('Keeper')
    expect(html).not.toContain('HDX seized')
  })

  it('states a GIGAHDX liquidation\'s HDX seized and names no liquidator', () => {
    const html = renderToStaticMarkup(<ActivityDesc now={0} r={gigahdx} />)
    expect(html).toContain('repaid')
    expect(html).toContain('HDX seized')
    expect(html).toContain('14.3')
    expect(html).not.toContain('addr-pill')
    expect(html).not.toContain('Protocol')
  })

  it('keeps the old phrase for a row the api has not completed', () => {
    const bare: ActivityRow = { ...gigahdx, mmDebtAsset: undefined, mmDebtAmount: undefined, mmHdxSeized: undefined }
    const html = renderToStaticMarkup(<ActivityDesc now={0} r={bare} />)
    expect(html).toContain('GIGAHDX')
    expect(html).not.toContain('repaid')
    expect(html).not.toContain('HDX seized')
  })

  it('leaves the liquidator and the HDX to their own rows on the detail page', () => {
    const phrase = renderToStaticMarkup(<ActivityDesc now={0} r={core} headed />)
    expect(phrase).toContain('repaid')
    expect(phrase).not.toContain('addr-pill')

    const coreRows = renderToStaticMarkup(<LiquidationRows row={core} />)
    expect(coreRows).toContain('Debt repaid')
    expect(coreRows).toContain('Liquidator')
    expect(coreRows).toContain('Keeper')
    expect(coreRows).not.toContain('HDX seized')

    const gigaRows = renderToStaticMarkup(<LiquidationRows row={gigahdx} />)
    expect(gigaRows).toContain('Debt repaid')
    expect(gigaRows).toContain('HDX seized')
    expect(gigaRows).not.toContain('Liquidator')
  })

  it('keeps its badge and its filter label', () => {
    expect(activityBadge(gigahdx).label).toBe('Liquidate')
  })
})

import { describe, it, expect } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ActivityTable } from '../src/components/ActivityTable'
import type { AccountRef, ActivityRow, AssetRef } from '../src/types'

// A looper position borrows and trades from a contract of its own. The list names the
// position's owner as the account and says which position the act went through.

const hollar: AssetRef = { assetId: 222, symbol: 'HOLLAR', name: 'Hollar', decimals: 18, parachainId: null }
const owner: AccountRef = { accountId: '0x' + 'f6'.repeat(32), address: '0x' + 'f6'.repeat(20), emoji: '🐝', tag: null, identity: null }
const contract: AccountRef = { accountId: '0x' + 'c7'.repeat(32), address: '0x' + 'c7'.repeat(20), emoji: '🦊', tag: null, identity: null, isContract: true, contractName: 'Looper position #12' }
const borrow: ActivityRow = {
  type: 'mm', blockHeight: 18661155, timestamp: '2026-12-28 10:00:00', eventIndex: 15, extrinsicIndex: 1,
  who: owner, to: null, asset: hollar, assetIn: null, assetOut: null,
  amount: '45000000000000000000', amountIn: null, amountOut: null, valueUsd: 45, mmAction: 'Borrow',
}

describe('a looper position\'s row', () => {
  it('shows the owner and the position it went through', () => {
    const html = renderToStaticMarkup(<ActivityTable now={0} rows={[{ ...borrow, looper: { id: '12', contract } }]} />)
    expect(html).toContain(`/account/${owner.address}`)
    expect(html).toContain('looper #12')
    expect(html).toContain(`/account/${contract.address}`)
  })

  it('says nothing about a position on any other row', () => {
    expect(renderToStaticMarkup(<ActivityTable now={0} rows={[borrow]} />)).not.toContain('looper')
  })
})

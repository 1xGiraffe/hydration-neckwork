import { describe, it, expect } from 'vitest'
import { enrichmentFrom } from '../src/services/withdrawLimitBreakdown.ts'
import type { ActivityRow } from '../src/services/explorerService.ts'

// A contribution's account, destination and page come from the explorer's own row for
// its extrinsic, so the breakdown names a send exactly as the activity feed does.
const who = (accountId: string) => ({ accountId, address: accountId, emoji: '', tag: null }) as unknown as ActivityRow['who']
const row = (over: Partial<ActivityRow>): ActivityRow => ({
  type: 'xcm', blockHeight: 100, timestamp: '2026-01-01 00:00:00', eventIndex: 7, extrinsicIndex: 2,
  who: who('0x' + 'aa'.repeat(32)), to: null, asset: null, assetIn: null, assetOut: null,
  amount: '1', amountIn: null, amountOut: null, valueUsd: 10, xcmDir: 'out', ...over,
}) as ActivityRow

describe('enrichmentFrom', () => {
  it('takes the cross-chain row of the contribution’s direction and asset', () => {
    const rows = [
      row({ type: 'trade', valueUsd: 1_000 }),
      row({ eventIndex: 9, asset: { assetId: 5 } as ActivityRow['asset'], valueUsd: 5, destChain: 'AssetHub' }),
      row({ eventIndex: 17, asset: { assetId: 21 } as ActivityRow['asset'], valueUsd: 50, destChain: 'Ethereum', bridge: 'Wormhole', who: who('0x' + 'bb'.repeat(32)) }),
    ]
    expect(enrichmentFrom(rows, 'out', 21)).toEqual({ who: '0x' + 'bb'.repeat(32), counterparty: 'Ethereum', bridge: 'Wormhole', activityId: '100-e17' })
    // No asset match: the largest row.
    expect(enrichmentFrom(rows, 'out', 999)?.activityId).toBe('100-e17')
  })

  it('reads an arrival’s origin, and has nothing for a direction the extrinsic does not carry', () => {
    const rows = [row({ xcmDir: 'in', fromChain: 'Base', bridge: 'Wormhole', eventIndex: 5 })]
    expect(enrichmentFrom(rows, 'in', null)).toMatchObject({ counterparty: 'Base', bridge: 'Wormhole', activityId: '100-e5' })
    expect(enrichmentFrom(rows, 'out', null)).toBeNull()
  })

  it('sends a cross-chain swap to its extrinsic rather than a page it does not have', () => {
    expect(enrichmentFrom([row({ type: 'xcswap' })], 'out', null)).toMatchObject({ activityId: null })
  })
})

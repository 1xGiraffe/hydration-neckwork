import { describe, expect, it } from 'vitest'
import { activityRowMatchesAction, getRecentActivity, tradeActionExists, type ActivityRow } from '../src/services/explorerService.ts'

const row = (over: Partial<ActivityRow>) => over as ActivityRow

describe('an action no trade can have', () => {
  it('is an empty page at once, with no read behind it', async () => {
    // No client is set up here: any read would throw.
    await expect(getRecentActivity(25, undefined, undefined, 0, 'trade', { unit: 'usd' }, 'cross-chain-swap')).resolves.toEqual([])
    await expect(getRecentActivity(25, undefined, undefined, 0, 'dca', {}, 'toString')).resolves.toEqual([])
  })
  it('never covers an action some row answers to', () => {
    const rows = [
      ...(['Place', 'Pull', 'Fill'] as const).map(otcAction => row({ type: 'otc', otcAction })),
      row({ type: 'trade' }), row({ type: 'trade', dca: true }), row({ type: 'trade', dcaStatus: 'failed' }), row({ type: 'xcswap' }),
      ...(['Place', 'Fill', 'PartialFill', 'DcaTrade', 'Cancel', 'Expire'] as const).map(intentAction => row({ type: 'intent', intentKind: 'dca', intentAction })),
      ...([['lbp', 'buy'], ['lbp', 'sell'], ['otc', 'buy']] as const).map(([venue, side]) => row({ type: 'trade', bondSale: { venue, side, kind: 'sale' } as unknown as ActivityRow['bondSale'] })),
    ]
    const names = ['swap', 'dca', 'dca-failed', 'xcswap', 'otc-place', 'otc-pull', 'otc-fill', 'Place', 'Pull', 'Fill', 'PartialFill', 'DcaTrade', 'Cancel', 'Expire',
      'intent-place', 'intent-fill', 'intent-dca-trade', 'intent-cancel', 'intent-expire', 'Purchase', 'SellBack', 'SaleOpen', 'SaleClose', 'Rollover', 'cross-chain-swap', 'nonsense']
    for (const name of names) if (rows.some(r => activityRowMatchesAction(r, name))) expect(tradeActionExists(name), name).toBe(true)
    expect(tradeActionExists('cross-chain-swap')).toBe(false)
  })
})

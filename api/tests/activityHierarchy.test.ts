import { describe, expect, it } from 'vitest'
import { HookTransferOwners, hookDispatchOf, suppressSubordinateActivityRows, type ActivityRow } from '../src/services/explorerService.ts'

const account = (accountId: string) => ({ accountId } as ActivityRow['who'])
const row = (type: ActivityRow['type'], overrides: Partial<ActivityRow> = {}): ActivityRow => ({
  type,
  blockHeight: 100,
  timestamp: '2026-07-15 00:00:00',
  eventIndex: 1,
  extrinsicIndex: 2,
  who: account('0xaaa'),
  to: null,
  asset: null,
  assetIn: null,
  assetOut: null,
  amount: null,
  amountIn: null,
  amountOut: null,
  valueUsd: null,
  ...overrides,
})

describe('suppressSubordinateActivityRows', () => {
  it.each(['dca', 'xcm', 'liquidity', 'mm', 'staking', 'vote', 'otc'] as const)(
    'lets a %s activity own transfer legs in its extrinsic',
    type => {
      const parent = row(type)
      const transfer = row('transfer', { eventIndex: 2, who: account('0xbbb'), to: account('0xccc') })
      expect(suppressSubordinateActivityRows([transfer, parent])).toEqual([parent])
    },
  )

  // A swap owns its pallet and venue legs only (ownsTransfersInPart; accountTransferOwnership.test.ts).
  it('lets a swap own its pallet leg and keeps a send made beside it', () => {
    const swap = row('trade')
    const leg = row('transfer', { eventIndex: 2, who: account('0xaaa'), to: account('0x6d6f646c6f6d6e69706f6f6c') })
    const send = row('transfer', { eventIndex: 3, who: account('0xbbb'), to: account('0xccc') })
    expect(suppressSubordinateActivityRows([leg, send, swap])).toEqual([send, swap])
  })

  it('matches hook/finalization transfer legs by block and involved account', () => {
    const dca = row('trade', { extrinsicIndex: null, eventIndex: 59, dca: true, who: account('0xowner') })
    const fee = row('transfer', { extrinsicIndex: null, eventIndex: 4, who: account('0xowner'), to: account('0xtreasury') })
    const unrelated = row('transfer', { extrinsicIndex: null, eventIndex: 5, who: account('0xother'), to: account('0xtreasury') })
    expect(suppressSubordinateActivityRows([fee, unrelated, dca])).toEqual([unrelated, dca])
  })

  // Block 14,777,845: a governance-dispatched Treasury batch removed Omnipool position
  // 69068 (event 13, its pool leg at 9, the call closed at 15) and paid nine assets out to
  // 12Tyz…31xK in the calls after it (the first at 26). The removal is a hook liquidity
  // row whose `who` is the Treasury pot. Owning its whole block, it swallowed the payouts
  // (their detail pages said "not an activity of its own"); owning nothing, it left its
  // pool leg on the Treasury's feed as a transfer. It owns its own call's legs.
  it('lets a pallet account\'s hook liquidity act own its own call\'s legs only', () => {
    const treasury = '0x6d6f646c70792f74727372790000000000000000000000000000000000000000'
    const ends = new Map([[100, [15, 19, 25, 29, 32, 36, 42, 50, 56, 61, 69, 71]]])
    const removal = row('liquidity', { extrinsicIndex: null, eventIndex: 13, who: account(treasury) })
    const poolLeg = row('transfer', { extrinsicIndex: null, eventIndex: 9, who: account('0x6d6f646c6f6d6e69706f6f6c'), to: account(treasury) })
    const payout = row('transfer', { extrinsicIndex: null, eventIndex: 26, who: account(treasury), to: account('0x40d0') })
    expect(suppressSubordinateActivityRows([poolLeg, removal, payout], ends)).toEqual([removal, payout])
    // An ordinary account's hook liquidity act still owns its own legs.
    const userRemoval = row('liquidity', { extrinsicIndex: null, eventIndex: 13, who: account('0xuser') })
    const leg = row('transfer', { extrinsicIndex: null, eventIndex: 17, who: account('0xuser'), to: account('0xpool') })
    expect(suppressSubordinateActivityRows([userRemoval, leg])).toEqual([userRemoval])
  })

  // Block 18,255,085: a scheduled Treasury batch paid a grant (event 0), swapped through
  // the Router (event 32, its leg at 17), and paid three more grants (35, 49, 51), each
  // call closed by Utility.ItemCompleted. The swap owned every Treasury transfer of the
  // block, so the grants vanished from the block's feed and from the detail pages the
  // recipient's notification linked to, while the recipient's own feed listed them.
  it('lets a hook act own only the transfers of its own dispatch', () => {
    const treasury = '0x6d6f646c70792f74727372790000000000000000000000000000000000000000'
    const ends = new Map([[100, [1, 14, 33, 36, 47, 50, 52, 55]]])
    const swap = row('trade', { extrinsicIndex: null, eventIndex: 32, who: account(treasury) })
    const leg = row('transfer', { extrinsicIndex: null, eventIndex: 17, who: account(treasury), to: account('0xrouter') })
    const grants = [0, 35, 49, 51].map(eventIndex =>
      row('transfer', { extrinsicIndex: null, eventIndex, who: account(treasury), to: account('0x0866') }))
    expect(suppressSubordinateActivityRows([swap, leg, ...grants], ends)).toEqual([swap, ...grants])
    // Without the block's dispatch ends, everything outside its extrinsics is one dispatch.
    expect(suppressSubordinateActivityRows([swap, leg, ...grants])).toEqual([swap])
  })

  // Block 16,677,216: the Treasury's DCA execution (DCA.ExecutionStarted at 0, its route leg
  // at 3, TradeExecuted at 23, ExecutionPlanned at 24), then two scheduled tasks, each
  // funding a GIGAHDX pot (25, closed at 27; 29, closed at 31). The start is a boundary
  // just below its own event (hookDispatchBoundarySql), so -1 here.
  it('keeps a scheduled task run right after a DCA execution out of the DCA trade', () => {
    const treasury = '0x6d6f646c70792f74727372790000000000000000000000000000000000000000'
    const ends = new Map([[100, [-1, 24, 27, 31]]])
    const dca = row('trade', { extrinsicIndex: null, eventIndex: 23, dca: true, who: account(treasury) })
    const routeLeg = row('transfer', { extrinsicIndex: null, eventIndex: 3, who: account(treasury), to: account('0xrouter') })
    const fundings = [25, 29].map(eventIndex =>
      row('transfer', { extrinsicIndex: null, eventIndex, who: account(treasury), to: account('0xgiga') }))
    expect(suppressSubordinateActivityRows([routeLeg, dca, ...fundings], ends)).toEqual([dca, ...fundings])
  })

  it('places an event in the dispatch its end closes', () => {
    const ends = new Map([[100, [1, 14]]])
    expect([0, 1, 2, 14, 15].map(e => hookDispatchOf(ends, 100, e))).toEqual([0, 0, 1, 1, 2])
    expect(hookDispatchOf(ends, 101, 7)).toBe(0)
    expect(hookDispatchOf(ends, 100, null)).toBeNull()
  })

  it('lets a hook act with no event own its whole block', () => {
    const owners = new HookTransferOwners(new Map([[100, [5]]]))
    owners.add(100, null, '0xA')
    owners.add(100, 2, '0xB')
    expect(owners.owns(100, 9, ['0xa'])).toBe(true)
    expect(owners.owns(100, 9, ['0xb'])).toBe(false)
    expect(owners.owns(100, 3, ['0xb'])).toBe(true)
    expect(owners.owns(100, null, ['0xb'])).toBe(true)
  })

  it('keeps transfers from a different extrinsic or block', () => {
    const parent = row('staking')
    const otherExtrinsic = row('transfer', { extrinsicIndex: 3 })
    const otherBlock = row('transfer', { blockHeight: 101, extrinsicIndex: null })
    expect(suppressSubordinateActivityRows([parent, otherExtrinsic, otherBlock])).toEqual([parent, otherExtrinsic, otherBlock])
  })

  it('does not collapse independent semantic activities in a batch', () => {
    const vote = row('vote')
    const staking = row('staking', { eventIndex: 2 })
    expect(suppressSubordinateActivityRows([vote, staking])).toEqual([vote, staking])
  })
})

// suppressSubordinateActivityRows can only recognise a parent it can SEE, and an OTC
// fill is attributed to the account that called it — the taker. The maker never signs
// and OTC.Filled names only the filler, so on the maker's feed the fill is absent and
// this rule has nothing to suppress against. Both of the fill's legs then stood as a
// pair of unrelated transfers, on the one surface (the account feed) that builds its
// parent set from the account's own rows rather than the extrinsic's.
//
// The account path therefore also reads which extrinsics settled an order and drops
// their legs for BOTH parties. These pin the half that is pure — that the rule alone
// cannot do it — so the day someone removes the extra read, this says why it existed.
describe('an OTC fill the account does not own', () => {
  it('leaves the maker\'s legs standing when only this rule is applied', () => {
    // What the maker's feed holds: two legs, no fill row.
    const paid = row('transfer', { eventIndex: 6, who: account('0xmaker'), to: account('0xtaker') })
    const received = row('transfer', { eventIndex: 10, who: account('0xtaker'), to: account('0xmaker') })
    expect(suppressSubordinateActivityRows([paid, received])).toEqual([paid, received])
  })

  it('folds them away as soon as the fill is present', () => {
    const fill = row('otc', { eventIndex: 13, otcAction: 'Fill' })
    const paid = row('transfer', { eventIndex: 6, who: account('0xmaker'), to: account('0xtaker') })
    const received = row('transfer', { eventIndex: 10, who: account('0xtaker'), to: account('0xmaker') })
    expect(suppressSubordinateActivityRows([paid, received, fill])).toEqual([fill])
  })
})

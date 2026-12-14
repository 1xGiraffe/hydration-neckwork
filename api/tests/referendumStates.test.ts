import { describe, expect, it } from 'vitest'
import { foldReferendumState, withLiveTallies, type LifecycleEventRow } from '../src/services/referendumStates.ts'

// The state list folds each referendum's lifecycle into its status word and the block
// it ENTERED that status. Rows are in (block, event) order, as allOpengovLifecycle
// returns them.
const ev = (event_name: string, block_height: number, args: Record<string, unknown> = {}): LifecycleEventRow => ({
  event_name, block_height, ts: `2026-01-01 00:00:${String(block_height % 60).padStart(2, '0')}`, args_json: JSON.stringify(args),
})
const tally = { ayes: '300', nays: '100', support: '250' }
const submitted = ev('Referenda.Submitted', 100, { index: 7, track: 0 })

describe('referendum state fold', () => {
  it('a submitted referendum is preparing since its submission', () => {
    const s = foldReferendumState(7, [submitted, ev('Referenda.DecisionDepositPlaced', 110)], null)
    expect(s.status).toBe('submitted')
    expect(s.statusAt?.blockHeight).toBe(100)
    expect(s.submitted?.blockHeight).toBe(100)
    expect(s.concludedAt).toBeNull()
    expect(s.track?.id).toBe(0)
  })

  it('deciding since DecisionStarted, and again since an aborted confirmation', () => {
    const deciding = [submitted, ev('Referenda.DecisionStarted', 120, { tally })]
    expect(foldReferendumState(7, deciding, null)).toMatchObject({ status: 'deciding', statusAt: { blockHeight: 120 }, tally: { source: 'snapshot' } })
    const confirming = [...deciding, ev('Referenda.ConfirmStarted', 130)]
    expect(foldReferendumState(7, confirming, null)).toMatchObject({ status: 'confirming', statusAt: { blockHeight: 130 } })
    const aborted = [...confirming, ev('Referenda.ConfirmAborted', 140)]
    expect(foldReferendumState(7, aborted, null)).toMatchObject({ status: 'deciding', statusAt: { blockHeight: 140 } })
    const again = [...aborted, ev('Referenda.ConfirmStarted', 150)]
    expect(foldReferendumState(7, again, null)).toMatchObject({ status: 'confirming', statusAt: { blockHeight: 150 } })
  })

  it('executed since the enactment dispatched, whether the call succeeded or failed', () => {
    const rows = [submitted, ev('Referenda.DecisionStarted', 120, { tally }), ev('Referenda.ConfirmStarted', 130), ev('Referenda.Confirmed', 160, { tally })]
    for (const outcome of ['ok', 'failed'] as const) {
      const s = foldReferendumState(7, rows, { outcome, blockHeight: 170, timestamp: '2026-01-01 00:01:00' })
      expect(s).toMatchObject({ status: 'executed', enactment: outcome, statusAt: { blockHeight: 170 }, concludedAt: { blockHeight: 160 }, tally: { ...tally, source: 'final' } })
    }
  })

  it('approved since confirmation when the enactment has not run or its call was unavailable', () => {
    const rows = [submitted, ev('Referenda.DecisionStarted', 120), ev('Referenda.ConfirmStarted', 130), ev('Referenda.Confirmed', 160, { tally })]
    expect(foldReferendumState(7, rows, null)).toMatchObject({ status: 'approved', enactment: null, statusAt: { blockHeight: 160 } })
    expect(foldReferendumState(7, rows, { outcome: 'unavailable', blockHeight: 170, timestamp: '2026-01-01 00:01:00' }))
      .toMatchObject({ status: 'approved', enactment: 'unavailable', statusAt: { blockHeight: 160 } })
    const withApproved = [...rows, ev('Referenda.Approved', 161)]
    expect(foldReferendumState(7, withApproved, null)).toMatchObject({ status: 'approved', statusAt: { blockHeight: 161 } })
  })

  it('every other ending is dated by its own event, refunds after it notwithstanding', () => {
    for (const [event, status] of [
      ['Referenda.Rejected', 'rejected'], ['Referenda.Cancelled', 'cancelled'], ['Referenda.Killed', 'killed'], ['Referenda.TimedOut', 'timed out'],
    ] as const) {
      const rows = [submitted, ev('Referenda.DecisionStarted', 120), ev(event, 180, { tally }), ev('Referenda.DecisionDepositRefunded', 900)]
      expect(foldReferendumState(7, rows, null)).toMatchObject({ status, statusAt: { blockHeight: 180 }, concludedAt: { blockHeight: 180 }, tally: { source: 'final' } })
    }
  })

  it('names no state it cannot see', () => {
    const s = foldReferendumState(9, [ev('Referenda.DecisionDepositPlaced', 110)], null)
    expect(s.status).toBe('unknown')
    expect(s.statusAt).toBeNull()
    expect(s.track).toBeNull()
  })
})

describe('live tally overlay', () => {
  it('lays the live tally over every running referendum, a preparing one included, and nothing else', async () => {
    const states = [
      foldReferendumState(1, [submitted], null),
      foldReferendumState(2, [submitted, ev('Referenda.DecisionStarted', 120, { tally })], null),
      foldReferendumState(3, [submitted, ev('Referenda.DecisionStarted', 120, { tally }), ev('Referenda.Rejected', 180, { tally })], null),
      foldReferendumState(4, [submitted, ev('Referenda.DecisionStarted', 120, { tally })], null),
    ]
    const live = { ayes: '9', nays: '8', support: '7' }
    const asked: number[] = []
    await withLiveTallies(states, async index => { asked.push(index); if (index === 4) throw new Error('node down'); return live })
    expect(asked.sort()).toEqual([1, 2, 4])
    expect(states.map(s => s.tally?.source ?? null)).toEqual(['live', 'live', 'final', 'snapshot'])
    expect(states[0].tally).toEqual({ ...live, source: 'live' })
  })
})

import { describe, expect, it } from 'vitest'
import { DCA_PALLET_RUNNING_SQL, DCA_RETIREMENT_REFUND_REASON, DCA_RETIREMENT_SPEC, matchRetiredSchedules, type DcaRetirement, type MigratedIntent, type RetiredSchedule } from '../src/services/dcaRetirement.ts'
import { retiredHistoryEntries } from '../src/services/orderHistory.ts'
import { retirementMigrationRows, foldMigration } from '../src/services/iceService.ts'
import { computeDcaStatus } from '../src/public/services/dcaSchedules.ts'

// Runtime 459 (hydration-node v56) removes the DCA pallet. Its migration converts each
// remaining schedule into a DCA intent or refunds it, and emits no DCA event, so the
// upgrade itself has to end every schedule still running (dcaRetirement.ts).

const sched = (id: number, who: string, asset_in: number, asset_out: number, amount_per: string, direction = 'Sell'): RetiredSchedule =>
  ({ id, who, asset_in, asset_out, direction, amount_per })
const intent = (seq: number, owner: string, asset_in: number, asset_out: number, amount_in: string): MigratedIntent =>
  ({ intent_id: `9${seq}`, seq, owner, asset_in, asset_out, amount_in })

describe('matchRetiredSchedules', () => {
  it('pairs each converted Sell schedule with its intent and marks the rest refunded', () => {
    const out = matchRetiredSchedules(
      [
        sched(30104, '0xa', 0, 10, '5'),
        sched(3734, '0xb', 5, 0, '1280000000000'),
        sched(28518, '0xc', 222, 0, '7', 'Buy'), // a Buy order is always refunded
        sched(29172, '0xd', 10, 5, '100'), // no intent: refunded (budget below one trade, a refused transfer, …)
      ],
      [intent(2, '0xa', 0, 10, '5'), intent(1, '0xb', 5, 0, '1280000000000')],
    )
    expect(out.get(3734)).toEqual({ who: '0xb', intentId: '91' })
    expect(out.get(30104)).toEqual({ who: '0xa', intentId: '92' })
    expect(out.get(28518)).toEqual({ who: '0xc', intentId: null })
    expect(out.get(29172)).toEqual({ who: '0xd', intentId: null })
  })

  it('uses each intent once when an owner had two identical schedules', () => {
    const out = matchRetiredSchedules(
      [sched(2, '0xa', 0, 10, '5'), sched(1, '0xa', 0, 10, '5')],
      [intent(8, '0xa', 0, 10, '5'), intent(7, '0xa', 0, 10, '5')],
    )
    // Schedules in id order meet intents in creation order, as the migration made them.
    expect(out.get(1)?.intentId).toBe('97')
    expect(out.get(2)?.intentId).toBe('98')
  })

  it('does not take an intent with a different per-trade amount or pair', () => {
    const out = matchRetiredSchedules([sched(1, '0xa', 0, 10, '5')], [intent(1, '0xa', 0, 10, '6'), intent(2, '0xa', 0, 11, '5')])
    expect(out.get(1)?.intentId).toBeNull()
  })
})

describe('the live-schedule gate', () => {
  it('stops listing pallet schedules once a runtime at or above 459 is indexed', () => {
    expect(DCA_RETIREMENT_SPEC).toBe(459)
    expect(DCA_PALLET_RUNNING_SQL).toBe('((SELECT count() FROM price_data.runtime_upgrades WHERE spec_version >= 459) = 0)')
  })
})

const retirement = (outcomes: Array<[number, string, string | null]>): DcaRetirement => ({
  block: 17_700_000, timestamp: '2026-12-02 10:00:00',
  outcomes: new Map(outcomes.map(([id, who, intentId]) => [id, { who, intentId }])),
  intentFrom: new Map(outcomes.filter(o => o[2]).map(([id, , intentId]) => [intentId!, id])),
})

describe('retiredHistoryEntries', () => {
  it('ends the account set\'s running schedules at the upgrade, migrated or refunded', () => {
    const r = retirement([[1, '0xa', '91'], [2, '0xa', null], [3, '0xb', '93']])
    const entries = retiredHistoryEntries(r, ['0xa'])
    expect(entries).toEqual([
      { kind: 'dca', id: '1', endedBlock: 17_700_000, endedEventIndex: 0, endedAt: '2026-12-02 10:00:00', status: 'migrated', retiredIntentId: '91' },
      { kind: 'dca', id: '2', endedBlock: 17_700_000, endedEventIndex: 0, endedAt: '2026-12-02 10:00:00', status: 'migration-cancelled' },
    ])
  })

  it('is empty while the pallet still runs', () => {
    expect(retiredHistoryEntries(null, ['0xa'])).toEqual([])
  })
})

describe('the ICE dashboard migration counts', () => {
  it('counts the retirement\'s conversions as migrated and its refunds as cancelled', () => {
    const rows = retirementMigrationRows(retirement([[1, '0xa', '91'], [2, '0xb', null], [3, '0xc', '93']]))
    const m = foldMigration(rows, 0, ['2026-12-02'])
    expect(m.migrated).toBe(2)
    expect(m.cancelled).toBe(1)
    expect(m.byReason).toEqual([{ reason: DCA_RETIREMENT_REFUND_REASON, count: 1 }])
    expect(m.perDay).toEqual([{ day: '2026-12-02', migrated: 2, cancelled: 1 }])
  })

  it('adds nothing before the retirement', () => {
    expect(retirementMigrationRows(null)).toEqual([])
  })
})

describe('the public status of a retired schedule', () => {
  const base = { hasCompleted: false, hasTerminated: false, terminatedByExtrinsic: null, lastExecEventName: 'DCA.ExecutionPlanned' }
  it('reads terminated: the chain ended it, not the owner', () => {
    expect(computeDcaStatus({ ...base, retiredByRuntime: true })).toBe('terminated')
    expect(computeDcaStatus(base)).toBe('created')
  })
  it('keeps an event-stated end', () => {
    expect(computeDcaStatus({ ...base, hasCompleted: true, retiredByRuntime: true })).toBe('completed')
  })
})

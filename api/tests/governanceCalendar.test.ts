import type { ClickHouseClient } from '../src/db/client.ts'
import { describe, expect, it } from 'vitest'
import { initGovernanceRead, getGovernanceCalendar } from '../src/services/governanceRead.ts'
import { initGovernanceService } from '../src/services/governanceService.ts'
import { initGovernanceTreasury } from '../src/services/governanceTreasury.ts'
import { trackById, undecidingTimeoutBlocks } from '../src/services/referendaTracks.ts'

// A running referendum's milestones on the calendar: one already behind the head carries
// its indexed block's time (the chain's pace varies, so projecting backward misdates it),
// one still ahead is an estimate.

const HEAD = 18_500_000
const HEAD_TS = Date.parse('2026-12-24T09:00:00Z')
const track = trackById(0)!
const PREPARE_END = HEAD - 10_000
const SUBMITTED = PREPARE_END - track.preparePeriod

const client = {
  query: async ({ query }: { query: string }) => ({
    json: async () => {
      if (query.includes('referendum_lifecycle_events')) {
        return [{ ref_index: 9001, event_name: 'Referenda.Submitted', block_height: SUBMITTED, extrinsic_index: 2, ts: '2026-12-23 00:00:00', args_json: '{"index":9001,"track":0}' }]
      }
      if (query.includes('toString(block_timestamp) AS t FROM price_data.blocks')) return [{ b: PREPARE_END, t: '2026-12-24 02:11:18' }]
      if (query.includes('ORDER BY block_height DESC LIMIT 1')) return [{ b: HEAD, t: HEAD_TS / 1000 }]
      return []
    },
  }),
} as unknown as ClickHouseClient

describe('the governance calendar', () => {
  it('dates a passed milestone by its indexed block and a coming one as an estimate', async () => {
    initGovernanceService(client)
    initGovernanceRead(client)
    initGovernanceTreasury(client)
    const { events } = await getGovernanceCalendar(HEAD_TS - 7 * 86_400_000, HEAD_TS + 60 * 86_400_000)
    const at = (kind: string) => events.find(e => e.kind === kind)?.at
    expect(at('prepare-end')).toEqual({ block: PREPARE_END, ts: '2026-12-24T02:11:18.000Z', exact: true })
    expect(at('timeout')).toMatchObject({ block: SUBMITTED + undecidingTimeoutBlocks(), exact: false })
  })
})

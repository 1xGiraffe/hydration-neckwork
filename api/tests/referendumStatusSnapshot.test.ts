import { beforeEach, describe, expect, it } from 'vitest'
import { getReferenda, initGovernanceService, referendumEnactmentTaskId, referendumStatusSnapshot } from '../src/services/governanceService.ts'
import { resetCacheForTests } from '../src/services/cache.ts'
import type { ClickHouseClient } from '../src/db/client.ts'

// The head renderer's referendum statuses and tracks are the directory's own rule over
// the same lifecycle summaries, re-read only when the lifecycle or an enactment moved.

let mark = 'm1'
let reads: string[] = []
const lifecycle = [
  // Approved and enacted: 'executed', as the directory says.
  { pallet: 'opengov', ref_index: 7, events: ['Referenda.Submitted', 'Referenda.DecisionStarted', 'Referenda.ConfirmStarted', 'Referenda.Confirmed'], block_height: 900, ts: '2026-11-01 00:00:00', track_id: 0, submit_block: 100, submit_ext: -1 },
  { pallet: 'opengov', ref_index: 8, events: ['Referenda.Submitted', 'Referenda.DecisionStarted'], block_height: 950, ts: '2026-11-02 00:00:00', track_id: 33, submit_block: 200, submit_ext: -1 },
  { pallet: 'democracy', ref_index: 3, events: ['Democracy.Started', 'Democracy.Passed'], block_height: 50, ts: '2023-01-01 00:00:00', track_id: -1, submit_block: 0, submit_ext: -1 },
]
const dispatches = [
  { task_id: referendumEnactmentTaskId(7), event_name: 'Scheduler.Dispatched', block_height: 1000, event_index: 3, extrinsic_index: null, ts: '2026-11-03 00:00:00', args_json: '{"result":{"__kind":"Ok"}}' },
]

function fakeClient(): ClickHouseClient {
  return {
    query: async (opts: { query: string }) => ({
      json: async () => {
        const q = opts.query
        if (q.includes(') AS lifecycle')) { reads.push('mark'); return [{ lifecycle: mark, dispatches: 'd' }] }
        if (q.includes('FROM price_data.referendum_lifecycle_events FINAL')) { reads.push('lifecycle'); return lifecycle }
        if (q.includes('FROM price_data.scheduler_named_dispatches FINAL')) { reads.push('dispatches'); return dispatches }
        return []
      },
    }),
  } as unknown as ClickHouseClient
}

describe('the referendum status snapshot', () => {
  beforeEach(() => {
    resetCacheForTests()
    initGovernanceService(fakeClient())
    reads = []
  })

  it('states every status and track exactly as the directory does', async () => {
    mark = 'agree'
    const { statuses, tracks } = await referendumStatusSnapshot()
    const directory = await getReferenda(Number.MAX_SAFE_INTEGER, 0)
    expect(directory.length).toBe(3)
    expect(Object.fromEntries(statuses)).toEqual(Object.fromEntries(directory.map(r => [`${r.pallet}:${r.index}`, r.status])))
    expect(Object.fromEntries(tracks)).toEqual(Object.fromEntries(directory.filter(r => r.track).map(r => [`${r.pallet}:${r.index}`, r.track])))
    expect(statuses.get('opengov:7')).toBe('executed')
    expect(statuses.get('opengov:8')).toBe('deciding')
    expect(tracks.get('opengov:8')?.id).toBe(33)
    expect(tracks.has('democracy:3')).toBe(false)
  })

  it('re-reads the lifecycle only when the mark moved', async () => {
    mark = 'still'
    await referendumStatusSnapshot()
    reads = []
    await referendumStatusSnapshot()
    expect(reads).toEqual(['mark'])
    mark = 'moved'
    await referendumStatusSnapshot()
    expect(reads).toEqual(['mark', 'mark', 'lifecycle', 'dispatches'])
  })
})

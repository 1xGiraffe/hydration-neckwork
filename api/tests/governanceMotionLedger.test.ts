import { describe, expect, it, vi } from 'vitest'
import { resetCacheForTests } from '../src/services/cache.ts'
import { initExplorerService } from '../src/services/explorerService.ts'
import { getCollectiveMotions, getTreasuryTips, initGovernanceService } from '../src/services/governanceService.ts'

// Collective motions and treasury tips are rare raw_events families (~6.7k and ~490
// events all time), rebuilt on every governance overview refresh. Read by event
// name, raw_events' skip index still left ~14M rows of args_json per family; the
// opening calls' (block, extrinsic) IN list read several GiB of raw_calls for
// answers that never change. Both families are held by the rare-event ledger, which
// reads only above its settled floor after the first read, and each opening call is
// read once.

const HEAD = 10_000
const ev = (block: number, index: number, name: string, args: Record<string, unknown>, extrinsic: number | null = 1) => ({
  block_height: block, event_index: index, extrinsic_index: extrinsic, ts: '2024-01-01 00:00:00', event_name: name, args_json: JSON.stringify(args),
})
const hash = (n: number) => `0x${String(n).padStart(64, '0')}`
const who = `0x${'ab'.repeat(32)}`
const events = [
  ev(100, 1, 'TechnicalCommittee.Proposed', { account: who, proposalIndex: 0, proposalHash: hash(1), threshold: 2 }),
  ev(101, 2, 'TechnicalCommittee.Voted', { account: who, proposalHash: hash(1), voted: true, yes: 2, no: 0 }),
  ev(102, 3, 'TechnicalCommittee.Approved', { proposalHash: hash(1) }),
  ev(150, 1, 'Council.Proposed', { account: who, proposalIndex: 0, proposalHash: hash(2), threshold: 3 }),
  ev(200, 1, 'Tips.NewTip', { tipHash: hash(3) }),
  ev(300, 4, 'Tips.TipClosed', { tipHash: hash(3), who, payout: '5000' }, null),
]

function stack() {
  const reads = { eventTails: [] as number[], calls: [] as string[] }
  const query = vi.fn(async ({ query, query_params }: { query: string; query_params?: Record<string, unknown> }) => ({
    json: async () => {
      if (query.includes('raw_ingestion_state')) return [{ head: HEAD }]
      if (query.includes('FROM price_data.raw_events')) {
        // Only the ledger's tail read: a block range on the key, then the family.
        expect(query).toContain('WHERE block_height > {from:Int64} AND event_name IN {names:Array(String)}')
        const from = Number(query_params!.from)
        const names = query_params!.names as string[]
        reads.eventTails.push(from)
        return events.filter(e => e.block_height > from && names.includes(e.event_name))
      }
      if (query.includes('FROM price_data.raw_calls')) {
        reads.calls.push(query)
        const rows = [
          { block_height: 100, extrinsic_index: 1, args_json: JSON.stringify({ proposal: { __kind: 'System', value: { __kind: 'remark' } } }) },
          { block_height: 200, extrinsic_index: 1, args_json: JSON.stringify({ reason: '0x68656c6c6f', who }) },
        ]
        return rows.filter(r => query.includes(`(${r.block_height},${r.extrinsic_index})`))
      }
      return []
    },
  }))
  initGovernanceService({ query } as never)
  initExplorerService({ query } as never)
  return reads
}

describe('collective motions and tips come from their in-process ledgers', () => {
  it('builds them from the ledgers and reads each opening call once', async () => {
    resetCacheForTests()
    const reads = stack()

    const tc = await getCollectiveMotions('tc')
    expect(tc.total).toBe(1)
    expect(tc.rows[0]).toMatchObject({ index: 0, status: 'approved', ayes: 2, nays: 0, call: 'System.remark' })
    // The Council's motion is not the committee's.
    const council = await getCollectiveMotions('council')
    expect(council.rows.map(r => r.threshold)).toEqual([3])
    const tips = await getTreasuryTips()
    expect(tips.rows[0]).toMatchObject({ status: 'closed', payout: '5000', reason: 'hello' })
    // Each family is read whole once; the Council's rebuild after the committee's
    // already asks only above the settled floor.
    expect(reads.eventTails).toEqual([-1, HEAD - 600, -1])
    const callReads = reads.calls.length

    // A rebuild asks raw_events only about the blocks above the settled floor and
    // raw_calls about nothing it has already answered.
    resetCacheForTests()
    await getCollectiveMotions('tc')
    await getTreasuryTips()
    expect(reads.eventTails.slice(-2)).toEqual([HEAD - 600, HEAD - 600])
    // The Council's motion found no call; a key that far below the head stays a miss.
    expect(reads.calls.length).toBe(callReads)
    resetCacheForTests()
    expect((await getCollectiveMotions('council')).rows[0].call).toBeNull()
    expect(reads.calls.length).toBe(callReads)
  })
})

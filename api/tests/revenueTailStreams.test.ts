import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'
import { buildRevenueEventRowsSql, REVENUE_STREAMS, revenueTailRows, TAIL_STREAM_GROUPS, type RevenueStream } from '../src/services/revenueStreams.ts'
import { eventfulRevenueStreams } from '../src/services/explorerService.ts'

// The read-time tail recomputes revenue per event for blocks the hourly derivation
// has not booked. It can only do that for streams that ARE per-event: `hollar_borrow`
// is an accrual whose rows all sit at block 0, so it has no event to attach to and no
// activity row can ever carry it.
//
// A stream added to REVENUE_STREAMS and forgotten here would silently vanish from
// every live activity row while still showing up once the derivation caught up —
// revenue that appears an hour late and disagrees with itself in the meantime. So the
// split is asserted rather than assumed.
describe('the streams the read-time tail recomputes', () => {
  it('covers every stream except the accrual one', () => {
    expect(eventfulRevenueStreams()).toEqual(REVENUE_STREAMS.filter(s => s !== 'hollar_borrow'))
  })

  it('excludes hollar_borrow, which has no event behind it', () => {
    expect(eventfulRevenueStreams()).not.toContain('hollar_borrow')
  })

  it('accounts for every known stream exactly once', () => {
    const covered = [...eventfulRevenueStreams(), 'hollar_borrow']
    expect([...covered].sort()).toEqual([...REVENUE_STREAMS].sort())
  })
})

describe('the statements the raw tail is read in', () => {
  const NOW = Date.parse('2026-08-14T12:00:00Z')
  afterEach(() => { vi.useRealTimers() })

  it('hold every eventful stream exactly once', () => {
    expect([...TAIL_STREAM_GROUPS.flat()].sort()).toEqual([...eventfulRevenueStreams()].sort())
  })

  it('read each stream past its own mark, after the checkpoint, and merge by chain position up to it', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    const seen: string[] = []
    const row = (block_height: number, event_index: number, leg_index = 0) => ({ block_height, event_index, leg_index })
    const client = {
      query: async ({ query }: { query: string }) => {
        seen.push(query)
        const at = TAIL_STREAM_GROUPS.findIndex(g => query.includes(`-- rev:${g[0]}`))
        const rows = query.includes('raw_ingestion_state') ? [{ head: 12 }]
          : [[row(12, 4), row(13, 1)], [row(12, 4, 1), row(11, 9)], [row(12, 3)], [row(10, 1)]][at]
        return { json: async () => rows }
      },
    } as unknown as ClickHouseClient
    // hsm_revenue has never been built: no mark, so its arm reads from the epoch, bounded by the window.
    const marks = new Map<RevenueStream, string>(eventfulRevenueStreams().filter(s => s !== 'hsm_revenue').map((s, i) => [s, `2026-08-14 10:${String(10 + i)}:00`]))
    const { rows, through } = await revenueTailRows(client, 26, marks)
    expect(through).toBe(12)
    expect(rows.map(r => `${r.block_height}-${r.event_index}-${r.leg_index}`)).toEqual(['10-1-0', '11-9-0', '12-3-0', '12-4-0', '12-4-1'])
    expect(seen[0]).toContain("pipeline_id = 'raw-live'")
    expect(seen).toHaveLength(1 + TAIL_STREAM_GROUPS.length)
    for (const [i, group] of TAIL_STREAM_GROUPS.entries()) {
      const sql = seen.slice(1).find(q => q.includes(`-- rev:${group[0]}`))!
      expect(sql, String(i)).toBeDefined()
      for (const stream of group) {
        const mark = marks.get(stream) ?? '1970-01-01 00:00:00'
        const hours = marks.has(stream) ? 3 : 26
        expect(sql).toContain(`SELECT * FROM (\n${buildRevenueEventRowsSql(stream).replaceAll('{hours:UInt32}', String(hours))}\n) WHERE block_timestamp > toDateTime('${mark}')`)
      }
    }
  })
})

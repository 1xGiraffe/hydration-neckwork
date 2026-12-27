import { beforeEach, describe, expect, it, vi } from 'vitest'
import { applyActivityRevenueSideBySide, eventfulRevenueStreams, initExplorerService, type RevenueBearing } from '../src/services/explorerService.ts'
import { resetCacheForTests } from '../src/services/cache.ts'
import { buildRevenueEventRowsSql } from '../src/services/revenueStreams.ts'
import { drainQueryResponses, type ClickHouseClient } from '../src/db/client.ts'

// The feed's first page values its finalized rows and the pending rows above them. Neither
// has been booked, so each group's revenue is recomputed with one read per stream.
const BOOKED = 100
const readOf = (query: string) => eventfulRevenueStreams().find(s => query.includes(buildRevenueEventRowsSql(s, 'block_height IN ({blocks:Array(UInt32)})')))
let running = 0, peak = 0
let started: string[] = []
let failing: number | null = null
// Behind the driver's own wrapper, which is where a read takes its slot.
const client = drainQueryResponses({
  query: async ({ query, query_params }: { query: string; query_params?: { blocks?: number[] } }) => {
    const stream = readOf(query)
    running++
    peak = Math.max(peak, running)
    if (stream) started.push(stream)
    await new Promise(resolve => setTimeout(resolve, 2))
    running--
    const blocks = query_params?.blocks ?? []
    if (stream && blocks.includes(failing!)) throw new Error('read failed')
    const rows = stream
      ? stream === 'network_fee' ? blocks.map(block_height => ({ block_height, extrinsic_index: 1, dca_exec: 0, stream: 'network_fee', protocol_usd: 2, lp_usd: 0 })) : []
      : query.includes('raw_events') ? [{ head: Math.max(...blocks) }]
        : /max\(block_height\)/.test(query) ? [{ head: BOOKED, height: BOOKED, block_height: BOOKED }] : []
    return { query_id: '', response_headers: {}, text: async () => rows.map(r => `${JSON.stringify(r)}\n`).join('') }
  },
} as unknown as ClickHouseClient)
const row = (blockHeight: number): RevenueBearing => ({ blockHeight, extrinsicIndex: 1 })

describe('the revenue of two groups of rows at once', () => {
  beforeEach(() => { running = 0; peak = 0; started = []; failing = null; resetCacheForTests(); initExplorerService(client) })

  it('has no more reads in flight than one group starts, the slowest first', async () => {
    const page = [row(201), row(200)], pending = [row(203)]
    await applyActivityRevenueSideBySide(page, pending)
    expect(started).toHaveLength(2 * eventfulRevenueStreams().length)
    expect(started[0]).toBe('network_fee')
    expect(peak).toBeLessThanOrEqual(eventfulRevenueStreams().length)
    expect([...page, ...pending].map(r => r.revenue?.protocolUsd)).toEqual([2, 2, 2])
  })

  it('leaves the dashes of a failed recompute to its own group', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    failing = 203
    const page = [row(200)], pending = [row(203)]
    await applyActivityRevenueSideBySide(page, pending)
    expect(page[0].revenue?.protocolUsd).toBe(2)
    expect(pending[0].revenue).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })
})

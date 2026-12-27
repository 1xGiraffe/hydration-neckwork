import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/services/xcmTrappedArrivals.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/xcmTrappedArrivals.ts')>(),
  trappedArrivalsKnown: () => [],
}))

import type { ClickHouseClient } from '../src/db/client.ts'
import { drainAccountSwapActivityQueue, fileLiveSwaps, liveSwapsFiled, onSwapsFiled, publishLiveCheckpoint, resetLiveSwapsForTests, swapsFiledHead } from '../src/db/accountSwapQueue.ts'
import { getAddressActivityMark, initExplorerService } from '../src/services/explorerService.ts'

// The queue drain over a stand-in for its tables: the predicates that decide which rows a
// read returns are the statement's own bound parameters, applied here to the same rows.
interface Queued { queued_at: string; block_height: number; event_index: number; extrinsic_index: number | null; ingested_at: string }

let queue: Queued[]
let checkpoint: number
let settledBefore: string
let signers: Map<string, string>
let state: Queued | null
let written: { account: string; block_height: number; event_index: number }[]
let failWrites: boolean
let newestActivity: number
let actors: { block_height: number; event_index: number; swapper: string }[]
let actorReads: string[]

const stamp = (second: number): string => `2026-12-01 12:00:${String(second).padStart(2, '0')}.000`
const swap = (block: number, second: number, extrinsic: number | null = 2, event = 7): Queued =>
  ({ queued_at: stamp(second), block_height: block, event_index: event, extrinsic_index: extrinsic, ingested_at: '2026-12-01 12:00:00' })
const past = (r: Queued, c: { queued_at: string; block_height: number; event_index: number }): boolean =>
  r.queued_at !== c.queued_at ? r.queued_at > c.queued_at
    : r.block_height !== c.block_height ? r.block_height > c.block_height : r.event_index > c.event_index

const client = {
  query: async ({ query, query_params: p = {} }: { query: string; query_params?: Record<string, unknown> }) => ({
    json: async () => {
      if (query.includes('account_activity_bounds')) return [{ w: newestActivity }]
      if (query.includes('count() AS n')) return [{ n: queue.filter(r => r.block_height <= Number(p.h) && (!state || past(r, state))).length }]
      if (query.includes('raw_ingestion_state')) return [{ head: checkpoint }]
      if (query.includes('account_swap_activity_queue_state')) return state ? [state] : []
      if (query.includes('account_swap_activity_queue AS q')) {
        const from = { queued_at: String(p.queuedAt), block_height: Number(p.block), event_index: Number(p.event) }
        return queue.filter(r => past(r, from))
          .filter(r => p.checkpoint == null ? r.queued_at <= settledBefore : r.block_height > Number(p.after) && r.block_height <= Number(p.checkpoint))
          .sort((a, b) => (past(a, b) ? 1 : -1)).slice(0, Number(p.limit))
          .map(r => ({ ...r, block_timestamp: r.ingested_at, event_name: 'Router.Executed', asset_in: 0, asset_out: 5, amount_in: '1', amount_out: '2' }))
      }
      if (query.includes('argMax(signer')) {
        return [...query.matchAll(/\((\d+),(\d+)\)/g)].filter(m => signers.has(`${m[1]}:${m[2]}`))
          .map(m => ({ block_height: Number(m[1]), extrinsic_index: Number(m[2]), signer: signers.get(`${m[1]}:${m[2]}`), effective_signer: null }))
      }
      if (query.includes('price_data.swap_actor AS a')) {
        actorReads.push(query)
        const listed = (of: string) => new Set(of.split(',').map(Number))
        const blocks = listed(/a\.block_height IN \(([\d,]+)\)/.exec(query)![1]!)
        const pairs = new Set([...query.matchAll(/\((\d+,\d+)\)/g)].map(m => m[1]))
        return actors.filter(a => blocks.has(a.block_height) && pairs.has(`${a.block_height},${a.event_index}`))
      }
      return []
    },
  }),
  insert: async ({ table, values }: { table: string; values: never[] }) => {
    if (failWrites) throw new Error('write refused')
    if (table.endsWith('_queue_state')) state = { ...(values[0] as Queued), extrinsic_index: null }
    else written.push(...values)
  },
} as unknown as ClickHouseClient

const accounts = () => written.map(r => `${r.account}@${r.block_height}`)

beforeEach(() => {
  resetLiveSwapsForTests()
  queue = []; checkpoint = 0; settledBefore = stamp(0); signers = new Map(); state = null; written = []; failWrites = false; newestActivity = 0; actors = []; actorReads = []
})

describe('filing the live chain\'s swaps ahead of the settled cursor', () => {
  it('files a swap once its block is under the checkpoint, and the cursor only steps over it', async () => {
    queue = [swap(100, 5)]
    signers.set('100:2', 'alice')
    // The block's other tables may still be arriving: nothing is resolved from them yet.
    checkpoint = 99
    await fileLiveSwaps(client)
    expect(written).toEqual([])
    expect([99, 100].map(liveSwapsFiled)).toEqual([true, false])

    checkpoint = 100
    expect(await fileLiveSwaps(client)).toBe(100)
    expect(accounts()).toEqual(['alice@100'])
    expect(state).toBeNull()

    settledBefore = stamp(20)
    expect(await drainAccountSwapActivityQueue(client)).toBe(1)
    expect(accounts()).toEqual(['alice@100'])
    expect(state).toMatchObject({ queued_at: stamp(5), block_height: 100 })
  })

  // The settle rule is what catches a row stamped before one already seen but visible
  // after it; the filing must not move the cursor past such a row.
  it('leaves a row that becomes visible out of order to the cursor', async () => {
    queue = [swap(100, 5)]
    signers.set('100:2', 'alice').set('98:2', 'bob')
    checkpoint = 100
    await fileLiveSwaps(client)
    queue.push(swap(98, 4))
    settledBefore = stamp(20)
    await drainAccountSwapActivityQueue(client)
    expect(accounts()).toEqual(['alice@100', 'bob@98'])
  })

  it('asks again at the cursor for a swap whose actor did not resolve', async () => {
    queue = [swap(100, 5)]
    checkpoint = 100
    await fileLiveSwaps(client)
    expect(written).toEqual([])
    // The swap is still owed, so its block is not called filed.
    expect([99, 100].map(liveSwapsFiled)).toEqual([true, false])
    signers.set('100:2', 'alice')
    settledBefore = stamp(20)
    await drainAccountSwapActivityQueue(client)
    expect(accounts()).toEqual(['alice@100'])
  })

  // A block far under the checkpoint is another pipeline's, and may be incomplete.
  it('leaves a backfilled block to the cursor', async () => {
    queue = [swap(100, 5), swap(50_000, 6)]
    signers.set('100:2', 'alice').set('50000:2', 'bob')
    checkpoint = 50_000
    await fileLiveSwaps(client)
    expect(accounts()).toEqual(['bob@50000'])
    // Nor is the range it did not look at called filed, on this pass or after a gap.
    expect([100, 49_400, 49_401, 50_000].map(liveSwapsFiled)).toEqual([false, false, true, true])
    checkpoint = 50_100
    await fileLiveSwaps(client)
    expect([49_401, 50_100].map(liveSwapsFiled)).toEqual([true, true])
    checkpoint = 60_000
    await fileLiveSwaps(client)
    expect([50_100, 59_400, 59_401].map(liveSwapsFiled)).toEqual([false, false, true])
  })

  it('says when the filed head has moved, once its rows are written', async () => {
    const told: [number, number][] = []
    const stop = onSwapsFiled(() => told.push([swapsFiledHead(), written.length]))
    queue = [swap(100, 5), swap(101, 6)]
    signers.set('100:2', 'alice')
    checkpoint = 100
    await fileLiveSwaps(client)
    await fileLiveSwaps(client)
    // The swap of block 101 cannot be resolved yet: the block is not filed.
    checkpoint = 101
    await fileLiveSwaps(client)
    expect(told).toEqual([[100, 1]])
    signers.set('101:2', 'bob')
    checkpoint = 102
    await fileLiveSwaps(client)
    expect(told).toEqual([[100, 1], [102, 2]])
    stop()
  })

  it('files to a checkpoint another poller has just read, and reads its own once that is old', async () => {
    queue = [swap(100, 5), swap(101, 6)]
    signers.set('100:2', 'alice').set('101:2', 'bob')
    checkpoint = 101
    publishLiveCheckpoint(100)
    expect(await fileLiveSwaps(client)).toBe(100)
    expect(accounts()).toEqual(['alice@100'])
    const later = performance.now() + 1_000
    const clock = vi.spyOn(performance, 'now').mockReturnValue(later)
    expect(await fileLiveSwaps(client)).toBe(101)
    clock.mockRestore()
    expect(accounts()).toEqual(['alice@100', 'bob@101'])
  })

  it('claims nothing it could not write or finish', async () => {
    queue = [swap(100, 5)]
    signers.set('100:2', 'alice')
    checkpoint = 100
    failWrites = true
    await expect(fileLiveSwaps(client)).rejects.toThrow('write refused')
    expect(liveSwapsFiled(100)).toBe(false)
    failWrites = false
    await fileLiveSwaps(client)
    expect(accounts()).toEqual(['alice@100'])

    // A full page is a backlog the cursor works through.
    queue = Array.from({ length: 2_000 }, (_, i) => swap(101, 6, 2, i + 10))
    signers.set('101:2', 'alice')
    checkpoint = 101
    expect(await fileLiveSwaps(client)).toBe(100)
    expect(written).toHaveLength(1)
  })
})

// A page of the feed is held for as long as its mark stands, so the mark has to move when
// the block's swaps arrive, not only when the block does.
describe('the mark an account\'s feed is keyed by', () => {
  // One account per test: the height behind the mark is held for a moment under its name.
  let address = '', next = 0x5a
  const mark = async () => { vi.setSystemTime(Date.now() + 5_000); return getAddressActivityMark(address) }

  // And a later clock per test: the chain head is remembered by time across them.
  beforeEach(() => { address = '0x' + (next++).toString(16).repeat(32); vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 1) + next * 600_000 }); initExplorerService(client) })
  afterEach(() => { vi.useRealTimers() })

  it('stands under the block until the block\'s swaps are filed', async () => {
    newestActivity = 90; checkpoint = 95
    expect(await mark()).toBe(90)
    // The events are visible; the checkpoint is not there, so the mark waits with it.
    newestActivity = 100
    expect(await mark()).toBe(95)
    queue = [swap(100, 5)]
    signers.set('100:2', address)
    checkpoint = 100
    const unfiled = await mark()
    expect(unfiled).toBeGreaterThan(95)
    expect(unfiled).toBeLessThan(100)
    await fileLiveSwaps(client)
    expect(await mark()).toBe(100)
  })

  it('follows the queue itself where nothing is filed ahead', async () => {
    newestActivity = 200; checkpoint = 200
    queue = [swap(200, 5)]
    signers.set('200:2', address)
    expect(await mark()).toBeLessThan(200)
    settledBefore = stamp(20)
    await drainAccountSwapActivityQueue(client)
    expect(await mark()).toBe(200)
  })
})

describe('a hook swap\'s Broadcast actor', () => {
  const who = `0x${'ab'.repeat(32)}`

  // The read is split every 5,000 swaps, and both halves can hold a swap of one block.
  it('is found for every swap of a batch, the ones at the ends of its blocks and of each read included', async () => {
    const at = (i: number) => ({ block: 100 + Math.floor(i / 3), event: 7 + (i % 3) })
    queue = Array.from({ length: 5_002 }, (_, i) => swap(at(i).block, 5, null, at(i).event))
    actors = queue.map(r => ({ block_height: r.block_height, event_index: r.event_index, swapper: who }))
    settledBefore = stamp(20)
    expect(await drainAccountSwapActivityQueue(client, { batchSize: 6_000 })).toBe(5_002)
    expect(actorReads).toHaveLength(2)
    expect(new Set(written.map(r => `${r.block_height}:${r.event_index}`)).size).toBe(5_002)
  })

  it('bounds swap_actor by the blocks asked for, each named once', async () => {
    queue = [swap(100, 5, null, 7), swap(100, 5, null, 9), swap(104, 5, null, 7)]
    settledBefore = stamp(20)
    await drainAccountSwapActivityQueue(client)
    expect(actorReads).toHaveLength(1)
    expect(actorReads[0]).toContain('(e.block_height, e.event_index) IN ((100,7),(100,9),(104,7))')
    expect(actorReads[0]).toContain('a.block_height IN (100,104)')
  })
})

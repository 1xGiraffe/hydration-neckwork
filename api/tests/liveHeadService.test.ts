import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ServerResponse } from 'node:http'
let poolGeneration = 0
vi.mock('../src/services/pendingHeadService.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/pendingHeadService.ts')>(),
  mempoolGeneration: () => poolGeneration,
  pendingBestHeight: () => 0,
}))
let filed = 0
const filedListeners = new Set<() => void>()
let liveCheckpoint = 0
let offers = 0
vi.mock('../src/db/accountSwapQueue.ts', () => ({
  publishLiveCheckpoint: (block: number) => { liveCheckpoint = block; offers++ },
  swapsFiledHead: () => filed,
  onSwapsFiled: (listener: () => void) => { filedListeners.add(listener); return () => { filedListeners.delete(listener) } },
}))
const file = (block: number) => { filed = block; for (const listener of filedListeners) listener() }

import type { ClickHouseClient } from '../src/db/client.ts'
import {
  MAX_LIVE_STREAMS,
  MAX_LIVE_STREAMS_PER_CLIENT,
  addLiveHeadClient,
  initLiveHeadService,
  liveHeadClientCount,
  liveHeadStreamAvailable,
  poolPushDue,
  removeLiveHeadClient,
  sseHeadFrame,
  stopLiveHeadService,
} from '../src/services/liveHeadService.ts'

function fakeClient(): { res: ServerResponse; written: string[]; ended: boolean } {
  const out = { written: [] as string[], ended: false, res: null as unknown as ServerResponse }
  out.res = {
    write: (chunk: string) => { out.written.push(chunk); return true },
    end: () => { out.ended = true },
  } as unknown as ServerResponse
  return out
}

afterEach(() => stopLiveHeadService())

describe('sseHeadFrame', () => {
  it('emits a named event carrying every watermark as JSON', () => {
    // `head` is the raw-ingestion checkpoint (explorer feeds), `main` the
    // price indexer's newest block (preis candles / indexer status), `best`
    // the newest unfinalized block the pending layer can show, `pool` the
    // transaction-pool generation (mempool rows change between blocks),
    // `price` the explorer's price generation (price-bearing pages), `filed` the
    // newest final block whose swaps are filed (account and tag pages).
    expect(sseHeadFrame(13487500, 13487498, 13487507, 42, 1759500000123, 13487499)).toBe('event: head\ndata: {"head":13487500,"main":13487498,"best":13487507,"pool":42,"price":1759500000123,"filed":13487499}\n\n')
    expect(sseHeadFrame(13487500, 13487498)).toBe('event: head\ndata: {"head":13487500,"main":13487498,"best":0,"pool":0,"price":0,"filed":0}\n\n')
  })
})

// A block-handoff (best-height advance) is latency-critical and always pushes.
// But the pool generation bumps on every sweep whose membership changed, which a
// mempool flood can drive at the 100ms sweep rate — and each push fans a frame out
// to EVERY connected client. So a pool-only change is rate-limited: one attacker
// churning the pool must not turn into N clients × 10 refetches/second.
describe('poolPushDue', () => {
  it('lets a pool-only push through once the minimum interval has elapsed', () => {
    // 500ms since the last push: still throttled.
    expect(poolPushDue(1_000_000, 999_500, 1_000)).toBe(false)
    // Exactly the interval, and beyond it: due.
    expect(poolPushDue(1_000_000, 999_000, 1_000)).toBe(true)
    expect(poolPushDue(1_000_000, 998_500, 1_000)).toBe(true)
    // A shorter interval clears the same gap sooner.
    expect(poolPushDue(1_000_000, 999_500, 500)).toBe(true)
  })

  it('always fires on the very first pool change', () => {
    expect(poolPushDue(1_000_000, 0, 1_000)).toBe(true)
  })
})

describe('live head client registry', () => {
  it('tracks connected clients and clears them on shutdown', () => {
    const a = fakeClient()
    const b = fakeClient()
    addLiveHeadClient(a.res, '192.0.2.1')
    addLiveHeadClient(b.res, '192.0.2.2')
    expect(liveHeadClientCount()).toBe(2)
    removeLiveHeadClient(a.res)
    expect(liveHeadClientCount()).toBe(1)
    stopLiveHeadService()
    expect(liveHeadClientCount()).toBe(0)
    expect(b.ended).toBe(true)
  })
})

describe('live stream caps', () => {
  it('admits a client up to its own cap, independently of other clients', () => {
    const held = Array.from({ length: MAX_LIVE_STREAMS_PER_CLIENT }, () => fakeClient())
    for (const c of held) expect(addLiveHeadClient(c.res, '192.0.2.1')).toBe(true)
    expect(liveHeadStreamAvailable('192.0.2.1')).toBe(false)
    expect(addLiveHeadClient(fakeClient().res, '192.0.2.1')).toBe(false)
    expect(liveHeadClientCount('192.0.2.1')).toBe(MAX_LIVE_STREAMS_PER_CLIENT)
    // Another address is unaffected.
    expect(addLiveHeadClient(fakeClient().res, '192.0.2.2')).toBe(true)
    // A closed stream frees its slot for the same client.
    removeLiveHeadClient(held[0].res)
    expect(addLiveHeadClient(fakeClient().res, '192.0.2.1')).toBe(true)
  })

  it('releases a stream once however often its close is reported', () => {
    const a = fakeClient()
    const b = fakeClient()
    addLiveHeadClient(a.res, '192.0.2.1')
    addLiveHeadClient(b.res, '192.0.2.1')
    // Request close, response close and a response error can all fire for one stream.
    removeLiveHeadClient(a.res)
    removeLiveHeadClient(a.res)
    removeLiveHeadClient(a.res)
    expect(liveHeadClientCount('192.0.2.1')).toBe(1)
    expect(liveHeadClientCount()).toBe(1)
    // Re-adding a stream that is already counted does not count it twice.
    expect(addLiveHeadClient(b.res, '192.0.2.1')).toBe(true)
    expect(liveHeadClientCount('192.0.2.1')).toBe(1)
    removeLiveHeadClient(b.res)
    expect(liveHeadClientCount('192.0.2.1')).toBe(0)
  })

  it('refuses every client once the service holds its total cap', () => {
    const held = Array.from({ length: MAX_LIVE_STREAMS }, (_, i) => {
      const c = fakeClient()
      expect(addLiveHeadClient(c.res, `client-${Math.floor(i / MAX_LIVE_STREAMS_PER_CLIENT)}`)).toBe(true)
      return c
    })
    expect(liveHeadClientCount()).toBe(MAX_LIVE_STREAMS)
    expect(liveHeadStreamAvailable('198.51.100.7')).toBe(false)
    expect(addLiveHeadClient(fakeClient().res, '198.51.100.7')).toBe(false)
    removeLiveHeadClient(held[0].res)
    expect(addLiveHeadClient(fakeClient().res, '198.51.100.7')).toBe(true)
  })

  it('forgets every count on shutdown', () => {
    addLiveHeadClient(fakeClient().res, '192.0.2.1')
    stopLiveHeadService()
    expect(liveHeadClientCount('192.0.2.1')).toBe(0)
    expect(liveHeadStreamAvailable('192.0.2.1')).toBe(true)
  })
})

// Every head frame makes every open tab refetch its feeds, and some of those reads end at
// the chain node: looking more often may bring a frame sooner, never more of them.
describe('the head poller', () => {
  let row: { head: number; live: number; main: number }
  let reads: number
  let statements: string[]
  let settings: Record<string, unknown>[]
  const heads = (written: string[]) => written.filter(f => f.startsWith('event: head')).map(f => JSON.parse(f.split('data: ')[1]) as { head: number; main: number; pool: number; filed: number })
  beforeEach(() => {
    vi.useFakeTimers()
    row = { head: 100, live: 100, main: 90 }; reads = 0; poolGeneration = 0; statements = []; settings = []
    initLiveHeadService({ query: async ({ query, clickhouse_settings }: { query: string; clickhouse_settings: Record<string, unknown> }) => { reads++; statements.push(query); settings.push(clickhouse_settings); return { json: async () => [{ ...row }] } } } as unknown as ClickHouseClient)
  })
  afterEach(() => { stopLiveHeadService(); vi.useRealTimers() })

  it('sends one frame per head, within a tenth of a second of it', async () => {
    const tab = fakeClient()
    addLiveHeadClient(tab.res, '192.0.2.1')
    await vi.advanceTimersByTimeAsync(3_000)
    const settled = heads(tab.written).length
    expect(heads(tab.written).at(-1)?.head).toBe(100)
    // At every phase of the slower comparisons, not only where the two fall together.
    for (let head = 101; head <= 110; head++) {
      row = { head, live: head, main: 90 }
      await vi.advanceTimersByTimeAsync(100)
      expect(heads(tab.written).slice(settled).map(f => f.head)).toEqual(Array.from({ length: head - 100 }, (_, i) => 101 + i))
      expect(liveCheckpoint).toBe(head)
    }
    await vi.advanceTimersByTimeAsync(3_000)
    expect(heads(tab.written)).toHaveLength(settled + 10)
  })

  it('compares everything but the raw head four times a second', async () => {
    const tab = fakeClient()
    addLiveHeadClient(tab.res, '192.0.2.1')
    await vi.advanceTimersByTimeAsync(3_000)
    const [asked, offered, sent] = [reads, offers, tab.written.length]
    // The price indexer alone moves, on every tick.
    for (let i = 0; i < 100; i++) { row = { ...row, main: row.main + 1 }; await vi.advanceTimersByTimeAsync(100) }
    expect(reads - asked).toBe(100)
    expect(tab.written.length - sent).toBeGreaterThanOrEqual(39)
    expect(tab.written.length - sent).toBeLessThanOrEqual(41)
    // A block the swap filing still owes is offered again no more often either.
    expect(offers - offered).toBeGreaterThanOrEqual(39)
    expect(offers - offered).toBeLessThanOrEqual(41)
  })

  it('sends the price indexer\'s block with the raw one that follows it', async () => {
    const tab = fakeClient()
    addLiveHeadClient(tab.res, '192.0.2.1')
    await vi.advanceTimersByTimeAsync(3_000)
    // Straight after a comparison, so the next tick is not one.
    const main = 100_000
    for (let i = 0, sent = tab.written.length; i < 10 && tab.written.length === sent; i++) {
      row = { ...row, main }
      await vi.advanceTimersByTimeAsync(100)
    }
    const from = heads(tab.written).length
    row = { ...row, main: main + 1 }
    await vi.advanceTimersByTimeAsync(100)
    expect(heads(tab.written)).toHaveLength(from)
    row = { head: 1_000, live: 1_000, main: main + 1 }
    await vi.advanceTimersByTimeAsync(100)
    expect(heads(tab.written).slice(from).map(f => [f.head, f.main])).toEqual([[1_000, main + 1]])
  })

  // The statement log takes a share of these reads, under a name of their own and with
  // the share beside it, so what they cost can still be read from it.
  it('names its read and has a share of it logged', async () => {
    addLiveHeadClient(fakeClient().res, '192.0.2.1')
    await vi.advanceTimersByTimeAsync(100)
    expect(settings[0]).toMatchObject({ log_comment: 'live-head:poll', log_queries_probability: 0.4 })
  })

  // A repair writes checkpoints of its own, above blocks the live pipeline has not reached:
  // swaps are filed up to the live pipeline's block, never up to those.
  it('files swaps up to the live pipeline\'s own checkpoint', async () => {
    addLiveHeadClient(fakeClient().res, '192.0.2.1')
    row = { head: 120, live: 101, main: 90 }
    await vi.advanceTimersByTimeAsync(1_000)
    expect(liveCheckpoint).toBe(101)
    const poll = statements.find(q => /\bAS live\b/.test(q))!
    expect(poll).toMatch(/maxIf\(last_block, pipeline_id = 'raw-live'\) AS live/)
    expect(poll).toMatch(/max\(last_block\) AS head/)
  })

  it('does not push a churning pool more often for looking at the head more often', async () => {
    const tab = fakeClient()
    addLiveHeadClient(tab.res, '192.0.2.1')
    await vi.advanceTimersByTimeAsync(1_000)
    const before = tab.written.length
    for (let i = 0; i < 100; i++) { poolGeneration++; await vi.advanceTimersByTimeAsync(100) }
    // Ten seconds: one a second from the head poller and at most one from the pool's timer.
    expect(tab.written.length - before).toBeLessThanOrEqual(20)
    const pools = heads(tab.written).map(f => f.pool)
    expect(pools).toEqual([...pools].sort((a, b) => a - b))
  })

  it('sends a filed block at once, without a read and never above the head it pushed', async () => {
    const tab = fakeClient()
    addLiveHeadClient(tab.res, '192.0.2.1')
    await vi.advanceTimersByTimeAsync(1_000)
    const base = heads(tab.written).at(-1)!.head
    row = { head: base + 2, live: base + 2, main: 90 }
    await vi.advanceTimersByTimeAsync(250)
    let from = heads(tab.written).length, asked = reads
    file(base + 1)
    file(base + 2)
    expect(reads).toBe(asked)
    expect(heads(tab.written).slice(from).map(f => [f.head, f.filed])).toEqual([[base + 2, base + 1], [base + 2, base + 2]])
    // Filed before its head was pushed: both go out in the head's own frame.
    from = heads(tab.written).length
    file(base + 3)
    expect(heads(tab.written)).toHaveLength(from)
    row = { head: base + 3, live: base + 3, main: 90 }
    await vi.advanceTimersByTimeAsync(3_000)
    expect(heads(tab.written).slice(from).map(f => [f.head, f.filed])).toEqual([[base + 3, base + 3]])
    // A connecting tab is told as well, and nobody listens once the last one left.
    const late = fakeClient()
    addLiveHeadClient(late.res, '192.0.2.2')
    expect(heads(late.written)[0]!.filed).toBe(base + 3)
    removeLiveHeadClient(tab.res)
    removeLiveHeadClient(late.res)
    expect(filedListeners.size).toBe(0)
  })

  it('reads nothing while nobody listens', async () => {
    const tab = fakeClient()
    addLiveHeadClient(tab.res, '192.0.2.1')
    await vi.advanceTimersByTimeAsync(1_000)
    removeLiveHeadClient(tab.res)
    const before = reads
    await vi.advanceTimersByTimeAsync(5_000)
    expect(reads).toBe(before)
  })
})

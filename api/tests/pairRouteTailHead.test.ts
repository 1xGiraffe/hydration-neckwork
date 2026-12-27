import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetCacheForTests } from '../src/services/cache.ts'
import {
  lastClosedBucketStart, priceAndSettledHead, pricePipelineHead, publishRouteTailHead, queryRouteCandles, resetRouteTailForTests, settledHead, settledRouteHead, tailInputsAt, type TailInputs,
} from '../src/services/pairPriceSource.ts'

// The route-priced live tail is keyed on the raw head, not on a timer: it is
// rebuilt once per head a request reaches, shared by every concurrent request, and
// never rebuilt while the head stands still — so a candle is route-priced up to a
// new block as soon as anyone asks after it lands, at today's cost.

let rawHead = 100
let headReads = 0
const client = {
  query: vi.fn(async ({ query }: { query: string }) => {
    if (query.includes('raw_ingestion_state')) { headReads++; return { json: async () => [{ h: rawHead }] } }
    if (query.includes('AS settled_time')) return { json: async () => [{ settled_time: '1791020594' }] }
    if (query.includes('AS b, toUnixTimestamp(block_timestamp) AS t')) return { json: async () => [{ b: '15338000', t: '1791020600' }] }
    throw new Error(`unexpected query: ${query}`)
  }),
} as never

const tail = (head: number): TailInputs => ({ inputs: {} as never, from: head - 10, head })

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(1_791_020_000_000)
  resetCacheForTests()
  resetRouteTailForTests()
  rawHead = 100
  headReads = 0
})
afterEach(() => { vi.useRealTimers() })

/** Lets the one-second head probe expire. */
const nextProbe = () => vi.setSystemTime(Date.now() + 1_100)

describe('route tail keyed on the head', () => {
  it('builds once per head and reuses it however long the head stands still', async () => {
    const build = vi.fn(async (h: number) => tail(h))
    expect((await tailInputsAt(client, 0, build))?.head).toBe(100)
    // Far past the old 6 s TTL: the head did not move, so nothing is rebuilt.
    vi.setSystemTime(Date.now() + 60_000)
    expect((await tailInputsAt(client, 0, build))?.head).toBe(100)
    expect(build).toHaveBeenCalledTimes(1)
    expect(headReads).toBe(2)
  })

  it('rebuilds as soon as the head moves, without waiting out a TTL', async () => {
    const build = vi.fn(async (h: number) => tail(h))
    await tailInputsAt(client, 0, build)
    rawHead = 103
    nextProbe()
    expect((await tailInputsAt(client, 0, build))?.head).toBe(103)
    expect(build.mock.calls.map(c => c[0])).toEqual([100, 103])
  })

  it('shares one build among concurrent requests for a head (single flight)', async () => {
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const build = vi.fn(async (h: number) => { await gate; return tail(h) })
    const all = Promise.all([tailInputsAt(client, 0, build), tailInputsAt(client, 0, build), tailInputsAt(client, 0, build)])
    await Promise.resolve()
    release()
    expect((await all).map(t => t?.head)).toEqual([100, 100, 100])
    expect(build).toHaveBeenCalledTimes(1)
  })

  it('reaches a pushed head before the probe sees it, and a caller\'s floor', async () => {
    const build = vi.fn(async (h: number) => tail(h))
    await tailInputsAt(client, 0, build)
    // The SSE poller publishes the head it is about to push; the probe is still cached at 100.
    publishRouteTailHead(105)
    expect((await tailInputsAt(client, 0, build))?.head).toBe(105)
    // A caller that has seen a newer block does not wait out the cached probe either.
    rawHead = 107
    expect((await tailInputsAt(client, 107, build))?.head).toBe(107)
    expect(build.mock.calls.map(c => c[0])).toEqual([100, 105, 107])
  })

  it('claims no block the raw pipeline has not written, and is rebuilt once it has', async () => {
    const build = vi.fn(async (h: number) => tail(h))
    // The caller's block comes from the price pipeline, three ahead.
    expect((await tailInputsAt(client, 103, build))?.head).toBe(100)
    rawHead = 103
    expect((await tailInputsAt(client, 103, build))?.head).toBe(103)
  })

  it('serves a newer build to a request keyed on an older head', async () => {
    const build = vi.fn(async (h: number) => tail(h))
    publishRouteTailHead(110)
    await tailInputsAt(client, 0, build)
    expect((await tailInputsAt(client, 90, build))?.head).toBe(110)
    expect(build).toHaveBeenCalledTimes(1)
  })

  it('serves the last good tail when a rebuild fails', async () => {
    const build = vi.fn(async (h: number) => { if (h > 100) throw new Error('boom'); return tail(h) })
    await tailInputsAt(client, 0, build)
    rawHead = 101
    nextProbe()
    expect((await tailInputsAt(client, 0, build))?.head).toBe(100)
    // ...but not to a caller that calls block 101 settled: its closed candle would lack it.
    await expect(tailInputsAt(client, 0, build, 101)).rejects.toThrow('boom')
  })

  it('is taken before the stored rows, so a fold landing in between leaves no gap', async () => {
    const order: string[] = []
    const reads = { query: vi.fn(async ({ query }: { query: string }) => {
      order.push(/-- pair-route:([\w-]+)/.exec(query)?.[1] ?? 'head')
      const t = Math.floor(Date.now() / 1000)
      return { json: async () => (query.includes('raw_ingestion_state') ? [{ h: 100 }] : query.includes('pair-route:folded') ? [{ h: t - (t % 3_600), b: 90, t: t - 60, maxb: 100 }] : []) }
    }) } as never
    const now = Date.now()
    await queryRouteCandles(reads, { baseId: 0, quoteId: 10, startTime: new Date(now - 600_000), endTime: new Date(now), interval: '5min' })
    expect(order).toEqual(['head', 'folded', 'tail-bounds', 'candles', 'coverage'])
  })

  it('folds the pair beside the stored rows once the shared inputs are there', async () => {
    const now = Date.now(), t = Math.floor(now / 1000)
    const order: string[] = []
    let answerSeed!: () => void
    const seeded = new Promise<void>(r => { answerSeed = r })
    const reads = { query: vi.fn(async ({ query }: { query: string }) => {
      const name = /-- pair-route:([\w-]+)/.exec(query)?.[1] ?? 'head'
      order.push(name)
      if (name === 'tail-seed') await seeded
      return { json: async () => (name === 'head' ? [{ h: 100 }] : []) }
    }) } as never
    const inputs = {
      hour: t - (t % 3_600), blocks: [], changes: [], priced: [], usd: new Map(), fees: {}, decimals: () => 12, reservePairs: new Set(), computedAt: '', graphs: new Map(),
    } as never
    await tailInputsAt(reads, 0, async h => { order.push('inputs'); return { inputs, from: h - 10, head: h } })
    const read = queryRouteCandles(reads, { baseId: 0, quoteId: 10, startTime: new Date(now - 600_000), endTime: new Date(now), interval: '5min' })
    // The seed is never answered here, so the other two are not waiting for it.
    await vi.waitFor(() => expect(order).toHaveLength(5))
    expect(order.slice(0, 2)).toEqual(['head', 'inputs'])
    expect(order.slice(2).sort()).toEqual(['candles', 'coverage', 'tail-seed'])
    answerSeed()
    await read
  })

  it('fails a cold build rather than inventing a tail', async () => {
    await expect(tailInputsAt(client, 0, async () => { throw new Error('boom') })).rejects.toThrow('boom')
  })
})

describe('closed buckets by the finalized head', () => {
  it('the last closed bucket is the newest one that ENDED at or before the head block', () => {
    const t = Date.parse('2026-08-17T11:59:30Z') / 1000
    expect(lastClosedBucketStart(t, 300)).toBe(Date.parse('2026-08-17T11:50:00Z') / 1000)
    // A head block exactly on the boundary belongs to the next bucket: the one before it is whole.
    expect(lastClosedBucketStart(Date.parse('2026-08-17T12:00:00Z') / 1000, 300)).toBe(Date.parse('2026-08-17T11:55:00Z') / 1000)
    // The Monday-anchored weekly grid.
    expect(lastClosedBucketStart(Date.parse('2026-08-17T00:00:30Z') / 1000, 604_800, 345_600)).toBe(Date.parse('2026-08-10T00:00:00Z') / 1000)
  })

  it('settles on the older of the two heads', async () => {
    const price = { block: 103, time: 1_791_020_600 }
    expect(await settledHead(client, price)).toEqual({ block: 100, time: 1_791_020_594 })
    rawHead = 104
    nextProbe()
    expect(await settledHead(client, price)).toBe(price)
  })

  it('probes the two heads side by side', async () => {
    const asked: string[] = []
    let answer = () => {}
    const answered = new Promise<void>(resolve => { answer = resolve })
    const both = {
      query: async ({ query }: { query: string }) => {
        const raw = query.includes('raw_ingestion_state')
        asked.push(raw ? 'raw' : 'price')
        if (asked.length === 2) answer()
        // Neither is answered before both are asked.
        await answered
        return { json: async () => raw ? [{ h: 103 }] : [{ b: 103, t: 1_791_020_600 }] }
      },
    }
    expect(await priceAndSettledHead(both as never)).toEqual({ head: { block: 103, time: 1_791_020_600 }, settled: { block: 103, time: 1_791_020_600 } })
    expect(asked.sort()).toEqual(['price', 'raw'])
  })

  it('settles nothing while no raw checkpoint is known', async () => {
    rawHead = 0
    expect(await settledHead(client, { block: 103, time: 1_791_020_600 })).toEqual({ block: 0, time: 0 })
  })

  describe('for route prices', () => {
    const H = 1_791_018_000 // 13:00, seven hours into the fold's history
    const hour = (n: number, b: number, t: number, maxb: number) => ({ h: H + n * 3_600, b, t, maxb })
    const settledBy = (hours: unknown[], head: { block: number; time: number }) => {
      resetCacheForTests()
      resetRouteTailForTests()
      publishRouteTailHead(head.block)
      vi.setSystemTime((head.time + 40) * 1_000)
      return settledRouteHead({ query: async () => ({ json: async () => hours }) } as never, head)
    }
    const whole = hour(-1, 1_600, H - 6, 1_600)

    it('leaves the head alone while the fold, or the tail behind it, reaches it', async () => {
      const head = { block: 1_900, time: H + 1_800 }
      expect(await settledBy([whole, hour(0, 1_800, H + 1_200, 1_900)], head)).toBe(head)
      // The new hour is not folded yet: the tail starts at the end of the last one.
      expect(await settledBy([whole, hour(0, 0, 0, 1_900)], head)).toBe(head)
      expect(await settledBy([whole, hour(0, 1_950, H + 2_100, 1_950)], head)).toBe(head)
    })

    it('holds back to the fold once the tail no longer reaches it, in blocks or in time', async () => {
      const at = H + 1_200
      expect(await settledBy([whole, hour(0, 1_800, at, 2_700)], { block: 2_700, time: H + 3_000 })).toEqual({ block: 1_800, time: at })
      expect(await settledBy([whole, hour(0, 1_800, at, 2_200)], { block: 2_200, time: at + 3_600 })).toEqual({ block: 1_800, time: at })
      expect(await settledBy([whole, hour(0, 0, 0, 2_600)], { block: 2_600, time: H + 3_000 })).toEqual({ block: 1_600, time: H })
    })

    it('holds back to an hour the fold skipped, however far it is past it', async () => {
      const hours = [whole, hour(0, 0, 0, 2_200), hour(1, 2_800, H + 7_194, 2_800), hour(2, 2_900, H + 7_800, 2_950)]
      expect(await settledBy(hours, { block: 2_950, time: H + 8_100 })).toEqual({ block: 1_600, time: H })
    })

    it('waits for nothing where the fold has written nothing at all', async () => {
      const head = { block: 1_900, time: H + 1_800 }
      expect(await settledBy([], head)).toBe(head)
      expect(await settledBy([hour(0, 0, 0, 1_900)], head)).toBe(head)
    })
  })

  it('reads the price pipeline head as numbers', async () => {
    expect(await pricePipelineHead(client)).toEqual({ block: 15_338_000, time: 1_791_020_600 })
  })
})

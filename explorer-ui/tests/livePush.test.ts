import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { FILED_PUSH_KEYS, FINAL_PUSH_KEYS, LIVE_MS, LIVE_PUSH_KEYS, POOL_PUSH_KEYS, POOL_PUSH_THROTTLE_MS, PRICE_PUSH_KEYS, createPoolThrottle, parseHeadEvent, pushedKeys } from '../src/live'
import { pendingRefetchMs } from '../src/hooks/useExplorerData'

describe('parseHeadEvent', () => {
  it('accepts a frame when either height watermark advances', () => {
    expect(parseHeadEvent('{"head":13487500,"best":13487507,"pool":3}', { head: 13487499, best: 13487507, pool: 3 }))
      .toEqual({ head: 13487500, best: 13487507, pool: 3 })
    // a new unfinalized best block alone must refetch the feeds too
    expect(parseHeadEvent('{"head":13487500,"best":13487508,"pool":3}', { head: 13487500, best: 13487507, pool: 3 }))
      .toEqual({ head: 13487500, best: 13487508, pool: 3 })
  })

  it('accepts a frame when only the pool generation CHANGES — up or down (api restarts reset it)', () => {
    expect(parseHeadEvent('{"head":13487500,"best":13487507,"pool":4}', { head: 13487500, best: 13487507, pool: 3 }))
      .toEqual({ head: 13487500, best: 13487507, pool: 4 })
    expect(parseHeadEvent('{"head":13487500,"best":13487507,"pool":0}', { head: 13487500, best: 13487507, pool: 3 }))
      .toEqual({ head: 13487500, best: 13487507, pool: 0 })
  })

  it('ignores a replayed or regressed frame — reconnects must not refetch-storm', () => {
    expect(parseHeadEvent('{"head":13487500,"best":13487507,"pool":3}', { head: 13487500, best: 13487507, pool: 3 })).toBeNull()
    expect(parseHeadEvent('{"head":13487499,"best":13487506,"pool":3}', { head: 13487500, best: 13487507, pool: 3 })).toBeNull()
  })

  // The price generation is an opaque id: a change either way is a new frame,
  // a frame from an older api without it keeps the previous one.
  it('accepts a frame when only the price generation changes, and keeps it across frames without one', () => {
    expect(parseHeadEvent('{"head":13487500,"best":13487507,"pool":3,"price":1759500000124}', { head: 13487500, best: 13487507, pool: 3, price: 1759500000123 }))
      .toEqual({ head: 13487500, best: 13487507, pool: 3, price: 1759500000124 })
    expect(parseHeadEvent('{"head":13487500,"best":13487507,"pool":3,"price":1759500000123}', { head: 13487500, best: 13487507, pool: 3, price: 1759500000123 }))
      .toBeNull()
    expect(parseHeadEvent('{"head":13487501,"best":13487507,"pool":3}', { head: 13487500, best: 13487507, pool: 3, price: 1759500000123 }))
      .toEqual({ head: 13487501, best: 13487507, pool: 3, price: 1759500000123 })
    // 0 is "no generation yet", never a generation.
    expect(parseHeadEvent('{"head":13487500,"best":13487507,"pool":3,"price":0}', { head: 13487500, best: 13487507, pool: 3 }))
      .toBeNull()
  })

  it('accepts a frame when only the filed head advances, and says nothing of one the api does not send', () => {
    const prev = { head: 100, best: 107, pool: 3, filed: 99 }
    expect(parseHeadEvent('{"head":100,"best":107,"pool":3,"filed":100}', prev)).toEqual({ head: 100, best: 107, pool: 3, filed: 100 })
    for (const filed of [0, 98, 99]) expect(parseHeadEvent(`{"head":100,"best":107,"pool":3,"filed":${filed}}`, prev)).toBeNull()
    expect(parseHeadEvent('{"head":101,"best":107,"pool":3,"filed":0}', prev)?.filed).toBe(99)
    expect(parseHeadEvent('{"head":101,"best":107,"pool":3}', prev)).toEqual({ head: 101, best: 107, pool: 3 })
  })

  it('tolerates frames without best/pool (older api) and malformed data', () => {
    expect(parseHeadEvent('{"head":13487500}', { head: 13487499, best: 0, pool: 0 })).toEqual({ head: 13487500, best: 0, pool: 0 })
    expect(parseHeadEvent('{"head":13487500,"best":13487507}', { head: 13487499, best: 13487507, pool: 5 }))
      .toEqual({ head: 13487500, best: 13487507, pool: 5 })
    expect(parseHeadEvent('not json', { head: 0, best: 0, pool: 0 })).toBeNull()
    expect(parseHeadEvent('{"head":"soon"}', { head: 0, best: 0, pool: 0 })).toBeNull()
  })
})

// A detail page served from the pending layer keeps refetching until the
// finalized row replaces it — then stops.
describe('pendingRefetchMs', () => {
  it('polls only while the response says unfinalized', () => {
    expect(pendingRefetchMs({ finalized: false })).toBe(2500)
    expect(pendingRefetchMs({ finalized: true })).toBe(false)
    expect(pendingRefetchMs({})).toBe(false)
    expect(pendingRefetchMs(undefined)).toBe(false)
  })
})

// The push channel invalidates exactly the global live feeds. Each pushed key
// must actually be a feed hook's queryKey prefix in useExplorerData.ts — a
// renamed key would silently drop that feed back to interval-only freshness.
describe('LIVE_PUSH_KEYS', () => {
  it('every pushed key exists as a query key prefix in the data hooks', () => {
    const hooks = readFileSync(new URL('../src/hooks/useExplorerData.ts', import.meta.url), 'utf8')
    for (const key of LIVE_PUSH_KEYS) {
      // Match the ARRAY LITERAL rather than how it is assigned: a feed whose
      // key is chosen by a ternary (the viewer-scoped variants) still starts
      // with the pushed key, which is what react-query's prefix invalidation
      // matches on.
      expect(hooks, `queryKey prefix '${key}' missing from useExplorerData.ts`)
        .toMatch(new RegExp(`\\['${key}'[,\\]]`))
    }
  })

  it('covers the five global feeds', () => {
    expect([...LIVE_PUSH_KEYS]).toEqual(['stats', 'blocks', 'extrinsics', 'events', 'activity'])
  })

  // Pool-only frames arrive many times per block, so they must refetch only the
  // feeds that merge transaction-pool rows — and each of those must still be a
  // real query key, or that feed silently stops following the pool.
  // Price pushes refetch the price-bearing reads, each of which must be a real
  // query key prefix, or that page silently stops following the price.
  it('price pushes cover the price-bearing reads, and each is a real query key', () => {
    expect([...PRICE_PUSH_KEYS]).toEqual(['asset', 'assets', 'holders', 'address', 'oracles'])
    const hooks = readFileSync(new URL('../src/hooks/useExplorerData.ts', import.meta.url), 'utf8')
      + readFileSync(new URL('../src/api/oracles.ts', import.meta.url), 'utf8')
    for (const key of PRICE_PUSH_KEYS) expect(hooks, `queryKey prefix '${key}' missing`).toMatch(new RegExp(`\\['${key}'[,\\]]`))
  })

  it('finalized-head pushes cover one asset\'s and one pool\'s activity, each a real query key', () => {
    expect([...FINAL_PUSH_KEYS]).toEqual(['asset-activity', 'pool-activity'])
    const hooks = readFileSync(new URL('../src/hooks/useExplorerData.ts', import.meta.url), 'utf8')
    for (const key of FINAL_PUSH_KEYS) expect(hooks, `queryKey prefix '${key}' missing`).toMatch(new RegExp(`\\['${key}'[,\\]]`))
  })

  it('filed-head pushes cover an account\'s and a tag\'s detail, each a real query key', () => {
    expect([...FILED_PUSH_KEYS]).toEqual(['address', 'tag'])
    const hooks = readFileSync(new URL('../src/hooks/useExplorerData.ts', import.meta.url), 'utf8')
    for (const key of FILED_PUSH_KEYS) expect(hooks, `queryKey prefix '${key}' missing`).toMatch(new RegExp(`\\['${key}'[,\\]]`))
  })

  it('a push names every key once, however many watermarks moved', () => {
    expect(pushedKeys({ head: 1, poolOnly: false, feedsIdle: true, filed: true })).toEqual(['address', 'tag'])
    expect(pushedKeys({ head: 1, poolOnly: true })).toEqual([...POOL_PUSH_KEYS])
    const all = pushedKeys({ head: 1, poolOnly: false, prices: true, finalized: true, filed: true })
    expect(all).toEqual([...LIVE_PUSH_KEYS, ...PRICE_PUSH_KEYS, ...FINAL_PUSH_KEYS, 'tag'])
  })

  it('pool pushes cover exactly the pool-carrying feeds, and each is a live key', () => {
    expect([...POOL_PUSH_KEYS]).toEqual(['extrinsics', 'events', 'activity'])
    for (const key of POOL_PUSH_KEYS) expect([...LIVE_PUSH_KEYS]).toContain(key)
  })
})

// Narrowing WHICH feeds a pool frame refetches (above) bounds the blast radius;
// this bounds the RATE. The generation rides in `liveHeadTag`, so every pool
// frame is a distinct cache key and a full feed rebuild: measured on /activity,
// 19 refetches in 15 s against 7-8 blocks. The window is the lever, so the
// arithmetic is pinned here rather than left to inspection.
describe('createPoolThrottle', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('is half a block — pending rows still surface between blocks', () => {
    expect(POOL_PUSH_THROTTLE_MS).toBe(Math.round(LIVE_MS / 2))
    expect(POOL_PUSH_THROTTLE_MS).toBeLessThan(LIVE_MS)
  })

  it('dispatches the first frame at once, so a mempool row is never delayed', () => {
    const seen: number[] = []
    createPoolThrottle(h => seen.push(h), 1000).push(10)
    expect(seen).toEqual([10])
  })

  it('collapses a burst into one trailing dispatch carrying the newest head', () => {
    const seen: number[] = []
    const t = createPoolThrottle(h => seen.push(h), 1000)
    t.push(10)
    for (const h of [11, 12, 13]) t.push(h)
    expect(seen).toEqual([10])          // still inside the window
    vi.advanceTimersByTime(1000)
    expect(seen).toEqual([10, 13])      // newest, not each
  })

  it('caps a continuous stream at one dispatch per window', () => {
    const seen: number[] = []
    const t = createPoolThrottle(h => seen.push(h), 1000)
    // A frame every 100ms for 5s: 50 frames, and without the re-arm on flush
    // each post-flush frame would be a fresh leading edge.
    for (let i = 1; i <= 50; i++) { t.push(i); vi.advanceTimersByTime(100) }
    expect(seen.length).toBeLessThanOrEqual(6)
    expect(seen[0]).toBe(1)
  })

  it('stays quiet when nothing collapsed into the window', () => {
    const seen: number[] = []
    const t = createPoolThrottle(h => seen.push(h), 1000)
    t.push(10)
    vi.advanceTimersByTime(5000)
    expect(seen).toEqual([10])          // no phantom trailing dispatch
  })

  it('reset drops a collapsed frame — a block refetch subsumes it', () => {
    const seen: number[] = []
    const t = createPoolThrottle(h => seen.push(h), 1000)
    t.push(10)
    t.push(11)
    t.reset()
    vi.advanceTimersByTime(5000)
    expect(seen).toEqual([10])
    t.push(12)                          // and the gate is usable again after
    expect(seen).toEqual([10, 12])
  })
})


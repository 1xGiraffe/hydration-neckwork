import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cachedSwr, cacheRefresh, peekCached, resetCacheForTests } from '../src/services/cache.ts'
import {
  ACTIVITY_WINDOW_WARM_AGE_MS,
  ACTIVITY_WINDOW_WARM_IDLE_MS,
  ACTIVITY_WINDOW_WARM_MAX,
  ACTIVITY_WINDOW_WARM_RETRY_MS,
  ACTIVITY_WINDOW_WARM_TICK_MS,
  activityWindowsDue,
  noteActivityWindowRead,
  resetActivityWindowWarmupForTests,
  startActivityWindowWarmup,
} from '../src/services/activityWindowWarmup.ts'
import { activityWindowWarmed } from '../src/services/explorerService.ts'
import { withLogComment, withQueryLogComment } from '../src/db/client.ts'
import { asBackground, createLimiter, currentRequestLimiter, inQueryLane } from '../src/db/admission.ts'

const explorerService = readFileSync(new URL('../src/services/explorerService.ts', import.meta.url), 'utf8')

// The live UI window's own lifetimes (explorerService: LIVE_CACHE_MS and
// ACTIVITY_LIVE_STALE_MS), read from the source so the arithmetic below follows them.
const constant = (name: string): number => {
  const m = explorerService.match(new RegExp(`const ${name} = ([\\d_]+)\\b`))
  if (!m) throw new Error(`${name} not found`)
  return Number(m[1].replace(/_/g, ''))
}
const FRESH = constant('LIVE_CACHE_MS')
const STALE = constant('ACTIVITY_LIVE_STALE_MS')
// The slowest window build measured on the live stack while contended.
const SLOW_BUILD_MS = 9_000

const T0 = Date.parse('2026-12-09T09:00:00Z')

// A live window the way activityWindow holds it: fresh for the feed TTL, served stale
// up to its stale budget, rebuilt by whoever reads it after that.
function liveWindow(name: string, buildMs = 1_000) {
  const key = `test:activity-window:${name}:ui`
  const built: number[] = []
  let running = 0
  let peak = 0
  let failing = false
  const build = async () => {
    running++
    peak = Math.max(peak, running)
    try {
      await new Promise(r => setTimeout(r, buildMs))
      if (failing) throw new Error('ClickHouse unavailable')
      built.push(Date.now())
      return { builtAt: Date.now() }
    } finally {
      running--
    }
  }
  return {
    key,
    built,
    peak: () => peak,
    fail: (on: boolean) => { failing = on },
    // A read under fake timers: a blocking miss only settles as the clock moves.
    read: async () => {
      noteActivityWindowRead(key, FRESH, () => cacheRefresh(key, FRESH, STALE, build))
      let done = false
      const value = cachedSwr(key, FRESH, STALE, build).finally(() => { done = true })
      value.catch(() => {})
      while (!done) await vi.advanceTimersByTimeAsync(100)
      return value
    },
    held: () => peekCached<{ builtAt: number }>(key),
  }
}

describe('the live activity window is kept warm while it is being read', () => {
  let stop: (() => void) | null = null
  beforeEach(() => {
    vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    resetCacheForTests()
    resetActivityWindowWarmupForTests()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    stop?.()
    stop = null
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  // The fault: a reader arriving after a quiet minute finds the window expired and
  // waits for the whole multi-source build (3-6 s, 9 s contended).
  it('leaves an unread window to expire without the warm-up (the reproduced fault)', async () => {
    const w = liveWindow('fault')
    await w.read()
    await vi.advanceTimersByTimeAsync(STALE + 1_000)
    expect(w.held()).toBeUndefined()
  })

  it('serves a reader returning after a quiet stretch a window no older than the warm age plus one build', async () => {
    const w = liveWindow('quiet', SLOW_BUILD_MS)
    await w.read()
    stop = startActivityWindowWarmup()
    for (const quiet of [61_000, 2 * 60_000, 5 * 60_000 + 7_000, ACTIVITY_WINDOW_WARM_IDLE_MS - 1_000]) {
      await vi.advanceTimersByTimeAsync(quiet)
      const held = w.held()
      expect(held, `after ${quiet} ms`).toBeDefined()
      expect(Date.now() - held!.builtAt).toBeLessThanOrEqual(ACTIVITY_WINDOW_WARM_AGE_MS + ACTIVITY_WINDOW_WARM_TICK_MS + SLOW_BUILD_MS)
      // That reader is served at once and is a fresh read: the next quiet stretch starts here.
      await w.read()
    }
  })

  it('rebuilds about once per warm age, never two builds at once, and stops once nobody reads', async () => {
    const w = liveWindow('cadence')
    await w.read()
    stop = startActivityWindowWarmup()
    await vi.advanceTimersByTimeAsync(ACTIVITY_WINDOW_WARM_IDLE_MS)
    const active = w.built.length
    // The cost bound: one build per warm age at most (plus the reader's own).
    expect(active).toBeLessThanOrEqual(ACTIVITY_WINDOW_WARM_IDLE_MS / ACTIVITY_WINDOW_WARM_AGE_MS + 1)
    expect(active).toBeGreaterThanOrEqual(ACTIVITY_WINDOW_WARM_IDLE_MS / (ACTIVITY_WINDOW_WARM_AGE_MS + ACTIVITY_WINDOW_WARM_TICK_MS + 1_000))
    expect(w.peak()).toBe(1)
    // Past the idle window the warm-up lets go of it: no more builds, the entry ages out.
    await vi.advanceTimersByTimeAsync(30 * 60_000)
    expect(w.built.length - active).toBeLessThanOrEqual(1)
    expect(w.held()).toBeUndefined()
    expect(activityWindowsDue()).toEqual([])
  })

  it('does not rebuild a window a reader keeps fresh', async () => {
    const w = liveWindow('watched')
    await w.read()
    stop = startActivityWindowWarmup()
    // Someone watching re-reads every head (~2 s); their own reads keep it young.
    for (let i = 0; i < 60; i++) {
      await vi.advanceTimersByTimeAsync(2_000)
      await w.read()
    }
    expect(activityWindowsDue()).toEqual([])
  })

  it('keeps only the most recently read windows', async () => {
    const windows = Array.from({ length: ACTIVITY_WINDOW_WARM_MAX + 2 }, (_, i) => liveWindow(`w${i}`))
    for (const w of windows) await w.read()
    await vi.advanceTimersByTimeAsync(ACTIVITY_WINDOW_WARM_AGE_MS + 1_000)
    const due = activityWindowsDue()
    expect(due).toHaveLength(ACTIVITY_WINDOW_WARM_MAX)
    expect(due).toEqual(windows.slice(2).map(w => w.key))
  })

  it('backs off a failing build instead of retrying it every tick', async () => {
    const w = liveWindow('failing')
    await w.read()
    w.fail(true)
    stop = startActivityWindowWarmup()
    const attemptsBefore = w.built.length
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    // Every attempt fails, so nothing is installed; the readers keep the held window
    // until its stale budget ends, then block on their own rebuild as before.
    expect(w.built.length).toBe(attemptsBefore)
    expect(console.warn).toHaveBeenCalled()
    const attempts = (console.warn as unknown as { mock: { calls: unknown[] } }).mock.calls.length
    expect(attempts).toBeLessThanOrEqual(5 * 60_000 / ACTIVITY_WINDOW_WARM_RETRY_MS + 1)
  })

  // The window must never expire between two warm rebuilds, or the warm-up stops
  // preventing the blocking miss it exists for.
  it('rebuilds well inside the window stale budget', () => {
    expect(ACTIVITY_WINDOW_WARM_AGE_MS + ACTIVITY_WINDOW_WARM_TICK_MS + SLOW_BUILD_MS).toBeLessThan(STALE)
    expect(ACTIVITY_WINDOW_WARM_AGE_MS).toBeGreaterThan(FRESH)
  })
})

describe('activityWindow registers its live UI window with the warm-up', () => {
  const branchStart = explorerService.indexOf('const load = async (key: string, depth: number)')
  const branch = explorerService.slice(branchStart, explorerService.indexOf('const want = offset + limit', branchStart))

  it('notes every shared UI read, refreshing through the same key, lifetimes and head generation, in the rebuild lane', () => {
    expect(branch).toMatch(/noteActivityWindowRead\(`\$\{key\}:ui`, LIVE_CACHE_MS, async \(\) => \{\s*const head = await indexedRawHead\(\)\s*return inQueryLane\(ACTIVITY_REBUILD_LANE, \(\) => cacheRefresh\(`\$\{key\}:ui`, LIVE_CACHE_MS, ACTIVITY_LIVE_STALE_MS, build, head\)\)\s*\}\)/)
  })

  // A forward-only reader keeps the head in its key and is never served a held window.
  it('never warms the forward-only read', () => {
    const forwardOnly = branch.slice(branch.indexOf('if (forwardOnly)'))
    expect(branch.indexOf('noteActivityWindowRead')).toBeGreaterThan(branch.indexOf('if (forwardOnly)'))
    expect(forwardOnly.split('\n')[0]).not.toContain('noteActivityWindowRead')
  })

  // The rebuild a new head starts behind a held window is not the reader's work: in
  // the request's scope its reads took the request slots ahead of the page's own.
  it('rebuilds behind a held window in its own lane, and admits only a cold miss', () => {
    expect(branch).toMatch(/if \(cacheFreshUntil\(`\$\{key\}:ui`\) != null\) \{\s*const head = await indexedRawHead\(\)\s*return inQueryLane\(ACTIVITY_REBUILD_LANE, \(\) => cachedSwr\(`\$\{key\}:ui`, LIVE_CACHE_MS, ACTIVITY_LIVE_STALE_MS, build, head\)\)\s*\}\s*return cachedSwr\(`\$\{key\}:ui`, LIVE_CACHE_MS, ACTIVITY_LIVE_STALE_MS, build, await indexedRawHead\(\)\)/)
    expect(explorerService).toMatch(/const ACTIVITY_REBUILD_LANE = createLimiter\(2, /)
  })

  // One viewer's tagged accounts are part of the key; that window is theirs alone. Only
  // the merged feed and the UNFILTERED trade family are warmed: the exact-walk tabs
  // cost several times a merged build.
  it('warms only the merged feed and the unfiltered trade family, never a viewer\'s window', () => {
    expect(branch).toMatch(/if \(activityWindowWarmed\(type, filters\)\) \{\s*noteActivityWindowRead\(/)
    const tagged = { viewerTagged: new Set(['0xabc']) }
    expect(activityWindowWarmed('all', {})).toBe(true)
    expect(activityWindowWarmed('all', { min: 10, unit: 'usd' })).toBe(true)
    expect(activityWindowWarmed('all', tagged)).toBe(false)
    expect(activityWindowWarmed('trade', { unit: 'usd' })).toBe(true)
    expect(activityWindowWarmed('trade', { unit: 'usd', min: 10 })).toBe(false)
    expect(activityWindowWarmed('trade', { unit: 'usd', token: '5' })).toBe(false)
    expect(activityWindowWarmed('trade', tagged)).toBe(false)
    for (const type of ['transfer', 'liquidity', 'mm', 'xcm']) expect(activityWindowWarmed(type, {})).toBe(false)
  })
})

describe('a scope tags the reads it starts', () => {
  it('sets log_comment on reads inside the scope, unless the read names its own', () => {
    const plain = { query: 'SELECT 1' }
    expect(withLogComment(plain)).toBe(plain)
    const tagged = withQueryLogComment('activity:window-warmup', () => withLogComment<{ query: string; clickhouse_settings?: object }>({ query: 'SELECT 1' }))
    expect(tagged.clickhouse_settings).toEqual({ log_comment: 'activity:window-warmup' })
    const own = withQueryLogComment('activity:window-warmup', () =>
      withLogComment({ query: 'SELECT 1', clickhouse_settings: { log_comment: 'explicit' } }))
    expect(own.clickhouse_settings).toEqual({ log_comment: 'explicit' })
    const commented = withQueryLogComment('activity:window-warmup', () =>
      withLogComment<{ query: string; query_params: object; clickhouse_settings?: object }>({ query: '-- own:tag\nSELECT {x:UInt8}', query_params: { x: 1 } }))
    expect(commented.clickhouse_settings).toEqual({ log_comment: 'own:tag' })
  })
})

describe('a query lane', () => {
  it('gives the reads started inside it the lane\'s slots, inside or outside a request', () => {
    const lane = createLimiter(2, 1_000, 10)
    expect(currentRequestLimiter()).toBeUndefined()
    expect(inQueryLane(lane, () => currentRequestLimiter())).toBe(lane)
    expect(asBackground(() => inQueryLane(lane, () => currentRequestLimiter()))).toBe(lane)
    expect(inQueryLane(lane, () => asBackground(() => currentRequestLimiter()))).toBeUndefined()
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

describe('cached', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.useRealTimers()
  })

  it('shares concurrent cache misses for the same key', async () => {
    const { cached } = await import('../src/services/cache.ts')
    const load = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 1))
      return { ok: true }
    })

    const [a, b] = await Promise.all([
      cached('same', 1000, load),
      cached('same', 1000, load),
    ])

    expect(a).toBe(b)
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('expires stale entries before returning a cached value', async () => {
    vi.useFakeTimers()
    const { cached } = await import('../src/services/cache.ts')
    const load = vi.fn()
      .mockResolvedValueOnce('first')
      .mockResolvedValueOnce('second')

    await expect(cached('ttl', 1000, load)).resolves.toBe('first')
    vi.advanceTimersByTime(1001)
    await expect(cached('ttl', 1000, load)).resolves.toBe('second')

    expect(load).toHaveBeenCalledTimes(2)
  })

  it('evicts the least recently used entry when the cache is full', async () => {
    vi.stubEnv('API_CACHE_MAX_ENTRIES', '2')
    const { cached } = await import('../src/services/cache.ts')
    const load = vi.fn(async (value: string) => value)

    await cached('a', 1000, () => load('a1'))
    await cached('b', 1000, () => load('b1'))
    await cached('a', 1000, () => load('a2'))
    await cached('c', 1000, () => load('c1'))

    await expect(cached('a', 1000, () => load('a3'))).resolves.toBe('a1')
    await expect(cached('b', 1000, () => load('b2'))).resolves.toBe('b2')
    expect(load.mock.calls.map(([value]) => value)).toEqual(['a1', 'b1', 'c1', 'b2'])
  })

  it('evicts plain entries before a stale-while-revalidate model, however recently used', async () => {
    vi.stubEnv('API_CACHE_MAX_ENTRIES', '3')
    const { cached, cachedSwr } = await import('../src/services/cache.ts')
    const model = vi.fn(async () => 'model')
    await cachedSwr('model', 60_000, 600_000, model)
    for (let i = 0; i < 20; i++) await cached(`search:${i}`, 10_000, async () => i)
    await expect(cachedSwr('model', 60_000, 600_000, model)).resolves.toBe('model')
    expect(model).toHaveBeenCalledTimes(1)
    await expect(cached('search:19', 10_000, async () => -1)).resolves.toBe(19)
  })

  it('serves stale data while sharing one background refresh', async () => {
    vi.useFakeTimers()
    const { cachedSwr } = await import('../src/services/cache.ts')
    let finishRefresh!: (value: string) => void
    const refresh = new Promise<string>(resolve => { finishRefresh = resolve })
    const load = vi.fn()
      .mockResolvedValueOnce('first')
      .mockReturnValueOnce(refresh)

    await expect(cachedSwr('swr', 100, 1000, load)).resolves.toBe('first')
    vi.advanceTimersByTime(101)
    await expect(cachedSwr('swr', 100, 1000, load)).resolves.toBe('first')
    await expect(cachedSwr('swr', 100, 1000, load)).resolves.toBe('first')
    expect(load).toHaveBeenCalledTimes(2)

    finishRefresh('second')
    await refresh
    await Promise.resolve()
    await expect(cachedSwr('swr', 100, 1000, load)).resolves.toBe('second')
  })

  // The stale reader already has its answer, so the refresh it starts is no part of
  // its request: it must take slots from the revalidation lane, never from the
  // request lane whose live reads would otherwise queue behind a whole rebuild.
  it('runs a stale refresh on the revalidation lane, outside the request lane', async () => {
    vi.useFakeTimers()
    const { cachedSwr, revalidationLane } = await import('../src/services/cache.ts')
    const { createLimiter, currentRequestLimiter, inQueryLane } = await import('../src/db/admission.ts')
    const requestLane = createLimiter(7, 10_000, 400)
    const lanes: unknown[] = []
    const load = vi.fn(async () => { lanes.push(currentRequestLimiter()); return lanes.length })
    await inQueryLane(requestLane, () => cachedSwr('swr-lane', 100, 1000, load))
    vi.advanceTimersByTime(101)
    await expect(inQueryLane(requestLane, () => cachedSwr('swr-lane', 100, 1000, load))).resolves.toBe(1)
    await Promise.resolve(); await Promise.resolve()
    expect(lanes).toEqual([requestLane, revalidationLane])
  })

  // A failing background refresh keeps the stale value, but must say so: silently it
  // left the /hdx dashboard's empty warm-up result in place for hours.
  it('logs a failed background refresh and keeps serving the stale value', async () => {
    vi.useFakeTimers()
    const { cachedSwr } = await import('../src/services/cache.ts')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const load = vi.fn().mockResolvedValueOnce('first').mockRejectedValueOnce(new Error('timeout'))
    await expect(cachedSwr('swr-fail', 100, 1000, load)).resolves.toBe('first')
    vi.advanceTimersByTime(101)
    await expect(cachedSwr('swr-fail', 100, 1000, load)).resolves.toBe('first')
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('swr-fail'), 'timeout')
    warn.mockRestore()
  })

  // A newer generation supersedes the entry: the stale value is served once while it
  // recomputes (how the /hdx dashboard heals after a build that ran before its chain
  // snapshot existed).
  it('recomputes once when the generation advances', async () => {
    const { cachedSwr } = await import('../src/services/cache.ts')
    const load = vi.fn().mockResolvedValueOnce('no-snapshot').mockResolvedValueOnce('with-snapshot')
    await expect(cachedSwr('swr-gen', 60_000, 600_000, load, 0)).resolves.toBe('no-snapshot')
    await expect(cachedSwr('swr-gen', 60_000, 600_000, load, 1)).resolves.toBe('no-snapshot')
    await Promise.resolve(); await Promise.resolve()
    await expect(cachedSwr('swr-gen', 60_000, 600_000, load, 1)).resolves.toBe('with-snapshot')
    expect(load).toHaveBeenCalledTimes(2)
  })

  // Every lookup addressed by block coordinates or a hash can be asked for
  // something the finalized index does not hold YET (raw-live trails the chain
  // by 35-65s). Storing that answer is what made a fresh /swap link 404 for a
  // full minute after its rows had landed.
  it('never stores a negative answer, so a miss re-asks instead of expiring', async () => {
    const { cachedFound } = await import('../src/services/cache.ts')
    const load = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 1 })
      .mockResolvedValueOnce({ id: 2 })

    await expect(cachedFound('miss', 60_000, load)).resolves.toBeNull()
    await expect(cachedFound('miss', 60_000, load)).resolves.toEqual({ id: 1 })
    // The hit caches normally — a third call inside the TTL must not re-read.
    await expect(cachedFound('miss', 60_000, load)).resolves.toEqual({ id: 1 })
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('treats an empty list as negative too (an activity lookup answers with rows)', async () => {
    const { cachedFound } = await import('../src/services/cache.ts')
    const load = vi.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ row: 1 }])

    await expect(cachedFound('rows', 60_000, load)).resolves.toEqual([])
    await expect(cachedFound('rows', 60_000, load)).resolves.toEqual([{ row: 1 }])
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('still collapses concurrent misses onto one read', async () => {
    const { cachedFound } = await import('../src/services/cache.ts')
    const load = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 1))
      return null
    })

    await Promise.all([cachedFound('single-flight', 1000, load), cachedFound('single-flight', 1000, load)])
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('rejects invalid cache lifetimes', async () => {
    const { cached, cachedSwr } = await import('../src/services/cache.ts')
    const load = vi.fn(async () => 'value')

    await expect(cached('negative', -1, load)).rejects.toThrow(RangeError)
    await expect(cached('infinite', Number.POSITIVE_INFINITY, load)).rejects.toThrow(RangeError)
    await expect(cachedSwr('reversed', 1000, 100, load)).rejects.toThrow(/staleMs/)
    expect(load).not.toHaveBeenCalled()
  })
})

// A live feed's window is head-keyed so it can never silently stop gaining rows.
// Doing that with the head in the KEY means a new block leaves nothing to serve,
// so the next reader blocks on the whole rebuild. Passing the head as the entry's
// GENERATION keeps the same guarantee — a new head still forces the rebuild, and
// it is noticed on the next read rather than when a TTL happens to lapse — while
// the reader is served the previous head's value instead of waiting for it.
describe('cachedSwr generation', () => {
  beforeEach(() => { vi.resetModules() })

  it('serves the superseded value and rebuilds it in the background', async () => {
    const { cachedSwr } = await import('../src/services/cache.ts')
    let built = 0
    const build = async (): Promise<string> => {
      built += 1
      await new Promise(resolve => setTimeout(resolve, 5))
      return `head-${built}`
    }

    expect(await cachedSwr('k', 60_000, 60_000, build, 100)).toBe('head-1')

    // A new head supersedes the entry: the reader is NOT blocked on the rebuild.
    const started = Date.now()
    expect(await cachedSwr('k', 60_000, 60_000, build, 101)).toBe('head-1')
    expect(Date.now() - started).toBeLessThan(5)

    // …but the rebuild was started, and the next reader sees the new head's value.
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(built).toBe(2)
    expect(await cachedSwr('k', 60_000, 60_000, build, 101)).toBe('head-2')
  })

  it('blocks only when there is nothing to serve at all', async () => {
    const { cached } = await import('../src/services/cache.ts')
    let built = 0
    const build = async (): Promise<string> => { built += 1; return `v${built}` }

    // The head-in-the-key shape: a new head is a new key, so there is no previous
    // value to serve and the reader pays the build. This is what a forward-only
    // reader must keep — a page incomplete when read loses rows permanently.
    expect(await cached('w:h1', 60_000, build)).toBe('v1')
    expect(await cached('w:h2', 60_000, build)).toBe('v2')
    expect(built).toBe(2)
  })
})

// A sweep installs a value it computed fresh while a reader's load of the same key is
// still running. That load began before the install — it may have read the very state the
// installed value replaces — so when it resolves it answers its own caller but must not
// overwrite the installed value.
describe('cacheInstall vs an in-flight load', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>(r => { resolve = r })
    return { promise, resolve }
  }

  it('discards a load that started before the install and finished after it', async () => {
    const { cachedSwr, cacheInstall, peekCached } = await import('../src/services/cache.ts')
    const gate = deferred<string>()
    const reader = cachedSwr('k', 60_000, 600_000, () => gate.promise, 1)
    cacheInstall('k', 'installed', 600_000, 60_000, 1)
    gate.resolve('old-read')
    // The reader still gets its own answer …
    await expect(reader).resolves.toBe('old-read')
    // … but the key keeps the installed value.
    expect(peekCached('k')).toBe('installed')
  })

  it('does the same for a plain cached() load and a held cachedFound() load', async () => {
    const { cached, cachedFound, cacheInstall, peekCached } = await import('../src/services/cache.ts')
    const a = deferred<number>()
    const b = deferred<number>()
    const p1 = cached('a', 60_000, () => a.promise)
    const p2 = cachedFound('b', 60_000, () => b.promise)
    cacheInstall('a', 2, 60_000)
    cacheInstall('b', 2, 60_000)
    a.resolve(1)
    b.resolve(1)
    expect(await p1).toBe(1)
    expect(await p2).toBe(1)
    expect(peekCached('a')).toBe(2)
    expect(peekCached('b')).toBe(2)
  })

  it('writes a load that started after the install, and one with no install at all', async () => {
    const { cacheInstall, cacheRefresh, peekCached } = await import('../src/services/cache.ts')
    const first = deferred<string>()
    const before = cacheRefresh('k', 60_000, 600_000, () => first.promise)
    cacheInstall('k', 'installed', 600_000, 60_000)
    first.resolve('stale')
    await before
    expect(peekCached('k')).toBe('installed')
    // The epoch does not outlive the load it guarded against: a later refresh lands.
    await cacheRefresh('k', 60_000, 600_000, async () => 'newer')
    expect(peekCached('k')).toBe('newer')
    // An install with nothing in flight leaves the next load free to land too.
    cacheInstall('j', 'installed', 600_000, 60_000)
    await cacheRefresh('j', 60_000, 600_000, async () => 'later')
    expect(peekCached('j')).toBe('later')
  })
})

describe('cache counters', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('names a family by its plain-word segments only, never an id, block or address', async () => {
    const { cacheKeyFamily } = await import('../src/services/cache.ts')
    expect(cacheKeyFamily('explorer:activity:h123:trade')).toBe('explorer:activity')
    expect(cacheKeyFamily('pair-volume:tail:h15808342')).toBe('pair-volume:tail')
    expect(cacheKeyFamily('pub:prices-pair:222:10:usd')).toBe('pub:prices-pair')
    expect(cacheKeyFamily('acct:7KQx9pZ2Hy:balances')).toBe('acct')
    expect(cacheKeyFamily('h15808342:x')).toBe('?')
    expect(cacheKeyFamily('0xabc:x')).toBe('?')
  })

  it('counts hits, joins, misses, stale serves and failed loads per family', async () => {
    vi.useFakeTimers()
    const { cached, cachedSwr, cacheStats } = await import('../src/services/cache.ts')
    let release!: () => void
    const slow = new Promise<number>(resolve => { release = () => resolve(1) })
    const first = cached('fam:one:1', 1_000, () => slow)
    const joined = cached('fam:one:1', 1_000, () => slow)
    release()
    await Promise.all([first, joined])
    await cached('fam:one:1', 1_000, async () => 2)
    await cachedSwr('fam:swr', 1_000, 10_000, async () => 1)
    vi.advanceTimersByTime(2_000)
    await cachedSwr('fam:swr', 1_000, 10_000, async () => 2)
    await expect(cached('fam:bad', 1_000, async () => { throw new Error('boom') })).rejects.toThrow('boom')
    const { families } = cacheStats()
    expect(families['fam:one']).toEqual({ hit: 1, stale: 0, join: 1, miss: 1, error: 0 })
    expect(families['fam:swr']).toMatchObject({ miss: 1, stale: 1 })
    expect(families['fam:bad']).toEqual({ hit: 0, stale: 0, join: 0, miss: 1, error: 1 })
  })
})

describe('cache byte budget', () => {
  beforeEach(() => { vi.resetModules() })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.useRealTimers()
  })

  it('estimates a value roughly in proportion to its contents', async () => {
    const { approxBytes } = await import('../src/services/cache.ts')
    const row = (i: number) => ({ accountId: `0x${String(i).padStart(64, '0')}`, value: i * 1.5, label: 'holder', flags: [true, false] })
    const small = Array.from({ length: 1_000 }, (_, i) => row(i))
    const large = Array.from({ length: 10_000 }, (_, i) => row(i))
    const ratio = approxBytes(large) / approxBytes(small)
    expect(ratio).toBeGreaterThan(9)
    expect(ratio).toBeLessThan(11)
    // A long string is about its length; a Map is measured through its members.
    expect(approxBytes('x'.repeat(1_000_000))).toBeGreaterThanOrEqual(1_000_000)
    const map = new Map(large.map(r => [r.accountId, r]))
    expect(approxBytes(map)).toBeGreaterThan(approxBytes(large) / 2)
  })

  it('measures a huge or cyclic value in bounded time', async () => {
    const { approxBytes } = await import('../src/services/cache.ts')
    const nested = Array.from({ length: 2_000 }, () => Array.from({ length: 500 }, (_, i) => ({ i, s: 'abc' })))
    const cyclic: Record<string, unknown> = { name: 'loop' }
    cyclic.self = cyclic
    const started = performance.now()
    expect(approxBytes(nested)).toBeGreaterThan(2_000 * 500 * 8)
    expect(Number.isFinite(approxBytes(cyclic))).toBe(true)
    expect(performance.now() - started).toBeLessThan(200)
  })

  it('evicts the least recently used entries once the stored size passes the budget', async () => {
    vi.stubEnv('API_CACHE_MAX_BYTES', '10000')
    const { cached, cacheStats } = await import('../src/services/cache.ts')
    const load = vi.fn(async (value: string) => value.repeat(4_000))
    await cached('a', 60_000, () => load('a'))
    await cached('b', 60_000, () => load('b'))
    // Reading `a` makes `b` the least recently used.
    await cached('a', 60_000, () => load('a'))
    await cached('c', 60_000, () => load('c'))
    expect(cacheStats().entries).toBe(2)
    expect(cacheStats().bytes).toBeLessThanOrEqual(10_000)
    await cached('a', 60_000, () => load('a'))
    await cached('b', 60_000, () => load('b'))
    expect(load.mock.calls.map(([value]) => value)).toEqual(['a', 'b', 'c', 'b'])
  })

  it('keeps a single entry larger than the whole budget rather than recomputing it per read', async () => {
    vi.stubEnv('API_CACHE_MAX_BYTES', '1000')
    const { cached, cacheStats } = await import('../src/services/cache.ts')
    const load = vi.fn(async () => 'z'.repeat(5_000))
    await cached('small', 60_000, async () => 'tiny')
    await cached('huge', 60_000, load)
    await cached('huge', 60_000, load)
    expect(load).toHaveBeenCalledTimes(1)
    expect(cacheStats().entries).toBe(1)
  })

  it('counts a rewritten key once and forgets removed entries', async () => {
    vi.useFakeTimers()
    const { cached, cacheInstall, cacheStats } = await import('../src/services/cache.ts')
    await cached('k', 1_000, async () => 'v'.repeat(1_000))
    const once = cacheStats().bytes
    cacheInstall('k', 'v'.repeat(1_000), 1_000)
    cacheInstall('k', 'v'.repeat(1_000), 1_000)
    expect(cacheStats().bytes).toBe(once)
    vi.advanceTimersByTime(1_001)
    await cached('k', 1_000, async () => 'w')
    expect(cacheStats().bytes).toBeLessThan(once)
    expect(cacheStats().entries).toBe(1)
  })
})

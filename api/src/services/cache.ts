import { asBackground, createLimiter, inQueryLane, type Limiter } from '../db/admission.ts'

// The query lane every stale-while-revalidate refresh runs on (cachedSwr): a few
// slots of the process's pooled sockets, apart from the request lane, so a burst of
// stale keys (a client paging an unwarmed directory sort) rebuilds in the
// background at a bounded rate rather than filling the slots live requests wait on.
const envInt = (name: string, def: number): number => {
  const v = Number(process.env[name])
  return Number.isInteger(v) && v > 0 ? v : def
}
export const revalidationLane: Limiter = createLimiter(envInt('SWR_REVALIDATE_SLOTS', 3), envInt('SWR_REVALIDATE_WAIT_MS', 120_000), envInt('SWR_REVALIDATE_QUEUE', 4_000))
// Statements waiting on the lane past which a new refresh is not started at all.
const REVALIDATION_QUEUE_MAX = envInt('SWR_REVALIDATE_QUEUE_SKIP', 1_000)

// Single-flight TTL cache.
//
// This is the core mechanism that keeps ClickHouse load O(1) in the number of
// connected clients for the live Explorer feeds: N browsers polling the same
// endpoint inside a TTL window collapse to a single DB query. Concurrent misses
// for the same key share one in-flight promise (no thundering herd), and the
// resolved value is served for `ttlMs`.
interface Entry<T> { value: T; expiresAt: number; freshUntil?: number; lastAccessedAt: number; generation?: number; bytes: number }

const store = new Map<string, Entry<unknown>>()
const inflight = new Map<string, Promise<unknown>>()
// Per-key write epochs (cacheInstall). Every load takes the sequence's value when it
// starts; an install raises its key's epoch past every load already running, so a load
// that started before the install and resolves after it is returned to its caller but
// never written over the installed value. Recorded only while a load is in flight on the
// key (no other load can predate the install), and dropped when that load settles.
let writeSequence = 0
const installEpochs = new Map<string, number>()
let accessSequence = 0
const maxEntries = (() => {
  const parsed = Number(process.env.API_CACHE_MAX_ENTRIES?.trim() || '5000')
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 5000
})()
// The store is bounded by its approximate size as well as by its entry count: a
// few thousand entries of whole-directory pages or long histories could otherwise
// hold an unbounded share of the heap. Sizes are estimated once, when an entry is
// written (approxBytes below), so a hit pays nothing for the bound.
const DEFAULT_MAX_BYTES = 256 * 1024 * 1024
const maxBytes = (() => {
  const parsed = Number(process.env.API_CACHE_MAX_BYTES?.trim() || String(DEFAULT_MAX_BYTES))
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_BYTES
})()
let storedBytes = 0
// The share of the store held by stale-while-revalidate entries (see prune).
let swrBytes = 0
let swrEntries = 0

/* ---------------- hit/miss counters ---------------- */

// What every cache read did, counted per key FAMILY — the key's first one or two
// colon-separated segments while they are plain words (`explorer:activity`,
// `pair-volume:tail`), never a segment carrying an id, a block or an address, so
// the logged names stay a short, fixed vocabulary and nothing a key was built from
// reaches the log. `hit` is a value served inside its TTL (or fresh window), `stale`
// one served past its fresh window while it revalidates, `join` a reader that
// shared another's in-flight load, `miss` a load this read started, `error` a load
// that threw. Plain integer increments on paths that already do a Map lookup, so
// they cost nothing measurable; the totals since the last line are logged every
// API_CACHE_STATS_MS (default five minutes, 0 turns the line off).
type CacheOutcome = 'hit' | 'stale' | 'join' | 'miss' | 'error'
type FamilyCounts = Record<CacheOutcome, number>
const familyCounts = new Map<string, FamilyCounts>()
// Bound on distinct families kept per window; anything past it is counted as `other`.
const MAX_FAMILIES = 400
const FAMILY_SEGMENT = /^[a-z][a-z0-9-]{0,39}$/
const statsIntervalMs = (() => {
  const parsed = Number(process.env.API_CACHE_STATS_MS?.trim() || '300000')
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 300_000
})()
let statsTimer: ReturnType<typeof setInterval> | null = null
let statsWindowStart = Date.now()

/** The logged name of a key's family (see the counters above). */
export function cacheKeyFamily(key: string): string {
  const [first, second] = key.split(':', 3)
  const word = (s: string | undefined) => s != null && FAMILY_SEGMENT.test(s) && !/\d{3}/.test(s)
  if (!word(first)) return '?'
  return word(second) ? `${first}:${second}` : first!
}

function count(key: string, outcome: CacheOutcome): void {
  let family = cacheKeyFamily(key)
  let counts = familyCounts.get(family)
  if (!counts) {
    if (familyCounts.size >= MAX_FAMILIES) family = 'other'
    counts = familyCounts.get(family)
    if (!counts) familyCounts.set(family, counts = { hit: 0, stale: 0, join: 0, miss: 0, error: 0 })
  }
  counts[outcome] += 1
  if (statsTimer == null && statsIntervalMs > 0 && !process.env.VITEST) {
    statsTimer = setInterval(logCacheStats, statsIntervalMs)
    statsTimer.unref?.()
  }
}

/** The counters since the last stats line (or reset), per family, plus the store's size. */
export function cacheStats(): { sinceMs: number; entries: number; bytes: number; inflight: number; families: Record<string, FamilyCounts> } {
  return {
    sinceMs: Date.now() - statsWindowStart,
    entries: store.size,
    bytes: storedBytes,
    inflight: inflight.size,
    families: Object.fromEntries([...familyCounts].map(([family, counts]) => [family, { ...counts }])),
  }
}

// One line per window, busiest families first, then the window starts over — so a
// hit ratio is read straight off one line rather than differenced across two.
function logCacheStats(): void {
  const stats = cacheStats()
  familyCounts.clear()
  statsWindowStart = Date.now()
  const total = (c: FamilyCounts) => c.hit + c.stale + c.join + c.miss + c.error
  const families = Object.entries(stats.families).filter(([, c]) => total(c) > 0).sort((a, b) => total(b[1]) - total(a[1]))
  if (!families.length) return
  console.log(`[cache] stats ${JSON.stringify({ windowSec: Math.round(stats.sinceMs / 1000), entries: stats.entries, mib: Math.round(stats.bytes / 1048576), inflight: stats.inflight, families: Object.fromEntries(families) })}`)
}

function assertDuration(name: string, durationMs: number): void {
  if (!Number.isFinite(durationMs) || durationMs < 0) {
    throw new RangeError(`${name} must be a finite, non-negative duration`)
  }
}

function nextAccess(): number {
  accessSequence += 1
  return accessSequence
}

// Map insertion order IS access order: every hit and every write re-inserts its
// key, so the first entry is always the least recently used and eviction is a
// single `keys().next()` rather than a linear min-scan per evicted entry.
function touch(key: string, entry: Entry<unknown>): void {
  entry.lastAccessedAt = nextAccess()
  store.delete(key)
  store.set(key, entry)
}

// Every write and removal goes through these two, so storedBytes stays the sum of
// the stored entries' estimates.
function storeWrite(key: string, entry: Omit<Entry<unknown>, 'bytes'>): void {
  storeRemove(key)
  const bytes = key.length + approxBytes(entry.value)
  store.set(key, { ...entry, bytes })
  storedBytes += bytes
  if (entry.freshUntil != null) { swrBytes += bytes; swrEntries += 1 }
}

function storeRemove(key: string): void {
  const entry = store.get(key)
  if (!entry) return
  store.delete(key)
  storedBytes -= entry.bytes
  if (entry.freshUntil != null) { swrBytes -= entry.bytes; swrEntries -= 1 }
}

/* ---------------- size estimate ---------------- */

// An approximate retained size of a cached value, from a bounded walk: an array or
// object with many members is measured on an evenly spaced sample (a Map or Set on
// its first members) and extrapolated, and the walk's container budget is split
// among the members it samples, so it visits about SIZE_WALK_NODES containers at
// most and a large page costs about as much to measure as a small one. A shared
// reference is counted wherever it appears. The figure only has to rank and bound
// entries, not match the heap byte for byte.
const SIZE_SAMPLE = 16
const SIZE_WALK_NODES = 2_048
const NOMINAL_OBJECT_BYTES = 64

export function approxBytes(value: unknown): number {
  return sizeOf(value, SIZE_WALK_NODES)
}

function sizeOf(value: unknown, budget: number): number {
  switch (typeof value) {
    case 'string': return 16 + value.length
    case 'number': return 8
    case 'boolean': return 4
    case 'bigint': return 16
    case 'undefined': return 0
    case 'object': break
    default: return 16
  }
  if (value === null) return 0
  if (budget <= 0) return NOMINAL_OBJECT_BYTES
  const inner = budget - 1
  if (ArrayBuffer.isView(value)) return 64 + value.byteLength
  if (value instanceof ArrayBuffer) return 64 + value.byteLength
  if (value instanceof Date) return 48
  if (Array.isArray(value)) return 32 + 8 * value.length + sampled(value.length, i => sizeOf(value[i], inner / sampleCount(value.length)))
  if (value instanceof Map || value instanceof Set) {
    const n = value.size
    const share = inner / sampleCount(n)
    let total = 0
    let seen = 0
    // A Set's entries are [member, member]; only a Map's second half is a value.
    for (const [k, v] of value.entries()) {
      if (seen >= SIZE_SAMPLE) break
      total += sizeOf(k, share) + (value instanceof Map ? sizeOf(v, share) : 0)
      seen += 1
    }
    return 64 + 16 * n + (seen ? total * n / seen : 0)
  }
  const keys = Object.keys(value)
  const record = value as Record<string, unknown>
  return 32 + sampled(keys.length, i => 16 + keys[i]!.length + sizeOf(record[keys[i]!], inner / sampleCount(keys.length)))
}

function sampleCount(n: number): number {
  return Math.max(1, Math.min(n, SIZE_SAMPLE))
}

// The sum over n members, from at most SIZE_SAMPLE evenly spaced ones.
function sampled(n: number, sizeAt: (i: number) => number): number {
  if (n === 0) return 0
  const k = sampleCount(n)
  let total = 0
  for (let j = 0; j < k; j += 1) total += sizeAt(Math.floor(j * n / k))
  return total * n / k
}

// How often the expired-entry sweep is allowed to run. It is O(store.size), and
// running it on the tail of EVERY resolved miss cost a full pass over as many as
// API_CACHE_MAX_ENTRIES entries per miss — for entries that expire on their own
// schedule whether or not they are swept. The cap below is still enforced on
// every call, so the sweep's cadence bounds memory nowhere.
const SWEEP_INTERVAL_MS = 1_000
let lastSweepAt = 0

function overBudget(): boolean {
  return store.size > maxEntries || storedBytes > maxBytes
}

function prune(now: number): void {
  if (now - lastSweepAt >= SWEEP_INTERVAL_MS || overBudget()) {
    lastSweepAt = now
    for (const [key, entry] of store) {
      if (entry.expiresAt <= now) storeRemove(key)
    }
  }

  // Least recently used first, and plain TTL entries before stale-while-revalidate
  // ones: an SWR entry (freshUntil set) is a whole model a background pass or a
  // reader paid seconds of ClickHouse for, while a plain entry is one request's
  // answer, so a run of cheap unique keys must not push the models out. An SWR
  // entry goes only once no plain one is left. The entry just written (the newest)
  // is kept even when it alone exceeds the byte budget: dropping it would only
  // turn its key into a recompute per request.
  while (overBudget() && store.size > 1) {
    const victim = oldestPlainKey() ?? store.keys().next().value
    if (victim === undefined) return
    storeRemove(victim)
  }
}

// The least recently used entry without an SWR window, never the newest entry.
// Once SWR entries hold most of the budget, preferring plain entries would shrink
// the plain cache to nothing, so eviction is plain LRU again until they shrink.
function oldestPlainKey(): string | undefined {
  if (swrBytes > maxBytes * 0.75 || swrEntries > maxEntries * 0.75) return undefined
  let left = store.size - 1
  for (const [key, entry] of store) {
    if (left-- <= 0) return undefined
    if (entry.freshUntil == null) return key
  }
  return undefined
}

// `ttlOf`, when given, replaces `staleMs` with a lifetime the load decided (cachedFor).
function loadAndCache<T>(key: string, freshMs: number | undefined, staleMs: number, fn: () => Promise<T>, generation?: number, keepIf?: (value: T) => boolean, ttlOf?: () => number): Promise<T> {
  const startEpoch = writeSequence
  const pending = (async () => {
    try {
      let value: T
      try {
        value = await fn()
      } catch (error) {
        count(key, 'error')
        throw error
      }
      const resolvedAt = Date.now()
      // An install landed while this load ran: its value is the newer one (see installEpochs).
      const superseded = (installEpochs.get(key) ?? -1) > startEpoch
      if (!superseded && (keepIf == null || keepIf(value))) {
        storeWrite(key, {
          value,
          ...(freshMs == null ? {} : { freshUntil: resolvedAt + freshMs }),
          ...(generation == null ? {} : { generation }),
          expiresAt: resolvedAt + (ttlOf ? ttlOf() : staleMs),
          lastAccessedAt: nextAccess(),
        })
        prune(resolvedAt)
      }
      return value
    } finally {
      // At most one load per key is in flight (every caller checks first), so this
      // load's end is also the end of the epoch it alone could have violated.
      inflight.delete(key)
      installEpochs.delete(key)
    }
  })()
  inflight.set(key, pending)
  return pending
}

// Test-only: a fresh app under test must not see the previous test's entries.
export function resetCacheForTests(): void {
  store.clear()
  storedBytes = 0
  swrBytes = 0
  swrEntries = 0
  inflight.clear()
  installEpochs.clear()
  familyCounts.clear()
  writeSequence = 0
  lastSweepAt = 0
}

export async function cached<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
  assertDuration('ttlMs', ttlMs)
  const now = Date.now()
  const hit = store.get(key) as Entry<T> | undefined
  if (hit && hit.expiresAt > now) {
    touch(key, hit)
    count(key, 'hit')
    return hit.value
  }
  if (hit) storeRemove(key)

  const pending = inflight.get(key) as Promise<T> | undefined
  if (pending) {
    count(key, 'join')
    return pending
  }

  count(key, 'miss')
  return loadAndCache(key, undefined, ttlMs, fn)
}

/**
 * `cached`, with the lifetime decided by the load itself: `fn` returns the value and how
 * long it may be served. For a value whose staleness bound depends on what was read — a
 * scoped activity page holds longer once nothing under its key can still change
 * (scopedActivityPageTtlMs) — rather than on the key alone.
 */
export async function cachedFor<T>(key: string, fn: () => Promise<{ value: T; ttlMs: number }>): Promise<T> {
  const now = Date.now()
  const hit = store.get(key) as Entry<T> | undefined
  if (hit && hit.expiresAt > now) {
    touch(key, hit)
    count(key, 'hit')
    return hit.value
  }
  if (hit) storeRemove(key)

  const pending = inflight.get(key) as Promise<T> | undefined
  if (pending) {
    count(key, 'join')
    return pending
  }

  count(key, 'miss')
  let ttlMs = 0
  return loadAndCache(key, undefined, 0, async () => {
    const loaded = await fn()
    assertDuration('ttlMs', loaded.ttlMs)
    ttlMs = loaded.ttlMs
    return loaded.value
  }, undefined, undefined, () => ttlMs)
}

/**
 * `cached`, except a NEGATIVE answer is never stored.
 *
 * Every lookup addressed by block coordinates or an extrinsic hash can be asked
 * for something that exists on chain but has not reached ClickHouse yet:
 * `raw-live` follows the FINALIZED head (see `src/raw/flushPolicy.ts`), so a
 * just-made action is ~46s of finality plus under a second of indexing from
 * being readable (measured 2026-10-03; finality lands in bursts every ~8s).
 * Caching that miss makes the 404 outlive the wait — measured on
 * `/explorer/trade`, the rows landed 6s into
 * a probe and the endpoint kept answering 404 for the remaining 54s of its 60s
 * TTL, i.e. the cache, not finality, was most of what the user waited for.
 * A miss here is one primary-key point read, so re-running it beats serving a
 * "not found" that has already stopped being true.
 *
 * Negative means null/undefined or an empty array; `isFound` overrides that for
 * a payload whose emptiness lives in a field.
 */
export async function cachedFound<T>(key: string, ttlMs: number, fn: () => Promise<T>, isFound: (value: T) => boolean = isNonEmpty): Promise<T> {
  assertDuration('ttlMs', ttlMs)
  const now = Date.now()
  const hit = store.get(key) as Entry<T> | undefined
  if (hit && hit.expiresAt > now) {
    touch(key, hit)
    count(key, 'hit')
    return hit.value
  }
  if (hit) storeRemove(key)

  const pending = inflight.get(key) as Promise<T> | undefined
  if (pending) {
    count(key, 'join')
    return pending
  }

  count(key, 'miss')
  return loadAndCache(key, undefined, ttlMs, fn, undefined, isFound)
}

function isNonEmpty(value: unknown): boolean {
  if (value == null) return false
  return Array.isArray(value) ? value.length > 0 : true
}

// Stale-while-revalidate variant for results that are expensive to compute but
// tolerate minutes-old data (whole-directory rankings). Within `freshMs` it
// behaves like cached(); between `freshMs` and `staleMs` it returns the stale
// value IMMEDIATELY and refreshes once in the background (single-flight), so
// no request ever waits on the recompute except a truly cold first hit. A
// failed background refresh keeps serving the stale value until `staleMs`.
//
// `generation` names the data generation the value was computed against (for
// the account directory: the account-value generation, which advances every
// five minutes). When it advances the entry becomes STALE, not absent — the
// previous generation's value keeps being served while the new one computes.
// Putting the generation in the KEY instead would make the entry absent, which
// defeats stale-while-revalidate by construction: there is no previous value to
// find, so every generation change costs a cold, blocking recompute. Each
// cached value is one whole generation, so serving the previous one is
// internally consistent; it is never merged with the new one.
export async function cachedSwr<T>(key: string, freshMs: number, staleMs: number, fn: () => Promise<T>, generation?: number): Promise<T> {
  assertDuration('freshMs', freshMs)
  assertDuration('staleMs', staleMs)
  if (staleMs < freshMs) throw new RangeError('staleMs must be greater than or equal to freshMs')
  const now = Date.now()
  const hit = store.get(key) as Entry<T> | undefined
  if (hit && hit.expiresAt > now) {
    touch(key, hit)
    const superseded = generation != null && hit.generation !== generation
    const stale = superseded || (hit.freshUntil ?? hit.expiresAt) <= now
    count(key, stale ? 'stale' : 'hit')
    if (stale && !inflight.has(key) && revalidationLane.waiting < REVALIDATION_QUEUE_MAX) {
      // The reader already has its answer: the refresh belongs to no request, so it
      // runs on its own bounded query lane (asBackground drops the request's slots
      // and route) instead of queueing the request lane's reads behind a rebuild it
      // did not wait for. A lane already that far behind skips this refresh; the
      // stale value keeps serving and the next reader asks again.
      asBackground(() => inQueryLane(revalidationLane, () => loadAndCache(key, freshMs, staleMs, fn, generation))).catch(err => {
        // The stale entry stays valid until staleMs; say so, or a failing recompute
        // keeps serving an old value for hours with nothing in the log.
        console.warn(`[cache] background refresh of ${key} failed; serving the stale value`, err instanceof Error ? err.message : err)
      })
    }
    return hit.value
  }
  if (hit) storeRemove(key)

  const pending = inflight.get(key) as Promise<T> | undefined
  if (pending) {
    count(key, 'join')
    return pending
  }

  count(key, 'miss')
  return loadAndCache(key, freshMs, staleMs, fn, generation)
}

// Recompute a key now and install the result, for a background pass that OWNS
// the refresh of that key. Unlike cachedSwr it is never satisfied by the value
// it exists to replace, and unlike a bare call it shares cachedSwr's
// single-flight, so a prewarm pass and a reader's background revalidation of the
// same key collapse into one computation instead of racing.
export function cacheRefresh<T>(key: string, freshMs: number, staleMs: number, fn: () => Promise<T>, generation?: number): Promise<T> {
  assertDuration('freshMs', freshMs)
  assertDuration('staleMs', staleMs)
  if (staleMs < freshMs) throw new RangeError('staleMs must be greater than or equal to freshMs')
  const pending = inflight.get(key) as Promise<T> | undefined
  if (pending) return pending
  return loadAndCache(key, freshMs, staleMs, fn, generation)
}

// Install a value a background pass has just computed itself, replacing whatever the
// key held. For an owner that must bypass the cache to get a FRESH answer (a sweep
// recount that a key-stable entry would otherwise satisfy with the value it exists to
// replace) and then hand that answer to the readers of the same key. `freshMs` omitted
// stores a plain TTL entry (cached/cachedFound); given, a cachedSwr entry fresh for
// that long, carrying `generation`. A reader's load already in flight on the key keeps
// its single flight and still answers its own callers, but it started before this install
// and must not overwrite it when it resolves (installEpochs): it may have read the very
// state the installed value was computed to replace.
export function cacheInstall<T>(key: string, value: T, staleMs: number, freshMs?: number, generation?: number): void {
  assertDuration('staleMs', staleMs)
  if (freshMs != null) {
    assertDuration('freshMs', freshMs)
    if (staleMs < freshMs) throw new RangeError('staleMs must be greater than or equal to freshMs')
  }
  if (inflight.has(key)) installEpochs.set(key, ++writeSequence)
  const at = Date.now()
  storeWrite(key, {
    value,
    ...(freshMs == null ? {} : { freshUntil: at + freshMs }),
    ...(generation == null ? {} : { generation }),
    expiresAt: at + staleMs,
    lastAccessedAt: nextAccess(),
  })
  prune(at)
}

// Adopt an already-computed value — a page persisted to ClickHouse by an earlier
// process — as a key's STALE value. It is never treated as fresh, so the first
// reader serves it immediately and starts the refresh that replaces it, instead
// of blocking on a cold recompute. `load` runs only when the key holds nothing,
// so a warm cache pays nothing for it, and it may not outlive the freshness the
// persisted value already declares (`staleMs` is the remainder of that budget).
export async function seedStale<T>(key: string, load: () => Promise<{ value: T; staleMs: number } | null>): Promise<boolean> {
  if (occupied(key, Date.now())) return false
  const seed = await load()
  if (!seed || !Number.isFinite(seed.staleMs) || seed.staleMs <= 0) return false
  const at = Date.now()
  // Re-check: the load above is a round trip, and a reader may have filled the
  // key meanwhile. A live entry is never older than a persisted one.
  if (occupied(key, at)) return false
  storeWrite(key, { value: seed.value, freshUntil: at, expiresAt: at + seed.staleMs, lastAccessedAt: nextAccess() })
  prune(at)
  return true
}

// When the value under `key` stops being servable, or null when nothing is stored (an
// in-flight computation counts as landing now, since it is about to install one).
//
// For a background pass that owns a key: it decides whether an entry will still be there
// at the next cycle, so a pass on a short interval does not turn a long-lived entry into
// a re-read per cycle. Reading the cache's own expiry rather than keeping a second copy of
// it is what keeps the pass and the readers — whose stale-while-revalidate refreshes also
// move it — from disagreeing about how old the value is.
export function cacheExpiry(key: string): number | null {
  const now = Date.now()
  if (inflight.has(key)) return now
  const hit = store.get(key)
  return hit != null && hit.expiresAt > now ? hit.expiresAt : null
}

// When the value under `key` stops being FRESH: a stale-while-revalidate entry's fresh
// window, a plain entry's expiry. A value of another `generation` than the one given
// (superseded) and an in-flight computation count as due now; null when nothing is stored.
//
// For a background pass that keeps a key fresh on its TTL (dashboardWarmup.ts), so the
// key is rebuilt as its fresh window closes rather than by the next reader to arrive,
// who would otherwise be served whatever the stale window still holds.
export function cacheFreshUntil(key: string, generation?: number): number | null {
  const now = Date.now()
  if (inflight.has(key)) return now
  const hit = store.get(key)
  if (hit == null || hit.expiresAt <= now) return null
  if (generation != null && hit.generation !== generation) return now
  return hit.freshUntil ?? hit.expiresAt
}

function occupied(key: string, now: number): boolean {
  if (inflight.has(key)) return true
  const hit = store.get(key)
  return hit != null && hit.expiresAt > now
}

/**
 * The value a key holds right now (fresh or stale, not yet expired), without
 * loading, touching or refreshing it. For a page builder that reuses an
 * expensive per-row value only when someone already computed it.
 */
export function peekCached<T>(key: string): T | undefined {
  const hit = store.get(key) as Entry<T> | undefined
  return hit != null && hit.expiresAt > Date.now() ? hit.value : undefined
}

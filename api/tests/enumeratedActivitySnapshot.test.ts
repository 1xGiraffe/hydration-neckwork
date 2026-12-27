import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

import { enumeratedActivityKey } from '../src/services/explorerService.ts'

const explorerService = readFileSync(new URL('../src/services/explorerService.ts', import.meta.url), 'utf8')

const body = (name: string): string => {
  const at = explorerService.indexOf(name)
  expect(at, name).toBeGreaterThan(-1)
  // `\n}\n` rather than `\n}`: a nested object literal's closing brace is indented.
  const end = explorerService.indexOf('\n}\n', at)
  expect(end, name).toBeGreaterThan(at)
  return explorerService.slice(at, end)
}
const sites = (pattern: RegExp): number => (explorerService.match(pattern) ?? []).length

// The enumerated sources are read UNFILTERED and in full, which on the account holding
// 101k cross-chain rows is 6.2s of an 8.6s cold page — three quarters of it. One snapshot
// of that read supplies both halves of the exact plan: the per-block counts the total is
// summed from and the rows the page renders. Everything below protects that identity while
// the snapshot is held long enough to be worth warming.
describe('the enumerated activity snapshot is one shared read', () => {
  const accounts = ['0xaa', '0xbb']

  // The builders take no type argument, so which sources are read is the only thing a
  // type changes. Keying on the type instead of the source set read the same history twice
  // for `all` and `transfer` — 6.1% of activity requests — under two names.
  it('keys on the source set, so types reading the same sources share one entry', () => {
    expect(enumeratedActivityKey(accounts, 'all')).toBe(enumeratedActivityKey(accounts, 'transfer'))
    // `liquidity` reads the concentrated-liquidity acts on top of the reward claims `mm`
    // shares with it, so the two keys differ.
    expect(enumeratedActivityKey(accounts, 'liquidity')).not.toBe(enumeratedActivityKey(accounts, 'mm'))
    expect(enumeratedActivityKey(accounts, 'liquidity')).toContain(':rewards+v3:')

    // And the types whose source sets genuinely differ stay apart: the thirteen countable
    // types collapse to eleven entries and no further — `juicer` and `bil` are one source,
    // the strategy family's rows (`strategies`), and `liquidity` parts from `mm` by its
    // concentrated-liquidity acts. Any future type that silently joined one of these
    // groups would have to justify itself here.
    const countable = ['all', 'transfer', 'trade', 'liquidity', 'mm', 'xcm', 'vote', 'staking', 'otc', 'bond', 'juicer', 'bil', 'intent']
    expect(new Set(countable.map(type => enumeratedActivityKey(accounts, type))).size).toBe(11)
    expect(enumeratedActivityKey(accounts, 'juicer')).toBe(enumeratedActivityKey(accounts, 'bil'))
    expect(enumeratedActivityKey(accounts, 'all')).toContain(':otc+dcaFailures+rewards+staking+bonds+strategies+intents+xcswaps+votes+xcm+ntt+v3:')
  })

  // The account set is a set, not a list: two callers resolving the same related accounts
  // in a different order must not read the same history twice.
  it('is independent of account order and separates date bounds', () => {
    expect(enumeratedActivityKey(['0xbb', '0xaa'], 'all')).toBe(enumeratedActivityKey(accounts, 'all'))
    expect(enumeratedActivityKey(accounts, 'all', undefined, '2026-07-24'))
      .not.toBe(enumeratedActivityKey(accounts, 'all'))
  })

  // A filter must NOT be in the key. These rows are the suppression context every other
  // family's rows are judged against, so narrowing the read would let a filtered-out trade
  // stop owning its transfer legs; keying on the filter would also re-read the whole
  // history for every chip the user tries.
  it('never splits the entry per filter', () => {
    expect(body('export function enumeratedActivityKey')).not.toContain('filterKey')
    expect(sites(/explorer:exact-small:/g)).toBe(1)
  })

  // Both halves of the plan must be the same array. planExactActivity awaits the snapshot
  // once, counts it per block, and hands that same object to the page pass rather than
  // letting it read the sources again at a different depth.
  it('reads the snapshot once per plan and hands that array to the page', () => {
    // Read once, beside the plan's other independent reads.
    expect(sites(/enumeratedActivityRows\(accounts, /g)).toBe(1)
    expect(body('async function planExactActivity')).toContain('const [enumerated, withHsm, overBudget, potFilters] = await Promise.all([\n    enumeratedActivityRows(accounts, type, from, to),')
    expect(body('async function planExactActivity')).toContain('return {\n    arms,\n    enumerated,')
    // The page pass takes it from the plan; the located page is the only place it enters.
    expect(sites(/enumerated: plan\.enumerated/g)).toBe(1)
    // One read per enumerated source, all six out of the plan's array — a source the page
    // pass read for itself instead would be counted from one set and rendered from another.
    expect(body('async function collectAccountActivity')).toContain('const given = exact?.enumerated ?? await recent')
    expect(sites(/\bgiven \? (\[\.\.\.|\[)?given\.(otc|dcaFailures|rewards|staking|bonds|strategies|intents|xcswaps|votes|xcm|v3)\b/g)).toBe(11)
    // Only the snapshot loader may run the read for a plan, and both the cache load and the
    // background refresh go through the loader, which is what stamps the snapshot with the
    // generation it is installed under. The one other caller reads a page's own window of
    // recent blocks, which no plan or cache entry shares.
    expect(sites(/enumeratedActivityRowsUncached\(/g)).toBe(3)
    expect(body('async function recentAccountActivityPage')).toContain("enumeratedActivityRowsUncached(accounts, 'all', start.floor)")
    expect(body('async function readEnumeratedActivitySnapshot')).toContain('await enumeratedActivityRowsUncached(accounts, type, from, to)')
    expect(body('async function readEnumeratedActivitySnapshot')).toContain('return snapshot && { ...snapshot, generation }')
    expect(sites(/readEnumeratedActivitySnapshot\(/g)).toBe(3)   // definition, cache load, background refresh
  })
})

describe('the snapshot is refreshed behind the reader, not in front of it', () => {
  // Stale-while-revalidate is what makes holding it worth anything: past the fresh window
  // a reader gets the previous snapshot immediately instead of waiting on the re-read.
  it('serves the previous snapshot while re-reading', () => {
    expect(body('async function enumeratedActivityRows')).toContain(
      'cachedSwr(enumeratedActivityKey(accounts, type, from, to),\n    ENUMERATED_SOURCE_CACHE_MS, ENUMERATED_SOURCE_STALE_MS')
    expect(sites(/cachedSwr\(enumeratedActivityKey\(/g)).toBe(1)
  })

  // The key holds no head — deliberately, since a changed key is the cold read the stale
  // window exists to prevent — so the scope's own activity watermark rides the generation
  // instead. Without it a snapshot went on being served for the rest of its fresh window
  // after the account acted, and since the key splits on the source set, the new row could
  // appear under one type chip while the unfiltered feed still hid it.
  it('supersedes the snapshot as soon as the scope acts', () => {
    expect(body('async function enumeratedActivityRows'))
      .toContain('const generation = await enumeratedActivityGeneration(accounts, to)')
    // The same watermark the page cache above it keys on, so the two agree about the head.
    expect(body('async function enumeratedActivityGeneration')).toContain('accountActivityWatermark(accounts)')
    expect(body('async function getScopedAccountActivity')).toContain('scopedFeedMark(accounts)')
    expect(body('async function scopedFeedMark')).toContain('accountActivityWatermark(accounts)')
    // A window that can no longer gain rows has no generation: re-reading a final snapshot
    // every time the chain moves would be pure waste.
    expect(body('async function enumeratedActivityGeneration')).toContain('if (datedWindowIsClosed(to)) return undefined')
    // The owning pass installs the generation a reader asks for. Installing none would make
    // every subsequent read find the entry superseded and start a refresh it does not need.
    expect(body('async function refreshEnumeratedActivitySnapshot'))
      .toContain('const generation = await enumeratedActivityGeneration(accounts, to)')
  })

  // What the generation actually buys, against the cache itself: inside the fresh window a
  // reader is still served instantly, but a moved watermark starts the re-read there and
  // then instead of at the end of the window.
  it('re-reads inside the fresh window once the generation moves', async () => {
    vi.resetModules()
    const { cachedSwr } = await import('../src/services/cache.ts')
    const key = enumeratedActivityKey(['0xcc'], 'all')
    const load = vi.fn().mockResolvedValueOnce('before').mockResolvedValueOnce('after')

    await expect(cachedSwr(key, 60_000, 900_000, load, 100)).resolves.toBe('before')
    // Same generation, well inside the fresh window: no read.
    await expect(cachedSwr(key, 60_000, 900_000, load, 100)).resolves.toBe('before')
    expect(load).toHaveBeenCalledTimes(1)
    // The scope acts. This reader still gets the held snapshot — nobody waits on the
    // re-read — but the re-read is now running, so the next one is current.
    await expect(cachedSwr(key, 60_000, 900_000, load, 101)).resolves.toBe('before')
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2))
    await expect(cachedSwr(key, 60_000, 900_000, load, 101)).resolves.toBe('after')
  })

  // The staleness a warmed value can reach must not exceed what the same page already
  // publishes. The pager's own total is served stale for LIST_TOTAL_STALE_MS, so the rows
  // under it may age exactly that far and no further.
  it('holds it no longer than the list total on the same page', () => {
    const value = (name: string): number => {
      const match = explorerService.match(new RegExp(`const ${name} = ([0-9_]+)`))
      expect(match, name).not.toBeNull()
      return Number((match as RegExpMatchArray)[1].replaceAll('_', ''))
    }
    expect(value('ENUMERATED_SOURCE_STALE_MS')).toBe(value('LIST_TOTAL_STALE_MS'))
    expect(value('ENUMERATED_SOURCE_CACHE_MS')).toBeLessThan(value('ENUMERATED_SOURCE_STALE_MS'))
  })

  // A pass that owns a key must recompute, or it is not a refresh — cachedSwr would hand
  // it the very value it exists to replace and the entry would lapse anyway.
  it('cannot be satisfied by the value it exists to refresh', async () => {
    vi.resetModules()
    const { cachedSwr, cacheRefresh, cacheExpiry } = await import('../src/services/cache.ts')
    const key = enumeratedActivityKey(['0xaa'], 'all')
    const load = vi.fn().mockResolvedValueOnce('first').mockResolvedValueOnce('second')

    await expect(cachedSwr(key, 60_000, 900_000, load)).resolves.toBe('first')
    // A reader inside the fresh window is served without a read...
    await expect(cachedSwr(key, 60_000, 900_000, load)).resolves.toBe('first')
    expect(load).toHaveBeenCalledTimes(1)
    // ...and the owning pass reads anyway, then installs the result under the same key.
    await expect(cacheRefresh(key, 60_000, 900_000, load)).resolves.toBe('second')
    await expect(cachedSwr(key, 60_000, 900_000, load)).resolves.toBe('second')
    expect(load).toHaveBeenCalledTimes(2)
    expect(cacheExpiry(key)).toBeGreaterThan(Date.now())
    expect(cacheExpiry('never-stored')).toBeNull()
  })

  it('refreshes the key the reader reads', () => {
    expect(sites(/cacheRefresh\(enumeratedActivityKey\(/g)).toBe(1)
    const refresh = body('function refreshEnumeratedActivitySnapshot')
    // The set the background pass keeps warm is the one it asks for by default.
    expect(refresh).toContain("type = 'all'")
    expect(refresh).toContain('enumeratedActivityKey(accounts, type, from, to)')
    expect(refresh).toContain('ENUMERATED_SOURCE_CACHE_MS, ENUMERATED_SOURCE_STALE_MS')
    expect(refresh).toContain('readEnumeratedActivitySnapshot(accounts, type, from, to, generation)')
  })
})

describe('the prewarm is bounded by demand as well as by time', () => {
  // Interest is a READER'S interest. The directory's activity ranking counts pool members
  // through the same list-total endpoints, and letting that register as interest would fill
  // the set with 250 whole-history accounts — the load fd61c1d removed.
  it('records only what a feed endpoint was asked for', () => {
    expect(sites(/noteHotActivityScope\(/g)).toBe(2)   // definition + one call
    expect(body('async function getScopedAccountActivity')).toContain('noteHotActivityScope(cacheScope, accounts)')
    for (const name of ['async function scopedListTotal', 'async function activityLeaderboardScope', 'export async function recountActivityLeaderboardMember',
      'export async function getAddressListTotal', 'export async function getTagListTotal']) {
      expect(body(name), name).not.toContain('noteHotActivityScope')
    }
  })

  it('bounds the set, and forgets a scope nothing has read for an hour', () => {
    expect(body('function noteHotActivityScope')).toContain('hotActivityScopes.size <= HOT_ACTIVITY_SCOPES')
    const pass = body('async function prewarmHotActivitySnapshots')
    expect(pass).toContain('startedAt - scope.requestedAt > HOT_ACTIVITY_SCOPE_IDLE_MS')
    expect(pass).toContain('hotActivityScopes.delete(cacheScope)')
  })

  // Re-reading every cycle would be two wasted reads in three, since the snapshot outlives
  // three cycles — and the request path refuses an over-large account list before it ever
  // reads, so warming one would be pure waste.
  it('re-reads only what is about to lapse, and only what a request would read', () => {
    const pass = body('async function prewarmHotActivitySnapshots')
    expect(pass).toContain('const expiry = cacheExpiry(key)')
    expect(pass).toContain('expiry - startedAt > ENUMERATED_PREWARM_LEAD_MS')
    expect(pass).toContain('MAX_EXACT_ACCOUNT_LIST_BYTES')
    // Sequential and budgeted: each read is awaited, and the pass stops at the deadline.
    expect(pass).toContain('await refreshEnumeratedActivitySnapshot(scope.accounts)')
    expect(pass).toContain('Date.now() >= deadline')
  })

  // It rides the five-minute directory prewarm rather than a timer of its own, and runs
  // after the pages so they are never held behind it.
  it('runs on the existing directory refresher, last', () => {
    expect(sites(/prewarmHotActivitySnapshots\(\)/g)).toBe(2)   // definition + one call
    const prewarm = body('async function prewarmAccountDirectoryUncached')
    expect(prewarm).toContain('await prewarmHotActivitySnapshots()')
    expect(prewarm).toContain('await refreshAccountBlocks(prewarmedAccountBlocks())')
    expect(prewarm.indexOf('prewarmHotActivitySnapshots')).toBeGreaterThan(prewarm.indexOf('refreshAccountBlocks('))
    expect(explorerService).toContain('accountsPrewarmTimer = setInterval(() => { void prewarmAccountDirectory().catch(() => {}) }, 5 * 60_000)')
  })
})

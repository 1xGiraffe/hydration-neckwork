import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  DIRECTORY_ROW_FRESH_MAX_MS, DIRECTORY_ROW_FRESH_MIN_MS, SPARK_WEEKS, composeAccountBlocks, directoryRowFreshMs, directoryRowPlan, directoryRowScope, directoryRowSeries,
  directoryRowStoreMode, directoryRowWrites, pinnedDirectorySparkline, resampleValueSeriesToTrailingYear,
  sparklineGridFrom, storedDirectorySparkline,
  type AccountsPage, type AssetRef, type DirectoryRowStore, type TopAccountRow,
} from '../src/services/explorerService.ts'

const explorerService = readFileSync(new URL('../src/services/explorerService.ts', import.meta.url), 'utf8')
const listTagRoutes = readFileSync(new URL('../src/routes/listTagRoutes.ts', import.meta.url), 'utf8')

function body(signature: string): string {
  const at = explorerService.indexOf(signature)
  expect(at, signature).toBeGreaterThan(-1)
  return explorerService.slice(at, explorerService.indexOf('\n}\n', at))
}

const DAY = 24 * 60 * 60 * 1000
// A full-history value series the way getAccountHistory returns it: 180 buckets over
// the account's whole life, dated `YYYY-MM-DD HH:MM:SS`, ending at `end`.
function history(end: Date, days = 900, buckets = 180): { portfolioSeries: number[]; portfolioDates: string[] } {
  const portfolioSeries: number[] = []
  const portfolioDates: string[] = []
  for (let b = 0; b < buckets; b++) {
    const t = new Date(end.getTime() - (buckets - 1 - b) * (days / buckets) * DAY)
    portfolioSeries.push(+(1_000 + 400 * Math.sin(b / 7) + b * 3.17).toFixed(4))
    portfolioDates.push(t.toISOString().slice(0, 19).replace('T', ' '))
  }
  return { portfolioSeries, portfolioDates }
}

// What enrichAccountSparklines put on a row before the store existed, inline.
function directCompose(h: { portfolioSeries: number[]; portfolioDates: string[] }, usdTotal: number, now: Date): number[] {
  const series = resampleValueSeriesToTrailingYear(h.portfolioSeries, h.portfolioDates, now)
  series[SPARK_WEEKS - 1] = +Number(usdTotal).toFixed(2)
  return series
}

describe('a stored directory row states the detail reconstruction exactly (parity)', () => {
  const composedAt = new Date('2026-12-16T09:30:00Z')   // a Wednesday
  const h = history(composedAt)

  it('composes, stores and serves the same series the directory drew from getAccountHistoryShared', () => {
    const stored = directoryRowSeries(h, composedAt)
    expect(stored.series).toHaveLength(SPARK_WEEKS)
    expect(stored.from).toBe(sparklineGridFrom(composedAt))
    // Unpinned in the store: the reader pins the row's live value.
    expect(stored.series[SPARK_WEEKS - 1]).not.toBe(4321.5)
    const direct = directCompose(h, 4321.5, composedAt)
    expect(pinnedDirectorySparkline(stored.series, 4321.5)).toEqual(direct)
    // Through a JSON round trip (the ClickHouse row) and read back the same week.
    const back = JSON.parse(JSON.stringify(stored)) as typeof stored
    expect(storedDirectorySparkline(back.series, back.from, 4321.5, new Date('2026-12-20T23:59:00Z'))).toEqual(direct)
  })

  it('moves a row stored in an earlier week onto today\'s grid as the resampler would', () => {
    const stored = directoryRowSeries(h, composedAt)
    for (const weeks of [1, 2, 13, 52]) {
      const later = new Date(composedAt.getTime() + weeks * 7 * DAY)
      // The same history resampled later: no sample lies past the moment it was composed.
      expect(storedDirectorySparkline(stored.series, stored.from, 99, later), `${weeks} weeks`).toEqual(directCompose(h, 99, later))
    }
  })

  it('treats a series it cannot place as absent, and a history with no series as "keep the fallback"', () => {
    const stored = directoryRowSeries(h, composedAt)
    expect(storedDirectorySparkline(stored.series, stored.from, 1, new Date(composedAt.getTime() + 53 * 7 * DAY))).toBeUndefined()
    expect(storedDirectorySparkline(stored.series, stored.from, 1, new Date(composedAt.getTime() - 8 * DAY))).toBeUndefined()
    expect(storedDirectorySparkline(stored.series.slice(1), stored.from, 1, composedAt)).toBeUndefined()
    expect(storedDirectorySparkline(stored.series, 'not-a-date', 1, composedAt)).toBeUndefined()
    // A one-point history has no series: stored as [], read back as null (the row keeps
    // the wallet-only series, exactly as a fresh reconstruction would).
    const empty = directoryRowSeries({ portfolioSeries: [5], portfolioDates: ['2026-12-16 00:00:00'] }, composedAt)
    expect(empty.series).toEqual([])
    expect(storedDirectorySparkline(empty.series, empty.from, 1, composedAt)).toBeNull()
    expect(pinnedDirectorySparkline(empty.series, 1)).toBeNull()
  })

  it('writes only what the directory composed from the surface\'s own functions', () => {
    const fn = body('async function enrichAccountSparklines(')
    // The one composition site, fed only by the shared reconstruction (cached or computed).
    expect(fn.match(/store\?\.spark\.set\(/g)).toHaveLength(1)
    expect(fn).toContain('peekCached(accountHistorySharedKey(accounts, scopeKey, holdings))')
    expect(fn).toContain('if (!history) history = await getAccountHistoryShared(accounts, scopeKey)')
    expect(fn).toContain('const composed = directoryRowSeries(history, now)')
    const top = body('async function enrichTopAssets(')
    expect(top.match(/store\?\.top\.set\(/g)).toHaveLength(2)
    expect(top).toContain('const top = await exactRowTopAssets(')
    expect(top).toContain('store?.top.set(i, { entries: hit, mm })')
  })
})

describe('a persisted row is served, and refreshed once stale', () => {
  const freshMs = DIRECTORY_ROW_FRESH_MIN_MS
  const fresh = { ageMs: freshMs, freshMs }
  const stale = { ageMs: freshMs + 1, freshMs }

  it('serves a cached or fresh stored value as exact in every build', () => {
    for (const deferred of [true, false]) {
      expect(directoryRowPlan(true, stale, deferred)).toBe('cache')
      expect(directoryRowPlan(true, undefined, deferred)).toBe('cache')
      expect(directoryRowPlan(false, fresh, deferred)).toBe('store')
      expect(directoryRowPlan(false, { ageMs: 0, freshMs }, deferred)).toBe('store')
    }
  })

  it('a cold page serves a stale row and queues its refresh; an absent one renders without it', () => {
    expect(directoryRowPlan(false, stale, true)).toBe('stale')
    expect(directoryRowPlan(false, undefined, true)).toBe('none')
  })

  it('a blocking build (prewarm, revalidation, follow-up rebuild) recomputes a stale or absent row', () => {
    expect(directoryRowPlan(false, stale, false)).toBe('compute')
    expect(directoryRowPlan(false, undefined, false)).toBe('compute')
  })

  it('marks what it served without the exact value pending, and never draws the wallet-only stand-in for it', () => {
    const fn = body('async function enrichAccountSparklines(')
    expect(fn).toContain("if (plan === 'none') walletOnly.delete(i)")
    expect(fn).toContain("markRowPending(rows[i], 'sparkline')")
    expect(fn).toContain('deferRowFill(directoryRowFills, deferred, accountHistorySharedKey(accounts, scopeKey, holdings), () => getAccountHistoryShared(accounts, scopeKey))')
    const top = body('async function enrichTopAssets(')
    expect(top).toContain("markRowPending(rows[i], 'topAssets')")
  })

  const asset = (assetId: number) => ({ assetId } as AssetRef)
  const store = (over: Partial<DirectoryRowStore> = {}): DirectoryRowStore => ({
    keys: ['addr:0xaa', 'tag:treasury', null],
    sets: [['0xaa'], ['0xbb', '0xcc'], ['0xdd']].map(accounts => ({ accounts, holdings: [], holders: accounts })),
    fps: ['fp-a', 'fp-t', 'fp-u'],
    stored: new Map(),
    write: true,
    priceHead: 12_345,
    spark: new Map([[0, { series: [1, 2], from: '2025-12-15' }], [1, { series: [], from: '2025-12-15' }], [2, { series: [3], from: '2025-12-15' }]]),
    top: new Map([[0, { entries: [{ asset: asset(5), valueUsd: 10.5 }], mm: true }], [1, { entries: [], mm: false }], [2, { entries: [], mm: false }]]),
    ...over,
  })
  const raw = [{ last_block: 100 }, { last_block: 200 }, { last_block: 300 }]
  const at = new Date('2026-12-16T09:30:00.123Z')

  it('writes a composed row with every column, stamped with the build instant', () => {
    const values = directoryRowWrites(store(), raw, at)
    expect(values).toEqual([
      { gkey: 'addr:0xaa', accounts_fp: 'fp-a', sparkline: [1, 2], spark_from: '2025-12-15', top_assets: [['5', 10.5]], top_mm: 1, last_block: 100, value_gen: 12_345, computed_at: '2026-12-16 09:30:00.123' },
      { gkey: 'tag:treasury', accounts_fp: 'fp-t', sparkline: [], spark_from: '2025-12-15', top_assets: [], top_mm: 0, last_block: 200, value_gen: 12_345, computed_at: '2026-12-16 09:30:00.123' },
    ])
  })

  it('leaves a fresh stored row alone and rewrites a stale, re-keyed or re-moded one', () => {
    const held = (ageMs: number, accountsFp = 'fp-a', topMm = true) => ({ accountsFp, sparkline: [], sparkFrom: '2025-12-15', topAssets: [], topMm, ageMs, freshMs: DIRECTORY_ROW_FRESH_MIN_MS })
    const gkeys = (s: DirectoryRowStore) => directoryRowWrites(s, raw, at).map(v => v.gkey)
    expect(gkeys(store({ stored: new Map([['addr:0xaa', held(1_000)]]) }))).toEqual(['tag:treasury'])
    expect(gkeys(store({ stored: new Map([['addr:0xaa', held(DIRECTORY_ROW_FRESH_MIN_MS + 1)]]) }))).toEqual(['addr:0xaa', 'tag:treasury'])
    // Another account set (a tag's membership changed) or the other top-holdings mode.
    expect(gkeys(store({ stored: new Map([['addr:0xaa', held(1_000, 'fp-old')]]) }))).toEqual(['addr:0xaa', 'tag:treasury'])
    expect(gkeys(store({ stored: new Map([['addr:0xaa', held(1_000, 'fp-a', false)]]) }))).toEqual(['addr:0xaa', 'tag:treasury'])
  })

  it('writes a row only once both of its values were composed this build', () => {
    expect(directoryRowWrites(store({ top: new Map([[1, { entries: [], mm: false }]]) }), raw, at).map(v => v.gkey)).toEqual(['tag:treasury'])
    expect(directoryRowWrites(store({ spark: new Map() }), raw, at)).toEqual([])
  })
})

describe('how long a stored row is fresh', () => {
  it('spreads the rows of one pass over later passes, inside the bounds', () => {
    const at = Date.UTC(2026, 11, 20, 12)
    const spans = Array.from({ length: 400 }, (_, i) => directoryRowFreshMs(`addr:0x${i}`, at + i))
    expect(Math.min(...spans)).toBeGreaterThanOrEqual(DIRECTORY_ROW_FRESH_MIN_MS)
    expect(Math.max(...spans)).toBeLessThanOrEqual(DIRECTORY_ROW_FRESH_MAX_MS)
    // Due by the 15-minute pass, or by the 20-minute one: neither takes them all.
    const early = spans.filter(ms => ms < 15 * 60_000).length
    expect(early).toBeGreaterThan(140)
    expect(early).toBeLessThan(260)
  })

  it('answers the same for one composition, and draws again for the next', () => {
    expect(directoryRowFreshMs('addr:0xaa', 1_000)).toBe(directoryRowFreshMs('addr:0xaa', 1_000))
    expect(directoryRowFreshMs('addr:0xaa', 1_000)).not.toBe(directoryRowFreshMs('addr:0xaa', 2_000))
  })
})

describe('member pages and viewer folds never write a shared key', () => {
  it('a viewer\'s fold and a user list only read the row store; the directory and a system tag write', () => {
    expect(directoryRowStoreMode({ viewerFold: true, members: false })).toBe('read')
    expect(directoryRowStoreMode({ viewerFold: true, members: false, rowStore: 'write' })).toBe('read')
    expect(directoryRowStoreMode({ viewerFold: false, members: true })).toBe('read')
    expect(directoryRowStoreMode({ viewerFold: false, members: true, rowStore: 'read' })).toBe('read')
    expect(directoryRowStoreMode({ viewerFold: false, members: true, rowStore: 'write' })).toBe('write')
    expect(directoryRowStoreMode({ viewerFold: false, members: false })).toBe('write')
    // A read-only build composes rows like any other, and writes none of them.
    const readOnly = { keys: ['addr:0xaa'], sets: [{ accounts: ['0xaa'], holdings: [], holders: ['0xaa'] }], fps: ['fp'], stored: new Map(), write: false, priceHead: 1, spark: new Map([[0, { series: [1], from: '2025-12-15' }]]), top: new Map([[0, { entries: [], mm: false }]]) }
    expect(directoryRowWrites(readOnly, [{ last_block: 1 }], new Date())).toEqual([])
  })

  it('only a system tag\'s public membership is asked to write', () => {
    expect(body('export function getTagMemberAccounts(')).toContain('getAccountsForMembers(members, sort, false, { persistRows: true })')
    const members = body('export async function getAccountsForMembers(')
    expect(members).toContain('{ persistRows = false }: { persistRows?: boolean } = {}')
    expect(members).toContain("{ rowStore: persistRows ? 'write' : 'read' }")
    // The list-tag route (public and /user/ alike) never passes it.
    expect(listTagRoutes).toContain('return getAccountsForMembers(resolved.tag.members, accountSortParam(q), typeof q.sort !== \'string\')')
    expect(listTagRoutes).not.toContain('persistRows')
  })

  it('never stores a viewer\'s fold group: its key and members are private', () => {
    const fold = new Map([['u:3f1c', ['0x01', '0x02']]])
    expect(directoryRowScope({ label_id: '', sample: '0x01', gkey: 'u:3f1c' }, fold)).toEqual({ scopeKey: 'user-tag:u:3f1c', storable: false })
    // The fold page's other rows are the shared directory's rows, keyed as there.
    expect(directoryRowScope({ label_id: 'treasury', sample: '0x09', gkey: 'treasury' }, fold)).toEqual({ scopeKey: 'tag:treasury', storable: true })
    expect(directoryRowScope({ label_id: '', sample: '0x05', gkey: '0x05' }, fold)).toEqual({ scopeKey: 'addr:0x05', storable: true })
    expect(directoryRowScope({ label_id: '', sample: '0x05' }, null)).toEqual({ scopeKey: 'addr:0x05', storable: true })
  })

  it('persists the page snapshot only for the shared directory\'s own pages', () => {
    const page = body('async function accountsPage(')
    expect(page).toContain('if (!viewerFold && !members && !rankOnly) await persistAccountDirectorySnapshot(snapshotKey, page, stageAt)')
    expect(page).toContain("const rowStoreMode = directoryRowStoreMode({ viewerFold: !!viewerFold, members: !!members, rowStore })")
    expect(page).toContain("const rowValues = await openDirectoryRowStore(partRaw, foldMembersByKey, rowStoreMode === 'write')")
  })
})

describe('a partial page is never persisted or installed as complete', () => {
  const page = body('async function accountsPage(')

  it('defers member pages and viewer folds too, each on its own key', () => {
    expect(page).toContain('const deferRows = blocking !== true && !refresh && !rankOnly && peekCached(pageKey) === undefined')
    expect(page).toContain('const pageKey = members ? `tag-accounts:${modelVersion}:${sort}${memberKey}` : viewerKey ?? key')
    expect(page).toContain('const pageStaleMs = members || viewerFold ? ACCOUNTS_VIEWER_STALE_MS : ACCOUNTS_STALE_MS')
    expect(page).toContain('if (members) return cachedSwr(pageKey, ACCOUNTS_FRESH_MS, ACCOUNTS_VIEWER_STALE_MS, build, generation)')
  })

  it('marks it pending, rebuilds it under that key, and returns before any persistence', () => {
    const partial = page.indexOf('if (deferred?.length) {')
    const persist = page.indexOf('await persistAccountDirectorySnapshot(snapshotKey, page, stageAt)')
    expect(partial).toBeGreaterThan(-1)
    expect(persist).toBeGreaterThan(partial)
    const branch = page.slice(partial, persist)
    expect(branch).toContain('page.pending = true')
    expect(branch).toContain('cacheRefresh(pageKey, ACCOUNTS_FRESH_MS, pageStaleMs, () => build(true), generationAtBuild)')
    expect(branch).toContain('return page')
    // The shared key is refreshed nowhere else from a deferred build.
    expect(page).not.toContain('cacheRefresh(key, ACCOUNTS_FRESH_MS, ACCOUNTS_STALE_MS, () => build(true)')
  })

  it('keeps the pending mark when prewarmed blocks are composed into a window', () => {
    const row = { account: null, tag: null, portfolioUsd: 1, lastBlock: 1, suppliedUsd: null, borrowedUsd: null } as TopAccountRow
    const block = (pending?: boolean): AccountsPage => ({ rows: Array(50).fill(row), total: 120, ...(pending ? { pending } : {}) })
    expect(composeAccountBlocks([block(), block(true)], 25, 50).pending).toBe(true)
    expect('pending' in composeAccountBlocks([block(), block()], 25, 50)).toBe(false)
  })

  it('member pages keep their absent members and the owner\'s order on a partial page too', () => {
    const members = body('export async function getAccountsForMembers(')
    // The page's flags (pending included) ride along; only the rows are completed and reordered.
    expect(members).toContain('if (!keepOrder) return { ...page, rows: all }')
    expect(members).toContain('return { ...page, rows }')
  })
})

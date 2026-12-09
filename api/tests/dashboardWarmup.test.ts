import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The /hdx dashboard's other sections come from the explorer and the chain snapshot;
// stub them so only its lifetime in the cache is exercised.
vi.mock('../src/services/explorerService.ts', () => ({
  accountRef: (a: string) => ({ address: a }),
  bindCteSql: () => 'SELECT 1',
  boundAccountSql: () => '1',
  ensurePrices: async () => new Map([[0, { price: 0.01, change24h: 0 }]]),
  cutoffHeightForWindow: async () => 0,
  getGigaMarketStats: async () => null,
  getGigaLiquidationLevels: async () => null,
}))
vi.mock('../src/services/blockTime.ts', () => ({ NOMINAL_RELAY_BLOCK_MS: 6_000, paraBlockMs: async () => 2_000 }))
vi.mock('../src/services/tagService.ts', () => ({ allTags: () => [], economicModuleAccounts: () => [] }))
vi.mock('../src/services/bondState.ts', () => ({ currentBondSnapshot: () => null }))

const { cacheRefresh, cachedSwr, peekCached, resetCacheForTests } = await import('../src/services/cache.ts')
const { DASHBOARD_WARMUP_TICK_MS, dashboardWarmupRetryDelayMs, startDashboardWarmup } = await import('../src/services/dashboardWarmup.ts')
const { HDX_DASHBOARD_FRESH_MS, getHdxDashboard, hdxDashboardWarmup, initHdxService } = await import('../src/services/hdxService.ts')

const GENERATION = [{ snapshot_id: '1794000000000-test', cut: '2026-11-09', cut_height: 16787098, source_at: '2026-11-10 12:00:00', assets: ['0'], n: 1 }]
const T0 = Date.parse('2026-11-10T12:00:00Z')
const HOUR = 3_600_000
const ageMs = (generatedAt: string) => Date.now() - Date.parse(generatedAt)

describe('the SWR dashboards are rebuilt on their fresh TTL, not on the next visit', () => {
  let stop: (() => void) | null = null
  const client = {
    query: async ({ query }: { query: string }) => ({
      json: async () => {
        if (query.includes('hdx:closes-pointer')) return GENERATION
        if (query.includes('hdx:closes-marks')) return [{ cut: '2026-11-09', touched: 0 }]
        if (query.includes('max(block_height) AS h')) return [{ h: 16_800_000, t: Math.floor(Date.now() / 1000) }]
        if (query.includes('groupArraySortedIf')) {
          return [{ i: 0, treasury: '1', protocol: '0', kraken: '0', user_total: '0', sq: '0', top: [], a0: '0', a1: '0', a2: '0', a3: '0', st_anchor: [], st_sum: [] }]
        }
        return []
      },
    }),
  }

  beforeEach(() => {
    // No real time: the clock and every interval/timeout are the test's.
    vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    resetCacheForTests()
    initHdxService(client as never)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    stop?.()
    stop = null
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('states when the /hdx payload was generated', async () => {
    const d = await getHdxDashboard()
    expect(d.generatedAt).toBe(new Date(T0).toISOString())
  })

  it('never serves /hdx older than its fresh window after a quiet stretch', async () => {
    const first = await getHdxDashboard()
    expect(ageMs(first.generatedAt)).toBe(0)
    stop = startDashboardWarmup([hdxDashboardWarmup])
    // Hours with no reader at all: only the warm-up touches the key.
    await vi.advanceTimersByTimeAsync(3 * HOUR + 17_000)
    const later = await getHdxDashboard()
    expect(ageMs(later.generatedAt)).toBeLessThanOrEqual(HDX_DASHBOARD_FRESH_MS)
  })

  it('serves the hours-old build without the warm-up (the reproduced fault)', async () => {
    await getHdxDashboard()
    await vi.advanceTimersByTimeAsync(3 * HOUR)
    const later = await getHdxDashboard()
    expect(ageMs(later.generatedAt)).toBeGreaterThanOrEqual(3 * HOUR)
  })

  it('rebuilds each dashboard once per fresh window, one at a time, and backs off a failing one', async () => {
    const FRESH = 300_000
    let running = 0, peak = 0
    const builds: Record<string, number> = { a: 0, b: 0 }
    let failing = true
    const dashboard = (name: 'a' | 'b') => {
      const key = `test:warm:${name}`
      const build = async () => {
        running++
        peak = Math.max(peak, running)
        await new Promise(r => setTimeout(r, 2_000))
        running--
        builds[name]++
        if (name === 'b' && failing) throw new Error('ClickHouse unavailable')
        return { generatedAt: new Date().toISOString() }
      }
      return {
        name, key,
        get: () => cachedSwr(key, FRESH, 48 * HOUR, build),
        warm: { name, key, refresh: () => cacheRefresh(key, FRESH, 48 * HOUR, build) },
      }
    }
    const a = dashboard('a'), b = dashboard('b')
    stop = startDashboardWarmup([a.warm, b.warm])
    await vi.advanceTimersByTimeAsync(HOUR)

    // a: one rebuild per fresh window, never older than it
    expect(builds.a).toBeGreaterThanOrEqual(HOUR / FRESH)
    expect(builds.a).toBeLessThanOrEqual(HOUR / (FRESH - DASHBOARD_WARMUP_TICK_MS) + 1)
    expect(ageMs((await a.get()).generatedAt)).toBeLessThanOrEqual(FRESH)
    // never two builds at once
    expect(peak).toBe(1)
    // b fails every time: retried on a doubling backoff, not every tick
    expect(builds.b).toBeLessThan(HOUR / DASHBOARD_WARMUP_TICK_MS / 4)
    expect([1, 2, 3, 4, 5, 6, 7].map(dashboardWarmupRetryDelayMs)).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000])

    // once it recovers, the next retry installs it
    expect(peekCached(b.key)).toBeUndefined()
    failing = false
    await vi.advanceTimersByTimeAsync(11 * 60_000)
    const installed = peekCached<{ generatedAt: string }>(b.key)
    expect(installed && ageMs(installed.generatedAt)).toBeLessThanOrEqual(FRESH)
  })
})

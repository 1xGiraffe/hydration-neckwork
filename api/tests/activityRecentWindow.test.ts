import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetCacheForTests } from '../src/services/cache.ts'
import {
  activityWindowRecentFirst, getRecentActivity, initExplorerService, readRecentWindow, recentSpanAfter, recentSpanStart, type RecentSpan,
} from '../src/services/explorerService.ts'
import { initTagService } from '../src/services/tagService.ts'

const HEAD = 10_000_000
const DEPTH = 32

// A feed with one row every `gap` blocks, read above a floor as every source reads it.
function feed(gap: number, options: { proven?: (floor?: string) => boolean; fail?: (floor?: string) => unknown } = {}) {
  const all = Array.from({ length: 400 }, (_, i) => ({ blockHeight: HEAD - i * gap })).filter(row => row.blockHeight > 0)
  const build = vi.fn(async (floor?: string) => {
    const error = options.fail?.(floor)
    if (error) throw error
    const above = floor ? Number(floor.split('#')[1]) : 0
    return { rows: all.filter(row => row.blockHeight >= above), proven: options.proven?.(floor) ?? true }
  })
  const read = (span = 4_000, floorAt = async (height: number): Promise<string | null> => `2026-01-01 00:00:00#${height}`) =>
    readRecentWindow(DEPTH, HEAD, span, floorAt, build)
  return { all, build, read, floors: () => build.mock.calls.map(([floor]) => floor && Number(floor.split('#')[1])) }
}

describe('a live window read from its recent blocks', () => {
  it('takes the first window that holds every wanted row', async () => {
    const { all, read, floors } = feed(100)
    const { window, failed } = await read()
    expect(window.rows.slice(0, DEPTH)).toEqual(all.slice(0, DEPTH))
    expect(failed).toBeNull()
    expect(floors()).toEqual([HEAD - 4_000])
  })

  it('widens while the window is short, and never publishes a short one', async () => {
    const { all, read, floors } = feed(900)
    const { window } = await read()
    expect(window.rows.slice(0, DEPTH)).toEqual(all.slice(0, DEPTH))
    expect(floors()).toEqual([HEAD - 4_000, HEAD - 32_000])
  })

  it('reads the feed whole once the widest window is short', async () => {
    const { all, read, floors } = feed(200_000)
    const { window, failed } = await read()
    expect(window.rows).toHaveLength(all.length)
    expect(failed).toBe(2_048_000)
    expect(floors().at(-1)).toBeUndefined()
  })

  it('counts no row below the floor, which a source reading by the day returns', async () => {
    const { all, build, read, floors } = feed(200)
    // Above the first floor 21 rows; of the rows below it only every second one comes back.
    build.mockImplementationOnce(async () => ({ rows: all.slice(0, 60).filter((_, i) => i <= 20 || i % 2 === 0), proven: true }))
    const { window } = await read()
    expect(window.rows.slice(0, DEPTH)).toEqual(all.slice(0, DEPTH))
    expect(floors()).toEqual([HEAD - 4_000, HEAD - 32_000])
  })

  it('reads the feed whole when enough rows came back but a source did not cover them', async () => {
    const { read, floors } = feed(100, { proven: floor => floor == null })
    const { window, failed } = await read()
    expect(window.proven).toBe(true)
    expect(failed).toBe(4_000)
    expect(floors()).toEqual([HEAD - 4_000, undefined])
  })

  it('leaves the bound to the whole read when a window is too broad, and passes any other failure on', async () => {
    const broad = feed(100, { fail: floor => floor && Object.assign(new Error('broad'), { code: 'ACTIVITY_QUERY_TOO_BROAD' }) })
    expect((await broad.read()).window.rows).toHaveLength(400)
    const down = feed(100, { fail: () => new Error('down') })
    await expect(down.read()).rejects.toThrow('down')
    expect(down.build).toHaveBeenCalledTimes(1)
  })

  it('reads the feed whole when the floor block is unknown or before the first', async () => {
    const unknown = feed(100)
    await unknown.read(4_000, async () => null)
    expect(unknown.floors()).toEqual([undefined])
    const early = feed(100)
    await early.read(HEAD + 1)
    expect(early.floors()).toEqual([undefined])
  })
})

describe('where the next build of a window starts', () => {
  const later = (span: RecentSpan | null, blocks: number) => recentSpanStart(span ?? undefined, HEAD + blocks)

  it('starts a little under the last wanted row, and first of all at the narrowest window', () => {
    expect(recentSpanStart(undefined, HEAD)).toBe(4_000)
    expect(later(recentSpanAfter(HEAD, 10_000, null), 1)).toBe(15_000)
  })

  it('tries again below a span that failed, when the rows lie clearly closer than it', () => {
    expect(later(recentSpanAfter(HEAD, 40_000, 256_000), 1)).toBe(60_000)
  })

  it('reads whole after a span failed, until the head has passed the blocks it failed on', () => {
    for (const failed of [recentSpanAfter(HEAD, 40_000, 60_000), recentSpanAfter(HEAD, null, 60_000)]) {
      expect(later(failed, 1)).toBeNull()
      expect(later(failed, 59_999)).toBeNull()
      expect(later(failed, 60_000)).toBe(60_000)
    }
  })

  it('keeps to that through the whole reads between, and lets go when the rows move closer', () => {
    const failed = recentSpanAfter(HEAD, 40_000, 60_000)!
    // A whole read does not start the count again.
    expect(later(recentSpanAfter(HEAD + 30_000, 41_000, null, failed), 60_000)).toBe(60_000)
    expect(recentSpanStart(recentSpanAfter(HEAD + 100, 20_000, null, failed) ?? undefined, HEAD + 101)).toBe(30_000)
  })
})

// The money-market feed over a source that answers like the database: the newest rows above
// the bound, as many as were asked for. Every second row is a pallet's own, never shown.
describe('a feed built through its sources', () => {
  const POOL = '0x1b02e051683b5cfac5929c25e84adb26ecf87b38'
  let events: { block_height: number; account_id: string }[] = []
  let floors: (number | null)[] = []
  const every = (gap: number) => {
    events = Array.from({ length: 2_000 }, (_, i) => ({
      block_height: HEAD - 1 - i * gap, account_id: i % 2 ? `0x6d6f646c${'00'.repeat(28)}` : `0x${'a1'.repeat(32)}`,
    }))
    return events.filter((_, i) => i % 2 === 0).map(event => event.block_height)
  }
  beforeEach(() => {
    floors = []
    resetCacheForTests()
    const client = {
      query: async ({ query, query_params }: { query: string; query_params?: Record<string, unknown> }) => ({
        json: async () => {
          if (query.includes('raw_ingestion_state')) return [{ head: HEAD }]
          if (query.includes('toString(block_timestamp) AS t FROM price_data.blocks')) return [{ t: '2026-12-01 00:00:00' }]
          if (!query.includes('AS amount_eff')) return []
          const floor = Number(/block_height >= (\d+)/.exec(query)?.[1] ?? 0)
          floors.push(floor || null)
          return events.filter(event => event.block_height >= floor).slice(0, Number(query_params!.limit))
            .map(event => ({ ...event, event_index: 3, ts: '2026-12-01 10:00:00', event_name: 'Supply', asset_address: POOL, pool_address: POOL, amount_eff: '1' }))
        },
      }),
    } as never
    initExplorerService(client)
    initTagService(client)
  })
  const page = async (limit: number) =>
    (await getRecentActivity(limit, undefined, undefined, 0, 'mm', {}, undefined, { revenue: false, finalizedOnly: true })).map(row => row.blockHeight)

  it('reads no source below the blocks that hold the page', async () => {
    const shown = every(40)
    expect(await page(25)).toEqual(shown.slice(0, 25))
    expect(floors).toEqual([HEAD - 4_000])
  })

  it('does not take a page from a source that was cut short of those blocks', async () => {
    const shown = every(5)
    expect(await page(50)).toEqual(shown.slice(0, 50))
    expect(floors[0]).toBe(HEAD - 4_000)
    // The feed is read whole then, not from the rows the cut left.
    expect(floors.length).toBeGreaterThan(1)
    expect(floors.slice(1)).toEqual(floors.slice(1).map(() => null))
  })
})

describe('which feeds are read from their recent blocks', () => {
  it('takes the plain feeds, with the page default floor', () => {
    for (const type of ['all', 'trade', 'transfer', 'liquidity', 'mm', 'xcm']) {
      expect(activityWindowRecentFirst(type, {}), type).toBe(true)
      expect(activityWindowRecentFirst(type, { min: 10, unit: 'usd' }), type).toBe(true)
    }
  })

  it('leaves out every feed whose rows a filter makes sparse', () => {
    expect(activityWindowRecentFirst('all', { token: '0' })).toBe(false)
    expect(activityWindowRecentFirst('all', { min: 1_000, unit: 'usd' })).toBe(false)
    expect(activityWindowRecentFirst('trade', { minRevenue: 1 })).toBe(false)
    expect(activityWindowRecentFirst('trade', { min: 10, unit: 'token' })).toBe(false)
    expect(activityWindowRecentFirst('mm', {}, 'Supply')).toBe(false)
  })
})

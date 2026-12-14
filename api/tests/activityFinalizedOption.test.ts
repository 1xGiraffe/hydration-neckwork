import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { ACTIVITY_CEILING_SETTLE_BLOCKS, activityPageOptionsKey, datedWindowIsClosed, initExplorerService, parseBlockCeiling, timeWindow, timeWindowMatcher } from '../src/services/explorerService.ts'
import { resetCacheForTests } from '../src/services/cache.ts'
import { activityCeilingParam, activityPageOptionsParam } from '../src/routes/explorer.ts'

const explorerService = readFileSync(new URL('../src/services/explorerService.ts', import.meta.url), 'utf8')

// The global activity feed's opt-in reader options (`finalized=1`, `revenue=0`). Each
// changes what a page holds, so each must be part of the page's cache key — a page
// cached for one reader is never served to a reader that asked for another — and an
// absent or unrecognised value must leave every existing caller's page as it was.
describe('activity page options', () => {
  it('reads the opt-in flags and nothing else', () => {
    expect(activityPageOptionsParam({})).toEqual({})
    expect(activityPageOptionsParam({ finalized: '1', revenue: '0' })).toEqual({ finalizedOnly: true, revenue: false })
    expect(activityPageOptionsParam({ finalized: 'true', revenue: 'false' })).toEqual({ finalizedOnly: true, revenue: false })
    expect(activityPageOptionsParam({ finalized: '0', revenue: '1' })).toEqual({})
    expect(activityPageOptionsParam({ finalized: 'yes', revenue: 'no' })).toEqual({})
  })

  it('keys every option, so no two option sets share a cached page', () => {
    const sets = [
      {}, { revenue: false }, { finalizedOnly: true }, { revenue: false, finalizedOnly: true },
      { forwardOnly: true }, { forwardOnly: true, finalizedOnly: true },
    ]
    const keys = sets.map(activityPageOptionsKey)
    expect(new Set(keys).size).toBe(sets.length)
    // The default key is the one existing pages were cached under.
    expect(activityPageOptionsKey({})).toBe('rev')
    expect(activityPageOptionsKey({ revenue: false, forwardOnly: true })).toBe('norev:fwd')
  })

  it('builds the page key from the options and leaves the pending layers out of a finalized page', () => {
    const at = explorerService.indexOf('async function recentActivityPage(')
    const body = explorerService.slice(at, explorerService.indexOf('\n}\n', at))
    expect(body).toMatch(/const livePage0 = offset === 0 && !tw && !action && !opts\.finalizedOnly/)
    expect(body).toContain('${activityPageOptionsKey(opts)}`')
    // The pending rows and the pool rows are both merged only on livePage0.
    expect(body).toMatch(/if \(livePage0\) \{\s*const pending = await pendingActivityRows/)
    expect(body).toMatch(/if \(!livePage0\) return settled\s*const pool = \(await mempoolActivityRows/)
  })
})

// The trade feed's cursor: `to` as a block CEILING ends the window WITH that block, in
// SQL (height for the sort key, timestamp for the partitions) and in memory alike, and
// such a window is closed (cached without the head; the route accepts it only at or
// below the indexed head).
describe('a block ceiling', () => {
  const to = '2026-12-08 13:33:06#17900000'
  it('bounds the window inclusively and closes it', () => {
    expect(parseBlockCeiling(to)).toEqual({ height: 17900000, timestamp: '2026-12-08 13:33:06' })
    expect(timeWindow(undefined, to)).toBe(`block_timestamp <= '2026-12-08 13:33:06' AND block_height <= 17900000`)
    expect(timeWindow('2026-12-01', to)).toBe(`block_timestamp >= '2026-12-01 00:00:00' AND block_timestamp <= '2026-12-08 13:33:06' AND block_height <= 17900000`)
    expect(datedWindowIsClosed(to, '2026-12-08')).toBe(true)
    const inside = timeWindowMatcher('2026-12-01', to)
    expect([inside('2026-12-08 13:33:06'), inside('2026-12-08 13:33:07'), inside('2026-11-30 23:59:59')]).toEqual([true, false, false])
    // A day keeps its meaning.
    expect(timeWindow(undefined, '2026-12-08')).toBe(`block_timestamp < '2026-12-08 00:00:00' + INTERVAL 1 DAY`)
  })

  it('is taken by the trade feed only, in place of a day, and never with a revenue floor', async () => {
    expect(await activityCeilingParam({}, 'trade')).toBeNull()
    expect(await activityCeilingParam({ toBlock: 'x' }, 'trade')).toEqual({ error: expect.any(String) })
    expect(await activityCeilingParam({ toBlock: '5' }, 'all')).toEqual({ error: expect.stringContaining('trade') })
    expect(await activityCeilingParam({ toBlock: '5', to: '2026-01-01' }, 'trade')).toEqual({ error: expect.stringContaining('replaces') })
    expect(await activityCeilingParam({ toBlock: '5', minRevenue: '10' }, 'trade')).toEqual({ error: expect.stringContaining('minRevenue') })
    expect(await activityCeilingParam({ fromBlock: '5' }, 'trade')).toEqual({ error: 'fromBlock needs toBlock' })
  })
})

describe('a ceiling the explorer refuses', () => {
  // raw-live claims 1,000,000; raw_events holds rows to 999,990, raw_evm_logs to 999,950.
  const client = { query: vi.fn(async ({ query }: { query: string }) => ({
    json: async () => (query.includes('raw_ingestion_state') ? [{ head: 1_000_000 }]
      : query.includes('raw_evm_logs') ? [{ ev: 999_990, evm: 999_950 }]
      : query.includes('price_data.blocks') ? [{ ts: '2026-01-01 00:00:00' }] : []),
  })) }

  it('refuses one too close to the settled head, and filtered reads', async () => {
    resetCacheForTests()
    initExplorerService(client as never)
    const settled = 999_950
    expect(await activityCeilingParam({ toBlock: String(settled - ACTIVITY_CEILING_SETTLE_BLOCKS + 1) }, 'trade')).toEqual({ error: expect.stringContaining('not yet settled') })
    expect(await activityCeilingParam({ toBlock: '1000001' }, 'trade')).toEqual({ error: expect.stringContaining('not yet settled') })
    expect(await activityCeilingParam({ toBlock: String(settled - ACTIVITY_CEILING_SETTLE_BLOCKS) }, 'trade')).toEqual({ to: `2026-01-01 00:00:00#${settled - ACTIVITY_CEILING_SETTLE_BLOCKS}` })
    for (const filter of [{ min: '50000' }, { token: '5' }, { action: 'swap' }, { identity: 'named' }, { unit: 'token' }]) {
      expect(await activityCeilingParam({ toBlock: '900000', ...filter }, 'trade')).toEqual({ error: expect.stringContaining('unfiltered') })
    }
  })
})

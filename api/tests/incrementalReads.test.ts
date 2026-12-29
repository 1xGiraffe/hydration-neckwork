import { readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { ClickHouseClient } from '@clickhouse/client'
import { ASSET_PAGE_RECENT_WINDOWS, AssetPageAboveSaturated, assetPageAboveSql, assetPageHoldable, assetPageSwapFloorApplies, eventValueAlternativesFilterSql, initExplorerService, nextRecentWindow, poolShareFloor, recentWindowFirst, sealedPartitionsBelow, sealedSlicesOf } from '../src/services/explorerService.ts'

const explorerService = readFileSync(new URL('../src/services/explorerService.ts', import.meta.url), 'utf8')
const evaluator = readFileSync(new URL('../src/notifications/evaluator.ts', import.meta.url), 'utf8')
const body = (src: string, signature: string): string => {
  const at = src.indexOf(signature)
  expect(at, signature).toBeGreaterThan(-1)
  return src.slice(at, src.indexOf('\n}\n', at))
}

// The source watermark folds the months that ended before a head's own month once per
// part signature; only those can be folded, and a non-month partition never is.
describe('sealed months of the source watermark', () => {
  const parts = new Map([['202608', 'a'], ['202609', 'b'], ['202610', 'c'], ['all', 'd']])

  it('seals only the month partitions before the head month, in order', () => {
    expect(sealedPartitionsBelow(parts, 202610)).toEqual(['202608', '202609'])
    expect(sealedPartitionsBelow(parts, 202608)).toEqual([])
  })

  it('seals only the years before the head year of a table partitioned by year', () => {
    const years = new Map([['2024', 'a'], ['2025', 'b'], ['2026', 'c']])
    expect(sealedPartitionsBelow(years, 202612)).toEqual(['2024', '2025'])
    expect(sealedPartitionsBelow(years, 202601)).toEqual(['2024', '2025'])
    expect(sealedPartitionsBelow(years, 202412)).toEqual([])
  })

  // erc20_transfer_deltas names a quarter by its last month, which keeps the running quarter,
  // and an older head's own one, among the partitions read at the head.
  it('seals a quarter named by its last month only once it is over', () => {
    const tables = readFileSync(new URL('../../clickhouse/schema/001_tables.sql', import.meta.url), 'utf8')
    expect(tables.split('\n').find(line => line.startsWith('CREATE TABLE IF NOT EXISTS price_data.erc20_transfer_deltas ')))
      .toContain('PARTITION BY toYYYYMM(toStartOfQuarter(block_timestamp) + toIntervalMonth(2)) ORDER BY')
    const quarters = new Map([['202606', 'a'], ['202609', 'b'], ['202612', 'c']])
    expect(sealedPartitionsBelow(quarters, 202610)).toEqual(['202606', '202609'])
    expect(sealedPartitionsBelow(quarters, 202612)).toEqual(['202606', '202609'])
    expect(sealedPartitionsBelow(quarters, 202608)).toEqual(['202606'])
    expect(sealedPartitionsBelow(quarters, 202701)).toEqual(['202606', '202609', '202612'])
  })

  it('seals nothing for a head with no month', () => {
    expect(sealedPartitionsBelow(parts, undefined)).toEqual([])
  })

  // Folds are kept per id and month under the month's part signature, so heads in two
  // months share them, and a part landing in one old month re-reads that month alone.
  it('keeps a fold per id and month, re-reading only the months whose parts moved', () => {
    const refs = body(explorerService, 'async function activitySourceMarksOf(')
    expect(refs).toContain('const stale = covering.filter(month => fold?.sigs.get(month) !== partitions.get(month))')
    expect(refs).toContain('for (const month of sealed) merged = combineSourceMarks(fold?.months.get(month) ?? null, merged, combine)')
    expect(refs).toContain('trimSealedMonthFolds(folds)')
  })

  it('reads the sealed and live halves in one statement shape, FINAL per partition', () => {
    const refs = body(explorerService, 'async function activitySourceMarksOf(')
    expect(refs).toContain("_partition_id IN {months:Array(String)} AND block_height >= {from:UInt32} AND block_height < {to:UInt32}")
    expect(refs).toContain("_partition_id NOT IN {months:Array(String)} AND block_height <= {head:UInt32}")
    // The signature is read before the fold, so a part landing in between is never
    // stored under a key that could be asked again.
    expect(refs.indexOf('await sealedPartitionSignatures(table)')).toBeLessThan(refs.indexOf("read(chunk, [month], 'sealed', 0, slice)"))
  })

  it('cuts a partition by its rows, into ranges that cover every block once', () => {
    expect(sealedSlicesOf(2_000_000, 100, 199)).toEqual([{ from: 0, to: 4294967295 }])
    expect(sealedSlicesOf(90_000_000, 100, 399)).toEqual([{ from: 0, to: 200 }, { from: 200, to: 300 }, { from: 300, to: 4294967295 }])
    // A year no block is known for is still covered.
    const slices = sealedSlicesOf(200_000_000, 0, 0)
    expect([slices[0].from, slices[slices.length - 1].to]).toEqual([0, 4294967295])
    for (const [i, slice] of slices.slice(1).entries()) expect(slice.from).toBe(slices[i].to)
  })
})

// The marks are the same whether a year is read at the head or folded, in one piece or
// several: heads on both sides of a year's turn must compare equal over the same rows.
describe('the source marks across a year’s turn', () => {
  // Two busy accounts over two years: blocks 100-199 are 2025, 200-299 are 2026.
  const rows = [105, 120, 150, 180, 199, 200, 210].flatMap(block => ['a', 'b'].map((account, i) => ({ account: `0x${account.repeat(64)}`, block, hash: BigInt(block * 7919 + i) })))
  const year = (block: number) => (block < 200 ? '2025' : '2026')
  const accounts = [...new Set(rows.map(row => row.account))]

  interface Params { ids?: string[]; months?: string[]; from?: number; to?: number; head?: number; hs?: number[]; name?: string }
  async function marksAt(heads: number[], partitionRows: number) {
    vi.resetModules()
    const service = await import('../src/services/explorerService.ts')
    const sealed: { months: string[]; blocks: number }[] = []
    let reading = 0, atOnce = 0   // sealed reads under way, and the most there ever were
    service.initExplorerService({
      query: async ({ query, query_params: p = {} }: { query: string; query_params?: Params }) => ({
        json: async () => {
          if (query.includes('toYear(block_timestamp) =')) return [{ first: 100, last: 199, rows: String(partitionRows) }]
          if (query.includes('FROM system.parts')) return p.name === 'account_activity_v3' ? [{ p: '2025', sig: '1' }, { p: '2026', sig: '2' }] : []
          if (query.includes('toYYYYMM(block_timestamp) AS m')) return p.hs!.map(h => ({ h, m: h < 200 ? 202512 : 202601 }))
          if (!query.includes('FROM price_data.account_activity_v3 FINAL')) return []
          const folded = query.includes('_partition_id IN')
          const hit = rows.filter(row => p.ids!.includes(row.account) && p.months!.includes(year(row.block)) === folded
            && (folded ? row.block >= p.from! && row.block < p.to! : row.block <= p.head!))
          if (folded) {
            sealed.push({ months: p.months!, blocks: new Set(hit.map(row => row.block)).size })
            atOnce = Math.max(atOnce, ++reading)
            await new Promise(resolve => setImmediate(resolve))
            reading--
          }
          return accounts.filter(account => hit.some(row => row.account === account)).map(account => {
            const own = hit.filter(row => row.account === account)
            return { id: account, p: folded ? p.months![0] : '', refs: String(own.length), change: String(own.reduce((x, row) => x ^ row.hash, 0n)), fp: '' }
          })
        },
      }),
    } as unknown as ClickHouseClient)
    const marks = await service.activitySourceMarksOf(new Map(heads.map(head => [String(head), { accounts, head }])))
    return { marks: heads.map(head => marks.get(String(head))!), sealed, atOnce }
  }
  const expected = (head: number) => {
    const at = rows.filter(row => row.block <= head)
    return { activity: at.length, activityChange: String(at.reduce((x, row) => x ^ row.hash, 0n)) }
  }

  it('states the same marks for a year read at its head, folded whole and folded in slices', async () => {
    const before = await marksAt([199], 90_000_000)
    expect(before.marks[0]).toMatchObject(expected(199))
    expect(before.sealed).toEqual([])
    for (const [partitionRows, reads] of [[1_000, 1], [90_000_000, 3]]) {
      const after = await marksAt([210], partitionRows)
      expect(after.marks[0]).toMatchObject(expected(210))
      expect(after.sealed.map(read => read.months)).toEqual(Array.from({ length: reads }, () => ['2025']))
      expect(after.sealed.reduce((n, read) => n + read.blocks, 0)).toBe(5)
    }
  })

  it('serves heads on both sides of the turn in one call', async () => {
    const { marks } = await marksAt([180, 200, 210], 90_000_000)
    expect(marks).toMatchObject([180, 200, 210].map(expected))
  })

  // A sweep reads every swept entity's sealed history after a start, which nobody waits
  // for; one scope's marks have a reader behind them.
  it('reads a sweep’s sealed slices one by one and one scope’s together, to the same marks', async () => {
    const sweep = await marksAt([200, 210], 90_000_000)
    const reader = await marksAt([210], 90_000_000)
    expect([sweep.sealed.length, sweep.atOnce]).toEqual([3, 1])
    expect([reader.sealed.length, reader.atOnce]).toEqual([3, 3])
    expect(sweep.marks[1]).toEqual(reader.marks[0])
    expect(sweep.marks[1]).toMatchObject(expected(210))
  })
})

// A day-bounded value read keeps the closes it can match: every close from the hour
// before its first day, and each asset's newest close older than that, within the
// staleness bound. That older close is the boundary day's newest hour before the
// boundary, else the newest hour of the asset's newest earlier day within the bound
// from ohlc_1h_day_closes — never a search through every monthly part of ohlc_1h,
// and never a day the staleness rule could not let value a row.
describe('closes relation with a lower bound', () => {
  const legs = [{ assetExpr: 'asset_out', rawAmountExpr: 'amount_out', alias: 'out_price' }]

  it('narrows to the window and keeps each asset’s last earlier close', () => {
    const since = "toDateTime('2026-10-01 00:00:00')"
    const boundary = `toStartOfHour(${since}) - INTERVAL 1 HOUR`
    const day = `toStartOfDay(${boundary})`
    const { joinSql } = eventValueAlternativesFilterSql(legs, 'block_timestamp', { min: 10, unit: 'usd' }, { since })
    expect(joinSql).toContain(`WHERE asset_id IN (0) AND interval_start >= ${boundary} GROUP BY asset_id, interval_start`)
    expect(joinSql).toContain(`WHERE asset_id IN (0) AND interval_start >= ${day} AND interval_start < ${boundary} GROUP BY asset_id, interval_start`)
    expect(joinSql).toContain(`FROM price_data.ohlc_1h_day_closes\n             WHERE asset_id IN (0) AND day < ${day} AND day >= toStartOfDay(${boundary} - INTERVAL 7 DAY) GROUP BY asset_id, day`)
    expect(joinSql).not.toContain('max(interval_start)')
    // One row per asset — its newest hour, labelled like every close (by its end), and
    // that hour's close — beside the window's own closes.
    expect(joinSql).toContain('SELECT asset_id, max(hour) + INTERVAL 1 HOUR AS price_time, argMax(hour_close, hour) AS close, toUInt8(1) AS asof_join_key FROM (')
    expect(joinSql).toContain(') GROUP BY asset_id)')
  })

  it('reads the whole history without one', () => {
    const { joinSql } = eventValueAlternativesFilterSql(legs, 'block_timestamp', { min: 10, unit: 'usd' })
    expect(joinSql).not.toContain('UNION ALL')
    expect(joinSql).not.toContain('max(interval_start)')
  })

  // No intent is older than the first one, so an undated list needs no older closes.
  it('is bounded by the intent feed’s window, or by the first intent without one', () => {
    expect(explorerService).toContain("const FIRST_INTENT_SQL = '(SELECT min(block_timestamp) FROM price_data.intent_events)'")
    expect(explorerService).toContain("eventValueAlternativesFilterSql(INTENT_VALUE_LEGS, 'block_timestamp', filters, { since: timeWindowSinceSql(from) ?? FIRST_INTENT_SQL, relation })")
  })
})

// The asset feed's first page is held per head and only filters decided on the built
// row's value or actor keep it from being built incrementally.
describe('held asset first page', () => {
  it('holds a page whose filters are row-independent', () => {
    expect(assetPageHoldable({})).toBe(true)
    expect(assetPageHoldable({ market: 'core', token: '5' })).toBe(true)
  })

  it('builds whole under a value, revenue, identity or viewer filter', () => {
    expect(assetPageHoldable({ min: 100, unit: 'usd' })).toBe(false)
    expect(assetPageHoldable({ min: 1, unit: 'token' })).toBe(false)
    expect(assetPageHoldable({ minRevenue: 1 })).toBe(false)
    expect(assetPageHoldable({ identity: 'named' })).toBe(false)
    expect(assetPageHoldable({ viewerTagged: new Set(['0x01']) })).toBe(false)
  })

  it('merges only under a page the held rows can prove, else builds whole', () => {
    const rows = body(explorerService, 'async function heldAssetPageRows(')
    expect(rows).toContain('held.rows.filter(row => row.blockHeight <= cut)')
    expect(rows).toContain('if (merged.length >= limit || held.short)')
    expect(rows).toContain('if (!(error instanceof AssetPageAboveSaturated)) throw error')
    // Rebuilt whole on a timer, so a row landing later than the margin is bounded.
    expect(rows).toContain('now - held.fullAt < ASSET_PAGE_FULL_MS')
  })
})

// A read above a block also names the day the block fell in, so the month-partitioned
// asset-first sources prune every month before it instead of reading a granule per part.
describe('asset feed read above a block', () => {
  it('states the block and the day, on the source’s own alias', () => {
    expect(assetPageAboveSql({ block: 17961180, day: '2026-12-09' })).toBe("block_height > 17961180 AND block_timestamp >= '2026-12-09 00:00:00'")
    expect(assetPageAboveSql({ block: 17961180, day: '2026-12-09' }, 'w')).toBe("w.block_height > 17961180 AND w.block_timestamp >= '2026-12-09 00:00:00'")
  })

  it('falls back to the block alone for a day it cannot read', () => {
    expect(assetPageAboveSql({ block: 5, day: "2026-12-09' OR 1" })).toBe('block_height > 5')
  })

  it('bounds every above read through it', () => {
    const rows = body(explorerService, 'async function assetActivityRows(')
    expect(rows).toContain('const aboveBound = above ? assetPageAboveSql(above) : null')
    expect(rows).toContain('run(alias => assetPageAboveSql(above, alias), fetchN)')
    expect(rows).not.toContain('block_height > ${above.block}`')
  })
})

// A whole build reads the narrowest recent window that holds the page before it reads
// every source's newest thousand candidates across its history.
describe('asset feed recent window first', () => {
  it('starts at the narrowest window', () => {
    expect(nextRecentWindow(40, null)).toBe(ASSET_PAGE_RECENT_WINDOWS[0])
  })

  it('widens to the narrowest window that holds the page at twice the shorter one’s rate', () => {
    const [first, second, third, fourth] = ASSET_PAGE_RECENT_WINDOWS
    // Each window is eight times the last.
    expect([second / first, third / second, fourth / third]).toEqual([8, 8, 8])
    // 30 rows in the first window: 40 need a third more of it, so the next window.
    expect(nextRecentWindow(40, { span: first, rows: 30 })).toBe(second)
    // Two rows: 40 need twenty first windows, ten at twice the rate — the third.
    expect(nextRecentWindow(40, { span: first, rows: 2 })).toBe(third)
    // A later page needs proportionally more.
    expect(nextRecentWindow(120, { span: first, rows: 15 })).toBe(second)
    expect(nextRecentWindow(120, { span: first, rows: 3 })).toBe(third)
    // A few rows in the third window: a thin feed's burst can still fill the widest.
    expect(nextRecentWindow(40, { span: third, rows: 3 })).toBe(fourth)
  })

  it('reads a window with no rows as less than one row per its span', () => {
    const [first, , third, fourth] = ASSET_PAGE_RECENT_WINDOWS
    // 40 rows need at least 40 first windows, 20 at twice the rate: the third holds that.
    expect(nextRecentWindow(40, { span: first, rows: 0 })).toBe(third)
    expect(nextRecentWindow(40, { span: third, rows: 0 })).toBeNull()
    expect(nextRecentWindow(40, { span: fourth, rows: 39 })).toBeNull()
  })

  it('builds whole once no window could hold the page', () => {
    const [, , third, fourth] = ASSET_PAGE_RECENT_WINDOWS
    expect(nextRecentWindow(40, { span: third, rows: 2 })).toBeNull()
    expect(nextRecentWindow(120, { span: fourth, rows: 100 })).toBeNull()
  })

  it('returns a window only when it holds the page, else reads whole', () => {
    const first = body(explorerService, 'async function recentWindowFirst<Row>(')
    expect(first).toContain('const rows = await build({ block, day })')
    expect(first).toContain('if (rows.length >= want) return rows')
    // A saturated source stops the widening; the whole build answers.
    expect(first).toContain('if (!(error instanceof AssetPageAboveSaturated)) throw error')
    expect(first.trimEnd().endsWith('return build()')).toBe(true)
  })

  describe('the floor its swaps give a thin feed', () => {
    const HEAD = 20_000_000
    beforeAll(() => initExplorerService({ query: async () => ({ json: async () => [{ d: '2026-01-01' }] }) } as unknown as ClickHouseClient))
    // A feed as its rows' blocks, newest first; every read notes the block it was above.
    const feed = (rows: number[], saturates: (block: number) => boolean = () => false) => {
      const reads: (number | null)[] = []
      return {
        reads,
        build: async (above?: { block: number }) => {
          reads.push(above?.block ?? null)
          if (above && saturates(above.block)) throw new AssetPageAboveSaturated()
          return rows.filter(block => !above || block > above.block)
        },
      }
    }
    const every = (n: number, from: number, step: number) => Array.from({ length: n }, (_, i) => from - i * step)

    it('is read after the windows, and answers when it holds a full page', async () => {
      const rows = every(60, 15_000_000, 100_000)
      const { reads, build } = feed(rows)
      const page = await recentWindowFirst(HEAD, 25, build, async want => 15_000_000 - want * 4 * 25_000 - 1)
      expect(page.slice(0, 25)).toEqual(rows.slice(0, 25))
      expect(reads.at(-1)).toBe(12_499_999)
      expect(reads).not.toContain(null)
      expect(reads.slice(0, -1).every(block => block! > 12_499_999)).toBe(true)
    })

    it('is not asked for while a window answers', async () => {
      let asked = 0
      const { reads, build } = feed(every(60, HEAD - 1, 10))
      await recentWindowFirst(HEAD, 25, build, async () => { asked++; return 1 })
      expect([asked, reads.length]).toEqual([0, 1])
    })

    it('leaves a page it cannot fill, or a source saturates, to the whole build', async () => {
      const rows = every(60, 15_000_000, 100_000)
      const short = feed(rows)
      expect(await recentWindowFirst(HEAD, 25, short.build, async () => 14_000_000)).toEqual(rows)
      expect(short.reads.slice(-2)).toEqual([14_000_000, null])
      const full = feed(rows, block => block <= 14_000_000)
      expect(await recentWindowFirst(HEAD, 25, full.build, async () => 14_000_000)).toEqual(rows)
      expect(full.reads.slice(-2)).toEqual([14_000_000, null])
    })

    it('is not read where a window already gave its answer', async () => {
      // Inside a window that came up short.
      const thin = feed(every(60, 15_000_000, 100_000))
      await recentWindowFirst(HEAD, 25, thin.build, async () => HEAD - 1_000)
      expect(thin.reads).not.toContain(HEAD - 1_000)
      expect(thin.reads.at(-1)).toBeNull()
      // Below one a source saturated.
      const busy = feed([], () => true)
      await recentWindowFirst(HEAD, 25, busy.build, async () => HEAD - ASSET_PAGE_RECENT_WINDOWS[0])
      expect(busy.reads).toEqual([HEAD - ASSET_PAGE_RECENT_WINDOWS[0], null])
      // An asset with too few swaps has none.
      const quiet = feed([5])
      await recentWindowFirst(HEAD, 25, quiet.build, async () => null)
      expect(quiet.reads.filter(block => block == null)).toHaveLength(1)
    })

    it('stands only for a feed that shows every swap', () => {
      expect(assetPageSwapFloorApplies('all', undefined, {})).toBe(true)
      expect(assetPageSwapFloorApplies('trade', undefined, {})).toBe(true)
      expect(assetPageSwapFloorApplies('all', undefined, { min: undefined, token: '' })).toBe(true)
      for (const type of ['transfer', 'xcm', 'liquidity', 'mm', 'staking', 'vote', 'otc', 'intent', 'bond']) expect(assetPageSwapFloorApplies(type, undefined, {}), type).toBe(false)
      expect(assetPageSwapFloorApplies('trade', 'dca', {})).toBe(false)
      for (const filters of [{ min: 1 }, { token: '5' }, { minRevenue: 1 }, { market: 'core' }, { identity: 'named' as const }]) {
        expect(assetPageSwapFloorApplies('all', undefined, filters), JSON.stringify(filters)).toBe(false)
      }
    })
  })

  // A pool page merges its swaps with its share token's feed: once the swaps fill the
  // page, a share row older than the oldest swap's block cannot make the cut.
  it('reads a pool page\'s share feed only from its oldest swap block once the swaps fill it', () => {
    const swaps = [{ blockHeight: 100 }, { blockHeight: 90 }, { blockHeight: 95 }]
    expect(poolShareFloor(swaps, 3)).toBe(90)
    expect(poolShareFloor(swaps, 2)).toBe(90)
    expect(poolShareFloor(swaps, 4)).toBeNull()
    expect(poolShareFloor([], 0)).toBeNull()
    const pool = body(explorerService, 'export async function getPoolActivity(')
    expect(pool).toContain('const floor = poolShareFloor(swaps, limit)')
    expect(pool).toContain("?? await getAssetActivity(poolId, 'all', limit)")
    const from = body(explorerService, 'async function poolShareActivityFrom(')
    // At or above the floor: the read is strictly above the block before it.
    expect(from).toContain('const block = fromBlock - 1')
    expect(from).toContain("assetActivityRows(poolId, 'all', limit, undefined, {}, undefined, undefined, { block, day })")
    expect(from).toContain('if (error instanceof AssetPageAboveSaturated) return null')
  })

  it('serves the first page, later pages and undated filtered pages, never a dated window', () => {
    expect(body(explorerService, 'async function heldAssetPageRows(')).toContain('const rows = (await whole(head)).slice(0, limit)')
    const page = body(explorerService, 'async function assetActivityPage(')
    expect(page).toContain('recentWindowFirst(head, want, above => buildRows(want, above), swapFloor)')
    expect(page).toContain('const rows = await whole(offset + limit, head)')
    expect(page).toContain(": tw || type === 'transfer' ? await build() : await recentWindowFirst(await indexedRawHead(), offset + limit, build)")
  })
})

// The account-activity and liquidation lanes bound their scoped reads by the window's
// first day and never by a `to`: a window with no end is never closed, so the scoped
// feed stays keyed on the scope's own activity watermark.
describe('notification lanes read the scoped feed from the window’s first day', () => {
  it('passes the lower bound alone', () => {
    const fetch = body(evaluator, 'async function fetchTargetActivity(')
    expect(fetch).toContain('const own = { ownedPositions: false, ...opts }')
    expect(fetch.match(/filters, since, undefined, own\)/g)).toHaveLength(3)
    expect(body(evaluator, 'async function accountActivityMatches(')).toContain('const bounds = await windowDayBounds(window)')
    expect(evaluator).toContain("fetchTargetActivity(params[0].target, group[0].accountId, limit, filters, 'all', opts, bounds?.from)")
    expect(evaluator).toContain("fetchTargetActivity(target, group[0].accountId, limit, {}, 'mm', { revenue: true, ownedPositions: true }, bounds?.from)")
  })
})

// An account's Omnipool positions come from the account-first NFT events, re-checked
// against each NFT's current owner, never from the whole tables folded per request.
describe('per-account Omnipool position reconstruction', () => {
  it('starts from the account’s own NFT events and reads the folds by key', () => {
    const recon = body(explorerService, 'async function reconstructOmnipoolPositions(')
    expect(recon).toContain('FROM price_data.nft_owner_events_by_account')
    expect(recon).toContain('HAVING owner IN {accs:Array(String)}')
    expect(recon).toContain('WHERE deposit_id IN {ids:Array(String)} GROUP BY deposit_id')
    expect(recon).toContain('WHERE position_id IN {ids:Array(String)} GROUP BY position_id')
  })
})

// A lapsed exact hold re-installs its result while the scope's source marks stand,
// but only at a settled watermark and never past its maximum age.
describe('mark-revalidated exact holds', () => {
  it('wraps the located page and the held total', () => {
    expect(body(explorerService, 'async function heldLocatedActivityPage(')).toContain('markRevalidated(key, accounts, mark,')
    expect(body(explorerService, 'async function heldActivityTotal(')).toContain('markRevalidated(heldKey, accounts, mark,')
  })

  it('takes the marks before it builds and only reuses a young result', () => {
    const fn = body(explorerService, 'async function markRevalidated<T>(')
    expect(fn).toContain('(await indexedRawHead()) - mark < MARKED_HOLD_SETTLED_BLOCKS')
    expect(fn.indexOf('activitySourceMarksOf(')).toBeLessThan(fn.indexOf('const value = await build()'))
    expect(fn).toContain('Date.now() - prior.at < MARKED_HOLD_MAX_MS && sameSourceMarks(marks, prior.marks)')
  })

  // Kept only at a watermark the swap queue has drained past, never with a row still
  // waiting on a settlement, and never past a hold and a half of the old schedule.
  it('keeps only settled results, and only for two hours', () => {
    const fn = body(explorerService, 'async function markRevalidated<T>(')
    expect(fn.indexOf('await swapQueueDrainedTo(mark)')).toBeLessThan(fn.indexOf('const value = await build()'))
    expect(fn).toContain('if (marks && drained && keepable(value))')
    expect(explorerService).toMatch(/^const MARKED_HOLD_MAX_MS = 2 \* 3_600_000$/m)
    expect(body(explorerService, 'async function heldLocatedActivityPage(')).toContain('located => keep(located) && !located!.rows.some(awaitsSettlement)')
  })

  it('drops a held result the activity sweep recounted', () => {
    expect(body(explorerService, 'export function installActivityListTotal(')).toContain('markedHolds.delete(heldActivityTotalKey(key, mark))')
  })
})

// What settles after a row's block is restated whenever a page is served, without
// waiting on a load, and a held asset page never carries a row still waiting on it.
describe('settling annotations', () => {
  it('are restated at every serve, before the journeys', () => {
    const journeys = body(explorerService, 'async function applyXcmJourneys(')
    expect(journeys.indexOf('await refreshSettlingAnnotations(rows)')).toBeLessThan(journeys.indexOf('await applyFastRelaySources(rows)'))
    const refresh = body(explorerService, 'async function refreshSettlingAnnotations(')
    expect(refresh).toContain('const index = fastRelayStore.latest()')
    expect(refresh).not.toContain('await fastRelayIndex()')
  })

  it('re-read rather than carried on a held asset page, and page two installs page one', () => {
    const rows = body(explorerService, 'async function heldAssetPageRows(')
    expect(rows).toContain('const pending = held ? held.rows.filter(awaitsSettlement).map(row => row.blockHeight) : []')
    expect(rows).toContain('...pending.map(block => block - 1)')
    const page = body(explorerService, 'async function assetActivityPage(')
    expect(page).toContain('holdAssetFirstPage(firstKey, { head, fullAt: Date.now(), rows: rows.slice(0, limit), short: rows.length < limit })')
  })
})

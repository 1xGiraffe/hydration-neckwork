import { readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'
import {
  applyHistoricalUsd,
  bucketPriceWithLeadingFill,
  dailyClosesByBucket,
  windowClosesByBucket,
  earliestBucketPrice,
  eventValueAlternativesFilterSql,
  eventValueFilterSql,
  freshCloseSql,
  initExplorerService,
  weeklyBucketPrice,
} from '../src/services/explorerService.ts'
import { loadExplorerAssets } from '../src/services/explorerAssets.ts'
import { PRICE_LOOKBACK_DAYS, PRICE_LOOKBACK_SEC, priceIsFresh } from '../src/services/valuation.ts'
import { eventTimePricer } from '../src/data/services/eventTimePrices.ts'
import { hourlyFlowPricerFrom, flowCloseKey } from '../src/services/eventTimeCloses.ts'

// THE staleness rule: a price values an amount only when it became known at most
// PRICE_LOOKBACK_DAYS before the moment valued (counted from that moment's hour).
// Past it the asset is UNPRICED there — null, never 0 and never the last known
// price — on every surface: the explorer's SQL and TypeScript valuation, its
// bucketed histories, and the Data API.

const H = 3_600
const D = 86_400
const sec = (iso: string) => Date.parse(`${iso.replace(' ', 'T')}Z`) / 1000

describe('the bound', () => {
  it('is the explorer current-price rule: seven days', () => {
    expect(PRICE_LOOKBACK_DAYS).toBe(7)
    expect(PRICE_LOOKBACK_SEC).toBe(7 * D)
    // The current price map fills a quiet asset from a window of the same bound.
    const source = readFileSync(new URL('../src/services/explorerService.ts', import.meta.url), 'utf8')
    expect(source).toContain('cutoffHeightForWindow(PRICE_LOOKBACK_DAYS * 24, head)')
  })

  it('values a moment with a price no older than the bound, from the moment’s hour', () => {
    const at = sec('2026-11-30 17:43:30')
    const hour = sec('2026-11-30 17:00:00')
    expect(priceIsFresh(hour - H, at)).toBe(true)                 // the hour's own close
    expect(priceIsFresh(hour - 7 * D, at)).toBe(true)              // exactly the bound: in
    expect(priceIsFresh(hour - 7 * D - 1, at)).toBe(false)         // a second past it: out
    expect(priceIsFresh(sec('2026-07-02 03:00:00'), at)).toBe(false) // a feed stopped five months earlier
    expect(priceIsFresh(at + 1, at)).toBe(false)                   // never a later price
  })
})

describe('the SQL twin', () => {
  // A USD floor's thresholds are per registry asset.
  beforeAll(async () => {
    const registry = [{ asset_id: 0, symbol: 'HDX', name: 'Hydration', decimals: 12, parachain_id: null, origin_ecosystem: null, origin_chain_id: null, origin_asset_id: null }]
    await loadExplorerAssets({
      query: async ({ query }: { query: string }) => ({ json: async () => (query.includes('FROM price_data.assets FINAL') ? registry : []) }),
    } as unknown as ClickHouseClient)
  })

  it('keeps a matched close only within the bound, else 0 (what an unmatched join yields)', () => {
    expect(freshCloseSql('p', 'l.block_time'))
      .toBe('if(p.price_time >= toStartOfHour(l.block_time) - INTERVAL 7 DAY, p.close, toDecimal128(0, 12))')
  })

  // A USD floor is judged on the fresh close: a stale one is 0, which the floor's
  // "priced" test (close > 0) rejects, so a row the list shows without a value never
  // meets a floor. Aliases are matched on their alias's feed and bonds wrap the fresh
  // close in the bond rule, so both follow the rule through what they alias to.
  it('judges every USD floor on the fresh close, through aliases and bonds', () => {
    const one = eventValueFilterSql('asset_id', 'amount', 'block_timestamp', { min: 10, unit: 'usd' }, new Map(), 'v')
    expect(one.predicateSql).toContain(freshCloseSql('v', 'block_timestamp'))
    expect(one.predicateSql).not.toMatch(/toDecimal256\(v\.close/)
    expect(one.joinSql).toContain('AND v.asset_id = transform(toUInt32(asset_id)')
    const alts = eventValueAlternativesFilterSql(
      [{ assetExpr: 'asset_out', rawAmountExpr: 'amount_out', alias: 'o' }, { assetExpr: 'asset_in', rawAmountExpr: 'amount_in', alias: 'i' }],
      'block_timestamp', { min: 10, unit: 'usd' })
    expect(alts.predicateSql).toContain(freshCloseSql('o', 'block_timestamp'))
    expect(alts.predicateSql).toContain(freshCloseSql('i', 'block_timestamp'))
  })

  // Every read of a close matched out of the closes relation goes through the rule
  // (valuation.ts freshCloseSql); the only bare read left is the intent-window subset,
  // which materialises matched closes (with their price_time) for a relation whose
  // every consumer applies the rule.
  it('leaves no bare read of a matched close in the explorer', () => {
    const source = readFileSync(new URL('../src/services/explorerService.ts', import.meta.url), 'utf8')
    const bare = source.split('\n').flatMap((line, i) =>
      /\b(?:p|value_price|liq_price|out_price)\.close\b|\$\{alias\}\.close|\$\{leg\.alias\}\.close/.test(line) ? [`${i + 1}: ${line.trim()}`] : [])
    expect(bare).toHaveLength(1)
    expect(bare[0]).toContain('toString(p.close) AS close')
  })
})

// historicalCloses' ASOF read, answered the way ClickHouse answers it: the newest
// close known at or before each (feed, hour), passed through the rule exactly as
// freshCloseSql states it (else 0).
function closesClient(series: Record<number, Array<[string, string]>>) {
  const queries: string[] = []
  const client = {
    query: async ({ query }: { query: string }) => {
      // The oracle fill's set (oracleFill.ts) is loaded first; no reserve needs it here.
      if (query.includes('-- oracle-fill:')) return { json: async () => [] }
      queries.push(query)
      return {
        json: async () => [...query.matchAll(/\((\d+),'([^']+)'\)/g)].map(([, id, ts]) => {
          const at = sec(ts)
          const hit = (series[Number(id)] ?? []).filter(([t]) => sec(t) <= at).at(-1)
          return { asset_id: Number(id), ts, close: hit && priceIsFresh(sec(hit[0]), at) ? hit[1] : '0' }
        }),
      }
    },
  } as unknown as ClickHouseClient
  return { client, queries }
}

describe('event-time valuation (applyHistoricalUsd)', () => {
  // Ids used only here, so the process-wide close cache cannot answer from another test.
  const LIVE = 991_001
  const DEAD = 991_002 // feed stopped 2026-07-02 02:00 (its last close known at 03:00)
  const series = {
    [LIVE]: [['2026-11-30 17:00:00', '2']] as Array<[string, string]>,
    [DEAD]: [['2026-07-02 03:00:00', '56702.555']] as Array<[string, string]>,
  }

  it('reads the closes through the rule and no further back than it', async () => {
    const { client, queries } = closesClient(series)
    initExplorerService(client)
    const row = { timestamp: '2026-11-30 17:43:30', valueUsd: 810.11 as number | null }
    await applyHistoricalUsd([row], r => ({ assetId: DEAD, decimals: 8, raw: '1428695', ts: r.timestamp }))
    expect(queries[0]).toContain(freshCloseSql('p', 'toDateTime(ev.ts)'))
    // The batch's own hours bound the relation: the older-close search reaches back
    // the bound from its oldest hour and no further.
    expect(queries[0]).toContain("day >= toStartOfDay(toStartOfHour(toDateTime('2026-11-30 17:00:00')) - INTERVAL 1 HOUR - INTERVAL 7 DAY)")
    // A leg five months after its feed stopped is unpriced.
    expect(row.valueUsd).toBeNull()
  })

  it('values a leg while its feed is live, and the same feed before it stopped', async () => {
    initExplorerService(closesClient(series).client)
    const recent = { timestamp: '2026-11-30 17:43:30', valueUsd: null as number | null }
    const before = { timestamp: '2026-07-05 10:00:00', valueUsd: null as number | null }
    await applyHistoricalUsd([recent], r => ({ assetId: LIVE, decimals: 12, raw: '3000000000000', ts: r.timestamp }))
    await applyHistoricalUsd([before], r => ({ assetId: DEAD, decimals: 8, raw: '100000000', ts: r.timestamp }))
    expect(recent.valueUsd).toBeCloseTo(6)
    expect(before.valueUsd).toBeCloseTo(56702.555) // 3 days after its last close: within the bound
  })

  // A sum of legs with one unpriced leg is no value at all (never the priced part as if
  // whole); an alternatives pick passes to the next leg that prices.
  it('nulls a sum with a stale leg, and lets an alternatives pick fall to the priced leg', async () => {
    initExplorerService(closesClient(series).client)
    const ts = '2026-11-30 17:43:30'
    const both = { valueUsd: 1 as number | null }
    const either = { valueUsd: null as number | null }
    await applyHistoricalUsd([both], () => [
      { assetId: LIVE, decimals: 12, raw: '1000000000000', ts },
      { assetId: DEAD, decimals: 8, raw: '100000000', ts },
    ])
    await applyHistoricalUsd([either], () => ({ alternatives: [
      { assetId: DEAD, decimals: 8, raw: '100000000', ts },
      { assetId: LIVE, decimals: 12, raw: '1000000000000', ts },
    ] }))
    expect(both.valueUsd).toBeNull()
    expect(either.valueUsd).toBeCloseTo(2)
  })

  // An aToken or duplicate values through its alias's feed, so it is unpriced exactly
  // when the alias is: stHDX (670) and GIGAHDX through it read HDX's (0) series.
  it('applies the rule to an alias through the feed it aliases to', async () => {
    initExplorerService(closesClient({ 0: [['2026-11-01 00:00:00', '0.01']] }).client)
    const fresh = { valueUsd: null as number | null }
    const stale = { valueUsd: 5 as number | null }
    await applyHistoricalUsd([fresh], () => ({ assetId: 670, decimals: 12, raw: '1000000000000', ts: '2026-11-05 00:00:00' }))
    await applyHistoricalUsd([stale], () => ({ assetId: 670, decimals: 12, raw: '1000000000000', ts: '2026-11-09 00:00:00' }))
    expect(fresh.valueUsd).toBeCloseTo(0.01)
    expect(stale.valueUsd).toBeNull()
  })
})

describe('bucketed histories', () => {
  const end = (b: number) => (1_000 + b) * D * 1000
  // Daily candles for days 1000..1002 (closed at the next midnight), then the feed stops.
  const candles = [1000, 1001, 1002].map(day => ({ closedAt: (day + 1) * D * 1000, px: day - 999 }))

  it('carries a daily close at most the bound, then leaves the bucket unpriced', () => {
    const byBucket = dailyClosesByBucket(candles, 15, end)
    expect(byBucket.get(0)).toBeUndefined()     // no candle closed by the first bucket's end
    expect(byBucket.get(3)).toBe(3)
    expect(byBucket.get(10)).toBe(3)            // 7 days after the last close: in
    expect(byBucket.get(11)).toBeUndefined()    // 8 days: unpriced, never the last close
  })

  it('back-fills only the leading buckets, never a stale one', () => {
    const byBucket = dailyClosesByBucket(candles, 15, end)
    expect(bucketPriceWithLeadingFill(byBucket, 0, earliestBucketPrice)).toBe(1)
    expect(bucketPriceWithLeadingFill(byBucket, 11, earliestBucketPrice)).toBe(0)
    expect(bucketPriceWithLeadingFill(undefined, 0, earliestBucketPrice)).toBe(0)
  })

  // A zoomed chart is a finer look at the same history, so at an instant both plot it
  // must take the price the whole history takes, whatever its own span happens to hold.
  it('prices a window as the whole history prices the same instants', () => {
    const grid = (firstEndDay: number, stepDays: number, N: number) => ({ N, endSec: (b: number) => (firstEndDay + b * stepDays) * D })
    const priceOf = (series: ReadonlyMap<number, number>, b: number) => bucketPriceWithLeadingFill(series, b, earliestBucketPrice)
    // Priced from day 1100 on, silent from 1110 to 1200, then priced again.
    const days = [...Array.from({ length: 10 }, (_, i) => 1100 + i), ...Array.from({ length: 10 }, (_, i) => 1200 + i)]
    const feed = days.map(day => ({ closedAt: (day + 1) * D * 1000, px: day - 1000 }))
    const whole = grid(1000, 10, 25)
    const full = dailyClosesByBucket(feed, whole.N, b => whole.endSec(b) * 1000)
    for (const [name, first, last] of [['before the first price', 1020, 1060], ['over the first price', 1080, 1120], ['in the gap', 1130, 1170], ['out of the gap', 1150, 1220]] as const) {
      const bk = grid(first, 2, (last - first) / 2)
      const zoomed = windowClosesByBucket(feed, bk, whole)
      let shared = 0
      for (let b = 0; b <= bk.N; b++) {
        const at = (bk.endSec(b) - whole.endSec(0)) / (10 * D)
        if (!Number.isInteger(at)) continue
        shared++
        expect(priceOf(zoomed, b), `${name}, day ${bk.endSec(b) / D}`).toBe(priceOf(full, at))
      }
      expect(shared, name).toBeGreaterThan(3)
    }
    // Back-filled before the first price, and nothing in the gap: a later close is no price for it.
    expect(priceOf(windowClosesByBucket(feed, grid(1020, 2, 5), whole), 0)).toBe(109)
    expect(priceOf(windowClosesByBucket(feed, grid(1150, 2, 35), whole), 0)).toBe(0)
    expect(priceOf(windowClosesByBucket([], grid(1150, 2, 3), whole), 0)).toBe(0)
  })

  // The pricing above is only as good as what the read hands it: the grid of the whole
  // history, taken before the window narrows the range, and the closes over all of it.
  it('reads a window its closes over the whole history', () => {
    const source = readFileSync(new URL('../src/services/explorerService.ts', import.meta.url), 'utf8')
    expect(source).toContain('  const all = { ...rng }\n  if (window) {\n')
    expect(source).toContain('return { list, rng, clock, bk, whole: window ? gridOver(all) : bk }')
    expect(source).toContain('query_params: { priceStart: formatUtcSeconds(whole.endSec(0)), priceEnd: formatUtcSeconds(whole.endSec(whole.N)) },')
    expect(source).toContain('? windowClosesByBucket(candles, bk, whole)')
  })

  it('values a sparkline week only at its own weekly close', () => {
    const weeks = new Map([[2, 5], [3, 6]])
    expect(weeklyBucketPrice(weeks, 0)).toBe(5)
    expect(weeklyBucketPrice(weeks, 3)).toBe(6)
    expect(weeklyBucketPrice(weeks, 4)).toBe(0)
  })
})

describe('the same rule on the other surfaces', () => {
  it('the explorer’s hourly flow pricer', () => {
    const hour = sec('2026-11-30 17:00:00')
    const closes = new Map([
      [flowCloseKey(991_101, hour), { closedAt: hour - 7 * D, close: 2_000_000_000_000n }],
      [flowCloseKey(991_102, hour), { closedAt: hour - 7 * D - H, close: 2_000_000_000_000n }],
    ])
    const pricer = hourlyFlowPricerFrom(closes)
    expect(pricer.usd(991_101, 10n ** 12n, hour)).not.toBeNull()
    expect(pricer.usd(991_102, 10n ** 12n, hour)).toBeNull()
  })

  it('the Data API’s event-time pricer', async () => {
    const at = sec('2026-11-30 17:43:30')
    const lastClose = sec('2026-11-23 17:00:00') // the bound from the event's hour
    const client = {
      query: async () => ({ json: async () => [{ asset_id: 991_201, price_time: lastClose, close: '2' }] }),
    } as unknown as ClickHouseClient
    const pricer = await eventTimePricer(client, [991_201], at, at + D)
    expect(pricer.usdAt(991_201, 10n ** 12n, at)).not.toBeNull()
    expect(pricer.usdAt(991_201, 10n ** 12n, at + H)).toBeNull()
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CROSS_SCALE,
  CrossWindowTooWideError,
  HELD_CANDLES_MAX,
  heldCrossCandleCount,
  joinCrossPieces,
  MAX_CROSS_BLOCKS,
  resetHeldCrossCandlesForTests,
  queryCrossPairCandles,
} from '../src/services/crossPair.ts'

// One derivation of a cross-pair candle, for every surface that serves one.
//
// The rule it exists to enforce: a cross rate is the per-block ratio aggregated,
// never the two assets' stored candles divided. `ohlc_*` aggregates each ASSET on
// its own, so a bucket keeps max(base) and min(quote) with no record of which
// observation went with which — and their quotient is a rate assembled from two
// different moments. It only ever widens the candle, without bound on a pair whose
// ratio is near-constant: BIL quoted in HOLLAR measured a 0.0134 % hourly wick
// against a true range of exactly zero.

const ROWS = [{
  price_partition: 197001,
  interval_start: '2026-06-24 00:00:00',
  open: '200.000000000000000000', high: '260.000000000000000000',
  low: '190.000000000000000000', close: '225.000000000000000000',
  volume_buy: '100', volume_sell: '50', volume_total: '150',
  top_base_price: '1.5',
}]

function fakeClient(range: { from_block: number; to_block: number } | null = { from_block: 1, to_block: 1_000 }) {
  const seen: { query: string; params: Record<string, unknown>; settings?: Record<string, unknown> }[] = []
  const client = {
    seen,
    query: vi.fn(async ({ query, query_params, clickhouse_settings }: {
      query: string; query_params?: Record<string, unknown>; clickhouse_settings?: Record<string, unknown>
    }) => {
      seen.push({ query, params: query_params ?? {}, settings: clickhouse_settings })
      if (query.includes('min(block_height) AS from_block')) {
        return { json: async () => (range ? [range] : [{ from_block: null, to_block: null }]) }
      }
      return { json: async () => ROWS }
    }),
  }
  return client
}

const WINDOW = {
  baseId: 5, quoteId: 0,
  startTime: new Date('2026-06-24T00:00:00Z'),
  endTime: new Date('2026-06-24T02:00:00Z'),
  interval: '1h' as const,
}

describe('the cross-pair candle', () => {
  it('divides in decimal arithmetic, never through a double', async () => {
    const client = fakeClient()
    await queryCrossPairCandles(client as never, WINDOW)
    const cross = client.seen.find(s => s.query.includes('INNER JOIN price_data.prices'))!
    // `toFloat64(a)/toFloat64(b)` would cap the quotient at a double's ~15-17
    // significant digits, and the pair route publishes 18. The dividend is widened
    // to CROSS_SCALE first because a decimal quotient takes the DIVIDEND's scale:
    // dividing the raw Decimal(38,12) columns would silently publish 12 digits.
    expect(cross.query).toContain(`, ${CROSS_SCALE}) / quote.usd_price)`)
    expect(cross.query).not.toContain('divideDecimal(')
    expect(cross.query).not.toContain('toFloat64')
    // ...and the result must reach the caller as text, or JSON.parse turns every
    // price back into the double the decimal division just avoided.
    expect(cross.settings?.output_format_json_quote_decimals).toBe(1)
  })

  it('takes its extremes from the ratio, not from each leg separately', async () => {
    const client = fakeClient()
    const [candle] = await queryCrossPairCandles(client as never, WINDOW)
    const cross = client.seen.find(s => s.query.includes('INNER JOIN price_data.prices'))!
    // min/max of the quotient, computed after the legs are paired at the block.
    const [, ratio] = /max\((.*)\) AS high/.exec(cross.query)!
    expect(ratio).toContain('/ quote.usd_price')
    expect(cross.query).toContain(`min(${ratio}) AS low`)
    expect(candle).toMatchObject({ open: '200.000000000000000000', high: '260.000000000000000000', low: '190.000000000000000000' })
    // The band always contains the two points it is a range for.
    expect(Number(candle.low)).toBeLessThanOrEqual(Number(candle.open))
    expect(Number(candle.high)).toBeGreaterThanOrEqual(Number(candle.close))
  })

  // A 128-bit quotient that overflows is a wrong number, not an error: from a base
  // price of 1e8 the answer must be the 256-bit one.
  describe('in 128 bits', () => {
    const reading = async (...topPrices: string[]) => {
      const seen: string[] = []
      const client = {
        query: async ({ query }: { query: string }) => ({
          json: async () => {
            if (query.includes('AS from_block')) return [{ from_block: 1, to_block: 1_000 }]
            seen.push(query)
            const close = query.includes('toDecimal256(') ? 'wide' : 'narrow'
            return topPrices.map((top_base_price, i) => ({ ...ROWS[0], interval_start: `2026-06-24 0${i}:00:00`, close, top_base_price }))
          },
        }),
      }
      const candles = await queryCrossPairCandles(client as never, WINDOW)
      return { seen, closes: candles.map(c => c.close) }
    }

    it('divides once while every base price is under the limit', async () => {
      const { seen, closes } = await reading('99999999.999999999999', '0')
      expect(closes).toEqual(['narrow', 'narrow'])
      expect(seen).toHaveLength(1)
    })

    it('discards the answer for the 256-bit one when any candle read a price at the limit', async () => {
      for (const top of ['100000000', '100000000.000000000001', '99999999999999999999999999.999999999999']) {
        const { seen, closes } = await reading('1.5', top)
        expect(closes).toEqual(['wide', 'wide'])
        expect(seen).toHaveLength(2)
      }
    })

    it('never widens a price at the limit, and never divides by a zero quote', async () => {
      const { seen } = await reading('100000000')
      expect(seen[0]).toContain('if(abs(base.usd_price) < 100000000, base.usd_price, toDecimal128(0, 12))')
      for (const query of seen) {
        expect(query).toContain('AND quote.usd_price > 0')
        expect(query).toContain('max(abs(base.usd_price)) AS top_base_price')
      }
    })
  })

  // Reading `prices` by timestamp alone scans every row the asset ever had: measured
  // on a 2 h window, 3.65 M rows against 78 k once the block range is applied to the
  // table's own sort key. The bound is what makes this affordable per request.
  it('bounds the read on block_height, the table sort key', async () => {
    const client = fakeClient({ from_block: 4_000, to_block: 4_500 })
    await queryCrossPairCandles(client as never, WINDOW)
    const cross = client.seen.find(s => s.query.includes('INNER JOIN price_data.prices'))!
    expect(cross.query).toContain('base.block_height BETWEEN {from_block:UInt32} AND {to_block:UInt32}')
    expect(cross.query).toContain('quote.block_height BETWEEN {from_block:UInt32} AND {to_block:UInt32}')
    expect(cross.params).toMatchObject({ from_block: 4_000, to_block: 4_500 })
    // A runaway query must fail rather than take the box down with it.
    expect(cross.settings?.max_memory_usage).toBeDefined()
    expect(cross.settings?.max_threads).toBeDefined()
  })

  // `prices.block_timestamp` is `DEFAULT toDateTime(0)` and was only populated from
  // block 13,067,140 (2026-07-10) on; 89 % of the table's 184 M rows still hold the
  // default. Bucketing or filtering on it drops nearly all history without an error
  // — HDX/DOT went from 142 weekly candles to 69, with holes through 2026-06 — so a
  // block's time may only ever come from `blocks`.
  it('never reads a block time from `prices`, only from `blocks`', async () => {
    const client = fakeClient({ from_block: 4_000, to_block: 4_500 })
    await queryCrossPairCandles(client as never, WINDOW)
    const cross = client.seen.find(s => s.query.includes('INNER JOIN price_data.prices'))!
    expect(cross.query).not.toContain('base.block_timestamp')
    expect(cross.query).not.toContain('quote.block_timestamp')
    expect(cross.query).toContain('FROM price_data.blocks')
  })

  // The grid is one row per candle, so the bucket lookup binary-searches a handful
  // of rows. Joining `blocks` per block instead hashes all 14.7 M of them and peaks
  // at 1.44 GiB over full history — above this module's own 1 GB ceiling, which
  // makes the cheap shape a correctness requirement, not just a fast one.
  it('resolves the bucket through a per-candle grid, not a per-block join', async () => {
    const client = fakeClient({ from_block: 4_000, to_block: 4_500 })
    await queryCrossPairCandles(client as never, WINDOW)
    const cross = client.seen.find(s => s.query.includes('INNER JOIN price_data.prices'))!
    expect(cross.query).toContain('min(block_height) AS bucket_first_block')
    expect(cross.query).toContain('ASOF INNER JOIN grid')
    expect(cross.query).toContain('base.block_height >= g.bucket_first_block')
    // The grid reads only the blocks the window already bounded.
    expect(cross.query).toContain('WHERE block_height BETWEEN {from_block:UInt32} AND {to_block:UInt32}')
  })

  it('refuses a window wider than the block budget instead of reading it', async () => {
    const client = fakeClient({ from_block: 1, to_block: MAX_CROSS_BLOCKS + 1 })
    await expect(queryCrossPairCandles(client as never, WINDOW)).rejects.toThrow(CrossWindowTooWideError)
    // Refused before the join, not during it.
    expect(client.seen.some(s => s.query.includes('INNER JOIN price_data.prices'))).toBe(false)
  })

  it('answers a window the chain has no blocks in with an empty series', async () => {
    const client = fakeClient(null)
    await expect(queryCrossPairCandles(client as never, WINDOW)).resolves.toEqual([])
    expect(client.seen.some(s => s.query.includes('INNER JOIN price_data.prices'))).toBe(false)
  })

  // The candle views drop a leading bucket that the window only partly covers, so
  // its open and volume cannot depend on where the request happened to start. Both
  // paths have to agree on the first candle or one request gets two answers.
  it('drops a leading bucket the window only partly covers', async () => {
    const client = fakeClient()
    const late = { ...WINDOW, startTime: new Date('2026-06-24T00:00:01Z') }
    expect(await queryCrossPairCandles(client as never, late)).toEqual([])
    expect(await queryCrossPairCandles(client as never, WINDOW)).toHaveLength(1)
  })
})

// `prices` is partitioned by height, so a bucket can span two partitions; its
// pieces join into the candle the whole read would give.
describe('joining the pieces of a candle', () => {
  const piece = (intervalStart: number, open: string, high: string, low: string, close: string, buy: string, sell: string, total: string) =>
    ({ intervalStart, open, high, low, close, volumeBuy: buy, volumeSell: sell, volumeTotal: total })

  it('takes the first open, the last close, the widest range and the exact volume', () => {
    expect(joinCrossPieces([
      piece(0, '1', '9.5', '1', '2', '1', '1', '2'),
      piece(3600, '2', '10.000000000000000001', '1.9', '3', '99999999999999999999.000000000001', '0.4', '99999999999999999999.400000000001'),
      piece(3600, '3', '9.9', '1.899999999999999999', '4', '0.999999999999', '0.6', '1.599999999999'),
      piece(3600, '4', '10', '2', '5', '0', '0', '0'),
    ])).toEqual([
      piece(0, '1', '9.5', '1', '2', '1', '1', '2'),
      piece(3600, '2', '10.000000000000000001', '1.899999999999999999', '5', '100000000000000000000', '1', '100000000000000000001'),
    ])
  })
})

describe('finished partitions', () => {
  // Partitions 197611 (216,000 blocks), 197612 (223,200) and 197701, one-day candles.
  const P0 = Date.UTC(1976, 10, 1) / 12_000, P1 = Date.UTC(1976, 11, 1) / 12_000, P2 = Date.UTC(1977, 0, 1) / 12_000
  const HEAD = P2 + 5_000
  const DAY = 86_400
  let signatures: Record<string, string>
  let blocksVersion: string
  let missingBlocks: number
  let reads: Array<{ base: number; from: number; to: number }>
  let perPartition: number

  const client = {
    query: async ({ query, query_params: q = {} }: { query: string; query_params?: Record<string, number> }) => ({
      json: async () => {
        if (query.includes('cross-pair:partitions')) return [
          { t: 'blocks', p: 0, signature: blocksVersion },
          ...Object.entries(signatures).map(([p, signature]) => ({ t: 'prices', p: Number(p), signature })),
        ]
        if (query.includes('cross-pair:complete-blocks')) return [{ p: 197611, n: P1 - P0 }, { p: 197612, n: P2 - P1 - missingBlocks }]
          .filter(r => r.p >= (q.from_block! < P1 ? 197611 : 197612))
        if (query.includes('AS from_block')) return [{ from_block: P0 + 100, to_block: HEAD }]
        reads.push({ base: q.base_id!, from: q.from_block!, to: q.to_block! })
        return [[P0, 197611], [P1, 197612], [P2, 197701]].filter(([lo]) => lo! >= q.from_block! || lo === P2).flatMap(([, p]) =>
          Array.from({ length: perPartition }, (_, i) => ({
            price_partition: p, interval_start: new Date((p! % 100 * 40_000 + i) * DAY * 1000).toISOString().slice(0, 19).replace('T', ' '),
            open: signatures[p!] ?? '1', high: '2', low: '1', close: '1', volume_buy: '1', volume_sell: '1', volume_total: '2', top_base_price: '1',
          }))).sort((a, b) => a.interval_start.localeCompare(b.interval_start))
      },
    }),
  } as never
  const query = (baseId = 5) => queryCrossPairCandles(client, { baseId, quoteId: 0, startTime: new Date(0), endTime: new Date(1e12), interval: '1d' })

  beforeEach(() => {
    resetHeldCrossCandlesForTests()
    signatures = { 197611: '11', 197612: '12', 197701: '1' }
    blocksVersion = '0'
    missingBlocks = 0
    reads = []
    perPartition = 1
  })

  it('are read whole once, then only the newest partition is read', async () => {
    const first = await query()
    signatures[197701] = '1.5'
    const second = await query()
    // The first read starts at its partition's first block, not at the window's.
    expect(reads.map(r => [r.from, r.to])).toEqual([[P0, HEAD], [P2, HEAD]])
    expect(second.map(c => c.open).sort()).toEqual(['1.5', '11', '12'])
    expect(first).toHaveLength(3)
  })

  it('are read again as soon as their parts change, from the first one that did', async () => {
    await query()
    signatures[197612] = '12.5'
    expect((await query()).map(c => c.open)).toContain('12.5')
    signatures[197611] = '11.5'
    expect((await query()).map(c => c.open)).toContain('11.5')
    expect(reads.map(r => r.from)).toEqual([P0, P1, P0])
  })

  it('are read again after a mutation of `blocks`, and never held while a block is missing', async () => {
    missingBlocks = 1
    await query()
    await query()
    missingBlocks = 0
    await query()
    await query()
    blocksVersion = '7'
    await query()
    expect(reads.map(r => r.from)).toEqual([P0, P1, P1, P2, P0])
  })

  it('stay within the candle budget, dropping the pair read longest ago', async () => {
    perPartition = HELD_CANDLES_MAX / 5
    await query(5)
    await query(6)
    await query(5)
    await query(7)
    expect(heldCrossCandleCount()).toBeLessThanOrEqual(HELD_CANDLES_MAX)
    reads = []
    await query(5)
    await query(6)
    expect(reads.map(r => [r.base, r.from])).toEqual([[5, P2], [6, P0]])
  })
})

import { describe, expect, it } from 'vitest'
import {
  buildComposition,
  buildParamEvents,
  carrySeries,
  decodePegSource,
  drawableSeries,
  foldTopSeries,
  rankPools,
  selectCompositionSeries,
  tradableFlags,
  type AssetLiquiditySeries,
} from '../src/services/poolService.ts'
import type { PriceInfo } from '../src/services/explorerService.ts'

const prices = (entries: [number, number][]): Map<number, PriceInfo> =>
  new Map(entries.map(([id, price]) => [id, { price, change24h: 0 }]))

describe('buildComposition', () => {
  // Unregistered test asset ids fall back to 12 decimals in the registry.
  it('values every leg and computes USD shares when all legs are priced', () => {
    const { entries, tvlUsd } = buildComposition(prices([[7, 2], [9, 1]]), [
      { assetId: 7, raw: 1_000_000_000_000n },   // 1.0 → $2
      { assetId: 9, raw: 2_000_000_000_000n },   // 2.0 → $2
    ])
    expect(tvlUsd).toBeCloseTo(4)
    expect(entries[0].sharePct).toBeCloseTo(50)
    expect(entries[1].usd).toBeCloseTo(2)
    expect(entries[0].amount).toBe('1000000000000')
  })

  it('returns null TVL and null shares when any leg is unpriced — never a partial sum', () => {
    const { entries, tvlUsd } = buildComposition(prices([[7, 2]]), [
      { assetId: 7, raw: 1_000_000_000_000n },
      { assetId: 9, raw: 2_000_000_000_000n },
    ])
    expect(tvlUsd).toBeNull()
    expect(entries[0].usd).toBeCloseTo(2)   // the priced leg keeps its own value
    expect(entries[0].sharePct).toBeNull()
    expect(entries[1].usd).toBeNull()
  })
})

describe('tradableFlags', () => {
  // The full operation names, so a bitmask reads the same on /explorer/omnipool
  // and /explorer/security — these used to be 'Add'/'Remove' here and
  // 'Add liquidity'/'Remove liquidity' there, out of two copies of one function.
  it('decodes the omnipool bitflags', () => {
    expect(tradableFlags(15)).toEqual(['Sell', 'Buy', 'Add liquidity', 'Remove liquidity'])
    expect(tradableFlags(11)).toEqual(['Sell', 'Buy', 'Remove liquidity'])
    expect(tradableFlags(8)).toEqual(['Remove liquidity'])
    expect(tradableFlags(3)).toEqual(['Sell', 'Buy'])
    expect(tradableFlags(1)).toEqual(['Sell'])
    expect(tradableFlags(0)).toEqual(['Frozen'])
  })
})

describe('carrySeries', () => {
  const grid = ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04', '2026-01-05']

  it('carries the last value forward only inside the sampled range', () => {
    const points = new Map([['2026-01-02', 10], ['2026-01-04', 20]])
    expect(carrySeries(grid, points)).toEqual([null, 10, 10, 20, null])
  })

  it('extends a live series to lastDay but never before its first sample', () => {
    const points = new Map([['2026-01-02', 10]])
    expect(carrySeries(grid, points, '2026-01-05')).toEqual([null, 10, 10, 10, 10])
  })

  it('a destroyed series ends at its last sample instead of forward-filling to now', () => {
    const points = new Map([['2026-01-01', 5], ['2026-01-02', 7]])
    expect(carrySeries(grid, points)).toEqual([5, 7, null, null, null])
  })
})

describe('drawableSeries', () => {
  const s = (key: string, amounts: (number | null)[]): AssetLiquiditySeries => ({
    key, label: key, amounts, usd: amounts.map(a => (a == null ? null : a * 2)),
  })

  it('drops a source with nothing to draw in the window, keeping the ones that have a point', () => {
    // A pool created after the last closed bucket, or one that died before the
    // window, has an all-null series: publishing it puts a legend entry and a
    // flat baseline band on the chart for a pool that was not there.
    expect(drawableSeries([s('omnipool', [1, 2]), s('v3:new', [null, null]), s('xyk:dead', [null, null])]).map(x => x.key))
      .toEqual(['omnipool'])
    // A source with a single point stays: that is the pool's whole life so far.
    expect(drawableSeries([s('v3:new', [null, 5])]).map(x => x.key)).toEqual(['v3:new'])
    // A zero-valued point is a measurement, not an absence.
    expect(drawableSeries([s('drained', [null, 0])]).map(x => x.key)).toEqual(['drained'])
  })
})

describe('foldTopSeries', () => {
  const s = (key: string, amounts: (number | null)[]): AssetLiquiditySeries => ({
    key, label: key, amounts, usd: amounts.map(a => (a == null ? null : a * 2)),
  })

  it('keeps the top N by peak amount and folds the rest into Other', () => {
    const folded = foldTopSeries([s('a', [1, 2]), s('b', [9, 1]), s('c', [3, 3]), s('d', [0, 1])], 2)
    expect(folded.map(x => x.key)).toEqual(['b', 'c', 'other'])
    const other = folded[2]
    expect(other.amounts).toEqual([1, 3])   // a + d, null-safe
    expect(other.usd).toEqual([2, 6])
  })

  it('leaves small sets untouched', () => {
    const input = [s('a', [1]), s('b', [2])]
    expect(foldTopSeries(input, 5)).toBe(input)
  })

  it('treats all-null buckets in the fold as null, not zero', () => {
    const folded = foldTopSeries([s('a', [5, 5]), s('b', [4, 4]), s('c', [null, 1]), s('d', [null, null])], 2)
    const other = folded[2]
    expect(other.amounts).toEqual([null, 1])
  })
})

describe('decodePegSource', () => {
  it('decodes the Bifrost oracle source of the GDOT pool', () => {
    const info = decodePegSource({ __kind: 'Oracle', value: ['0x626966726f73746f', { __kind: 'LastBlock' }, 5] })
    expect(info).toMatchObject({ kind: 'oracle', source: 'Bifrost', period: 'LastBlock' })
    expect(info?.oracleAsset?.assetId).toBe(5)
  })

  it('decodes MMOracle and Value sources', () => {
    expect(decodePegSource({ __kind: 'MMOracle', value: '0xa317cebde7f948e132fdd177e5002a1dd2c2cb21' }))
      .toMatchObject({ kind: 'mmOracle', address: '0xa317cebde7f948e132fdd177e5002a1dd2c2cb21' })
    expect(decodePegSource({ __kind: 'Value', value: ['1', '1'] })).toEqual({ kind: 'value' })
  })

  it('returns null on garbage', () => {
    expect(decodePegSource(null)).toBeNull()
    expect(decodePegSource({})).toBeNull()
  })
})

describe('buildParamEvents', () => {
  it('summarizes the real GDOT parameter history newest-first', () => {
    const events = buildParamEvents([
      {
        block_height: 7347000, block_timestamp: '2025-04-01 00:00:00', event_name: 'Stableswap.PoolCreated',
        args_json: JSON.stringify({ poolId: 690, assets: [15, 1001], amplification: 22, fee: 690, peg: { source: [{ __kind: 'Oracle', value: ['0x626966726f73746f', { __kind: 'LastBlock' }, 5] }, { __kind: 'Value', value: ['1', '1'] }], maxPegUpdate: 1000000, current: [['1', '1'], ['1', '1']] } }),
      },
      {
        block_height: 7422222, block_timestamp: '2025-04-06 00:00:00', event_name: 'Stableswap.AmplificationChanging',
        args_json: JSON.stringify({ poolId: 690, currentAmplification: 22, finalAmplification: 100, startBlock: 7422222, endBlock: 7441722 }),
      },
      {
        block_height: 7500000, block_timestamp: '2025-04-11 00:00:00', event_name: 'Stableswap.PoolMaxPegUpdateUpdated',
        args_json: JSON.stringify({ poolId: 690, maxPegUpdate: 120 }),
      },
    ])
    expect(events.map(e => e.kind)).toEqual(['max-peg-update', 'amplification', 'created'])
    expect(events[1].summary).toContain('from 22 to 100')
    expect(events[2].summary).toContain('with price pegs')
    expect(events[0].summary).toContain('per block')
  })

  it('summarizes fee updates as percentages', () => {
    const [e] = buildParamEvents([
      { block_height: 1, block_timestamp: '2025-01-01 00:00:00', event_name: 'Stableswap.FeeUpdated', args_json: '{"poolId":102,"fee":200}' },
    ])
    expect(e.summary).toBe('Fee set to 0.02%')
  })
})

// Composition bands must survive a full rotation of the pool: an asset that
// dominated years ago but has left (DOT) and a young asset that is large today
// both get their own band; ranking by the endpoint would erase the past era,
// ranking by peak USD would erase the present one under a shrunken TVL.
describe('selectCompositionSeries — peak-share band selection', () => {
  it('keeps a delisted asset that once dominated AND a small-peak current leader', () => {
    const usd = new Map<number, (number | null)[]>([
      // dominated the first half at a 10x larger pool, gone since
      [5, [900, 900, null, null]],
      // steady old backdrop
      [0, [100, 100, 10, 10]],
      // young leader: small in absolute terms, most of the pool today
      [222, [null, null, 60, 60]],
      // never material anywhere
      [99, [5, 5, 2, 2]],
    ])
    const { ids, restIds } = selectCompositionSeries(usd, 4, 3)
    expect(new Set(ids)).toEqual(new Set([5, 0, 222]))
    expect(restIds).toEqual([99])
  })

  it('orders selected bands by total contribution so long-lived assets stack at the bottom', () => {
    const usd = new Map<number, (number | null)[]>([
      [222, [null, 60, 60]],   // peak share 60/72 — highest, but small integral
      [0, [100, 10, 10]],      // big integral
      [5, [50, 2, 2]],
    ])
    const { ids } = selectCompositionSeries(usd, 3, 3)
    expect(ids).toEqual([0, 222, 5])
  })

  it('breaks peak-share ties deterministically by asset id', () => {
    const usd = new Map<number, (number | null)[]>([[7, [50]], [3, [50]]])
    const { ids } = selectCompositionSeries(usd, 1, 1)
    expect(ids).toEqual([3])
  })
})

describe('selectCompositionSeries — pinned assets', () => {
  it('always keeps a pinned asset that would otherwise fold into Other', () => {
    const usd = new Map<number, (number | null)[]>([
      [5, [900, 900]],
      [7, [500, 500]],
      [0, [100, 100]],   // steady but never a peak leader
    ])
    const { ids, restIds } = selectCompositionSeries(usd, 2, 2, [0])
    expect(ids).toContain(0)
    expect(ids).toContain(5)
    expect(restIds).toEqual([7])
  })

  it('ignores a pin that has no series', () => {
    const usd = new Map<number, (number | null)[]>([[5, [10]]])
    const { ids } = selectCompositionSeries(usd, 1, 1, [0])
    expect(ids).toEqual([5])
  })
})

// The /liquidity index ranks every venue by what it holds. Two rules carry it,
// and both matter more than they look: 278 of the chain's 307 pools cannot be
// priced at all (XYK pairs of tokens nothing trades), so dropping the unpriced
// would quietly delete most of the list, while counting them as zero would rank
// them among the genuinely empty as if that had been measured.
describe('rankPools', () => {
  const pool = (name: string, tvlUsd: number | null) =>
    ({ kind: 'xyk' as const, poolId: 1, name, tvlUsd, sharePct: null, composition: [], hasPegs: false })

  it('puts the largest pool first', () => {
    const { pools } = rankPools([pool('small', 10), pool('large', 1000), pool('mid', 100)])
    expect(pools.map(p => p.name)).toEqual(['large', 'mid', 'small'])
  })

  it('keeps an unpriced pool, ranked below every priced one — including the empty', () => {
    const { pools } = rankPools([pool('unpriced', null), pool('empty', 0), pool('held', 5)])
    expect(pools.map(p => p.name)).toEqual(['held', 'empty', 'unpriced'])
  })

  it('shares out of everything pooled, and says nothing about a pool it cannot price', () => {
    const { totalTvlUsd, nestedTvlUsd, pools } = rankPools([pool('a', 75), pool('b', 25), pool('c', null)])
    expect(totalTvlUsd).toBe(100)
    expect(nestedTvlUsd).toBe(0)
    expect(pools[0].sharePct).toBeCloseTo(75)
    expect(pools[1].sharePct).toBeCloseTo(25)
    expect(pools[2].sharePct).toBeNull()
  })

  it('has no total when nothing can be priced, and claims no shares', () => {
    const { totalTvlUsd, nestedTvlUsd, pools } = rankPools([pool('a', null), pool('b', null)])
    expect(totalTvlUsd).toBeNull()
    expect(nestedTvlUsd).toBeNull()
    for (const p of pools) expect(p.sharePct).toBeNull()
  })

  it('leaves the callers array alone', () => {
    const input = [pool('small', 1), pool('large', 2)]
    rankPools(input)
    expect(input.map(p => p.name)).toEqual(['small', 'large'])
  })

  // The Omnipool holding a stableswap pool's share (here directly; live it holds the
  // aToken over it, the same rule) counts that pool's reserves a second time in the
  // total. The total counts them once; the rows, their shares and the leg stay.
  it('counts a pool held inside another listed pool once in the total', () => {
    const leg = (assetId: number, usd: number) => ({ asset: { assetId } as never, amount: '1', usd, sharePct: null })
    const omnipool = { kind: 'omnipool' as const, poolId: null, name: 'Omnipool', tvlUsd: 300, sharePct: null, hasPegs: false,
      composition: [leg(5, 250), leg(9400, 50)] }
    const inner = { kind: 'stableswap' as const, poolId: 9400, name: 'inner', tvlUsd: 100, sharePct: null, hasPegs: false,
      composition: [leg(10, 60), leg(22, 40)] }
    const { totalTvlUsd, nestedTvlUsd, pools } = rankPools([inner, omnipool])
    expect(totalTvlUsd).toBe(350)
    expect(nestedTvlUsd).toBe(50)
    expect(pools.map(p => p.tvlUsd)).toEqual([300, 100])
    expect(pools[0].composition[1].nested).toEqual({ poolId: 9400, usd: 50 })
    expect(pools[0].composition[0].nested).toBeUndefined()
    // Shares stay shares of the rows as listed, so they still add up to 100 %.
    expect(pools[0].sharePct).toBeCloseTo(75)
    expect(pools[1].sharePct).toBeCloseTo(25)
  })
})

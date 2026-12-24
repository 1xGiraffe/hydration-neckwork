import { describe, expect, it, vi } from 'vitest'
import { derivedShareChanges, getAssetDetail, initExplorerService, SPARKLINE_BUCKETS, weeklyChange, weeklySamplesFrom, type PriceInfo } from '../src/services/explorerService.ts'
import { v3PoolLife } from '../src/services/poolService.ts'

const result = (rows: unknown[]) => ({ json: async () => rows })
const price = (change24h: number | null): PriceInfo => ({ price: 1, change24h })

describe('the 24h change of a derived share price', () => {
  it('is the collateral\'s move, also when the collateral is a pool share with no feed yet', () => {
    // 900 is a pool share with a move of its own; 901 a strategy share over it; 902 one over a plain asset.
    const m = new Map([[900, price(0.027)], [34, price(0.05)]])
    const got = derivedShareChanges(m, [900], [
      { shareAssetId: 901, collateralAssetId: 900 }, { shareAssetId: 902, collateralAssetId: 34 },
    ])
    expect(got.get(901)).toBe(0.027)
    expect(got.get(902)).toBe(0.05)
    // A strategy share over a strategy share takes the move just derived.
    expect(derivedShareChanges(m, [], [
      { shareAssetId: 902, collateralAssetId: 34 }, { shareAssetId: 903, collateralAssetId: 902 },
    ]).get(903)).toBe(0.05)
  })

  it('is unknown, never 0, where nothing states a move', () => {
    const got = derivedShareChanges(new Map([[34, price(null)]]), [900], [{ shareAssetId: 901, collateralAssetId: 34 }])
    expect(got.get(900)).toBeNull()
    expect(got.get(901)).toBeNull()
  })
})

describe('the 7D price change', () => {
  const T0 = 1_800_000_000, HOUR = 3600
  it('starts at the window\'s first price, not at the first sample, which is up to four hours later', () => {
    const rows = [
      { asset_id: 5, px: 1.1, first_px: 1, first_ts: T0 },
      { asset_id: 5, px: 1.2, first_px: 1.1, first_ts: T0 + 4 * HOUR },
    ]
    const week = weeklySamplesFrom(rows).get(5)
    expect(week?.spark).toEqual([1.1, 1.2])
    expect(weeklyChange(week)).toBeCloseTo(0.2, 12)
  })

  it('keeps the start price when the extra partial bucket is dropped from the sparkline', () => {
    const rows = Array.from({ length: SPARKLINE_BUCKETS + 1 }, (_, i) => ({ asset_id: 5, px: 2 + i, first_px: i === 0 ? 1 : 1 + i, first_ts: T0 + i * 4 * HOUR }))
    const week = weeklySamplesFrom(rows).get(5)
    expect(week?.spark).toHaveLength(SPARKLINE_BUCKETS)
    expect(week?.thenPx).toBe(1)
  })

  it('is unknown for an asset first priced days into the week', () => {
    const got = weeklySamplesFrom([
      { asset_id: 5, px: 1, first_px: 1, first_ts: T0 },
      { asset_id: 9, px: 1, first_px: 1, first_ts: T0 + 72 * HOUR }, { asset_id: 9, px: 2, first_px: 1, first_ts: T0 + 76 * HOUR },
    ])
    expect(weeklyChange(got.get(9))).toBeNull()
    expect(weeklyChange(undefined)).toBeNull()
  })
})

describe('an asset page\'s daily price series', () => {
  it('never asks for the genesis candle, whose block carries no timestamp', async () => {
    const starts: string[] = []
    const query = vi.fn(async ({ query, query_params }: { query: string; query_params?: Record<string, unknown> }) => {
      if (query.includes('price_data.ohlc_1d_query(')) starts.push(String(query_params?.s))
      return result([])
    })
    initExplorerService({ query } as never)
    await getAssetDetail(10).catch(() => null)
    expect(starts).toEqual(['1970-01-02 00:00:00'])
  })
})

describe('v3PoolLife', () => {
  it('states the volume model\'s lifetime totals of the one pool', async () => {
    const query = vi.fn(async () => result([{ v: '16554026.5', lp: '37475.6', f: '45598' }]))
    expect(await v3PoolLife({ query } as never, '0xpool')).toEqual({ volumeUsd: 16554026.5, lpFeeUsd: 37475.6 })
    expect(query).toHaveBeenCalledWith(expect.objectContaining({ query_params: { pool: '0xpool' } }))
  })
  it('is null for a pool the model does not hold, so the caller falls back', async () => {
    expect(await v3PoolLife({ query: async () => result([{ v: '0', lp: '0', f: '0' }]) } as never, '0xpool')).toBeNull()
  })
})

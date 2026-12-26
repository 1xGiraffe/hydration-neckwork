import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { assetTradeFloorApplies, flooredSwapRanges } from '../src/services/explorerService.ts'

// An asset's trades over a USD floor are built from the blocks SQL finds a qualifying
// swap in, never by valuing the asset's newest candidates until a page is full.
const source = readFileSync(new URL('../src/services/explorerService.ts', import.meta.url), 'utf8')
const body = (start: string): string => {
  const at = source.indexOf(start)
  return source.slice(at, source.indexOf('\n}\n', at))
}

describe('which pages take the floored build', () => {
  it('takes a trade tab with a USD floor', () => {
    expect(assetTradeFloorApplies('trade', undefined, { min: 2000, unit: 'usd' })).toBe(true)
    expect(assetTradeFloorApplies('trade', undefined, { min: 2000 })).toBe(true)
    expect(assetTradeFloorApplies('dca', undefined, { min: 2000 })).toBe(true)
  })

  it('leaves other tabs, token floors and actions no swap answers alone', () => {
    expect(assetTradeFloorApplies('trade', undefined, {})).toBe(false)
    expect(assetTradeFloorApplies('trade', undefined, { min: 1, unit: 'token' })).toBe(false)
    expect(assetTradeFloorApplies('all', undefined, { min: 2000 })).toBe(false)
    for (const action of ['dca-failed', 'otc-fill', 'intent-fill', 'xcswap']) {
      expect(assetTradeFloorApplies('trade', action, { min: 2000 })).toBe(false)
    }
  })
})

describe('the ranges the search steps back over', () => {
  it('covers every block once, newest first', () => {
    for (const head of [0, 299, 24_000, 25_300, 300_000, 5_000_000, 18_582_757]) {
      const ranges = flooredSwapRanges(head)
      expect(ranges[0].upTo).toBeNull()
      for (let i = 1; i < ranges.length; i++) expect(ranges[i].upTo).toBe(ranges[i - 1].above)
      expect(ranges.at(-1)!.above).toBe(0)
      expect(ranges.slice(1).every(range => range.above < range.upTo!)).toBe(true)
    }
  })

  it('keeps the settled ranges the same while the head moves', () => {
    expect(flooredSwapRanges(18_582_757).slice(1)).toEqual(flooredSwapRanges(18_582_900).slice(1))
    // The newest settled block lies well under the head.
    expect(18_575_299 - flooredSwapRanges(18_575_299)[0].above).toBeGreaterThanOrEqual(300)
  })
})

describe('the floored build', () => {
  it('admits a swap on either leg, a superset of the trades the floor keeps', () => {
    const search = body('async function flooredSwaps(')
    expect(search).toContain("eventValueFilterSql('asset_out', 'amount_out'")
    expect(search).toContain("eventValueFilterSql('asset_in', 'amount_in'")
    expect(search).toContain(".join(' OR ')")
  })

  it('reads whole blocks of swaps, and every other source from the oldest of them on', () => {
    expect(body('async function flooredAssetTradeRows(')).toContain('oldest ? `${oldest.ts}#${oldest.block_height}` : from, to, undefined, { blocks, fetchN }')
    const rows = body('async function assetActivityRows(')
    expect(rows).toContain('mapChunksConcurrently(floored.blocks')
    // A source cut at its limit widens the read instead of leaving a gap in the page.
    expect(rows).toContain('if ([dcaFailures, otc, v3Trades, hsmTrades].some(source => source.length >= fetchN)) throw new AssetTradeFloorSaturated()')
    expect(rows).toContain('if (qualifying.length >= fetchN) throw new AssetTradeFloorSaturated()')
  })
})

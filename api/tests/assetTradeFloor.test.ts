import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { allExplorerAssets, BOND_TERMS, loadExplorerAssets, stopExplorerAssetsRefresh } from '../src/services/explorerAssets.ts'
import { assetTradeFloorApplies, eventValueCeilingSql, eventValueFilterSql, flooredSwapRanges } from '../src/services/explorerService.ts'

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

// The check that spares a swap the join to its closes may only ever admit too much.
describe('the ceiling a swap is held to before its closes are joined', () => {
  const options = { since: "toDateTime('2026-01-01 00:00:00')", until: "toDateTime('2026-02-01 00:00:00')" }
  const leg = { assetExpr: 'asset_in', rawAmountExpr: 'amount_in' }
  const bond = 9001
  // The amounts are one per known asset.
  beforeAll(async () => {
    BOND_TERMS.set(bond, { maturityMs: Date.parse('2027-01-01'), anchor: null } as never)
    await loadExplorerAssets({ query: async () => ({ json: async () => [[5, 'DOT', 10], [100, 'WHOLE', 0], [bond, 'BOND', 12]].map(([asset_id, symbol, decimals]) => (
      { asset_id, symbol, name: symbol, decimals, parachain_id: null, origin_ecosystem: null, origin_chain_id: null, origin_asset_id: null })) }) } as never)
  })
  afterAll(() => { BOND_TERMS.delete(bond); stopExplorerAssetsRefresh() })
  const list = (sql: string, pattern: RegExp) => (pattern.exec(sql)?.[1] ?? '').split(',').filter(Boolean).map(Number)

  it('asks the amount the exact predicate asks, at the highest close of the same relation', () => {
    for (const min of [0.5, 5_000, 1e9]) {
      const exact = eventValueFilterSql(leg.assetExpr, leg.rawAmountExpr, 'block_timestamp', { min }, new Map(), 'c', options)
      const ceiling = eventValueCeilingSql([leg], min, options)
      const least = /SELECT asset, (.*) AS least\n/.exec(ceiling.withSql)![1]
      // Reads the exact predicate's amount for the same close, out of its whole list of assets.
      const lists = (sql: string) => sql.replace(/transform\(\w+(\(\w+\))?, \[[^\]]*\], \[[^\]]*\], '0'\)/g, 'NUMERATOR')
      const close = /AND toUInt256OrZero\(amount_in\) >= (.*)\)\)\)$/.exec(exact.predicateSql)![1]
      const priced = /IN \([\d,]+\) AND (.*?) > 0 AND toUInt256\(/.exec(exact.predicateSql)![1]
      expect(lists(least)).toBe(lists(close.replaceAll(priced, 'top')))
      // The relation the exact predicate joins, under the same bounds.
      const relation = /ASOF LEFT JOIN \(([\s\S]*)\) c\s+ON/.exec(exact.joinSql)![1].replaceAll(', toUInt8(1) AS asof_join_key', '')
      expect(ceiling.withSql).toContain(`max(close) AS top FROM (${relation}) GROUP BY asset_id`)
    }
  })

  it('leaves to the exact predicate every asset whose amount the close alone does not decide', () => {
    for (const min of [0.5, 5_000]) {
      const { withSql, predicateSql } = eventValueCeilingSql([leg], min, options)
      const counted = list(withSql, /arrayJoin\(CAST\(\[([\d,]*)\]/)
      const passed = list(predicateSql, /toUInt32\(asset_in\) IN \(([\d,]+)\) OR/)
      expect(counted).toContain(5)
      expect(counted.some(id => BOND_TERMS.has(id))).toBe(false)
      expect(passed).toContain(bond)
      // Each known asset is on exactly one side.
      expect([...counted, ...passed].sort((a, b) => a - b)).toEqual(allExplorerAssets().map(a => a.assetId).sort((a, b) => a - b))
    }
  })

  it('is asked of settled ranges alone, whose closes are written', () => {
    expect(body('async function flooredSwaps(')).toContain('const ceiling = upTo == null ? null')
  })

  it('serves the trade feed under a token filter as well, which walks only past the search', () => {
    const trades = body('async function getRecentTrades(')
    expect(trades).toContain('const { swaps, more } = await flooredSwaps(assetIds, min, enough, from, to)')
    expect(trades).toContain('if (rows.length >= want || !more) return rows')
    expect(trades).toContain('if (enough >= MAX_FLOORED_SWAPS) return null')
  })
})

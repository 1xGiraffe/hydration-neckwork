import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const explorerService = readFileSync(new URL('../src/services/explorerService.ts', import.meta.url), 'utf8')
const tables = readFileSync(new URL('../../clickhouse/schema/001_tables.sql', import.meta.url), 'utf8')

// raw_money_market_events is ordered by block, so an asset's rows are found through the
// skip index alone, and ClickHouse uses an expression index only for a filter on the same
// expression: a reader that words it differently still answers right, from a full scan.
describe('the asset index of raw_money_market_events', () => {
  const expression = tables.match(/^ALTER TABLE price_data\.raw_money_market_events ADD INDEX IF NOT EXISTS idx_asset (.+) TYPE bloom_filter\(0\.01\) GRANULARITY 1;$/m)?.[1]

  it('is declared after its table', () => {
    expect(expression).toBe("lower(ifNull(asset_address, ''))")
    expect(tables.indexOf('ADD INDEX IF NOT EXISTS idx_asset')).toBeGreaterThan(tables.indexOf('CREATE TABLE IF NOT EXISTS price_data.raw_money_market_events '))
  })

  it('is worded as the asset page filters, which reads the asset before the wide columns', () => {
    const at = explorerService.indexOf('const mmEv = await newestCandidates(')
    const query = explorerService.slice(at, explorerService.indexOf('query_params', at))
    expect(query).toMatch(/PREWHERE event_name IN \([^)]*\)\s+AND /)
    expect(query.slice(query.indexOf('PREWHERE'), query.indexOf('WHERE ${rangeBound()}'))).toContain(`AND ${expression} IN ({reserves:Array(String)})`)
  })

  it('is worded as the paying blocks of an asset filter', () => {
    const at = explorerService.indexOf('async function assetPayingBlocks(')
    expect(explorerService.slice(at, explorerService.indexOf('\n}\n', at)))
      .toContain('FROM price_data.raw_money_market_events WHERE ${bound} AND ' + expression + ' IN (')
  })
})

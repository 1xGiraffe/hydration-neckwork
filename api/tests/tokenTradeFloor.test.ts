import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'
import { resetCacheForTests } from '../src/services/cache.ts'
import { loadExplorerAssets, stopExplorerAssetsRefresh } from '../src/services/explorerAssets.ts'
import { eventValueCeilingSql, getRecentTrades, initExplorerService } from '../src/services/explorerService.ts'

// A token's trades over a USD floor: the blocks a search in SQL found, each trade of them
// judged by its own value.
const TOKEN = 5
const HEAD = 18_000_000
const WHO = `0x${'a1'.repeat(32)}`
// The token closes at $2 and has ten decimals: every third swap is worth $20, the rest $2,000.
const SWAPS = Array.from({ length: 30 }, (_, i) => ({
  block_height: HEAD - 1_000 - i, ts: '2026-12-01 10:00:00', event_index: 4, extrinsic_index: 2, event_name: 'Router.Executed',
  who: WHO, asset_in: 77, asset_out: TOKEN, amount_in: '1', amount_out: i % 3 === 0 ? '100000000000' : '10000000000000',
}))
const large = SWAPS.filter((_, i) => i % 3 !== 0).map(swap => swap.block_height)

function fakeClient(queries: string[]): ClickHouseClient {
  return {
    query: async ({ query, query_params }: { query: string; query_params?: Record<string, unknown> }) => ({
      json: async () => {
        queries.push(query)
        if (query.includes('raw_ingestion_state')) return [{ head: HEAD }]
        // The search: it names the block of every swap, the small ones' too.
        if (query.includes('floor_out_price')) {
          return query.includes('block_height <=') ? [] : SWAPS.map(({ block_height, ts }) => ({ block_height, ts })).slice(0, Number(query_params?.n))
        }
        if (query.includes('FROM price_data.asset_swap_activity')) {
          const blocks = /block_height IN \(([\d,]+)\)/.exec(query)?.[1].split(',').map(Number)
          return SWAPS.filter(swap => !blocks || blocks.includes(swap.block_height)).slice(0, Number(query_params?.limit))
        }
        if (query.includes('ev.asset_id AS asset_id, ev.ts AS ts')) {
          return [...query.matchAll(/\((\d+),'([^']+)'\)/g)].map(([, asset_id, ts]) => ({ asset_id: Number(asset_id), ts, close: '2' }))
        }
        return []
      },
    }),
  } as unknown as ClickHouseClient
}

describe('a token’s trades over a usd floor', () => {
  const queries: string[] = []
  beforeAll(async () => {
    await loadExplorerAssets({ query: async () => ({ json: async () => [[TOKEN, 'DOT', 10], [77, 'OTHER', 12]].map(([asset_id, symbol, decimals]) => (
      { asset_id, symbol, name: symbol, decimals, parachain_id: null, origin_ecosystem: null, origin_chain_id: null, origin_asset_id: null })) }) } as never)
  })
  afterAll(() => stopExplorerAssetsRefresh())
  beforeEach(() => {
    queries.length = 0
    resetCacheForTests()
    initExplorerService(fakeClient(queries))
  })
  const page = async (limit: number, offset: number) =>
    (await getRecentTrades(limit, undefined, undefined, offset, { token: String(TOKEN), min: 100 })).map(row => row.blockHeight)
  const searches = () => queries.filter(query => query.includes('floor_out_price')).length

  it('leaves out a trade the search named that is worth less', async () => {
    expect(await page(5, 0)).toEqual(large.slice(0, 5))
    expect(searches()).toBeGreaterThan(0)
  })

  it('starts a page at its offset', async () => {
    expect(await page(5, 5)).toEqual(large.slice(5, 10))
    expect(await page(5, 18)).toEqual(large.slice(18))
  })

  it('does not search for more trades than the search returns', async () => {
    expect(await page(10_001, 0)).toEqual(large)
    expect(searches()).toBe(0)
  })

  it('looks at a swap either of whose legs could clear the floor', () => {
    const { predicateSql } = eventValueCeilingSql([
      { assetExpr: 'asset_out', rawAmountExpr: 'amount_out' }, { assetExpr: 'asset_in', rawAmountExpr: 'amount_in' },
    ], 100, {})
    // The predicate over one swap, both assets asking for at least 50 raw units.
    const code = predicateSql
      .replace(/toUInt32\((asset_\w+)\) IN \(([\d,]+)\)/g, '[$2].includes(swap.$1)')
      .replace(/toUInt256OrZero\((amount_\w+)\) >= toUInt256\(transform\(.*?'\d+'\)\)/g, '(swap.$1 >= 50)')
      .replace(/\bOR\b/g, '||').replace(/\bAND\b/g, '&&')
    const looksAt = new Function('swap', `return ${code}`) as (swap: Record<string, number>) => boolean
    const swap = { asset_out: TOKEN, asset_in: 77 }
    expect(looksAt({ ...swap, amount_out: 60, amount_in: 1 })).toBe(true)
    expect(looksAt({ ...swap, amount_out: 1, amount_in: 60 })).toBe(true)
    expect(looksAt({ ...swap, amount_out: 1, amount_in: 1 })).toBe(false)
  })
})

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'
import { resetCacheForTests } from '../src/services/cache.ts'
import { loadExplorerAssets, stopExplorerAssetsRefresh } from '../src/services/explorerAssets.ts'
import { initErc20WalletService } from '../src/services/erc20WalletService.ts'
import { applyActivityRevenue, blockSetBound, getAssetActivity, initExplorerService, parseBlockFloor, revenueFloorPasses, timeWindow, type ActivityRow } from '../src/services/explorerService.ts'
import { initTagService } from '../src/services/tagService.ts'

// An asset tab under a protocol-revenue floor holds the rows of the unfiltered tab whose
// own revenue clears it, however far apart they lie.
const A = `0x${'a1'.repeat(32)}`
const B = `0x${'b2'.repeat(32)}`
const ASSET = 10
const OTHER = 11
const HEAD = 9_000_000
const BOOKED = HEAD - 1_050
const TS = '2025-09-01 10:00:00'
const FLOOR = 10

// A block each: a transfer, or a swap, in extrinsic 2; every fourth holds two of its kind.
const blocksOf = (length: number) => Array.from({ length }, (_, i) => ({ height: HEAD - 1_000 - i, swap: i % 2 === 1, two: i % 4 < 2, usd: i % 7 === 0 ? 40 + i : 0.5 }))
let BLOCKS = blocksOf(300)
// Blocks that earn the floor and move the asset, and hold no row of the tab.
let ELSEWHERE: number[] = []
const at = (height: number) => BLOCKS.find(b => b.height === height)!
const heightsOf = (query: string): Set<number> | null => {
  const m = /block_height IN \(([\d,]+)\)/.exec(query)
  return m && new Set(m[1].split(',').map(Number))
}
let payingReads: string[] = []

const client = {
  query: async ({ query, query_params }: { query: string; query_params?: Record<string, unknown> }) => ({
    json: async () => {
      const limit = Number(query_params?.limit ?? query_params?.n ?? 1e9)
      const held = heightsOf(query)
      const shown = BLOCKS.filter(b => !held || held.has(b.height))
      if (query.includes('raw_ingestion_state')) return [{ head: HEAD }]
      if (query.includes('max(block_height) AS head FROM price_data.revenue_events')) return [{ head: BOOKED }]
      if (query.includes('max(block_height) AS head FROM price_data.raw_events')) return [{ head: HEAD }]
      if (query.includes('toString(toDate(min(r.block_timestamp))) AS day')) {
        // The hours not booked yet, from one stream's own events.
        return query.includes('NetworkFee') || payingReads.includes('unbooked') ? [] : (payingReads.push('unbooked'),
          BLOCKS.filter(b => b.height > BOOKED).map(b => ({ block: b.height, day: '2025-09-01', usd: b.usd })))
      }
      if (query.includes('FROM price_data.revenue_events') && query.includes('HAVING sum(amount_usd)')) {
        payingReads.push('booked')
        return BLOCKS.filter(b => b.height <= BOOKED && b.usd >= Number(query_params!.min)).map(b => b.height).concat(ELSEWHERE)
          .sort((a, b) => b - a).slice(0, limit).map(block => ({ block, day: '2025-09-01' }))
      }
      if (query.includes('AS protocol_usd')) {
        const blocks = query_params!.blocks as number[]
        const booked = query.includes('FROM price_data.revenue_events')
        // Each stream reads the unbooked blocks once; one of them holds the figure.
        if (!booked && tailStreams++ % streams) return []
        return blocks.map(at).filter(b => b && (b.height <= BOOKED) === booked)
          .map(b => ({ block_height: b.height, extrinsic_index: 2, dca_exec: 0, stream: 'omnipool_asset_fee', protocol_usd: b.usd, lp_usd: 0 }))
      }
      if (query.includes('toDate(block_timestamp)')) return [{ d: '2025-09-01' }]
      if (query.includes('FROM price_data.transfer_activity') && query.includes('AS from_acc')) {
        if (query.includes('block_height <= (SELECT')) return []
        return shown.filter(b => !b.swap).flatMap(b => (b.two ? [9, 5] : [5]).map(index => (
          { block_height: b.height, ts: TS, event_index: index, extrinsic_index: 2, event_name: 'Tokens.Transfer', from_acc: A, to_acc: B, amount: String(1_000_000 + index), asset_id: ASSET }))).slice(0, limit)
      }
      if (query.includes('FROM price_data.asset_swap_activity') && query.includes('who, asset_in')) {
        return shown.filter(b => b.swap).flatMap(b => (b.two ? [9, 5] : [5]).map(index => (
          { block_height: b.height, ts: TS, event_index: index, extrinsic_index: 2, event_name: 'Router.Executed', who: A, asset_in: ASSET, asset_out: OTHER, amount_in: '1000000', amount_out: String(1_000_000 + index) }))).slice(0, limit)
      }
      return []
    },
  }),
} as unknown as ClickHouseClient
let tailStreams = 0
let streams = 1

const id = (row: ActivityRow) => `${row.type}:${row.blockHeight}:${row.eventIndex}`

describe('an asset tab over a protocol-revenue floor', () => {
  beforeAll(async () => {
    streams = (await import('../src/services/explorerService.ts')).eventfulRevenueStreams().length
    await loadExplorerAssets({ query: async () => ({ json: async () => [ASSET, OTHER].map(asset_id => (
      { asset_id, symbol: `USD${asset_id}`, name: 'USD', decimals: 6, parachain_id: null, origin_ecosystem: null, origin_chain_id: null, origin_asset_id: null })) }) } as never)
  })
  afterAll(() => stopExplorerAssetsRefresh())
  beforeEach(() => {
    BLOCKS = blocksOf(300)
    ELSEWHERE = []
    payingReads = []
    tailStreams = 0
    resetCacheForTests()
    initExplorerService(client)
    initErc20WalletService(client)
    initTagService(client)
  })

  it.each(['transfer', 'trade', 'all'])('holds the rows of the unfiltered %s tab that clear it, page by page', async type => {
    const whole = (await getAssetActivity(ASSET, type, 1_000, 0)).map(row => ({ ...row }))
    await applyActivityRevenue(whole)
    const byHand = whole.filter(row => revenueFloorPasses(row, FLOOR)).map(id)
    // Paying rows on both sides of what is booked, and some that are not shown.
    expect(byHand.length).toBeGreaterThan(12)
    expect(byHand.some(key => Number(key.split(':')[1]) > BOOKED)).toBe(true)
    expect(whole.length).toBeGreaterThan(byHand.length * 5)
    const pages: ActivityRow[] = []
    for (let offset = 0; offset < byHand.length + 10; offset += 10) pages.push(...await getAssetActivity(ASSET, type, 10, offset, undefined, { minRevenue: FLOOR }))
    expect(pages.map(id)).toEqual(byHand)
    expect(pages.every(row => row.revenue!.protocolUsd >= FLOOR)).toBe(true)
  })

  it('is empty when nothing earned the floor', async () => {
    expect(await getAssetActivity(ASSET, 'all', 40, 0, undefined, { minRevenue: 1e9 })).toEqual([])
  })

  // An asset swapped in every block pays a low floor thousands of times over, whatever the
  // tab shows: a tab of few rows still answers, with all of them.
  it('answers a small tab beside more paying blocks than one list holds', async () => {
    ELSEWHERE = Array.from({ length: 6_000 }, (_, i) => HEAD - 2_000 - i)
    const whole = (await getAssetActivity(ASSET, 'transfer', 1_000, 0)).map(row => ({ ...row }))
    await applyActivityRevenue(whole)
    const byHand = whole.filter(row => revenueFloorPasses(row, FLOOR)).map(id)
    expect(byHand.length).toBeGreaterThan(12)
    expect((await getAssetActivity(ASSET, 'transfer', 100, 0, undefined, { minRevenue: FLOOR })).map(id)).toEqual(byHand)
    expect(await getAssetActivity(ASSET, 'transfer', 40, 0, undefined, { minRevenue: 1e9 })).toEqual([])
  })

  it('goes on in the paying blocks where the newest rows of a long tab end', async () => {
    BLOCKS = blocksOf(1_800)
    ELSEWHERE = Array.from({ length: 2_000 }, (_, i) => HEAD - 3_000 - i)
    const whole = (await getAssetActivity(ASSET, 'transfer', 3_000, 0)).map(row => ({ ...row }))
    await applyActivityRevenue(whole)
    const byHand = whole.filter(row => revenueFloorPasses(row, FLOOR)).map(id)
    expect(whole.length).toBeGreaterThan(1_200)
    const pages: string[] = []
    for (let offset = 0; offset < byHand.length + 50; offset += 50) pages.push(...(await getAssetActivity(ASSET, 'transfer', 50, offset, undefined, { minRevenue: FLOOR })).map(id))
    expect(pages).toEqual(byHand)
  })

  it('reads the blocks a set names and no other', () => {
    const from = blockSetBound('2025-09-01', [7, 5])
    expect(timeWindow(from, '2025-09-02')).toBe("block_timestamp >= '2025-09-01 00:00:00' AND block_height IN (7,5) AND block_timestamp < '2025-09-02 00:00:00' + INTERVAL 1 DAY")
    expect(parseBlockFloor(from)).toEqual({ height: 5, timestamp: '2025-09-01 00:00:00' })
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { blockFloorBound, getRecentIntents, initExplorerService } from '../src/services/explorerService.ts'
import { loadExplorerAssets, stopExplorerAssetsRefresh } from '../src/services/explorerAssets.ts'
import { resetCacheForTests } from '../src/services/cache.ts'
import type { ClickHouseClient } from '../src/db/client.ts'

// The notification lanes read the trade feed from a BLOCK FLOOR every tick, once per rule
// group and again at each depth the feed widens to, under a USD floor whose ASOF join over
// every asset's closes costs the same whatever the few events in the window are. These
// pin the two reads that are skipped because their answer is already known at the head —
// and that the statement which still runs is the same statement.

const FLOOR = blockFloorBound({ height: 17_962_944, timestamp: '2026-12-09 22:34:00' })!
const OWNER = '0x' + 'ab'.repeat(32)

interface WindowOrder { owner: string; asset_in: number; asset_out: number }
let windowOrders: WindowOrder[] = []
let windowCloses: { asset_id: number; price_time: string; close: string }[] = []
let statements: { query: string; params: Record<string, unknown> | undefined }[] = []
let probes = 0
let closeReads = 0

function fakeClient(): ClickHouseClient {
  return {
    query: async (opts: { query: string; query_params?: Record<string, unknown> }) => ({
      json: async () => {
        const q = opts.query
        if (q.includes('FROM price_data.raw_ingestion_state')) return [{ head: 17_963_100 }]
        if (q.includes('ARRAY JOIN assets AS asset')) { closeReads++; return windowCloses }
        if (q.includes('LIMIT {cap:UInt32}') && q.includes('price_data.intent_orders')) { probes++; return windowOrders }
        if (q.includes('FROM price_data.intent_events FINAL') && q.includes('LIMIT {limit:UInt32}')) {
          statements.push({ query: q, params: opts.query_params })
          return []
        }
        return []
      },
    }),
  } as unknown as ClickHouseClient
}

const registryRow = (assetId: number, symbol: string, decimals: number) => ({
  asset_id: assetId, symbol, name: symbol, decimals,
  parachain_id: null, origin_ecosystem: null, origin_chain_id: null, origin_asset_id: null,
})
const REGISTRY = [registryRow(0, 'HDX', 12), registryRow(5, 'DOT', 10), registryRow(10, 'USDT', 6), registryRow(22, 'USDC', 6)]

const usd = (min: number, token?: string) => ({ min, unit: 'usd' as const, ...(token ? { token } : {}) })
const valued = () => statements.filter(s => s.query.includes('ASOF LEFT JOIN'))

describe('a floored intent window under a USD floor', () => {
  beforeEach(async () => {
    await loadExplorerAssets({ query: vi.fn(async () => ({ json: async () => REGISTRY })) } as never)
    resetCacheForTests()
    windowOrders = []
    windowCloses = [{ asset_id: 5, price_time: '2026-12-09 22:00:00', close: '4.123456789012' }]
    statements = []
    probes = 0
    closeReads = 0
    initExplorerService(fakeClient())
  })
  afterEach(() => stopExplorerAssetsRefresh())

  it('values nothing when no event in the window has an indexed order', async () => {
    windowOrders = [{ owner: '', asset_in: 0, asset_out: 0 }]
    expect(await getRecentIntents(50, FLOOR, undefined, undefined, 0, usd(10_000))).toEqual([])
    expect(valued()).toHaveLength(0)
    expect(probes).toBe(1)
  })

  it('values nothing for a pair filter no order in the window names, and shares the probe', async () => {
    windowOrders = [{ owner: OWNER, asset_in: 5, asset_out: 10 }]
    expect(await getRecentIntents(50, FLOOR, undefined, undefined, 0, usd(10_000, '22'))).toEqual([])
    expect(await getRecentIntents(50, FLOOR, undefined, undefined, 0, usd(5_000, '0'))).toEqual([])
    expect(await getRecentIntents(50, FLOOR, undefined, undefined, 0, usd(10_000), 1000)).toEqual([])
    expect(valued()).toHaveLength(0)
    expect(probes).toBe(1)
  })

  it('runs the valued statement when an order in the window could pass, on either side of its pair', async () => {
    windowOrders = [{ owner: OWNER, asset_in: 5, asset_out: 10 }]
    await getRecentIntents(50, FLOOR, undefined, undefined, 0, usd(10_000))
    await getRecentIntents(50, FLOOR, undefined, undefined, 0, usd(10_000, '10'))
    await getRecentIntents(50, FLOOR, undefined, undefined, 0, usd(10_000), 5)
    expect(valued()).toHaveLength(3)
    // The statement still carries every pushed-down predicate.
    expect(valued()[1].query).toContain("AND owner != '' AND (asset_in IN (10) OR asset_out IN (10))")
  })

  it('reads a window once more deeply only when the shallower page was full', async () => {
    windowOrders = [{ owner: OWNER, asset_in: 5, asset_out: 10 }]
    // The fake returns no rows: the first page is short, so it is the whole set.
    await getRecentIntents(50, FLOOR, undefined, undefined, 0, usd(10_000))
    await getRecentIntents(250, FLOOR, undefined, undefined, 0, usd(10_000))
    await getRecentIntents(1_200, FLOOR, undefined, undefined, 0, usd(10_000))
    expect(valued()).toHaveLength(1)
    // A different shape (another floor value) is its own read.
    await getRecentIntents(250, FLOOR, undefined, undefined, 0, usd(20_000))
    expect(valued()).toHaveLength(2)
  })

  it('narrows the orders side of the join to the intents the window names', async () => {
    windowOrders = [{ owner: OWNER, asset_in: 5, asset_out: 10 }]
    await getRecentIntents(50, FLOOR, undefined, undefined, 0, usd(10_000))
    expect(valued()[0].query).toMatch(/FROM price_data\.intent_orders FINAL\s+WHERE intent_id IN \(SELECT intent_id FROM price_data\.intent_events WHERE block_timestamp >= '2026-12-09 22:34:00' AND block_height >= 17962944 AND event_name IN \(/)
  })

  it('joins the closes the window matches, read once per head for every group', async () => {
    windowOrders = [{ owner: OWNER, asset_in: 5, asset_out: 10 }]
    await getRecentIntents(50, FLOOR, undefined, undefined, 0, usd(10_000))
    await getRecentIntents(50, FLOOR, undefined, undefined, 0, usd(1_000, '5'))
    expect(closeReads).toBe(1)
    expect(valued()).toHaveLength(2)
    for (const { query } of valued()) {
      expect(query).toContain("arrayJoin([(toUInt32(5), toDateTime('2026-12-09 22:00:00'), toDecimal128('4.123456789012', 12))])")
      expect(query).not.toContain('price_data.ohlc_1h')
    }
  })

  it('values nothing when no leg in the window has a close', async () => {
    windowOrders = [{ owner: OWNER, asset_in: 5, asset_out: 10 }]
    windowCloses = []
    expect(await getRecentIntents(50, FLOOR, undefined, undefined, 0, usd(10_000))).toEqual([])
    expect(valued()).toHaveLength(0)
  })

  it('joins every close when one cannot be restated exactly', async () => {
    windowOrders = [{ owner: OWNER, asset_in: 5, asset_out: 10 }]
    windowCloses = [{ asset_id: 5, price_time: '2026-12-09 22:00:00', close: "1') OR (1" }]
    await getRecentIntents(50, FLOOR, undefined, undefined, 0, usd(10_000))
    expect(valued()[0].query).toContain('price_data.ohlc_1h')
  })

  it('leaves a day-dated read on its statement', async () => {
    await getRecentIntents(50, '2026-12-09', undefined, undefined, 0, usd(10_000))
    expect(probes).toBe(0)
    expect(closeReads).toBe(0)
    expect(valued()).toHaveLength(1)
    expect(valued()[0].query).toContain('price_data.ohlc_1h')
  })
})

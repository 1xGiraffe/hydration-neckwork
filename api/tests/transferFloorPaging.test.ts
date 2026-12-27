import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'
import { resetCacheForTests } from '../src/services/cache.ts'
import { loadExplorerAssets, stopExplorerAssetsRefresh } from '../src/services/explorerAssets.ts'
import { initErc20WalletService } from '../src/services/erc20WalletService.ts'
import { blockFloorBound, getRecentActivity, initExplorerService, transferFloorIsSparse } from '../src/services/explorerService.ts'
import { initTagService } from '../src/services/tagService.ts'

// The transfer feed under a USD floor reads the newest legs and judges them built, and
// asks the floor in SQL once its rows prove rare. A page read one way and the next read
// the other are cut from the same list.
const A = `0x${'a1'.repeat(32)}`
const B = `0x${'b2'.repeat(32)}`
const ASSET = 10
const HEAD = 9_000_000
const FLOOR = 100_000
const CLOSE = 2

// One leg a block, two to a block now and then. The newest 30 large ones lie close
// together, the rest more than a thousand legs apart.
const LEGS = Array.from({ length: 100_000 }, (_, i) => {
  const large = i < 300 ? i % 10 === 3 : i % 1_300 === 0
  return {
    block_height: HEAD - 1_000 - Math.floor(i / 2) * 2, ts: '2025-09-01 10:00:00', event_index: i % 2 ? 5 : 9, extrinsic_index: 2, event_name: 'Tokens.Transfer',
    from_acc: A, to_acc: B, amount: String((large ? FLOOR : 1) * 1_000_000), asset_id: ASSET,
  }
})
const LARGE = LEGS.filter(leg => Number(leg.amount) / 1e6 * CLOSE >= FLOOR).map(leg => `${leg.block_height}:${leg.event_index}`)

const floored: boolean[] = []
const client = {
  query: async ({ query, query_params }: { query: string; query_params?: Record<string, unknown> }) => ({
    json: async () => {
      if (query.includes('raw_ingestion_state')) return [{ head: HEAD }]
      if (query.includes('toDate(block_timestamp)')) return [{ d: '2025-09-01' }]
      if (query.includes('FROM price_data.transfer_activity_by_time') && query.includes('AS from_acc')) {
        if (query.includes('block_height <= (SELECT')) return []
        const inSql = query.includes('least_amounts')
        floored.push(inSql)
        const at = /AND block_height = (\d+)/.exec(query)?.[1]
        const from = Number(/block_height >= (\d+)/.exec(query)?.[1] ?? 0)
        const below = /block_height < (\d+) OR \(block_height = \d+ AND event_index < (\d+)\)/.exec(query)
        return LEGS
          .filter(leg => leg.block_height >= from && (!at || leg.block_height === Number(at))
            && (!below || leg.block_height < Number(below[1]) || (leg.block_height === Number(below[1]) && leg.event_index < Number(below[2])))
            && (!inSql || Number(leg.amount) / 1e6 * CLOSE >= FLOOR))
          .slice(0, Number(query_params?.limit ?? LEGS.length))
      }
      if (query.includes('ev.asset_id AS asset_id, ev.ts AS ts')) {
        return [...query.matchAll(/\((\d+),'([^']+)'\)/g)].map(([, asset_id, ts]) => ({ asset_id: Number(asset_id), ts, close: String(CLOSE) }))
      }
      return []
    },
  }),
} as unknown as ClickHouseClient

const page = async (offset: number, limit = 25): Promise<string[]> =>
  (await getRecentActivity(limit, undefined, undefined, offset, 'transfer', { min: FLOOR }, undefined, { revenue: false }))
    .map(row => `${row.blockHeight}:${row.eventIndex}`)

describe('the transfer feed over a USD floor', () => {
  beforeAll(async () => {
    await loadExplorerAssets({ query: async () => ({ json: async () => [
      { asset_id: ASSET, symbol: 'USDT', name: 'USDT', decimals: 6, parachain_id: null, origin_ecosystem: null, origin_chain_id: null, origin_asset_id: null }] }) } as never)
  })
  afterAll(() => stopExplorerAssetsRefresh())
  beforeEach(() => {
    floored.length = 0
    resetCacheForTests()
    initExplorerService(client)
    initErc20WalletService(client)
    initTagService(client)
  })

  it('pages through every row once, across the change from built rows to SQL', async () => {
    const first = await page(0)
    expect(floored).not.toContain(true)
    expect(first).toEqual(LARGE.slice(0, 25))
    const rest = await page(25, 100)
    expect(floored).toContain(true)
    expect([...first, ...rest]).toEqual(LARGE)
    expect(await page(60, 40)).toEqual(LARGE.slice(60, 100))
  })

  // The large-transfer alerts ask for the newest blocks on every new head: the read must
  // stay as cheap as an unfiltered one however rare the floor.
  it('judges a window opened at a block on its built rows, however rare the floor', async () => {
    const from = HEAD - 1_000 - 50_000
    const rows = await getRecentActivity(100, blockFloorBound({ height: from, timestamp: '2025-09-01 10:00:00' })!, undefined, 0, 'transfer', { min: FLOOR }, undefined, { revenue: false })
    expect(rows.map(row => `${row.blockHeight}:${row.eventIndex}`)).toEqual(LARGE.filter(leg => Number(leg.split(':')[0]) >= from))
    expect(floored.length).toBeGreaterThan(2)
    expect(floored).not.toContain(true)
  })

  it('answers a page past the last row with none', async () => {
    expect(await page(LARGE.length)).toEqual([])
  })

  it('calls a floor rare when its page lies past the legs a built read may take', () => {
    expect(transferFloorIsSparse(8_000, 0, 25)).toBe(true)
    expect(transferFloorIsSparse(8_000, 3, 25)).toBe(false)
    // The first legs alone say nothing yet.
    expect(transferFloorIsSparse(500, 0, 25)).toBe(false)
    // A deep page of a common floor stays with the built rows.
    expect(transferFloorIsSparse(5_000, 400, 1_000)).toBe(false)
  })
})

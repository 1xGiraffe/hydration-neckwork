import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'

// Cross-chain rows are flows: each is worth its price when it happened, the swaps sold into
// a destination and the parts of a trapped arrival included.

const DOT = 5
const EWT = 252
const TS = '2026-11-02 10:20:00'
const LATER = '2026-12-02 10:20:00'
const CLOSES: Record<string, string> = {
  [`${DOT}|2026-11-02 10:00:00`]: '3', [`${DOT}|2026-12-02 10:00:00`]: '2', [`${EWT}|2026-11-02 10:00:00`]: '0.5',
}
const order = (block: number, ts: string, amount: string) => ({
  block_height: block, event_index: 7, extrinsic_index: 2, ts, transfer_sequence: String(block), deposit_address: `0x${String(block).padStart(40, '0')}`,
  caller: `0x${'ab'.repeat(20)}`, caller_account_id: `0x${'cd'.repeat(32)}`, asset_in: DOT, amount_in: amount, eth_out: '1', max_relay_fee: '',
  auth_path: '', intent_id: '', terms: '',
})
const client = {
  query: async ({ query }: { query: string }) => ({
    json: async () => {
      if (query.includes('ASOF LEFT JOIN')) {
        return [...query.matchAll(/\((\d+),'([^']+)'\)/g)].map(m => ({ asset_id: Number(m[1]), ts: m[2], close: CLOSES[`${m[1]}|${m[2]}`] ?? '0' }))
      }
      if (query.includes('price_data.xcswap_orders')) return [order(200, LATER, '1000000000000'), order(100, TS, '2000000000000')]
      return []
    },
  }),
} as unknown as ClickHouseClient

beforeEach(() => vi.resetModules())
afterEach(() => {
  vi.doUnmock('../src/services/foreignCandles.ts')
  vi.doUnmock('../src/services/xcswapSettlements.ts')
  vi.doUnmock('../src/services/xcmTrappedArrivals.ts')
})

describe('a cross-chain destination', () => {
  it('values what was sold into it at each swap, in all, per asset and per row', async () => {
    vi.doMock('../src/services/foreignCandles.ts', async original => ({ ...await original<object>(), loadForeignCandles: async () => [] }))
    vi.doMock('../src/services/xcswapSettlements.ts', async original => ({
      ...await original<object>(),
      xcswapSettlementsFor: (keys: string[]) => new Map(keys.map(k => [k, { status: 'SUCCESS', destinationAsset: 'nep141:zec.omft.near', amountOutUsd: 40 }])),
    }))
    const { getXcDestination, initExplorerService } = await import('../src/services/explorerService.ts')
    initExplorerService(client)
    const page = (await getXcDestination('zec'))!
    // 2 DOT at 3 and 1 DOT at 2; never 3 DOT at one price.
    expect(page.recent.map(r => r.valueUsd)).toEqual([2, 6])
    expect(page.soldUsd).toBe(8)
    expect(page.soldAssets).toMatchObject([{ asset: { assetId: DOT }, swaps: 2, amount: '3000000000000', valueUsd: 8 }])
    expect(page.deliveredUsd).toBe(80)
  })

  it('has no total when no swap has a price', async () => {
    const { soldIntoDestination } = await import('../src/services/explorerService.ts')
    expect(soldIntoDestination([])).toEqual({ soldUsd: null, soldAssets: [] })
  })
})

describe('a trapped arrival', () => {
  it('states one value for the row and for the asset it leads with, from when it arrived', async () => {
    vi.doMock('../src/services/xcmTrappedArrivals.ts', async original => ({
      ...await original<object>(),
      trappedArrivals: async () => [{
        blockHeight: 300, eventIndex: 4, ts: TS, messageId: null, originKind: 'Sibling', originParaId: 2037, beneficiary: `0x${'ef'.repeat(32)}`,
        assets: [{ assetId: null, amount: '5' }, { assetId: EWT, amount: '1000000000000' }, { assetId: DOT, amount: '1000000000000' }],
        feeAssetId: DOT, feeAssetAccepted: true,
      }],
    }))
    const { initExplorerService, trappedArrivalRows } = await import('../src/services/explorerService.ts')
    initExplorerService(client)
    const [row] = await trappedArrivalRows({ blocks: new Set([300]) })
    expect(row).toMatchObject({ asset: { assetId: DOT }, amount: '1000000000000', valueUsd: 3 })
    expect(row.xcmTrapped!.assets[0]).toMatchObject({ asset: { assetId: DOT }, valueUsd: 3 })
    // The part no one prices stays without a value.
    expect(row.xcmTrapped!.assets.at(-1)).toMatchObject({ asset: null, valueUsd: null })
  })
})

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { loadExplorerAssets, stopExplorerAssetsRefresh } from '../../src/services/explorerAssets.ts'
import { AUTH, fakeDataClient, freshDataApp } from './helpers.ts'

// /v1/stats/tvl counts a pool another pool holds once (services/poolNesting.ts, the
// rule the explorer's pools index and /v1/stats/platform apply): each venue keeps
// what it holds, the total leaves out the inner pool's share. Its own file: the
// share is priced at what it redeems for, which needs a loaded registry — process
// state the other stats tests run without.
type Row = Record<string, unknown>
const now = () => new Date().toISOString().slice(0, 19).replace('T', ' ')
const assetRow = (asset_id: number, symbol: string): Row => ({
  asset_id, symbol, name: symbol, decimals: 12, parachain_id: null, origin_ecosystem: null, origin_chain_id: null, origin_asset_id: null, evm_address: null,
})

let app: FastifyInstance | undefined

beforeAll(async () => {
  const registry = fakeDataClient(
    query => (query.includes('FROM price_data.assets FINAL') ? [assetRow(5, 'DOT'), assetRow(10, 'USDT'), assetRow(9102, '2-Pool-X')] : undefined),
    query => (query.includes('stableswap_pool_state_history') ? [{ pool_id: 9102, members: [10] }] : undefined),
    () => [],
  )
  await loadExplorerAssets(registry as never)
})

afterEach(async () => {
  await app?.close()
  app = undefined
})

afterAll(() => { stopExplorerAssetsRefresh() })

describe('GET /v1/stats/tvl', () => {
  // The Omnipool holding a stableswap pool's share (here outright; live it holds
  // the money-market aToken over it, the same rule) is that pool's reserves again.
  it('counts a pool another pool holds once in the total', async () => {
    const client = fakeDataClient(
      query => (query.includes('-- data:assets:current-prices')
        ? [{ asset_id: 5, price: '2.5', block: 9_000_000, ts: now() }, { asset_id: 10, price: '1', block: 9_000_000, ts: now() }]
        : undefined),
      query => (query.includes('-- data:pools:snapshot')
        ? [{ block_height: 9_000_000, ts: now(), payload_json: JSON.stringify({
            // 4 DOT ($10) and 3 of share 9102, which redeems for the pool's $8 over
            // 4 shares: $6.
            omnipool: { assets: [
              { asset_id: 5, reserve: '4000000000000', hub_reserve: '1', shares: '1', protocol_shares: '0' },
              { asset_id: 9102, reserve: '3000000000000', hub_reserve: '1', shares: '1', protocol_shares: '0' },
            ] },
            stableswap: { pools: [{ pool_id: 9102, assets: [10], reserves: ['8000000000000'], amplification: '100', fee: 200, total_issuance: '4000000000000' }] },
          }) }]
        : undefined),
      query => (query.includes('-- data:stats:tvl:uniswapv3') ? [] : undefined),
    )
    app = await freshDataApp(client)
    const res = await app.inject({ url: '/v1/stats/tvl', headers: AUTH })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.venues).toEqual([
      { venue: 'omnipool', tvlUsd: '16.00' },
      { venue: 'stableswap', tvlUsd: '8.00' },
      { venue: 'xyk', tvlUsd: '0.00' },
      { venue: 'uniswapv3', tvlUsd: '0.00' },
    ])
    expect(body.nestedUsd).toBe('6.00')
    expect(body.totalUsd).toBe('18.00')
  })
})

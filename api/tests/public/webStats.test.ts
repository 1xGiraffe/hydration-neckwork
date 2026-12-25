import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance } from 'fastify'

// GET /hydration-web/v1/stats — the hydration.net homepage feed.
//
// This is a drop-in for HydraDX-api's endpoint, so what is pinned here is
// everything a base-URL swap must not change (path, the five field names, JSON
// numbers) plus the three places this indexer's definitions deliberately differ:
// netted volume, the de-duplicated TVL, and an XCM figure read from its own index.

type Row = Record<string, unknown>

function result(rows: Row[]) {
  return { json: vi.fn(async () => rows) }
}

const ASSET_ROWS: Row[] = [
  { asset_id: 0, symbol: 'HDX', name: 'HDX', decimals: 12, parachain_id: null, origin_ecosystem: null, origin_chain_id: null, origin_asset_id: null },
  { asset_id: 5, symbol: 'DOT', name: 'Polkadot', decimals: 10, parachain_id: 0, origin_ecosystem: 'polkadot', origin_chain_id: '0', origin_asset_id: null },
  { asset_id: 69, symbol: 'GDOT', name: 'GDOT', decimals: 18, parachain_id: null, origin_ecosystem: null, origin_chain_id: null, origin_asset_id: null },
  { asset_id: 690, symbol: '2-Pool-GDOT', name: '2-Pool-GDOT', decimals: 18, parachain_id: null, origin_ecosystem: null, origin_chain_id: null, origin_asset_id: null },
]

// The Omnipool holds $250 of aDOT (asset 1001) — the inverse fold: the pool is
// itself a money-market supplier, so that value is inside the market's total too.
const leg = (assetId: number, usd: number | null) => ({ asset: { assetId }, amount: '0', usd, sharePct: null })
const POOLS_INDEX = {
  totalTvlUsd: 15_100,
  pools: [
    { kind: 'omnipool', poolId: null, name: 'Omnipool', tvlUsd: 10_000, sharePct: null, composition: [leg(1001, 250), leg(0, 9_750)], hasPegs: false },
    { kind: 'stableswap', poolId: 690, name: '2-Pool-GDOT', tvlUsd: 5_000, sharePct: null, composition: [leg(15, 5_000)], hasPegs: false },
    { kind: 'xyk', poolId: 123, name: 'HDX / DOT', tvlUsd: 100, sharePct: null, composition: [], hasPegs: false },
  ],
}

vi.mock('../../src/services/poolService.ts', () => ({
  initPoolService: vi.fn(),
  getPoolsIndex: vi.fn(async () => POOLS_INDEX),
}))

const ANCHOR_ROW: Row = { legs: '4200', anchor: '2026-08-12 18:22:36', block_height: 9123456 }

// DOT is ordinary collateral; the 2-Pool-GDOT position is a Stableswap SHARE token
// whose value is already inside the pool index's stableswap TVL.
const RESERVE_ROWS: Row[] = [
  {
    pool_address: '0x1b02e051683b5cfac5929c25e84adb26ecf87b38',
    reserve_address: '0x0000000000000000000000000000000100000005',
    market_key: 'core', atoken: '0xaa00000000000000000000000000000000000005',
    block_height: 9123400, block_timestamp: '2026-08-12 18:20:00',
    supplied: '10000000000000', debt: '0', listed: 1,
  },
  {
    pool_address: '0x1b02e051683b5cfac5929c25e84adb26ecf87b38',
    reserve_address: '0x00000000000000000000000000000001000002b2',
    market_key: 'core', atoken: '0xaa000000000000000000000000000000000002b2',
    block_height: 9123410, block_timestamp: '2026-08-12 18:21:00',
    supplied: '200000000000000000000', debt: '0', listed: 1,
  },
]
// $0.75 DOT and GDOT at $2.00. The 2-Pool-GDOT share token is priced at what one
// share redeems for, never through GDOT: the pool below holds 8 DOT ($6.00) against
// 3 shares, so a share is $2.00. One leg keeps the fixture's arithmetic readable.
const PRICE_ROWS: Row[] = [{ asset_id: 5, price: '0.75' }, { asset_id: 69, price: '2.00' }]
const SHARE_POOL_ROWS: Row[] = [{
  ts: Math.floor(Date.now() / 1000),
  ss: JSON.stringify({ pools: [{ pool_id: 690, assets: [5], reserves: ['80000000000'], amplification: '100', fee: 690, total_issuance: '3000000000000000000' }] }),
}]

function fakeClient(overrides: Record<string, Row[]> = {}) {
  const byMarker: Record<string, Row[]> = {
    '-- pub:vol:anchor': [ANCHOR_ROW],
    '-- pub:webstats:volume': [{ total_usd: '20252129.000501492452' }],
    '-- pub:webstats:xcm': [{ total_usd: '29032725.459562549211', transfers: '8721' }],
    '-- pub:webstats:accounts': [{ accounts: '115318' }],
    '-- mm:reserve-state': RESERVE_ROWS,
    '-- mm:reserve-cold': [],
    'FROM price_data.prices': PRICE_ROWS,
    '-- stableswap:share-pools': SHARE_POOL_ROWS,
    // /v1/stats/platform's volume half, so the reconciliation case can read the
    // TVL components this endpoint folds from.
    '-- pub:vol:omnipool': [{ scope: 'total', asset_id: '', volume_usd: '0.000000000000', fee_usd: '0.000000000000', protocol_fee_usd: '0.000000000000' }],
    '-- pub:vol:pool': [],
    '-- pub:vol:xyk-pools': [],
    '-- pub:vol:routed': [],
    // …and its HOLLAR-supply and protocol-revenue halves.
    '-- pub:cg:supply:erc20': [{ holders: '1', total: '1' }],
    '-- rev:cold-marks': [],
    '-- rev:month-parts': [],
    '-- rev:protocol-revenue-windows': [],
    '-- rev:tail': [],
    ...overrides,
  }
  const seen: { query: string; params: Record<string, unknown> }[] = []
  return {
    seen,
    query: vi.fn(({ query, query_params }: { query: string; query_params?: Record<string, unknown> }) => {
      seen.push({ query, params: query_params ?? {} })
      if (query.includes('FROM price_data.assets FINAL')) return result(ASSET_ROWS)
      if (query.includes('Bonds.TokenCreated')) return result([])
      for (const [marker, rows] of Object.entries(byMarker)) {
        if (query.includes(marker)) return result(rows)
      }
      throw new Error(`unexpected query: ${query.slice(0, 160)}`)
    }),
  }
}

/**
 * Every module this endpoint touches keeps process-global state — the response
 * cache and the asset registry — so each case is built on a fresh module graph. Every
 * figure is this index's own, so a request to anywhere else fails the case.
 */
async function freshApp(client: unknown) {
  vi.resetModules()
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('no upstream') }))
  const assets = await import('../../src/services/explorerAssets.ts')
  await assets.loadExplorerAssets(client as never)
  const { buildPublicApp } = await import('../../src/public/app.ts')
  const app: FastifyInstance = await buildPublicApp({ client: client as never, logger: false })
  return { app, stop: assets.stopExplorerAssetsRefresh }
}

afterEach(() => { vi.unstubAllGlobals() })

describe('GET /hydration-web/v1/stats', () => {
  it('serves the incumbent\'s five fields, de-duplicating pool-share collateral out of TVL', async () => {
    const client = fakeClient()
    const { app, stop } = await freshApp(client)
    try {
      const res = await app.inject('/hydration-web/v1/stats')
      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual({
        // Pools 15 100 + the money market's 1 150 supplied, LESS both folds: the
        // $400 of market collateral held as 2-Pool-GDOT (its pool is already in the
        // 15 100) and the $250 of aDOT the Omnipool supplies (already in the 1 150).
        tvl: 15_600,
        vol_30d: 20_252_129,
        xcm_vol_30d: 29_032_725.46,
        assets_count: ASSET_ROWS.length,
        accounts_count: 115_318,
      })
      expect(res.headers['cache-control']).toBe('public, max-age=600')
    } finally { await app.close(); stop() }
  })

  // The compatibility contract, held separately from the values, because the
  // values are deliberately different and the SHAPE deliberately is not. Probed
  // on the incumbent 2026-08-13 — api.hydradx.io and api.nice.hydration.cloud
  // both answered {"tvl":64967260.62509527,"vol_30d":53445446.608999826,
  // "xcm_vol_30d":22342407.0776,"assets_count":443,"accounts_count":108920}:
  // five keys in that order, three USD floats and two integer counts.
  it('carries the incumbent\'s five keys, in its order, as JSON numbers', async () => {
    const client = fakeClient()
    const { app, stop } = await freshApp(client)
    try {
      const res = await app.inject('/hydration-web/v1/stats')
      const body = res.json() as Record<string, unknown>
      // A JS object's key order IS its wire order, so this pins the serialized
      // document, not just the field set.
      expect(Object.keys(body)).toEqual(['tvl', 'vol_30d', 'xcm_vol_30d', 'assets_count', 'accounts_count'])
      for (const key of Object.keys(body)) expect([key, typeof body[key]]).toEqual([key, 'number'])
      // Numbers, never the decimal STRINGS the /v1 surfaces carry — this is one
      // of the inherited-contract exceptions to that convention.
      expect(res.body).not.toMatch(/"(tvl|vol_30d|xcm_vol_30d|assets_count|accounts_count)":\s*"/)
      // The two counts are integers on the wire, as the incumbent's 443 and
      // 108,920 are.
      expect(Number.isInteger(body.assets_count)).toBe(true)
      expect(Number.isInteger(body.accounts_count)).toBe(true)
    } finally { await app.close(); stop() }
  })

  it('folds the 30-day netted total in SQL, by the same rule nettedTradeScaled applies per trade', async () => {
    vi.resetModules()
    const { buildWebVolumeSql } = await import('../../src/public/services/webStats.ts')
    const { nettedTradeScaled, scaledUsd } = await import('../../src/services/poolVolumes.ts')
    const sql = buildWebVolumeSql()
    // A 30-day window returns ~200 k trades, well past the client's row cap, so the
    // netting max cannot be applied row by row in TS as the 24h surface does.
    expect(sql).toContain('greatest(side_in, side_out)')
    // aToken wrap round-trips are not swaps, exactly as the DefiLlama facade holds.
    expect(sql).toContain('HAVING min(all_aave) = 0')
    // Same rule on both sides of the boundary.
    const larger = (a: string, b: string) => (scaledUsd(a) > scaledUsd(b) ? scaledUsd(a) : scaledUsd(b))
    expect(nettedTradeScaled('1000.5', '999')).toBe(larger('1000.5', '999'))
    expect(nettedTradeScaled('500', '505.5')).toBe(larger('500', '505.5'))
  })

  it('reports no indexed transfer as a null XCM volume, over the same window as the trades', async () => {
    const client = fakeClient({ '-- pub:webstats:xcm': [{ total_usd: '0', transfers: '0' }] })
    const { app, stop } = await freshApp(client)
    try {
      expect((await app.inject('/hydration-web/v1/stats')).json()).toMatchObject({ xcm_vol_30d: null, vol_30d: 20_252_129 })
      const paramsOf = (marker: string) => client.seen.find(q => q.query.includes(marker))?.params
      expect(paramsOf('-- pub:webstats:xcm')).toEqual({ anchor: ANCHOR_ROW.anchor, hours: 720 })
      expect(paramsOf('-- pub:webstats:xcm')).toEqual(paramsOf('-- pub:webstats:volume'))
    } finally { await app.close(); stop() }
  })

  it('reconciles to the cent with the components /v1/stats/platform publishes', async () => {
    const client = fakeClient()
    const { app, stop } = await freshApp(client)
    try {
      const platform = (await app.inject('/v1/stats/platform')).json().tvl
      const headline = (await app.inject('/hydration-web/v1/stats')).json().tvl
      expect(platform).toMatchObject({
        totalUsd: '15100.00',
        moneyMarketSupplyUsd: '1150.00',
        moneyMarketFoldedUsd: '400.00',
        pooledATokenUsd: '250.00',
      })
      const n = (s: string) => Math.round(Number(s) * 100)
      // direct + custody = displayed + attributed custody, no remainder.
      expect(n(platform.totalUsd) + n(platform.moneyMarketSupplyUsd))
        .toBe(Math.round(headline * 100) + n(platform.moneyMarketFoldedUsd) + n(platform.pooledATokenUsd))
    } finally { await app.close(); stop() }
  })

  it('reports an empty leg projection as a null window, not a zero one', async () => {
    const client = fakeClient({ '-- pub:vol:anchor': [{ legs: '0', anchor: '2026-08-12 18:22:36', block_height: 0 }] })
    const { app, stop } = await freshApp(client)
    try {
      expect((await app.inject('/hydration-web/v1/stats')).json()).toMatchObject({ vol_30d: null, xcm_vol_30d: null })
    } finally { await app.close(); stop() }
  })
})

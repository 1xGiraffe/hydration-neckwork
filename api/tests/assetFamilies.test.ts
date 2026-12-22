import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ASSET_PRODUCTS } from '../src/routes/assetProducts.ts'
import { pageMeta } from '../src/routes/seo.ts'
import { assetFamilies, assetPagePath } from '../src/services/assetFamilies.ts'
import { BOND_SALES, BOND_SALE_BY_ORDER, BOND_TERMS, loadExplorerAssets, stopExplorerAssetsRefresh } from '../src/services/explorerAssets.ts'
import { JUICER_VAULTS } from '../src/services/juicer.ts'

// One economic asset, one page: which registry entries belong together is derived from
// the reserve map, the share set, the bond registry and the small product table.

const contract = (n: number) => '0x' + n.toString(16).padStart(40, 'c')
const asset = (assetId: number, symbol: string) => ({
  asset_id: assetId, symbol, name: symbol, decimals: 18, parachain_id: null,
  origin_ecosystem: null, origin_chain_id: null, origin_asset_id: null, evm_address: contract(assetId),
})
const precompile = (assetId: number) => '0x' + '0'.repeat(31) + '1' + assetId.toString(16).padStart(8, '0')
const reserve = (assetId: number, aToken: number, market = 'core') => ({ asset_address: precompile(assetId), atoken: contract(aToken), market_key: market })

const ASSETS = [
  asset(0, 'HDX'), asset(670, 'stHDX'), asset(67, 'GIGAHDX'), asset(222, 'HOLLAR'), asset(55, 'BIL'), asset(550, 'uBIL'),
  asset(5, 'DOT'), asset(1001, 'aDOT'), asset(16, 'GLMR'),
  asset(69, 'GDOT'), asset(690, '2-Pool-GDOT'),
  // Two registry assets are called HUSDC, so neither share IS its wrapper; each still leads its own pool.
  asset(1110, 'HUSDC'), asset(110, '2-Pool-HUSDC'), asset(1114, 'HUSDC'), asset(114, '2-Pool-HUSDC'),
  asset(103, '3-Pool'), asset(1008, 'a3-Pool'), asset(100, '4-Pool'),
  ...JUICER_VAULTS.map(v => asset(v.shareAssetId, `j${v.shareAssetId}`)),
  asset(1001351, 'HOLLARb'), asset(1001353, 'HOLLARb'),
]
const RESERVES = [reserve(5, 1001), reserve(670, 67, 'gigahdx'), reserve(550, 55, 'bil'), reserve(690, 69), reserve(110, 1110), reserve(114, 1114), reserve(103, 1008)]
const POOLS = [690, 110, 114, 103, 100].map(pool_id => ({ pool_id, members: [10, 22] }))
const term = (id: number, round: number) => ({
  bond_id: id, underlying: 222, issuer: '0x' + '11'.repeat(32), maturity: String(Date.UTC(2026, 6 + round, 1)), block_height: 9_000_000 + round, ts: Date.UTC(2026, round, 1) / 1000,
})

const family = (path: string) => assetFamilies().find(f => f.path === path)
const ids = (path: string) => family(path)?.members.map(m => m.asset.assetId)

describe('asset families', () => {
  beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await loadExplorerAssets({
      query: vi.fn(async ({ query }: { query: string }) => ({
        json: async () => (query.includes('atoken_reserve_map') ? RESERVES
          : query.includes('stableswap_pool_state_history') ? POOLS
            : query.includes('Bonds.TokenCreated') ? [term(1001351, 1), term(1001353, 2)]
              : query.includes('AS issued') ? [1001351, 1001353].map(bond_id => ({ bond_id, issued: '1000' }))
                : query.includes('price_data.assets') ? ASSETS : []),
      })),
    } as never)
  })
  afterAll(() => {
    stopExplorerAssetsRefresh()
    BOND_TERMS.clear(); BOND_SALES.clear(); BOND_SALE_BY_ORDER.clear()
    vi.restoreAllMocks()
  })

  it('makes a Hydrated asset, its pool and its share one page', () => {
    expect(family('/asset/69')).toMatchObject({ title: 'GDOT', product: null, leadId: 69, poolId: 690 })
    expect(ids('/asset/69')).toEqual([69, 690])
    expect(family('/asset/69')!.members.map(m => m.label)).toEqual(['Token', 'Pool share'])
  })

  it('keeps two wrappers that share a symbol apart, each with its own pool', () => {
    expect(ids('/asset/1110')).toEqual([1110, 110])
    expect(ids('/asset/1114')).toEqual([1114, 114])
  })

  it('lets a pool lead when its receipt only restates the share\'s name', () => {
    expect(family('/pool/103')).toMatchObject({ title: '3-Pool', leadId: 103, poolId: 103 })
    expect(ids('/pool/103')).toEqual([103, 1008])
    expect(ids('/pool/100')).toEqual([100])
  })

  it('puts a receipt with its reserve, and leaves an asset that is only itself alone', () => {
    expect(ids('/asset/5')).toEqual([5, 1001])
    expect(assetFamilies().some(f => f.members.some(m => m.asset.assetId === 16))).toBe(false)
    expect(assetPagePath(16)).toBe('/asset/16')
  })

  it('puts each product\'s tokens on its page, in the table\'s order', () => {
    expect(family('/hdx')).toMatchObject({ product: 'hdx', leadId: 0, poolId: null })
    expect(ids('/hdx')).toEqual([0, 670, 67])
    expect(ids('/bil')).toEqual([55, 550])
    expect(family('/hollar')).toMatchObject({ product: 'hollar', leadId: 222, related: [{ title: 'HOLLAR Bonds', path: '/hollar-bonds' }] })
    // Juicer is several vaults: no one token is it.
    expect(family('/juicer')).toMatchObject({ product: 'juicer', leadId: null })
    for (const v of JUICER_VAULTS) expect(assetPagePath(v.shareAssetId)).toBe('/juicer')
    // No HDX bond is registered here, so HDX links to none.
    expect(family('/hdx')!.related).toEqual([])
  })

  it('makes every bond round a member of its family\'s page, newest first', () => {
    expect(ids('/hollar-bonds')).toEqual([1001353, 1001351])
    expect(family('/hollar-bonds')).toMatchObject({ product: 'bonds', leadId: null, related: [{ title: 'HOLLAR', path: '/hollar' }] })
    expect(family('/hollar-bonds')!.members.map(m => m.label)).toEqual(['Round 2', 'Round 1'])
  })

  it('places every asset in at most one family, at the path its page is served from', () => {
    const seen = new Set<number>()
    for (const f of assetFamilies()) for (const m of f.members) {
      expect(seen.has(m.asset.assetId), String(m.asset.assetId)).toBe(false)
      seen.add(m.asset.assetId)
      expect(assetPagePath(m.asset.assetId)).toBe(f.path)
    }
  })

  it('canonicalises every entry\'s URL to the family\'s page', () => {
    expect(pageMeta('/asset/690').canonicalPath).toBe('/asset/69')
    expect(pageMeta('/holders/69').canonicalPath).toBe('/asset/69')
    expect(pageMeta('/pool/690').canonicalPath).toBe('/asset/69')
    expect(pageMeta('/asset/1008').canonicalPath).toBe('/pool/103')
    expect(pageMeta('/asset/67').canonicalPath).toBe('/hdx')
    expect(pageMeta('/asset/1001351').canonicalPath).toBe('/hollar-bonds')
    for (const own of ['/asset/69', '/asset/16', '/pool/103']) expect(pageMeta(own).canonicalPath, own).toBeUndefined()
  })
})

describe('the product table', () => {
  it('is one module, byte-identical in the api and the app', () => {
    const api = readFileSync(new URL('../src/routes/assetProducts.ts', import.meta.url), 'utf8')
    const ui = readFileSync(new URL('../../explorer-ui/src/assetProducts.ts', import.meta.url), 'utf8')
    expect(ui).toBe(api)
  })

  it('names each asset once', () => {
    const all = ASSET_PRODUCTS.flatMap(p => p.members.map(m => m.assetId))
    expect(new Set(all).size).toBe(all.length)
  })
})

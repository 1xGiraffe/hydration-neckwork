import type { ClickHouseClient } from '../db/client.ts'
import { JUICER_VAULTS } from './juicer.ts'
import { bondFamilyOf, bondValueFactorWad, familyRounds, saleAnchor, type BondSale, type BondTerms } from './bonds.ts'
import { loadBondSales } from './bondSales.ts'
import { asJob } from './runningJobs.ts'

// Full asset registry (all 113 assets), independent of the trading-filtered
// cache in assetsService.ts. The Explorer must resolve symbol/decimals for every
// asset_id that can appear in balances/transfers, including foreign and aToken
// assets that the price UI hides.
export interface AssetOrigin {
  ecosystem: string
  chainId: string
  assetId: string | null
}

export interface ExplorerAsset {
  assetId: number
  iconAssetId: number
  // A POOL SHARE token's member assets, so a surface can draw the pool the way the
  // Hydration UI does — a cluster of what is in it — instead of one borrowed icon.
  // Absent on every ordinary asset. Each member is already resolved through
  // iconAssetIdFor, so an aToken member shows its reserve's artwork.
  iconAssetIds?: number[]
  symbol: string
  name: string | null
  decimals: number
  parachainId: number | null
  origin: AssetOrigin | null
}

interface AssetRow {
  asset_id: number
  symbol: string
  name: string
  decimals: number
  parachain_id: number | null
  origin_ecosystem: string | null
  origin_chain_id: string | null
  origin_asset_id: string | null
  evm_address: string | null
}

const cache = new Map<number, ExplorerAsset>()
let refreshTimer: ReturnType<typeof setInterval> | null = null
let loadInflight: Promise<void> | null = null
// The Omnipool hub asset. The on-chain registry still spells it LRNA / Lerna;
// every surface names it H2O (AGENTS.md), so both registry loaders — this one
// and the preis/market-stats loader in assetsService — rename it on load.
export const H2O_ASSET_ID = 1

// Every stableswap pool's member assets, keyed by the pool's SHARE token id (a
// pool's id IS its share token's registry id). Read from the MV-fed state history,
// which is the generic source: a pool registered tomorrow is covered with no code
// change, unlike the hand-kept alias maps below.
//
// This is what gives the multi-asset share tokens an icon at all. A pool with one
// dominant asset can borrow that asset's artwork (SHARE_TOKEN_UNDERLYING_ID), but
// 2-Pool is USDT+USDC and 4-Pool is four stablecoins — there is no single asset
// they could borrow from, so they rendered the letter placeholder.
//
// 17 rows, so the read is trivial and rides the registry's own refresh.
async function loadStableswapMembers(client: ClickHouseClient): Promise<Map<number, number[]>> {
  const out = new Map<number, number[]>()
  try {
    const res = await client.query({
      query: `SELECT pool_id, argMax(asset_ids, block_height) AS members
              FROM price_data.stableswap_pool_state_history GROUP BY pool_id`,
      format: 'JSONEachRow',
    })
    for (const row of await res.json<{ pool_id: number; members: number[] }>()) {
      if (Array.isArray(row.members) && row.members.length) out.set(Number(row.pool_id), row.members.map(Number))
    }
  } catch (err) {
    // A share token without its members renders as it did before — a borrowed icon
    // or the letter — so a failed read costs artwork, never correctness.
    console.error('[ExplorerAssets] stableswap member read failed:', err)
  }
  return out
}


/**
 * Pair every money-market aToken with the reserve it wraps, from the Aave reserve
 * map we already index — so a reserve opened on a new asset is priced and iconed
 * the moment the map sees it, with no code change.
 *
 * The table above is the SEED, not the whole truth: its entries are deliberate
 * exceptions the map cannot express (BIL is the traded leg while its underlying
 * uBIL has no feed at all; GIGAHDX prices off stHDX), so a discovered pair never
 * overwrites one. It only fills gaps.
 *
 * An underlying is named in the map by its ERC-20 precompile, whose low four bytes
 * ARE the asset id — `0x…0100000069` is asset 105. A reserve naming a contract this
 * chain has no asset for is skipped rather than guessed at.
 *
 * Measured: the Treasury wrapped four pool shares on 2026-09-16 into aTokens
 * registered in the same block, and every one of them reached the explorer with no
 * price and no icon because this pairing was hand-written.
 */
const PRECOMPILE_ASSET_RE = /^0x0{31}1([0-9a-f]{8})$/
function underlyingAssetIdOf(address: string, byContract: Map<string, number>): number | undefined {
  const addr = (address ?? '').toLowerCase()
  const precompiled = PRECOMPILE_ASSET_RE.exec(addr)
  if (precompiled) {
    const id = Number.parseInt(precompiled[1], 16)
    return Number.isSafeInteger(id) ? id : undefined
  }
  return byContract.get(addr)
}

async function discoverATokenUnderlyings(client: ClickHouseClient, rows: readonly AssetRow[]): Promise<void> {
  const byContract = new Map<string, number>()
  for (const r of rows) {
    const addr = (r.evm_address ?? '').toLowerCase()
    if (addr) byContract.set(addr, r.asset_id)
  }
  let reserves: { asset_address: string; atoken: string; market_key: string }[]
  try {
    const res = await client.query({
      query: `SELECT asset_address, atoken, market_key FROM price_data.atoken_reserve_map FINAL WHERE atoken != ''`,
      format: 'JSONEachRow',
    })
    reserves = await res.json<{ asset_address: string; atoken: string; market_key: string }>()
  } catch (err) {
    // The map is an enrichment, never a gate: without it the seeded pairs still work.
    console.error('[ExplorerAssets] aToken reserve map unavailable:', err)
    return
  }
  const symbolOf = new Map(rows.map(r => [r.asset_id, r.symbol]))
  const holdersOfSymbol = new Map<string, number>()
  for (const r of rows) holdersOfSymbol.set(r.symbol, (holdersOfSymbol.get(r.symbol) ?? 0) + 1)
  const pairs: { reserve: typeof reserves[number]; aTokenId: number; underlyingId: number | undefined }[] = []
  for (const reserve of reserves) {
    const aTokenId = byContract.get((reserve.atoken ?? '').toLowerCase())
    if (aTokenId == null) continue
    pairs.push({ reserve, aTokenId, underlyingId: underlyingAssetIdOf(reserve.asset_address, byContract) })
  }
  // The share/wrapper identity first, since it decides the direction of every alias
  // below. A reserve over a pool share is that share's wrapper (SHARE_WRAPPER, the
  // reserve fact); the share IS the wrapper only under the one share/wrapper rule
  // (isNamedShareWrapper) — then the share prices, displays and folds as it.
  const named = new Map<number, number>()
  for (const { reserve, aTokenId, underlyingId } of pairs) {
    if (underlyingId == null || underlyingId === aTokenId) continue
    // Exactly the writer's test — no market or share-set condition, which it has no
    // way to apply either.
    if (isNamedShareWrapper(symbolOf.get(underlyingId), symbolOf.get(aTokenId), sym => holdersOfSymbol.get(sym) ?? 0)) named.set(underlyingId, aTokenId)
    if (isStableswapShareToken(underlyingId) && MM_MARKETS.some(m => m.key === reserve.market_key)) {
      SHARE_WRAPPER[underlyingId] = { aTokenId, marketKey: reserve.market_key }
    }
  }
  setNamedShareWrappers(named)
  for (const { aTokenId, underlyingId } of pairs) {
    if (underlyingId == null || underlyingId === aTokenId) continue
    // The receipt fact, recorded before any alias decision below skips the pair.
    if (ATOKEN_RESERVE_ID[aTokenId] == null) ATOKEN_RESERVE_ID[aTokenId] = underlyingId
    // A hand-written pairing wins: it encodes a direction the map cannot.
    if (ATOKEN_UNDERLYING_ID[aTokenId] != null) continue
    // Never invert an alias that already runs the other way. The map calls
    // 2-Pool-GDOT the reserve of GDOT, while the share/wrapper rule prices the share
    // AS GDOT; taking both would alias the pair in a cycle, and priceAssetId would
    // walk it to its hop bound and land on whichever end the parity chose.
    if (NAMED_SHARE_WRAPPER[underlyingId] === aTokenId) continue
    ATOKEN_UNDERLYING_ID[aTokenId] = underlyingId
    if (PRICE_ALIAS_ID[aTokenId] == null) PRICE_ALIAS_ID[aTokenId] = underlyingId
    if (UNDERLYING_TO_ATOKEN_ID[underlyingId] == null) UNDERLYING_TO_ATOKEN_ID[underlyingId] = aTokenId
    console.log(`[ExplorerAssets] aToken ${aTokenId} → underlying ${underlyingId} (from the reserve map)`)
  }
}

// Uniswap v3 vault shares registered as assets: the vault's ERC-20 share token IS a
// registry asset when its contract is the asset's evm_address (aDOT-HOLLAR 1001354 is
// vault 0xa206…). Such an asset is drawn as its vault's two tokens and priced at what
// one share redeems for (explorerService withExplorerVaultSharePrices). Rebuilt with
// the directory; a failed read leaves the previous set.
const V3_VAULT_SHARES = new Map<number, { vault: string; members: [number, number] }>()
export function v3VaultShareAssets(): ReadonlyMap<number, { vault: string; members: [number, number] }> { return V3_VAULT_SHARES }

async function loadV3VaultMembers(client: ClickHouseClient, rows: readonly AssetRow[]): Promise<Map<number, number[]>> {
  const out = new Map<number, number[]>()
  const byContract = new Map<string, number>()
  for (const r of rows) {
    const addr = (r.evm_address ?? '').toLowerCase()
    if (addr) byContract.set(addr, r.asset_id)
  }
  let vaults: { vault_address: string; token0: string; token1: string }[]
  try {
    const res = await client.query({ query: `SELECT vault_address, token0, token1 FROM price_data.uniswap_v3_vaults FINAL`, format: 'JSONEachRow' })
    vaults = await res.json<{ vault_address: string; token0: string; token1: string }>()
  } catch (err) {
    console.error('[ExplorerAssets] v3 vaults unavailable:', err)
    return out
  }
  V3_VAULT_SHARES.clear()
  for (const v of vaults) {
    if (typeof v.vault_address !== 'string' || typeof v.token0 !== 'string' || typeof v.token1 !== 'string') continue
    const shareId = byContract.get(v.vault_address.toLowerCase())
    const a0 = underlyingAssetIdOf(v.token0, byContract)
    const a1 = underlyingAssetIdOf(v.token1, byContract)
    if (shareId == null || a0 == null || a1 == null) continue
    out.set(shareId, [a0, a1])
    V3_VAULT_SHARES.set(shareId, { vault: v.vault_address.toLowerCase(), members: [a0, a1] })
  }
  return out
}

const XYK_SHARE_MEMBERS = new Map<number, number[]>()

// XYK share token → its two assets, from the pool registry. A failed read draws the
// shares as before (their own placeholder) rather than failing the directory.
async function loadXykMembers(client: ClickHouseClient): Promise<Map<number, number[]>> {
  const out = new Map<number, number[]>()
  try {
    const res = await client.query({ query: `SELECT lp_asset_id, asset_a, asset_b FROM price_data.xyk_pool_registry FINAL`, format: 'JSONEachRow' })
    for (const r of await res.json<{ lp_asset_id: number; asset_a: number; asset_b: number }>()) {
      if ([r.lp_asset_id, r.asset_a, r.asset_b].every(Number.isInteger)) out.set(Number(r.lp_asset_id), [Number(r.asset_a), Number(r.asset_b)])
    }
  } catch (err) {
    console.error('[ExplorerAssets] xyk pools unavailable for share icons:', err)
  }
  return out
}

async function loadExplorerAssetsUncached(client: ClickHouseClient): Promise<void> {
  const res = await client.query({
    query: `SELECT asset_id, symbol, name, decimals, parachain_id, origin_ecosystem, origin_chain_id, origin_asset_id, evm_address FROM price_data.assets FINAL`,
    format: 'JSONEachRow',
  })
  const rows = await res.json<AssetRow>()
  const poolMembers = await loadStableswapMembers(client)
  // Additive only: a failed member read must not make a known share token look like
  // an ordinary asset, which would let currentPriceAssetId alias it again.
  for (const poolId of poolMembers.keys()) STABLESWAP_SHARE_IDS.add(poolId)
  // A v3 vault share draws as its vault's tokens the way a pool share draws as its
  // members; it is NOT a stableswap share, so it joins after that set is built.
  for (const [shareId, members] of await loadV3VaultMembers(client, rows)) if (!poolMembers.has(shareId)) poolMembers.set(shareId, members)
  // An XYK share token draws as its pair too (DOT / MYTH, not a blank #1000227): the
  // registry names both legs. Icons only — it is not a stableswap share either.
  const xykMembers = await loadXykMembers(client)
  for (const [shareId, members] of xykMembers) if (!poolMembers.has(shareId)) poolMembers.set(shareId, members)
  // Most XYK shares have no registry row of their own, so the uncached fallback in
  // assetDescriptor needs the pairing too. Kept on a failed read (an empty map).
  if (xykMembers.size) { XYK_SHARE_MEMBERS.clear(); for (const [id, m] of xykMembers) XYK_SHARE_MEMBERS.set(id, m) }
  // Before the cache is built: iconAssetIdFor reads the pairing, so a newly
  // discovered aToken must know its reserve to borrow that reserve's artwork.
  await discoverATokenUnderlyings(client, rows)
  cache.clear()
  for (const r of rows) {
    const symbol = r.asset_id === H2O_ASSET_ID ? 'H2O' : r.symbol
    const name = NAME_OVERRIDES[r.asset_id] ?? (r.asset_id === H2O_ASSET_ID ? 'H2O' : r.name)
    // A wrapper over a pool share inherits the pool's member cluster. a3-Pool is an
    // aToken whose reserve is 3-Pool, and 3-Pool is a multi-member pool with no single
    // asset to borrow artwork from — so resolving the wrapper to its reserve only moves
    // the problem: the reserve's icon IS the cluster, which was filed under the reserve's
    // id and never reached the wrapper. Own id wins, so a share token that is itself a
    // pool (2-Pool-GDOT) keeps its own members rather than its underlying's.
    const members = poolMembers.get(r.asset_id) ?? poolMembers.get(iconAssetIdFor(r.asset_id))
    cache.set(r.asset_id, {
      assetId: r.asset_id,
      iconAssetId: iconAssetIdFor(r.asset_id),
      ...(members && members.length > 1 ? { iconAssetIds: members.map(iconAssetIdFor) } : {}),
      symbol,
      name: name === symbol ? null : name,
      decimals: r.decimals,
      parachainId: r.parachain_id ?? null,
      origin: r.origin_ecosystem && r.origin_chain_id
        ? { ecosystem: r.origin_ecosystem, chainId: r.origin_chain_id, assetId: r.origin_asset_id ?? null }
        : null,
    })
  }
  inheritATokenOrigins()
  await injectBonds(client)
  buildDisplayFaces()
  if (!refreshTimer) {
    refreshTimer = setInterval(() => {
      loadExplorerAssets(client).catch(err => console.error('[ExplorerAssets] refresh failed:', err))
    }, 300_000)
    refreshTimer.unref()
  }
}

export function loadExplorerAssets(client: ClickHouseClient): Promise<void> {
  if (loadInflight) return loadInflight
  const request = asJob('asset-registry', () => loadExplorerAssetsUncached(client)).then(() => { markRegistryLoaded() }).finally(() => {
    if (loadInflight === request) loadInflight = null
  })
  loadInflight = request
  return request
}
// Resolves once the registry (bonds included) has loaded the first time: a reader that
// needs it — the bond refresher's first read, which can run before the boot path loads
// the registry — awaits it rather than reading an empty registry.
let markRegistryLoaded: () => void = () => {}
const registryLoaded = new Promise<void>(resolve => { markRegistryLoaded = resolve })
export const whenExplorerAssetsLoaded = (): Promise<void> => registryLoaded

export function stopExplorerAssetsRefresh(): void {
  if (!refreshTimer) return
  clearInterval(refreshTimer)
  refreshTimer = null
}

export function allExplorerAssets(): ExplorerAsset[] {
  return [...cache.values()]
}

// Resolve an asset id to a lightweight descriptor, falling back to a synthetic
// entry for ids not in the registry so the UI always has a symbol + decimals.
// Whether the registry has this asset at all — `assetDescriptor` answers with a
// placeholder otherwise, and a caller about to scale an amount by its decimals
// must know the difference between a real 12 and the placeholder's.
export function knownExplorerAsset(assetId: number): boolean {
  return cache.has(assetId)
}

// The asset's decimals, or null when the registry has never seen the id. Callers
// doing ARITHMETIC across two assets must use this rather than
// `assetDescriptor(id).decimals`: the descriptor answers an unknown id with a
// 12-decimal placeholder, which is fine for a label but silently scales a
// computed rate by orders of magnitude.
export function assetDecimalsOrNull(assetId: number): number | null {
  return cache.get(assetId)?.decimals ?? null
}

export function assetDescriptor(assetId: number): ExplorerAsset {
  const xykMembers = XYK_SHARE_MEMBERS.get(assetId)
  return cache.get(assetId) ?? {
    assetId,
    iconAssetId: iconAssetIdFor(assetId),
    ...(xykMembers ? { iconAssetIds: xykMembers.map(iconAssetIdFor) } : {}),
    symbol: `#${assetId}`,
    name: null,
    decimals: 12,
    parachainId: null,
    origin: null,
  }
}

// Parse an env-supplied id→id map (JSON object of numeric-string keys/values),
// used to extend hardcoded asset aliases without a deploy. Invalid entries are
// ignored rather than poisoning the whole registry.
function envIdMap(name: string): Record<number, number> {
  const raw = process.env[name]?.trim()
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const out: Record<number, number> = {}
    for (const [k, v] of Object.entries(parsed)) {
      const key = Number(k)
      const val = Number(v)
      if (Number.isInteger(key) && Number.isInteger(val)) out[key] = val
    }
    return out
  } catch {
    console.error(`[ExplorerAssets] ${name} is not valid JSON; ignoring`)
    return {}
  }
}

// Curated display names for registry entries whose on-chain name is empty or
// unhelpful. Applied at registry load; extend as new unnamed assets surface.
export const NAME_OVERRIDES: Record<number, string> = {
  67: 'Giga HDX',
  670: 'Staked HDX',
}

// Money-market aTokens are 1:1 with their reserve asset. This is the single
// source for price aliases, display metadata, holder reconstruction, and reverse
// reserve lookup. Extend it for future registered aTokens through the environment.
export const ATOKEN_UNDERLYING_ID: Record<number, number> = {
  1001: 5,        // aDOT   → DOT
  1002: 10,       // aUSDT  → USDT
  1003: 22,       // aUSDC  → USDC
  1004: 19,       // aWBTC  → WBTC
  1005: 15,       // avDOT  → vDOT
  1006: 1000765,  // atBTC  → tBTC
  1007: 34,       // aETH   → ETH
  1008: 103,      // a3-Pool→ 3-Pool
  1009: 1000752,  // aSOL   → SOL
  1039: 39,       // aPAXG  → PAXG
  1043: 43,       // aPRIME → PRIME
  1044: 44,       // aEURC  → EURC
  1046: 46,       // aapyUSD→ apyUSD
  1816: 816,      // aSIGIL → SIGIL (no price feed yet, included for completeness)
  67: 670,        // GIGAHDX→ stHDX (the gigahdx market's aToken — HDX staking receipt)
  55: 550,        // BIL    → uBIL (the bil market's aToken — Brazilian invoice receivables)
  ...envIdMap('EXPLORER_EXTRA_ATOKEN_UNDERLYING'),
}

// EVERY registry aToken → the reserve asset it is a receipt for, whichever way its
// price runs. ATOKEN_UNDERLYING_ID above is the PRICE/DISPLAY direction and so leaves
// out the wrappers a pool share prices off — the Hydrated pools' GDOT, GETH, GSOL,
// HUSDC, HUSDT, HUSDS, HUSDe and HEURC, whose share (2-Pool-GDOT, …) displays as the
// wrapper (SHARE_TOKEN_UNDERLYING_ID) — because aliasing both ways would cycle. Those
// ARE aTokens all the same: rebasing receipts in EVM storage whose value is a
// money-market supply. So a question about the receipt itself ("does a pool leg sit
// in the money market", "is this pallet row a receipt") reads this map; a price or
// display lookup, and the share-fold machinery that owns the wrappers' holders and
// supply, keep ATOKEN_UNDERLYING_ID. Seeded with the hand-written pairs and completed
// from atoken_reserve_map at every registry load (discoverATokenUnderlyings), so a
// Hydrated pool opened tomorrow is recognised with no code change.
export const ATOKEN_RESERVE_ID: Record<number, number> = { ...ATOKEN_UNDERLYING_ID }
export function isMoneyMarketAToken(assetId: number): boolean {
  return ATOKEN_RESERVE_ID[assetId] != null
}

// Money-market reserve contracts that aren't the standard ERC-20 precompile (HOLLAR).
// Extend via EXPLORER_EXTRA_MM_CONTRACT_ASSET ({"0x…":<assetId>}) when a new market adds a
// deployed-token reserve. Read once at module load, like EXPLORER_EXTRA_ATOKEN_UNDERLYING,
// in every process that imports this leaf (api, derivations, api-public, api-data);
// docker-compose.yml passes both variables to exactly those four services. api-mcp
// imports no service leaf (it answers over HTTP from `api`), so it needs neither.
function envContractAssetMap(): Record<string, number> {
  const raw = process.env.EXPLORER_EXTRA_MM_CONTRACT_ASSET?.trim()
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const out: Record<string, number> = {}
    for (const [k, v] of Object.entries(parsed)) {
      const id = Number(v)
      if (/^0x[0-9a-fA-F]{40}$/.test(k) && Number.isInteger(id)) out[k.toLowerCase()] = id
    }
    return out
  } catch {
    console.error('[ExplorerAssets] EXPLORER_EXTRA_MM_CONTRACT_ASSET is not valid JSON; ignoring')
    return {}
  }
}
export const MM_CONTRACT_ASSET: Readonly<Record<string, number>> = { '0x531a654d1696ed52e7275a8cede955e82620f99a': 222, ...envContractAssetMap() }

// A money-market reserve address → its registry asset id: the ERC-20 precompile
// (0x…01 + 8-hex asset id) encodes the id, and a deployed contract (HOLLAR) is looked up.
export function assetIdFromMmAddress(addr: string): number | null {
  const h = (addr ?? '').toLowerCase().replace(/^0x/, '')
  if (MM_CONTRACT_ASSET['0x' + h] != null) return MM_CONTRACT_ASSET['0x' + h]
  if (h.length === 40 && /^0{30}01/.test(h)) return parseInt(h.slice(32), 16)
  return null
}

// The reverse: every reserve address an asset (or its aToken) can be filed under — the
// standard precompile plus any deployed contract mapped to the same id.
export function mmReserveAddressForAsset(assetId: number): string[] {
  const reserveId = ATOKEN_UNDERLYING_ID[assetId] ?? assetId
  const standard = '0x' + '0'.repeat(30) + '01' + reserveId.toString(16).padStart(8, '0')
  const deployed = Object.entries(MM_CONTRACT_ASSET)
    .filter(([, id]) => id === reserveId)
    .map(([addr]) => addr)
  return [...new Set([standard, ...deployed])]
}

// aTokens normally borrow their reserve asset's artwork (aDOT → DOT). Branded
// product tokens are the exception: they ship their own CDN icon, so they must NOT
// alias to the underlying's — GIGAHDX's underlying stHDX has no icon at all, which
// is why the alias left GIGAHDX iconless, and BIL's own art is the listed brand
// while uBIL's marks the wrapped receivable. Price aliasing (priceAssetId) is
// unaffected.
const OWN_ICON_ASSET_IDS = new Set<number>([67, 55]) // GIGAHDX, BIL
// A wrapper with no artwork of its own borrows its underlying's, the same rule the
// Hydration UI applies (an asset without `iconSrc` that is an aToken, a bond or a
// stableswap share resolves through `underlyingAssetId`). aTokens and bonds already
// carried it; pool SHARE tokens are folded here too, so 2-Pool-GDOT shows GDOT and
// 2-Pool-WETH shows ETH rather than the letter placeholder their own ids resolve to.
// Single-hop on purpose: the two maps never chain, and a share token whose underlying
// is itself iconless (the Hollar-wrapped stables) resolves to the id the UI holds a
// composite for.
export function iconAssetIdFor(assetId: number): number {
  if (OWN_ICON_ASSET_IDS.has(assetId)) return assetId
  return ATOKEN_UNDERLYING_ID[assetId] ?? SHARE_TOKEN_UNDERLYING_ID[assetId] ?? assetId
}

// An aToken uses its reserve asset's artwork, so its origin badge must describe
// that same reserve too. Keep explicit aToken metadata authoritative if the
// registry gains it later, and only fill fields that are currently absent.
function inheritATokenOrigins(): void {
  for (const [aTokenId, underlyingId] of Object.entries(ATOKEN_UNDERLYING_ID)) {
    const aToken = cache.get(Number(aTokenId))
    const underlying = cache.get(underlyingId)
    if (!aToken || !underlying) continue

    const parachainId = aToken.parachainId ?? underlying.parachainId
    const origin = aToken.origin ?? underlying.origin
    if (parachainId === aToken.parachainId && origin === aToken.origin) continue
    cache.set(aToken.assetId, { ...aToken, parachainId, origin })
  }
}

// Bond tokens (Bonds pallet) aren't published to the asset registry the way ordinary
// assets are, so they otherwise reach the explorer as a bare `#id` with no name,
// icon or price. Each bond maps 1:1 to an underlying asset + a maturity via
// Bonds.TokenCreated, so we synthesise a registry entry that borrows the underlying's
// icon / decimals / origin. Its price is the bond rule (bonds.ts bondValueFactorWad) ×
// the underlying's: CURRENT on every current surface (strategySharePrice.ts
// withDerivedSharePrices, which is why currentPriceAssetId stops at a bond), HISTORICAL
// as the underlying's candle (the alias) × the factor at the event's or bucket's time
// (bondFactorWadAt; its SQL twin is explorerService bondCloseSql). Runs on every
// registry refresh, so new bonds
// appear automatically. Best-effort: a failed lookup leaves bonds as bare ids, never the
// rest of the registry.
// bond id → the asset it redeems for, one entry per Bonds.TokenCreated. The bond
// activity builders read it to tell a bond from any other aliased asset and to list
// the underlying beside the bond in a row's asset references.
export const BOND_UNDERLYING_ID: Record<number, number> = {}
// bond id → its terms and where its primary sale priced it (bonds.ts BondTerms).
export const BOND_TERMS = new Map<number, BondTerms>()
// bond id → its primary-sale sources, and every source by OTC order id (the activity
// builders name a bond sale's rows from it) — the shared sale read (bondSales.ts).
export const BOND_SALES = new Map<number, BondSale[]>()
export const BOND_SALE_BY_ORDER = new Map<string, BondSale>()
// Every fill of a venue whose fills are trades (an LBP), by the identity of the trade
// row it is — its block and the row's event (`<block>:e<i>`, BondSaleFill.rowEvents) —
// so the activity builders can tell a trade that WAS a bond purchase, however many
// fills an extrinsic holds and whether or not it is signed; and by extrinsic, for a
// trade page addressed by its extrinsic.
export const BOND_SALE_TRADES = new Map<string, { sale: BondSale; fill: number }>()
export const BOND_SALE_TRADES_BY_EXTRINSIC = new Map<string, Array<{ sale: BondSale; fill: number }>>()
export const bondSaleTradeKey = (block: number, eventIndex: number): string => `${block}:e${eventIndex}`
async function injectBonds(client: ClickHouseClient): Promise<void> {
  type CreatedRow = { bond_id: number; underlying: number; issuer: string; maturity: string; block_height: number; ts: number }
  let rows: CreatedRow[]
  try {
    const res = await client.query({
      query: `SELECT JSONExtractInt(args_json,'bondId') AS bond_id,
                     JSONExtractInt(args_json,'assetId') AS underlying,
                     JSONExtractString(args_json,'issuer') AS issuer,
                     toString(JSONExtractUInt(args_json,'maturity')) AS maturity,
                     block_height, toUnixTimestamp(block_timestamp) AS ts
              FROM price_data.raw_events
              -- pallet-bonds creates a bond's token in the call that first issues it, so
              -- every TokenCreated shares a block with an Issued (bond_activity): a
              -- primary-key read of those blocks, not a scan of raw_events by name
              WHERE block_height IN (SELECT DISTINCT block_height FROM price_data.bond_activity WHERE event_name = 'Bonds.Issued')
                AND event_name = 'Bonds.TokenCreated'`,
      format: 'JSONEachRow',
    })
    rows = await res.json<CreatedRow>()
  } catch (err) {
    console.error('[ExplorerAssets] bond registry load failed:', err instanceof Error ? err.message : err)
    return
  }
  const bondIds = rows.map(r => Number(r.bond_id)).filter(id => Number.isInteger(id) && id > 0)
  const isBond = (id: number) => bondIds.includes(id)
  // Σ issued and the sales are each read on their own: a failed read keeps what the
  // previous load stated for every bond (its issued amount, its sale anchor) rather
  // than wiping it — a failed sale read must never leave every bond unpriced.
  let issued: Map<number, string> | null = null
  let sales: BondSale[] | null = null
  if (bondIds.length) {
    await Promise.all([
      client.query({
        query: `SELECT JSONExtractInt(args_json,'bondId') AS bond_id, toString(sum(toUInt256OrZero(JSONExtractString(args_json,'amount')))) AS issued
                FROM price_data.bond_activity FINAL WHERE event_name = 'Bonds.Issued' GROUP BY bond_id`,
        format: 'JSONEachRow',
      }).then(r => r.json<{ bond_id: number; issued: string }>())
        .then(list => { issued = new Map(list.map(x => [Number(x.bond_id), x.issued])) })
        .catch(err => console.error('[ExplorerAssets] bond issue read failed; keeping the previous amounts:', err instanceof Error ? err.message : err)),
      loadBondSales(client, bondIds, {
        isBond,
        underlyingOf: id => { const r = rows.find(x => Number(x.bond_id) === id); return r ? Number(r.underlying) : undefined },
        decimalsOf: id => (cache.get(id) ?? assetDescriptor(id)).decimals,
      })
        .then(list => { sales = list })
        .catch(err => console.error('[ExplorerAssets] bond sale read failed; keeping the previous sale anchors:', err instanceof Error ? err.message : err)),
    ])
  }
  applyBondRegistry(rows.map(r => ({
    bondId: Number(r.bond_id), underlyingId: Number(r.underlying), issuer: String(r.issuer ?? '').toLowerCase(),
    maturityMs: Number(r.maturity), createdBlock: Number(r.block_height), createdMs: Number(r.ts) * 1000,
  })), issued, sales, Date.now())
}

/**
 * Installs the bond registry: each bond's synthesised asset entry, its historical alias
 * (the underlying) and its terms. `issued` / `sales` null means that read failed: the
 * previous amounts, sources and anchors stand. Exported for the tests.
 */
export function applyBondRegistry(
  created: ReadonlyArray<Omit<BondTerms, 'issued' | 'anchor'>>,
  issued: ReadonlyMap<number, string> | null,
  sales: readonly BondSale[] | null,
  nowMs: number,
): void {
  if (sales) {
    BOND_SALES.clear()
    BOND_SALE_BY_ORDER.clear()
    BOND_SALE_TRADES.clear()
    BOND_SALE_TRADES_BY_EXTRINSIC.clear()
    for (const s of sales) {
      ;(BOND_SALES.get(s.bondId) ?? BOND_SALES.set(s.bondId, []).get(s.bondId)!).push(s)
      if (s.venue === 'otc') BOND_SALE_BY_ORDER.set(s.id, s)
      if (s.venue !== 'lbp') continue
      s.fills.forEach((f, i) => {
        for (const e of f.rowEvents ?? [f.eventIndex]) BOND_SALE_TRADES.set(bondSaleTradeKey(f.block, e), { sale: s, fill: i })
        if (f.extrinsicIndex != null) {
          const k = `${f.block}:x${f.extrinsicIndex}`
          ;(BOND_SALE_TRADES_BY_EXTRINSIC.get(k) ?? BOND_SALE_TRADES_BY_EXTRINSIC.set(k, []).get(k)!).push({ sale: s, fill: i })
        }
      })
    }
  }
  for (const r of created) {
    if (!Number.isInteger(r.bondId) || r.bondId <= 0) continue
    const base = cache.get(r.underlyingId) ?? assetDescriptor(r.underlyingId)
    const matures = Number.isFinite(r.maturityMs) && r.maturityMs > 0 ? new Date(r.maturityMs).toISOString().slice(0, 10) : null
    cache.set(r.bondId, {
      assetId: r.bondId,
      iconAssetId: base.iconAssetId,
      symbol: `${base.symbol}b`,
      name: `${base.name ?? base.symbol} Bond${matures ? ` · matures ${matures}` : ''}`,
      decimals: base.decimals,
      parachainId: base.parachainId,
      origin: base.origin,
    })
    // HISTORICAL candles through the underlying (priceAssetId); every historical value
    // then applies the bond rule's factor at the event's time (bondFactorWadAt).
    PRICE_ALIAS_ID[r.bondId] = r.underlyingId
    BOND_UNDERLYING_ID[r.bondId] = r.underlyingId
    if (!(Number.isFinite(r.maturityMs) && r.maturityMs > 0)) continue
    const prev = BOND_TERMS.get(r.bondId)
    const t: BondTerms = { ...r, issued: issued?.get(r.bondId) ?? prev?.issued ?? '0', anchor: prev?.anchor ?? null }
    if (sales) t.anchor = saleAnchor(BOND_SALES.get(r.bondId) ?? [], t, id => (cache.get(id) ?? assetDescriptor(id)).decimals, nowMs)
    BOND_TERMS.set(r.bondId, t)
  }
}

/** The bond rule's factor for `assetId` at `ms` (WAD): undefined for an asset that is not a bond, null when the rule states nothing. */
export function bondFactorWadAt(assetId: number, ms: number): bigint | null | undefined {
  const t = BOND_TERMS.get(assetId)
  return t ? bondValueFactorWad(t, ms) : undefined
}
/** A bond's family and round (round 1 is its family's first issued bond); null when no family shows it. */
export function bondRoundOf(bondId: number): { family: string; round: number } | null {
  const t = BOND_TERMS.get(bondId)
  const f = t ? bondFamilyOf(t.underlyingId) : undefined
  if (!t || !f) return null
  const i = familyRounds(BOND_TERMS.values(), t.underlyingId).findIndex(x => x.bondId === bondId)
  return i < 0 ? null : { family: f.key, round: i + 1 }
}

// Stableswap/pool SHARE tokens → the asset whose ARTWORK a share borrows
// (iconAssetIdFor), seeding the share-id set (STABLESWAP_SHARE_IDS) and the public
// API's frozen money-market event filter (UNDERLYING_TO_SHARE_IDS). It is NOT an
// identity: which share IS which asset — for price, display, holdings and supply —
// is the one share/wrapper rule (NAMED_SHARE_WRAPPER), derived from the registry
// and the reserve map. 2-Pool-PRIME borrows PRIME's icon; it is not PRIME.
export const SHARE_TOKEN_UNDERLYING_ID: Record<number, number> = {
  104: 34,     // 2-Pool-WETH   → ETH
  110: 1110,   // 2-Pool-HUSDC  → HUSDC
  111: 1111,   // 2-Pool-HUSDT  → HUSDT
  112: 1112,   // 2-Pool-HUSDS  → HUSDS
  113: 1113,   // 2-Pool-HUSDe  → HUSDe
  143: 43,     // 2-Pool-PRIME  → PRIME
  146: 46,     // 2-Pool-apyUSD → apyUSD
  10055: 55,   // 2-Pool-BIL    → BIL
  690: 69,     // 2-Pool-GDOT   → GDOT
  4200: 420,   // 2-Pool-GETH   → GETH
  10044: 4444, // 2-Pool-HEURC  → HEURC
  90001: 9001, // 2-Pool-GSOL   → GSOL
}
// Duplicate/wrapped registry entries whose economic price should follow the
// canonical listed asset. They keep their own balances/holders; only price and
// price history are aliased.
const DUPLICATE_PRICE_ALIAS_ID: Record<number, number> = {
  42: 44,        // EURC          → EURC (Moonbeam Wormhole)
  1000746: 44,   // EURC.s        → EURC (Moonbeam Wormhole)
  // stHDX is staked HDX (pallet-gigahdx): the HDX↔stHDX rate is floored at
  // 1:1 and drifts up only as staking yield accrues, so the HDX price is a
  // tight floor for it (and transitively for GIGAHDX, its aToken).
  670: 0,        // stHDX         → HDX
  // BIL inverts the usual aToken direction: the aToken IS the liquid traded leg
  // (HSM/router trades quote BIL directly) while its underlying uBIL never
  // trades. The self-entry overrides the ATOKEN_UNDERLYING_ID spread so BIL
  // keeps its own feed, and uBIL — an Aave underlying, always 1:1 with its
  // rebasing aToken — values through it. Without the self-entry the pair would
  // alias in both directions and priceAssetId's hop bound would leave uBIL
  // resolving to itself, unpriced. That is the HISTORICAL rule (candles, the value
  // chart's buckets: the feed tracks the vault's rate through the pool's peg); every
  // CURRENT price map states both at the vault's exchange rate in HOLLAR
  // (strategySharePrice.ts).
  55: 55,        // BIL           → itself (own feed)
  550: 55,       // uBIL          → BIL
}
// A Juicer vault's share token (jETH) is worth its exchange rate in the vault's
// collateral (2-Pool-GETH). Every CURRENT price map states that rate exactly
// (strategySharePrice.ts, from the refresher's pinned read); HISTORY — candles, the value
// chart's buckets — values a share at ONE collateral unit through this alias, which is
// exact while the rate is 1: no harvest had compounded through block 16,731,000 (every
// Deposited log's assets equal its shares bar the bootstrap's rounding) and the rate
// read 1.0000. After the first harvest the history understates a share by the rate's
// growth over 1 (the funded earnings), which is the approximation, and the only place
// it applies.
const JUICER_SHARE_PRICE_ALIAS_ID: Record<number, number> = Object.fromEntries(JUICER_VAULTS.map(v => [v.shareAssetId, v.collateralAssetId]))
// Every asset that should be priced via another asset: aTokens, duplicates, bonds,
// Juicer shares and the pool shares a named wrapper IS (added at registry load, setNamedShareWrappers).
export const PRICE_ALIAS_ID: Record<number, number> = { ...ATOKEN_UNDERLYING_ID, ...DUPLICATE_PRICE_ALIAS_ID, ...JUICER_SHARE_PRICE_ALIAS_ID }

// The asset id whose HISTORICAL price series values `assetId` — the one rule every
// historical valuation applies (explorer, Data API, public API, derivations, the
// pair-candle routes): itself, unless it is an aToken, a duplicate, a bond or a
// share a named wrapper IS, in which case the id its alias walk ends at.
export function priceAssetId(assetId: number): number {
  // Aliases can chain (GIGAHDX → stHDX → HDX); resolve transitively with a
  // small bound so a (mis)configured cycle can't loop forever.
  let id = assetId
  for (let hop = 0; hop < 4; hop++) {
    const next = PRICE_ALIAS_ID[id]
    if (next == null || next === id) return id
    id = next
  }
  return id
}

// Every stableswap share token (a pool's id IS its share token's registry id): the
// hand-kept SHARE_TOKEN_UNDERLYING_ID keys plus every pool the state history has ever
// seen, added at each registry load (loadStableswapMembers), so a pool registered
// tomorrow is recognised with no code change.
const STABLESWAP_SHARE_IDS = new Set<number>(Object.keys(SHARE_TOKEN_UNDERLYING_ID).map(Number))
export function isStableswapShareToken(assetId: number): boolean {
  return STABLESWAP_SHARE_IDS.has(assetId)
}
/** Test seam: register a share token id the way a registry load would. */
export function registerStableswapShareToken(assetId: number): void {
  STABLESWAP_SHARE_IDS.add(assetId)
}

// ─── The share/wrapper rule ───────────────────────────────────────────────────
// A Hydrated pool share IS its money-market wrapper — the one fact behind a share's
// historical price, its display face, its holdings row and its supply fold — when
//
//   W is the aToken Aave initialized over share S (the reserve map, SHARE_WRAPPER),
//   W's symbol is S's minus its `N-Pool-` prefix, and no other registry asset
//   carries that symbol.
//
// The same rule decides what the price writer publishes (src/registry/tracker.ts,
// lpAliasesFor): the wrapper is minted 1:1 over the share, so they carry one price,
// written under W only. So a share the rule names prices as W, shows as W, and its
// holdings count toward W's supply: 2-Pool-HUSDC IS HUSDC, 2-Pool-GDOT IS GDOT. A
// share it does not name is a pool position of its own, priced at its own NAV
// series: 2-Pool-PRIME holds PRIME + HOLLAR and was once published as PRIME ($1.06
// against a redeemable $1.019; 2-Pool-apyUSD $1.41 against $1.009); a2-Pool-PRIME
// over it is an ordinary aToken, priced THROUGH the share. Counting a leg-holding
// share into its leg's supply also counts the pool's reserve twice: BIL read $3.14M
// against a $2.52M supply. Recomputed whole at every registry load; a failed
// reserve-map read keeps the last pairing.
const NAMED_SHARE_WRAPPER: Record<number, number> = {}
export function isNamedShareWrapper(
  shareSymbol: string | undefined,
  wrapperSymbol: string | undefined,
  holdersOfSymbol: (symbol: string) => number,
): boolean {
  const suffix = shareSymbol?.match(/^\d+-Pool-(.+)$/)?.[1]
  return suffix != null && suffix === wrapperSymbol && holdersOfSymbol(suffix) === 1
}
function setNamedShareWrappers(named: ReadonlyMap<number, number>): void {
  for (const share of Object.keys(NAMED_SHARE_WRAPPER).map(Number)) {
    if (named.get(share) === NAMED_SHARE_WRAPPER[share]) continue
    delete NAMED_SHARE_WRAPPER[share]
    if (PRICE_ALIAS_ID[share] != null && ATOKEN_UNDERLYING_ID[share] == null) delete PRICE_ALIAS_ID[share]
  }
  for (const [share, wrapper] of named) {
    NAMED_SHARE_WRAPPER[share] = wrapper
    PRICE_ALIAS_ID[share] = wrapper
    // A wrapper aliased to its share while it was unnamed (a rename) would now
    // close a cycle: the share IS the wrapper, so the wrapper prices as itself.
    if (ATOKEN_UNDERLYING_ID[wrapper] === share) delete ATOKEN_UNDERLYING_ID[wrapper]
    if (PRICE_ALIAS_ID[wrapper] === share) delete PRICE_ALIAS_ID[wrapper]
    if (UNDERLYING_TO_ATOKEN_ID[share] === wrapper) delete UNDERLYING_TO_ATOKEN_ID[share]
  }
}
/** Test seam: record the pairs a registry load would derive under the rule. */
export function registerNamedShareWrappers(pairs: Iterable<readonly [number, number]>): void {
  setNamedShareWrappers(new Map(pairs))
}
/** The wrapper share `shareId` IS under the one share/wrapper rule, if any. */
export function namedShareWrapperOf(shareId: number): number | undefined {
  return NAMED_SHARE_WRAPPER[shareId]
}

/** Whether a share IS its display asset: its holdings add to that asset's supply and show under its row (the share/wrapper rule). */
export function shareFoldsIntoDisplaySupply(shareId: number): boolean {
  return NAMED_SHARE_WRAPPER[shareId] != null
}

/** The share ids whose holdings add to `displayId`'s supply. */
export function supplyFoldedShareIds(displayId: number): number[] {
  return Object.entries(NAMED_SHARE_WRAPPER).filter(([, id]) => id === displayId).map(([shareId]) => Number(shareId))
}

/** Every share that folds into a display asset, with that asset — the fold's full set. */
export function foldedShareEntries(): [number, number][] {
  return Object.entries(NAMED_SHARE_WRAPPER).map(([share, wrapper]) => [Number(share), wrapper])
}

// The id whose CURRENT price values `assetId` when it has no entry of its own:
// priceAssetId's alias walk, stopped at the first stableswap share token. A share's
// current price is never borrowed from an underlying — each current price map
// carries the share's own derived redeemable value (lpMath.stableswapSharePrices)
// under the share's id, or nothing when a leg is unpriced — so an aToken over a
// share (a3-Pool → 3-Pool) without a feed of its own values through the share, and
// the share itself resolves to itself. Look prices up through currentPriceOf, which
// applies the one precedence rule; this is the alias half of it. priceAssetId keeps
// the full walk for HISTORICAL (candle) valuation, where a named share reads its
// wrapper's series and every other share its own.
export function currentPriceAssetId(assetId: number): number {
  let id = assetId
  for (let hop = 0; hop < 4; hop++) {
    // A share's and a bond's current entry is its own derived price (what it redeems
    // for; the bond rule) — never its alias's.
    if (STABLESWAP_SHARE_IDS.has(id) || BOND_UNDERLYING_ID[id] != null) return id
    const next = PRICE_ALIAS_ID[id]
    if (next == null || next === id) return id
    id = next
  }
  return id
}

/**
 * The CURRENT price of `assetId` in a surface's current price map — the ONE lookup
 * rule every current-value surface (explorer price map, public /v1/accounts/balances,
 * Data API) applies: the asset's OWN entry first (its feed, or for a share token its
 * derived redeemable value), else the entry of the asset currentPriceAssetId
 * resolves it to. So an aToken with a feed of its own (GDOT, over the 2-Pool-GDOT
 * share) values at that feed, and one without values through its alias — a share
 * where the walk reaches one. A share with no entry is unpriced: currentPriceAssetId
 * resolves a share to itself, so it is never walked on to an underlying.
 */
export function currentPriceOf<T>(prices: ReadonlyMap<number, T>, assetId: number): T | undefined {
  return prices.get(assetId) ?? prices.get(currentPriceAssetId(assetId))
}

// The asset id under which `assetId` should be DISPLAYED in per-account holdings:
// a held Stableswap pool-share token (2-Pool-GDOT, …) is shown as the wrapper it IS
// (GDOT; the share/wrapper rule), mirroring preis-ui which hides "-Pool" tokens;
// 2-Pool-BIL, 2-Pool-PRIME, 2-Pool-apyUSD and 2-Pool-WETH stay themselves. Unlike
// priceAssetId this folds ONLY share tokens, never aTokens (aToken / money-market
// collateral is folded separately via the MM path). Aggregate holder/supply views
// may fold these only when the hidden share id is removed from presentation and a
// money-market custody balance is replaced—not added to—its beneficial aToken
// holders; otherwise the vault would be double-counted.
export function displayAssetId(assetId: number): number {
  return NAMED_SHARE_WRAPPER[assetId] ?? assetId
}

// Reverse of ATOKEN_UNDERLYING_ID: underlying reserve asset id → its aToken id.
// Used to label money-market collateral with the aToken the user actually holds
// (e.g. a DOT supply shows as aDOT, matching the Hydration wallet/borrow UI).
export const UNDERLYING_TO_ATOKEN_ID: Record<number, number> = Object.fromEntries(
  Object.entries(ATOKEN_UNDERLYING_ID).map(([aToken, underlying]) => [underlying, Number(aToken)]),
)

// A stableswap share that is itself a money-market reserve → the aToken minted
// over it and the market it is in: the Hydration app's "Hydrated" pools (HUSDT
// over 2-Pool-HUSDT, GDOT over 2-Pool-GDOT, a3-Pool over 3-Pool), whose
// add-liquidity flow supplies the share and hands the holder the aToken. Filled
// from the reserve map at registry load (discoverATokenUnderlyings) as a fact
// about the reserve, recorded whichever way the price alias runs — which is why
// UNDERLYING_TO_ATOKEN_ID (the alias direction) cannot serve: the share prices
// OFF its wrapper there, so the pair is skipped. The wrapper NAMES the pool
// (`named`) exactly under the share/wrapper rule: HUSDT and GDOT, never a3-Pool.
export interface ShareWrapper { aTokenId: number; marketKey: string }
export const SHARE_WRAPPER: Record<number, ShareWrapper> = {}
export function shareWrapperOf(shareId: number): (ShareWrapper & { named: boolean }) | undefined {
  const w = SHARE_WRAPPER[shareId]
  return w ? { ...w, named: NAMED_SHARE_WRAPPER[shareId] === w.aTokenId } : undefined
}
/** Test seam: pair a share with its wrapper the way a registry load would. */
export function registerShareWrapper(shareId: number, wrapper: ShareWrapper | null): void {
  if (wrapper) SHARE_WRAPPER[shareId] = wrapper
  else delete SHARE_WRAPPER[shareId]
  const named = new Map(Object.entries(NAMED_SHARE_WRAPPER).map(([s, w]) => [Number(s), w]))
  named.delete(shareId)
  const holders = (symbol: string) => [...cache.values()].filter(a => a.symbol === symbol).length
  if (wrapper && isNamedShareWrapper(cache.get(shareId)?.symbol, cache.get(wrapper.aTokenId)?.symbol, holders)) named.set(shareId, wrapper.aTokenId)
  setNamedShareWrappers(named)
  refreshDisplayFace(shareId)
}

// ─── Display face ─────────────────────────────────────────────────────────────
// The ONE display-name rule for pool shares: a stableswap share whose money-market
// wrapper is a NAMED PRODUCT shows under the wrapper's face — its symbol and its
// artwork — on every reader-facing explorer surface, while keeping its own id,
// decimals and amounts. That is the Hydration app's naming: the app lists the
// "Hydrated" pool as HUSDT, GDOT, GETH, HEURC, GSOL… and never shows the
// 2-Pool-… share the aToken is minted over, so a reader who supplied "GDOT" finds
// the same word on the Borrow tab (the reserve IS the share), on the Liquidity
// tab, on every activity row that moves the share (a money-market supply, an
// add-liquidity, a trade routed through it) and in the MCP renderer.
//
// The face follows the share/wrapper rule: HUSDT over 2-Pool-HUSDT and GDOT over
// 2-Pool-GDOT name their shares; a3-Pool over 3-Pool and a2-Pool-PRIME over
// 2-Pool-PRIME do not, and those shares keep their own name. Both ends must be
// registry rows; a placeholder never names anything.
//
// The face changes the NAME only. The share's on-chain name stays in `name`
// (2-Pool-GDOT), so an asset or pool page still states which registry entry it
// is, and `assetDescriptor` still answers the registry's own symbol for the
// public and Data APIs, whose contracts are frozen.
export const SHARE_DISPLAY_FACE: Record<number, number> = {}
const displayFaces = new Map<number, ExplorerAsset>()
function refreshDisplayFace(shareId: number): void {
  delete SHARE_DISPLAY_FACE[shareId]
  displayFaces.delete(shareId)
  const wrapperId = NAMED_SHARE_WRAPPER[shareId]
  const share = wrapperId != null ? cache.get(shareId) : undefined
  const wrapper = wrapperId != null ? cache.get(wrapperId) : undefined
  if (!share || !wrapper) return
  SHARE_DISPLAY_FACE[shareId] = wrapper.assetId
  // Own id, decimals and origin; the wrapper's symbol and artwork (both icon
  // fields, so the share draws exactly as the wrapper does); the on-chain name kept.
  const { iconAssetIds: _own, ...own } = share
  displayFaces.set(shareId, {
    ...own,
    symbol: wrapper.symbol,
    name: share.name ?? share.symbol,
    iconAssetId: wrapper.iconAssetId,
    ...(wrapper.iconAssetIds ? { iconAssetIds: wrapper.iconAssetIds } : {}),
  })
}
function buildDisplayFaces(): void {
  for (const id of new Set([...Object.keys(SHARE_DISPLAY_FACE), ...Object.keys(NAMED_SHARE_WRAPPER)].map(Number))) refreshDisplayFace(id)
}
/**
 * The descriptor a reader-facing explorer surface shows for `assetId`: the registry
 * entry, or for a pool share with a product-named wrapper its display face (above).
 * The explorer's AssetRef builder and every explorer-only renderer read this;
 * `assetDescriptor` stays the registry's own name.
 */
export function displayDescriptor(assetId: number): ExplorerAsset {
  return displayFaces.get(assetId) ?? assetDescriptor(assetId)
}
/**
 * The ids one name stands for on a reader-facing surface: `assetId` itself and
 * every pool share that displays under it (SHARE_DISPLAY_FACE) — GDOT 69 is also
 * 2-Pool-GDOT 690, whose rows say "GDOT". A share names itself alone.
 */
export function idsDisplayedAs(assetId: number): number[] {
  const shares = Object.entries(SHARE_DISPLAY_FACE).filter(([, face]) => face === assetId).map(([share]) => Number(share))
  return [assetId, ...shares]
}
/**
 * The registry ids an activity token filter names. `token` is an asset id (the
 * whole string — `2-Pool-GDOT` is a symbol, never asset 2) or a symbol, matched
 * case-insensitively against the registry's own symbols; symbols are not unique,
 * so `USDC` is several ids. Each named id then widens to the shares that display
 * under it (idsDisplayedAs), because the filter's promise is the rows that show
 * that name: a reader who filters by `GDOT` — or by 69, the id the Activity
 * page's token picker sends for it, since the share is not in the directory —
 * finds an add-liquidity on 2-Pool-GDOT and a trade routed through it, which the
 * feed labels GDOT. The share's own symbol or id names the share alone.
 *
 * Undefined for a blank token (unfiltered, which every source reads as absent);
 * empty when nothing is named, which no row can satisfy.
 */
export function assetIdsForToken(token?: string): number[] | undefined {
  const t = token?.trim()
  if (!t) return undefined
  const lower = t.toLowerCase()
  const id = /^\d+$/.test(t) ? Number(t) : null
  return [...new Set(allExplorerAssets()
    .filter(a => a.assetId === id || a.symbol.toLowerCase() === lower)
    .flatMap(a => idsDisplayedAs(a.assetId)))]
}

// Reverse of SHARE_TOKEN_UNDERLYING_ID: main asset id → the pool-share token ids
// that display as it. The share token can be what a protocol actually holds while
// the page a reader visits is the main asset — the money market's GDOT reserve is
// 2-Pool-GDOT (690), not GDOT (69) — so a reserve lookup has to be able to reach the
// share token from the main id. A list, since nothing stops two pools folding into
// one main asset. Decimals are NOT shared across the pair (2-Pool-PRIME carries 18
// where PRIME carries 6), so callers must read each id's own descriptor. The static
// list keeps every hand-kept share; the explorer reads supplyFoldedShareIds, which
// drops the shares whose pool holds the asset (2-Pool-PRIME is not PRIME), while the
// public API's frozen money-market event filter keeps this one.
export const UNDERLYING_TO_SHARE_IDS: Record<number, number[]> = (() => {
  const out: Record<number, number[]> = {}
  for (const [share, underlying] of Object.entries(SHARE_TOKEN_UNDERLYING_ID)) {
    (out[underlying] ??= []).push(Number(share))
  }
  return out
})()

// ─── Money-market markets ─────────────────────────────────────────────────────
// AAVE v3 markets are isolated pools: getUserAccountData(user) on one pool returns
// ONLY that pool's aggregate, with its OWN health factor. A borrower in two markets
// (e.g. core + GIGAHDX) therefore has TWO independent positions/health factors — they
// are never blended, since liquidation is per market. Core is primary; GIGAHDX and BIL
// are built-in supplemental markets; EXPLORER_MM_MARKETS adds future deployments (read
// once at module load in every process that imports this leaf).
// `stakingBacked` marks a market (GIGAHDX) whose collateral (stHDX) is backed by HDX
// that stays LOCKED IN THE WALLET — so its collateral is display-only and must not be
// added to an account's value (the locked HDX is already counted).
export interface MmMarket {
  key: string
  label: string
  poolProxy: string
  role: 'primary' | 'supplemental'
  defiSimSupported: boolean
  stakingBacked: boolean
}
export const CORE_MM_MARKET: MmMarket = {
  key: 'core', label: 'Money Market', poolProxy: '0x1b02e051683b5cfac5929c25e84adb26ecf87b38',
  role: 'primary', defiSimSupported: true, stakingBacked: false,
}
export const GIGAHDX_MM_MARKET: MmMarket = {
  key: 'gigahdx', label: 'GIGAHDX', poolProxy: '0x2ce2cfff743cdb6637f4b5d351937a541b8c8923',
  role: 'supplemental', defiSimSupported: true, stakingBacked: true,
}
// Isolated BIL market (Decentral × DUX Group invoice factoring): uBIL + HOLLAR
// reserves, BIL (asset 55) as the uBIL reserve's aToken. Deposits are ordinary
// EVM pool supplies — no staking pallet moves collateral — so unlike GIGAHDX it
// is not staking-backed and its Supply/Withdraw rows are real user acts.
export const BIL_MM_MARKET: MmMarket = {
  key: 'bil', label: 'BIL', poolProxy: '0x69310fda58c819ad82df7d2cb61841c853337a53',
  role: 'supplemental', defiSimSupported: true, stakingBacked: false,
}
function envMmMarkets(): MmMarket[] {
  const raw = process.env.EXPLORER_MM_MARKETS?.trim()
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const out: MmMarket[] = []
    parsed.forEach((e, i) => {
      const r = (e ?? {}) as Record<string, unknown>
      const poolProxy = typeof r.poolProxy === 'string' && /^0x[0-9a-fA-F]{40}$/.test(r.poolProxy) ? r.poolProxy.toLowerCase() : null
      if (!poolProxy) { console.error(`[ExplorerAssets] EXPLORER_MM_MARKETS[${i}].poolProxy invalid; skipping`); return }
      const key = typeof r.key === 'string' && r.key.trim() ? r.key.trim() : `market${i + 1}`
      out.push({
        key, label: typeof r.label === 'string' && r.label.trim() ? r.label.trim() : key, poolProxy,
        role: 'supplemental', defiSimSupported: false, stakingBacked: r.stakingBacked === true,
      })
    })
    return out
  } catch {
    console.error('[ExplorerAssets] EXPLORER_MM_MARKETS is not valid JSON; ignoring')
    return []
  }
}
/** The configured markets in display order: core first, then the rest, deduped by pool proxy and key. */
export const MM_MARKETS: readonly MmMarket[] = (() => {
  const seen = new Set<string>(); const out: MmMarket[] = []
  const keys = new Set<string>()
  for (const m of [CORE_MM_MARKET, GIGAHDX_MM_MARKET, BIL_MM_MARKET, ...envMmMarkets()]) {
    if (!seen.has(m.poolProxy) && !keys.has(m.key)) { seen.add(m.poolProxy); keys.add(m.key); out.push(m) }
  }
  return out
})()

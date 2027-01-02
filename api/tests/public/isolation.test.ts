import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, posix } from 'node:path'

// The public API is a frozen, versioned contract; the explorer's read models are
// not. This test pins the import allow-list (AGENTS.md § Public API) so neither
// surface can start depending on the other by accident.
const API_SRC = fileURLToPath(new URL('../../src/', import.meta.url))
const PUBLIC_DIR = 'public/'

// Shared modules api/src/public/** may import, as paths relative to api/src.
const ALLOWED_SHARED = new Set([
  'db/client.ts',
  // Request admission: the slots a request's ClickHouse reads share (db/client.ts
  // takes them, so the public app registers the same scope).
  'db/admission.ts',
  // The capped response-body reader the proxy reads upstream bodies through.
  'services/cappedBody.ts',
  'config.ts',
  'types.ts',
  'services/cache.ts',
  // The EVM chains' own ids and names: a leaf without imports.
  'services/evmChains.ts',
  'services/explorerAssets.ts',
  'services/ohlcvService.ts',
  // The one derivation of a cross-pair candle. Both the public pair route and the
  // explorer's chart route read it, because a pair quoted two ways is a pair that
  // disagrees with itself — which is exactly what the two implementations it
  // replaced did (an envelope over stored candles vs the per-block ratio).
  'services/crossPair.ts',
  // The pair price-source switch (PAIR_PRICE_SOURCE) and the route-priced candle
  // read behind it: /v1/prices/pair and the explorer's pair readers take the same
  // switch and the same route candles, so a pair cannot be route-priced on one
  // surface and USD-ratio-priced on another.
  'services/pairPriceSource.ts',
  // The pair volume (trades between the two assets, per 5-minute bucket): the
  // public pair route's additive pairVolumeUsd/volumeBase/volumeQuote and the
  // explorer's pair readers (preis /candles, the pair chart) read one definition.
  'services/pairVolume.ts',
  'services/poolService.ts',
  // The nested-liquidity rule: a pool holding another listed pool's share counts
  // once in a venue-wide total. /v1/stats/platform, the explorer's pools index and
  // the Data API's /v1/stats/tvl read one rule, so no two totals disagree.
  'services/poolNesting.ts',
  'services/volumeService.ts',
  // Venue-neutral valuation/money helpers, moved out of poolVolumes.ts so the
  // revenue read models can share them (the public tree is an import leaf).
  // Kraken's public OHLC, the reference series for cross-chain destinations that
  // do not trade on Hydration. Shared because the explorer's destination pages
  // need the same prices the public pair route composes.
  'services/foreignCandles.ts',
  'services/valuation.ts',
  'services/strategySharePrice.ts',
  // Whose a Looper position is, and since when: every surface that states an account's
  // money counts the positions it holds by one rule. A leaf: the client type and the cache.
  'services/looper.ts',
  // The price limit an ICE intent states, both directions, from the raw integer
  // amounts. A leaf (no imports at all); shared so the explorer, this surface and
  // the other API cannot quote one order's limit two ways.
  'services/intentLimitPrice.ts',
  // The amounts of a dca intent's final trade (Intent.DcaCompleted states none),
  // read from the solution's settlement — the explorer's and the Data API's reader.
  'services/iceSettlement.ts',
  // The canonical per-stream revenue definitions — feesCharts reads the same
  // builders the derivations jobs and the explorer revenue surfaces use, so
  // the public series and the explorer can never drift apart.
  'services/revenueStreams.ts',
  // The money-market cap model — /lending/v1/caps and the explorer's cap alert
  // read one composition of the configurator events, facilitator buckets and
  // reserve state, so a subscriber is paged about the number the route serves.
  'services/moneyMarketCaps.ts',
  // The GIGAHDX APR — /v1/staking/gigahdx/apr and the explorer's token yield for
  // stHDX read one base rate, so the two cannot state GIGAHDX's yield two ways.
  'services/gigahdxApr.ts',
  // The concentrated-liquidity pool history: one builder serves the explorer's pool
  // page and /v1/pools/uniswapv3/:pool/history, so the two cannot disagree on a bucket.
  'services/uniswapV3History.ts',
  // The concentrated-liquidity account fold: /v1/accounts/balances values an
  // account's v3 positions and Gamma shares by the same definition the explorer's
  // account page and value-history chart use.
  'services/uniswapV3Positions.ts',
  // The farm-reward snapshot read: /v1/accounts/balances counts an account's
  // claimable liquidity-mining rewards by the same rows, claimable rule and
  // staleness gate the explorer's account value uses.
  'services/lmRewardSnapshot.ts',
  // The money-market incentive snapshot read: /v1/accounts/balances counts an
  // account's claimable lending incentives by the same rows and staleness gate the
  // explorer's account value uses.
  'services/mmIncentiveSnapshot.ts',
  // The pure LP redemption arithmetic (no imports): /v1/accounts/balances redeems an
  // account's XYK LP shares by the same xykShareLegs the explorer's account page and
  // the Data API use, so the three cannot state one position two ways.
  'services/lpMath.ts',
  // The current stableswap pool state (newest snapshot) a share token's derived
  // redeemable price is computed from: /v1/accounts/balances prices a share by the
  // same state read and lpMath derivation the explorer's price map uses.
  'services/stableswapSharePools.ts',
  // The pool fee and farm yield read models: /v1/pools/*/yield and the explorer's
  // /explorer/yields read one fee APR and one farm APR arithmetic, so the rate an
  // LP sees on the explorer is the rate the Hydration UI is served. poolVolumes
  // carries the window/anchor machinery the yield queries compose; isoTimestamp is
  // the one DateTime → wire conversion both surfaces use.
  'services/poolVolumes.ts',
  'services/farmApr.ts',
  'services/poolYield.ts',
  'services/isoTimestamp.ts',
  // User Revenue: the stream/class/coverage definitions and the one read of the
  // fold's published facts — /v1/stats/platform's userRevenue and the explorer's
  // /revenue rivers state the same windows from the same query.
  'services/userRevenueStreams.ts',
  'services/userRevenueRead.ts',
  // The historical oracle fill: /v1/accounts/{address}/balances/history values a
  // reserve no venue prices at the primary market's oracle by the same series and
  // precedence the explorer's and the Data API's historical valuation read.
  'services/oracleFill.ts',
])

// Not a shared source module: the api package manifest, imported for the
// version string /rest/service/metadata publishes.
const ALLOWED_NON_MODULE = new Set(['../package.json'])

function walk(dir: string, prefix = ''): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const abs = join(dir, entry)
    const rel = prefix ? `${prefix}/${entry}` : entry
    if (statSync(abs).isDirectory()) out.push(...walk(abs, rel))
    else if (entry.endsWith('.ts')) out.push(rel)
  }
  return out
}

// `from '…'`, `import('…')` and bare side-effect `import '…'` specifiers.
function importSpecifiers(source: string): string[] {
  const out: string[] = []
  const patterns = [
    /\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /^\s*import\s+['"]([^'"]+)['"]/gm,
  ]
  for (const re of patterns) {
    for (const match of source.matchAll(re)) out.push(match[1])
  }
  return out
}

// A relative specifier as a path relative to api/src ('db/client.ts',
// 'public/app.ts', '../package.json').
function resolveFromSrc(file: string, specifier: string): string {
  return posix.normalize(posix.join(posix.dirname(file), specifier))
}

const allFiles = walk(API_SRC)
const publicFiles = allFiles.filter(f => f.startsWith(PUBLIC_DIR))
const otherFiles = allFiles.filter(f => !f.startsWith(PUBLIC_DIR))

describe('public API import isolation', () => {
  it('has public source files to check', () => {
    expect(publicFiles.length).toBeGreaterThan(0)
  })

  it('imports only node builtins, npm packages, its own tree, and the shared allow-list', () => {
    const offenders: string[] = []
    for (const file of publicFiles) {
      const source = readFileSync(join(API_SRC, file), 'utf8')
      for (const specifier of importSpecifiers(source)) {
        if (specifier.startsWith('node:')) continue
        if (!specifier.startsWith('.')) continue // npm package
        const resolved = resolveFromSrc(file, specifier)
        if (resolved.startsWith(PUBLIC_DIR)) continue
        if (ALLOWED_SHARED.has(resolved) || ALLOWED_NON_MODULE.has(resolved)) continue
        offenders.push(`src/${file} imports '${specifier}' (resolves to src/${resolved})`)
      }
    }
    expect(offenders, `public API may only import the shared allow-list:\n${offenders.join('\n')}`).toEqual([])
  })

  it('is imported by nothing outside itself (tests excepted)', () => {
    const offenders: string[] = []
    for (const file of otherFiles) {
      const source = readFileSync(join(API_SRC, file), 'utf8')
      for (const specifier of importSpecifiers(source)) {
        if (!specifier.startsWith('.')) continue
        const resolved = resolveFromSrc(file, specifier)
        if (!resolved.startsWith(PUBLIC_DIR)) continue
        offenders.push(`src/${file} imports '${specifier}' from the public API`)
      }
    }
    expect(offenders, `the public API is a leaf; nothing outside it may import it:\n${offenders.join('\n')}`).toEqual([])
  })
})

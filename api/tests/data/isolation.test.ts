import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, posix } from 'node:path'

// The Data API is a versioned, frozen contract like the public API; the
// explorer's read models are not. This pins the import allow-list from the
// concept (the Data API concept doc § 2 "Isolation test") so neither
// surface can start depending on the other by accident. Notably absent:
// explorerService, userAuthService, and the whole public/ tree.
const API_SRC = fileURLToPath(new URL('../../src/', import.meta.url))
const DATA_DIR = 'data/'

const ALLOWED_SHARED = new Set([
  'db/client.ts',
  // Request scopes for the ClickHouse client (the route each read is logged under);
  // db/client.ts already depends on it. A leaf: node builtins and Fastify's types.
  'db/admission.ts',
  'config.ts',
  'types.ts',
  'services/cache.ts',
  'services/explorerAssets.ts',
  'services/valuation.ts',
  // The historical oracle fill: the Data API's event-time prices read the same
  // series and precedence as the explorer's historical valuation.
  'services/oracleFill.ts',
  'services/strategySharePrice.ts',
  'services/lpMath.ts',
  // Whose a Looper position is, and since when: every surface that states an account's
  // money counts the positions it holds by one rule. A leaf: the client type and the cache.
  'services/looper.ts',
  // The nested-liquidity rule /v1/stats/tvl's total shares with the explorer's
  // pools index and the public /v1/stats/platform. A leaf over explorerAssets.
  'services/poolNesting.ts',
  // The amounts a pallet liquidity event does not state, matched from the
  // transfer legs beside it — the explorer's own pairing, so an XYK add's or
  // removal's two legs read the same on /liquidity. A leaf (no imports at all).
  'services/liquidityLegs.ts',
  // The price limit an ICE intent states, both directions, from the raw integer
  // amounts. A leaf (no imports at all); shared so the explorer, this surface and
  // the other API cannot quote one order's limit two ways.
  'services/intentLimitPrice.ts',
  // The amounts of a dca intent's final trade (Intent.DcaCompleted states none),
  // read from the solution's settlement. Shared so the explorer, this surface and
  // the public API cannot report one completed order's fills three ways.
  'services/iceSettlement.ts',
  // The candle reader, so which view answers a bucket — and the decimal quoting
  // that keeps a Decimal(38,12) out of a double — is stated once for every surface
  // that serves candles. A local copy is how `1M` (monthly) and the `*min` family
  // come to mean different tables on different routes.
  'services/ohlcvService.ts',
  // The concentrated-liquidity position reader (pure math + its own SQL over the
  // uniswap_v3_* projection); a leaf like lpMath — it imports only the client type.
  'services/uniswapV3Positions.ts',
  // The same pool's range book (active liquidity, tick table, segments): one
  // definition shared by the explorer, the public API and this one. Also a leaf.
  'services/uniswapV3Ranges.ts',
  // The LP-history definition (per-position legs per bucket, closed-candle
  // integer valuation) the explorer's liquidity-history route serves too, plus the
  // bucket grid and chain clock it runs on. Leaves: client type and other leaves only.
  'services/lpHistory.ts',
  'services/bucketLadder.ts',
  'services/blockClock.ts',
  // The unclaimed liquidity-mining reward snapshot reader (lm_reward_snapshots by
  // account), so the explorer's account page and /liquidity/positions state one
  // farm entry's reward one way. A leaf: the client type only.
  'services/lmRewardSnapshot.ts',
  // The money-market history definition (per-reserve amounts exact at each bucket
  // end, the chain's observations beside them, closed-candle integer valuation) the
  // explorer's money-market-history route serves too, and the Aave interest
  // arithmetic it rests on. Leaves: client type and other leaves only.
  'services/moneyMarketHistory.ts',
  'services/aaveMath.ts',
  // The claimable money-market incentive snapshot reader (mm_incentive_snapshots by
  // holder), so the explorer's account value and /money-market/positions state one
  // reward one way. A leaf: the client type only.
  'services/mmIncentiveSnapshot.ts',
  // User Revenue: the stream/class/coverage definitions and the one read of the
  // fold's published facts, which the explorer's /revenue page and the public
  // platform headline read too — so /v1/stats/user-revenue and /earnings state
  // the same totals. Leaves: the client type, cache and valuation only.
  'services/userRevenueStreams.ts',
  'services/userRevenueRead.ts',
  // The governance forum's in-process snapshot (lists, titles, excerpts, counts;
  // reloaded on the forum tables' watermark) and its read rules — the hidden/deleted
  // stub rule, the merged-thread resolution, the Subsquare link — so the forum
  // routes here count and withhold exactly what the explorer's do. Leaves: the
  // client type, node:crypto and each other only.
  'services/forumStore.ts',
  'services/forumView.ts',
  // The treasury's spend fold (a spend's state from its events), so the explorer's
  // treasury read model and /v1/governance/treasury/spends state one spend one way. A
  // leaf: no imports at all.
  'services/treasurySpends.ts',
])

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

function resolveFromSrc(file: string, specifier: string): string {
  return posix.normalize(posix.join(posix.dirname(file), specifier))
}

const allFiles = walk(API_SRC)
const dataFiles = allFiles.filter(f => f.startsWith(DATA_DIR))
const otherFiles = allFiles.filter(f => !f.startsWith(DATA_DIR))

describe('data API import isolation', () => {
  it('has data source files to check', () => {
    expect(dataFiles.length).toBeGreaterThan(0)
  })

  it('imports only node builtins, npm packages, its own tree, and the shared allow-list', () => {
    const offenders: string[] = []
    for (const file of dataFiles) {
      const source = readFileSync(join(API_SRC, file), 'utf8')
      for (const specifier of importSpecifiers(source)) {
        if (specifier.startsWith('node:')) continue
        if (!specifier.startsWith('.')) continue // npm package
        const resolved = resolveFromSrc(file, specifier)
        if (resolved.startsWith(DATA_DIR)) continue
        if (ALLOWED_SHARED.has(resolved)) continue
        offenders.push(`src/${file} imports '${specifier}' (resolves to src/${resolved})`)
      }
    }
    expect(offenders, `data API may only import the shared allow-list:\n${offenders.join('\n')}`).toEqual([])
  })

  it('is imported by nothing outside itself (tests excepted)', () => {
    const offenders: string[] = []
    for (const file of otherFiles) {
      const source = readFileSync(join(API_SRC, file), 'utf8')
      for (const specifier of importSpecifiers(source)) {
        if (!specifier.startsWith('.')) continue
        const resolved = resolveFromSrc(file, specifier)
        if (!resolved.startsWith(DATA_DIR)) continue
        offenders.push(`src/${file} imports '${specifier}' from the data API`)
      }
    }
    expect(offenders, `the data API is a leaf; nothing outside it may import it:\n${offenders.join('\n')}`).toEqual([])
  })
})

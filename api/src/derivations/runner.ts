// Continuous background process for the derivation jobs in jobs.ts (the
// read models a plain materialized view cannot express). Entrypoint:
// `tsx src/derivations/runner.ts` — a standalone process/container that owns
// these jobs exclusively; no other service runs a timer-driven equivalent, so a
// second one would race this one's staging publications.
//
// Each cycle opens a fresh long-op client (a slow rebuild must never hold a
// connection open between ticks), does the work, and closes it in `finally`
// regardless of outcome. The jobs share one client per cycle but are each
// wrapped in their own try/catch so one failing job (e.g. a transient
// ClickHouse hiccup) never stalls the others.
//
// Set DERIVATIONS_ONESHOT=1 to run exactly one cycle and exit 0 instead of
// looping — used to verify a cycle completes cleanly without waiting on the
// poll interval.

import { createLongOpClickHouseClient, type ClickHouseClient } from '../db/client.ts'
import { loadOracleFillIds } from '../services/oracleFill.ts'
import { loadExplorerAssets } from '../services/explorerAssets.ts'
// xcm_arrivals stores the output of the activity feed's own inbound-XCM walk rather
// than restating it, so this process runs that service's code and has to give it the
// same client the jobs use. Without it the walk's module-level client is undefined and
// the job fails on its first read.
import { initExplorerService } from '../services/explorerService.ts'
import {
  runAccountRevenue,
  runAccountUserRevenue,
  runUserRevenueHourly,
  runXcmArrivals,
  runAccountTradeVolume,
  runOmnipoolOwnerIntervals,
  runPoolSwapHourly,
  runPoolVolumeHourly,
  runAssetVolumeHourly,
  runRoutedVolumeHourly,
  runPairVolume5min,
  runUniswapV3Legs,
  runRevenueEvents,
  runXykFarmIntervals,
  runXykTotalShares,
  runPairRouteOhlc,
  type DerivationResult,
} from './jobs.ts'

// The pause between cycles (a cycle's own work runs first, so the period is this
// plus the cycle). 120 s: a quiet cycle is ~75 statements, ~4.5 s wall and ~6.5
// CPU-s of ClickHouse (measured 2026-10-10 from system.query_log), and the hourly
// folds' heavy work is per closed hour, not per cycle, so a shorter pause buys a
// fresher head bucket and a faster first fold of each closed hour for ~5× the quiet
// floor. DERIVATIONS_POLL_SECONDS overrides it; this is the one default.
export const DEFAULT_POLL_SECONDS = 120

// Malformed/non-finite env values (unset, empty, non-numeric, "NaN", "Infinity")
// must fall back to the default rather than propagate a NaN poll interval,
// which would turn `setTimeout(resolve, NaN * 1000)` into an immediate-fire
// busy loop instead of the default wait.
export function parsePollSeconds(raw: string | undefined): number {
  const parsed = Number(raw?.trim())
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_POLL_SECONDS
}

const DERIVATIONS_POLL_SECONDS = parsePollSeconds(process.env.DERIVATIONS_POLL_SECONDS)
const ONESHOT = process.env.DERIVATIONS_ONESHOT === '1'

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export interface DerivationJob {
  model: string
  run: (client: ClickHouseClient) => Promise<DerivationResult>
  // The job's SQL is BUILT from the asset registry (decimal factors, price
  // aliases). Running it against a stale/failed registry would bake wrong
  // valuations into computed buckets, so it is skipped for the cycle when the
  // registry refresh failed rather than run with bad inputs.
  needsAssets?: boolean
}

// Static model labels line up with the `model` field each job returns on
// success, so a failure log (`<model> failed`) and a success log (`<model>=N`
// rows) name the same thing regardless of which path a job took.
const JOBS: DerivationJob[] = [
  { model: 'account_trade_volume', run: runAccountTradeVolume, needsAssets: true },
  // Before the hourly folds: a v3 swap's legs land in pool_swap_legs here and
  // re-mark their hour in the folds' watermark in the same cycle. No
  // needsAssets: its registry input (the token → asset map) is read in SQL and
  // fingerprinted by the job itself.
  { model: 'uniswap_v3_legs', run: runUniswapV3Legs },
  // No needsAssets: pool_swap_hourly stores raw integer leg sums and no
  // valuation, so it has no dependency on the registry's decimals or price
  // aliases and stays correct on a cycle whose registry refresh failed.
  { model: 'pool_swap_hourly', run: runPoolSwapHourly },
  // They bake event-time valuation — and the registry fingerprint it was taken
  // under — into every row, so they share the registry guard.
  { model: 'pool_volume_hourly', run: runPoolVolumeHourly, needsAssets: true },
  { model: 'asset_volume_hourly', run: runAssetVolumeHourly, needsAssets: true },
  { model: 'routed_volume_hourly', run: runRoutedVolumeHourly, needsAssets: true },
  // The pair candles' volume: the routed fold's netting, per pair and 5 minutes,
  // on the same watermarks and registry guard.
  { model: 'pair_volume_5min', run: runPairVolume5min, needsAssets: true },
  { model: 'omnipool_owner_intervals', run: runOmnipoolOwnerIntervals },
  { model: 'xyk_farm_intervals', run: runXykFarmIntervals },
  { model: 'xyk_total_shares', run: runXykTotalShares },
  // Valuation is baked into every revenue row, so the job shares
  // account_trade_volume's registry guard.
  { model: 'revenue_events', run: runRevenueEvents, needsAssets: true },
  // Strictly after revenue_events: it rebuilds a month whenever that month's
  // revenue_events hours were republished, and its USD comes from the
  // already-valued rows (no registry dependency of its own).
  { model: 'account_revenue', run: runAccountRevenue },
  // Attribution of inbound XCM arrivals. No registry dependency: it stores the raw
  // integer amount and the message's own origin, no valuation. Order-independent of
  // the jobs above — it reads raw_events/raw_xcm_activity, which none of them write.
  { model: 'xcm_arrivals', run: runXcmArrivals },
  // Route-priced pair candles. Order-independent of every job above (it reads
  // raw_block_snapshots, the v3 pools' logs, the Omnipool fee legs and ohlc_1h,
  // none of which they write); its route search reads registry decimals, so it
  // shares the registry guard.
  { model: 'pair_route_ohlc', run: runPairRouteOhlc, needsAssets: true },
  // User revenue, LAST: the slowest jobs (a month build is ~1-2 min; each job
  // spends at most USER_REVENUE_CYCLE_BUDGET_S per cycle, head first, history in
  // the bounded catch-up lane), so they never delay the jobs above. It reads the
  // revenue fold's cut (revenue_events' watermarks) and values at ohlc_1h, so it
  // follows revenue_events; the account fold runs first because the hourly fold
  // folds a month's hours from the exposure anchor the account fold writes.
  { model: 'account_user_revenue', run: runAccountUserRevenue, needsAssets: true },
  { model: 'user_revenue_hourly', run: runUserRevenueHourly, needsAssets: true },
]

export interface RunCycleDeps {
  jobs: DerivationJob[]
  loadAssets: (client: ClickHouseClient) => Promise<void>
  makeClient: () => ClickHouseClient
}

// One recompute cycle: fresh long-op client, fresh asset registry, then every
// job attempted regardless of any individual failure. Pulled out of main's
// loop so it can be exercised with fake jobs/client/asset-loader in
// runner.test.ts without opening a real ClickHouse connection — both the
// for(;;) loop below and the DERIVATIONS_ONESHOT path call this same function.
export async function runCycle({ jobs, loadAssets, makeClient }: RunCycleDeps): Promise<void> {
  const client = makeClient()
  initExplorerService(client)
  const results: DerivationResult[] = []
  const skipped = new Set<string>()
  try {
    // The valued jobs' SQL is built from the asset registry (per-asset
    // decimals + price aliases); refresh it first, every cycle, so a newly-
    // registered asset is picked up without a restart. Guarded on its own: a
    // registry load failure must not stop the registry-independent jobs — but
    // jobs marked needsAssets are SKIPPED for the cycle, because running them
    // against a failed/stale registry would bake wrong valuations into
    // buckets stamped with that registry's own fingerprint, which nothing
    // re-marks until the registry itself changes again.
    let assetsOk = true
    try {
      await loadAssets(client)
      // The historical oracle fill's reserve set (oracleFill.ts) is a valuation input
      // of every valued fold and part of its registry fingerprint; it is read after the
      // registry it filters on.
      await loadOracleFillIds(client)
    } catch (err) {
      assetsOk = false
      console.error('[derivations] asset registry refresh failed', err)
    }
    for (const { model, run, needsAssets } of jobs) {
      if (needsAssets && !assetsOk) {
        skipped.add(model)
        console.log(`[derivations] ${model} skipped: asset registry refresh failed this cycle`)
        continue
      }
      try {
        results.push(await run(client))
      } catch (err) {
        console.error(`[derivations] ${model} failed`, err)
      }
    }
  } finally {
    await client.close().catch(() => {})
  }
  const summary = jobs.map(({ model }) => {
    if (skipped.has(model)) return `${model}=SKIPPED`
    const result = results.find(r => r.model === model)
    return `${model}=${result ? result.rows : 'FAILED'}`
  }).join(' ')
  console.log(`[derivations] cycle complete: ${summary}`)
}

async function main(): Promise<void> {
  const deps: RunCycleDeps = {
    jobs: JOBS,
    loadAssets: loadExplorerAssets,
    makeClient: createLongOpClickHouseClient,
  }
  for (;;) {
    await runCycle(deps)
    if (ONESHOT) {
      process.exit(0)
    }
    await sleep(DERIVATIONS_POLL_SECONDS * 1000)
  }
}

// Only run the loop when this file is executed directly (`tsx
// src/derivations/runner.ts`), not when imported — runner.test.ts imports
// runCycle/parsePollSeconds and must not trigger a real DB connection or an
// infinite loop as a side effect of import.
const isMainModule = import.meta.url === `file://${process.argv[1]}`
if (isMainModule) {
  await main()
}

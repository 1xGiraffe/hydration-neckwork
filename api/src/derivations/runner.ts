// Continuous background process for the derivation jobs in jobs.ts (the
// read models a plain materialized view cannot express). Entrypoint:
// `tsx src/derivations/runner.ts` — a standalone process/container that owns
// these jobs exclusively; no other service runs a timer-driven equivalent, so a
// second one would race this one's staging publications.
//
// Two lanes, each running its own jobs one after another, so a slow rebuild never
// delays a model that follows the chain:
//   * live  — the jobs that follow the chain's head. One small read every few seconds
//             (liveSources.ts) names the jobs whose input moved, and those run at once.
//             Every live job also runs at least every DERIVATIONS_POLL_SECONDS whatever
//             the read says, which is what covers a backfill, a settle re-fold, a registry
//             change and a row dropped by hand. The lane has one statement in flight at a time.
//   * heavy — the rest: a cycle over them, then a pause of DERIVATIONS_POLL_SECONDS, which
//             an hour closing ends early (the live lane's read sees it), so the hour's
//             revenue and earnings do not wait for the rest of it. Each cycle opens a
//             fresh long-op client (a slow rebuild must never hold a connection open
//             between ticks) and closes it in `finally`.
// No two jobs share a staging table, and a job belongs to one lane. The asset registry is
// one per process: the heavy lane reloads it as its cycle starts, never while a live job
// is running (RegistryGate).
//
// Every job is wrapped in its own try/catch, so one failing job (e.g. a transient
// ClickHouse hiccup) never stalls the others.
//
// Set DERIVATIONS_ONESHOT=1 to run exactly one cycle over every job and exit 0
// instead of looping — used to verify a cycle completes cleanly without waiting on the
// poll interval.

import { createLongOpClickHouseClient, type ClickHouseClient } from '../db/client.ts'
import { loadOracleFillIds } from '../services/oracleFill.ts'
import { loadExplorerAssets, stopExplorerAssetsRefresh } from '../services/explorerAssets.ts'
// xcm_arrivals stores the output of the activity feed's own inbound-XCM walk rather
// than restating it, so this process runs that service's code and has to give it the
// same client the jobs use. Without it the walk's module-level client is undefined and
// the job fails on its first read.
import { initExplorerService } from '../services/explorerService.ts'
import { readLiveCursor, readLiveSources, type LiveCursor, type LiveMarks } from './liveSources.ts'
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

// The pause between the heavy lane's cycles (a cycle's own work runs first, so the
// period is this plus the cycle), and the longest a live job goes without a full check.
// 120 s: a quiet cycle is ~75 statements, ~4.5 s wall and ~6.5 CPU-s of ClickHouse
// (measured 2026-10-10 from system.query_log), and the hourly folds' heavy work is per
// closed hour, not per cycle. DERIVATIONS_POLL_SECONDS overrides it; this is the one default.
export const DEFAULT_POLL_SECONDS = 120

// The live lane rests this long between two reads of its sources, or for as long as its
// last jobs took if that was longer.
export const LIVE_POLL_MS = 5_000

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
  // 'live': runs in the live lane, when liveSources.ts reads its input as moved.
  lane?: 'live'
  // The job's SQL is BUILT from the asset registry (decimal factors, price
  // aliases). Running it against a stale/failed registry would bake wrong
  // valuations into computed buckets, so it is skipped for the cycle when the
  // registry refresh failed rather than run with bad inputs.
  needsAssets?: boolean
}

// Static model labels line up with the `model` field each job returns on
// success, so a failure log (`<model> failed`) and a success log (`<model>=N`
// rows) name the same thing regardless of which path a job took.
export const JOBS: DerivationJob[] = [
  { model: 'account_trade_volume', run: runAccountTradeVolume, needsAssets: true, lane: 'live' },
  // Before the hourly folds: a v3 swap's legs land in pool_swap_legs here and
  // re-mark their hour in the folds' watermark in the same cycle. No
  // needsAssets: its registry input (the token → asset map) is read in SQL and
  // fingerprinted by the job itself.
  { model: 'uniswap_v3_legs', run: runUniswapV3Legs, lane: 'live' },
  // No needsAssets: pool_swap_hourly stores raw integer leg sums and no
  // valuation, so it has no dependency on the registry's decimals or price
  // aliases and stays correct on a cycle whose registry refresh failed.
  { model: 'pool_swap_hourly', run: runPoolSwapHourly, lane: 'live' },
  // They bake event-time valuation — and the registry fingerprint it was taken
  // under — into every row, so they share the registry guard.
  { model: 'pool_volume_hourly', run: runPoolVolumeHourly, needsAssets: true, lane: 'live' },
  { model: 'asset_volume_hourly', run: runAssetVolumeHourly, needsAssets: true, lane: 'live' },
  { model: 'routed_volume_hourly', run: runRoutedVolumeHourly, needsAssets: true, lane: 'live' },
  // The pair candles' volume: the routed fold's netting, per pair and 5 minutes,
  // on the same watermarks and registry guard.
  { model: 'pair_volume_5min', run: runPairVolume5min, needsAssets: true, lane: 'live' },
  { model: 'omnipool_owner_intervals', run: runOmnipoolOwnerIntervals, lane: 'live' },
  { model: 'xyk_farm_intervals', run: runXykFarmIntervals, lane: 'live' },
  { model: 'xyk_total_shares', run: runXykTotalShares, lane: 'live' },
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
  { model: 'xcm_arrivals', run: runXcmArrivals, lane: 'live' },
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

export interface RunnerDeps {
  jobs: DerivationJob[]
  loadAssets: (client: ClickHouseClient) => Promise<void>
  makeClient: () => ClickHouseClient
}

/** What a job's run came to: the rows it wrote, or that it wrote none. */
type Outcome = number | 'FAILED' | 'SKIPPED'

/**
 * What the jobs did since the last `cycle complete` line. A live job runs many times
 * between two lines: its rows add up, and a failure stands whatever ran after it.
 */
class CycleLog {
  private readonly outcomes = new Map<string, Outcome>()

  constructor(private readonly jobs: readonly DerivationJob[]) {}

  record(model: string, outcome: Outcome): void {
    const prev = this.outcomes.get(model)
    if (prev === 'FAILED') return
    this.outcomes.set(model, typeof prev === 'number' && typeof outcome === 'number' ? prev + outcome : outcome)
  }

  // ops/deploy-api.sh reads the first of these lines since a container's start as the
  // derivations' health signal, so it names every job, and is written only once each has run.
  write(): void {
    console.log(`[derivations] cycle complete: ${this.jobs.map(j => `${j.model}=${this.outcomes.get(j.model) ?? 'FAILED'}`).join(' ')}`)
    for (const j of this.jobs) this.outcomes.set(j.model, 0)
  }
}

/**
 * The process's one asset registry, and the one rule for sharing it: a reload clears it
 * before it is whole again (its bonds arrive a query later), and a job that built its SQL
 * in between would see every asset it is missing as a registry change. So a reload and a
 * live job never overlap; the heavy lane reloads only between its own jobs.
 */
export class RegistryGate {
  /** Whether the last reload succeeded; a needsAssets job is skipped until one does. */
  ok = false
  private tail: Promise<unknown> = Promise.resolve()

  constructor(private readonly load: (client: ClickHouseClient) => Promise<void>) {}

  /** Runs `fn` once everything handed in before it is done. */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn)
    this.tail = run.catch(() => {})
    return run
  }

  // The valued jobs' SQL is built from the asset registry (per-asset decimals + price
  // aliases), so it is refreshed every cycle and a newly-registered asset is picked up
  // without a restart. A failed load must not stop the registry-independent jobs — but
  // jobs marked needsAssets are SKIPPED until one succeeds, because running them against
  // a failed/stale registry would bake wrong valuations into buckets stamped with that
  // registry's own fingerprint, which nothing re-marks until the registry itself changes.
  refresh(client: ClickHouseClient): Promise<void> {
    return this.exclusive(async () => {
      try {
        await this.load(client)
        // The historical oracle fill's reserve set (oracleFill.ts) is a valuation input
        // of every valued fold and part of its registry fingerprint; it is read after the
        // registry it filters on.
        await loadOracleFillIds(client)
        this.ok = true
      } catch (err) {
        this.ok = false
        console.error('[derivations] asset registry refresh failed', err)
      }
    })
  }
}

/** Runs one job and records its outcome; it never throws, so the jobs after it are always attempted. */
async function runJob(job: DerivationJob, client: ClickHouseClient, registry: RegistryGate, log: CycleLog): Promise<void> {
  if (job.needsAssets && !registry.ok) {
    log.record(job.model, 'SKIPPED')
    console.log(`[derivations] ${job.model} skipped: asset registry refresh failed this cycle`)
    return
  }
  try {
    log.record(job.model, (await job.run(client)).rows)
  } catch (err) {
    log.record(job.model, 'FAILED')
    console.error(`[derivations] ${job.model} failed`, err)
  }
}

/** One cycle over every job on one client: DERIVATIONS_ONESHOT. */
export async function runCycle({ jobs, loadAssets, makeClient }: RunnerDeps): Promise<void> {
  const client = makeClient()
  initExplorerService(client)
  const registry = new RegistryGate(loadAssets)
  const log = new CycleLog(jobs)
  try {
    await registry.refresh(client)
    for (const job of jobs) await runJob(job, client, registry, log)
  } finally {
    await client.close().catch(() => {})
  }
  log.write()
}

/** `client` with its statements queued: each starts once the one before it is done. */
export function oneStatementAtATime(client: ClickHouseClient): ClickHouseClient {
  let tail: Promise<unknown> = Promise.resolve()
  const queued = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) => (...args: A): Promise<R> => {
    const run = tail.then(() => fn(...args))
    tail = run.catch(() => {})
    return run
  }
  for (const method of ['query', 'command', 'insert', 'exec'] as const) {
    const fn = client[method] as ((...args: unknown[]) => Promise<unknown>) | undefined
    if (fn) Object.assign(client, { [method]: queued(fn.bind(client)) })
  }
  return client
}

/** When the live lane runs what: pure, so the rules are tested without a clock or a database. */
export class LiveSchedule {
  private lastFull = -Infinity
  private readonly seen = new Map<string, string>()

  constructor(private readonly jobs: readonly DerivationJob[], private readonly fullCheckMs: number) {}

  /** The jobs to run now: every one when a full check is due, else those whose input moved since they last ran. */
  due(now: number, marks: LiveMarks): DerivationJob[] {
    // Due once the next pass could no longer start within the interval.
    const full = now - this.lastFull >= this.fullCheckMs - LIVE_POLL_MS
    if (full) this.lastFull = now
    const jobs = this.jobs.filter(j => full || (marks.has(j.model) && marks.get(j.model) !== this.seen.get(j.model)))
    // The marks were read before the run, so whatever lands during it moves them again. A failed run is not retried
    // before its input moves or the next full check: a broken job must not spin.
    for (const j of jobs) if (marks.has(j.model)) this.seen.set(j.model, marks.get(j.model)!)
    return jobs
  }

  /** How long to rest after a pass that took `passMs`: as long again, but never less than LIVE_POLL_MS nor into the next full check. */
  rest(now: number, passMs: number): number {
    return Math.max(LIVE_POLL_MS, Math.min(passMs, this.lastFull + this.fullCheckMs - LIVE_POLL_MS - now))
  }
}

/** A pause something else can end early. A wake-up that finds nobody pausing ends the next pause at once. */
export class Pause {
  private woken = false
  private end: (() => void) | null = null

  wake(): void {
    if (this.end) this.end()
    else this.woken = true
  }

  /** Resolves after `ms`, or as soon as it is woken. */
  async rest(ms: number): Promise<void> {
    if (!this.woken) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, ms)
        this.end = () => { clearTimeout(timer); resolve() }
      })
      this.end = null
    }
    this.woken = false
  }
}

export interface LaneDeps extends RunnerDeps {
  pollMs: number
  readCursor?: (client: ClickHouseClient) => Promise<LiveCursor | null>
  readSources?: (client: ClickHouseClient, cursor: LiveCursor) => Promise<{ marks: LiveMarks; next: LiveCursor; closedTo?: string }>
  /** Ends both lanes after the pass each is in (tests). */
  stopped?: () => boolean
}

/** Runs both lanes until stopped. */
export async function runLanes(deps: LaneDeps): Promise<void> {
  const { jobs, makeClient, pollMs, stopped = () => false } = deps
  const { readCursor = readLiveCursor, readSources = readLiveSources } = deps
  const registry = new RegistryGate(deps.loadAssets)
  const live = jobs.filter(j => j.lane === 'live')
  const heavy = jobs.filter(j => j.lane !== 'live')
  const log = new CycleLog(jobs)
  const heavyPause = new Pause()

  let registryRead: () => void = () => {}
  const firstRegistry = new Promise<void>(resolve => { registryRead = resolve })
  let liveChecked: () => void = () => {}
  const firstLiveCheck = new Promise<void>(resolve => { liveChecked = resolve })

  const liveLane = async (): Promise<void> => {
    const client = oneStatementAtATime(makeClient())
    // The lane's xcm_arrivals is the only job that runs explorerService code.
    initExplorerService(client)
    const schedule = new LiveSchedule(live, pollMs)
    let cursor: LiveCursor | null = null
    let reading = true
    let closed: string | undefined
    try {
      await firstRegistry
      while (!stopped()) {
        let marks: LiveMarks = new Map()
        let closedTo: string | undefined
        try {
          cursor ??= await readCursor(client)
          if (cursor) ({ marks, next: cursor, closedTo } = await readSources(client, cursor))
          reading = true
        } catch (err) {
          // The full checks carry on without it; said once, not every few seconds.
          if (reading) console.error('[derivations] live sources unreadable, running on the full checks alone', err)
          reading = false
        }
        const start = Date.now()
        // Inside the gate, so a job that waited for a reload goes by that reload's outcome.
        for (const job of schedule.due(start, marks)) await registry.exclusive(() => runJob(job, client, registry, log))
        liveChecked()
        // After the lane's own jobs: the revenue folds read the legs uniswap_v3_legs wrote for the hour. The first
        // read only says where the hours stand; the heavy lane's first cycle folds what is missing.
        if (closedTo && closed && closedTo > closed) heavyPause.wake()
        closed = closedTo ?? closed
        await sleep(schedule.rest(Date.now(), Date.now() - start))
      }
    } finally {
      await client.close().catch(() => {})
    }
  }

  const heavyLane = async (): Promise<void> => {
    while (!stopped()) {
      const client = makeClient()
      try {
        await registry.refresh(client)
        registryRead()
        for (const job of heavy) await runJob(job, client, registry, log)
      } finally {
        await client.close().catch(() => {})
      }
      await firstLiveCheck
      log.write()
      if (!stopped()) await heavyPause.rest(pollMs)
    }
  }

  await Promise.all([liveLane(), heavyLane()])
}

// The registry's own refresh timer would reload it under a running job; the heavy lane's
// reload is the one this process uses.
async function loadAssetsWithoutTimer(client: ClickHouseClient): Promise<void> {
  try {
    await loadExplorerAssets(client)
  } finally {
    stopExplorerAssetsRefresh()
  }
}

async function main(): Promise<void> {
  const deps: RunnerDeps = { jobs: JOBS, loadAssets: loadAssetsWithoutTimer, makeClient: createLongOpClickHouseClient }
  if (ONESHOT) {
    await runCycle(deps)
    process.exit(0)
  }
  await runLanes({ ...deps, pollMs: DERIVATIONS_POLL_SECONDS * 1000 })
}

// Only run the loop when this file is executed directly (`tsx
// src/derivations/runner.ts`), not when imported — runner.test.ts imports the
// lanes and must not trigger a real DB connection or an infinite loop as a side
// effect of import.
const isMainModule = import.meta.url === `file://${process.argv[1]}`
if (isMainModule) {
  await main()
}

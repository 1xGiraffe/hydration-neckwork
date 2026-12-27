import { cacheFreshUntil } from './cache.ts'
import { asJob } from './runningJobs.ts'

// Keeps the explorer's stale-while-revalidate dashboards (/hdx, /hollar, /intents)
// fresh between visits.
//
// Their stale window is long (48 h) so a reader is never made to wait on a cold
// build, but SWR alone refreshes a key only when a reader arrives: after a quiet
// stretch the first reader was served whatever the key last held, hours old (price,
// supply and positions a reader takes as current), and only the reader after them
// saw the rebuild. This pass rebuilds each one as its fresh window closes, so the
// stale window is left to cover a failing build and nothing else. Each payload
// carries its `generatedAt`, which the pages and the MCP state.
//
// One pass every tick, the dashboards one after another (a burst of their builds
// together is what the boot warm-up in server.ts avoids too), each through its own
// cacheRefresh, which shares the readers' single flight. A build that fails is
// retried on a doubling backoff rather than every tick, the readers keeping the
// previous build meanwhile. Off the request path: it runs from a timer started at
// boot, so its reads take no request slot (db/admission.ts).
//
// Cost (system.query_log, steady state): a /hdx build ~1.3 CPU-s (the supply
// cohorts ~0.7), a /hollar build ~1, an /intents build ~0.5 — twelve of each an
// hour, against ~1.5 an hour each that readers triggered before; the history parts
// they read (/hdx structure and churn, /hollar trends) stay on their own hourly
// windows.

export interface WarmedDashboard {
  name: string
  /** The cache key the dashboard's getter reads. */
  key: string
  /** The data generation the getter passes, when it has one: a superseded entry is due at once. */
  generation?: () => number
  /** Rebuild and install it now: cacheRefresh over the getter's own key, windows and generation. */
  refresh: () => Promise<unknown>
}

export const DASHBOARD_WARMUP_TICK_MS = 30_000

/** The wait before a dashboard is rebuilt again after `failures` failed builds in a row. */
export function dashboardWarmupRetryDelayMs(failures: number): number {
  return Math.min(600_000, DASHBOARD_WARMUP_TICK_MS * 2 ** Math.max(0, failures - 1))
}

/** The dashboards whose fresh window closes before the next tick (or that hold nothing). */
export function dashboardsDue(list: readonly WarmedDashboard[], now: number, leadMs: number = DASHBOARD_WARMUP_TICK_MS): WarmedDashboard[] {
  return list.filter(d => {
    const until = cacheFreshUntil(d.key, d.generation?.())
    return until == null || until <= now + leadMs
  })
}

/** Starts the pass; returns its stop. */
export function startDashboardWarmup(list: readonly WarmedDashboard[], tickMs: number = DASHBOARD_WARMUP_TICK_MS): () => void {
  const failures = new Map<string, { count: number; retryAt: number }>()
  let running = false
  const pass = async (): Promise<void> => {
    if (running) return
    running = true
    try {
      for (const d of dashboardsDue(list, Date.now(), tickMs)) {
        const failed = failures.get(d.name)
        if (failed && Date.now() < failed.retryAt) continue
        try {
          await asJob(`${d.name}-dashboard`, () => d.refresh())
          failures.delete(d.name)
        } catch (err) {
          const count = (failed?.count ?? 0) + 1
          const delay = dashboardWarmupRetryDelayMs(count)
          failures.set(d.name, { count, retryAt: Date.now() + delay })
          console.warn(`[dashboard-warmup] ${d.name} rebuild failed (${count} in a row); readers keep the previous build, retry in ${delay / 1000}s`, err instanceof Error ? err.message : err)
        }
      }
    } finally {
      running = false
    }
  }
  const timer = setInterval(() => { void pass() }, tickMs)
  timer.unref?.()
  return () => clearInterval(timer)
}

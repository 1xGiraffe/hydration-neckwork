import { cacheFreshUntil } from './cache.ts'
import { asBackground } from '../db/admission.ts'
import { withQueryLogComment } from '../db/client.ts'
import { asJob } from './runningJobs.ts'

// Keeps the merged activity feed's live windows (explorerService's activityWindow,
// `…:ui` for `type=all`, which is what registers here) built while people are
// reading them.
//
// A live window is served stale-while-revalidate with the head as its generation, so
// a reader who arrives while someone else is watching is answered at once. But SWR
// only refreshes a key when a reader arrives: the Activity page's default view (the
// $10 floor) is read a few dozen times an hour, so the first reader after a quiet
// minute found the window past its stale budget and waited for the whole multi-source
// build — ~1-2 s on a quiet host and 3-9 s while account pages hold the request
// slots. This pass rebuilds a window once the build it holds is
// ACTIVITY_WINDOW_WARM_AGE_MS old, for as long as it was read within
// ACTIVITY_WINDOW_WARM_IDLE_MS, so that reader is answered from a build at most the
// warm age plus one build old — page 0's pending and transaction-pool rows are merged
// per request on top of it, and the read itself still starts the rebuild for the
// current head, which the page's next head refetch is served from.
//
// A window that someone is watching is rebuilt by their own per-head reads and is
// never due here, so this adds builds only to the quiet stretches between readers.
// One pass per tick, windows one after another, each through cacheRefresh (the
// readers' single flight), outside any request scope and in the windows' own rebuild
// lane (explorerService's ACTIVITY_REBUILD_LANE, db/admission.ts), its reads tagged
// `activity:window-warmup` in system.query_log. At most ACTIVITY_WINDOW_WARM_MAX
// windows, the most recently read; only the merged feed and the unfiltered trade
// family register (explorerService's activityWindowWarmed), and never a window keyed
// on one viewer's tags.
//
// Cost (system.query_log): a merged-feed build is ~45 reads, ~1.5-2 CPU-s and ~1 GiB
// (mostly from the page cache); warm, it is rebuilt at most every
// ACTIVITY_WINDOW_WARM_AGE_MS plus a tick — measured 4-9 CPU-s a minute while
// active — and not at all once nobody has read it for the idle window.

export const ACTIVITY_WINDOW_WARM_TICK_MS = 5_000
/** A held build this old is rebuilt on the next tick. */
export const ACTIVITY_WINDOW_WARM_AGE_MS = 15_000
/** A window nobody read for this long is let go and ages out as before. */
export const ACTIVITY_WINDOW_WARM_IDLE_MS = 10 * 60_000
export const ACTIVITY_WINDOW_WARM_MAX = 5
/** The wait before a window whose rebuild failed is tried again. */
export const ACTIVITY_WINDOW_WARM_RETRY_MS = 60_000

interface WarmedWindow {
  key: string
  /** The entry's fresh window: its build time is freshUntil less this. */
  freshMs: number
  readAt: number
  retryAt: number
  refresh: () => Promise<unknown>
}

// Insertion order is read order: a read moves its window to the end.
const windows = new Map<string, WarmedWindow>()

/** A reader read `key`; `refresh` rebuilds and installs it the way that reader's read would. */
export function noteActivityWindowRead(key: string, freshMs: number, refresh: () => Promise<unknown>, now: number = Date.now()): void {
  const previous = windows.get(key)
  windows.delete(key)
  windows.set(key, { key, freshMs, readAt: now, retryAt: previous?.retryAt ?? 0, refresh })
  for (const oldest of windows.keys()) {
    if (windows.size <= ACTIVITY_WINDOW_WARM_MAX) break
    windows.delete(oldest)
  }
}

/** The windows to rebuild now, oldest read first; drops the ones nobody read within the idle window. */
export function activityWindowsDue(now: number = Date.now()): string[] {
  const due: string[] = []
  for (const w of [...windows.values()]) {
    if (w.readAt < now - ACTIVITY_WINDOW_WARM_IDLE_MS) {
      windows.delete(w.key)
      continue
    }
    if (now < w.retryAt) continue
    // In flight reads as "fresh until now", i.e. built just now: never due.
    const freshUntil = cacheFreshUntil(w.key)
    if (freshUntil == null || freshUntil - w.freshMs <= now - ACTIVITY_WINDOW_WARM_AGE_MS) due.push(w.key)
  }
  return due
}

/** Starts the pass; returns its stop. */
export function startActivityWindowWarmup(tickMs: number = ACTIVITY_WINDOW_WARM_TICK_MS): () => void {
  let running = false
  const pass = async (): Promise<void> => {
    if (running) return
    running = true
    try {
      for (const key of activityWindowsDue()) {
        const w = windows.get(key)
        if (!w) continue
        try {
          await asJob('activity-windows', () => asBackground(() => withQueryLogComment('activity:window-warmup', () => w.refresh())))
        } catch (err) {
          w.retryAt = Date.now() + ACTIVITY_WINDOW_WARM_RETRY_MS
          console.warn(`[activity-warmup] ${key} rebuild failed; readers keep the held window, retry in ${ACTIVITY_WINDOW_WARM_RETRY_MS / 1000}s`, err instanceof Error ? err.message : err)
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

export function resetActivityWindowWarmupForTests(): void {
  windows.clear()
}

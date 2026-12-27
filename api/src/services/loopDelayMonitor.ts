import { monitorEventLoopDelay } from 'node:perf_hooks'
import type { Limiter } from '../db/admission.ts'
import { revalidationLane } from './cache.ts'
import { takeJobsAtWork } from './runningJobs.ts'

// Event-loop delay, summarized once a minute and logged only when it stalled: a
// synchronous pass over a large result holds every in-flight request (an index built
// over ~117k accounts in one loop holds it for seconds), and nothing else in the log
// names that cost. The query lanes' depth is logged beside it, so a stall reads
// apart from a lane that is simply full, and the background jobs that were at work during
// the longest stall: a short timer, late by the stall's length, reads them right after
// it. No job named points to a request's own work, or that of a cache fill one
// started.

const STALL_LOG_MS = 250
const WINDOW_MS = 60_000
const BEAT_MS = 100

export function startLoopDelayMonitor(requestLane: Limiter, upstreamLane?: Limiter): () => void {
  const h = monitorEventLoopDelay({ resolution: 20 })
  h.enable()
  let jobs: string[] = []
  let latestBy = 0
  let beatAt = performance.now()
  const beat = (): void => {
    const now = performance.now()
    const lateBy = now - beatAt - BEAT_MS
    beatAt = now
    const atWork = takeJobsAtWork()
    if (lateBy > latestBy) { latestBy = lateBy; jobs = atWork }
  }
  const beatTimer = setInterval(beat, BEAT_MS)
  beatTimer.unref()
  const timer = setInterval(() => {
    // Due in the same turn as the beat after a stall, and possibly before it.
    beat()
    const maxMs = h.max / 1e6
    if (maxMs >= STALL_LOG_MS) {
      console.warn(JSON.stringify({
        msg: 'event loop stalled',
        loopMaxMs: Math.round(maxMs),
        loopP99Ms: Math.round(h.percentile(99) / 1e6),
        jobs,
        requestLane: { active: requestLane.active, waiting: requestLane.waiting },
        revalidationLane: { active: revalidationLane.active, waiting: revalidationLane.waiting },
        ...(upstreamLane ? { upstreamLane: { active: upstreamLane.active, waiting: upstreamLane.waiting } } : {}),
      }))
    }
    h.reset()
    latestBy = 0
    jobs = []
  }, WINDOW_MS)
  timer.unref()
  return () => { clearInterval(timer); clearInterval(beatTimer); h.disable() }
}

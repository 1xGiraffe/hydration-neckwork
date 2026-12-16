import { monitorEventLoopDelay } from 'node:perf_hooks'
import type { Limiter } from '../db/admission.ts'
import { revalidationLane } from './cache.ts'

// Event-loop delay, summarized once a minute and logged only when it stalled: a
// synchronous pass over a large result holds every in-flight request (an index built
// over ~117k accounts in one loop holds it for seconds), and nothing else in the log
// names that cost. The query lanes' depth is logged beside it, so a stall reads
// apart from a lane that is simply full.

const STALL_LOG_MS = 250
const WINDOW_MS = 60_000

export function startLoopDelayMonitor(requestLane: Limiter, upstreamLane?: Limiter): () => void {
  const h = monitorEventLoopDelay({ resolution: 20 })
  h.enable()
  const timer = setInterval(() => {
    const maxMs = h.max / 1e6
    if (maxMs >= STALL_LOG_MS) {
      console.warn(JSON.stringify({
        msg: 'event loop stalled',
        loopMaxMs: Math.round(maxMs),
        loopP99Ms: Math.round(h.percentile(99) / 1e6),
        requestLane: { active: requestLane.active, waiting: requestLane.waiting },
        revalidationLane: { active: revalidationLane.active, waiting: revalidationLane.waiting },
        ...(upstreamLane ? { upstreamLane: { active: upstreamLane.active, waiting: upstreamLane.waiting } } : {}),
      }))
    }
    h.reset()
  }, WINDOW_MS)
  timer.unref()
  return () => { clearInterval(timer); h.disable() }
}

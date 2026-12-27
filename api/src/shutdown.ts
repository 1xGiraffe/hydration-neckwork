import type { FastifyInstance } from 'fastify'

// How the explorer api stops. `app.close()` takes no new request, lets the running
// ones finish, and only then runs the onClose hooks, which write what is still held in
// memory and close the database client. It waits for every open connection, so a route
// that answers with an open-ended stream has to end it in a preClose hook.

/** What a running request gets to finish before its connection is cut. */
const DRAIN_MS = 15_000
/** When the process exits whatever still runs: well before the container is killed. */
const LIMIT_MS = 20_000
const SWEEP_MS = 100

export interface ShutdownLimits { drainMs?: number; limitMs?: number }

/** Closes `app` and answers the exit code: 0 once every hook has run, 1 on an error or at the limit. */
export async function closeApp(app: FastifyInstance, { drainMs = DRAIN_MS, limitMs = LIMIT_MS }: ShutdownLimits = {}): Promise<number> {
  // close() drops the keep-alive connections that are idle when it is called; one whose
  // request finishes later would hold it until the keep-alive time is over.
  const sweep = setInterval(() => app.server.closeIdleConnections(), SWEEP_MS)
  const cut = setTimeout(() => {
    app.log.warn(`requests still running after ${drainMs} ms; closing their connections`)
    app.server.closeAllConnections()
  }, drainMs)
  let last: NodeJS.Timeout | undefined
  const limit = new Promise<number>(resolve => {
    last = setTimeout(() => {
      app.log.error(`not closed after ${limitMs} ms; exiting`)
      resolve(1)
    }, limitMs)
  })
  const closed = app.close().then(() => 0, err => { app.log.error(err); return 1 })
  try {
    return await Promise.race([closed, limit])
  } finally {
    clearInterval(sweep)
    clearTimeout(cut)
    clearTimeout(last)
  }
}

/** Closes `app` and exits on the first SIGTERM or SIGINT. */
export function exitOnSignals(app: FastifyInstance): void {
  let closing = false
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (closing) return
    closing = true
    app.log.info({ signal }, 'shutting down')
    process.exit(await closeApp(app))
  }
  process.once('SIGTERM', signal => { void shutdown(signal) })
  process.once('SIGINT', signal => { void shutdown(signal) })
}

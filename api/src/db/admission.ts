import { AsyncLocalStorage } from 'node:async_hooks'
import type { FastifyInstance } from 'fastify'

// Admission control for the ClickHouse reads a request starts.
//
// One process shares one connection pool (10 sockets) between its request paths,
// its background refreshers and the live head. Without a bound, a burst of
// expensive uncached reads — each up to the 20 s execution cap — takes every
// socket, and everything else in the process waits behind them. So the queries a
// request starts (directly, or through a cache fill it triggered) share a smaller
// number of slots; background work, which runs outside any request, keeps the rest.
// A query that finds every request slot taken waits its turn; one that would wait
// longer than `maxWaitMs`, or join a queue already `maxQueue` long, is refused with
// a 503 the caller can retry, rather than holding a request open with no end.

export class AdmissionError extends Error {
  readonly statusCode = 503
  readonly code = 'API_BUSY'
  constructor() {
    super('The explorer is busy with other requests — try again in a few seconds')
    this.name = 'AdmissionError'
  }
}

export interface Limiter {
  acquire(): Promise<() => void>
  readonly active: number
  readonly waiting: number
}

export function createLimiter(max: number, maxWaitMs: number, maxQueue: number): Limiter {
  let active = 0
  const queue: Array<{ grant: () => void; timer: NodeJS.Timeout }> = []
  const release = () => {
    const next = queue.shift()
    if (next) { clearTimeout(next.timer); next.grant() } else active--
  }
  const releaser = () => { let done = false; return () => { if (!done) { done = true; release() } } }
  return {
    get active() { return active },
    get waiting() { return queue.length },
    acquire() {
      if (active < max) { active++; return Promise.resolve(releaser()) }
      if (queue.length >= maxQueue) return Promise.reject(new AdmissionError())
      return new Promise((resolve, reject) => {
        const entry = {
          grant: () => resolve(releaser()),
          timer: setTimeout(() => {
            const at = queue.indexOf(entry)
            if (at >= 0) queue.splice(at, 1)
            reject(new AdmissionError())
          }, maxWaitMs),
        }
        entry.timer.unref?.()
        queue.push(entry)
      })
    },
  }
}

const scope = new AsyncLocalStorage<Limiter>()

// The route a request matched, which names every ClickHouse read it starts in
// system.query_log (db/client.ts withLogComment), cache fills it triggered and
// query lanes it entered included, so the log ranks reads by the route that cost
// them. A statement's own tag stays beside it.
const routeScope = new AsyncLocalStorage<string>()

/** The route tag the current call runs under, or undefined outside a request. */
export function currentRouteTag(): string | undefined {
  return routeScope.getStore()
}

/** The request limiter the current call runs under, or undefined outside a request. */
export function currentRequestLimiter(): Limiter | undefined {
  return scope.getStore()
}

/** Runs `fn` outside any request scope: what it starts is background work. */
export function asBackground<T>(fn: () => T): T {
  return routeScope.exit(() => scope.exit(fn))
}

/**
 * Runs `fn` with the reads it starts taking slots from `lane` instead of the
 * request's: for background work a request kicks off that fans out widely, which
 * must neither queue the request's own reads behind it nor take every pooled socket.
 */
export function inQueryLane<T>(lane: Limiter, fn: () => T): T {
  return scope.run(lane, fn)
}

/**
 * Runs `fn` with at most `max` of its reads in flight at once, each still taking its
 * slot from the lane the caller runs in: for one page built from many independent
 * reads, which started together would take every slot other readers wait on. A read
 * waiting for its turn here holds no slot and does not count towards that lane's wait.
 */
export function withReadsCapped<T>(max: number, fn: () => T): T {
  return scope.run(cappedLimiter(max, scope.getStore()), fn)
}

function cappedLimiter(max: number, lane: Limiter | undefined): Limiter {
  const own = createLimiter(max, 2 ** 31 - 1, Infinity)
  return {
    get active() { return own.active },
    get waiting() { return own.waiting },
    async acquire() {
      const releaseOwn = await own.acquire()
      try {
        const releaseLane = await lane?.acquire()
        return () => { releaseLane?.(); releaseOwn() }
      } catch (err) {
        releaseOwn()
        throw err
      }
    },
  }
}

/**
 * A sibling service's reads (the public API fetching explorer pages for its own
 * clients) take their own slots: one of its clients paging deep history would
 * otherwise hold every slot the explorer's readers wait on. Matched by the user agent
 * the sibling sends; a client that copies it only moves itself into the smaller lane.
 */
export interface UpstreamLane { userAgent: string; lane: Limiter }

/** The user agent the public api's explorer reads carry (public/services/explorerUpstream.ts). */
export const PUBLIC_API_USER_AGENT = 'hydration-neckwork-public-api'

/**
 * Puts every request this server handles in a request scope, so the queries it
 * starts take a slot from `limiter`. Answers a refusal with Retry-After.
 */
export function registerRequestAdmission(fastify: FastifyInstance, limiter: Limiter, upstream?: UpstreamLane): void {
  fastify.addHook('onRequest', (req, _reply, done) => {
    scope.run(upstream && req.headers['user-agent'] === upstream.userAgent ? upstream.lane : limiter, done)
  })
  fastify.addHook('onSend', async (_req, reply, payload) => {
    if (reply.statusCode === 503 && !reply.hasHeader('retry-after')) reply.header('retry-after', '5')
    return payload
  })
}

/**
 * Names the reads each request starts after the route it matched: `<surface>
 * <METHOD> <route pattern>`. The pattern, never the URL: a path carries account
 * ids and its query string carries anything, and the log needs the route alone.
 */
export function registerRouteLogComment(fastify: FastifyInstance, surface: string): void {
  fastify.addHook('onRequest', (req, _reply, done) => {
    routeScope.run(`${surface} ${req.method} ${req.routeOptions.url ?? '(unmatched)'}`, done)
  })
}

/** Request slots, the longest a query waits for one, and the longest queue. */
export function limiterFromEnv(prefix: string, defaults: { max: number; waitMs: number; queue: number }): Limiter {
  const int = (name: string, def: number) => {
    const v = Number(process.env[`${prefix}_${name}`])
    return Number.isInteger(v) && v > 0 ? v : def
  }
  return createLimiter(int('SLOTS', defaults.max), int('WAIT_MS', defaults.waitMs), int('QUEUE', defaults.queue))
}

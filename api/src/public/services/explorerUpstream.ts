import { cached, cachedSwr } from '../../services/cache.ts'
import { PUBLIC_API_USER_AGENT } from '../../db/admission.ts'
import { readBytesCapped } from '../../services/cappedBody.ts'

// The public API's read of the explorer api, over the internal network.
//
// Some feeds the Hydration UI needs are explorer read models whose builders live in
// the explorer's own process (the classified activity feed, the referendum lifecycle
// fold) and must not be imported here (tests/public/isolation.test.ts). They are read
// over HTTP instead, and this is the one place that does it:
//
//   - one origin, EXPLORER_API_URL (default: the explorer api's container on the
//     shared compose network), GET only, a path from the caller's own allow-list;
//   - a short timeout and a body ceiling, so a slow or runaway upstream costs one
//     502/503, never a hung request or the process's memory;
//   - every distinct URL is single-flight and cached in process for the caller's TTL,
//     so N readers of one page cost one upstream read per TTL. A failure is never
//     cached (`cached` stores only what the loader resolves);
//   - at most EXPLORER_UPSTREAM_MAX_INFLIGHT distinct reads in flight; past that a
//     reader gets a fast 503 with Retry-After instead of stacking load on the explorer;
//   - a failure surfaces as the public error envelope's `upstream_error` (502, or 503
//     with Retry-After when the explorer said it is busy or still loading, or the read
//     timed out); the explorer's refusal of a window too broad is the caller's 400.
//
// The body is returned as parsed JSON and is UNTRUSTED in shape: callers map it field
// by field into their own zod-pinned schema and never spread it, so a field the
// explorer adds can never reach the public contract.

export function parseOrigin(name: string, value: string | undefined, fallback: string): string {
  const raw = value?.trim() || fallback
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`${name} must be an absolute http(s) URL, received ${JSON.stringify(value)}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${name} must be an http(s) URL, received ${JSON.stringify(value)}`)
  return raw.replace(/\/+$/, '')
}

export const EXPLORER_API_URL = parseOrigin('EXPLORER_API_URL', process.env.EXPLORER_API_URL, 'http://hydration-neckwork-api:3000')

// Every upstream read these routes make answers from the explorer's warm caches in
// well under a second; a cold build of a deep activity window is the slowest at a few
// seconds. Past this the reader gets a 503 rather than waiting on it.
export const EXPLORER_UPSTREAM_TIMEOUT_MS = 12_000
// The largest body read: the referendum state list (~500 rows) and a page of activity
// rows are each well under 1 MiB.
export const EXPLORER_UPSTREAM_MAX_BYTES = 8 * 1024 * 1024

// The explorer api gives reads carrying this user agent their own query lane (db/admission.ts).
const USER_AGENT = PUBLIC_API_USER_AGENT

export class ExplorerUpstreamError extends Error {
  readonly statusCode: number
  readonly code = 'UPSTREAM_ERROR'
  /** Seconds, for a 503 the reader may retry. */
  readonly retryAfter: number | null
  /** The explorer's own HTTP status, 0 for a transport failure or timeout. */
  readonly upstreamStatus: number
  /** For a 400: the reason, safe to show the caller (the explorer's own refusal text). */
  readonly publicMessage: string | null
  constructor(message: string, upstreamStatus: number, statusCode: number, retryAfter: number | null = null, publicMessage: string | null = null) {
    super(message)
    this.publicMessage = publicMessage
    this.name = 'ExplorerUpstreamError'
    this.upstreamStatus = upstreamStatus
    this.statusCode = statusCode
    this.retryAfter = retryAfter
  }
}

/** A query string from defined values only, sorted, so one question is one cache key. */
export function upstreamPath(path: string, query: Record<string, string | number | boolean | null | undefined> = {}): string {
  const params = new URLSearchParams()
  for (const key of Object.keys(query).sort()) {
    const value = query[key]
    if (value != null) params.append(key, String(value))
  }
  const search = params.toString()
  return search ? `${path}?${search}` : path
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>
let fetchImpl: FetchLike = (url, init) => fetch(url, init)
/** Tests swap the transport; production uses the global fetch. */
export function setExplorerFetch(impl: FetchLike | null): void { fetchImpl = impl ?? ((url, init) => fetch(url, init)) }

// At most this many explorer reads in flight from this process. Every distinct URL is
// already single-flight, so this bounds how many DIFFERENT reads a burst of new keys
// (a scraper walking pages) can stack on the explorer at once; a read past it is
// answered at once with a 503 and Retry-After rather than queued behind the others.
export const EXPLORER_UPSTREAM_MAX_INFLIGHT = 8
let inflight = 0
/** Explorer reads in flight now (the prefetch stays out of a busy upstream's way). */
export function explorerUpstreamInflight(): number { return inflight }

// The explorer's own refusal of a window too broad to assemble is a property of the
// question, not of the moment: retrying it cannot help, so it is the caller's 400.
const CALLER_ERROR_CODES = new Set(['ACTIVITY_QUERY_TOO_BROAD'])

function upstreamCode(bytes: Buffer | null): string | null {
  if (!bytes) return null
  try {
    const code = (JSON.parse(bytes.toString('utf8')) as { code?: unknown }).code
    return typeof code === 'string' ? code : null
  } catch { return null }
}

function upstreamError(bytes: Buffer | null): string | null {
  if (!bytes) return null
  try {
    const error = (JSON.parse(bytes.toString('utf8')) as { error?: unknown }).error
    return typeof error === 'string' && error.length <= 200 ? error : null
  } catch { return null }
}

async function fetchJson(path: string): Promise<unknown> {
  if (inflight >= EXPLORER_UPSTREAM_MAX_INFLIGHT) {
    throw new ExplorerUpstreamError('explorer upstream reads are at their concurrency bound', 0, 503, 2)
  }
  inflight++
  try {
    return await fetchJsonUnbounded(path)
  } finally {
    inflight--
  }
}

async function fetchJsonUnbounded(path: string): Promise<unknown> {
  let res: Response
  try {
    res = await fetchImpl(`${EXPLORER_API_URL}${path}`, {
      method: 'GET',
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
      redirect: 'error',
      signal: AbortSignal.timeout(EXPLORER_UPSTREAM_TIMEOUT_MS),
    })
  } catch (err) {
    const timedOut = (err as { name?: string })?.name === 'TimeoutError'
    throw new ExplorerUpstreamError(timedOut ? 'explorer upstream timed out' : 'explorer upstream unreachable', 0, 503, timedOut ? 5 : 10)
  }
  // A body that stops arriving (the timeout fires mid-read) is as transient as a
  // request that never answered; only a body past the ceiling is the upstream's fault.
  let bytes: Buffer | null
  try {
    bytes = await readBytesCapped(res, EXPLORER_UPSTREAM_MAX_BYTES)
  } catch {
    throw new ExplorerUpstreamError('explorer upstream body read failed or timed out', res.status, 503, 5)
  }
  if (!res.ok) {
    const code = upstreamCode(bytes)
    if (code && CALLER_ERROR_CODES.has(code)) {
      throw new ExplorerUpstreamError(`explorer upstream refused the question (${code})`, res.status, 400, null,
        'the question is too broad to answer; narrow it (a cursor, or a shorter from/to window)')
    }
    // The explorer validated a parameter this surface passed through (a cursor block
    // above the indexed head, say): the caller's error, with the explorer's own reason.
    if (res.status === 400) {
      throw new ExplorerUpstreamError('explorer upstream refused a parameter', res.status, 400, null, upstreamError(bytes) ?? 'a parameter was refused')
    }
    // Busy (API_BUSY) or a snapshot still loading: transient, so the reader may retry.
    if (res.status === 503 || res.status === 429) {
      const retry = Number(res.headers.get('retry-after'))
      throw new ExplorerUpstreamError(`explorer upstream responded ${res.status}`, res.status, 503, Number.isFinite(retry) && retry > 0 ? Math.min(retry, 60) : 5)
    }
    throw new ExplorerUpstreamError(`explorer upstream responded ${res.status}`, res.status, 502)
  }
  if (!bytes) throw new ExplorerUpstreamError('explorer upstream body over the size limit', res.status, 502)
  try {
    return JSON.parse(bytes.toString('utf8')) as unknown
  } catch {
    throw new ExplorerUpstreamError('explorer upstream sent a body that is not JSON', res.status, 502)
  }
}

export interface ExplorerGetOptions {
  /** An upstream 404 resolves to null (cached like any answer) instead of failing. */
  notFoundAsNull?: boolean
  /** Serve the held value this long past `ttlMs` while one background read replaces it. */
  staleMs?: number
}

/**
 * GET `path` (built with upstreamPath) from the explorer api and `parse` it, single-flight
 * and cached for `ttlMs` under the path itself. The parse runs inside the cache, so a body
 * of an unexpected shape is never held — nor is a failure.
 */
export async function explorerGet<T>(path: string, ttlMs: number, parse: (body: unknown) => T, opts: ExplorerGetOptions = {}): Promise<T | null> {
  if (!path.startsWith('/explorer/')) throw new Error(`not an explorer read path: ${path}`)
  const load = async (): Promise<T | null> => {
    let body: unknown
    try {
      body = await fetchJson(path)
    } catch (err) {
      if (opts.notFoundAsNull && err instanceof ExplorerUpstreamError && err.upstreamStatus === 404) return null
      throw err
    }
    return parse(body)
  }
  const key = `public:explorer-upstream:${path}`
  return opts.staleMs ? cachedSwr(key, ttlMs, ttlMs + opts.staleMs, load) : cached(key, ttlMs, load)
}

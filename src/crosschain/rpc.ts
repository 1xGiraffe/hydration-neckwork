// JSON-RPC over HTTP against an ordered list of endpoints for one chain. Public
// endpoints throttle, lag and vanish, so a failed call moves on to the next endpoint and
// the failed one sits out a cooldown; the list's order stays the preference.

export type RpcCall = readonly [method: string, params: readonly unknown[]]

export interface RpcPoolOptions {
  timeoutMs?: number
  /** Minimum spacing between requests to this chain, whichever endpoint answers. */
  minIntervalMs?: number
  fetchImpl?: typeof fetch
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

/** The node understood the request and refused it; another endpoint may still answer. */
export class RpcError extends Error {
  readonly code: number | null
  constructor(message: string, code: number | null = null) { super(message); this.code = code }
}

/** No endpoint of the chain answered: the read failed, whatever was asked. */
export class RpcUnavailable extends Error {}
/** The endpoint answers, but has not reached the blocks asked about; the next one may have. */
export class RpcLagging extends Error {}

const COOLDOWN_MS = 60_000
const THROTTLED_COOLDOWN_MS = 180_000

interface Endpoint { url: string; coolUntil: number; batches: boolean }

export class RpcPool {
  private readonly endpoints: Endpoint[]
  private readonly timeoutMs: number
  private readonly minIntervalMs: number
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private nextSlot = 0
  private nextId = 1

  constructor(urls: readonly string[], options: RpcPoolOptions = {}) {
    if (!urls.length) throw new Error('an RPC pool needs at least one endpoint')
    this.endpoints = urls.map(url => ({ url, coolUntil: 0, batches: true }))
    this.timeoutMs = options.timeoutMs ?? 12_000
    this.minIntervalMs = options.minIntervalMs ?? 0
    this.fetchImpl = options.fetchImpl ?? fetch
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  }

  async call<T>(method: string, params: readonly unknown[] = []): Promise<T> {
    return (await this.batch<T>([[method, params]]))[0]
  }

  /**
   * Every call answered by ONE endpoint, so the results describe one node's view. `check`
   * throws RpcLagging where that view is too old, which passes the calls on.
   */
  async batch<T>(calls: readonly RpcCall[], check?: (answers: readonly T[]) => void): Promise<T[]> {
    if (!calls.length) return []
    let lastError: unknown
    // Endpoints in cooldown are still tried last: a stale "busy" beats no answer at all.
    const now = this.now()
    const order = [...this.endpoints].sort((a, b) => Number(a.coolUntil > now) - Number(b.coolUntil > now))
    for (const endpoint of order) {
      try {
        const out = await this.send<T>(endpoint, calls)
        check?.(out)
        endpoint.coolUntil = 0
        return out
      } catch (error) {
        lastError = error
        if (error instanceof RpcLagging) continue
        endpoint.coolUntil = this.now() + (error instanceof RpcError && error.code === 429 ? THROTTLED_COOLDOWN_MS : COOLDOWN_MS)
      }
    }
    // The endpoint's host never reaches a log line: an operator may configure a keyed URL.
    throw new RpcUnavailable(`all ${this.endpoints.length} endpoints failed: ${(lastError as Error)?.message ?? 'unknown error'}`)
  }

  private async send<T>(endpoint: Endpoint, calls: readonly RpcCall[]): Promise<T[]> {
    if (calls.length > 1 && !endpoint.batches) return this.oneByOne(endpoint, calls)
    const requests = calls.map(([method, params]) => ({ jsonrpc: '2.0', id: this.nextId++, method, params }))
    const body = await this.post(endpoint, calls.length === 1 ? requests[0] : requests)
    if (calls.length === 1) return [resultOf<T>(body)]
    if (!Array.isArray(body)) {
      // A node that refuses batches answers one error object; ask it call by call from now on.
      endpoint.batches = false
      return this.oneByOne(endpoint, calls)
    }
    const byId = new Map(body.map(r => [(r as { id?: unknown }).id, r]))
    return requests.map(r => {
      const answer = byId.get(r.id)
      if (!answer) throw new RpcError('batch answer is missing a call')
      return resultOf<T>(answer)
    })
  }

  private async oneByOne<T>(endpoint: Endpoint, calls: readonly RpcCall[]): Promise<T[]> {
    const out: T[] = []
    for (const [method, params] of calls) {
      out.push(resultOf<T>(await this.post(endpoint, { jsonrpc: '2.0', id: this.nextId++, method, params })))
    }
    return out
  }

  private async post(endpoint: Endpoint, body: unknown): Promise<unknown> {
    if (this.minIntervalMs) {
      const at = Math.max(this.now(), this.nextSlot)
      this.nextSlot = at + this.minIntervalMs
      if (at > this.now()) await this.sleep(at - this.now())
    }
    const res = await this.fetchImpl(endpoint.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    if (!res.ok) throw new RpcError(`HTTP ${res.status}`, res.status)
    try {
      return await res.json()
    } catch {
      throw new RpcError('the endpoint did not answer JSON')
    }
  }
}

function resultOf<T>(answer: unknown): T {
  const a = answer as { result?: T; error?: { message?: unknown; code?: unknown } } | null
  if (!a || typeof a !== 'object') throw new RpcError('malformed JSON-RPC answer')
  if (a.error) throw new RpcError(String(a.error.message ?? 'RPC error').slice(0, 200), typeof a.error.code === 'number' ? a.error.code : null)
  return a.result as T
}

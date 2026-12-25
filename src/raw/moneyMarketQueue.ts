import { STATUS_CODES } from 'node:http'
import { RpcProtocolError, type RpcClient } from '@subsquid/rpc-client'

/** What a Money Market read needs of an HTTP answer; a fetch Response is one. */
export interface MoneyMarketResponse {
  ok: boolean
  status: number
  statusText: string
  json(): Promise<unknown>
  body?: { cancel(): Promise<void> } | null
}

export interface MoneyMarketRequest {
  id: string | number
  method: 'eth_call'
  params: unknown[]
}

// Served after everything else in the client's queue (it takes the lowest number first).
const PRIORITY = Number.MAX_SAFE_INTEGER

// The client sends a longer batch as several requests at once, past the count kept here.
const MAX_BATCH = 100

/**
 * Money Market reads through the block follower's own RPC client, so that everything the
 * process asks of the node is counted against one capacity. They hold at most all but one of
 * its slots, and wait behind every other request: the finality poll never queues for them.
 */
export class MoneyMarketQueue {
  readonly slots: number
  private busy = 0
  private readonly waiting: Array<() => void> = []
  private readonly client: RpcClient

  constructor(client: RpcClient, capacity: number) {
    this.client = client
    keepServingWhileReadsAreRefused(client)
    this.slots = Math.max(1, capacity - 1)
  }

  /**
   * One read, answered the way a direct POST would answer it: an HTTP refusal is a response,
   * a call's own error stays in its member, a timeout throws a TimeoutError. The slot is held
   * only while the request is out, never while the caller waits to ask again.
   * `onSend` runs when the read gets its slot.
   */
  async post(body: MoneyMarketRequest | MoneyMarketRequest[], timeout: number, onSend: () => void): Promise<MoneyMarketResponse> {
    await this.acquire()
    try {
      onSend()
      const requests = Array.isArray(body) ? body : [body]
      const answers: unknown[] = []
      for (let i = 0; i < requests.length; i += MAX_BATCH) {
        answers.push(...await this.read(requests.slice(i, i + MAX_BATCH), timeout))
      }
      const answer = Array.isArray(body) ? answers : answers[0]
      return { ok: true, status: 200, statusText: 'OK', json: async () => answer }
    } catch (error) {
      return refusalOf(error)
    } finally {
      this.release()
    }
  }

  private async read(requests: MoneyMarketRequest[], timeout: number): Promise<unknown[]> {
    try {
      const answers = await this.client.batchCall<object>(
        requests.map(({ method, params }) => ({ method, params })),
        {
          priority: PRIORITY,
          timeout,
          retryAttempts: 0,
          validateResult: result => ({ result }),
          validateError: error => ({ error }),
        },
      )
      return answers.map((answer, i) => ({ id: requests[i].id, ...answer }))
    } catch (error) {
      // The client rejects a whole batch when one member is missing from the answer. Asked one
      // by one, only the members the node does not answer stay missing.
      if (!(error instanceof RpcProtocolError) || error.message.includes('invalid JSON')) throw error
      if (requests.length === 1) return []
      const answers: unknown[] = []
      for (const request of requests) answers.push(...await this.read([request], timeout))
      return answers
    }
  }

  private async acquire(): Promise<void> {
    if (this.busy < this.slots) {
      this.busy++
      return
    }
    // The slot is handed over by release(), so `busy` does not move.
    await new Promise<void>(resolve => this.waiting.push(resolve))
  }

  private release(): void {
    const next = this.waiting.shift()
    if (next != null) next()
    else this.busy--
  }
}

interface BackoffOwner {
  backoff?: (reason: Error, request?: { priority: number }) => void
}

// The client stops sending anything for a while after each refused or timed-out request, up
// to 20 s when they follow one another, whether or not it retries that request itself. A
// refused Money Market read already waits on its own before it asks again, so it must not
// hold back the poll and the block reads. Their own failures pause the client as always.
// The library has no option for this.
function keepServingWhileReadsAreRefused(client: RpcClient): void {
  const owner = client as unknown as BackoffOwner
  if (typeof owner.backoff !== 'function') throw new Error('RpcClient has no backoff() to take over')
  const pause = owner.backoff.bind(client)
  owner.backoff = (reason, request) => {
    if (request?.priority !== PRIORITY) pause(reason, request)
  }
}

function refusalOf(error: unknown): MoneyMarketResponse {
  const { name, response } = error as { name?: string; response?: { status?: number } }
  if (name === 'FetchError') throw new TypeError('fetch failed', { cause: error })
  if (name === 'HttpTimeoutError') throw new DOMException('The read timed out', 'TimeoutError')
  if (name === 'HttpError' && typeof response?.status === 'number') {
    const { status } = response
    return { ok: false, status, statusText: STATUS_CODES[status] ?? '', json: async () => null }
  }
  throw error
}

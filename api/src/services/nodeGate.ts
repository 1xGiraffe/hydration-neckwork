// The one way this process asks the Hydration node anything over HTTP.
//
// The node also follows the chain, and it serves every container of this deployment
// from one small budget of concurrent requests; a request over that budget is answered
// 429. Left to themselves the refreshers spend it at once: a restart starts all of them
// together, and one loop of 80-key batches alone reads thousands of values a second,
// which slows the node's own block import. So every call passes here:
//  - at most SLOTS requests are open at a time, small ones first;
//  - what they ask for is paced, so a long read takes seconds longer instead of the node;
//  - a 429 is waited out and asked again. A refusal says nothing about the chain, and a
//    caller must not take it for a value that is absent.
//  - work that can wait (`behindReaders`) asks only while no page is asking.
// A request's time limit starts when it is sent, not while it waits here.

import { AsyncLocalStorage } from 'node:async_hooks'
import { HttpProvider } from '@polkadot/api'
import { currentRequestLimiter } from '../db/admission.ts'

const SLOTS = 3
// Storage reads a second, and how many of them one runtime execution costs.
const READS_PER_SECOND = 800
const EXECUTION_READS = 5
// One call is usually somebody's page: it may run this far ahead of the pace.
const SINGLE_LEAD_MS = 1_000
const RETRY_BASE_MS = 250
const RETRY_MAX_MS = 4_000
const RETRY_FOR_MS = 20_000
// The longest one request of `behindReaders` work stands aside: pages that never stop
// asking slow that work down instead of stopping it.
const ASIDE_MAX_MS = 1_000

// Not the wall clock: one set back would hold every request until it had caught up.
const now = (): number => performance.now()
const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

let paidUntil = 0
/** Books `cost` reads and says how long to wait before sending them. */
function book(cost: number): number {
  const at = now()
  const start = Math.max(at, paidUntil - (cost <= EXECUTION_READS ? SINGLE_LEAD_MS : 0))
  paidUntil = Math.max(at, paidUntil) + cost / READS_PER_SECOND * 1000
  return start - at
}

let open = 0
const waiting: { small: (() => void)[]; large: (() => void)[] } = { small: [], large: [] }
async function takeSlot(small: boolean): Promise<void> {
  if (open < SLOTS) { open += 1; return }
  // Whoever gives a slot back hands it on, so `open` stays as it is.
  await new Promise<void>(resolve => { waiting[small ? 'small' : 'large'].push(resolve) })
}
function giveSlot(): void {
  const next = waiting.small.shift() ?? waiting.large.shift()
  if (next) next()
  else open -= 1
}

let pausedUntil = 0

const canWait = new AsyncLocalStorage<true>()
/** Runs `fn` with its requests to the node standing aside while a reader's request has any here. */
export function behindReaders<T>(fn: () => T): T {
  return canWait.run(true, fn)
}
let readers = 0
let aside: (() => void)[] = []
async function standAside(): Promise<void> {
  const until = now() + ASIDE_MAX_MS
  while (readers > 0 && now() < until) {
    let timer: NodeJS.Timeout | undefined
    await new Promise<void>(resolve => { aside.push(resolve); timer = setTimeout(resolve, until - now()) })
    clearTimeout(timer)
  }
}

async function throughGate<T>(cost: number, send: () => Promise<T>, refused: (outcome: { value: T } | { error: unknown }) => boolean): Promise<T> {
  if (currentRequestLimiter() === undefined) {
    if (canWait.getStore()) await standAside()
    return takeTurn(cost, send, refused)
  }
  readers += 1
  try { return await takeTurn(cost, send, refused) } finally {
    readers -= 1
    if (readers === 0) for (const go of aside.splice(0)) go()
  }
}

/** Runs one request of `cost` reads when its turn comes, again while the node refuses it. */
async function takeTurn<T>(cost: number, send: () => Promise<T>, refused: (outcome: { value: T } | { error: unknown }) => boolean): Promise<T> {
  const small = cost <= EXECUTION_READS
  const delay = book(cost)
  if (delay > 0) await wait(delay)
  const giveUpAt = now() + RETRY_FOR_MS
  for (let attempt = 0; ; attempt++) {
    const pause = pausedUntil - now()
    if (pause > 0) await wait(pause)
    await takeSlot(small)
    let outcome: { value: T } | { error: unknown }
    try { outcome = { value: await send() } } catch (error) { outcome = { error } } finally { giveSlot() }
    if (refused(outcome) && now() < giveUpAt) {
      const backoff = Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_MAX_MS)
      pausedUntil = Math.max(pausedUntil, now() + backoff * (0.5 + Math.random() / 2))
      continue
    }
    if ('error' in outcome) throw outcome.error
    return outcome.value
  }
}

const EXECUTES = /^(eth_call|eth_estimateGas|state_call)$/
const costOf = (methods: readonly string[]): number => methods.reduce((sum, m) => sum + (EXECUTES.test(m) ? EXECUTION_READS : 1), 0)
const methodsIn = (body: string): string[] => [...body.matchAll(/"method":"([A-Za-z_]+)"/g)].map(m => m[1])

/** The part of a Response the node's callers read; its body has been received already. */
export interface NodeAnswer { ok: boolean; status: number; json: () => Promise<unknown> }

/** POST one JSON-RPC request or batch to the node. Throws like fetch on a transport fault or time-out. */
export function nodeFetch(url: string, init: { body: string }, timeoutMs = 8_000): Promise<NodeAnswer> {
  return throughGate(costOf(methodsIn(init.body)), async () => {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: ctrl.signal, body: init.body })
      if (!res.ok) {
        // Received and dropped, so that the connection can carry the next request.
        await res.body?.cancel().catch(() => {})
        return { ok: false, status: res.status, json: () => Promise.reject(new Error(`node answered ${res.status}`)) }
      }
      const value = await res.json() as unknown
      return { ok: true, status: res.status, json: () => Promise.resolve(value) }
    } finally { clearTimeout(timer) }
  }, outcome => 'value' in outcome && outcome.value.status === 429)
}

/** polkadot.js over the same gate. */
export class NodeProvider extends HttpProvider {
  override send<T>(method: string, params: unknown[], isCacheable?: boolean): Promise<T> {
    // Its cache keeps a refusal like any answer, so asking again goes past it.
    let asked = false
    return throughGate(costOf([method]), () => {
      const first = !asked
      asked = true
      return super.send<T>(method, params, first && isCacheable)
    },
      outcome => 'error' in outcome && outcome.error instanceof Error && outcome.error.message.startsWith('[429]'))
  }
}

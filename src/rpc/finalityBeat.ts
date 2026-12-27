import type { RpcClient } from '@subsquid/rpc-client'
import type { SubstrateBatchProcessor } from '@subsquid/substrate-processor'

/**
 * The pace of the poll for a new finalized head away from the beat, unless configured. A
 * slower one is there to spare the endpoint and holds at all times, on the beat too.
 */
export const DEFAULT_HEAD_POLL_MS = 250

// The relay chain finalizes in rounds, so new finalized heads come at whole multiples of
// this after the previous one. A follower that asks often only around those moments sees a
// head about as soon as one that asks often all the time.
const BEAT_MS = 4_050
// Around the k-th beat after a head: open this long before it, closed this long after it,
// and wider by DRIFT_MS each beat, as each round adds its own delay.
const EARLY_MS = 200
const LATE_MS = 350
const DRIFT_MS = 50
// With no new head after this many beats finality has stalled, and nothing is due.
const MAX_BEATS = 5

// How often the follower's loop comes round. The node is asked each time only around a beat;
// five rounds fit in DEFAULT_HEAD_POLL_MS, timer delays included.
const LOOP_MS = 48

// A refused or failed request of the client says the node has no room: keep to the usual pace
// for a good while.
const REFUSED_COOL_DOWN_MS = 30_000
// An answer slower than this, time in the client's own queue included, says it is busy for
// the moment. Shorter than a beat, so a single one costs no more than the beat it falls on; a
// node that is always this slow is never asked faster.
const SLOW_ANSWER_MS = 100
const SLOW_COOL_DOWN_MS = 3_000

interface RpcClientOwner {
  getChainRpcClient(): RpcClient
}

const noPolls = () => ({ polls: 0, slow: 0, refused: 0 })
let counts = noPolls()

/** The polls sent since the last call, the slow ones among them, and the client's refused or failed requests. */
export function takeHeadPollCounts(): ReturnType<typeof noPolls> {
  const taken = counts
  counts = noPolls()
  return taken
}

/**
 * Ask the node for the finalized head only when an answer can be new: every `usualMs`, and
 * on each call while the next head is due. Any other `chain_getFinalizedHead` gets the last
 * answer, which is then younger than `usualMs`, as a poll at that pace would leave it.
 *
 * Calls that overlap share one request, so there is never a second poll on the wire.
 */
export function askForFinalityOnTheBeat(client: RpcClient, usualMs: number, loopMs: number = LOOP_MS): RpcClient {
  const call = client.call.bind(client)
  let head: unknown
  let askedAt = -Infinity // when the last answer arrived
  let movedAt: number | undefined // when a head was seen to be new, if polling was close enough to tell
  let coolUntil = -Infinity
  let failures = client.getMetrics().connectionErrors
  let pending: Promise<unknown> | undefined

  const headIsDue = (now: number): boolean => {
    if (movedAt == null || now < coolUntil) return false
    const since = now - movedAt
    const beat = Math.round(since / BEAT_MS)
    if (beat < 1 || beat > MAX_BEATS) return false
    const offset = since - beat * BEAT_MS
    return offset >= -(EARLY_MS + beat * DRIFT_MS) && offset <= LATE_MS + beat * DRIFT_MS
  }

  const ask = async (args: Parameters<typeof client.call>): Promise<unknown> => {
    const sentAt = performance.now()
    let answer: unknown
    try {
      answer = await call(...args)
    } finally {
      const now = performance.now()
      const failed = client.getMetrics().connectionErrors
      counts.polls++
      if (now - sentAt > SLOW_ANSWER_MS) {
        counts.slow++
        coolUntil = Math.max(coolUntil, now + SLOW_COOL_DOWN_MS)
      }
      if (failed !== failures) {
        counts.refused += failed - failures
        coolUntil = now + REFUSED_COOL_DOWN_MS
        failures = failed
      }
    }
    const now = performance.now()
    if (answer !== head) {
      // After a longer gap (the first answer, a batch that took its time) the head may have
      // moved at any moment in it, so there is no beat to count from.
      movedAt = now - askedAt <= usualMs + SLOW_ANSWER_MS ? now : undefined
      head = answer
    }
    askedAt = now
    return answer
  }

  client.call = <T = any>(...args: Parameters<typeof client.call<T>>): Promise<T> => {
    if (args[0] !== 'chain_getFinalizedHead') return call<T>(...args)
    if (pending == null) {
      const now = performance.now()
      // The call after this one comes a loop later, so the last chance to keep the usual
      // pace is the call before it would be exceeded.
      if (!headIsDue(now) && now - askedAt + loopMs <= usualMs) return Promise.resolve(head as T)
      pending = ask(args).finally(() => { pending = undefined })
    }
    return pending as Promise<T>
  }
  return client
}

/**
 * Have a processor's follower look for a new finalized head as above. With a pace slower than
 * the default its loop comes round, and asks, only at that pace.
 */
export function withFinalityBeat<T extends SubstrateBatchProcessor<any>>(processor: T, usualMs: number): T {
  const owner = processor as unknown as RpcClientOwner
  const createClient = owner.getChainRpcClient
  const loopMs = usualMs > DEFAULT_HEAD_POLL_MS ? usualMs : Math.min(LOOP_MS, usualMs)
  let client: RpcClient | undefined
  owner.getChainRpcClient = () => client ??= askForFinalityOnTheBeat(createClient.call(owner), usualMs, loopMs)
  processor.setRpcDataIngestionSettings({ headPollInterval: loopMs })
  return processor
}

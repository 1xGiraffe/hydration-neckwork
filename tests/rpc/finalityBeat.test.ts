import { createRequire } from 'node:module'
import { SubstrateBatchProcessor } from '@subsquid/substrate-processor'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { takeHeadPollCounts, withFinalityBeat } from '../../src/rpc/finalityBeat.ts'
import { withRememberedHeaders } from '../../src/rpc/headerMemo.ts'

// The library's own processor, block source, poll loop and client, on a fake clock: only
// the connection below them is a stand-in for the node.

// The error class the RPC client itself tells a refusal by.
const { HttpError } = createRequire(createRequire(import.meta.url).resolve('@subsquid/rpc-client'))('@subsquid/http-client')

const USUAL_MS = 250
const BEAT_MS = 4_070
const hashOf = (height: number) => `0x${height.toString(16).padStart(64, '0')}`

interface Request { id: number; method: string; params?: unknown[] }

class Node {
  finalized = 100
  answerMs = 4
  /** Refuse this many of the next requests. */
  refuse = 0
  /** When each finalized-head request reached the node. */
  readonly polls: number[] = []
  headers = 0
  /** What the follower learned, and when the head it learned had become final. */
  readonly waits: number[] = []
  private movedAt = 0
  private learned = 100
  private open = 0
  mostOpen = 0

  finalize(): void {
    this.finalized++
    this.movedAt = Date.now()
  }

  async call({ id, method, params }: Request): Promise<unknown> {
    const poll = method === 'chain_getFinalizedHead'
    if (poll) {
      this.polls.push(Date.now())
      this.mostOpen = Math.max(this.mostOpen, ++this.open)
    }
    try {
      await new Promise(resolve => setTimeout(resolve, this.answerMs))
      if (this.refuse > 0 && this.refuse--) throw new HttpError({ url: 'http://node', status: 429, headers: new Headers() })
      if (!poll) {
        this.headers++
        return { id, result: { number: `0x${BigInt(params![0] as string).toString(16)}` } }
      }
      if (this.finalized !== this.learned) {
        this.learned = this.finalized
        this.waits.push(Date.now() - this.movedAt)
      }
      return { id, result: hashOf(this.finalized) }
    } finally {
      if (poll) this.open--
    }
  }

  pollsBetween(from: number, to: number): number[] {
    return this.polls.filter(at => at >= from && at < to)
  }
}

let node: Node
let client: any
let stopped: Promise<unknown>

/** Follow from far above the head, so the library only ever looks for a new one. */
function follow(usualMs = USUAL_MS): void {
  const processor = withFinalityBeat(withRememberedHeaders(new SubstrateBatchProcessor()), usualMs)
    .setRpcEndpoint({ url: 'http://node' }) as any
  const source = processor.getRpcDataSource()
  client = processor.getChainRpcClient()
  client.con = { connect: async () => {}, call: (request: Request) => node.call(request), close: () => {} }
  client.log = undefined
  stopped = source.getFinalizedBlocks([{ range: { from: 1_000_000 }, request: {} }]).next().catch(() => {})
}

async function finalizeAfter(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
  node.finalize()
}

const gaps = (times: number[]) => times.slice(1).map((at, i) => at - times[i])

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 })
  node = new Node()
  takeHeadPollCounts()
})

/** The loop ends on the first request a closed client refuses. */
async function stop(): Promise<void> {
  client.close()
  await vi.advanceTimersByTimeAsync(1_500)
  await stopped
}

afterEach(async () => {
  await stop()
  vi.useRealTimers()
})

describe('the poll for a new finalized head', () => {
  it('sees a head that comes on the beat within about one loop, and never has two polls out', async () => {
    follow()
    await finalizeAfter(1_000)
    // Rounds of slightly different length, some of which finalize nothing new.
    for (const [beats, jitter] of [[1, 0], [1, 90], [2, 60], [1, -80], [3, 170], [1, 30], [2, -40], [1, 0]]) {
      await finalizeAfter(beats * BEAT_MS + jitter)
    }
    const from = Date.now()
    await vi.advanceTimersByTimeAsync(USUAL_MS)

    expect(node.waits).toHaveLength(9)
    for (const wait of node.waits.slice(1)) expect(wait).toBeLessThanOrEqual(60)
    expect(node.mostOpen).toBe(1)
    // The beat costs a request or two more per second than the usual pace alone.
    const seconds = (from - node.polls[0]) / 1_000
    expect(node.pollsBetween(0, from).length / seconds).toBeLessThan(6.5)
  })

  it('keeps the usual pace between beats and before it knows one', async () => {
    follow()
    await vi.advanceTimersByTimeAsync(10_000)
    for (const gap of gaps(node.polls)) expect(gap).toBeGreaterThan(200)
    expect(Math.max(...gaps(node.polls))).toBeLessThanOrEqual(USUAL_MS + node.answerMs)

    await finalizeAfter(0)
    const at = Date.now()
    await vi.advanceTimersByTimeAsync(3_500)
    const quiet = gaps(node.pollsBetween(at + USUAL_MS, at + 3_500))
    for (const gap of quiet) expect(gap).toBeGreaterThan(200)
  })

  it('sees a head off the beat no later than the usual pace would', async () => {
    follow()
    await finalizeAfter(1_000)
    for (let i = 0; i < 40; i++) await finalizeAfter(700 + i * 173)
    await vi.advanceTimersByTimeAsync(USUAL_MS)

    expect(node.waits).toHaveLength(41)
    expect(Math.max(...node.waits)).toBeLessThanOrEqual(USUAL_MS + 2 * node.answerMs)
    expect(Math.max(...gaps(node.polls))).toBeLessThanOrEqual(USUAL_MS + node.answerMs)
  })

  it('stops expecting a head when finality stalls', async () => {
    follow()
    await finalizeAfter(1_000)
    const at = Date.now()
    await vi.advanceTimersByTimeAsync(120_000)

    const onTheBeat = node.pollsBetween(at + BEAT_MS - 100, at + BEAT_MS + 300)
    expect(Math.max(...gaps(onTheBeat))).toBeLessThanOrEqual(60)
    for (const gap of gaps(node.pollsBetween(at + 6 * BEAT_MS, at + 120_000))) expect(gap).toBeGreaterThan(200)
  })

  it('goes back to the usual pace for half a minute after a refused request', async () => {
    follow()
    await finalizeAfter(1_000)
    await vi.advanceTimersByTimeAsync(1_000)
    // One refusal, which the client asks again after 10 ms: the poll as a whole stays quick.
    node.refuse = 1
    await vi.advanceTimersByTimeAsync(1_000)
    expect(takeHeadPollCounts()).toMatchObject({ slow: 0, refused: 1 })

    const calm = Date.now()
    for (let i = 0; i < 6; i++) await finalizeAfter(BEAT_MS)
    for (const gap of gaps(node.pollsBetween(calm, Date.now()))) expect(gap).toBeGreaterThan(200)

    for (let i = 0; i < 4; i++) await finalizeAfter(BEAT_MS)
    await vi.advanceTimersByTimeAsync(USUAL_MS)
    for (const wait of node.waits.slice(-3)) expect(wait).toBeLessThanOrEqual(60)
  })

  it('goes back to the usual pace for the beat a slow answer falls on, and no longer', async () => {
    follow()
    await finalizeAfter(1_000)
    const at = Date.now()
    // Just before the window around the next beat opens.
    await vi.advanceTimersByTimeAsync(BEAT_MS - 600)
    takeHeadPollCounts()
    node.answerMs = 150
    await vi.advanceTimersByTimeAsync(300)
    node.answerMs = 4
    await vi.advanceTimersByTimeAsync(300)
    expect(takeHeadPollCounts()).toMatchObject({ slow: 1, refused: 0 })

    // Nothing new is final on that beat, so its whole window passes.
    await vi.advanceTimersByTimeAsync(BEAT_MS)
    for (const gap of gaps(node.pollsBetween(at + BEAT_MS - 600, at + BEAT_MS + 700))) expect(gap).toBeGreaterThan(200)
    node.finalize()
    await vi.advanceTimersByTimeAsync(USUAL_MS)
    expect(Math.min(...gaps(node.pollsBetween(at + 2 * BEAT_MS - 300, Date.now())))).toBeLessThanOrEqual(60)
    expect(node.waits.at(-1)).toBeLessThanOrEqual(60)
  })

  it('never asks a node faster that is always slow to answer', async () => {
    node.answerMs = 102
    follow()
    for (let i = 0; i < 10; i++) await finalizeAfter(BEAT_MS)
    for (const gap of gaps(node.polls)) expect(gap).toBeGreaterThan(200)
  })

  it('answers a call between polls from memory', async () => {
    follow()
    await vi.advanceTimersByTimeAsync(1_000)
    const before = node.polls.length
    while (node.polls.length === before) await vi.advanceTimersByTimeAsync(1)
    await vi.advanceTimersByTimeAsync(node.answerMs + 1)
    expect(await client.call('chain_getFinalizedHead')).toBe(hashOf(100))
    expect(node.polls.length).toBe(before + 1)
  })

  it('lets calls that overlap a poll share its request', async () => {
    follow()
    await vi.advanceTimersByTimeAsync(1_000)
    const before = node.polls.length
    while (node.polls.length === before) await vi.advanceTimersByTimeAsync(1)
    // The loop's own poll is out now, and the last answer too old to serve again.
    const both = Promise.all([client.call('chain_getFinalizedHead'), client.call('chain_getFinalizedHead')])
    await vi.advanceTimersByTimeAsync(node.answerMs + 1)
    expect(await both).toEqual([hashOf(100), hashOf(100)])
    expect(node.polls.length).toBe(before + 1)
    expect(node.mostOpen).toBe(1)
  })

  it('never undercuts a configured pace slower than the default, on the beat either', async () => {
    follow(1_000)
    await finalizeAfter(2_000)
    for (let i = 0; i < 8; i++) await finalizeAfter(BEAT_MS)
    await vi.advanceTimersByTimeAsync(1_000 + node.answerMs)
    expect(Math.min(...gaps(node.polls))).toBeGreaterThanOrEqual(1_000)
    expect(Math.max(...gaps(node.polls))).toBeLessThanOrEqual(1_000 + 2 * node.answerMs)
    expect(node.waits).toHaveLength(9)
  })

  it('keeps a configured pace faster than its own loop', async () => {
    follow(20)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(Math.max(...gaps(node.polls))).toBeLessThanOrEqual(20 + 2 * node.answerMs)
  })
})

it.each([
  ['price', async () => (await import('../../src/processor.ts')).processor],
  ['raw', async () => (await import('../../src/raw/processor.ts')).rawProcessor],
])('is how the %s processor follows the head', async (_, load) => {
  vi.useRealTimers()
  vi.stubEnv('RPC_URL', 'http://node')
  const processor = await load() as any
  vi.unstubAllEnvs()
  vi.useFakeTimers({ now: 1_000_000 })
  client = processor.getChainRpcClient()
  client.con = { connect: async () => {}, call: (request: Request) => node.call(request), close: () => {} }
  stopped = processor.getRpcDataSource().getFinalizedBlocks([{ range: { from: 1_000_000 }, request: {} }]).next().catch(() => {})
  await finalizeAfter(1_000)
  await finalizeAfter(BEAT_MS)
  await vi.advanceTimersByTimeAsync(USUAL_MS)
  expect(node.waits.at(-1)).toBeLessThanOrEqual(60)
  // One request for each poll, and one more only for a head not seen before (headerMemo.ts).
  expect(node.headers).toBe(3)
})

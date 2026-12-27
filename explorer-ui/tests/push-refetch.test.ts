import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { pushed, pushRefetch, unsentReads } from '../src/pushRefetch'
import { FILED_PUSH_KEYS, FINAL_PUSH_KEYS, LIVE_PUSH_KEYS } from '../src/live'

// A pushed head starts the newest read beside the running one, which is shown when it
// lands unless something newer landed first.

interface Request { head: number; signal: AbortSignal; land: () => Promise<void>; fail: () => Promise<void> }
const flush = () => vi.advanceTimersByTimeAsync(0)
let head: number
let requests: Request[]
let client: QueryClient
let shown: number[]
let close: () => void

beforeEach(async () => {
  vi.useFakeTimers()
  head = 0
  requests = []
  shown = []
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const observer = new QueryObserver<number>(client, {
    queryKey: ['blocks', 25],
    queryFn: pushed(({ signal }) => new Promise<number>((resolve, reject) => {
      const answer = head
      signal.addEventListener('abort', () => reject(signal.reason))
      requests.push({
        head: answer, signal,
        land: () => { resolve(answer); return flush() },
        fail: () => { reject(new Error('502')); return flush() },
      })
    })),
  })
  close = observer.subscribe(({ data }) => { if (data !== undefined && data !== shown.at(-1)) shown.push(data) })
  await flush()
  await requests[0]!.land()
  requests = []
  expect(shown).toEqual([0])
})
afterEach(() => {
  close()
  client.clear()
  vi.useRealTimers()
})

const push = () => { head++; pushRefetch(client, ['blocks']) }
const running = () => requests.filter(r => !r.signal.aborted).map(r => r.head)

describe('a pushed refetch', () => {
  it('shows the running read, then the newest one', async () => {
    push()
    push()
    expect(running()).toEqual([1, 2])
    await requests[0]!.land()
    expect(shown).toEqual([0, 1])
    expect(client.isFetching()).toBe(1)
    await requests[1]!.land()
    expect(shown).toEqual([0, 1, 2])
    expect(client.isFetching()).toBe(0)
  })

  it('never shows an older answer over a newer one', async () => {
    push()
    push()
    await requests[1]!.land()
    expect(requests[0]!.signal.aborted).toBe(true)
    // Its answer was already on the way.
    await requests[0]!.land()
    expect(shown).toEqual([0, 2])
    expect(client.getQueryData(['blocks', 25])).toBe(2)
  })

  it('runs at most two reads: the one left to finish and the newest', async () => {
    for (let i = 0; i < 5; i++) push()
    expect(running()).toEqual([1, 5])
    await requests[0]!.land()
    push()
    // The read left to finish has landed, so the running one takes its place.
    expect(running().slice(-2)).toEqual([5, 6])
    await requests[5]!.land()
    await requests[4]!.land()
    expect(shown).toEqual([0, 1, 6])
  })

  it('keeps moving when every read takes longer than the time between pushes', async () => {
    const READ_MS = 5_000
    const PUSH_MS = 2_000
    for (let t = 0; t < 60_000; t += PUSH_MS) {
      push()
      const mine = requests.at(-1)!
      setTimeout(() => void mine.land(), READ_MS)
      await vi.advanceTimersByTimeAsync(PUSH_MS)
      // Never further behind than a read and the pushes it spans, twice over.
      if (t > READ_MS) expect(head - shown.at(-1)!).toBeLessThanOrEqual(2 * Math.ceil(READ_MS / PUSH_MS))
    }
    expect(shown.length).toBeGreaterThan(10)
    expect([...shown].sort((a, b) => a - b)).toEqual(shown)
  })

  it('keeps the older answer when the newest read fails, and recovers on the next push', async () => {
    push()
    push()
    await requests[1]!.fail()
    await requests[0]!.land()
    expect(shown).toEqual([0, 1])
    push()
    await requests[2]!.land()
    expect(shown).toEqual([0, 1, 3])
  })

  it('replaces a read that was not sent yet, which would ask the same as the newer one', async () => {
    push()
    unsentReads.add(requests[0]!.signal)
    push()
    expect(running()).toEqual([2])
    // Sent, it is left to finish again.
    push()
    expect(running()).toEqual([2, 3])
  })

  it('stops both reads when the page closes', async () => {
    push()
    push()
    close()
    expect(running()).toEqual([])
    await requests[0]!.land()
    await requests[1]!.land()
    expect(client.getQueryData(['blocks', 25])).toBe(0)
  })

  it('replaces the running read for any refetch that is not a push', async () => {
    push()
    head++
    void client.invalidateQueries({ queryKey: ['blocks'] })
    expect(running()).toEqual([2])
  })
})

it('every read a head push or a moved mark refetches is wrapped', () => {
  const hooks = readFileSync(new URL('../src/hooks/useExplorerData.ts', import.meta.url), 'utf8')
  // A mark-driven list reads its newest page under newestStamp; a viewer's list names it twice.
  const markDriven = new Set(hooks.split('export function ').filter(h => h.includes('newestStamp(offset, markFeed)')).map(h => h.slice(0, h.indexOf('('))))
  expect(markDriven.size).toBe(6)
  expect(hooks.match(/queryFn: pushed\(/g)).toHaveLength(LIVE_PUSH_KEYS.length + FINAL_PUSH_KEYS.length + FILED_PUSH_KEYS.length + markDriven.size)
})

// While the stream is up such a read has no other source than the push, so a key no push
// names would leave its page standing still.
it('only a read that a push refetches lets the stream stop its polling', () => {
  const pushedKeys = new Set<string>([...LIVE_PUSH_KEYS, ...FINAL_PUSH_KEYS])
  const hooks = readFileSync(new URL('../src/hooks/useExplorerData.ts', import.meta.url), 'utf8')
    .split('export function ').filter(h => /useInterval\([^()]*, true\)/.test(h))
  expect(hooks).toHaveLength(pushedKeys.size)
  for (const hook of hooks) {
    const keys = [...hook.matchAll(/(?:queryKey: |key = |[?:] )\['([\w-]+)'/g)].map(m => m[1])
    expect(keys.length, hook.slice(0, hook.indexOf('('))).toBeGreaterThan(0)
    for (const key of keys) expect(pushedKeys, `${hook.slice(0, hook.indexOf('('))} reads '${key}'`).toContain(key)
  }
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { environmentManager, QueryClient, QueryClientProvider, QueryObserver, type QueryObserverOptions } from '@tanstack/react-query'
import { useAccountActivity, useAccountEvents, useAccountExtrinsics, useTagActivity, useTagEvents, useTagExtrinsics } from '../src/hooks/useExplorerData'
import { followMark, markFeedOf, markStamp, UNFINISHED_RECHECK_MS } from '../src/hooks/useActivityMark'

// The open list of an account or tag page follows the activity mark its detail
// carries: one read per move, and another shortly after every answer the api calls
// unfinished.

const ADDR = '1RHYMB7ZpUJozRkZPHZ1GJNg7G2ZUb7i4aZY7EEgfuL8kRG'
const FEED = markFeedOf({ kind: 'account', address: ADDR })
const MARK = 1_000
const OLD_ROW = { id: 'old', blockHeight: 990 }
const NEW_ROW = { id: 'new', blockHeight: MARK }

interface Page { rows: unknown[]; unfinished?: boolean; ms?: number }
const noop = () => undefined
let requests: string[]
let answer: (url: string) => Page
beforeEach(() => {
  vi.useFakeTimers()
  // react-query keeps no refetch interval where there is no window.
  environmentManager.setIsServer(() => false)
  requests = []
  answer = () => ({ rows: [] })
  // Answers with what stands when the request arrives, `ms` later.
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => new Promise((resolve, reject) => {
    requests.push(url)
    const { rows, unfinished, ms = 0 } = answer(url)
    const response = () => new Response(JSON.stringify(rows), { headers: unfinished ? { 'x-page-unfinished': '1' } : {} })
    if (!ms) return resolve(response())
    const timer = setTimeout(() => resolve(response()), ms)
    init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal!.reason) })
  }))
})
afterEach(() => {
  environmentManager.setIsServer(() => typeof window === 'undefined')
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
interface List { client: QueryClient; rows: () => unknown; close: () => void }
// The query a list hook builds, observed as a mounted page would.
function open(useList: () => unknown, client = newClient()): List {
  const Mounted = () => { useList(); return null }
  const before = new Set(client.getQueryCache().getAll())
  renderToStaticMarkup(<QueryClientProvider client={client}><Mounted /></QueryClientProvider>)
  const queries = client.getQueryCache().getAll()
  const query = queries.find(q => !before.has(q)) ?? queries[0]!
  const observer = new QueryObserver(client, query.options as QueryObserverOptions)
  const close = observer.subscribe(noop)
  return { client, rows: () => observer.getCurrentResult().data, close }
}
const openActivity = (client?: QueryClient, type = 'all') =>
  open(() => useAccountActivity(ADDR, type, 0, undefined, undefined, undefined, undefined, FEED), client)

// The api as a reader meets it. A moved mark supersedes the held snapshot of a type, which
// answers once more while the next one loads. A page is held from the end of its build: a
// finished one a minute under its mark, an unfinished one two seconds.
function api(mark: () => number, buildMs = 0): (url: string) => Page {
  const snapshots = new Map<string, number>()
  const pages = new Map<string, { doneAt: number; until: number; page: Page }>()
  return url => {
    const type = new URLSearchParams(url.split('?')[1]).get('type')!
    const key = `${type}:${mark()}`
    let held = pages.get(key)
    if (!held || held.until <= Date.now()) {
      const from = snapshots.get(type) ?? mark()
      snapshots.set(type, mark())
      const unfinished = from < mark()
      const doneAt = Date.now() + buildMs
      held = { doneAt, until: doneAt + (unfinished ? 2_000 : 60_000), page: { rows: from >= MARK ? [NEW_ROW, OLD_ROW] : [OLD_ROW], unfinished } }
      pages.set(key, held)
    }
    return { ...held.page, ms: Math.max(0, held.doneAt - Date.now()) }
  }
}

describe('following an activity mark', () => {
  it.each([0, 1_000, 6_000, 12_000, 30_000])('shows a new row with one more read when the page took %i ms to build from the older snapshot', async buildMs => {
    let mark = MARK - 300
    answer = api(() => mark, buildMs)
    const client = newClient()
    const follower = followMark(client, FEED)
    follower.see(mark)
    const list = openActivity(client)
    await vi.advanceTimersByTimeAsync(300_000)
    requests = []

    mark = MARK
    follower.see(MARK)
    await vi.advanceTimersByTimeAsync(2 * buildMs + UNFINISHED_RECHECK_MS)
    expect(list.rows()).toEqual([NEW_ROW, OLD_ROW])
    // Then it is quiet: no reads until the mark moves.
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(requests).toHaveLength(2)
    follower.stop()
    list.close()
  })

  it.each([5_000, 60_000, 71_000, 80_000, 600_000])('shows the row in a list reopened %i ms after the mark moved', async after => {
    let mark = MARK - 300
    answer = api(() => mark)
    const client = newClient()
    const follower = followMark(client, FEED)
    follower.see(mark)
    openActivity(client, 'xcm').close()
    const first = openActivity(client, 'xcm')
    await vi.advanceTimersByTimeAsync(20_000)
    first.close()

    mark = MARK
    follower.see(MARK)
    requests = []
    await vi.advanceTimersByTimeAsync(after)
    expect(requests).toHaveLength(0)
    const again = openActivity(client, 'xcm')
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(again.rows()).toEqual([NEW_ROW, OLD_ROW])
    expect(requests).toHaveLength(2)
    follower.stop()
    again.close()
  })

  it('asks again until an answer is finished', async () => {
    let left = 4
    answer = () => ({ rows: [OLD_ROW], unfinished: left-- > 0 })
    const client = newClient()
    const follower = followMark(client, FEED)
    follower.see(MARK)
    const list = openActivity(client)
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(requests).toHaveLength(5)
    follower.stop()
    list.close()
  })

  it('reads a list once on opening it, whatever the age of the mark', async () => {
    const client = newClient()
    const follower = followMark(client, FEED)
    follower.see(MARK)
    const list = openActivity(client)
    // The same mark on every later poll of the detail adds nothing.
    for (let i = 0; i < 20; i++) { await vi.advanceTimersByTimeAsync(15_000); follower.see(MARK) }
    expect(requests).toEqual([`/api/explorer/address/${ADDR}/activity?type=all&offset=0&limit=25&m=1000`])
    follower.see(MARK + 1)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(requests).toHaveLength(2)
    expect(requests[1]).toContain('&m=1001')
    follower.stop()
    expect(markStamp(FEED)).toBeUndefined()
    list.close()
  })

  it('stops asking when the page closes', async () => {
    answer = () => ({ rows: [OLD_ROW], unfinished: true })
    const list = openActivity()
    await vi.advanceTimersByTimeAsync(UNFINISHED_RECHECK_MS)
    expect(requests).toHaveLength(2)
    list.close()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(requests).toHaveLength(2)
  })

  it('keeps showing newer rows while the mark moves faster than a read is answered', async () => {
    let mark = MARK
    answer = () => ({ rows: [{ id: String(mark), blockHeight: mark }], ms: 16_000 })
    const client = newClient()
    const follower = followMark(client, FEED)
    follower.see(mark)
    const list = openActivity(client)
    await vi.advanceTimersByTimeAsync(16_000)
    const shown = () => (list.rows() as { blockHeight: number }[])[0]!.blockHeight
    for (let i = 0; i < 40; i++) {
      mark++
      follower.see(mark)
      await vi.advanceTimersByTimeAsync(15_000)
      if (i > 0) expect(mark - shown()).toBeLessThanOrEqual(1)
    }
    await vi.advanceTimersByTimeAsync(1_000)
    expect(shown()).toBe(mark)
    follower.stop()
    list.close()
  })

  const TAG_FEED = markFeedOf({ kind: 'tag', tagId: 'treasury' })
  it.each([
    ['account activity', FEED, (offset: number) => useAccountActivity(ADDR, 'all', offset, undefined, undefined, undefined, undefined, FEED)],
    ['account extrinsics', FEED, (offset: number) => useAccountExtrinsics(ADDR, offset, undefined, undefined, undefined, FEED)],
    ['account events', FEED, (offset: number) => useAccountEvents(ADDR, offset, undefined, undefined, undefined, FEED)],
    ['tag activity', TAG_FEED, (offset: number) => useTagActivity('treasury', 'all', offset, undefined, undefined, undefined, undefined, TAG_FEED)],
    ['tag extrinsics', TAG_FEED, (offset: number) => useTagExtrinsics('treasury', offset, undefined, undefined, undefined, TAG_FEED)],
    ['tag events', TAG_FEED, (offset: number) => useTagEvents('treasury', offset, undefined, undefined, undefined, TAG_FEED)],
  ])('stamps the newest page of %s and no deeper one', async (_name, feed, useList) => {
    const newest = open(() => useList(0))
    const deeper = open(() => useList(25))
    await vi.advanceTimersByTimeAsync(0)
    requests = []
    const follower = followMark(newest.client, feed)
    follower.see(MARK)
    void deeper.client.invalidateQueries({ predicate: q => q.meta?.markFeed === feed })
    await vi.advanceTimersByTimeAsync(0)
    expect(requests).toHaveLength(1)
    expect(requests[0]).toContain('&m=1000')
    follower.stop()
    newest.close()
    deeper.close()
  })
})

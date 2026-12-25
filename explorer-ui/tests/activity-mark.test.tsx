import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider, QueryObserver, type QueryObserverOptions } from '@tanstack/react-query'
import { useAccountActivity, useAccountEvents, useAccountExtrinsics, useTagActivity, useTagEvents, useTagExtrinsics } from '../src/hooks/useExplorerData'
import { followMark, markFeedOf, markStamp, MARK_RECHECK_MS, MARK_YOUNG_BLOCKS } from '../src/hooks/useActivityMark'

// The open list of an account or tag page follows the activity mark its detail
// carries. An answer can predate the mark it was asked for, so a move is followed by
// a bounded number of reads under URLs no earlier answer matches.

const ADDR = '1RHYMB7ZpUJozRkZPHZ1GJNg7G2ZUb7i4aZY7EEgfuL8kRG'
const FEED = markFeedOf({ kind: 'account', address: ADDR })
const MARK = 1_000
const OLD_ROW = { id: 'old', blockHeight: 990 }
const NEW_ROW = { id: 'new', blockHeight: MARK }

const noop = () => undefined
let requests: string[]
let answer: (url: string) => unknown
beforeEach(() => {
  vi.useFakeTimers()
  requests = []
  answer = () => []
  vi.stubGlobal('fetch', async (url: string) => {
    requests.push(url)
    return new Response(JSON.stringify(answer(url)))
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

// The query a list hook builds, observed as a mounted page would.
function open(useList: () => unknown): { client: QueryClient; rows: () => unknown; close: () => void } {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const List = () => { useList(); return null }
  renderToStaticMarkup(<QueryClientProvider client={client}><List /></QueryClientProvider>)
  const [query] = client.getQueryCache().getAll()
  const observer = new QueryObserver(client, query.options as QueryObserverOptions)
  const unsubscribe = observer.subscribe(noop)
  return { client, rows: () => observer.getCurrentResult().data, close: () => { unsubscribe(); client.clear() } }
}

describe('following an activity mark', () => {
  it('shows a row the first read after the mark lacked, though the mark never moves again', async () => {
    // The api answers from the page it built before the row for a minute after the
    // move, and a URL already answered keeps its answer for 8 s in front of the api.
    let landedAt = Infinity
    const edge = new Map<string, { at: number; body: unknown }>()
    answer = url => {
      const held = edge.get(url)
      if (held && Date.now() - held.at < 8_000) return held.body
      const body = Date.now() - landedAt >= 60_000 ? [NEW_ROW, OLD_ROW] : [OLD_ROW]
      edge.set(url, { at: Date.now(), body })
      return body
    }
    const list = open(() => useAccountActivity(ADDR, 'all', 0, undefined, undefined, undefined, undefined, FEED))
    const follower = followMark(list.client, FEED, () => MARK)
    await vi.advanceTimersByTimeAsync(0)
    follower.see(MARK - 500)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(requests).toHaveLength(1)

    landedAt = Date.now()
    follower.see(MARK)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(requests).toHaveLength(2)
    expect(list.rows()).toEqual([OLD_ROW])
    await vi.advanceTimersByTimeAsync(MARK_RECHECK_MS[MARK_RECHECK_MS.length - 1])
    expect(list.rows()).toEqual([NEW_ROW, OLD_ROW])

    // Then it is quiet: no reads until the mark moves.
    const settled = requests.length
    expect(settled).toBe(2 + MARK_RECHECK_MS.length)
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(requests).toHaveLength(settled)
    follower.stop()
    list.close()
  })

  it('reads each mark under a fixed, small set of URLs and leaves the plain one as it was', async () => {
    const list = open(() => useAccountActivity(ADDR, 'all', 0, undefined, undefined, undefined, undefined, FEED))
    await vi.advanceTimersByTimeAsync(0)
    const plain = `/api/explorer/address/${ADDR}/activity?type=all&offset=0&limit=25`
    expect(requests).toEqual([plain])
    const follower = followMark(list.client, FEED, () => MARK)
    follower.see(MARK)
    // The same mark on every later poll of the detail adds nothing.
    for (let i = 0; i < 20; i++) { await vi.advanceTimersByTimeAsync(15_000); follower.see(MARK) }
    expect(requests).toEqual([plain, `${plain}&m=1000`, `${plain}&m=1000.1`, `${plain}&m=1000.2`])
    follower.stop()
    expect(markStamp(FEED)).toBeUndefined()
    list.close()
  })

  it('follows the first mark it sees only when that mark is young, or the head is unknown', async () => {
    const reads = async (mark: number, head: number): Promise<number> => {
      requests = []
      const list = open(() => useAccountActivity(ADDR, 'all', 0, undefined, undefined, undefined, undefined, FEED))
      const follower = followMark(list.client, FEED, () => head)
      await vi.advanceTimersByTimeAsync(0)
      follower.see(mark)
      await vi.advanceTimersByTimeAsync(300_000)
      follower.stop()
      list.close()
      return requests.length
    }
    expect(await reads(MARK, MARK + MARK_YOUNG_BLOCKS + 1)).toBe(1)
    expect(await reads(MARK, MARK + MARK_YOUNG_BLOCKS)).toBe(2 + MARK_RECHECK_MS.length)
    expect(await reads(MARK, 0)).toBe(2 + MARK_RECHECK_MS.length)
  })

  it('starts over on a newer mark and stops with the page', async () => {
    const list = open(() => useAccountActivity(ADDR, 'all', 0, undefined, undefined, undefined, undefined, FEED))
    const follower = followMark(list.client, FEED, () => MARK)
    await vi.advanceTimersByTimeAsync(0)
    follower.see(MARK)
    await vi.advanceTimersByTimeAsync(MARK_RECHECK_MS[0] - 1)
    follower.see(MARK + 1)
    await vi.advanceTimersByTimeAsync(MARK_RECHECK_MS[0])
    expect(requests.map(u => new URLSearchParams(u.split('?')[1]).get('m'))).toEqual([null, '1000', '1001', '1001.1'])
    follower.stop()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(requests).toHaveLength(4)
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
    const followers = [newest, deeper].map(l => followMark(l.client, feed, () => MARK))
    await vi.advanceTimersByTimeAsync(0)
    requests = []
    followers.forEach(f => f.see(MARK))
    await vi.advanceTimersByTimeAsync(0)
    expect(requests).toHaveLength(1)
    expect(requests[0]).toContain('&m=1000')
    followers.forEach(f => f.stop())
    newest.close()
    deeper.close()
  })
})

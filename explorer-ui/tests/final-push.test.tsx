import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { HeadPush } from '../src/live'

// One asset's and one pool's activity refetch when the FINALIZED head moves, and name
// that head in their URL; without a stream they poll.

type Listener = (event: { data?: string }) => void
class FakeEventSource {
  static last: FakeEventSource
  listeners = new Map<string, Listener[]>()
  constructor() { FakeEventSource.last = this }
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }
  close() { this.listeners.clear() }
  emit(type: string, data?: object) {
    for (const listener of this.listeners.get(type) ?? []) listener({ data: JSON.stringify(data) })
  }
}
const frame = (head: number, best: number, pool = 1, price = 7) => FakeEventSource.last.emit('head', { head, best, pool, price })
const noop = () => undefined
let urls: string[]

beforeEach(() => {
  vi.resetModules()
  vi.useFakeTimers()
  urls = []
  vi.stubGlobal('EventSource', FakeEventSource)
  vi.stubGlobal('fetch', async (url: string) => { urls.push(url); return new Response('[]') })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('finalized-head pushes', () => {
  it('say so only when the finalized head moved', async () => {
    const live = await import('../src/live')
    const pushes: HeadPush[] = []
    live.subscribeHead(push => pushes.push(push))
    frame(100, 104)
    frame(100, 105)
    frame(100, 105, 2)
    frame(100, 105, 2, 8)
    frame(101, 105, 2, 8)
    expect(pushes.map(p => !!p.finalized)).toEqual([true, false, false, false, true])
    expect(live.finalHeadTag()).toBe('101')
    FakeEventSource.last.emit('error')
    expect(live.finalHeadTag()).toBe('')
  })

  it('keep a finalized move seen while the tab was hidden', async () => {
    const doc = Object.assign(new EventTarget(), { hidden: false })
    vi.stubGlobal('document', doc)
    const live = await import('../src/live')
    const pushes: HeadPush[] = []
    live.subscribeHead(push => pushes.push(push))
    frame(100, 104)
    doc.hidden = true
    frame(101, 105)
    frame(101, 106)
    expect(pushes).toHaveLength(1)
    doc.hidden = false
    doc.dispatchEvent(new Event('visibilitychange'))
    expect(pushes[1]).toEqual({ head: 106, poolOnly: false, prices: false, feedsIdle: false, finalized: true, filed: true })
  })

  it('merge what every deferred push moved, and "only" when all of them say so', async () => {
    const { mergePushes } = await import('../src/live')
    const pool: HeadPush = { head: 1, poolOnly: true }
    const price: HeadPush = { head: 1, poolOnly: false, prices: true, feedsIdle: true }
    const best: HeadPush = { head: 2, poolOnly: false, prices: false, finalized: false }
    expect(mergePushes(pool, pool)).toMatchObject({ poolOnly: true, prices: false, feedsIdle: false })
    expect(mergePushes(price, price)).toMatchObject({ poolOnly: false, prices: true, feedsIdle: true })
    for (const [a, b] of [[pool, price], [price, pool]]) expect(mergePushes(a, b)).toMatchObject({ poolOnly: true, prices: true, feedsIdle: false })
    expect(mergePushes(mergePushes(price, price), pool)).toMatchObject({ poolOnly: true, prices: true, feedsIdle: false })
    expect(mergePushes(price, best)).toMatchObject({ head: 2, poolOnly: false, prices: true, feedsIdle: false, finalized: false })
  })
})

// An account's and a tag's detail follow the block whose swaps are filed, not the block.
describe('filed-head pushes', () => {
  const at = (head: number, filed: number | undefined, price = 7, best = 109) => FakeEventSource.last.emit('head', { head, best, pool: 1, price, filed })
  // The detail reads each frame causes, as the page makes them.
  async function page() {
    const live = await import('../src/live')
    const { api } = await import('../src/api/explorer')
    const reads = async (frames: () => void): Promise<string[]> => {
      const from = urls.length
      frames()
      await vi.advanceTimersByTimeAsync(0)
      return urls.slice(from)
    }
    live.subscribeHead(push => {
      const keys = live.pushedKeys(push)
      if (keys.includes('address')) void api.address('15abc')
      if (keys.includes('tag')) void api.tag('t1')
    })
    return { live, reads }
  }
  const account = (price: number, filed: number) => `/api/explorer/address/15abc?pg=${price}&h=${filed}`
  const tag = (filed: number) => `/api/explorer/tag/t1?h=${filed}`

  it('read once per filed block, whichever side of it the price moves on', async () => {
    const { reads } = await page()
    expect(await reads(() => at(100, 100))).toEqual([account(7, 100), tag(100)])
    // The price runs ahead of the block, whose own frame has nothing for them yet.
    expect(await reads(() => at(100, 100, 8))).toEqual([account(8, 100)])
    expect(await reads(() => at(101, 100, 8))).toEqual([])
    expect(await reads(() => at(101, 101, 8))).toEqual([account(8, 101), tag(101)])
    // The price follows it.
    expect(await reads(() => at(102, 101, 8))).toEqual([])
    expect(await reads(() => at(102, 102, 8))).toEqual([account(8, 102), tag(102)])
    expect(await reads(() => at(102, 102, 9))).toEqual([account(9, 102)])
    // All of it in one frame.
    expect(await reads(() => at(103, 103, 10))).toEqual([account(10, 103), tag(103)])
    // Neither an unfinalized block nor a repeated frame has anything for them.
    expect(await reads(() => { at(103, 103, 10, 110); at(103, 103, 10, 110) })).toEqual([])
  })

  it('read once on becoming visible, for all that moved meanwhile', async () => {
    const doc = Object.assign(new EventTarget(), { hidden: false })
    vi.stubGlobal('document', doc)
    const { reads } = await page()
    await reads(() => at(100, 100))
    doc.hidden = true
    expect(await reads(() => { at(100, 100, 8); at(101, 100, 8); at(101, 101, 8); at(102, 102, 9) })).toEqual([])
    doc.hidden = false
    expect(await reads(() => doc.dispatchEvent(new Event('visibilitychange')))).toEqual([account(9, 102), tag(102)])
  })

  it('read after a reconnect only when a block was filed meanwhile', async () => {
    const { reads } = await page()
    await reads(() => at(100, 100))
    const reconnect = async (filed: number) => {
      FakeEventSource.last.emit('error')
      await vi.advanceTimersByTimeAsync(10_000)
      return reads(() => at(Math.max(100, filed), filed))
    }
    expect(await reconnect(100)).toEqual([])
    // A restarted api that has not filed anything yet names no block.
    expect(await reconnect(0)).toEqual([])
    expect(await reconnect(103)).toEqual([account(7, 103), tag(103)])
  })

  it('follow the finalized head of an api that does not say what is filed', async () => {
    const { reads } = await page()
    expect(await reads(() => at(100, undefined))).toEqual([account(7, 100), tag(100)])
    expect(await reads(() => at(100, undefined, 7, 110))).toEqual([])
    expect(await reads(() => at(101, undefined, 7, 110))).toEqual([account(7, 101), tag(101)])
  })
})

describe('an asset\'s and a pool\'s activity', () => {
  it('stop polling while the stream runs and poll when it is down', async () => {
    const live = await import('../src/live')
    const { useAssetActivity, usePoolActivity } = await import('../src/hooks/useExplorerData')
    const intervals = (streaming: boolean) => {
      const spy = vi.spyOn(live, 'useHeadStream').mockReturnValue(streaming)
      const client = new QueryClient()
      const Page = () => { useAssetActivity(5); useAssetActivity(5, 'all', 40); usePoolActivity(110, 12); return null }
      renderToStaticMarkup(<QueryClientProvider client={client}><Page /></QueryClientProvider>)
      spy.mockRestore()
      return client.getQueryCache().getAll().map(q => [q.queryKey[0], (q.options as { refetchInterval?: unknown }).refetchInterval])
    }
    expect(intervals(false)).toEqual([['asset-activity', live.LIVE_MS], ['asset-activity', false], ['pool-activity', live.LIVE_MS]])
    expect(intervals(true)).toEqual([['asset-activity', false], ['asset-activity', false], ['pool-activity', false]])
  })

  it('name the finalized head on a newest page, and nothing without a stream or on a deeper page', async () => {
    const live = await import('../src/live')
    const { api } = await import('../src/api/explorer')
    const read = async () => {
      urls = []
      await api.assetActivity(5)
      await api.assetActivity(5, 'all', 40)
      await api.poolActivity(110, 12)
      return urls.map(u => new URLSearchParams(u.split('?')[1]).get('h'))
    }
    expect(await read()).toEqual([null, null, null])
    const stop = live.subscribeHead(noop)
    frame(100, 104)
    expect(await read()).toEqual(['100', null, '100'])
    stop()
    expect(await read()).toEqual([null, null, null])
  })
})

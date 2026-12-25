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
    expect(pushes[1]).toEqual({ head: 106, poolOnly: false, prices: false, pricesOnly: false, finalized: true })
  })

  it('merge what every deferred push moved, and "only" when all of them say so', async () => {
    const { mergePushes } = await import('../src/live')
    const pool: HeadPush = { head: 1, poolOnly: true }
    const price: HeadPush = { head: 1, poolOnly: false, prices: true, pricesOnly: true }
    const best: HeadPush = { head: 2, poolOnly: false, prices: false, finalized: false }
    expect(mergePushes(pool, pool)).toMatchObject({ poolOnly: true, prices: false, pricesOnly: false })
    expect(mergePushes(price, price)).toMatchObject({ poolOnly: false, prices: true, pricesOnly: true })
    for (const [a, b] of [[pool, price], [price, pool]]) expect(mergePushes(a, b)).toMatchObject({ poolOnly: true, prices: true, pricesOnly: false })
    expect(mergePushes(mergePushes(price, price), pool)).toMatchObject({ poolOnly: true, prices: true, pricesOnly: false })
    expect(mergePushes(price, best)).toMatchObject({ head: 2, poolOnly: false, prices: true, pricesOnly: false, finalized: false })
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

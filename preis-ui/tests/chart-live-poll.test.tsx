import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, type ComponentProps } from 'react'
import { renderToString } from 'react-dom/server'
import type { ApiCandle } from '../src/types'

// The chart's live requests: which pushes cause one, and that none is lost or answered
// from a cache. The component is rendered without a DOM and its effects are run by
// hand, so it has no canvas; the requests do not need one.
const effects: Array<() => void | (() => void)> = []
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useEffect: (effect: () => void | (() => void)) => { effects.push(effect) },
}))

class FakeEventSource {
  static last: FakeEventSource
  listeners: Array<(event: { data: string }) => void> = []
  constructor() { FakeEventSource.last = this }
  addEventListener(type: string, listener: (event: { data: string }) => void) { if (type === 'head') this.listeners.push(listener) }
  close() {}
}

const candle = (priceSource?: ApiCandle['priceSource']): ApiCandle => ({
  intervalStart: 1_800_000_000, open: 1, high: 1, low: 1, close: 1, volumeBuy: 0, volumeSell: 0, volumeTotal: 0, ...(priceSource ? { priceSource } : {}),
})
const requests: Array<{ cache?: string; answer: () => Promise<void> }> = []
let cleanups: Array<() => void> = []

beforeEach(() => {
  vi.resetModules()
  effects.length = 0
  requests.length = 0
  vi.stubGlobal('EventSource', FakeEventSource)
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, documentElement: { getAttribute: () => null } }))
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }))
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    innerWidth: 1_280, setTimeout, clearTimeout, setInterval, clearInterval, requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
  }))
})
afterEach(() => {
  for (const cleanup of cleanups) cleanup()
  cleanups = []
  vi.unstubAllGlobals()
})

/** A mounted chart with its first request still running, and pushes of [price head, raw head]. */
async function chart(props: Partial<ComponentProps<typeof import('../src/components/Chart').default>>, last: ApiCandle) {
  vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => new Promise<Response>(resolve => {
    requests.push({
      cache: init?.cache,
      answer: async () => {
        resolve({ ok: true, json: async () => [last] } as Response)
        await new Promise(r => setTimeout(r, 0))
      },
    })
  }))
  const { default: Chart } = await import('../src/components/Chart')
  renderToString(createElement(Chart, { baseId: 5, quoteId: 0, interval: '5min', base: 'DOT', theme: 'dark', ...props }))
  cleanups = effects.splice(0).map(effect => effect()).filter(cleanup => typeof cleanup === 'function')
  const push = (price: number, raw: number) => {
    for (const listener of FakeEventSource.last.listeners) listener({ data: JSON.stringify({ head: raw, main: price }) })
    return requests.length
  }
  return { push }
}

describe('the chart\'s live requests', () => {
  it('ask a cross pair again for its raw block, past the browser cache', async () => {
    const { push } = await chart({ showVolumeSource: true }, candle('usd-ratio'))
    await requests[0]!.answer()
    expect(push(103, 100)).toBe(2)
    await requests[1]!.answer()
    expect(push(103, 103)).toBe(3)
    expect(requests.map(r => r.cache)).toEqual([undefined, 'no-store', 'no-store'])
  })

  it('wait for the raw block on a route-priced pair', async () => {
    const { push } = await chart({ showVolumeSource: true }, candle('route'))
    await requests[0]!.answer()
    expect([push(103, 100), push(103, 103)]).toEqual([1, 2])
  })

  it('follow the price head alone on a dollar pair', async () => {
    const { push } = await chart({ quoteId: 10 }, candle())
    await requests[0]!.answer()
    expect(push(103, 100)).toBe(2)
    await requests[1]!.answer()
    expect(push(103, 103)).toBe(2)
  })

  it('ask once more, once, for pushes that landed while a request ran', async () => {
    const { push } = await chart({ quoteId: 10 }, candle())
    // During the first request…
    expect([push(103, 103), push(106, 106)]).toEqual([1, 1])
    await requests[0]!.answer()
    expect(requests).toHaveLength(2)
    // …and during a live one.
    push(109, 109)
    await requests[1]!.answer()
    expect(requests).toHaveLength(3)
    await requests[2]!.answer()
    expect(requests).toHaveLength(3)
  })
})

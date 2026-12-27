import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { renderToString } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { mockSync } from './fixtures/mockApi'
import type { IntentOrderDetail, PairChart } from '../src/types'

// The intent page's chart follows the pushed heads, under a URL that names them. The
// component is rendered without a DOM and its effects are run by hand.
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
const push = (price: number, raw: number) => {
  for (const listener of FakeEventSource.last.listeners) listener({ data: JSON.stringify({ head: raw, main: price, best: raw + 9, pool: 1, price }) })
}

let cleanups: Array<() => void> = []
beforeEach(() => {
  vi.resetModules()
  effects.length = 0
  vi.stubGlobal('EventSource', FakeEventSource)
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }))
})
afterEach(() => {
  for (const cleanup of cleanups) cleanup()
  cleanups = []
  vi.unstubAllGlobals()
})

it('refetches the chart on screen when the raw head reaches the price head', async () => {
  const live = await import('../src/live')
  const { IntentPriceChart } = await import('../src/components/IntentPriceChart')
  cleanups.push(live.subscribeHead(() => {}))
  push(100, 100)
  const client = new QueryClient()
  const chart = { baseSeries: 5, quoteSeries: 0, interval: '1h', candles: [{ t: 1, o: 1, h: 1, l: 1, c: 1, priceSource: 'route' }] } satisfies PairChart
  client.setQueryDefaults(['pair-chart'], { initialData: chart })
  const refetch = vi.spyOn(client, 'invalidateQueries')
  const data = mockSync<IntentOrderDetail>('/explorer/intent/18446744073709551616?offset=0&limit=25')!
  renderToString(<QueryClientProvider client={client}><IntentPriceChart data={data} /></QueryClientProvider>)
  cleanups.push(...effects.splice(0).map(effect => effect()).filter(cleanup => typeof cleanup === 'function'))
  refetch.mockClear()
  push(103, 100)
  expect(refetch).not.toHaveBeenCalled()
  push(103, 103)
  expect(refetch.mock.calls.map(([filters]) => filters)).toEqual([{ queryKey: ['pair-chart'], refetchType: 'active' }])
})

it('names the price generation and the finalized head in its URL', async () => {
  const urls: string[] = []
  vi.stubGlobal('fetch', async (url: string) => { urls.push(url); return new Response('{}') })
  const live = await import('../src/live')
  const { api } = await import('../src/api/explorer')
  cleanups.push(live.subscribeHead(() => {}))
  push(103, 102)
  await api.pairChart(5, 0, '1h', 24)
  expect(urls).toEqual(['/api/explorer/pair-chart?base=5&quote=0&interval=1h&count=24&pg=103&h=102'])
})

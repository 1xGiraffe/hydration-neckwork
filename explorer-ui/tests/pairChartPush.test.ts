import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PairChart } from '../src/types'

// The pair chart is priced from both pipelines. A block is worth one request once both
// have written it, and never waits longer than the next price push.

type Listener = (event: { data?: string }) => void
class FakeEventSource {
  static last: FakeEventSource
  listeners: Array<[string, Listener]> = []
  constructor() { FakeEventSource.last = this }
  addEventListener(type: string, listener: Listener) { this.listeners.push([type, listener]) }
  close() {}
  emit(data: object) { for (const [type, listener] of this.listeners) if (type === 'head') listener({ data: JSON.stringify(data) }) }
}

const doc = Object.assign(new EventTarget(), { hidden: false })
const chart = (priceSource: string) => ({ candles: [{ t: 0, o: 1, h: 1, l: 1, c: 1, priceSource }] }) as unknown as PairChart
let stops: Array<() => void> = []

beforeEach(() => {
  vi.resetModules()
  doc.hidden = false
  vi.stubGlobal('document', doc)
  vi.stubGlobal('EventSource', FakeEventSource)
})
afterEach(() => {
  for (const stop of stops) stop()
  stops = []
  vi.unstubAllGlobals()
})

/** A page whose chart starts at block 100; returns how many refetches each later step causes. */
async function page(shown: () => PairChart | undefined) {
  const live = await import('../src/live')
  const { followPairHeads } = await import('../src/pairChartPush')
  stops.push(live.subscribeHead(() => {}))
  const push = (price: number, raw: number, generation = price) => FakeEventSource.last.emit({ head: raw, main: price, best: raw + 9, pool: 1, price: generation })
  push(100, 100)
  const urlTags: string[] = []
  let asked = 0
  const step = (act: () => void) => { const before = asked; act(); return asked - before }
  let landed!: () => void
  const mounted = step(() => {
    const following = followPairHeads(shown, () => { asked++; urlTags.push(`${live.priceHeadTag()}/${live.finalHeadTag()}`) })
    stops.push(following.stop)
    landed = following.landed
  })
  return { step, landed: () => step(landed), urlTags, mounted, at: (price: number, raw: number, generation?: number) => step(() => push(price, raw, generation)) }
}

describe('pair chart pushes', () => {
  it.each(['route', 'usd-ratio'])('ask once when both heads arrive together, or the raw one first (%s)', async source => {
    const { at } = await page(() => chart(source))
    expect(at(103, 103)).toBe(1)
    expect([at(103, 106), at(106, 106)]).toEqual([0, 1])
  })

  it('hold a route-priced chart back until the raw head is there, and carry its tag', async () => {
    const { at, urlTags } = await page(() => chart('route'))
    urlTags.length = 0
    expect([at(103, 100), at(103, 102), at(103, 103), at(103, 104)]).toEqual([0, 0, 1, 0])
    expect(urlTags).toEqual(['103/103'])
  })

  it('show any other pair its price at once, then its volume, under two URLs', async () => {
    const { at, urlTags } = await page(() => chart('usd-ratio'))
    urlTags.length = 0
    expect([at(103, 100), at(103, 103)]).toEqual([1, 1])
    expect(urlTags).toEqual(['103/100', '103/103'])
  })

  it('ask once for a block that moved no price, and again for a price that moved late', async () => {
    const { at } = await page(() => chart('usd-ratio'))
    expect([at(103, 100, 100), at(103, 103, 100)]).toEqual([0, 1])
    expect([at(106, 106, 100), at(106, 106, 106)]).toEqual([1, 1])
  })

  it('stop waiting for a raw head that is still short at the next price push', async () => {
    const { at } = await page(() => chart('route'))
    expect([at(103, 100), at(106, 100), at(106, 106)]).toEqual([0, 1, 1])
  })

  it('leave a first read alone, and refresh candles older than the first frame seen', async () => {
    expect((await page(() => undefined)).mounted).toBe(0)
    expect((await page(() => chart('route'))).mounted).toBe(1)
  })

  it('ask again when a first read ends that a push landed in, and only then', async () => {
    let data: PairChart | undefined
    const { at, landed } = await page(() => data)
    data = chart('route')
    expect(landed()).toBe(0)
    data = undefined
    at(103, 103)
    data = chart('route')
    expect([landed(), landed()]).toEqual([1, 0])
  })

  it('ask a hidden tab for nothing until it is shown, then once', async () => {
    const { at, step } = await page(() => chart('route'))
    doc.hidden = true
    expect([at(103, 103), at(106, 106)]).toEqual([0, 0])
    const show = () => { doc.hidden = false; doc.dispatchEvent(new Event('visibilitychange')) }
    expect([step(show), step(show)]).toEqual([1, 0])
  })
})

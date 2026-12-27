import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// EventSource closes for good on an answer that is not a 200, so live.ts reopens
// the stream itself after every error (the explorer's client does the
// same, explorer-ui/tests/liveReconnect.test.ts).

type Listener = (event: { data?: string }) => void
class FakeEventSource {
  static all: FakeEventSource[] = []
  listeners = new Map<string, Listener[]>()
  closed = false
  constructor(public url: string) { FakeEventSource.all.push(this) }
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }
  close() { this.closed = true }
  emit(type: string, data?: string) {
    for (const listener of this.listeners.get(type) ?? []) listener({ data })
  }
}
const streams = () => FakeEventSource.all
const frame = (head: number) => JSON.stringify({ head: head + 1, main: head })

async function connected(onHead: (head: number) => void = () => {}) {
  const live = await import('../src/live')
  const stop = live.subscribeHead(onHead)
  return { live, stop }
}

beforeEach(() => {
  vi.resetModules()
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(1)
  FakeEventSource.all = []
  vi.stubGlobal('EventSource', FakeEventSource)
  vi.stubGlobal('window', globalThis)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('head stream reconnect', () => {
  it('reopens after an error and dispatches the head it missed', async () => {
    const heads: number[] = []
    const { live } = await connected(head => heads.push(head))
    streams()[0]!.emit('head', frame(100))
    expect(live.headStreamHealthy()).toBe(true)

    streams()[0]!.emit('error')
    expect(streams()[0]!.closed).toBe(true)
    expect(live.headStreamHealthy()).toBe(false)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(streams()).toHaveLength(2)
    streams()[1]!.emit('head', frame(104))
    expect(heads).toEqual([100, 104])
  })

  it('is healthy from the first frame, not from an open socket', async () => {
    const { live } = await connected()
    streams()[0]!.emit('head', frame(100))
    streams()[0]!.emit('error')
    await vi.advanceTimersByTimeAsync(2_000)
    streams()[1]!.emit('open')
    expect(live.headStreamHealthy()).toBe(false)
    streams()[1]!.emit('head', frame(100))
    expect(live.headStreamHealthy()).toBe(true)
  })

  it('backs off while no frame arrives, and starts over after one', async () => {
    await connected()
    for (const [i, wait] of [2_000, 4_000, 8_000, 10_000, 10_000].entries()) {
      streams()[i]!.emit('error')
      await vi.advanceTimersByTimeAsync(wait - 1)
      expect(streams()).toHaveLength(i + 1)
      await vi.advanceTimersByTimeAsync(1)
      expect(streams()).toHaveLength(i + 2)
    }
    streams()[5]!.emit('head', frame(100))
    streams()[5]!.emit('error')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(streams()).toHaveLength(7)
  })

  it('spreads the retries of tabs that lost the stream together', async () => {
    const { live } = await connected()
    expect([live.reconnectDelayMs(0, 0), live.reconnectDelayMs(0, 1)]).toEqual([1_000, 2_000])
    expect([live.reconnectDelayMs(9, 0), live.reconnectDelayMs(9, 1)]).toEqual([5_000, 10_000])
  })

  it('stops retrying once nobody listens', async () => {
    const { stop } = await connected()
    streams()[0]!.emit('error')
    stop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(streams()).toHaveLength(1)
  })

  it('reconnects in a hidden tab but holds the missed head until it is shown', async () => {
    const doc = Object.assign(new EventTarget(), { hidden: false })
    vi.stubGlobal('document', doc)
    const heads: number[] = []
    await connected(head => heads.push(head))
    streams()[0]!.emit('head', frame(100))
    doc.hidden = true
    streams()[0]!.emit('error')
    await vi.advanceTimersByTimeAsync(2_000)
    streams()[1]!.emit('head', frame(104))
    expect(heads).toEqual([100])
    doc.hidden = false
    doc.dispatchEvent(new Event('visibilitychange'))
    expect(heads).toEqual([100, 104])
  })

  it('tells a cross pair about a raw head on its own, and a dollar pair only about prices', async () => {
    const heads: number[] = []
    const { live } = await connected(head => heads.push(head))
    let refetches = 0
    live.subscribeCrossPair(() => { refetches++ }, () => true)
    const both = (price: number, raw: number) => streams()[0]!.emit('head', JSON.stringify({ head: raw, main: price }))
    both(100, 100)
    both(103, 100)
    expect([heads, refetches]).toEqual([[100, 103], 1])
    both(103, 103)
    expect([heads, refetches]).toEqual([[100, 103], 2])
  })

  it('refetches a cross pair once when shown, for a block completed while it was hidden', async () => {
    const doc = Object.assign(new EventTarget(), { hidden: false })
    vi.stubGlobal('document', doc)
    const { live } = await connected()
    let refetches = 0
    live.subscribeCrossPair(() => { refetches++ }, () => true)
    const at = (price: number, raw: number) => { streams()[0]!.emit('head', JSON.stringify({ head: raw, main: price })); return refetches }
    const show = () => { doc.hidden = false; doc.dispatchEvent(new Event('visibilitychange')); return refetches }
    expect(at(100, 100)).toBe(1)
    doc.hidden = true
    // Several blocks, the newest of which the raw pipeline has not reached.
    expect([at(103, 103), at(106, 106), at(109, 106)]).toEqual([1, 1, 1])
    expect(show()).toBe(2)
    expect(at(109, 109)).toBe(3)
    // Hidden over a push that is still waiting for its raw block: nothing new to show.
    doc.hidden = true
    at(112, 109)
    expect(show()).toBe(3)
  })
})

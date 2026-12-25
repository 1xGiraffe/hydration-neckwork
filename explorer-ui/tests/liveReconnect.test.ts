import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// EventSource closes for good on an answer that is not a 200, so live.ts reopens
// the stream itself after every error (the Preis client does the same,
// preis-ui/tests/liveReconnect.test.ts).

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
const frame = (head: number) => JSON.stringify({ head, best: head, pool: 1, price: 7 })

async function connected(onHead: (push: { head: number }) => void = () => {}) {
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
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('head stream reconnect', () => {
  it('reopens after an error and dispatches the head it missed', async () => {
    const heads: number[] = []
    const { live } = await connected(push => heads.push(push.head))
    streams()[0]!.emit('head', frame(100))
    expect(live.liveHeadTag()).not.toBe('')

    streams()[0]!.emit('error')
    expect(streams()[0]!.closed).toBe(true)
    expect(live.liveHeadTag()).toBe('')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(streams()).toHaveLength(2)
    // Nothing waits on a reconnect: the page is polling meanwhile.
    expect(live.headTagWait()).toBeNull()
    streams()[1]!.emit('head', frame(104))
    expect(heads).toEqual([100, 104])
  })

  it('is healthy from the first frame, not from an open socket', async () => {
    const { live } = await connected()
    streams()[0]!.emit('head', frame(100))
    streams()[0]!.emit('error')
    await vi.advanceTimersByTimeAsync(2_000)
    streams()[1]!.emit('open')
    expect(live.liveHeadTag()).toBe('')
    streams()[1]!.emit('head', frame(100))
    expect(live.liveHeadTag()).not.toBe('')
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
    await connected(push => heads.push(push.head))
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
})

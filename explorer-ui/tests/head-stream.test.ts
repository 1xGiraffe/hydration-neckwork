import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHeadStream, reconnectDelayMs, reopenAfterMs, SILENCE_LIMIT_MS } from '../src/headStream'

// The stream's life in one tab, on a fake clock: a stream that delivers nothing must
// hand the page back to polling, whether the connection died or the chain stands still.

type Listener = (event: { data?: string }) => void
class FakeEventSource {
  static all: FakeEventSource[] = []
  /** The most streams that were ever open at once. */
  static peak = 0
  listeners = new Map<string, Listener[]>()
  closed = false
  constructor(public url: string) {
    FakeEventSource.all.push(this)
    FakeEventSource.peak = Math.max(FakeEventSource.peak, FakeEventSource.all.filter(s => !s.closed).length)
  }
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }
  close() { this.closed = true }
  emit(type: string, data?: string) {
    for (const listener of this.listeners.get(type) ?? []) listener({ data })
  }
}
const streams = () => FakeEventSource.all
const newest = () => streams().at(-1)!
const frame = (data = 'x') => newest().emit('head', data)

let doc: EventTarget & { hidden: boolean }
let win: EventTarget
let log: string[]
const show = (visible: boolean) => { doc.hidden = !visible; doc.dispatchEvent(new Event('visibilitychange')) }
const online = () => win.dispatchEvent(new Event('online'))
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
/** Time goes by while no timer of the page runs. */
const sleep = (ms: number) => vi.setSystemTime(Date.now() + ms)

function started() {
  const stream = createHeadStream('/live', {
    onFrame: data => log.push(`frame ${data}`),
    onHealth: healthy => log.push(healthy ? 'healthy' : 'polling'),
    onAwaited: () => log.push('awaited'),
    onLost: () => log.push('lost'),
    onShown: missed => log.push(missed ? 'shown, missed' : 'shown'),
  })
  stream.start()
  return stream
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(1)
  FakeEventSource.all = []
  FakeEventSource.peak = 0
  log = []
  doc = Object.assign(new EventTarget(), { hidden: false })
  win = new EventTarget()
  vi.stubGlobal('EventSource', FakeEventSource)
  vi.stubGlobal('document', doc)
  vi.stubGlobal('window', win)
})
afterEach(() => {
  // Whatever happened, an old stream was closed before a new one opened.
  expect(FakeEventSource.peak).toBeLessThanOrEqual(1)
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('is the same file in the explorer and in Preis', () => {
  const file = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
  expect(file('../src/headStream.ts')).toBe(file('../../preis-ui/src/headStream.ts'))
})

describe('a silent stream', () => {
  it('stays open and healthy while frames keep coming', async () => {
    const stream = started()
    for (let i = 0; i < 40; i++) { frame(); await pass(SILENCE_LIMIT_MS - 5_000) }
    expect(streams()).toHaveLength(1)
    expect(stream.healthy()).toBe(true)
    expect(log.filter(l => l !== 'frame x')).toEqual(['awaited', 'healthy'])
  })

  it('is unhealthy at the limit, and replaced', async () => {
    const stream = started()
    frame()
    await pass(SILENCE_LIMIT_MS - 1)
    expect(stream.healthy()).toBe(true)
    await pass(1)
    expect(stream.healthy()).toBe(false)
    await pass(6_000)
    expect(log).toEqual(['awaited', 'healthy', 'frame x', 'lost', 'polling'])
    expect(streams()).toHaveLength(2)
    expect(streams()[0]!.closed).toBe(true)
  })

  it('that never brought a frame is replaced too', async () => {
    started()
    await pass(SILENCE_LIMIT_MS + 2_000)
    expect(streams()).toHaveLength(2)
  })

  // A dead connection and a chain that stands still look the same from here.
  it('keeps the page polling, and is replaced ever more rarely, while the chain stands still', async () => {
    const stream = started()
    frame()
    const opened: number[] = []
    const start = Date.now()
    for (let s = 0; s < 1_800; s++) {
      const before = streams().length
      await pass(1_000)
      // Every connection is answered with the current heads.
      if (streams().length > before) { opened.push(Math.round((Date.now() - start) / 1_000)); frame() }
      if (s > SILENCE_LIMIT_MS / 1_000) expect(stream.healthy()).toBe(false)
    }
    expect(log.filter(l => l === 'polling' || l === 'healthy')).toEqual(['healthy', 'polling'])
    const waits = opened.map((at, i) => at - (opened[i - 1] ?? 0))
    expect(waits.slice(0, 4).map(w => Math.floor(w / 30))).toEqual([1, 2, 4, 8])
    expect(Math.min(...waits.slice(4))).toBeGreaterThanOrEqual(300)
    expect(opened.length).toBeLessThanOrEqual(9)
  })

  it('stops the polling again with the next frame after the replay', async () => {
    const stream = started()
    frame()
    await pass(SILENCE_LIMIT_MS + 2_000)
    frame()
    expect(stream.healthy()).toBe(false)
    frame()
    expect(stream.healthy()).toBe(true)
    // Proven, so the next silence is judged as the first was.
    await pass(SILENCE_LIMIT_MS + 8_000)
    expect(streams()).toHaveLength(3)
  })

  it('waits no longer than five minutes for its replacement', () => {
    expect([0, 1, 2, 3, 4, 50].map(reopenAfterMs)).toEqual([30_000, 60_000, 120_000, 240_000, 300_000, 300_000])
  })
})

describe('a tab that is looked at again', () => {
  it('keeps a stream that went on delivering', async () => {
    started()
    frame()
    show(false)
    for (let i = 0; i < 100; i++) { frame(); await pass(6_000) }
    log = []
    show(true)
    expect(log).toEqual(['shown'])
    expect(streams()).toHaveLength(1)
  })

  it('replaces a silent stream at once, and trusts its first frame', async () => {
    const stream = started()
    frame()
    show(false)
    sleep(3_600_000)
    log = []
    show(true)
    expect(log).toEqual(['awaited', 'polling', 'shown, missed'])
    expect(streams()).toHaveLength(2)
    frame()
    expect(stream.healthy()).toBe(true)
  })

  it('does not wait for the next try of a stream that failed', async () => {
    started()
    for (let i = 0; i < 5; i++) { newest().emit('error'); await pass(10_000) }
    newest().emit('error')
    show(false)
    await pass(2_000)
    const before = streams().length
    show(true)
    expect(streams()).toHaveLength(before + 1)
    // The pending try is gone with it.
    frame()
    await pass(12_000)
    expect(streams()).toHaveLength(before + 1)
  })

  it('opens one stream, however often it is hidden and shown', async () => {
    started()
    sleep(3_600_000)
    for (let i = 0; i < 20; i++) { show(false); show(true) }
    expect(streams()).toHaveLength(2)
    expect(log.filter(l => l === 'shown, missed')).toHaveLength(1)
  })

  it('notices that the machine slept under a visible tab', async () => {
    const stream = started()
    frame()
    sleep(3_600_000)
    expect(stream.healthy()).toBe(false)
    log = []
    await pass(6_000)
    expect(log).toEqual(['awaited', 'polling', 'shown, missed'])
    expect(streams()).toHaveLength(2)
  })
})

describe('the network coming back', () => {
  it('replaces the stream at once in a visible tab', async () => {
    const stream = started()
    frame()
    await pass(3_000)
    online()
    expect(streams()).toHaveLength(2)
    frame()
    expect(stream.healthy()).toBe(true)
    // Still delivering until then: nothing was missed.
    expect(log).not.toContain('shown, missed')
  })

  it('asks for what was missed once', async () => {
    started()
    frame()
    for (let i = 0; i < 4; i++) { await pass(10_000); newest().emit('error') }
    await pass(3_000)
    log = []
    for (let i = 0; i < 10; i++) online()
    expect(log.filter(l => l === 'shown, missed')).toHaveLength(1)
  })

  it('leaves a hidden tab alone until it is shown', async () => {
    started()
    frame()
    show(false)
    await pass(3_000)
    online()
    expect(streams()).toHaveLength(1)
    show(true)
    expect(streams()).toHaveLength(2)
  })
})

it('stops for good: no timer and no listener is left', async () => {
  const stream = started()
  frame()
  stream.stop()
  expect(vi.getTimerCount()).toBe(0)
  sleep(3_600_000)
  show(true)
  online()
  expect(streams()).toHaveLength(1)
  expect(stream.healthy()).toBe(false)
})

it('spreads the retries of tabs that lost the stream together', () => {
  expect([reconnectDelayMs(0, 0), reconnectDelayMs(0, 1)]).toEqual([1_000, 2_000])
  expect([reconnectDelayMs(9, 0), reconnectDelayMs(9, 1)]).toEqual([5_000, 10_000])
})

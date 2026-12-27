import { useSyncExternalStore } from 'react'

// Push channel: the API streams the ingested chain head over SSE
// (/api/explorer/live — shared with the explorer). The chart's live poll and
// the indexer-status chip refetch the moment a block is fully ingested instead
// of waiting out their poll timers; the timers stay as the fallback whenever
// the stream is unavailable (older browser, mocked test API, proxy hiccup).

/**
 * What a frame carries of the two pipelines: `price`, the price indexer's newest
 * block, and `raw`, the raw pipeline's. They index the chain independently and
 * either can land first, usually within half a second of the other.
 */
export interface LiveHeads { price: number; raw: number }

type HeadListener = (head: number) => void
type HeadsListener = (heads: LiveHeads, priceMoved: boolean) => void
const headsListeners = new Set<HeadsListener>()
let source: EventSource | null = null
let lastHeads: LiveHeads = { price: 0, raw: 0 }

// One nominal block: ~6s today, 2s planned.
const NOMINAL_BLOCK_MS = 6_000
// Healthy means the socket is open AND still delivering. EventSource fires
// `error` when the socket DROPS, never when it stays open and goes silent
// (laptop suspend/resume, an idle proxy holding the connection) — and this flag
// is the one thing deciding whether anything polls at all, so a half-open
// socket would freeze every live surface with no error. A head arrives every
// block, so silence across several blocks hands the surfaces back to their
// timers; the window is wide enough that a quiet stretch does not flap and
// narrow enough that nothing stays frozen for long.
export const HEAD_SILENCE_LIMIT_MS = NOMINAL_BLOCK_MS * 5

let streamOpen = false
let lastHeadAt = 0
let publishedHealthy = false
let watchdogTimer: number | null = null
const healthListeners = new Set<() => void>()

/** The health predicate itself: open, heard from, and heard from recently. */
export function headStreamFresh(open: boolean, headAt: number, now: number): boolean {
  return open && headAt > 0 && now - headAt < HEAD_SILENCE_LIMIT_MS
}

function publishHealth(): void {
  const next = headStreamFresh(streamOpen, lastHeadAt, Date.now())
  if (next === publishedHealthy) return
  publishedHealthy = next
  healthListeners.forEach(l => l())
}

// Synchronous check for plain-timer callers (the chart's fallback interval).
// Evaluated against the clock rather than the published flag, so a tick that
// lands between watchdog runs still sees a stalled stream.
export function headStreamHealthy(): boolean {
  return headStreamFresh(streamOpen, lastHeadAt, Date.now())
}
// Reactive variant for hooks that pause their refetchInterval while streaming.
// Module-level callbacks: a fresh `subscribe` identity per render would tear the
// listener down and re-add it on every one.
const subscribeHealth = (cb: () => void) => { healthListeners.add(cb); return () => { healthListeners.delete(cb) } }
const getHealthSnapshot = () => publishedHealthy
const getHealthServerSnapshot = () => false
export function useHeadStream(): boolean {
  return useSyncExternalStore(subscribeHealth, getHealthSnapshot, getHealthServerSnapshot)
}

const height = (value: unknown): number => {
  const block = Number(value)
  return Number.isSafeInteger(block) ? block : 0
}

// The heads after a frame, or null when it advances neither: a reconnect replays
// the current ones, which must not trigger a redundant refetch. A frame without
// `main` counts its `head` for both.
export function parseHeads(data: string, previous: LiveHeads): LiveHeads | null {
  try {
    const frame = JSON.parse(data) as { head?: unknown; main?: unknown }
    const price = Math.max(previous.price, height(frame.main ?? frame.head))
    const raw = Math.max(previous.raw, height(frame.head))
    return price > previous.price || raw > previous.raw ? { price, raw } : null
  } catch { return null }
}

/**
 * Decides which pushes refetch a cross-pair chart. Its candles need both pipelines:
 * the price head for USD ratios, the raw head for route prices and the pair's swap
 * volume. A price push the raw pipeline has already reached is one refetch. One it
 * has not reached refetches when the raw head gets there: a route-priced chart
 * (`routePriced`) would find nothing new before then and holds the first refetch
 * back, any other shows its new price at once. A raw head still short at the next
 * price push holds nothing back any longer.
 */
export function crossPairRefetchGate(start: LiveHeads): (heads: LiveHeads, priceMoved: boolean, routePriced: boolean) => boolean {
  let owed = start.raw < start.price
  return (heads, priceMoved, routePriced) => {
    const whole = heads.raw >= heads.price
    if (!priceMoved) {
      if (!owed || !whole) return false
      owed = false
      return true
    }
    const due = whole || owed || !routePriced
    owed = !whole
    return due
  }
}

/**
 * Runs `refetch` at once while the tab is visible. Asked in a hidden tab, however
 * often, it runs once when the tab is next shown: a background tab does no work, but
 * catches up the moment it is looked at (the poll timers pause while streaming, so
 * dropping the ask would leave the tab stale until the NEXT block).
 */
function whenVisible(refetch: () => void): { ask: () => void; stop: () => void } {
  if (typeof document === 'undefined') return { ask: refetch, stop: () => {} }
  let pending = false
  const ask = () => {
    pending = document.hidden
    if (!pending) refetch()
  }
  const onChange = () => { if (pending) ask() }
  document.addEventListener('visibilitychange', onChange)
  return { ask, stop: () => document.removeEventListener('visibilitychange', onChange) }
}

// EventSource retries a dropped connection by itself but closes for good on any
// answer that is not a 200, which is what an api restart behind the proxy looks
// like. So every error closes the source and opens a new one after this delay: it
// doubles from 1-2 s up to 5-10 s, the random half keeping the tabs that lost the
// stream together from coming back together. The first frame after reconnecting
// carries the current head, which refetches whatever landed meanwhile.
const RECONNECT_BASE_MS = 2_000
const RECONNECT_MAX_MS = 10_000
export function reconnectDelayMs(attempt: number, random = Math.random()): number {
  return Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** attempt) * (0.5 + random / 2)
}
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
// Failures since the last frame.
let failedConnects = 0

function connectHead(): void {
  if (source || reconnectTimer != null || headsListeners.size === 0 || typeof EventSource === 'undefined') return
  source = new EventSource('/api/explorer/live')
  source.addEventListener('head', e => {
    // Every frame is proof the socket is alive, including a replayed head that
    // does not advance and so dispatches nothing. An open socket alone is not: a
    // proxy may answer for an api that is down.
    streamOpen = true
    failedConnects = 0
    lastHeadAt = Date.now()
    publishHealth()
    const heads = parseHeads((e as MessageEvent<string>).data, lastHeads)
    if (heads == null) return
    const priceMoved = heads.price > lastHeads.price
    lastHeads = heads
    headsListeners.forEach(l => l(heads, priceMoved))
  })
  // Unhealthy until the next frame: the poll timers carry the surfaces alone.
  source.addEventListener('error', () => {
    source?.close()
    source = null
    streamOpen = false
    publishHealth()
    reconnectTimer ??= setTimeout(() => { reconnectTimer = null; connectHead() }, reconnectDelayMs(failedConnects++))
  })
  // Silence never raises an event of its own, so the reactive flag needs a tick
  // to fall on. `headStreamHealthy` does not wait for it.
  watchdogTimer ??= window.setInterval(publishHealth, NOMINAL_BLOCK_MS)
}
function disconnectHead(): void {
  source?.close()
  source = null
  if (reconnectTimer != null) clearTimeout(reconnectTimer)
  reconnectTimer = null
  failedConnects = 0
  streamOpen = false
  lastHeadAt = 0
  if (watchdogTimer != null) {
    window.clearInterval(watchdogTimer)
    watchdogTimer = null
  }
  publishHealth()
}

// `due` sees every frame, in a hidden tab too, so what was missed there is judged
// push by push; only the refetch waits for the tab to be shown.
function subscribeHeads(due: (heads: LiveHeads, priceMoved: boolean) => boolean, refetch: () => void): () => void {
  const visible = whenVisible(refetch)
  const listener: HeadsListener = (heads, priceMoved) => { if (due(heads, priceMoved)) visible.ask() }
  headsListeners.add(listener)
  connectHead()
  return () => {
    visible.stop()
    headsListeners.delete(listener)
    if (headsListeners.size === 0) disconnectHead()
  }
}

/** Calls back with each new price head: what USD candles and the indexer-status chip depend on. */
export function subscribeHead(cb: HeadListener): () => void {
  return subscribeHeads((_, priceMoved) => priceMoved, () => cb(lastHeads.price))
}

/** Calls back whenever a cross-pair chart has something new to fetch (crossPairRefetchGate). */
export function subscribeCrossPair(cb: () => void, routePriced: () => boolean): () => void {
  const due = crossPairRefetchGate(lastHeads)
  return subscribeHeads((heads, priceMoved) => due(heads, priceMoved, routePriced()), cb)
}

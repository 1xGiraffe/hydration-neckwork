import { useSyncExternalStore } from 'react'
import { createHeadStream } from './headStream'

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
let lastHeads: LiveHeads = { price: 0, raw: 0 }

// Synchronous check for plain-timer callers (the chart's fallback interval), judged
// against the clock (headStream.ts), so a tick between two of its checks still sees a
// stalled stream.
export const headStreamHealthy = (): boolean => headStream.healthy()
// Reactive variant for hooks that pause their refetchInterval while streaming.
// Module-level callbacks: a fresh `subscribe` identity per render would tear the
// listener down and re-add it on every one.
const healthListeners = new Set<() => void>()
const subscribeHealth = (cb: () => void) => { healthListeners.add(cb); return () => { healthListeners.delete(cb) } }
const getHealthServerSnapshot = () => false
export function useHeadStream(): boolean {
  return useSyncExternalStore(subscribeHealth, headStreamHealthy, getHealthServerSnapshot)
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

// When the stream opens, counts as healthy and is replaced: headStream.ts, the same file
// the explorer holds.
const headStream = createHeadStream('/api/explorer/live', {
  onFrame: data => {
    const heads = parseHeads(data, lastHeads)
    if (heads == null) return
    const priceMoved = heads.price > lastHeads.price
    lastHeads = heads
    headsListeners.forEach(l => l(heads, priceMoved))
  },
  onHealth: () => healthListeners.forEach(l => l()),
})

// `due` sees every frame, in a hidden tab too, so what was missed there is judged
// push by push; only the refetch waits for the tab to be shown.
function subscribeHeads(due: (heads: LiveHeads, priceMoved: boolean) => boolean, refetch: () => void): () => void {
  const visible = whenVisible(refetch)
  const listener: HeadsListener = (heads, priceMoved) => { if (due(heads, priceMoved)) visible.ask() }
  headsListeners.add(listener)
  headStream.start()
  return () => {
    visible.stop()
    headsListeners.delete(listener)
    if (headsListeners.size === 0) headStream.stop()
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

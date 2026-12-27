import { useSyncExternalStore } from 'react'
import { NOMINAL_BLOCK_SECONDS } from './utils/dca'

// The explorer is always live. A block lands every ~6s today (2s planned) and
// the pages follow it: the SSE head stream drives the refetches, and LIVE_MS is
// the fallback interval for whenever that stream is unavailable (older browser,
// proxy hiccup, mocked test API). Polling faster than the chain only re-fetches
// the same head while forcing the API cache to expire between clients; the
// server's single-flight cache keeps DB load O(1) however many clients watch.
//
// These two timers are the only block-time knowledge in the UI that does not
// come from the chain, because neither is a value anyone reads: one is a poll
// interval, the other a cache-freshness window, and both are needed BEFORE the
// stats payload carrying the chain's own rates has been fetched at all. They
// ride on the fallback constant instead. A faster chain therefore keeps the same
// fallback cadence until someone moves that constant — a degraded-mode poll a
// block or two behind, never a wrong number on screen.
export const LIVE_MS = NOMINAL_BLOCK_SECONDS * 1000
// One nominal block of freshness for the live feeds: a poll that lands inside
// the block already on screen serves it from cache instead of asking again.
// Feeds with a rate of their own (block/extrinsic/event lists at 2-5s, detail
// pages at 20-120s) keep their own value; this is the shared "as fresh as the
// chain" default.
export const BLOCK_STALE_MS = NOMINAL_BLOCK_SECONDS * 1000

// Push channel. The API streams the ingested chain head over SSE; when a new
// block lands, main.tsx invalidates exactly the global live feeds below, so
// they refetch the moment data exists instead of waiting out the poll timer.
// The LIVE_MS interval polling stays as the fallback — a closed stream (older
// browser, mocked test env, proxy hiccup) degrades to today's behavior.
export const LIVE_PUSH_KEYS = ['stats', 'blocks', 'extrinsics', 'events', 'activity'] as const
// A pool-only frame moves no block, so only the two feeds that merge
// transaction-pool rows have anything new to show. Refetching all five on a
// pool that churns several times a second would be most of a refetch storm for
// data that did not change.
export const POOL_PUSH_KEYS = ['extrinsics', 'events', 'activity'] as const
// The price-bearing reads: an asset's detail and holders, the asset directory,
// an account's detail and the oracle overview. (The pair chart needs the raw
// pipeline too: pairChartPush.ts.) The api re-values them per PRICE
// GENERATION (the frame's `price`), which advances only when a current price
// actually moved — so they refetch on that, not on every block, and stamp it on
// their URLs (`priceHeadTag`) to get past the micro-cache's previous entry.
export const PRICE_PUSH_KEYS = ['asset', 'assets', 'holders', 'address', 'oracles'] as const
// One asset's and one pool's activity. The api rebuilds both per finalized block, so
// they refetch when that head moves — not on the several best-block and pool frames
// between two of them — and stamp it on their URLs (`finalHeadTag`).
export const FINAL_PUSH_KEYS = ['asset-activity', 'pool-activity'] as const
// An account's and a tag's detail. It carries the scope's activity mark, which the page's
// lists follow (hooks/useActivityMark.ts) and which stands under a final block until that
// block's swaps are filed, so these refetch when the filed head moves and stamp it on
// their URLs (`filedHeadTag`).
export const FILED_PUSH_KEYS = ['address', 'tag'] as const

// `poolOnly` — the frame carried a transaction-pool change and no new block.
// `prices` — the price generation moved.
// `finalized` — the finalized head moved; `filed` — the filed head did.
// `feedsIdle` — nothing the live feeds show moved, neither a block nor the pool.
export interface HeadPush { head: number; poolOnly: boolean; prices?: boolean; finalized?: boolean; filed?: boolean; feedsIdle?: boolean }

/** The query key prefixes a push refetches, each once whatever moved. */
export function pushedKeys({ poolOnly, prices, finalized, filed, feedsIdle }: HeadPush): string[] {
  return [...new Set<string>([
    ...(feedsIdle ? [] : poolOnly ? POOL_PUSH_KEYS : LIVE_PUSH_KEYS),
    ...(prices ? PRICE_PUSH_KEYS : []),
    ...(finalized ? FINAL_PUSH_KEYS : []),
    ...(filed ? FILED_PUSH_KEYS : []),
  ])]
}
type HeadListener = (push: HeadPush) => void
const headListeners = new Set<HeadListener>()
let source: EventSource | null = null
let lastHead = 0
// The newest UNFINALIZED block the api's pending layer can show. Feeds merge
// pending rows, so a best-head advance must refetch them just like a newly
// ingested finalized block.
let lastBest = 0
// The api's transaction-pool generation: it changes whenever a pool entry
// appears, drops or gets judged, so mempool rows surface and update between
// blocks. A counter, not a height — compared for difference, not order (an api
// restart resets it).
let lastPool = 0
// The api's price generation: an opaque id (compared for difference, never
// order), 0 until the stream has carried one.
let lastPrice = 0
// The newest final block whose swaps are on their accounts' pages too; the finalized head
// itself from an api whose frames do not say.
let lastFiled = 0
// Pool-only frames arrive many times per block — every mempool entry that
// appears, drops or is judged bumps the generation — and the generation rides
// in `liveHeadTag`, so each one is a DIFFERENT cache key and therefore a full
// rebuild of the three pool-carrying feeds rather than a cache hit. Measured on
// /activity: 19 refetches in 15 s against 7-8 blocks, ~3.7 s of api time for a
// viewer who did nothing.
//
// So pool pushes are throttled on the LEADING edge: the first one after a quiet
// stretch dispatches at once (a mempool row still appears the moment it is
// seen), and any that follow inside the window collapse into a single trailing
// dispatch. A block frame is never throttled, and it cancels a pending pool
// dispatch because the block refetch already subsumes it.
//
// The window is half a block: pending rows still surface BETWEEN blocks, which
// is the whole point of the pool generation, but the feed can no longer be
// asked to rebuild faster than the chain produces it.
export const POOL_PUSH_THROTTLE_MS = Math.round(LIVE_MS / 2)

export interface PoolThrottle {
  /** A pool-only frame. Dispatches now, or collapses into the open window. */
  push(head: number): void
  /** A block frame or a dropped stream: drop whatever was collapsed. */
  reset(): void
}
// A factory rather than module state so the behaviour is testable on fake
// timers without an EventSource harness — the rate is the whole point of this
// code, so it has to be pinned by a test rather than inspected by eye.
export function createPoolThrottle(dispatch: (head: number) => void, windowMs = POOL_PUSH_THROTTLE_MS): PoolThrottle {
  let timer: ReturnType<typeof setTimeout> | null = null
  let collapsed = 0
  // Re-arming on flush (rather than only while frames arrive) is what bounds a
  // continuous stream: without it, the frame that lands just after a flush
  // would be a fresh leading edge and the window would never actually cap.
  const arm = (): void => {
    timer = setTimeout(() => {
      timer = null
      if (!collapsed) return
      const head = collapsed
      collapsed = 0
      arm()
      dispatch(head)
    }, windowMs)
  }
  return {
    push(head) {
      if (timer) { collapsed = Math.max(collapsed, head); return }
      arm()
      dispatch(head)
    },
    reset() {
      if (timer) clearTimeout(timer)
      timer = null
      collapsed = 0
    },
  }
}
const poolThrottle = createPoolThrottle(head => dispatchHead({ head, poolOnly: true }))
// A head that arrived while the tab was hidden: dispatch is deferred to the
// next visibilitychange, so a background tab does no work but catches up the
// moment it is looked at (interval polling is paused while streaming, so
// silently dropping the event would leave the tab stale until the NEXT head).
let pendingHidden: HeadPush | null = null

/** Two pushes as one: whatever either of them moved, and `poolOnly` or `feedsIdle` when both say so. */
export function mergePushes(a: HeadPush, b: HeadPush): HeadPush {
  const feedsIdle = !!a.feedsIdle && !!b.feedsIdle
  return {
    head: b.head,
    // One real block among them makes the catch-up a full refetch.
    poolOnly: !feedsIdle && (a.poolOnly || !!a.feedsIdle) && (b.poolOnly || !!b.feedsIdle),
    prices: !!a.prices || !!b.prices,
    finalized: !!a.finalized || !!b.finalized,
    filed: !!a.filed || !!b.filed,
    feedsIdle,
  }
}

// The newest pushed heads while the stream is healthy, or ''. The api client
// stamps this onto live-feed URLs (`h=`): the nginx micro-cache keys on the
// URI alone, so without it a push-triggered refetch can HIT the entry built
// for the PREVIOUS head — with polling paused, that staleness would persist
// until the next block rather than the next tick. The unfinalized best rides
// along so pending-row updates bust the cache too.
export function liveHeadTag(): string {
  if (!streamHealthy || lastHead === 0) return ''
  const heads = lastBest > lastHead ? `${lastHead}-${lastBest}` : `${lastHead}`
  return lastPool > 0 ? `${heads}.p${lastPool}` : heads
}
// The pushed finalized head alone while the stream is healthy, or '': the `h=` of the
// FINAL_PUSH_KEYS reads, whose rows change with it and with nothing else a frame carries.
export function finalHeadTag(): string {
  return streamHealthy && lastHead > 0 ? String(lastHead) : ''
}
// The pushed filed head while the stream is healthy, or '': the `h=` of the
// FILED_PUSH_KEYS reads.
export function filedHeadTag(): string {
  return streamHealthy && lastFiled > 0 ? String(lastFiled) : ''
}
// The pushed price generation while the stream is healthy, or ''. Stamped on the
// price-bearing URLs (`pg=`) for the same reason `liveHeadTag` is on the feeds:
// a pushed refetch must miss the micro-cache entry built for the previous one.
export function priceHeadTag(): string {
  return streamHealthy && lastPrice > 0 ? String(lastPrice) : ''
}

// The first frame after connecting. Until it lands both tags are empty, so a
// live read sent in that gap goes out untagged — and the frame then invalidates
// it (main.tsx), cancelling it in flight and sending it again tagged: one wasted
// request per live query on every page load (and the account read counts against
// a per-client limit at the edge). The tagged reads therefore wait for the first
// frame, a stream error, or HEAD_TAG_WAIT_MS after connecting, whichever comes
// first — never longer, and not at all once it has settled or when there is no
// stream. They are the same requests with the same tags, sent no later than the
// refetch that frame would have caused.
export const HEAD_TAG_WAIT_MS = 150
let headTagGate: { promise: Promise<void>; release: () => void } | null = null
function openHeadTagGate(): void {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  const timer = setTimeout(() => releaseHeadTagGate(), HEAD_TAG_WAIT_MS)
  headTagGate = { promise, release: () => { clearTimeout(timer); release() } }
}
function releaseHeadTagGate(): void {
  const gate = headTagGate
  headTagGate = null
  gate?.release()
}
// A promise while a live read should hold its URL for the first frame, else null
// (build it now).
export function headTagWait(): Promise<void> | null {
  return headTagGate?.promise ?? null
}

function dispatchHead(push: HeadPush): void {
  if (typeof document !== 'undefined' && document.hidden) {
    pendingHidden = pendingHidden ? mergePushes(pendingHidden, push) : push
    return
  }
  pendingHidden = null
  headListeners.forEach(l => l(push))
}
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !pendingHidden) return
    const push = pendingHidden
    pendingHidden = null
    headListeners.forEach(l => l(push))
  })
}

// Stream health drives the polling fallback: while the SSE channel is open the
// push-covered feeds stop interval-polling entirely (requests then happen only
// when a block actually lands); any error or disconnect flips this off and the
// LIVE_MS polling takes over until the stream reconnects.
let streamHealthy = false
const healthListeners = new Set<() => void>()
function setStreamHealthy(v: boolean): void {
  if (streamHealthy === v) return
  streamHealthy = v
  // A dropped stream hands the feeds back to LIVE_MS polling, and `liveHeadTag`
  // goes empty while it is down — a throttled dispatch left armed would fire
  // into that gap for a generation no longer in any URL.
  if (!v) poolThrottle.reset()
  healthListeners.forEach(l => l())
}
export function useHeadStream(): boolean {
  return useSyncExternalStore(
    (cb) => { healthListeners.add(cb); return () => healthListeners.delete(cb) },
    () => streamHealthy,
    () => false,
  )
}

// A pushed frame only counts when a watermark moves — reconnect replays the
// current frame, which must not trigger a redundant refetch storm. `head` is
// the finalized-ingested checkpoint, `best` the newest unfinalized block; both
// only ever advance. `pool` is the transaction-pool generation and merely
// CHANGES (an api restart resets it), so it compares for difference; so does
// `price`, the price generation (absent from an older api). `filed` advances behind
// `head`: 0 before the api has filed a block, absent from an older one.
export interface HeadFrame { head: number; best: number; pool: number; price?: number; filed?: number }
export function parseHeadEvent(data: string, prev: HeadFrame): HeadFrame | null {
  try {
    const raw = JSON.parse(data) as { head?: unknown; best?: unknown; pool?: unknown; price?: unknown; filed?: unknown }
    const head = Number.isSafeInteger(Number(raw.head)) ? Number(raw.head) : 0
    const best = Number.isSafeInteger(Number(raw.best)) ? Number(raw.best) : 0
    const pool = Number.isSafeInteger(Number(raw.pool)) ? Number(raw.pool) : prev.pool
    const price = raw.price != null && Number.isSafeInteger(Number(raw.price)) && Number(raw.price) > 0 ? Number(raw.price) : prev.price
    const filed = raw.filed != null && Number.isSafeInteger(Number(raw.filed)) ? Math.max(Number(raw.filed), prev.filed ?? 0) : undefined
    if (head <= prev.head && best <= prev.best && pool === prev.pool && price === prev.price && (filed ?? 0) <= (prev.filed ?? 0)) return null
    return { head: Math.max(head, prev.head), best: Math.max(best, prev.best), pool, price, filed }
  } catch { return null }
}

// A crawler renders a page once and leaves: an endless head stream would hold a
// connection (and a stream slot, 8 per client address) for the length of its
// render budget to push blocks nobody reads. Its feeds poll instead, as they do
// whenever the stream is down.
const CRAWLER_UA_RE = /(?:bot|crawler|spider|slurp)\b|facebookexternalhit|google-inspectiontool|googleother/i
export function isCrawlerAgent(ua: string): boolean {
  return CRAWLER_UA_RE.test(ua)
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
  if (source || reconnectTimer != null || headListeners.size === 0 || typeof EventSource === 'undefined') return
  if (typeof navigator !== 'undefined' && isCrawlerAgent(navigator.userAgent ?? '')) return
  source = new EventSource('/api/explorer/live')
  // A reconnect holds nothing back: the page is already polling.
  if (failedConnects === 0) openHeadTagGate()
  source.addEventListener('head', e => {
    // Healthy from the first frame, not from the open socket: a proxy may answer
    // for an api that is down.
    failedConnects = 0
    setStreamHealthy(true)
    // Released before the dispatch below: the refetches it starts build their
    // URLs at once, with the tags this frame sets.
    releaseHeadTagGate()
    const frame = parseHeadEvent((e as MessageEvent<string>).data, { head: lastHead, best: lastBest, pool: lastPool, price: lastPrice || undefined, filed: lastFiled })
    if (frame == null) return
    const blockMoved = frame.head !== lastHead || frame.best !== lastBest
    const finalized = frame.head !== lastHead
    const poolMoved = frame.pool !== lastPool
    const priceMoved = frame.price != null && frame.price !== lastPrice
    const filedHead = frame.filed ?? frame.head
    const filed = filedHead > lastFiled
    lastHead = frame.head
    lastBest = frame.best
    // Always current, even for a throttled frame: whenever a dispatch does go
    // out it must carry the newest generation, or the refetch it triggers would
    // be keyed to a pool state already superseded.
    lastPool = frame.pool
    if (frame.price != null) lastPrice = frame.price
    if (filed) lastFiled = filedHead
    const head = Math.max(frame.head, frame.best)
    if (!blockMoved) {
      if (poolMoved) poolThrottle.push(head)
      // Neither is ever throttled: each moves at most once per block.
      if (priceMoved || filed) dispatchHead({ head, poolOnly: false, prices: priceMoved, filed, feedsIdle: true })
      return
    }
    // A block refetch already subsumes any pool change collapsed behind it.
    poolThrottle.reset()
    dispatchHead({ head, poolOnly: false, prices: priceMoved, finalized, filed })
  })
  // Unhealthy until the next frame: polling carries the feeds alone.
  source.addEventListener('error', () => {
    source?.close()
    source = null
    releaseHeadTagGate()
    setStreamHealthy(false)
    reconnectTimer ??= setTimeout(() => { reconnectTimer = null; connectHead() }, reconnectDelayMs(failedConnects++))
  })
  // Registered after the listener above, so a refetch it causes carries the tags
  // this frame set.
  source.addEventListener('head', e => {
    lastFrame = (e as MessageEvent<string>).data
    for (const listener of frameListeners) listener(lastFrame)
  })
}
// Every frame as it came, for a reader of watermarks the pushes above do not carry
// (pairChartPush.ts), starting with the newest one. It listens on the stream the
// pushes hold open and opens none itself.
let lastFrame: string | null = null
const frameListeners = new Set<(data: string) => void>()
export function subscribeFrames(cb: (data: string) => void): () => void {
  frameListeners.add(cb)
  if (lastFrame != null) cb(lastFrame)
  return () => { frameListeners.delete(cb) }
}

function disconnectHead(): void {
  source?.close()
  source = null
  if (reconnectTimer != null) clearTimeout(reconnectTimer)
  reconnectTimer = null
  failedConnects = 0
  releaseHeadTagGate()
  setStreamHealthy(false)
}

export function subscribeHead(cb: HeadListener): () => void {
  headListeners.add(cb)
  connectHead()
  return () => {
    headListeners.delete(cb)
    if (headListeners.size === 0) disconnectHead()
  }
}

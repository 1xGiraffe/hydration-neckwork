// The one connection an open tab keeps to the api's live stream (/api/explorer/live):
// when it opens, when it is trusted, and when it is replaced. The explorer and Preis
// hold the same copy of this file (explorer-ui/tests/head-stream.test.ts).
//
// While the stream is healthy the pages do not poll, so it must never count as healthy
// when it is not delivering. EventSource says so only when the socket drops: one that
// stays open and goes silent (a suspended laptop, a changed network, a proxy holding
// the connection) raises nothing, and the server's keepalive is a comment, which a page
// never sees. So silence is a failure too: past SILENCE_LIMIT_MS the page polls, and
// the stream is closed and opened again.
//
// A chain that stands still is just as silent on a perfect connection. The two cannot
// be told apart, so the page polls in both, and each reopening after silence waits
// twice as long as the one before. The api answers every new connection with a replay of the
// current heads, which shows nothing about what comes after it: on a stream reopened
// after silence only the second frame ends the polling.

const BLOCK_MS = 6_000
// A frame normally arrives every block or sooner. Wide enough that a quiet stretch does
// not flap, narrow enough that nothing stands still for long.
export const SILENCE_LIMIT_MS = BLOCK_MS * 5
const CHECK_MS = BLOCK_MS
const REOPEN_MAX_MS = 5 * 60_000

/** How long a stream may stay silent before it is replaced, after `silent` replacements that brought nothing. */
export function reopenAfterMs(silent: number): number {
  return Math.min(REOPEN_MAX_MS, SILENCE_LIMIT_MS * 2 ** silent)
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

export interface HeadStreamHandlers {
  /** A frame, after the health it brings has been published. */
  onFrame(data: string): void
  onHealth?(healthy: boolean): void
  /** A stream is being opened for a page that waits for it, not behind one that polls. */
  onAwaited?(): void
  /** A connection failed or was given up. */
  onLost?(): void
  /** The tab is looked at (again). `missed`: its stream had stopped delivering, so what it shows may be old. */
  onShown?(missed: boolean): void
}

export interface HeadStream {
  start(): void
  stop(): void
  /** Judged against the clock, so a caller between two checks still sees a silent stream. */
  healthy(): boolean
}

const hidden = (): boolean => typeof document !== 'undefined' && document.hidden

export function createHeadStream(url: string, on: HeadStreamHandlers): HeadStream {
  let source: EventSource | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let checkTimer: ReturnType<typeof setInterval> | null = null
  let checkedAt = 0
  let openedAt = 0
  // When this connection was opened or last delivered a frame.
  let heardAt = 0
  let frames = 0
  let trusted = false
  let published = false
  // Failures since the last frame.
  let failed = 0
  // Replacements for silence since a stream last proved itself.
  let silent = 0
  // The network came back while the tab was hidden: the socket may be a leftover.
  let doubted = false

  const healthy = (): boolean => trusted && Date.now() - heardAt < SILENCE_LIMIT_MS
  const publish = (): void => {
    const next = healthy()
    if (next === published) return
    published = next
    on.onHealth?.(next)
  }

  // Always before the next one opens: the api admits a few streams per client address.
  const close = (): void => {
    source?.close()
    source = null
    if (reconnectTimer != null) clearTimeout(reconnectTimer)
    reconnectTimer = null
    trusted = false
  }
  const lose = (attempt: number): void => {
    close()
    on.onLost?.()
    publish()
    reconnectTimer = setTimeout(() => { reconnectTimer = null; open() }, reconnectDelayMs(attempt))
  }

  const open = (): void => {
    const es = new EventSource(url)
    source = es
    openedAt = heardAt = Date.now()
    frames = 0
    doubted = false
    es.addEventListener('head', e => {
      if (source !== es) return
      // Healthy from a frame, not from the open socket: a proxy may answer for an api
      // that is down.
      heardAt = Date.now()
      failed = 0
      if (++frames > 1) silent = 0
      if (silent === 0) trusted = true
      publish()
      on.onFrame((e as MessageEvent<string>).data)
    })
    es.addEventListener('error', () => { if (source === es) lose(failed++) })
  }

  // Someone is looking, so an unhealthy stream is replaced now instead of after its
  // delay, and judged afresh.
  const renew = (): boolean => {
    const missed = !healthy()
    if ((!missed && !doubted) || Date.now() - openedAt < RECONNECT_BASE_MS) return false
    close()
    silent = 0
    on.onAwaited?.()
    open()
    publish()
    return missed
  }

  const check = (): void => {
    const now = Date.now()
    // A visible tab's timers run on time unless the whole machine slept.
    const slept = now - checkedAt > 2 * CHECK_MS
    checkedAt = now
    if (slept && !hidden() && renew()) { on.onShown?.(true); return }
    if (source && now - heardAt >= reopenAfterMs(silent)) {
      silent++
      lose(0)
      return
    }
    publish()
  }
  const onVisibility = (): void => {
    if (hidden()) return
    checkedAt = Date.now()
    on.onShown?.(renew())
  }
  const onOnline = (): void => {
    doubted = true
    if (!hidden() && renew()) on.onShown?.(true)
  }

  return {
    healthy,
    start() {
      if (checkTimer != null || typeof EventSource === 'undefined') return
      failed = silent = 0
      checkedAt = Date.now()
      checkTimer = setInterval(check, CHECK_MS)
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
      if (typeof window !== 'undefined') window.addEventListener?.('online', onOnline)
      on.onAwaited?.()
      open()
    },
    stop() {
      if (checkTimer == null) return
      clearInterval(checkTimer)
      checkTimer = null
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
      if (typeof window !== 'undefined') window.removeEventListener?.('online', onOnline)
      close()
      on.onLost?.()
      publish()
    },
  }
}

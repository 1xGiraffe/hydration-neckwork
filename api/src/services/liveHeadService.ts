import type { ClickHouseClient } from '../db/client.ts'
import type { ServerResponse } from 'node:http'
import { ensurePriceState, publishPolledHeads } from './explorerService.ts'
import { mempoolGeneration, pendingBestHeight } from './pendingHeadService.ts'
import { publishRouteTailHead } from './pairPriceSource.ts'
import { asBackground } from '../db/admission.ts'
import { onSwapsFiled, publishLiveCheckpoint, swapsFiledHead } from '../db/accountSwapQueue.ts'

// Server-sent head events: one shared ClickHouse poller fans these watermarks
// out to every connected tab, so live surfaces refetch the moment their data
// exists instead of waiting out a poll timer:
//   head — the raw-ingestion checkpoint (what the explorer's feeds read);
//   main — the price indexer's newest block (what preis candles and the
//          indexer-status chip depend on; it trails `head` by its own
//          processing, so pushing raw alone would fire candle refetches
//          before the candles exist);
//   price — the explorer's current price GENERATION, recomposed when `main`
//          moves and advanced only when a price actually changed, so the
//          price-bearing pages refetch exactly when there is a new price to
//          show (and stamp it on their URLs past the micro-cache);
//   filed — the newest block of `head` whose swaps are on their accounts' pages
//          too. They are filed right after the block, so an account's or a tag's
//          page read on `head` alone can miss them.
// The poller runs only while at least one client is connected (one trivial
// read per tick, shared by all viewers), and publishes each raw head into the
// feed caches' head probe BEFORE broadcasting, so a refetch racing the push is
// served the pushed head, never the probe's older value. It hands the same read
// to the account swap filing, which then neither asks for itself nor waits for
// its own turn.
//
// How often the heads are read. A raw head that moved is acted on in the tick that
// read it, so this is how long a finished block waits to be noticed. Nothing else
// follows this cadence: see REST_MS.
const POLL_MS = 100
// How often a tick does the rest although the raw head stands still: compares the
// other watermarks, and offers the swap filing a block it has not filed yet. The
// price indexer usually lands just before the raw checkpoint, so a frame for each
// would have a cross-pair chart refetch twice for one block; at this cadence many
// of the two still share a frame. Every one of these ticks compares the price
// generation, and every POOL_REST_TICKS-th the transaction pool's, which can have
// moved each time: once a second.
const REST_MS = 250
const POOL_REST_TICKS = 4
// The share of the head reads system.query_log records, drawn at random: about four
// a second, where all of them would be a seventh of the log. Counts and sums over
// the `live-head:poll` rows are divided by it; averages and quantiles hold as they are.
const POLL_LOG_SHARE = 0.4
// The transaction pool moves many times between blocks, so it gets its own
// much faster push — and it needs no ClickHouse read at all: the generation
// counter lives in memory, and the heads it rides along with are the ones the
// poller above already established. Clients act on a pool-only frame by
// refetching just the two feeds that carry pool rows (see POOL_PUSH_KEYS).
const POOL_PUSH_MS = 150
// The pool generation bumps on every sweep whose membership changed — many times
// a block in normal traffic, and at the sweep rate under a mempool flood. Each
// bump fans a frame out to EVERY connected client, which refetches the pool feeds
// on it. So a pool-ONLY change is rate-limited to this cadence: one source churning
// the pool cannot turn into N clients × ~10 refetches/second. A block-handoff
// (best-height advance) is latency-critical and bypasses this entirely.
const POOL_PUSH_MIN_MS = 1_000
// The watermarks this timer carries live in memory (see pushMemoryWatermarks),
// so it runs whether or not the transaction pool is being read.
// Comment frames keep idle proxy hops from timing the stream out.
const KEEPALIVE_MS = 25_000
// Concurrent streams admitted per client address, and in total. A tab holds one
// stream for as long as it stays open, so without a bound one client could hold
// sockets and keepalive writes without limit. Past either cap a stream is refused
// (429) and the explorer falls back to interval polling, which every live surface
// already does whenever its stream is down.
export const MAX_LIVE_STREAMS_PER_CLIENT = 8
export const MAX_LIVE_STREAMS = 2_000

let client: ClickHouseClient
export function initLiveHeadService(c: ClickHouseClient): void { client = c }

// Each open stream, with the client address it counts against.
const clients = new Map<ServerResponse, string>()
const streamsPerClient = new Map<string, number>()
let lastHead = 0
let lastMain = 0
let lastLive = 0
let lastPrice = 0
let lastBest = 0
let lastPool = -1
let lastFiled = 0
let lastPoolPushMs = 0
let pollTimer: NodeJS.Timeout | null = null
let poolTimer: NodeJS.Timeout | null = null
let keepaliveTimer: NodeJS.Timeout | null = null
let polling = false
let restAt = 0
let restTicks = 0
let stopFiledWatch: (() => void) | null = null

export function sseHeadFrame(head: number, main: number, best = 0, pool = 0, price = 0, filed = 0): string {
  // best — the newest UNFINALIZED block the pending layer can show; clients
  //        refetch feeds on its advance so incoming blocks appear pre-finality.
  // pool — the transaction-pool generation counter; it bumps whenever a pool
  //        entry appears, drops or gets judged, so mempool rows surface and
  //        update between blocks.
  // price — the explorer's price generation: an opaque id compared for
  //         difference, never order.
  // filed — never above `head`; 0 until this process has filed a block.
  return `event: head\ndata: {"head":${head},"main":${main},"best":${best},"pool":${pool},"price":${price},"filed":${filed}}\n\n`
}
const currentFrame = (): string => sseHeadFrame(lastHead, lastMain, lastBest, Math.max(0, lastPool), lastPrice, lastFiled)

// Takes the filed head as far as `head` has been pushed. True when it moved.
function takeFiled(): boolean {
  const filed = Math.min(lastHead, swapsFiledHead())
  if (filed <= lastFiled) return false
  lastFiled = filed
  return true
}

// Whether this tick is one of the REST_MS ones. The next is due from when this one was,
// not from when it ran, so ticks that do not divide REST_MS still average it.
function restDue(now: number): boolean {
  if (now < restAt) return false
  restAt = restAt + REST_MS > now ? restAt + REST_MS : now + REST_MS
  return true
}

async function pollOnce(): Promise<void> {
  if (polling) return
  polling = true
  try {
    const res = await client.query({
      query: `SELECT max(last_block) AS head, maxIf(last_block, pipeline_id = 'raw-live') AS live,
                (SELECT max(block_height) FROM price_data.blocks) AS main
              FROM price_data.raw_ingestion_state`,
      // A few granules: more threads only add their own start.
      clickhouse_settings: { max_threads: 1, log_comment: 'live-head:poll', log_queries_probability: POLL_LOG_SHARE },
      format: 'JSONEachRow',
    })
    const row = (await res.json<{ head: number | null; live: number | null; main: number | null }>())[0]
    const head = Number(row?.head ?? 0)
    const main = Number(row?.main ?? 0)
    const live = Number(row?.live ?? 0)
    publishPolledHeads(head, main)
    const rest = restDue(performance.now())
    if (head <= lastHead && live <= lastLive && !rest) return
    lastLive = Math.max(lastLive, live)
    publishLiveCheckpoint(live)
    const poolTick = rest && restTicks++ % POOL_REST_TICKS === 0
    // A moved price head recomposes the price map before anything is pushed
    // (one ~2 ms read; requests at this head then hit it), so the frame
    // carries the generation the refetch it triggers will be served.
    // The price generation is compared whenever this is reached, not only when the price head
    // moves: a recompose that finished after the tick that saw its head (or one that
    // joined an older head's) changes the generation with no new head to trigger
    // it. At an unchanged head this is the cached generation (no read).
    const price = (await ensurePriceState().catch(() => null))?.gen || lastPrice
    // Read after the waits above: the memory timer pushes meanwhile, and a frame must not
    // step back behind what it sent.
    const best = pendingBestHeight()
    const pool = mempoolGeneration()
    if (head > lastHead || main > lastMain || best > lastBest || (poolTick && pool !== lastPool) || price !== lastPrice) {
      if (pool !== lastPool) lastPoolPushMs = Date.now()
      lastHead = Math.max(lastHead, head)
      lastMain = Math.max(lastMain, main)
      lastBest = Math.max(lastBest, best)
      lastPool = pool
      lastPrice = price
      // Into the route-priced pair tail's head too, so the candle refetch this
      // push triggers folds the tail up to the pushed block.
      publishRouteTailHead(lastHead)
      takeFiled()
      const frame = currentFrame()
      for (const c of clients.keys()) c.write(frame)
    }
  } catch { /* transient read failure — the next tick retries */ } finally {
    polling = false
  }
}

// Whether a pool-only generation change may be pushed yet. The recurring timer
// retries a throttled-away change every tick (lastPool only advances on a real
// push), so no update is lost — pool churn is coalesced, not dropped.
export function poolPushDue(now: number, lastPushMs: number, minIntervalMs = POOL_PUSH_MIN_MS): boolean {
  return now - lastPushMs >= minIntervalMs
}

// The in-memory watermarks: the transaction-pool generation, the newest
// UNFINALIZED block and the filed head. None needs a read, so they ride this fast timer
// (the filed head its own signal, onSwapsFiled) rather
// than the ClickHouse poller — which matters most at the handoff, where a
// transaction leaves the pool the instant its block is imported and would
// otherwise wait out a tick and its read before its unfinalized row could be pushed.
function pushMemoryWatermarks(): void {
  const pool = mempoolGeneration()
  const best = pendingBestHeight()
  if (lastHead === 0) return
  const bestMoved = best > lastBest
  // A block-handoff always pushes; a pool change without one is rate-limited so mempool
  // churn cannot drive a per-client refetch storm.
  const poolMoved = pool !== lastPool && (bestMoved || poolPushDue(Date.now(), lastPoolPushMs))
  const filedMoved = takeFiled()
  if (!bestMoved && !poolMoved && !filedMoved) return
  if (poolMoved) {
    lastPoolPushMs = Date.now()
    lastPool = pool
  }
  lastBest = Math.max(lastBest, best)
  const frame = currentFrame()
  for (const c of clients.keys()) c.write(frame)
}

// Started by the first stream's request, but the work is the process's own: the
// timers run outside that request's scope, so their reads never wait for or take
// a request slot (db/admission.ts).
function ensureTimers(): void {
  asBackground(() => {
    pollTimer ??= setInterval(() => { void pollOnce() }, POLL_MS)
    poolTimer ??= setInterval(pushMemoryWatermarks, POOL_PUSH_MS)
    stopFiledWatch ??= onSwapsFiled(pushMemoryWatermarks)
    keepaliveTimer ??= setInterval(() => { for (const c of clients.keys()) c.write(': ka\n\n') }, KEEPALIVE_MS)
  })
}

function stopTimers(): void {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
  if (poolTimer) { clearInterval(poolTimer); poolTimer = null }
  stopFiledWatch?.()
  stopFiledWatch = null
  if (keepaliveTimer) { clearInterval(keepaliveTimer); keepaliveTimer = null }
}

/** Whether a new stream for `client` (its address) is within both caps. */
export function liveHeadStreamAvailable(client: string): boolean {
  return clients.size < MAX_LIVE_STREAMS && (streamsPerClient.get(client) ?? 0) < MAX_LIVE_STREAMS_PER_CLIENT
}

/**
 * Admits a stream for `client`, or returns false when that client or the whole
 * service already holds its cap. Every admitted stream must be released with
 * removeLiveHeadClient when it closes.
 */
export function addLiveHeadClient(res: ServerResponse, client: string): boolean {
  if (clients.has(res)) return true
  if (!liveHeadStreamAvailable(client)) return false
  clients.set(res, client)
  streamsPerClient.set(client, (streamsPerClient.get(client) ?? 0) + 1)
  // Replay the last known heads immediately, so a (re)connecting tab
  // resynchronizes without waiting for the next block.
  if (lastHead > 0 || lastMain > 0) res.write(currentFrame())
  ensureTimers()
  return true
}

/** Releases a stream's slot. Safe to call more than once for the same stream. */
export function removeLiveHeadClient(res: ServerResponse): void {
  const client = clients.get(res)
  if (client === undefined) return
  clients.delete(res)
  const held = (streamsPerClient.get(client) ?? 1) - 1
  if (held > 0) streamsPerClient.set(client, held)
  else streamsPerClient.delete(client)
  if (clients.size === 0) stopTimers()
}

export function liveHeadClientCount(client?: string): number {
  return client === undefined ? clients.size : streamsPerClient.get(client) ?? 0
}

export function stopLiveHeadService(): void {
  stopTimers()
  for (const c of clients.keys()) { try { c.end() } catch { /* already closing */ } }
  clients.clear()
  streamsPerClient.clear()
  restAt = 0
  restTicks = 0
}

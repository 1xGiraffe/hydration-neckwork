import { createLongOpClickHouseClient, type ClickHouseClient } from './client.ts'
import { onBehalfActorsFor } from '../services/onBehalfActors.ts'
import { asJob } from '../services/runningJobs.ts'

export interface AccountSwapQueueRow {
  queued_at: string
  block_height: number
  event_index: number
  // Null for a swap dispatched from a block hook — see hookSwapActors.
  extrinsic_index: number | null
  block_timestamp: string
  event_name: string
  asset_in: number
  asset_out: number
  amount_in: string
  amount_out: string
  ingested_at: string
}

export interface AccountSwapExtrinsic {
  block_height: number
  extrinsic_index: number
  signer: string | null
  effective_signer: string | null
}

interface AccountSwapDestinationRow {
  account: string
  block_height: number
  event_index: number
  extrinsic_index: number | null
  block_timestamp: string
  event_name: string
  signer: string
  asset_in: number
  asset_out: number
  amount_in: string
  amount_out: string
  ingested_at: string
}

const tupleKey = (block: number, index: number) => `${block}:${index}`

// The swapper behind a hook-dispatched routed swap, keyed by (block, event index).
// Only non-DCA operations belong here: a DCA execution is already attributed and
// rendered by the DCA path, so admitting it would show every schedule's executions
// twice on its owner's page.
export type HookSwapActors = Map<string, string>

// The account a signed extrinsic dispatched AS, keyed by (block, extrinsic index):
// the proxied account of a Proxy.proxy, the multisig of a Multisig.as_multi
// (onBehalfActorsFor). Its swaps are that account's trades — the block and extrinsic
// feeds already say so (actorsFor) — so the projection keys them there rather than on
// the signatory, whose page would otherwise carry trades its funds never made while
// the account whose funds moved showed none.
export type OnBehalfActors = Map<string, string>

export function accountSwapDestinationRows(
  queued: AccountSwapQueueRow[],
  extrinsics: AccountSwapExtrinsic[],
  hookActors: HookSwapActors = new Map(),
  onBehalf: OnBehalfActors = new Map(),
): AccountSwapDestinationRow[] {
  const byTuple = new Map(extrinsics.map(row => [tupleKey(row.block_height, row.extrinsic_index), row]))
  const out: AccountSwapDestinationRow[] = []
  for (const row of queued) {
    if (row.extrinsic_index == null) {
      // No extrinsic means no signer; the actor comes from the Broadcast event.
      // Unresolved (pre-Broadcast, placeholder swapper, or a DCA execution) stays
      // out rather than being attributed to the router pallet.
      const swapper = hookActors.get(tupleKey(row.block_height, row.event_index))
      if (!swapper) continue
      out.push({
        account: swapper,
        block_height: row.block_height,
        event_index: row.event_index,
        extrinsic_index: null,
        block_timestamp: row.block_timestamp,
        event_name: row.event_name,
        signer: '',
        asset_in: row.asset_in,
        asset_out: row.asset_out,
        amount_in: row.amount_in,
        amount_out: row.amount_out,
        ingested_at: row.ingested_at,
      })
      continue
    }
    const extrinsic = byTuple.get(tupleKey(row.block_height, row.extrinsic_index))
    if (!extrinsic) continue
    const signer = extrinsic.signer || extrinsic.effective_signer || ''
    // An on-behalf dispatch is keyed to the account it ran AS; the signatory stays in
    // the signer column as the extrinsic's own fact, never as a key.
    const actor = onBehalf.get(tupleKey(row.block_height, row.extrinsic_index))
    const accounts = actor ? [actor] : [...new Set([extrinsic.signer, extrinsic.effective_signer].filter((account): account is string => !!account))]
    if (!accounts.length) {
      // An UNSIGNED extrinsic — ICE.submit_solution, the off-chain worker's solution —
      // has an extrinsic and no signer of any form; its Router swaps are the ICE pot's,
      // which only the Broadcast event names. Read like a hook swap's actor.
      const swapper = hookActors.get(tupleKey(row.block_height, row.event_index))
      if (!swapper) continue
      out.push({
        account: swapper,
        block_height: row.block_height,
        event_index: row.event_index,
        extrinsic_index: row.extrinsic_index,
        block_timestamp: row.block_timestamp,
        event_name: row.event_name,
        signer: '',
        asset_in: row.asset_in,
        asset_out: row.asset_out,
        amount_in: row.amount_in,
        amount_out: row.amount_out,
        ingested_at: row.ingested_at,
      })
      continue
    }
    for (const account of accounts) {
      out.push({
        account,
        block_height: row.block_height,
        event_index: row.event_index,
        extrinsic_index: row.extrinsic_index,
        block_timestamp: row.block_timestamp,
        event_name: row.event_name,
        signer,
        asset_in: row.asset_in,
        asset_out: row.asset_out,
        amount_in: row.amount_in,
        amount_out: row.amount_out,
        ingested_at: row.ingested_at,
      })
    }
  }
  return out
}

interface QueueCursor {
  queued_at: string
  block_height: number
  event_index: number
  ingested_at: string
}

async function queueCursor(client: ClickHouseClient): Promise<QueueCursor> {
  const result = await client.query({
    query: `SELECT toString(queued_at) AS queued_at, block_height, event_index, toString(ingested_at) AS ingested_at
            FROM price_data.account_swap_activity_queue_state FINAL WHERE id=1 LIMIT 1`,
    format: 'JSONEachRow',
  })
  return (await result.json<QueueCursor>())[0] ?? {
    queued_at: '1970-01-01 00:00:00.000', block_height: 0, event_index: 0, ingested_at: '1970-01-01 00:00:00',
  }
}

// The cursor only ever moves FORWARD over `queued_at`, which the MV stamps with
// `now64(3)` at insert time — so a row is lost for good if it becomes visible
// only after a row with a LATER stamp has already been drained. That happens
// routinely: an insert evaluates `now64(3)` before it commits, so several
// inserts are in flight at once and they do not become visible in stamp order.
//
// Draining only up to `now64(3) - QUEUE_SETTLE_MS` closes the window: by the
// time a stamp is that old, every insert that could carry it has committed. The
// bound is evaluated by ClickHouse, so no clock skew between this process and
// the server can reopen it.
const QUEUE_SETTLE_MS = 10_000

async function queuePage(client: ClickHouseClient, cursor: QueueCursor, limit: number): Promise<AccountSwapQueueRow[]> {
  const result = await client.query({
    query: `SELECT toString(q.queued_at) AS queued_at,
              q.block_height, q.event_index, q.extrinsic_index,
              toString(q.block_timestamp) AS block_timestamp, q.event_name,
              q.asset_in, q.asset_out, q.amount_in, q.amount_out,
              toString(q.ingested_at) AS ingested_at
            FROM price_data.account_swap_activity_queue AS q
            WHERE q.queued_at >= {queuedAt:DateTime64(3)}
              AND tuple(q.queued_at, q.block_height, q.event_index, q.ingested_at) >
                tuple({queuedAt:DateTime64(3)}, {block:UInt32}, {event:UInt32}, {ingestedAt:DateTime})
              AND q.queued_at <= subtractMilliseconds(now64(3), {settleMs:UInt32})
            ORDER BY q.queued_at, q.block_height, q.event_index, q.ingested_at
            LIMIT {limit:UInt32}`,
    query_params: {
      queuedAt: cursor.queued_at,
      block: cursor.block_height,
      event: cursor.event_index,
      ingestedAt: cursor.ingested_at,
      settleMs: QUEUE_SETTLE_MS,
      limit,
    },
    format: 'JSONEachRow',
  })
  return result.json<AccountSwapQueueRow>()
}

async function queueExtrinsics(client: ClickHouseClient, rows: AccountSwapQueueRow[]): Promise<AccountSwapExtrinsic[]> {
  const tuples = [...new Set(rows.filter(row => row.extrinsic_index != null).map(row => `(${row.block_height},${row.extrinsic_index})`))]
  if (!tuples.length) return []
  const out: AccountSwapExtrinsic[] = []
  for (let start = 0; start < tuples.length; start += 5_000) {
    const result = await client.query({
      query: `SELECT block_height, extrinsic_index,
                argMax(signer, ingested_at) AS signer,
                argMax(effective_signer, ingested_at) AS effective_signer
              FROM price_data.raw_extrinsics
              WHERE (block_height, extrinsic_index) IN (${tuples.slice(start, start + 5_000).join(',')})
              GROUP BY block_height, extrinsic_index`,
      format: 'JSONEachRow',
    })
    out.push(...await result.json<AccountSwapExtrinsic>())
  }
  return out
}

// Resolve the actorless rows of a batch — hook swaps, and the swaps of an unsigned
// extrinsic — against swap_actor, which pairs the Broadcast event's swapper with the
// Router operation id that Router.Executed reports as `eventId`. via_dca = 0 keeps
// DCA executions out: they are already the DCA path's rows, and a second copy here
// would double every schedule on its owner's page.
async function hookSwapActors(client: ClickHouseClient, rows: AccountSwapQueueRow[], extrinsics: AccountSwapExtrinsic[] = []): Promise<HookSwapActors> {
  const out: HookSwapActors = new Map()
  const signed = new Set(extrinsics.filter(e => e.signer || e.effective_signer).map(e => tupleKey(e.block_height, e.extrinsic_index)))
  const hooks = rows.filter(row => row.extrinsic_index == null || !signed.has(tupleKey(row.block_height, row.extrinsic_index)))
  if (!hooks.length) return out
  const tuples = [...new Set(hooks.map(row => `(${row.block_height},${row.event_index})`))]
  for (let start = 0; start < tuples.length; start += 5_000) {
    const page = tuples.slice(start, start + 5_000)
    // The join's own block equality, written out for swap_actor: the pairs are not carried
    // across the join, and without a bound on its key all of it is read.
    const blocks = [...new Set(page.map(t => t.slice(1, t.indexOf(','))))]
    const result = await client.query({
      query: `SELECT e.block_height AS block_height, e.event_index AS event_index, a.swapper AS swapper
              FROM price_data.raw_events AS e
              INNER JOIN price_data.swap_actor AS a
                ON a.block_height = e.block_height
               AND a.operation_event_id = toUInt64(greatest(0, JSONExtractInt(e.args_json, 'eventId')))
              WHERE (e.block_height, e.event_index) IN (${page.join(',')})
                AND a.block_height IN (${blocks.join(',')})
                AND a.via_dca = 0`,
      format: 'JSONEachRow',
    })
    for (const row of await result.json<{ block_height: number; event_index: number; swapper: string }>()) {
      if (/^0x[0-9a-f]{64}$/.test(row.swapper)) out.set(tupleKey(row.block_height, row.event_index), row.swapper)
    }
  }
  return out
}

// The destination rows of queued swaps, every actor resolved, and the swaps whose own
// extrinsic could not be read: they are owed a row, where a swap without an actor is not.
async function resolveQueued(client: ClickHouseClient, queued: AccountSwapQueueRow[]): Promise<{ destination: AccountSwapDestinationRow[]; unread: AccountSwapQueueRow[] }> {
  if (!queued.length) return { destination: [], unread: [] }
  const extrinsics = await queueExtrinsics(client, queued)
  const [hookActors, onBehalf] = await Promise.all([
    hookSwapActors(client, queued, extrinsics),
    onBehalfActorsFor(client, extrinsics.map(e => [e.block_height, e.extrinsic_index] as [number, number])),
  ])
  const read = new Set(extrinsics.map(e => tupleKey(e.block_height, e.extrinsic_index)))
  return {
    destination: accountSwapDestinationRows(queued, extrinsics, hookActors, onBehalf),
    unread: queued.filter(row => row.extrinsic_index != null && !read.has(tupleKey(row.block_height, row.extrinsic_index))),
  }
}

export async function drainAccountSwapActivityQueue(
  client: ClickHouseClient,
  options: { batchSize?: number; maxBatches?: number } = {},
): Promise<number> {
  const batchSize = options.batchSize ?? 2_000
  const maxBatches = options.maxBatches ?? 10
  let cursor = await queueCursor(client)
  let processed = 0
  for (let batch = 0; batch < maxBatches; batch++) {
    const queued = await queuePage(client, cursor, batchSize)
    if (!queued.length) break
    // A row filed ahead of the cursor (fileLiveSwaps) is only stepped over.
    const unfiled = queued.filter(row => !filedAhead.has(queuedKey(row)))
    const { destination } = await resolveQueued(client, unfiled)
    if (destination.length) {
      await client.insert({ table: 'price_data.account_swap_activity', values: destination, format: 'JSONEachRow' })
    }
    const last = queued.at(-1)!
    cursor = {
      queued_at: last.queued_at,
      block_height: last.block_height,
      event_index: last.event_index,
      ingested_at: last.ingested_at,
    }
    await client.insert({
      table: 'price_data.account_swap_activity_queue_state',
      values: [{ id: 1, ...cursor }],
      format: 'JSONEachRow',
    })
    for (const row of queued) filedAhead.delete(queuedKey(row))
    processed += queued.length
    if (queued.length < batchSize) break
  }
  return processed
}

// Filing the live chain's swaps ahead of the settled cursor.
//
// The cursor's settle time is about the ORDER rows become visible in, not about whether
// one row is complete, and the raw-live checkpoint answers the second question exactly:
// it is written after every table of its blocks, so a swap at or below it has its
// extrinsic, its Broadcast actor and its proxy or multisig events readable, and resolves
// now to what it will resolve to once settled. So the swaps of blocks the checkpoint has
// reached are filed at once, and the cursor stays where the settle rule puts it: it still
// passes over every row, files the ones that were not (a backfill's, one whose actor did
// not resolve, one that became visible late) and only steps over the rest.
//
// How far below the checkpoint a swap is still the live chain's. Anything deeper waits for
// the cursor: its block may still be arriving from another pipeline.
const LIVE_SWAP_BLOCKS = 600
const LIVE_SWAP_ROWS = 2_000

// The queued rows filed ahead of the cursor and not passed by it yet, so none is written
// twice. Lost on a restart, when the replacement key makes the second write a no-op.
const filedAhead = new Set<string>()
const queuedKey = (row: AccountSwapQueueRow): string => `${row.block_height}:${row.event_index}:${row.queued_at}:${row.ingested_at}`

// The blocks this process has filed every queued swap of: above filedFrom, up to filedTo.
let filedFrom = 0
let filedTo = 0

/** Whether every swap of this block is known to be filed. False says nothing: the queue itself knows. */
export function liveSwapsFiled(block: number): boolean { return block > filedFrom && block <= filedTo }

/** The newest block whose swaps this process has filed; 0 before its first pass. */
export function swapsFiledHead(): number { return filedTo }

const filedListeners = new Set<() => void>()
/** Calls back whenever swapsFiledHead has moved. Returns the way to stop. */
export function onSwapsFiled(listener: () => void): () => void {
  filedListeners.add(listener)
  return () => { filedListeners.delete(listener) }
}

// The raw-live checkpoint as another reader last saw it, used while it is recent.
const CHECKPOINT_FRESH_MS = 1_000
let published = { block: 0, at: -Infinity }
async function liveCheckpoint(client: ClickHouseClient): Promise<number> {
  if (performance.now() - published.at < CHECKPOINT_FRESH_MS) return published.block
  const head = await client.query({
    query: `SELECT max(last_block) AS head FROM price_data.raw_ingestion_state WHERE pipeline_id = 'raw-live'`,
    format: 'JSONEachRow',
  })
  return Number((await head.json<{ head: number | null }>())[0]?.head ?? 0)
}

/** Takes the raw-live checkpoint a poller has just read, and files the swaps of a block it is the first to name. */
export function publishLiveCheckpoint(block: number): void {
  if (block <= 0) return
  published = { block, at: performance.now() }
  if (block > filedTo) fileNow?.()
}

/**
 * Files the queued swaps of the blocks between the last pass and the raw-live checkpoint.
 * For a caller that has just drained the settled rows: with a backlog behind the cursor
 * the rows past it are not only the live chain's. Resolves to the block filed to.
 */
export async function fileLiveSwaps(client: ClickHouseClient): Promise<number> {
  // Read before the queue: every row of a block it names is visible to the reads below.
  const checkpoint = await liveCheckpoint(client)
  if (checkpoint <= filedTo) return filedTo
  const after = Math.max(0, checkpoint - LIVE_SWAP_BLOCKS)
  const cursor = await queueCursor(client)
  const result = await client.query({
    query: `SELECT toString(q.queued_at) AS queued_at,
              q.block_height, q.event_index, q.extrinsic_index,
              toString(q.block_timestamp) AS block_timestamp, q.event_name,
              q.asset_in, q.asset_out, q.amount_in, q.amount_out,
              toString(q.ingested_at) AS ingested_at
            FROM price_data.account_swap_activity_queue AS q
            WHERE q.queued_at >= {queuedAt:DateTime64(3)}
              AND tuple(q.queued_at, q.block_height, q.event_index, q.ingested_at) >
                tuple({queuedAt:DateTime64(3)}, {block:UInt32}, {event:UInt32}, {ingestedAt:DateTime})
              AND q.block_height > {after:UInt32} AND q.block_height <= {checkpoint:UInt32}
            ORDER BY q.queued_at, q.block_height, q.event_index, q.ingested_at
            LIMIT {limit:UInt32}`,
    query_params: {
      queuedAt: cursor.queued_at, block: cursor.block_height, event: cursor.event_index, ingestedAt: cursor.ingested_at,
      after, checkpoint, limit: LIVE_SWAP_ROWS,
    },
    format: 'JSONEachRow',
  })
  const queued = await result.json<AccountSwapQueueRow>()
  // More than one page is a backlog, which the cursor's own pass works through.
  if (queued.length >= LIVE_SWAP_ROWS) return filedTo
  const fresh = queued.filter(row => !filedAhead.has(queuedKey(row)))
  const { destination, unread } = await resolveQueued(client, fresh)
  if (destination.length) {
    await client.insert({ table: 'price_data.account_swap_activity', values: destination, format: 'JSONEachRow' })
    // Only what was filed: a row without an actor is asked again when the cursor reaches it.
    const filed = new Set(destination.map(row => tupleKey(row.block_height, row.event_index)))
    for (const row of fresh) if (filed.has(tupleKey(row.block_height, row.event_index))) filedAhead.add(queuedKey(row))
  }
  // The blocks under this pass's range were never asked for, so a gap since the last pass
  // starts the filed range again; and a swap whose extrinsic was not there to read is still
  // owed, so the range ends below its block.
  if (filedTo < after) filedFrom = after
  const to = Math.max(filedTo, Math.min(checkpoint, ...unread.map(row => row.block_height - 1)))
  if (to > filedTo) {
    filedTo = to
    for (const listener of filedListeners) listener()
  }
  return filedTo
}

export function resetLiveSwapsForTests(): void {
  filedAhead.clear()
  filedFrom = 0
  filedTo = 0
  published = { block: 0, at: -Infinity }
}

const DRAIN_BATCHES = 5
const DRAIN_BATCH_ROWS = 2_000

let drainTimer: NodeJS.Timeout | undefined
let drainRunning = false
// Files now instead of at the next tick; unset while the drain is not running or is behind.
let fileNow: (() => void) | undefined
let drainClient: ClickHouseClient | undefined

// The drain is a batch job on a one-second tick, not a request: each cycle
// reads and inserts up to five pages of 2,000 rows. It therefore runs on its
// OWN long-op client rather than the shared request client, whose ten sockets
// and 20s execution cap belong to the explorer's readers.
export function startAccountSwapActivityQueueDrain(): void {
  if (drainTimer) return
  const client = drainClient ?? (drainClient = createLongOpClickHouseClient())
  const alone = async (work: () => Promise<void>) => {
    if (drainRunning) return
    drainRunning = true
    try {
      await asJob('account-swaps', work)
    } catch (error) {
      console.error('[API] account swap queue drain failed', error)
    } finally {
      drainRunning = false
    }
  }
  const file = () => { void alone(async () => { await fileLiveSwaps(client) }) }
  const run = () => alone(async () => {
    const settled = await drainAccountSwapActivityQueue(client, { batchSize: DRAIN_BATCH_ROWS, maxBatches: DRAIN_BATCHES })
    fileNow = drainTimer && settled < DRAIN_BATCHES * DRAIN_BATCH_ROWS ? file : undefined
    if (fileNow) await fileLiveSwaps(client)
  })
  drainTimer = setInterval(() => { void run() }, 1_000)
  drainTimer.unref()
  void run()
}

export async function stopAccountSwapActivityQueueDrain(): Promise<void> {
  if (drainTimer) clearInterval(drainTimer)
  drainTimer = undefined
  fileNow = undefined
  const closing = drainClient
  drainClient = undefined
  if (closing) await closing.close().catch(() => {})
}

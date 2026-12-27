// What the runner's live lane watches: one small read of the newest rows of the live
// jobs' sources, taken every few seconds, so a job runs when its input has moved
// instead of when a timer next comes round. It only ever decides WHEN a job runs —
// what is stale is still each job's own staleness query, and every job is also run on
// the runner's fixed interval, which is what covers everything this read does not see:
// a backfill below the head, a settle re-fold, a registry change, a row dropped by hand.

import type { ClickHouseClient } from '../db/client.ts'
import { ACCOUNT_TRADE_VOLUME_BUCKET_BLOCKS } from '../services/accountTradeVolume.ts'
import { XCM_BARRIER_EVENTS } from '../services/xcmWalkEvents.ts'
import { ACCOUNT_TRADE_VOLUME_WATERMARKS_TABLE, POOL_SWAP_HOUR_WATERMARKS_TABLE, REVENUE_HOUR_WATERMARKS_TABLE, XYK_LP_SHARE_WATERMARKS_TABLE, XYK_SHARE_TOKENS_SQL } from './jobs.ts'

/** A job's input as last read: the job runs when this moves. Absent while its input cannot be computed yet. */
export type LiveMarks = Map<string, string>

/** Where the next read starts: at or below every row that can still arrive at the head. */
export interface LiveCursor { block: number; time: number }

interface LiveSourcesRow {
  raw_head: number; priced_head: number; head_time: number
  trades_ingest: string; trades_block: number
  v3_ingest: string; v3_rows: string; v3_block: number; hop_ingest: string
  lp_ingest: string; lp_rows: string; lp_block: number
  xcm_ingest: string; xcm_rows: string; xcm_block: number
  shares_ingest: string
  legs_hour: string; raw_hour: string; raw_hour_block: number; block_hour: string
}

// Row counts beside the newest ingest time: the clock is whole seconds, so a second
// batch landing in the same one moves only the count.
export const LIVE_SOURCES_SQL = `
  SELECT
    (SELECT argMax(last_block, updated_at) FROM price_data.raw_ingestion_state WHERE pipeline_id = 'raw-live') AS raw_head,
    b.head AS priced_head, toUnixTimestamp(b.t) AS head_time,
    toString(t.i) AS trades_ingest, t.b AS trades_block,
    toString(v.i) AS v3_ingest, v.n AS v3_rows, v.b AS v3_block,
    toString((SELECT max(src_ingest) FROM price_data.uniswap_v3_hop_hour_watermarks WHERE hour >= {time:DateTime})) AS hop_ingest,
    toString(l.i) AS lp_ingest, l.n AS lp_rows, l.b AS lp_block,
    toString(x.i) AS xcm_ingest, x.n AS xcm_rows, x.b AS xcm_block,
    toString((SELECT max(src_ingest) FROM ${XYK_LP_SHARE_WATERMARKS_TABLE} WHERE asset_id IN (${XYK_SHARE_TOKENS_SQL}))) AS shares_ingest,
    toString((SELECT max(hour) FROM ${POOL_SWAP_HOUR_WATERMARKS_TABLE} WHERE hour >= {time:DateTime})) AS legs_hour,
    toString(h.t) AS raw_hour, h.b AS raw_hour_block,
    toString(toStartOfHour(b.t)) AS block_hour
  FROM (SELECT max(block_height) AS head, max(block_timestamp) AS t FROM price_data.blocks WHERE block_height >= {block:UInt32}) AS b
  CROSS JOIN (SELECT max(src_ingest) AS i, max(src_maxb) AS b FROM ${ACCOUNT_TRADE_VOLUME_WATERMARKS_TABLE}
              WHERE bucket >= intDiv({block:UInt32}, ${ACCOUNT_TRADE_VOLUME_BUCKET_BLOCKS})) AS t
  CROSS JOIN (SELECT max(ingested_at) AS i, count() AS n, max(block_height) AS b FROM price_data.uniswap_v3_events
              WHERE block_height >= {block:UInt32} AND kind = 'pool' AND event_name = 'Swap') AS v
  CROSS JOIN (SELECT max(ingested_at) AS i, count() AS n, max(block_height) AS b FROM price_data.lp_lifecycle_events
              WHERE block_height >= {block:UInt32}) AS l
  CROSS JOIN (SELECT max(ingested_at) AS i, count() AS n, max(block_height) AS b FROM price_data.raw_xcm_activity
              WHERE block_height >= {block:UInt32} AND name IN (${XCM_BARRIER_EVENTS.map(n => `'${n}'`).join(', ')})) AS x
  CROSS JOIN (SELECT max(hour) AS t, max(src_maxb) AS b FROM ${REVENUE_HOUR_WATERMARKS_TABLE} WHERE hour >= {time:DateTime}) AS h`

/** The first read's cursor; null while nothing is priced yet. */
export async function readLiveCursor(client: ClickHouseClient): Promise<LiveCursor | null> {
  const res = await client.query({
    query: 'SELECT block_height AS b, toUnixTimestamp(block_timestamp) AS t FROM price_data.blocks ORDER BY block_height DESC LIMIT 1',
    format: 'JSONEachRow',
  })
  const r = (await res.json<{ b: number; t: number }>())[0]
  return r && Number(r.t) > 0 ? liveCursor(Number(r.b), Number(r.t)) : null
}

// Whole buckets, so the window the row counts are taken over moves once an hour, not
// with every block; a day of hours, so a chain quiet for hours still shows its newest legs' hour.
function liveCursor(block: number, time: number): LiveCursor {
  const B = ACCOUNT_TRADE_VOLUME_BUCKET_BLOCKS
  return { block: Math.max(0, (Math.floor(block / B) - 1) * B), time: Math.max(0, (Math.floor(time / 3_600) - 24) * 3_600) }
}

/** Reads the marks at `cursor`, how far hours are closed for the heavy lane (closedTo), and the cursor for the next read. */
export async function readLiveSources(client: ClickHouseClient, cursor: LiveCursor): Promise<{ marks: LiveMarks; next: LiveCursor; closedTo?: string }> {
  const res = await client.query({
    query: LIVE_SOURCES_SQL,
    query_params: { block: cursor.block, time: cursor.time },
    format: 'JSONEachRow',
    clickhouse_settings: { max_threads: 1, log_comment: 'derivations:live-sources' },
  })
  const r = (await res.json<LiveSourcesRow>())[0]
  if (!r) return { marks: new Map(), next: cursor }
  const head = Math.min(Number(r.priced_head), Number(r.raw_head))
  return { marks: liveMarks(r), closedTo: closedTo(r), next: head > 0 && Number(r.head_time) > 0 ? liveCursor(head, Number(r.head_time)) : cursor }
}

/**
 * The first hour the revenue and earnings folds may not write yet (hourlyFoldCutSql of a valued fold on raw's own
 * watermarks), once the batch that moved it has landed: it moving is an hour closing for the heavy lane. Unknown while
 * the index is an hour or more behind the clock: an index catching up closes an hour every few seconds, and those
 * wait for the lane's own cycles.
 */
export function closedTo(r: Pick<LiveSourcesRow, 'raw_head' | 'raw_hour' | 'raw_hour_block' | 'block_hour'>, nowMs = Date.now()): string | undefined {
  if (Number(r.raw_hour_block) > Number(r.raw_head)) return undefined
  const open = [r.raw_hour, r.block_hour].sort()[0]
  return nowMs - Date.parse(`${open.replace(' ', 'T')}Z`) < 2 * 3_600_000 ? open : undefined
}

/** The jobs whose input can be computed now, each with its input's mark. */
export function liveMarks(r: LiveSourcesRow): LiveMarks {
  const marks: LiveMarks = new Map()
  // raw-live moves its checkpoint once every table of a batch is written. A source row above it belongs to a batch
  // still landing, whose other rows a job would read as missing.
  const landed = Number(r.raw_head)
  if (Math.max(Number(r.trades_block), Number(r.v3_block), Number(r.lp_block), Number(r.xcm_block)) > landed) return marks
  // account_trade_volume computes a bucket only once its newest block is priced.
  if (Number(r.priced_head) >= Number(r.trades_block)) marks.set('account_trade_volume', `${r.trades_ingest}|${r.trades_block}`)
  marks.set('uniswap_v3_legs', `${r.v3_ingest}|${r.v3_rows}|${r.hop_ingest}`)
  // The hourly folds write closed hours only: they have something new when the cut moves (hourlyFoldCutSql), and the
  // hour before it is whole once the batch that moved it has landed.
  if (Number(r.raw_hour_block) <= landed) {
    const open = [r.legs_hour, r.raw_hour].sort()[1]
    marks.set('pool_swap_hourly', open)
    const valued = [open, r.block_hour].sort()[0]
    for (const model of ['pool_volume_hourly', 'asset_volume_hourly', 'routed_volume_hourly', 'pair_volume_5min']) marks.set(model, valued)
  }
  for (const model of ['omnipool_owner_intervals', 'xyk_farm_intervals']) marks.set(model, `${r.lp_ingest}|${r.lp_rows}`)
  marks.set('xyk_total_shares', r.shares_ingest)
  marks.set('xcm_arrivals', `${r.xcm_ingest}|${r.xcm_rows}`)
  return marks
}

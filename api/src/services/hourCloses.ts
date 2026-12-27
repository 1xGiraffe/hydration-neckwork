// Bucketed history from hourly closes (clickhouse/schema/027_hour_closes.sql).
//
// A history bucket is (start, end] and carries the newest observation at or before its
// end; every boundary but the range end is an hour mark (bucketLadder: whole-hour steps
// on an hour-aligned lattice). An hourly close keyed by the hour ENDING at its next mark
// — toStartOfHour(ts - 1s), so an observation stamped on a mark closes the hour before
// it — therefore lies wholly inside one bucket: the bucket of the hour's own end instant,
// which is the bucket of every observation in it. Taking each bucket's newest hour then
// equals taking its newest observation, because hours are disjoint in time and block
// timestamps rise with height. Rows before the range fold into bucket 0 as the opening
// carry exactly as the observations do, so the range start needs no raw read.
//
// The one bound a close cannot honour is the reader's block cap (maxBlock: the chain
// head, or a window's end): the hour holding it may hold later blocks too. So a reader
// takes closes for the hours ending at or before a CUT (an hour mark every block at or
// before which is ≤ maxBlock) and the source's own observations after it, capped at
// maxBlock — the same argMax per hour over the same version tuple the closes hold.

import { clockCoveredSec, heightAtOrBeforeExact, type BlockClock } from './blockClock.ts'
import type { Bucketing } from './bucketLadder.ts'

const HOUR = 3_600

/** The hour an observation closes, in SQL: the one ending at the next mark. */
export const HOUR_CLOSE_SQL = 'toStartOfHour(block_timestamp - toIntervalSecond(1))'

/** HOUR_CLOSE_SQL's twin: the start (unix s) of the hour `tsSec` closes. */
export function hourCloseOf(tsSec: number): number {
  return Math.floor((tsSec - 1) / HOUR) * HOUR
}

/** Whether every bucket boundary of `bk` but its range end is an hour mark, so no close straddles one. */
export function hourClosesFit(bk: Bucketing): boolean {
  return bk.step % HOUR === 0 && ((bk.t0 % HOUR) + HOUR) % HOUR === 0
}

/** Where a reader's closes end: an hour mark and the greatest block stamped at or before it. */
export interface HourCloseCut { sec: number; height: number }

/**
 * The newest hour mark at or before `endSec` up to which closes may stand in for the
 * observations of blocks ≤ `maxBlock`: one the clock resolves exactly (at or before its
 * coverage) whose at-or-before height is ≤ maxBlock. Every observation stamped at or
 * before it is then at or below maxBlock and every later one is read from the source —
 * above `height`, the same rows (block timestamps rise with height), stated so the
 * source's (entity, …, block_height) key can skip the rest of a dense entity's history.
 * Null when there is none (an empty clock, a range before the first block): the reader
 * then takes everything from the source.
 */
export function hourCloseCut(clock: BlockClock, endSec: number, maxBlock: number): HourCloseCut | null {
  const covered = clockCoveredSec(clock)
  if (covered == null) return null
  for (let mark = Math.floor(Math.min(endSec, covered) / HOUR) * HOUR; mark >= clock.hours[0]; mark -= HOUR) {
    const height = heightAtOrBeforeExact(clock, mark)
    if (height == null) return null
    if (height <= maxBlock) return { sec: mark, height }
  }
  return null
}

/** The source arm's lower bound: everything after the cut (none without one). */
function afterCutSql(cut: HourCloseCut | null): string {
  return cut == null ? '' : ` AND block_timestamp > toDateTime(${cut.sec}) AND block_height > ${cut.height}`
}

/** The SQL bucket of a close's hour: the bucket of its end instant (see the header). */
function hourBucketSql(bk: Bucketing): string {
  return bk.ofTs('hour + toIntervalHour(1)')
}

/**
 * Each (account, asset)'s balance at every bucket end it changed in, as
 * `account_id, asset_id, b, bal` rows (bal an exact decimal string): the newest
 * observation at or before the bucket end and at or below `maxBlock`, per account —
 * a set is reconstructed member by member and summed by the caller. `accountList` is a
 * quoted, validated SQL list. `cut` (hourCloseCut) splits the closes from the raw tail;
 * null reads everything from account_balance_history.
 */
export function balanceBucketsSql(accountList: string, bk: Bucketing, maxBlock: number, cut: HourCloseCut | null): string {
  if (cut != null && !hourClosesFit(bk)) throw new RangeError('hour closes need an hour-aligned bucketing')
  const closes = cut == null ? '' : `
      SELECT account_id, asset_id, hour, argMaxMerge(balance_state) AS bal
      FROM price_data.account_balance_hour_closes
      WHERE account_id IN (${accountList}) AND hour < toDateTime(${cut.sec})
      GROUP BY account_id, asset_id, hour
      UNION ALL`
  return `SELECT account_id, asset_id, ${hourBucketSql(bk)} AS b, toString(argMax(bal, hour)) AS bal
    FROM (${closes}
      SELECT account_id, asset_id, ${HOUR_CLOSE_SQL} AS hour,
        argMax(toUInt256OrZero(total), tuple(block_height, observation_id, ingested_at)) AS bal
      FROM price_data.account_balance_history
      WHERE account_id IN (${accountList})${afterCutSql(cut)} AND block_height <= ${maxBlock}
      GROUP BY account_id, asset_id, hour
    )
    GROUP BY account_id, asset_id, b ORDER BY asset_id, account_id, b`
}

/**
 * The accounts' observed range — first and last block and their timestamps — from the
 * closes, which carry each hour's bounds (the same min/max account_balance_history
 * answers, over a fraction of the rows).
 */
export function balanceRangeSql(accountList: string): string {
  return `SELECT minMerge(first_block_state) AS minb, maxMerge(last_block_state) AS maxb,
      toUnixTimestamp(minMerge(first_timestamp_state)) AS mint,
      toUnixTimestamp(maxMerge(last_timestamp_state)) AS maxt
    FROM price_data.account_balance_hour_closes WHERE account_id IN (${accountList})`
}

/**
 * Each reserve's liquidity index at every bucket end it changed in, as
 * `pool, reserve, b, liquidity_index` rows, buckets before `floorBucket` folded into it.
 * Parameters `{pools:Array(String)}`, `{reserves:Array(String)}`, `{maxBlock:UInt32}`;
 * `cut` as in balanceBucketsSql, over money_market_reserve_indices. The hours' stored
 * states merge straight into the bucket: they are keyed by (block, event, ingest), which
 * rises with the hour, so the newest update of a bucket is its newest hour's.
 */
export function reserveIndexBucketsSql(bk: Bucketing, floorBucket: number, cut: HourCloseCut | null): string {
  if (cut != null && !hourClosesFit(bk)) throw new RangeError('hour closes need an hour-aligned bucketing')
  const closes = cut == null ? '' : `
      SELECT pool_address AS pool, reserve_address AS reserve, hour, liquidity_index_state AS li
      FROM price_data.reserve_hour_closes
      WHERE pool_address IN ({pools:Array(String)}) AND reserve_address IN ({reserves:Array(String)}) AND hour < toDateTime(${cut.sec})
      UNION ALL`
  return `SELECT pool, reserve, toUInt32(greatest(${floorBucket}, ${hourBucketSql(bk)})) AS b, toString(argMaxMerge(li)) AS liquidity_index
    FROM (${closes}
      -- No FINAL: the argMax key is the table's replacement key plus its version column.
      SELECT pool_address AS pool, reserve_address AS reserve, ${HOUR_CLOSE_SQL} AS hour,
        argMaxState(liquidity_index, tuple(block_height, event_index, ingested_at)) AS li
      FROM price_data.money_market_reserve_indices
      WHERE pool_address IN ({pools:Array(String)}) AND reserve_address IN ({reserves:Array(String)})${afterCutSql(cut)}
        AND block_height <= {maxBlock:UInt32}
      GROUP BY pool, reserve, hour
    )
    GROUP BY pool, reserve, b ORDER BY pool, reserve, b`
}

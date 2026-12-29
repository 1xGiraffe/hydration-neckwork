// Idempotent, range-aware recompute jobs for the read models that a plain
// materialized view cannot express (they need cross-row netting, joins,
// valuation or a stateful lifecycle walk). The runner (derivations/runner.ts)
// calls each every cycle; every function here is safe to call repeatedly.
//
//   - account_trade_volume               block-bucket fold: recomputes only the stale buckets, registry fingerprint
//   - uniswap_v3_legs                    per-hour change detection, inserts only new or changed legs
//   - pool_swap_hourly                   hourly fold: recomputes only the stale hours
//   - pool_volume_hourly                 hourly fold, priced-head cut, registry fingerprint
//   - asset_volume_hourly                hourly fold, priced-head cut, registry fingerprint
//   - routed_volume_hourly               hourly fold, priced-head cut, registry fingerprint
//   - omnipool_position_owner_intervals  bounded full recompute, atomic staging swap
//   - xyk_farm_principal_intervals       bounded full recompute, atomic staging swap
//   - xyk_lp_total_shares_history        per-pool fold: recomputes only the stale pools
//   - revenue_events                     hourly fold, priced-head cut, registry and chain-state fingerprint
//   - account_revenue                    month rebuild following revenue_events' publication
//   - xcm_arrivals                       month rebuild by ingest-time watermark, over the feed's own walk
//   - pair_route_ohlc                    hourly fold over per-block pool snapshots, per-hour replacement inserts, bounded slice per cycle
//   - account_user_revenue               month rebuild from the month's exposure anchor, the next anchor published last, budgeted
//   - user_revenue_hourly                hourly fold of the head's stale hours from the month's anchor, budgeted
//
// Every publication into a model this module owns goes through its
// `<table>_staging` twin and is atomic, so a reader never sees a gap or a
// half-written model: a bounded full recompute swapped in by EXCHANGE TABLES
// (atomicFullReplace), or a partition swapped in by REPLACE PARTITION — a month
// rebuilt whole (publishPartitions, account_revenue), or a month or pool group
// reassembled from its untouched buckets plus its recomputed ones (the progressive
// bucket folds, republishBuckets). Three jobs write without a twin: pair_route_ohlc
// publishes a recomputed hour as one replacement-keyed insert (with is_deleted rows
// for the keys it no longer holds), xcm_arrivals
// inserts arrivals keyed for replacement per (block_height, event_index), and
// uniswap_v3_legs inserts replacement-keyed legs into the shared pool_swap_legs,
// a table it does not own. Every live table and every staging twin is declared in
// clickhouse/schema (001_tables.sql, 006_public.sql for the hourly folds,
// 008_revenue.sql for the two revenue models, 012_xcm_arrivals.sql); nothing here
// creates a table.
//
// Whichever shape a job takes, it decides what to recompute from an INGEST-TIME
// watermark — the source's newest ingested_at against when the derived bucket was
// last computed — never from a forward high-water block cursor, which goes blind
// to every block a backward backfill fills beneath it (AGENTS.md, Schema and
// derivations).

import type { ClickHouseClient } from '../db/client.ts'
import {
  ACCOUNT_TRADE_VOLUME_BUCKET_BLOCKS,
  ICE_MIN_BLOCK,
  INTENT_FILL_EVENTS,
  accountTradeVolumeInsertSql,
  bucketPartition,
  tradeVolumeCompletionsSql,
} from '../services/accountTradeVolume.ts'
import {
  ASSET_VOLUME_HOURLY_TABLE,
  INGEST_SETTLE_SECONDS,
  POOL_VOLUME_HOURLY_TABLE,
  ROUTED_VOLUME_HOURLY_TABLE,
  assetVolumeHourlyInsertSql,
  hourLegsPredicate,
  poolVolumeHourlyInsertSql,
  routedVolumeHourlyInsertSql,
  type FoldHour,
} from '../services/volumeHourly.ts'
import { V3_POOLS_CTE, V3_TOKEN_ASSETS_CTE, v3TokenAssetSql } from '../services/revenueStreams.ts'
import { valuationRegistryFingerprintSql } from '../services/valuation.ts'
import { allExplorerAssets, assetDescriptor } from '../services/explorerAssets.ts'
import { chTimestamp } from '../services/clickhouseTime.ts'
import {
  FoldResume,
  PAIR_ROUTE_RESERVE_PAIRS_SQL,
  PAIR_ROUTE_TABLES,
  PAIR_ROUTE_WATERMARKS_TABLE,
  V3EventLog,
  foldHour,
  loadFoldHourInputs,
  pairRouteBlocksSql,
  pairRouteDailyRowsSql,
  pairRouteLatestSql,
  pairRoutePricedSql,
  type PairRouteRow,
  type SlipFeeRow,
  type SlipLevelRow,
  type V3EventRow,
} from '../services/pairRouteFold.ts'
import { PartitionedRareEvents } from '../services/rareEventLedger.ts'
import { ROUTE_RULE_BASE, ROUTE_RULE_OMNI_SLIP, ROUTE_RULE_V3 } from '../services/pairRoutes.ts'
import { PAIR_VOLUME_5MIN_TABLE, pairVolume5minInsertSql } from '../services/pairVolume.ts'
// The feed's own inbound-XCM walk. Imported, not reimplemented: see the xcm_arrivals
// section below for the four ways a SQL restatement of it drifted.
import { xcmInboundCreditsForBlocks, type XcmInboundCredit } from '../services/explorerService.ts'
import { XCM_BARRIER_EVENTS } from '../services/xcmWalkEvents.ts'
import {
  buildOmnipoolOwnerIntervals,
  type OwnerLifecycleEvent,
  type OwnerLifecycleKind,
} from '../services/omnipoolOwnerIntervals.ts'
import {
  buildXykFarmIntervals,
  type XykFarmLifecycleEvent,
  type XykFarmLifecycleKind,
} from '../services/xykFarmIntervals.ts'

export interface DerivationResult {
  model: string
  rows: number
}

// ───────────────────── staging publication guard ─────────────────────
// Every publication below TRUNCATEs its staging twin, fills it, then swaps it
// into place. Two processes doing that to the same twin corrupt each other: the
// second TRUNCATE wipes the first one's half-written rows, and the first swap
// then publishes a truncated read model with no error anywhere. The derivations
// container is a singleton, but a manual `DERIVATIONS_ONESHOT=1` run alongside it
// races exactly this way.
//
// ClickHouse has no advisory lock, so detect the overlap: any in-flight
// non-SELECT query naming this twin means another publication is already under
// way. Skipping costs one poll interval, and the next cycle republishes. This
// narrows rather than closes the check-then-truncate window — it turns the likely
// operator mistake into a skipped cycle instead of silently wrong data. The
// query_kind filter is what keeps this probe from matching itself.
export function stagingBusySql(): string {
  return `SELECT count() AS n FROM system.processes
          WHERE query_kind != 'Select' AND position(query, {staging:String}) > 0`
}

async function stagingBusy(client: ClickHouseClient, stagingTable: string): Promise<boolean> {
  const res = await client.query({
    query: stagingBusySql(),
    query_params: { staging: stagingTable },
    format: 'JSONEachRow',
  })
  return Number((await res.json<{ n: string }>())[0]?.n ?? 0) > 0
}

// ───────────────────── atomic full-replace helper ─────────────────────
// The two interval reconstructions below (omnipool owner intervals, xyk farm
// intervals) each recompute their whole read model from scratch, so the
// publication has to REPLACE the model rather than add to it.
// Appending and relying on ReplacingMergeTree + FINAL cannot: a corrected event
// shifts a row's `valid_from_block`/`valid_from_event`, which is part of the
// ORDER BY key, so the recomputed row lands at a DIFFERENT key than the row it
// supersedes — there is no key collision for FINAL to collapse and the stale row
// would linger forever.
//
// So the full recompute is written into a `<table>_staging` twin (declared next
// to its parent in clickhouse/schema, 001_tables.sql) and EXCHANGEd with the live table: a
// single atomic rename swap with no reader-visible gap, after which the live
// table is exactly the latest full run. Truncate staging both before writing
// (clean slate if a prior run crashed mid-way) and after the swap (drop the
// now-superseded old data promptly rather than let it double the table's disk
// footprint until the next run).
// Returns false when the swap was skipped, so a caller never records a rebuild
// that did not happen.
async function atomicFullReplace(
  client: ClickHouseClient,
  liveTable: string,
  write: (stagingTable: string) => Promise<void>,
): Promise<boolean> {
  const stagingTable = `${liveTable}_staging`
  if (await stagingBusy(client, stagingTable)) {
    console.log(`[derivations] ${liveTable} skipped: ${stagingTable} busy in another process`)
    return false
  }
  await client.command({ query: `TRUNCATE TABLE ${stagingTable}` })
  await write(stagingTable)
  await client.command({ query: `EXCHANGE TABLES ${liveTable} AND ${stagingTable}` })
  await client.command({ query: `TRUNCATE TABLE ${stagingTable}` })
  return true
}

// ───────────────────── month-partition publication ─────────────────────
// account_revenue (whose key IS the month) and xcm_arrivals rebuild a whole
// month partition whose source watermark moved, and share this publication.

/**
 * A month whose rebuild legitimately writes zero rows never gets a computed_at,
 * so the staleness LEFT JOIN misses and marks it stale forever. Each job
 * remembers the source watermark each rebuild consumed (in memory, not a
 * completion-marker table) and skips a candidate whose source has not advanced
 * since. A restart costs one extra pass per such month, not one per cycle; a
 * backfilled row raises the watermark and re-marks it, so this stays correct
 * under backward backfill.
 */
export function partitionsNeedingRebuild(
  candidates: { p: string; src_ingest: string }[],
  lastRebuilt: ReadonlyMap<string, string>,
): string[] {
  return candidates.filter(c => lastRebuilt.get(c.p) !== c.src_ingest).map(c => c.p)
}

/** What a staleness query hands the publisher: the partition and the source watermark it carries. */
export interface PartitionCandidate { p: string; src_ingest: string }

/**
 * Publishes a set of stale month-partitions, atomically, one at a time. Each
 * step is load-bearing:
 *   * the staging twin's partition is dropped FIRST, so a run that crashed
 *     mid-fill cannot contribute rows to this one;
 *   * `fill` writes the rebuilt month into the twin (returning false when the
 *     month is not publishable yet, which leaves the candidate unconsumed for a
 *     later cycle);
 *   * REPLACE PARTITION swaps it into the live table in one operation, so a
 *     reader sees the old month until the swap and never an empty one;
 *   * the twin's copy is dropped again rather than left to double the model's
 *     disk footprint until the next run;
 *   * only then is the consumed source watermark remembered, so a rebuild that
 *     threw anywhere above stays a candidate next cycle.
 *
 * Candidates arrive oldest-first (every staleness query orders by partition), so
 * partial coverage is always a contiguous prefix — which is what lets readers
 * split "closed part from the model, tail from raw" at a single boundary.
 *
 * Returns the partitions actually published.
 */
async function publishPartitions(
  client: ClickHouseClient,
  model: string,
  live: string,
  candidates: readonly PartitionCandidate[],
  remembered: Map<string, string>,
  fill: (partition: string, staging: string) => Promise<boolean | void>,
): Promise<string[]> {
  const staging = `${live}_staging`
  const stale = partitionsNeedingRebuild([...candidates], remembered)
  if (!stale.length) return []
  if (await stagingBusy(client, staging)) {
    console.log(`[derivations] ${model} skipped: ${staging} busy in another process`)
    return []
  }
  const ingestByPartition = new Map(candidates.map(c => [c.p, c.src_ingest]))
  const built: string[] = []
  for (const p of stale) {
    // DROP PARTITION on an absent partition is a no-op.
    await client.command({ query: `ALTER TABLE ${staging} DROP PARTITION ${p}` })
    if (await fill(p, staging) === false) continue
    await client.command({ query: `ALTER TABLE ${live} REPLACE PARTITION ${p} FROM ${staging}` })
    await client.command({ query: `ALTER TABLE ${staging} DROP PARTITION ${p}` })
    const consumed = ingestByPartition.get(p)
    if (consumed != null) remembered.set(p, consumed)
    built.push(p)
  }
  return built
}

/** How many rows a just-published set of partitions holds, for the cycle log. */
async function countPublished(
  client: ClickHouseClient, table: string, partitionExpr: string, built: readonly string[], scope = '1',
): Promise<number> {
  if (!built.length) return 0
  const res = await client.query({
    query: `SELECT count() AS n FROM ${table} WHERE ${scope} AND ${partitionExpr} IN (${built.join(',')})`,
    format: 'JSONEachRow',
  })
  return Number((await res.json<{ n: string }>())[0]?.n ?? 0)
}

// ───────────────────────── progressive bucket folds ─────────────────────────
// The hourly folds of pool_swap_legs, account_trade_volume, revenue_events and
// xyk_lp_total_shares_history are PROGRESSIVE: every cycle recomputes only the
// small BUCKETS whose inputs changed — an hour of chain time for the hourly folds
// and revenue_events, a block range for account_trade_volume, a pool for
// xyk_lp_total_shares_history — and republishes the partition holding them (a
// month; a group of pools for the last). One mechanism, two halves:
//
//  * Which buckets (staleBucketsSql). An MV-fed watermark index holds, per
//    bucket, the newest ingest time of every source row and (for a valued fold)
//    the bucket's asset set. A bucket is recomputed when the fold holds no row
//    for it, when a source row of it was ingested later than
//    INGEST_SETTLE_SECONDS before the bucket was last computed — so a late,
//    replayed or backfilled row re-marks exactly its bucket, wherever it lies,
//    and a bucket computed while its rows were still landing is computed once
//    more after they settle (ingested_at has one-second resolution, and inserts
//    become visible a little after they are stamped) — or, for a valued fold,
//    when its rows' registry fingerprint (valuationRegistryFingerprintSql XOR-ed
//    over the bucket's asset set, plus any input the fold names) no longer
//    matches the registry, so a new decimal unit, price alias or priceable asset
//    re-values exactly the buckets it touches. Never a forward high-water cursor,
//    which a backward backfill would go blind beneath, and never a
//    completion-marker table.
//  * Replace, never add (republishBuckets). A month is republished whole from its
//    `_staging` twin: the twin's partition receives the live month's rows of
//    every bucket NOT being recomputed, then the recomputed buckets, and REPLACE
//    PARTITION swaps it in. A recomputed bucket therefore equals a fresh build of
//    it — a key that vanished from it is gone with it — readers see the previous
//    month or the new one and never a gap, and the table never holds two versions
//    of a row, so readers need no FINAL and no argMax. The copy is the month's
//    finished rows; the source scan, deduplication and valuation run over the
//    stale buckets alone.

/** One bucket a fold must recompute, as its staleness query returns it. */
export interface StaleBucket {
  /** The bucket's key as text: an hour literal, or a block-bucket number. */
  bucket: string
  /** The newest ingest time among the bucket's inputs. */
  src_ingest: string
  /** The registry fingerprint the recomputed rows carry ('0' for an unvalued fold). */
  fingerprint: string
  /** 1 when the fold holds no row for the bucket. */
  empty: number
  /** 1 once the newest input is older than INGEST_SETTLE_SECONDS. */
  settled: number
}

export interface StaleBucketsSpec {
  /**
   * The WITH list (without `WITH`): scalars the gate reads, then a CTE `src` with
   * one row per bucket — `bucket`, `src_ingest` and, for a valued fold,
   * `bucket_assets` — and any CTE `fingerprintExtra` reads.
   */
  with: string
  /** One row per bucket the fold holds: `bucket`, `n`, `der_computed` and, valued, `fp_min`/`fp_max`. */
  derived: string
  valued: boolean
  /** For a valued fold: the watermark tables whose `assets` columns `src` builds `bucket_assets` from. */
  assetSources?: readonly string[]
  /** A UInt64 expression XOR-ed into a bucket's fingerprint: inputs outside its asset set. */
  fingerprintExtra?: string
  /**
   * For an unvalued fold: a UInt64 expression over `src` (no asset set) that is the
   * bucket's whole fingerprint — the rule and inputs it is computed under. `derived`
   * then also returns the stored `fp_min`/`fp_max`, and a bucket whose stored value
   * differs is stale.
   */
  bucketFingerprint?: string
  /**
   * A CTE of `with` holding (a, fp): per-asset inputs outside the registry (chain
   * state an asset's rows read) XOR-ed into that asset's fingerprint, so they
   * re-mark exactly the buckets holding the asset.
   */
  assetInputs?: string
  /** Which source buckets may be computed this cycle at all (a cut, a coverage gate). */
  gate: string
  /** Further output columns, from `src`. */
  columns?: string
}

/** The buckets a fold must recompute this cycle, oldest first (the rules are the section note's). */
export function staleBucketsSql(spec: StaleBucketsSpec): string {
  // ClickHouse computes a CTE again at every mention, so `src` is mentioned once: a
  // bucket's fingerprint is worked out on its row. The registry fingerprint is hashed
  // once per distinct asset, over the watermarks' own asset lists, and XOR-ed per
  // bucket. asset_fps is ONE sorted array of (asset, hash) pairs: two arrays read
  // separately need not list the assets in the same order, which would pair an asset
  // with another's hash and mark every bucket stale.
  if (spec.valued && !spec.assetSources?.length) throw new Error('a valued fold names its asset sources')
  const assets = (spec.assetSources ?? []).map(t => `SELECT arrayJoin(assets) AS a FROM ${t}`).join(' UNION ALL ')
  const assetFp = spec.assetInputs
    ? `SELECT x.a AS a, bitXor(${valuationRegistryFingerprintSql('x.a')}, ai.fp) AS h
      FROM (SELECT DISTINCT a FROM (${assets})) AS x
      LEFT JOIN ${spec.assetInputs} AS ai ON ai.a = x.a`
    : `SELECT a, ${valuationRegistryFingerprintSql('a')} AS h
      FROM (SELECT DISTINCT a FROM (${assets}))`
  const assetFps = spec.valued ? `,
    (SELECT arraySort(groupArray((a, h))) FROM (
      ${assetFp}
    )) AS asset_fps` : ''
  const bucketFp = spec.valued
    ? `arrayReduce('groupBitXor', arrayMap(x -> transform(x, asset_fps.1, asset_fps.2, toUInt64(0)), bucket_assets))`
    : `toUInt64(${spec.bucketFingerprint ?? '0'})`
  const current = spec.fingerprintExtra ? `bitXor(src.fp, ${spec.fingerprintExtra})` : 'src.fp'
  const fingerprintMoved = spec.valued || spec.bucketFingerprint ? `\n         OR der.fp_min != ${current} OR der.fp_max != ${current}` : ''
  return `
    WITH ${spec.with}${assetFps}
    SELECT toString(src.bucket) AS bucket, toString(src.src_ingest) AS src_ingest, toString(${current}) AS fingerprint,
           der.n = 0 AS empty,
           src.src_ingest <= now() - INTERVAL ${INGEST_SETTLE_SECONDS} SECOND AS settled${spec.columns ? `,\n           ${spec.columns}` : ''}
    FROM (SELECT *, ${bucketFp} AS fp FROM src) AS src
    LEFT JOIN (${spec.derived}) AS der ON der.bucket = src.bucket
    -- ClickHouse LEFT JOINs fill a miss with type defaults (this client leaves
    -- join_use_nulls off), so a bucket the fold holds nothing for has n = 0 and an
    -- epoch der_computed, never NULL.
    WHERE ${spec.gate}
      AND (der.n = 0
         OR src.src_ingest > der.der_computed - INTERVAL ${INGEST_SETTLE_SECONDS} SECOND${fingerprintMoved})
    ORDER BY src.bucket`
}

/**
 * A bucket whose inputs fold to no row at all (only aToken wraps, or only
 * unpriced trades, say) leaves nothing to compare, so it would read as never
 * computed on every cycle. Each process remembers the watermark and fingerprint
 * it computed such a bucket at, and whether it had settled (in memory, not a
 * completion-marker table), and skips it until one of them moves: a bucket computed
 * while its rows were landing is computed once more when they have settled, not on
 * every cycle until then. A restart costs one extra pass per such bucket.
 */
const foldedEmptyBuckets = new Map<string, Map<string, string>>()

const emptyMark = (b: StaleBucket) => `${b.src_ingest}|${b.fingerprint}|${Number(b.settled) ? 'settled' : 'early'}`

/** The candidates still to compute once the empty buckets this process already computed at the same mark are dropped. */
export function bucketsToFold<T extends StaleBucket>(candidates: readonly T[], foldedEmpty: ReadonlyMap<string, string>): T[] {
  return candidates.filter(c => !(Number(c.empty) && foldedEmpty.get(c.bucket) === emptyMark(c)))
}

/** Buckets grouped by month partition, oldest month first. */
export function bucketsByPartition<T>(buckets: readonly T[], keyOf: (b: T) => string, partitionOf: (key: string) => string): Array<[string, T[]]> {
  const months = new Map<string, T[]>()
  for (const b of buckets) {
    const p = partitionOf(keyOf(b))
    const list = months.get(p)
    if (list) list.push(b)
    else months.set(p, [b])
  }
  return [...months.entries()].sort(([a], [b]) => a.localeCompare(b))
}

export interface BucketFoldPublication<T extends StaleBucket> {
  model: string
  /** The live table; its `${table}_staging` twin is declared beside it. */
  table: string
  partitionOf: (bucket: string) => string
  /** Copies the live month's rows of every bucket not in `buckets` into the twin. */
  keptRowsSql: (live: string, staging: string, partition: string, buckets: readonly string[]) => string
  /** The recomputed buckets' INSERT into the twin; null when the month cannot be computed this cycle. */
  insert?: (partition: string, buckets: readonly T[], staging: string) => { query: string; query_params?: Record<string, unknown> } | null
  /** In place of `insert`, for a fold whose month takes several statements: writes the recomputed buckets into the twin, returning the rows written. */
  write?: (partition: string, buckets: readonly T[], staging: string) => Promise<number>
}

/**
 * Republishes every month holding a stale bucket, oldest first (so the computed
 * set below a fold's cut stays a contiguous prefix), and returns the rows the
 * recomputed buckets wrote.
 */
async function republishBuckets<T extends StaleBucket>(
  client: ClickHouseClient, fold: BucketFoldPublication<T>, candidates: readonly T[],
): Promise<number> {
  const { model, table: live } = fold
  const foldedEmpty = foldedEmptyBuckets.get(live) ?? new Map<string, string>()
  foldedEmptyBuckets.set(live, foldedEmpty)
  const stale = bucketsToFold(candidates, foldedEmpty)
  if (!stale.length) return 0
  const staging = `${live}_staging`
  if (await stagingBusy(client, staging)) {
    console.log(`[derivations] ${model} skipped: ${staging} busy in another process`)
    return 0
  }
  let rows = 0
  for (const [p, buckets] of bucketsByPartition(stale, b => b.bucket, fold.partitionOf)) {
    const insert = fold.insert?.(p, buckets, staging)
    if (fold.insert && !insert) continue
    // DROP PARTITION on an absent partition is a no-op; a twin left half-filled by
    // a crashed run never contributes rows.
    await client.command({ query: `ALTER TABLE ${staging} DROP PARTITION ${p}` })
    await client.command({ query: fold.keptRowsSql(live, staging, p, buckets.map(b => b.bucket)) })
    const written = insert
      ? Number((await client.command(insert)).summary?.written_rows ?? 0)
      : await fold.write!(p, buckets, staging)
    await client.command({ query: `ALTER TABLE ${live} REPLACE PARTITION ${p} FROM ${staging}` })
    await client.command({ query: `ALTER TABLE ${staging} DROP PARTITION ${p}` })
    // Only after the swap, so a month that threw anywhere above stays stale.
    for (const b of buckets) foldedEmpty.set(b.bucket, emptyMark(b))
    rows += written
  }
  return rows
}

// ─────────────────────── hourly folds of pool_swap_legs ───────────────────────
// pool_swap_hourly and the three USD volume models (pool_volume_hourly,
// asset_volume_hourly, routed_volume_hourly; their SQL is services/volumeHourly.ts)
// are progressive bucket folds of pool_swap_legs whose bucket is a chain-time hour.
//
// Why jobs and not MVs: pool_swap_legs is a ReplacingMergeTree, so the legs must
// be DEDUPLICATED BEFORE they are summed, and an insert-trigger MV cannot do a
// cross-row deduplication (pool_swap_hourly's declaration in
// clickhouse/schema/006_public.sql carries the full argument); the volume folds
// add an ASOF price join and the Omnipool's next-fill window.
//
//  * The watermarks. pool_swap_hour_watermarks (an MV over pool_swap_legs, so
//    every leg source feeds it, the uniswap_v3_legs job's inserts included) holds
//    per hour the newest leg ingest time and the hour's asset set; the uniswap_v3_legs
//    job stamps its legs a cycle after the chain wrote their block, which the
//    settle margin absorbs.
//  * The cut. Every row is a CLOSED hour: the hour the newest raw row sits in is still
//    filling and never written. A volume fold also stops at the price pipeline's
//    head hour, its newest block's: a leg is valued at the candle closed by its own
//    time, and writing it before that candle exists would bake a 0 USD. The block is
//    the proof because the pipeline writes a batch's price rows, and with them the
//    candles, before its blocks. The newest candle is none: a block that moves no
//    pool has no price row, so an hour may start with minutes of blocks and no
//    candle, and its trades carry the last close. Coverage only grows upward, so
//    each newly closed (and priced) hour is folded on the next cycle, and the
//    oldest stale month is published first, so the folded set stays a contiguous
//    prefix below the cut and readers split at max(hour) + 1 hour. For the same reason a
//    volume fold never writes an hour below the price pipeline's FLOOR
//    (PRICED_FLOOR_SQL): on a fresh database, or while price backfill trails
//    the legs, such an hour waits until the priced range descends past it.
//  * What does not re-mark: a repaired or late candle, and a backfilled
//    SetFeeProtocol below swaps already folded. Neither is a leg ingest; the hours
//    they touch need their rows dropped by hand to refold.
// The volume folds bake valuation into every row, so they carry the needsAssets
// registry guard in the runner, like account_trade_volume and revenue_events.

export const POOL_SWAP_HOUR_WATERMARKS_TABLE = 'price_data.pool_swap_hour_watermarks'
const POOL_SWAP_HOURLY_TABLE = 'price_data.pool_swap_hourly'

/** One hourly fold: its table (and `${table}_staging` twin), its source index, its SQL. */
export interface HourlyFold {
  model: string
  table: string
  watermarks: string
  /** Valued at event time: priced cut, candle window, registry fingerprint per row. */
  valued: boolean
  insert: (partition: string, hours: readonly FoldHour[], target: string) => string
  /**
   * The rows the staleness check reads a held hour from, when not every row: a
   * fold that writes a marker row per hour (pair_volume_5min) names it, so the
   * check reads one row per hour off the key prefix instead of the whole table.
   */
  heldRows?: string
}

/**
 * The first hour a fold does not write: the one the chain is in (still filling), or
 * for a valued fold the newest priced block's if older. Every raw_events row moves
 * revenue_hour_watermarks, so its newest hour is the raw head's: a quiet hour closes
 * with the next hour's first block, not with its first swap.
 */
export function hourlyFoldCutSql(fold: Pick<HourlyFold, 'watermarks' | 'valued'>): string {
  const rawHour = `(SELECT max(hour) FROM ${REVENUE_HOUR_WATERMARKS_TABLE})`
  const openHour = fold.watermarks === REVENUE_HOUR_WATERMARKS_TABLE ? rawHour : `greatest((SELECT max(hour) FROM ${fold.watermarks}), ${rawHour})`
  if (!fold.valued) return openHour
  // blocks is partitioned on block_timestamp, so its max is answered from part metadata.
  return `least(${openHour}, toStartOfHour((SELECT max(block_timestamp) FROM price_data.blocks)))`
}

/**
 * The first instant a valued fold may value: the price pipeline's floor, the
 * later of its oldest block's hour and the close of its oldest candle (a fill is
 * valued at a candle closed by its own time). Below it a leg has no price to be
 * valued at, and neither a price row nor a candle carries an ingest time that
 * could re-mark the bucket once prices are backfilled beneath it, so the bucket
 * waits (it holds no row, so it stays a candidate) until the priced range covers
 * it. The epoch rows — the genesis block's 1970 timestamp, a 1970 candle — are no
 * coverage: the 197001 partition holds nothing else, and filtering on the
 * partition rather than the column lets the blocks floor come from part metadata
 * instead of a 15 M-row scan. An aggregating table offers no such shortcut, so the
 * oldest candle is read from the oldest month alone, which the part list names.
 */
export const PRICED_FLOOR_SQL = `greatest(
    toStartOfHour((SELECT min(block_timestamp) FROM price_data.blocks WHERE _partition_id != '197001')),
    (SELECT min(interval_start) FROM price_data.ohlc_1h WHERE _partition_id = (
      SELECT min(partition_id) FROM system.parts
      WHERE database = 'price_data' AND table = 'ohlc_1h' AND active AND rows > 0 AND partition_id != '197001')) + INTERVAL 1 HOUR)`

/**
 * The hours a fold must recompute this cycle, oldest first: staleBucketsSql over
 * the hourly watermark index and the fold's own hours, gated on the cut (and, for
 * a valued fold, the price floor).
 */
export function hourlyFoldStaleHoursSql(fold: HourlyFold): string {
  return staleBucketsSql({
    with: `${hourlyFoldCutSql(fold)} AS cut,${fold.valued ? `
    ${PRICED_FLOOR_SQL} AS floor,` : ''}
    src AS (
      SELECT hour AS bucket, max(src_ingest) AS src_ingest, groupUniqArrayArray(assets) AS bucket_assets
      FROM ${fold.watermarks}
      GROUP BY hour
    )`,
    derived: `SELECT hour AS bucket, count() AS n, max(computed_at) AS der_computed${fold.valued ? ', min(registry_fp) AS fp_min, max(registry_fp) AS fp_max' : ''}
      FROM ${fold.table}${fold.heldRows ? `
      WHERE ${fold.heldRows}` : ''}
      GROUP BY hour`,
    valued: fold.valued,
    assetSources: [fold.watermarks],
    gate: fold.valued ? 'src.bucket < cut AND src.bucket >= floor' : 'src.bucket < cut',
  })
}

/** An hour's month partition. */
export const hourPartition = (hour: string): string => hour.slice(0, 4) + hour.slice(5, 7)

/** The rows of a month that survive its republication: every hour not being recomputed. */
function keptHourRowsSql(live: string, staging: string, partition: string, hours: readonly string[]): string {
  return `INSERT INTO ${staging} SELECT * FROM ${live}
    WHERE toYYYYMM(hour) = ${partition}
      AND hour NOT IN (${hours.map(h => `toDateTime('${h}')`).join(', ')})`
}

export async function runHourlyFold(client: ClickHouseClient, fold: HourlyFold): Promise<DerivationResult> {
  const { model } = fold
  if (fold.valued && !allExplorerAssets().length) {
    console.log(`[derivations] ${model} skipped: asset registry empty`)
    return { model, rows: 0 }
  }
  const res = await client.query({ query: hourlyFoldStaleHoursSql(fold), format: 'JSONEachRow' })
  const stale = await res.json<StaleBucket>()
  if (!stale.length) return { model, rows: 0 }
  // One cut for the whole cycle: every candle window below is anchored on it.
  let cutSeconds = 0
  if (fold.valued) {
    const cutRes = await client.query({ query: `SELECT toString(${hourlyFoldCutSql(fold)}) AS cut`, format: 'JSONEachRow' })
    const cut = (await cutRes.json<{ cut: string }>())[0]?.cut
    if (!cut) return { model, rows: 0 }
    cutSeconds = chTimestampSeconds(cut)
  }
  const rows = await republishBuckets(client, {
    model,
    table: fold.table,
    partitionOf: hourPartition,
    keptRowsSql: keptHourRowsSql,
    insert: (p, hours, staging) => {
      const params = fold.valued ? volumeHourlyPriceParams(p, cutSeconds) : null
      // Every stale hour lies below the cut, so a valued month always has a window.
      if (fold.valued && !params) return null
      const query = fold.insert(p, hours.map(h => ({ hour: h.bucket, fingerprint: h.fingerprint })), staging)
      return params ? { query, query_params: params } : { query }
    },
  }, stale)
  return { model, rows }
}

/**
 * The candle window a month's valuation reads: the public surfaces' anchored
 * window (ANCHORED_PRICE_WINDOW), anchored on the month's end — or the cut, in
 * the live month — and spanning the month, so the staleness lookback is
 * PRICE_LOOKBACK_DAYS before the month's first hour whichever of its hours are
 * folded: a leg's value depends on its month alone.
 */
export function volumeHourlyPriceParams(partition: string, cutSeconds: number): { anchor: string; hours: number } | null {
  const { startSeconds, endSeconds } = monthBounds(partition)
  if (cutSeconds <= startSeconds) return null
  const anchorSeconds = Math.min(cutSeconds, endSeconds)
  return { anchor: chTimestamp(anchorSeconds), hours: Math.ceil((anchorSeconds - startSeconds) / 3_600) }
}

// pool_swap_hourly: pool_swap_legs folded to one row per (venue, pool_key,
// asset_id, leg_kind, fee_dest, fee_recipient, hour) — the pre-aggregate the
// leg-SUM consumers read instead of scanning the 65 M-leg projection. It stores
// RAW integer amounts and no valuation, so it depends on neither the price
// pipeline nor the registry and an hour is foldable the moment it closes.
//
// The inner GROUP BY is pool_swap_legs' own ORDER BY — its ReplacingMergeTree
// replacement key — so a replayed range contributes each leg exactly once, and
// because the aggregation runs in the table's stored order it streams rather than
// building a hash table (optimize_aggregation_in_order). Summing first and
// deduplicating afterwards would double a replayed hour. The outer sum is
// Decimal256 and the stored value a String, matching pool_swap_legs' own
// convention: an hour of 18-decimal legs passes 2^64 routinely and no float may
// touch it. leg_count counts DEDUPLICATED legs, so a row's arithmetic is
// checkable against raw.
export function poolSwapHourlyInsertSql(partition: string, hours: readonly FoldHour[], target: string): string {
  return `INSERT INTO ${target} (venue, pool_key, asset_id, leg_kind, fee_dest, fee_recipient, hour, amount_sum, leg_count, computed_at)
    SELECT venue, pool_key, asset_id, leg_kind, fee_dest, fee_recipient, hour,
           toString(sum(toDecimal256(amount, 0))) AS amount_sum,
           count() AS leg_count,
           now() AS computed_at
    FROM (
      SELECT venue, pool_key, block_height, event_index, leg_kind, leg_index,
             argMax(asset_id, ingested_at) AS asset_id,
             argMax(amount, ingested_at) AS amount,
             argMax(fee_dest, ingested_at) AS fee_dest,
             argMax(fee_recipient, ingested_at) AS fee_recipient,
             toStartOfHour(min(block_timestamp)) AS hour
      FROM price_data.pool_swap_legs
      WHERE ${hourLegsPredicate(partition, hours.map(h => h.hour))}
      GROUP BY venue, pool_key, block_height, event_index, leg_kind, leg_index
    )
    GROUP BY venue, pool_key, asset_id, leg_kind, fee_dest, fee_recipient, hour
    SETTINGS optimize_aggregation_in_order = 1`
}

export const POOL_SWAP_HOURLY_FOLD: HourlyFold = {
  model: 'pool_swap_hourly', table: POOL_SWAP_HOURLY_TABLE, watermarks: POOL_SWAP_HOUR_WATERMARKS_TABLE,
  valued: false, insert: poolSwapHourlyInsertSql,
}

// MEASURED folding a whole month (2026-09, 2.2 M legs): 1.9 s / 6.0 CPU-s for
// pool_volume_hourly and 1.1 s / 4.1 CPU-s for asset_volume_hourly; the routed
// fold is the heaviest — the netting carries every venue's legs through the
// per-trade stage — at 22.8 s / 2.63 GiB peak for the busiest month (2025-05,
// 4.67 M legs). A cycle folds an hour or two.
export const POOL_VOLUME_HOURLY_FOLD: HourlyFold = {
  model: 'pool_volume_hourly', table: POOL_VOLUME_HOURLY_TABLE, watermarks: POOL_SWAP_HOUR_WATERMARKS_TABLE,
  valued: true, insert: poolVolumeHourlyInsertSql,
}
export const ASSET_VOLUME_HOURLY_FOLD: HourlyFold = {
  model: 'asset_volume_hourly', table: ASSET_VOLUME_HOURLY_TABLE, watermarks: POOL_SWAP_HOUR_WATERMARKS_TABLE,
  valued: true, insert: assetVolumeHourlyInsertSql,
}
export const ROUTED_VOLUME_HOURLY_FOLD: HourlyFold = {
  model: 'routed_volume_hourly', table: ROUTED_VOLUME_HOURLY_TABLE, watermarks: POOL_SWAP_HOUR_WATERMARKS_TABLE,
  valued: true, insert: routedVolumeHourlyInsertSql,
}

// pair_volume_5min: the trades between two assets per 5-minute bucket (the pair
// candles' volume; services/pairVolume.ts). The routed fold's netting with the
// endpoint amounts carried, so it costs what that fold costs; one marker row per
// folded hour is what the staleness check reads.
export const PAIR_VOLUME_5MIN_FOLD: HourlyFold = {
  model: 'pair_volume_5min', table: PAIR_VOLUME_5MIN_TABLE, watermarks: POOL_SWAP_HOUR_WATERMARKS_TABLE,
  valued: true, insert: pairVolume5minInsertSql, heldRows: 'asset_lo = 0 AND asset_hi = 0',
}

export const runPoolSwapHourly = (client: ClickHouseClient) => runHourlyFold(client, POOL_SWAP_HOURLY_FOLD)
export const runPairVolume5min = (client: ClickHouseClient) => runHourlyFold(client, PAIR_VOLUME_5MIN_FOLD)
export const runPoolVolumeHourly = (client: ClickHouseClient) => runHourlyFold(client, POOL_VOLUME_HOURLY_FOLD)
export const runAssetVolumeHourly = (client: ClickHouseClient) => runHourlyFold(client, ASSET_VOLUME_HOURLY_FOLD)
export const runRoutedVolumeHourly = (client: ClickHouseClient) => runHourlyFold(client, ROUTED_VOLUME_HOURLY_FOLD)

// ───────────────────────── account_trade_volume ─────────────────────────
// Per-account NET trade volume: routed/DCA trades collapsed to their net
// input/output so intermediate routing hops are not double-counted. The netting
// is a per-trade cross-row aggregation with a block-time ohlc valuation, so it
// cannot be a plain per-row MV. It is a progressive bucket fold whose bucket is
// ACCOUNT_TRADE_VOLUME_BUCKET_BLOCKS blocks (the netting/valuation SQL, the bucket
// grain and why it is self-contained live in services/accountTradeVolume.ts):
//
//  * The watermarks. account_trade_volume_watermarks holds per bucket the newest
//    ingest time, newest block, block-time span and asset set of every source row
//    the netting reads: an MV over raw_events (the swaps of both eras, the DCA
//    executions and OTC fill events that key and orient them, the ICE fills and
//    the pot's transfer legs — the intent and transfer tables the netting reads
//    are MV projections of those same raw rows) and one over raw_evm_logs for the
//    v3 pools' Swap logs, which flags the bucket as holding direct v3 swaps.
//  * Dependency lateness. An ICE fill nets only once its intent's order
//    (intent_orders, keyed by intent id, written at the order's own block) is
//    indexed, so an order landing after its fill — a backward backfill reaches the
//    fill first — must re-mark the FILL's bucket. No insert-trigger MV can find
//    that bucket (it is a join), so the staleness query joins the fills' buckets
//    to their orders' ingest times; both tables are small (tens of thousands of
//    rows). The same read tells which buckets hold a DCA completion, the one fill
//    whose amounts the netting has to work out.
//  * The fingerprint. The bucket's asset set, plus — for a bucket with direct v3
//    swaps — the v3 pools' tokens and fee tiers, their resolved assets and those
//    assets' own valuation fingerprints, so a pool, token mapping or registry
//    change re-values exactly the buckets it touches.
//  * The gate. A bucket is computed once the price pipeline covers it: its
//    earliest source row at or after the priced floor (PRICED_FLOOR_SQL) and its
//    newest source block at or below the priced head (price_data.blocks, which the
//    price pipeline writes per block it prices). Computing earlier would value
//    its trades against candles that do not exist yet, and drop them (HAVING
//    volume_usd > 0). Price coverage descends contiguously (supervisor) and
//    follows the raw head, so the still-filling head bucket is recomputed every
//    cycle while raw lands in it and the model trails the chain by about a cycle.
//  * computed_at is the instant the cycle read the watermarks, not the insert's
//    own clock, so every row ingested after the read — even mid-cycle — compares
//    newer and re-marks its bucket.
// What does not re-mark: a repaired or late candle (not a source ingest). Its
// buckets need their rows dropped by hand to recompute.

const ACCOUNT_TRADE_VOLUME_TABLE = 'price_data.account_trade_volume'
export const ACCOUNT_TRADE_VOLUME_WATERMARKS_TABLE = 'price_data.account_trade_volume_watermarks'

/**
 * A stale account_trade_volume bucket, with the oldest and newest source block times
 * its candle window is bounded by, and 1 where it holds an Intent.DcaCompleted.
 */
interface TradeVolumeStaleBucket extends StaleBucket { src_min_ts: string; src_max_ts: string; completions: number }

/** The fingerprint of every v3 input outside the Swap logs, valuation of the resolved assets included. */
function tradeVolumeV3InputsCte(): string {
  const a0 = v3TokenAssetSql('t0.asset_id', 'p.token0')
  const a1 = v3TokenAssetSql('t1.asset_id', 'p.token1')
  return `${V3_TOKEN_ASSETS_CTE},
    ${V3_POOLS_CTE},
    v3_inputs AS (
      SELECT groupBitXor(cityHash64(p.pool_address, p.token0, p.token1, p.fee, ${a0}, ${a1},
               ${valuationRegistryFingerprintSql(a0)}, ${valuationRegistryFingerprintSql(a1)})) AS fp
      FROM pools AS p
      LEFT JOIN token_assets AS t0 ON t0.addr = lower(p.token0)
      LEFT JOIN token_assets AS t1 ON t1.addr = lower(p.token1)
    )`
}

/** The account_trade_volume buckets to recompute this cycle (the section note's rules), oldest first. */
export function accountTradeVolumeStaleBucketsSql(table = ACCOUNT_TRADE_VOLUME_TABLE): string {
  const B = ACCOUNT_TRADE_VOLUME_BUCKET_BLOCKS
  return staleBucketsSql({
    with: `${PRICED_FLOOR_SQL} AS priced_from,
    (SELECT max(block_height) FROM price_data.blocks) AS priced_to,
    wm AS (
      SELECT bucket, max(src_ingest) AS wm_ingest, max(src_maxb) AS src_maxb,
             min(src_min_ts) AS src_min_ts, max(src_max_ts) AS src_max_ts,
             groupUniqArrayArray(assets) AS bucket_assets, max(v3) AS v3
      FROM ${ACCOUNT_TRADE_VOLUME_WATERMARKS_TABLE}
      GROUP BY bucket
    ),
    late_orders AS (
      -- The newest order ingest behind each bucket's ICE fills. No DISTINCT on the
      -- fills: a max needs none, and hashing (UInt128 id, block) pairs took most of
      -- the statement's time. A LEFT JOIN, so a completion whose order is not indexed
      -- yet still counts as one; its missing order reads as the epoch.
      SELECT intDiv(f.block_height, ${B}) AS bucket, max(o.order_ingest) AS dep_ingest,
             max(f.event_name = 'Intent.DcaCompleted') AS completions
      FROM (SELECT intent_id, block_height, event_name FROM price_data.intent_events
            WHERE event_name IN (${INTENT_FILL_EVENTS}) AND block_height >= ${ICE_MIN_BLOCK}) AS f
      LEFT JOIN (SELECT intent_id, max(ingested_at) AS order_ingest FROM price_data.intent_orders GROUP BY intent_id) AS o
        ON o.intent_id = f.intent_id
      GROUP BY bucket
    ),
    src AS (
      SELECT wm.bucket AS bucket, greatest(wm.wm_ingest, lo.dep_ingest) AS src_ingest, wm.src_maxb AS src_maxb,
             wm.src_min_ts AS src_min_ts, wm.src_max_ts AS src_max_ts, wm.bucket_assets AS bucket_assets, wm.v3 AS v3,
             lo.completions AS completions
      FROM wm
      LEFT JOIN late_orders AS lo ON lo.bucket = wm.bucket
    ),
    ${tradeVolumeV3InputsCte()}`,
    derived: `SELECT intDiv(block_height, ${B}) AS bucket, count() AS n, max(computed_at) AS der_computed,
             min(registry_fp) AS fp_min, max(registry_fp) AS fp_max
      FROM ${table}
      GROUP BY bucket`,
    valued: true,
    assetSources: [ACCOUNT_TRADE_VOLUME_WATERMARKS_TABLE],
    fingerprintExtra: `if(src.v3 = 1, (SELECT fp FROM v3_inputs), toUInt64(0))`,
    gate: 'src.src_min_ts >= priced_from AND priced_to >= src.src_maxb',
    columns: 'toString(src.src_min_ts) AS src_min_ts, toString(src.src_max_ts) AS src_max_ts, src.completions AS completions',
  })
}

/** The rows of a month that survive its republication: every bucket not being recomputed. */
export function keptTradeRowsSql(live: string, staging: string, partition: string, buckets: readonly string[]): string {
  return `INSERT INTO ${staging} SELECT * FROM ${live}
    WHERE toYYYYMM(toDateTime(block_height * 12)) = ${partition}
      AND intDiv(block_height, ${ACCOUNT_TRADE_VOLUME_BUCKET_BLOCKS}) NOT IN (${buckets.join(', ')})`
}

// The netting SQL bakes in per-asset decimal factors and the price-alias universe,
// so an empty registry (fresh DB before assets are indexed, or a failed
// loadExplorerAssets — the runner also skips this job on load failure) must not
// bake wrongly-valued buckets: bail out instead.
export async function runAccountTradeVolume(client: ClickHouseClient, table = ACCOUNT_TRADE_VOLUME_TABLE): Promise<DerivationResult> {
  const model = 'account_trade_volume'
  if (!allExplorerAssets().length) {
    console.log('[derivations] account_trade_volume skipped: asset registry empty')
    return { model, rows: 0 }
  }
  // Read BEFORE the watermarks, so it is no later than anything they reveal.
  const nowRes = await client.query({ query: 'SELECT toString(now()) AS t', format: 'JSONEachRow' })
  const computedAt = (await nowRes.json<{ t: string }>())[0]?.t
  if (!computedAt) return { model, rows: 0 }
  const res = await client.query({ query: accountTradeVolumeStaleBucketsSql(table), format: 'JSONEachRow' })
  const stale = await res.json<TradeVolumeStaleBucket>()
  const rows = await republishBuckets(client, {
    model,
    table,
    partitionOf: bucketPartition,
    keptRowsSql: keptTradeRowsSql,
    write: async (p, buckets, staging) => {
      // Only a definite 0 in every bucket leaves the completions out.
      const completions = !buckets.every(b => Number(b.completions) === 0)
      const written = await client.command({
        query: accountTradeVolumeInsertSql(p, buckets, staging, {
          computedAt,
          minBlockTime: buckets.map(b => b.src_min_ts).sort()[0],
          maxBlockTime: buckets.map(b => b.src_max_ts).sort().at(-1),
          completions,
        }),
      })
      if (!completions) {
        // One that landed since the staleness check may be booked as 0 in the twin.
        // Thrown before the swap, so nothing is published; the landing itself brings
        // on the next pass, whose staleness check sees the completion.
        const res = await client.query({ query: tradeVolumeCompletionsSql(p, buckets.map(b => b.bucket)), format: 'JSONEachRow' })
        if ((await res.json<{ n: string }>())[0]?.n !== '0') throw new Error('a DCA completion landed while its bucket was computed without one')
      }
      return Number(written.summary?.written_rows ?? 0)
    },
  }, stale)
  return { model, rows }
}

// ───────────────────────── uniswap_v3_legs ─────────────────────────
// Every swap in a concentrated-liquidity pool reaches pool_swap_legs (the public/data
// API's fill source) through this job, from the pool's own Swap log. Not the Broadcast
// MV, for two reasons: the runtime's `UniswapV3` Broadcast names the SwapRouter as
// filler and never the pool (pool_swap_legs_mv excludes the kind), and a direct EVM
// swap emits no Broadcast at all. A job rather than an MV because the leg needs the
// pool's tokens (a JOIN on uniswap_v3_pools, filled by a sibling MV of the same raw
// insert — order between MVs is not defined) and the registry's token → asset map.
// Legs: in, out, and the LP fee (amount_in × fee / 1e6, kept by the pool). The
// swapper is the log's recipient in its ETH-prefixed account form. op_key: a
// Router-routed hop takes the route's Router id from the `UniswapV3` Swapped3 of the
// same extrinsic (matched on the input amount) so the route nets across its hops like
// every other venue's; a direct swap takes `evm:<block>:<event>` — unique per fill,
// so consumers that fold fills into trades by op_key see each as its own trade, and
// the prefix marks the source.
//
// Progressive, and it writes a leg only when it is new or its content changed:
//  * Which hours. The v3 Swap logs' own ingest time per hour (uniswap_v3_events is
//    a 17k-row table, so the per-hour max is read directly), raised by the
//    hour's routed-hop Swapped3 ingest time (uniswap_v3_hop_hour_watermarks),
//    against the watermark each hour was last examined at, remembered in memory:
//    a new, replayed or backfilled Swap or hop re-marks exactly its hour,
//    wherever it lies — never a forward block cursor, which would leave every
//    swap a backward backfill writes below the head unlegged. An hour whose
//    newest input is younger than INGEST_SETTLE_SECONDS is examined again next
//    cycle.
//  * Whole history when an input outside the logs moves: the pools' tokens and
//    fee tiers (uniswap_v3_pools) and the registry's EVM-address → asset map
//    decide every leg's asset, so their fingerprint is compared every cycle, and
//    a change — a pool or a token mapping arriving after its swaps, a remapped
//    token — or a process start (nothing remembered yet) examines every hour.
//  * Content diff. The hour's legs are recomputed and compared, per leg identity,
//    with the newest version already in pool_swap_legs (a hash over every content
//    column); only a missing or different leg is inserted. An unchanged leg is
//    never re-stamped, so a cycle with nothing new writes nothing and re-marks no
//    downstream hour. A written leg carries ingested_at = the insert's now(): it is
//    the version pool_swap_legs replaces on (a corrected leg must outrank the one
//    it supersedes, which a copied source time would tie), and it is what the
//    hourly folds and the other pool_swap_legs consumers compare their own
//    computed_at against — a source time would date the leg before folds that ran
//    without it, and they would never see it.
//  * Publication is a plain INSERT, not a REPLACE PARTITION: pool_swap_legs is
//    shared with the MVs that write every other venue's legs into the same
//    partitions. A leg that stops resolving (its pool or token mapping removed)
//    is not retracted; that would need a tombstone the table does not carry.

/** The hash a v3 leg's content is compared by, over every column but its identity and version. */
const V3_LEG_CONTENT = (alias: string) =>
  `cityHash64(${alias}.asset_id, ${alias}.amount, toString(${alias}.fee_dest), ${alias}.fee_recipient, ${alias}.swapper, ${alias}.op_key,
              ifNull(${alias}.extrinsic_index, 4294967295), ${alias}.block_timestamp)`

/**
 * Every v3 Swap hour with the newest ingest time among its inputs: the Swap logs
 * themselves, and the hour's `UniswapV3` Broadcast.Swapped3 events, whose Router
 * id and swapper a routed hop's op_key and swapper come from
 * (uniswap_v3_hop_hour_watermarks, MV-fed), so a raw_events repair of a hop
 * re-examines its hour however long after its log it lands.
 */
export function uniswapV3SwapHoursSql(): string {
  return `
    SELECT toString(s.log_hour) AS hour, toString(greatest(s.log_ingest, h.hop_ingest)) AS src_ingest,
           greatest(s.log_ingest, h.hop_ingest) <= now() - INTERVAL ${INGEST_SETTLE_SECONDS} SECOND AS settled
    FROM (
      SELECT toStartOfHour(block_timestamp) AS log_hour, max(ingested_at) AS log_ingest
      FROM price_data.uniswap_v3_events
      WHERE kind = 'pool' AND event_name = 'Swap'
      GROUP BY log_hour
    ) AS s
    -- A miss is the DateTime epoch (join_use_nulls off), which greatest() ignores.
    LEFT JOIN (
      SELECT hour, max(src_ingest) AS hop_ingest
      FROM price_data.uniswap_v3_hop_hour_watermarks
      GROUP BY hour
    ) AS h ON h.hour = s.log_hour
    ORDER BY s.log_hour`
}

/** The fingerprint of every leg input outside the Swap logs: each pool's tokens, fee tier and resolved assets. */
export function uniswapV3LegInputsFingerprintSql(): string {
  return `
    WITH ${V3_TOKEN_ASSETS_CTE},
    ${V3_POOLS_CTE}
    SELECT toString(groupBitXor(cityHash64(p.pool_address, p.token0, p.token1, p.fee,
             ${v3TokenAssetSql('t0.asset_id', 'p.token0')}, ${v3TokenAssetSql('t1.asset_id', 'p.token1')}))) AS fingerprint
    FROM pools AS p
    LEFT JOIN token_assets AS t0 ON t0.addr = lower(p.token0)
    LEFT JOIN token_assets AS t1 ON t1.addr = lower(p.token1)`
}

export function uniswapV3LegsInsertSql(partition: string, hours: readonly string[]): string {
  const span = hourLegsPredicate(partition, hours)
  return `INSERT INTO price_data.pool_swap_legs (venue, pool_key, block_height, event_index, leg_index, leg_kind, asset_id, amount, fee_dest, fee_recipient, swapper, op_key, extrinsic_index, block_timestamp, ingested_at)
WITH ${V3_TOKEN_ASSETS_CTE},
${V3_POOLS_CTE},
swap_logs AS (
  SELECT block_height, event_index, extrinsic_index, block_timestamp, contract_address, counterparty, amount0, amount1
  FROM price_data.uniswap_v3_events FINAL
  WHERE kind = 'pool' AND event_name = 'Swap' AND ${span}
),
routed AS (
  -- The Router routes that hopped through a v3 pool, keyed by extrinsic and input amount:
  -- the runtime emits one UniswapV3 Swapped3 per hop with the route's operationStack.
  -- Read only in the swaps' own blocks (primary-key point ranges).
  SELECT block_height, ifNull(extrinsic_index, 4294967295) AS ext,
         JSONExtractString(JSONExtractArrayRaw(args_json, 'inputs')[1], 'amount') AS amount_in,
         toUInt64OrZero(extractGroups(args_json, '"__kind":"Router","value":(\\d+)')[1]) AS router_id,
         JSONExtractString(args_json, 'swapper') AS swapper
  FROM price_data.raw_events
  WHERE event_name = 'Broadcast.Swapped3' AND ${span}
    AND block_height IN (SELECT block_height FROM swap_logs)
    AND JSONExtractString(args_json, 'fillerType', '__kind') = 'UniswapV3'
),
swaps AS (
  SELECT e.block_height AS block_height, e.event_index AS event_index, e.extrinsic_index AS extrinsic_index,
         ifNull(e.extrinsic_index, 4294967295) AS ext, e.block_timestamp AS block_timestamp,
         e.contract_address AS pool, e.counterparty AS recipient, e.amount0 AS amount0, e.amount1 AS amount1,
         p.token0 AS token0, p.token1 AS token1, p.fee AS fee,
         ${v3TokenAssetSql('t0.asset_id', 'p.token0')} AS asset0,
         ${v3TokenAssetSql('t1.asset_id', 'p.token1')} AS asset1
  FROM swap_logs AS e
  INNER JOIN pools AS p ON p.pool_address = e.contract_address
  LEFT JOIN token_assets AS t0 ON t0.addr = lower(p.token0)
  LEFT JOIN token_assets AS t1 ON t1.addr = lower(p.token1)
  WHERE asset0 != 4294967295 AND asset1 != 4294967295
),
hops AS (
  -- One row per (block, extrinsic, input amount): the Router id and swapper of the
  -- route hop that input names, if any.
  SELECT block_height, ext, amount_in, max(router_id) AS hop_router_id, max(swapper) AS hop_swapper
  FROM routed
  GROUP BY block_height, ext, amount_in
),
sided AS (
  SELECT s.*,
         if(s.amount0 > 0, s.asset0, s.asset1) AS asset_in, if(s.amount0 > 0, s.asset1, s.asset0) AS asset_out,
         toUInt256(if(s.amount0 > 0, s.amount0, s.amount1)) AS amount_in,
         toUInt256(abs(if(s.amount0 > 0, s.amount1, s.amount0))) AS amount_out,
         concat('0x45544800', substring(s.pool, 3, 40), '0000000000000000') AS pool_account,
         -- A swap no hop names joins the LEFT JOIN's defaults: id 0, swapper ''.
         h.hop_router_id AS router_id,
         h.hop_swapper AS routed_swapper,
         [tuple(toUInt8(1), asset_in, amount_in, '', ''),
          tuple(toUInt8(2), asset_out, amount_out, '', ''),
          tuple(toUInt8(3), asset_in, intDiv(amount_in * toUInt256(s.fee), toUInt256(1000000)), 'account', pool_account)] AS legs
  FROM swaps AS s
  LEFT JOIN hops AS h
    ON h.block_height = s.block_height AND h.ext = s.ext
   AND h.amount_in = toString(toUInt256(if(s.amount0 > 0, s.amount0, s.amount1)))
),
candidate AS (
  SELECT 'uniswapv3' AS venue, pool AS pool_key, block_height, event_index, toUInt16(leg_i - 1) AS leg_index,
         CAST(legs[leg_i].1 AS Enum8('in' = 1, 'out' = 2, 'fee' = 3)) AS leg_kind,
         legs[leg_i].2 AS asset_id, toString(legs[leg_i].3) AS amount, legs[leg_i].4 AS fee_dest, legs[leg_i].5 AS fee_recipient,
         multiIf(routed_swapper != '', routed_swapper,
                 recipient != '', concat('0x45544800', substring(recipient, 3, 40), '0000000000000000'),
                 '') AS swapper,
         if(router_id > 0, toString(router_id), concat('evm:', toString(block_height), ':', toString(event_index))) AS op_key,
         extrinsic_index, block_timestamp
  FROM sided
  ARRAY JOIN arrayEnumerate(legs) AS leg_i
),
written AS (
  -- The newest version of every v3 leg of these hours, as its content hash.
  SELECT l.pool_key AS pool_key, l.block_height AS block_height, l.event_index AS event_index,
         l.leg_kind AS leg_kind, l.leg_index AS leg_index,
         argMax(${V3_LEG_CONTENT('l')}, l.ingested_at) AS content
  FROM price_data.pool_swap_legs AS l
  WHERE l.venue = 'uniswapv3' AND ${span}
  GROUP BY l.pool_key, l.block_height, l.event_index, l.leg_kind, l.leg_index
)
SELECT c.venue, c.pool_key, c.block_height, c.event_index, c.leg_index, c.leg_kind, c.asset_id, c.amount,
       c.fee_dest, c.fee_recipient, c.swapper, c.op_key, c.extrinsic_index, c.block_timestamp, now() AS ingested_at
FROM candidate AS c
LEFT JOIN written AS w
  ON w.pool_key = c.pool_key AND w.block_height = c.block_height AND w.event_index = c.event_index
 AND w.leg_kind = c.leg_kind AND w.leg_index = c.leg_index
-- A leg never written has content 0 (the LEFT JOIN's type default).
WHERE w.content != ${V3_LEG_CONTENT('c')}
SETTINGS max_memory_usage = 2000000000, max_threads = 4`
}

const v3HoursExamined = new Map<string, string>()
let v3LegInputsExamined: string | null = null

export async function runUniswapV3Legs(client: ClickHouseClient): Promise<DerivationResult> {
  const model = 'uniswap_v3_legs'
  const fpRes = await client.query({ query: uniswapV3LegInputsFingerprintSql(), format: 'JSONEachRow' })
  const fingerprint = (await fpRes.json<{ fingerprint: string }>())[0]?.fingerprint ?? ''
  const res = await client.query({ query: uniswapV3SwapHoursSql(), format: 'JSONEachRow' })
  const all = await res.json<{ hour: string; src_ingest: string; settled: number }>()
  const everything = fingerprint !== v3LegInputsExamined
  const stale = all.filter(h => everything || !Number(h.settled) || v3HoursExamined.get(h.hour) !== h.src_ingest)
  let rows = 0
  for (const [p, hours] of bucketsByPartition(stale, h => h.hour, hourPartition)) {
    const startRes = await client.query({ query: 'SELECT toString(now()) AS t', format: 'JSONEachRow' })
    const start = (await startRes.json<{ t: string }>())[0]?.t ?? ''
    const written = await client.command({ query: uniswapV3LegsInsertSql(p, hours.map(h => h.hour)) })
    // The summary counts the MVs' rows over pool_swap_legs too, so the legs this
    // insert wrote are counted by their stamp (nothing else writes this venue).
    if (Number(written.summary?.written_rows ?? 0) > 0 && start) {
      const countRes = await client.query({
        query: `SELECT count() AS n FROM price_data.pool_swap_legs
                WHERE venue = 'uniswapv3' AND ${hourLegsPredicate(p, hours.map(h => h.hour))}
                  AND ingested_at >= toDateTime({start:String})`,
        query_params: { start },
        format: 'JSONEachRow',
      })
      rows += Number((await countRes.json<{ n: string }>())[0]?.n ?? 0)
    }
    // Only after the insert landed, so a failed month stays a candidate, and only
    // once settled, so the hour is examined once more after its logs stop landing.
    for (const h of hours) if (Number(h.settled)) v3HoursExamined.set(h.hour, h.src_ingest)
  }
  // Only once every hour was examined against it.
  v3LegInputsExamined = fingerprint
  return { model, rows }
}

// ───────────────────────── lp_lifecycle_events ─────────────────────────
// Both reconstructions below need the same thing: a handful of decoded fields
// from the Omnipool/XYK NFT + liquidity-mining lifecycle. That is a pure
// row-wise filter and decode, so it belongs in a materialized view rather than
// in a job — price_data.lp_lifecycle_events (clickhouse/schema) does the eight
// JSONExtract calls once at insert time and holds the ~880k decoded rows. The
// MV's predicate is the disjunction of the two WHERE clauses below; each job
// re-applies its own half against the decoded `collection` column so neither
// observes the other's rows. FINAL deduplicates a replayed range on the
// projection's (block_height, event_index) replacement key.
const LP_LIFECYCLE_SOURCE = 'price_data.lp_lifecycle_events FINAL'

// Every pass over history is bounded BEFORE it runs. Unbounded, a full-history
// read reaches most of the host's memory and the next container to allocate trips the kernel's
// global OOM killer, which takes ClickHouse — and with it every service on the
// box — down; the same work bounded stays near 3 GiB. This is the same clause
// every other full-history read in this module carries.
const FULL_HISTORY_SETTINGS = 'SETTINGS max_memory_usage = 2000000000, max_threads = 4'

/**
 * The two full reconstructions below re-read the whole ~880k-row lifecycle,
 * rebuild every interval in Node and EXCHANGE the table. That is the right shape
 * (a forward cursor is wrong while backfill fills lower blocks, and a shifted key
 * would leave stale rows) but it is pure waste on a cycle where the source has
 * not moved, which is most cycles. So each run first asks the source for its
 * ingest-time watermark and skips the rebuild when it matches the one the last
 * rebuild consumed — one cheap aggregate instead of a full recompute.
 *
 * In memory, not a completion-marker table: a restart costs one extra rebuild,
 * never one per cycle. A backfilled or corrected row carries a newer
 * `ingested_at`, so backward backfill still re-triggers the rebuild.
 */
const rebuiltFromWatermark = new Map<string, string>()

async function sourceWatermark(client: ClickHouseClient, table: string): Promise<string> {
  const res = await client.query({
    // The row count tells two batches of the same second apart.
    query: `SELECT concat(toString(max(ingested_at)), '|', toString(count())) AS w FROM ${table}`,
    format: 'JSONEachRow',
  })
  return String((await res.json<{ w: string | null }>())[0]?.w ?? '')
}

/** The source's watermark when `model` must be rebuilt from it; null when the last published rebuild already consumed exactly this one. */
async function fullRebuildIsCurrent(client: ClickHouseClient, model: string, sourceTable: string): Promise<string | null> {
  const watermark = await sourceWatermark(client, sourceTable)
  return watermark !== '' && rebuiltFromWatermark.get(model) === watermark ? null : watermark
}

// ─────────────────── omnipool_position_owner_intervals ───────────────────
// Bounded full recompute: load the complete Omnipool NFT + liquidity-mining
// lifecycle, reconstruct account-first ownership intervals with the pure
// buildOmnipoolOwnerIntervals domain function, and swap the result into the
// live table atomically (see atomicFullReplace).

export const OMNIPOOL_EVENT_KIND: Record<string, OwnerLifecycleKind> = {
  'Uniques.Issued': 'nft_issue',
  'Uniques.Transferred': 'nft_transfer',
  'Uniques.Burned': 'nft_burn',
  'Omnipool.PositionDestroyed': 'position_destroyed',
  'OmnipoolLiquidityMining.SharesDeposited': 'shares_deposited',
  'OmnipoolLiquidityMining.SharesRedeposited': 'shares_redeposited',
  'OmnipoolLiquidityMining.SharesWithdrawn': 'shares_withdrawn',
  'OmnipoolLiquidityMining.DepositDestroyed': 'deposit_destroyed',
}

interface OmnipoolRawRow {
  block: number
  extrinsic: number | null
  event: number
  ts: number
  event_name: string
  collection: string
  item: string
  positionId: string
  depositId: string
  owner: string
  from: string
  to: string
}

interface OmnipoolIntervalRow {
  account_id: string
  position_id: string
  ownership_kind: 'bare' | 'farmed'
  deposit_id: string
  valid_from_block: number
  valid_from_extrinsic: number
  valid_from_event: number
  valid_from_ts: number
  valid_to_block: number
  valid_to_extrinsic: number
  valid_to_event: number
  source_event_kind: string
  run_id: number
}

// The Omnipool half of lp_lifecycle_events. Exported so the schema/job coupling
// can be asserted without a live ClickHouse (see jobs.test.ts).
export function omnipoolLifecycleSelectSql(): string {
  return `
      SELECT
          block_height AS block,
          extrinsic_index AS extrinsic,
          event_index AS event,
          toUInt32(toUnixTimestamp(block_timestamp)) AS ts,
          event_name,
          collection,
          item,
          position_id AS positionId,
          deposit_id AS depositId,
          owner,
          from_account AS from,
          to_account AS to
      FROM ${LP_LIFECYCLE_SOURCE}
      WHERE event_name IN (
          'Uniques.Issued','Uniques.Transferred','Uniques.Burned',
          'Omnipool.PositionDestroyed',
          'OmnipoolLiquidityMining.SharesDeposited','OmnipoolLiquidityMining.SharesRedeposited',
          'OmnipoolLiquidityMining.SharesWithdrawn','OmnipoolLiquidityMining.DepositDestroyed')
        AND (event_name NOT IN ('Uniques.Issued','Uniques.Transferred','Uniques.Burned')
             OR collection IN ('1337','2584'))
      ORDER BY block_height, event_index
      ${FULL_HISTORY_SETTINGS}
    `
}

export async function runOmnipoolOwnerIntervals(client: ClickHouseClient): Promise<DerivationResult> {
  const model = 'omnipool_owner_intervals'
  const watermark = await fullRebuildIsCurrent(client, model, 'price_data.lp_lifecycle_events')
  if (watermark == null) return { model, rows: 0 }
  const runId = Date.now()
  const res = await client.query({ query: omnipoolLifecycleSelectSql(), format: 'JSONEachRow' })
  const rows = await res.json<OmnipoolRawRow>()

  const events: OwnerLifecycleEvent[] = rows.map(r => ({
    kind: OMNIPOOL_EVENT_KIND[r.event_name],
    collection: r.collection === '1337' ? '1337' : r.collection === '2584' ? '2584' : undefined,
    item: r.item || undefined,
    positionId: r.positionId || undefined,
    depositId: r.depositId || undefined,
    owner: r.owner || undefined,
    from: r.from || undefined,
    to: r.to || undefined,
    block: r.block,
    extrinsic: r.extrinsic ?? null,
    event: r.event,
    ts: r.ts,
  }))

  const intervals = buildOmnipoolOwnerIntervals(events)
  const intervalRows: OmnipoolIntervalRow[] = intervals.map(iv => ({
    account_id: iv.accountId,
    position_id: iv.positionId,
    ownership_kind: iv.ownershipKind,
    deposit_id: iv.depositId,
    valid_from_block: iv.validFrom.block,
    valid_from_extrinsic: iv.validFrom.extrinsic ?? -1,
    valid_from_event: iv.validFrom.event,
    valid_from_ts: iv.validFrom.ts,
    valid_to_block: iv.validTo?.block ?? 0,
    valid_to_extrinsic: iv.validTo ? (iv.validTo.extrinsic ?? -1) : 0,
    valid_to_event: iv.validTo?.event ?? 0,
    source_event_kind: iv.sourceEventKind,
    run_id: runId,
  }))

  const published = await atomicFullReplace(client, 'price_data.omnipool_position_owner_intervals', async stagingTable => {
    const BATCH = 50_000
    for (let i = 0; i < intervalRows.length; i += BATCH) {
      await client.insert({
        table: stagingTable,
        values: intervalRows.slice(i, i + BATCH),
        format: 'JSONEachRow',
      })
    }
  })
  // Only after the swap landed: a skipped or failed run must rebuild next cycle.
  if (published) rebuiltFromWatermark.set(model, watermark)
  return { model, rows: intervalRows.length }
}

// ─────────────────── xyk_farm_principal_intervals ───────────────────
// Bounded full recompute of collection-5389 farm deposits via the pure
// buildXykFarmIntervals domain function; result is swapped into the live
// table atomically (see atomicFullReplace).

export const XYK_FARM_EVENT_KIND: Record<string, XykFarmLifecycleKind> = {
  'Uniques.Issued': 'nft_issue',
  'Uniques.Transferred': 'nft_transfer',
  'Uniques.Burned': 'nft_burn',
  'XYKLiquidityMining.SharesDeposited': 'shares_deposited',
  'XYKLiquidityMining.SharesRedeposited': 'shares_redeposited',
  'XYKLiquidityMining.DepositDestroyed': 'deposit_destroyed',
}

interface XykFarmRawRow {
  block: number
  extrinsic: number | null
  event: number
  ts: number
  event_name: string
  item: string
  depositId: string
  owner: string
  from: string
  to: string
  lpToken: number
  amount: string
}

interface XykFarmIntervalRow {
  account_id: string
  deposit_id: string
  lp_asset_id: number
  principal_shares_raw: string
  valid_from_block: number
  valid_from_extrinsic: number
  valid_from_event: number
  valid_from_ts: number
  valid_to_block: number
  valid_to_extrinsic: number
  valid_to_event: number
  source_event_kind: string
  run_id: number
}

// The XYK-farm half of lp_lifecycle_events (see omnipoolLifecycleSelectSql).
export function xykFarmLifecycleSelectSql(): string {
  return `
      SELECT block_height AS block, extrinsic_index AS extrinsic, event_index AS event,
        toUInt32(toUnixTimestamp(block_timestamp)) AS ts, event_name,
        item, deposit_id AS depositId,
        owner, from_account AS from, to_account AS to,
        lp_token AS lpToken, amount
      FROM ${LP_LIFECYCLE_SOURCE}
      WHERE (event_name IN ('Uniques.Issued','Uniques.Transferred','Uniques.Burned') AND collection='5389')
         OR event_name IN ('XYKLiquidityMining.SharesDeposited','XYKLiquidityMining.SharesRedeposited','XYKLiquidityMining.DepositDestroyed')
      ORDER BY block_height, event_index
      ${FULL_HISTORY_SETTINGS}`
}

export async function runXykFarmIntervals(client: ClickHouseClient): Promise<DerivationResult> {
  const model = 'xyk_farm_intervals'
  const watermark = await fullRebuildIsCurrent(client, model, 'price_data.lp_lifecycle_events')
  if (watermark == null) return { model, rows: 0 }
  const runId = Date.now()
  const res = await client.query({ query: xykFarmLifecycleSelectSql(), format: 'JSONEachRow' })
  const rows = await res.json<XykFarmRawRow>()

  const events: XykFarmLifecycleEvent[] = rows.map(r => ({
    kind: XYK_FARM_EVENT_KIND[r.event_name],
    depositId: (r.event_name.startsWith('Uniques.') ? r.item : r.depositId) || '',
    owner: r.owner || undefined,
    from: r.from || undefined,
    to: r.to || undefined,
    lpAssetId: r.event_name.startsWith('XYKLiquidityMining.Shares') ? r.lpToken : undefined,
    principalShares: r.event_name.startsWith('XYKLiquidityMining.Shares') ? r.amount : undefined,
    block: r.block,
    extrinsic: r.extrinsic ?? null,
    event: r.event,
    ts: r.ts,
  }))

  const intervals = buildXykFarmIntervals(events)
  const intervalRows: XykFarmIntervalRow[] = intervals.map(iv => ({
    account_id: iv.accountId,
    deposit_id: iv.depositId,
    lp_asset_id: iv.lpAssetId,
    principal_shares_raw: iv.principalShares,
    valid_from_block: iv.validFrom.block,
    valid_from_extrinsic: iv.validFrom.extrinsic ?? -1,
    valid_from_event: iv.validFrom.event,
    valid_from_ts: iv.validFrom.ts,
    valid_to_block: iv.validTo?.block ?? 0,
    valid_to_extrinsic: iv.validTo ? (iv.validTo.extrinsic ?? -1) : 0,
    valid_to_event: iv.validTo?.event ?? 0,
    source_event_kind: iv.sourceEventKind,
    run_id: runId,
  }))

  const published = await atomicFullReplace(client, 'price_data.xyk_farm_principal_intervals', async stagingTable => {
    const BATCH = 50_000
    for (let i = 0; i < intervalRows.length; i += BATCH) {
      await client.insert({
        table: stagingTable,
        values: intervalRows.slice(i, i + BATCH),
        format: 'JSONEachRow',
      })
    }
  })
  if (published) rebuiltFromWatermark.set(model, watermark)
  return { model, rows: intervalRows.length }
}

// ─────────────────── xyk_lp_total_shares_history ───────────────────
// The total outstanding supply of each XYK LP (shareToken) as a step function over
// block height, from raw_balance_observations (no RPC): token issuance == sum of all
// holder balances, and substrate Tokens balances are captured from genesis, so
// cumulative net balance deltas reproduce issuance exactly. XYK.LiquidityAdded omits
// the minted-share amount, so events alone cannot do this.
//
// A progressive bucket fold (staleBucketsSql + republishBuckets) whose bucket is a
// POOL: a pool's supply is a function of its own share token's observations alone,
// so recomputing one pool is exactly a fresh build of it.
//  * Which pools. xyk_lp_share_watermarks (an MV over the observation projection)
//    holds each share token's newest observation ingest. A pool is recomputed when
//    the model holds no row for it, or when an observation of it was ingested
//    within INGEST_SETTLE_SECONDS of or after its computation — so a late,
//    replayed or backfilled observation re-marks exactly its pool, wherever its
//    block lies, and the other pools are never read.
//  * Replace, never add. A partition is a group of XYK_POOLS_PER_PARTITION
//    consecutive share-token ids, republished whole from the staging twin: the
//    group's other pools' rows, then the recomputed pools'. A block that vanished
//    from a pool's history is gone with it, and readers see the old group or the
//    new one, never a gap or two versions of a row.
// Why a job rather than request-time reconstruction from the observations: every
// reader wants per-pool totals (one pool, or an account's set), but the
// reconstruction's windowed walk over the projection's wide rows costs a reader
// 19 MiB and ~45 CPU-ms for one or two pools and 318 MiB and 2.7 CPU-s for an
// account holding 82 (measured 2026-10-02), against 0.4 MiB and 13 MiB from this
// table — at ~4k history reads a day, more than the fold costs, for a source whose
// share-token observations change a few hundred times a day.

const XYK_TOTAL_SHARES_TABLE = 'price_data.xyk_lp_total_shares_history'
export const XYK_LP_SHARE_WATERMARKS_TABLE = 'price_data.xyk_lp_share_watermarks'

// First asset id the Hydration asset registry mints sequentially. XYK's
// create_pool registers its share token through that counter, so every share
// token — past and future — sits at or above this floor, while the
// governance-registered assets that dominate the observation table sit below it.
// That makes `asset_id >= floor` a join-free predicate the
// xyk_lp_share_observations MV can apply per inserted row (see
// clickhouse/schema/003_materialized_views.sql) and still be a provable superset
// of the pool set, which the fold below re-filters to exactly.
export const XYK_SHARE_ASSET_ID_FLOOR = 1_000_000

/** How many consecutive share-token ids one partition of the model holds. */
export const XYK_POOLS_PER_PARTITION = 100

// The pool set. price_data.xyk_pool_registry is the MV over XYK.PoolCreated and
// decodes shareToken with the same expression an inline decode here would, so the
// two sets are equal by construction — and the registry is 729 rows against a
// 302M-row raw_events scan the event-name index barely prunes.
export const XYK_SHARE_TOKENS_SQL = 'SELECT DISTINCT lp_asset_id AS lp FROM price_data.xyk_pool_registry FINAL'

// Guard on the superset claim. A share token below the floor would simply never
// reach the projection, and its pool would silently vanish from the model, so
// the job checks the real pool set against the floor every run and refuses to
// publish rather than publish a hole.
export function xykShareTokensBelowFloorSql(): string {
  return `SELECT count() AS n FROM (${XYK_SHARE_TOKENS_SQL}) WHERE lp < ${XYK_SHARE_ASSET_ID_FLOOR}`
}

/** A pool's partition: its group of XYK_POOLS_PER_PARTITION share-token ids (the table's `intDiv(lp_asset_id, 100)`). */
export const xykPoolPartition = (pool: string): string => String(Math.floor(Number(pool) / XYK_POOLS_PER_PARTITION))

/** The pools to recompute this cycle (the section note's rules), lowest share-token id first. */
export function xykTotalSharesStalePoolsSql(table = XYK_TOTAL_SHARES_TABLE): string {
  return staleBucketsSql({
    with: `src AS (
      SELECT asset_id AS bucket, max(src_ingest) AS src_ingest
      FROM ${XYK_LP_SHARE_WATERMARKS_TABLE}
      WHERE asset_id IN (${XYK_SHARE_TOKENS_SQL})
      GROUP BY asset_id
    )`,
    derived: `SELECT lp_asset_id AS bucket, count() AS n, max(computed_at) AS der_computed
      FROM ${table}
      GROUP BY lp_asset_id`,
    valued: false,
    gate: '1',
  })
}

/** The rows of a pool group that survive its republication: every pool not being recomputed. */
export function keptXykPoolRowsSql(live: string, staging: string, partition: string, pools: readonly string[]): string {
  return `INSERT INTO ${staging} SELECT * FROM ${live}
    WHERE intDiv(lp_asset_id, ${XYK_POOLS_PER_PARTITION}) = ${partition}
      AND lp_asset_id NOT IN (${pools.join(', ')})`
}

const POOL_ID = /^\d+$/

/**
 * The recomputed pools' step functions, into `target`. Per holder, each
 * observation's balance minus the holder's previous one (the window runs in the
 * projection's own sort order); per block, the sum of those deltas; per pool, their
 * running sum. FINAL: raw_balance_observations is replayable and the projection
 * inherits its replacement key, and the pool predicate keeps FINAL bounded.
 */
export function xykTotalSharesInsertSql(pools: readonly string[], target: string, computedAt: string): string {
  if (!pools.length || !pools.every(p => POOL_ID.test(p))) throw new Error(`xyk_total_shares: bad pool ids ${pools.join(',')}`)
  if (!DATETIME_LITERAL.test(computedAt)) throw new Error(`xyk_total_shares: bad computed_at ${computedAt}`)
  return `INSERT INTO ${target} (lp_asset_id, block_height, total_shares_raw, computed_at)
    SELECT lp, block_height,
      toString(sum(bd) OVER (PARTITION BY lp ORDER BY block_height ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)) AS total_shares_raw,
      toDateTime('${computedAt}') AS computed_at
    FROM (
      SELECT lp, block_height, sum(delta) AS bd
      FROM (
        SELECT asset_id AS lp, block_height,
          toInt256(assumeNotNull(total)) - lagInFrame(toInt256(assumeNotNull(total)), 1, toInt256(0))
            OVER (PARTITION BY asset_id, account_id ORDER BY block_height, observation_id) AS delta
        FROM price_data.xyk_lp_share_observations FINAL
        WHERE asset_id IN (${pools.join(', ')})
      )
      GROUP BY lp, block_height
    )`
}

export async function runXykTotalShares(client: ClickHouseClient, table = XYK_TOTAL_SHARES_TABLE): Promise<DerivationResult> {
  const model = 'xyk_total_shares'
  const guard = await client.query({ query: xykShareTokensBelowFloorSql(), format: 'JSONEachRow' })
  const below = Number((await guard.json<{ n: string }>())[0]?.n ?? 0)
  if (below > 0) {
    throw new Error(
      `${below} XYK share token(s) below asset id ${XYK_SHARE_ASSET_ID_FLOOR}: `
      + 'xyk_lp_share_observations cannot see them, so their pools would be missing from the model',
    )
  }
  // Read BEFORE the watermarks, so it is no later than anything they reveal.
  const nowRes = await client.query({ query: 'SELECT toString(now()) AS t', format: 'JSONEachRow' })
  const computedAt = (await nowRes.json<{ t: string }>())[0]?.t
  if (!computedAt) return { model, rows: 0 }
  const res = await client.query({ query: xykTotalSharesStalePoolsSql(table), format: 'JSONEachRow' })
  const stale = await res.json<StaleBucket>()
  const rows = await republishBuckets(client, {
    model,
    table,
    partitionOf: xykPoolPartition,
    keptRowsSql: keptXykPoolRowsSql,
    insert: (_p, pools, staging) => ({ query: xykTotalSharesInsertSql(pools.map(b => b.bucket), staging, computedAt) }),
  }, stale)
  return { model, rows }
}

// ───────────────────────── revenue_events ─────────────────────────
// One row per protocol-revenue event (clickhouse/schema/008_revenue.sql), from
// the shared per-stream definitions in services/revenueStreams.ts — the same
// definitions the explorer's live tail and the public fees API read, so the
// cold table and the raw tail can never disagree about what a stream means.
// This is a job rather than an MV for the same reasons account_trade_volume
// is: dedup-before-aggregation over ReplacingMergeTree sources, cross-row
// joins (the HSM arb semi-join, the liquidation transfer↔call match), the
// borrow streams' cumulative state, and an event-time price valuation.
//
// A progressive bucket fold (staleBucketsSql + republishBuckets) whose bucket is
// a chain-time HOUR: a block lies in one hour and the table partitions on the
// month of block_timestamp, so a bucket never straddles a partition, and
// hollar_borrow's rows are hourly by construction.
//
//  * The watermarks. revenue_hour_watermarks (MV-fed) holds per hour the newest
//    ingest time, block span and asset set of every source the builders read:
//    every raw_events and raw_extrinsics row (fee events, debits, deposits and
//    dust, EVM markers and logs, XCM barriers and run events, HSM, liquidation and
//    intent events, the ICE sweep — and the projections MV'd from those rows), the
//    raw_evm_logs the builders read (aToken transfers into the collector, ERC-20
//    transfers into the treasury, the v3 pools' Swap logs — the last two flag the
//    hour `v3`), LiquidationCall, the reserve index and mint rows and the
//    debt-token scaled deltas; pool_swap_hour_watermarks adds the legs (every
//    venue's fee and HSM legs, and the v3 legs the uniswap_v3_legs job writes a
//    cycle after their block).
//  * What crosses an hour. Every eventful stream is block-local — its joins (the
//    transfer↔call match, the HSM semi-join, a fee's debits and deposits, an XCM
//    run) never leave the block — so a set of hours folds exactly as it would
//    beside the rest of its month. Four kinds of input reach across hours, each
//    with its own rule:
//      - kind 'debt' (index updates, treasury mints, scaled deltas) feeds
//        cumulative state: hollar_borrow differences each observation against the
//        previous one however far back, and asset_reserve's internal share weighs
//        the interest since the reserve's previous mint. Its staleness cascades
//        FORWARD: an hour is stale when a debt row at or before it was ingested
//        after its computation;
//      - an ICE fill's payer is its intent's owner (intent_orders, written at the
//        order's own block), so an order landing after its fill re-marks the
//        FILL's hour — a join, as in account_trade_volume (both tables are small);
//      - the v3 inputs a row reads unwindowed — the pools' tokens and fee tiers,
//        their SetFeeProtocol history, the vault set, the registry's token map —
//        are fingerprinted on the hours flagged v3;
//      - the money market's chain state (the reserve map, the B0 anchors) is
//        fingerprinted per reserve ASSET, folded into that asset's registry
//        fingerprint, so a newly listed reserve re-values nothing it does not
//        touch; the internal-payer tags are fingerprinted on every hour.
//  * The cut. Only CLOSED, PRICED hours are written — below the newest source
//    hour and the price pipeline's head, at or above its floor (hourlyFoldCutSql,
//    PRICED_FLOOR_SQL) — so the folded set is a contiguous prefix and readers
//    split cold/tail at each stream's own max block_timestamp without double
//    counting (the tail comes from raw via the same builders). computed_at is
//    the instant the cycle read the watermarks.
//  * Early, then settled. An hour the table holds nothing for is folded as soon as
//    it is closed and priced and raw-live's checkpoint has passed the block that
//    closed it (RAW_HEAD_HOUR_LANDED_SQL), so its account sums (which have no raw
//    tail) appear with it. A held hour is recomputed only once its newest source
//    row is INGEST_SETTLE_SECONDS old: the early fold, made inside that margin,
//    once more, and every later change once instead of once while its rows land and
//    again after (the other folds' rule).
// What does not re-mark: a repaired or late candle (not a source ingest), as in
// the other valued folds.

import {
  HOLLAR_ASSET_ID,
  REVENUE_EVENT_COLUMNS,
  REVENUE_STREAMS,
  V3_FEE_PROTOCOL_CTE,
  buildRevenueEventRowsSql,
  hollarBorrowHourlyRows,
  internalPayerAccountsSql,
  loadInternalPayerAccounts,
  reserveAssetIdSql,
  resetInternalPayerAccounts,
  type EventfulRevenueStream,
} from '../services/revenueStreams.ts'
import { DECIMAL_STRINGS } from '../services/valuation.ts'
import { FEE_RECEIVER_INPUTS_CTE, feeReceiversFingerprintSql } from '../services/feeReceivers.ts'
import { hourFingerprintSql } from '../services/volumeHourly.ts'

export const REVENUE_HOUR_WATERMARKS_TABLE = 'price_data.revenue_hour_watermarks'
const REVENUE_EVENTS_TABLE = 'price_data.revenue_events'

/**
 * The streams the job inserts with a plain INSERT … SELECT.
 *
 * The two reserve-level streams are not among them. They name no payer — the
 * market's whole accrual is booked, then split over per-account weights — so the
 * protocol's own part cannot be marked on the row the way a fee's payer is, and
 * has to be carved out in TS against those same weights (see runRevenueEvents).
 */
export const REVENUE_EVENT_STREAMS_INSERTED: readonly EventfulRevenueStream[]
  = REVENUE_STREAMS.filter((s): s is EventfulRevenueStream => s !== 'hollar_borrow' && s !== 'asset_reserve')

/**
 * A stale revenue hour, with the block span of its sources, which bounds every
 * source read, and whether a HOLLAR reserve index moved in it — the only hours
 * hollar_borrow books a row for.
 */
export interface RevenueStaleHour extends StaleBucket { minb: string; maxb: string; hollar: number }

/**
 * Per reserve asset, one fingerprint over the money market's chain state the
 * borrow streams read: the reserve map's rows (hollar_borrow's pools, the debt
 * tokens asset_reserve's weights run over, the aToken a liquidation transfer
 * names) and the B0 anchors of those tokens (every opening balance).
 */
function revenueReserveInputsCte(): string {
  return `reserve_map AS (
      SELECT DISTINCT lower(asset_address) AS reserve, lower(atoken) AS atoken, lower(vdebt) AS vdebt,
             lower(pool_proxy) AS pool, market_key AS market
      FROM price_data.atoken_reserve_map FINAL
    ),
    reserve_inputs AS (
      SELECT a, groupBitXor(h) AS fp
      FROM (
        SELECT ${reserveAssetIdSql('m.reserve')} AS a, cityHash64(m.reserve, m.atoken, m.vdebt, m.pool, m.market) AS h
        FROM reserve_map AS m
        UNION ALL
        SELECT ${reserveAssetIdSql('t.reserve')} AS a,
               cityHash64(lower(x.contract_address), lower(x.holder), x.scaled_balance, x.anchor_block) AS h
        FROM price_data.atoken_scaled_anchor AS x FINAL
        INNER JOIN (SELECT reserve, arrayJoin([atoken, vdebt]) AS contract FROM reserve_map) AS t
          ON t.contract = lower(x.contract_address)
      )
      GROUP BY a
    )`
}

/** The fingerprint of the v3 inputs uniswap_v3_fee reads unwindowed: account_trade_volume's, the fee-protocol history and the vault set. */
function revenueV3InputsCte(): string {
  return `${tradeVolumeV3InputsCte()},
    ${V3_FEE_PROTOCOL_CTE},
    v3_revenue_inputs AS (
      SELECT bitXor(bitXor((SELECT fp FROM v3_inputs),
                           (SELECT groupBitXor(cityHash64(pool, at_key, fp0, fp1)) FROM fee_protocol)),
                    (SELECT groupBitXor(cityHash64(vault_address, token0, token1, fee)) FROM price_data.uniswap_v3_vaults FINAL)) AS fp
    )`
}

/**
 * Whether raw-live's checkpoint has reached the first block of the newest hour. A
 * batch's tables land one after another and the first of them already moves the
 * revenue cut (hourlyFoldCutSql), so until the checkpoint follows, the hour that cut
 * closes may miss the batch's events or logs.
 */
const RAW_HEAD_HOUR_LANDED_SQL = `(SELECT argMax(last_block, updated_at) FROM price_data.raw_ingestion_state WHERE pipeline_id = 'raw-live')
      >= (SELECT min(src_minb) FROM ${REVENUE_HOUR_WATERMARKS_TABLE} WHERE hour = (SELECT max(hour) FROM ${REVENUE_HOUR_WATERMARKS_TABLE}))`

/** The revenue hours to recompute this cycle (the section note's rules), oldest first. */
export function revenueEventsStaleHoursSql(table = REVENUE_EVENTS_TABLE): string {
  return staleBucketsSql({
    with: `${hourlyFoldCutSql({ watermarks: REVENUE_HOUR_WATERMARKS_TABLE, valued: true })} AS cut,
    ${PRICED_FLOOR_SQL} AS floor,
    ${RAW_HEAD_HOUR_LANDED_SQL} AS landed,
    wm AS (
      SELECT hour, ev_ingest, minb, maxb, hour_assets, v3, hollar,
             -- Cumulative-state sources: staleness cascades forward.
             max(debt_own) OVER (ORDER BY hour ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS debt_ingest
      FROM (
        SELECT hour, maxIf(src_ingest, kind = 'events') AS ev_ingest, maxIf(src_ingest, kind = 'debt') AS debt_own,
               min(src_minb) AS minb, max(src_maxb) AS maxb, groupUniqArrayArray(assets) AS hour_assets, max(v3) AS v3,
               maxIf(has(assets, ${HOLLAR_ASSET_ID}), kind = 'debt') AS hollar
        FROM ${REVENUE_HOUR_WATERMARKS_TABLE}
        GROUP BY hour
      )
    ),
    legs AS (
      SELECT hour, max(src_ingest) AS legs_ingest, groupUniqArrayArray(assets) AS leg_assets
      FROM ${POOL_SWAP_HOUR_WATERMARKS_TABLE}
      GROUP BY hour
    ),
    late_orders AS (
      -- The newest order ingest behind each hour's ICE fills.
      SELECT toStartOfHour(f.block_timestamp) AS hour, max(o.order_ingest) AS dep_ingest
      FROM (SELECT DISTINCT intent_id, block_timestamp FROM price_data.intent_events
            WHERE event_name IN (${INTENT_FILL_EVENTS}) AND block_height >= ${ICE_MIN_BLOCK}) AS f
      INNER JOIN (SELECT intent_id, max(ingested_at) AS order_ingest FROM price_data.intent_orders GROUP BY intent_id) AS o
        ON o.intent_id = f.intent_id
      GROUP BY hour
    ),
    src AS (
      SELECT w.hour AS bucket, greatest(w.ev_ingest, w.debt_ingest, l.legs_ingest, lo.dep_ingest) AS src_ingest,
             w.minb AS minb, w.maxb AS maxb, arrayDistinct(arrayConcat(w.hour_assets, l.leg_assets)) AS bucket_assets, w.v3 AS v3,
             w.hollar AS hollar
      FROM wm AS w
      LEFT JOIN legs AS l ON l.hour = w.hour
      LEFT JOIN late_orders AS lo ON lo.hour = w.hour
    ),
    ${revenueReserveInputsCte()},
    internal_payers AS (SELECT groupBitXor(cityHash64(lower(acct))) AS fp FROM (${internalPayerAccountsSql()})),
    ${FEE_RECEIVER_INPUTS_CTE},
    ${revenueV3InputsCte()}`,
    derived: `SELECT toStartOfHour(block_timestamp) AS bucket, count() AS n, max(computed_at) AS der_computed,
             min(registry_fp) AS fp_min, max(registry_fp) AS fp_max
      FROM ${table}
      GROUP BY bucket`,
    valued: true,
    assetSources: [REVENUE_HOUR_WATERMARKS_TABLE, POOL_SWAP_HOUR_WATERMARKS_TABLE],
    assetInputs: 'reserve_inputs',
    fingerprintExtra: `bitXor(bitXor((SELECT fp FROM internal_payers), if(src.v3 = 1, (SELECT fp FROM v3_revenue_inputs), toUInt64(0))), ${feeReceiversFingerprintSql('src.minb', 'src.maxb')})`,
    // A held hour waits until settled, so it is recomputed ONCE per change rather than once
    // while its rows land and again after: the hollar walk dominates an hour's cost.
    gate: `src.bucket < cut AND src.bucket >= floor
      AND ((der.n = 0 AND landed) OR src.src_ingest <= now() - INTERVAL ${INGEST_SETTLE_SECONDS} SECOND)`,
    columns: 'toString(src.minb) AS minb, toString(src.maxb) AS maxb, src.hollar AS hollar',
  })
}

const HOUR_LITERAL = /^(\d{4})-(\d{2})-\d{2} \d{2}:00:00$/

/**
 * What every source read of a set of hours of one month is narrowed by: the
 * month (the sources' partition expression), the block span the hours' sources
 * occupy (every raw table's primary key prunes on it), and the hours as runs of
 * consecutive hours — the predicate is repeated in every source read of a
 * builder, so a month of single-hour literals would overflow max_query_size.
 */
export function revenueHoursPredicate(partition: string, hours: readonly RevenueStaleHour[]): string {
  if (!/^\d{6}$/.test(partition)) throw new Error(`invalid partition ${JSON.stringify(partition)}`)
  if (!hours.length) throw new Error('no hours to fold')
  const starts = hours.map(h => {
    const m = HOUR_LITERAL.exec(h.bucket)
    if (!m || `${m[1]}${m[2]}` !== partition) throw new Error(`invalid hour ${JSON.stringify(h.bucket)} for ${partition}`)
    return chTimestampSeconds(h.bucket)
  }).sort((a, b) => a - b)
  const runs: Array<[number, number]> = []
  for (const t of starts) {
    const last = runs.at(-1)
    if (last && t <= last[1]) last[1] = Math.max(last[1], t + 3_600)
    else runs.push([t, t + 3_600])
  }
  const minb = Math.min(...hours.map(h => Number(h.minb)))
  const maxb = Math.max(...hours.map(h => Number(h.maxb)))
  if (!Number.isSafeInteger(minb) || !Number.isSafeInteger(maxb) || minb > maxb) {
    throw new Error(`invalid block span ${minb}..${maxb}`)
  }
  const spans = runs.map(([from, to]) =>
    `(block_timestamp >= toDateTime('${chTimestamp(from)}') AND block_timestamp < toDateTime('${chTimestamp(to)}'))`)
  return `toYYYYMM(block_timestamp) = ${partition}
      AND block_height >= ${minb} AND block_height <= ${maxb}
      AND (${spans.join(' OR ')})`
}

const DATETIME_LITERAL = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/

/** One stream's rows of a set of hours into the staging twin, stamped with each hour's fingerprint and the read time. */
export function revenueEventsInsertSql(
  stream: EventfulRevenueStream,
  partition: string,
  hours: readonly RevenueStaleHour[],
  computedAt: string,
  target = `${REVENUE_EVENTS_TABLE}_staging`,
): string {
  if (!DATETIME_LITERAL.test(computedAt)) throw new Error(`invalid computed_at ${JSON.stringify(computedAt)}`)
  const fingerprint = hourFingerprintSql('toStartOfHour(block_timestamp)', hours.map(h => ({ hour: h.bucket, fingerprint: h.fingerprint })))
  return `INSERT INTO ${target} (${REVENUE_EVENT_COLUMNS.join(', ')}, registry_fp, computed_at)
SELECT *, ${fingerprint} AS registry_fp, toDateTime('${computedAt}') AS computed_at
FROM (
${buildRevenueEventRowsSql(stream, revenueHoursPredicate(partition, hours))}
)`
}

/** The rows of a month that survive its republication: every hour not being recomputed. */
export function keptRevenueRowsSql(live: string, staging: string, partition: string, hours: readonly string[]): string {
  return `INSERT INTO ${staging} SELECT * FROM ${live}
    WHERE toYYYYMM(block_timestamp) = ${partition}
      AND toStartOfHour(block_timestamp) NOT IN (${hours.map(h => `toDateTime('${h}')`).join(', ')})`
}

function chTimestampSeconds(ts: string): number {
  return Math.floor(Date.parse(`${ts.trim().replace(' ', 'T')}Z`) / 1000)
}

function monthBounds(partition: string): { startSeconds: number; endSeconds: number } {
  const year = Number(partition.slice(0, 4))
  const month = Number(partition.slice(4, 6))
  return {
    startSeconds: Date.UTC(year, month - 1, 1) / 1000,
    endSeconds: Date.UTC(year, month, 1) / 1000,
  }
}

/** A 1e-12-USD integer as the Decimal(38,12) wire string ClickHouse parses. */
function usd1e12String(value: bigint): string {
  const negative = value < 0n
  const magnitude = negative ? -value : value
  return `${negative ? '-' : ''}${magnitude / 10n ** 12n}.${(magnitude % 10n ** 12n).toString().padStart(12, '0')}`
}

/** What a TS-built row carries beside its content: its hour's fingerprint and the cycle's read time. */
function hourStamp(hours: readonly RevenueStaleHour[], computedAt: string): (hourSeconds: number) => { registry_fp: string; computed_at: string } {
  const byHour = new Map(hours.map(h => [chTimestampSeconds(h.bucket), h.fingerprint]))
  return hourSeconds => ({ registry_fp: byHour.get(hourSeconds) ?? '0', computed_at: computedAt })
}

interface AssetReserveRow {
  block_height: number
  block_timestamp: string
  event_index: number
  asset_id: number
  amount: string
  amount_usd: string
}

/**
 * asset_reserve's rows of a set of hours, split into what external borrowers
 * generated and what the protocol's own accounts did.
 *
 * A MintedToTreasury is a LUMP: it names no payer, and the attribution splits it
 * over the interest each borrower accrued since the reserve's previous mint. So
 * the protocol's own part cannot be marked on the row the way a fee's payer is —
 * it is the same pro-rata share, taken against the same weights, and booked as a
 * second row at the next leg index. The two always re-sum to the gross mint, and
 * `internal_payer` keeps the second out of every protocol-revenue total.
 *
 * Built in TS rather than as an INSERT … SELECT because the weights are a
 * per-window query the SQL cannot carry; at ~18 mints a month that is a handful
 * of rows either way. The weights query is the one the account_revenue job runs
 * again for the per-account split — the same numbers, reached twice, so neither
 * job depends on the other's intermediate state.
 */
async function insertAssetReserveRows(
  client: ClickHouseClient,
  staging: string,
  partition: string,
  hours: readonly RevenueStaleHour[],
  priceParams: { anchor: string; hours: number },
  computedAt: string,
): Promise<number> {
  const rowsRes = await client.query({
    query: buildRevenueEventRowsSql('asset_reserve', revenueHoursPredicate(partition, hours)),
    query_params: priceParams,
    format: 'JSONEachRow',
    clickhouse_settings: DECIMAL_STRINGS,
  })
  const rows = await rowsRes.json<AssetReserveRow>()
  if (!rows.length) return 0

  const mintsRes = await client.query({
    query: assetReserveMintsSql(),
    query_params: { end: chTimestamp(monthBounds(partition).endSeconds) },
    format: 'JSONEachRow',
  })
  const windows = new Map((await mintsRes.json<MintRow>())
    .map(m => [`${m.block_height}-${m.event_index}`, m]))
  const stamp = hourStamp(hours, computedAt)

  const values: Record<string, unknown>[] = []
  for (const row of rows) {
    const grossUsd = scaledUsd(row.amount_usd)
    const grossAmount = BigInt(row.amount || '0')
    const mint = windows.get(`${row.block_height}-${row.event_index}`)
    let internalUsd = 0n
    let internalAmount = 0n
    if (mint && (grossUsd > 0n || grossAmount > 0n)) {
      const weights = await loadBorrowWeights(
        client, mint.reserve, chTimestampSeconds(mint.prev_ts), chTimestampSeconds(mint.mint_ts),
      )
      const total = weights.reduce((sum, w) => sum + w.weight, 0n)
      const internal = weights
        .filter(w => w.internal)
        .reduce((sum, w) => sum + w.weight, 0n)
      internalUsd = internalShareOf(grossUsd, internal, total)
      internalAmount = internalShareOf(grossAmount, internal, total)
    }
    const base = {
      stream: 'asset_reserve',
      block_height: row.block_height,
      block_timestamp: row.block_timestamp,
      event_index: row.event_index,
      dest: '',
      account: '',
      asset_id: row.asset_id,
      ...stamp(Math.floor(chTimestampSeconds(row.block_timestamp) / 3_600) * 3_600),
    }
    values.push({
      ...base, leg_index: 0, internal_payer: 0,
      amount: (grossAmount - internalAmount).toString(),
      amount_usd: usd1e12String(grossUsd - internalUsd),
    })
    if (internalUsd > 0n || internalAmount > 0n) {
      values.push({
        ...base, leg_index: 1, internal_payer: 1,
        amount: internalAmount.toString(),
        amount_usd: usd1e12String(internalUsd),
      })
    }
  }
  await client.insert({ table: staging, values, format: 'JSONEachRow' })
  return values.length
}

/**
 * hollar_borrow's rows of a set of hours. Interest accrues by index growth, so
 * the hourly rows are computed in TS (exact BigInt identity) over the whole
 * month up to the cut — each hour's row depends only on the observations at or
 * before it, so the month's walk states every hour exactly as a fresh build
 * would — and the recomputed hours' rows are kept. A row is booked only for an
 * hour whose index moved, i.e. one holding a HOLLAR ReserveDataUpdated, so a set
 * of hours without one (every hour before HOLLAR) skips the walk.
 */
async function insertHollarBorrowRows(
  client: ClickHouseClient,
  staging: string,
  partition: string,
  hours: readonly RevenueStaleHour[],
  cutSeconds: number,
  computedAt: string,
): Promise<number> {
  if (!hours.some(h => Number(h.hollar))) return 0
  const { startSeconds, endSeconds } = monthBounds(partition)
  const stamp = hourStamp(hours, computedAt)
  const wanted = new Set(hours.map(h => chTimestampSeconds(h.bucket)))
  // The last bookable hour is the one below the cut: the cut hour is still filling.
  const hollarRows = (await hollarBorrowHourlyRows(client, startSeconds, Math.min(cutSeconds, endSeconds) - 3_600))
    .filter(row => wanted.has(row.hour))
  if (!hollarRows.length) return 0
  const byHour = new Map<number, number>()
  const nextLeg = (hour: number): number => {
    const leg = byHour.get(hour) ?? 0
    byHour.set(hour, leg + 1)
    return leg
  }
  // Interest the protocol's own accounts owed is carved out of the same accrual
  // (see HollarHourlyRow.internalPlanck) and booked beside it, so the pair re-sums
  // to the market's flow while only the external half is revenue. An hour with no
  // internal debt writes one row.
  const values = hollarRows.flatMap(row => {
    const base = {
      stream: 'hollar_borrow',
      block_height: 0,
      block_timestamp: chTimestamp(row.hour),
      event_index: Math.floor(row.hour / 3_600),
      dest: '',
      account: '',
      asset_id: 222,
      ...stamp(row.hour),
    }
    const out = [{
      ...base, leg_index: nextLeg(row.hour), internal_payer: 0,
      amount: (row.amountPlanck - row.internalPlanck).toString(),
      amount_usd: usd1e12String(row.usd1e12 - row.internalUsd1e12),
    }]
    if (row.internalPlanck > 0n) {
      out.push({
        ...base, leg_index: nextLeg(row.hour), internal_payer: 1,
        amount: row.internalPlanck.toString(),
        amount_usd: usd1e12String(row.internalUsd1e12),
      })
    }
    return out
  })
  await client.insert({ table: staging, values, format: 'JSONEachRow' })
  return values.length
}

/**
 * The candle window a month's valuation reads, as the public surfaces anchor it
 * (ANCHORED_PRICE_WINDOW): anchored on the month's end — or the cut, in the live
 * month — and spanning the month, so the staleness lookback starts at the same
 * instant whichever of its hours are folded: a row's value depends on its month
 * alone.
 */
export function revenuePriceParams(partition: string, cutSeconds: number): { anchor: string; hours: number } {
  const { startSeconds, endSeconds } = monthBounds(partition)
  const anchorSeconds = Math.min(cutSeconds, endSeconds)
  return { anchor: chTimestamp(anchorSeconds), hours: Math.ceil((anchorSeconds - startSeconds) / 3_600) + 2 }
}

export async function runRevenueEvents(client: ClickHouseClient, table = REVENUE_EVENTS_TABLE): Promise<DerivationResult> {
  const model = 'revenue_events'
  if (!allExplorerAssets().length) {
    console.log(`[derivations] ${model} skipped: asset registry empty`)
    return { model, rows: 0 }
  }
  // The internal-payer set is fingerprinted into every hour, so the asset_reserve
  // split must read the set the staleness check just saw, not one cached at start.
  resetInternalPayerAccounts()
  // Read BEFORE the watermarks, so it is no later than anything they reveal.
  const nowRes = await client.query({ query: 'SELECT toString(now()) AS t', format: 'JSONEachRow' })
  const computedAt = (await nowRes.json<{ t: string }>())[0]?.t
  if (!computedAt) return { model, rows: 0 }
  const res = await client.query({ query: revenueEventsStaleHoursSql(table), format: 'JSONEachRow' })
  const stale = await res.json<RevenueStaleHour>()
  if (!stale.length) return { model, rows: 0 }
  // One cut for the whole cycle: every candle window and hollar walk below ends on it.
  const cutRes = await client.query({
    query: `SELECT toString(${hourlyFoldCutSql({ watermarks: REVENUE_HOUR_WATERMARKS_TABLE, valued: true })}) AS cut`,
    format: 'JSONEachRow',
  })
  const cut = (await cutRes.json<{ cut: string }>())[0]?.cut
  if (!cut) return { model, rows: 0 }
  const cutSeconds = chTimestampSeconds(cut)

  const rows = await republishBuckets(client, {
    model,
    table,
    partitionOf: hourPartition,
    keptRowsSql: keptRevenueRowsSql,
    write: async (p, hours, staging) => {
      const priceParams = revenuePriceParams(p, cutSeconds)
      let written = 0
      for (const stream of REVENUE_EVENT_STREAMS_INSERTED) {
        const inserted = await client.command({
          query: revenueEventsInsertSql(stream, p, hours, computedAt, staging),
          query_params: priceParams,
        })
        written += Number(inserted.summary?.written_rows ?? 0)
      }
      written += await insertAssetReserveRows(client, staging, p, hours, priceParams, computedAt)
      written += await insertHollarBorrowRows(client, staging, p, hours, cutSeconds, computedAt)
      return written
    },
  }, stale)
  return { model, rows }
}

// ───────────────────────── account_revenue ─────────────────────────
// Per-account, per-stream protocol revenue by calendar month — the account
// grain behind the account/tag Revenue stats and the /accounts sort. Its key is
// the month, so the month is its bucket: a month is rebuilt (publishPartitions)
// whenever its revenue_events hours were republished, strictly AFTER
// revenue_events in the cycle, so the two tables never disagree for long.
//
// Following revenue_events is enough for every input both models share, because
// revenue_events' hour staleness already folds them in: the borrow SPLIT is
// computed here from the debt observations (accountBorrowInterestSql /
// assetReserveMintsSql over the scaled deltas, the anchors and the reserve mints),
// and a debt row backfilled at or before a month re-marks every revenue hour from
// it on (the 'debt' cascade) — so the month's revenue_events publication moves
// and this month follows. The one input that reaches further back is the v3
// split's weights: a vault realization's window opens at the previous
// realization, routinely in an EARLIER month, so the uniswapv3 legs' ingest time
// cascades forward here as well.
//
// The split reads only what revenue_events has published: hollar_borrow's
// weights window ends at the stream's own mark (its last booked hour) inside the
// live month, the rule the dashboard's payer ranking applies, so a rebuild is a
// function of the published hours and a month needs no refresh window to keep
// up with its debt rows.
//
// Eventful streams are a plain GROUP BY of the fresh revenue_events partition
// restricted to protocol revenue. The two borrow streams are attributed here:
// per-account planck interest from the Aave identity in
// services/borrowAttribution.ts weights a pro-rata split of the stream's OWN
// revenue_events USD total (hollar_borrow) or of each MintedToTreasury's
// valued amount over its inter-mint window (asset_reserve) — cumulative-floor
// exact, remainder on account = '', so per stream and month the account sums
// equal the protocol-revenue event sums to the last 1e-12 USD.
//
// ONE ROW PER (account, stream, month) PER BUILD. The table is a
// ReplacingMergeTree over exactly that key, so two rows written for one key in
// the same publication are not two addends: a merge keeps the newer and the
// other's revenue vanishes, silently and only once the merge happens to run —
// a plain sum reads the truth until then, FINAL and argMax read the loss at
// once. Every stream therefore has exactly one writer: the GROUP BY for the
// streams it lists, the accumulator below for ACCOUNT_REVENUE_ATTRIBUTED_STREAMS.
// A stream with two sources (uniswap_v3_fee: per-swap accruals naming their
// payer beside vault realizations spread over a window) folds its eventful
// half into the accumulator, and accountRevenueKeyCollisionsSql refuses to
// publish a partition where a key was written twice anyway.

import {
  assetReserveMintsSql,
  distributeUsd1e12,
  externalBorrowWeights,
  externalWindowBorrowWeights,
  internalShareOf,
  loadBorrowWeights,
} from '../services/borrowAttribution.ts'
import { loadV3FeePayers, uniswapV3RealizationsSql } from '../services/uniswapV3Attribution.ts'
import { HOLLAR_RESERVE_ADDRESS, PROTOCOL_REVENUE_PREDICATE_SQL } from '../services/revenueStreams.ts'
import { scaledUsd } from '../services/valuation.ts'

const ACCOUNT_REVENUE_TABLE = 'price_data.account_revenue'

/** The account_revenue months to rebuild (the section note's rules), oldest first. */
export function accountRevenueStaleMonthsSql(table = ACCOUNT_REVENUE_TABLE, revenueTable = REVENUE_EVENTS_TABLE): string {
  return `
    SELECT toString(src.p) AS p, toString(src.eff_ingest) AS src_ingest
    FROM (
      SELECT p,
             greatest(rev_ingest,
                      max(v3_ingest) OVER (ORDER BY p ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)) AS eff_ingest
      FROM (
        SELECT p, max(rev_ingest) AS rev_ingest, max(v3_ingest) AS v3_ingest
        FROM (
          -- The month's revenue_events publication, read through the per-hour
          -- projection.
          SELECT toYYYYMM(hour) AS p, max(der_computed) AS rev_ingest, toDateTime(0) AS v3_ingest
          FROM (
            SELECT toStartOfHour(block_timestamp) AS hour, max(computed_at) AS der_computed
            FROM ${revenueTable}
            GROUP BY hour
          )
          GROUP BY p
          UNION ALL
          -- The legs the uniswap_v3_fee split is weighted by. Venue-first key
          -- prefix, so this reads only the v3 legs. Only the published ones: a
          -- realization's window ends at the realization, so a leg past the last
          -- published hour weighs nothing yet, and its hour's publication moves
          -- the month's clock above anyway.
          SELECT toYYYYMM(block_timestamp) AS p, toDateTime(0) AS rev_ingest, max(ingested_at) AS v3_ingest
          FROM price_data.pool_swap_legs
          WHERE venue = 'uniswapv3'
            AND block_timestamp < (SELECT toStartOfHour(max(block_timestamp)) + INTERVAL 1 HOUR FROM ${revenueTable})
          GROUP BY p
        )
        GROUP BY p
      )
    ) AS src
    LEFT JOIN (
      SELECT month AS p, max(computed_at) AS der_computed
      FROM ${table}
      GROUP BY p
    ) AS der ON src.p = der.p
    -- Same non-nullable LEFT JOIN rule as staleBucketsSql above.
    WHERE der.der_computed = toDateTime(0) OR src.eff_ingest > der.der_computed
    ORDER BY src.p`
}

/**
 * The streams the accumulator in runAccountRevenue writes, and which the
 * eventful GROUP BY therefore never touches — the two writers must stay
 * disjoint (see the section note). uniswap_v3_fee is here although half of it
 * is eventful: its accrued rows are folded into the accumulator beside the
 * realization shares so an account earns ONE row for the month.
 */
export const ACCOUNT_REVENUE_ATTRIBUTED_STREAMS = ['hollar_borrow', 'asset_reserve', 'uniswap_v3_fee'] as const

/**
 * The attributed eventful streams, straight off the fresh revenue_events
 * partition. No FINAL: a partition is always exactly one publication (REPLACE
 * PARTITION swaps it whole), and identities within one build are unique —
 * accountRevenueKeyCollisionsSql checks that before the swap.
 */
export function accountRevenueEventfulInsertSql(
  partition: string, target = `${ACCOUNT_REVENUE_TABLE}_staging`, revenueTable = REVENUE_EVENTS_TABLE,
): string {
  return `INSERT INTO ${target} (account, stream, month, revenue_usd)
SELECT account, stream, toUInt32(${partition}) AS month, sum(amount_usd) AS revenue_usd
FROM ${revenueTable}
WHERE toYYYYMM(block_timestamp) = ${partition}
  AND stream NOT IN (${ACCOUNT_REVENUE_ATTRIBUTED_STREAMS.map(s => `'${s}'`).join(', ')})
  AND ${PROTOCOL_REVENUE_PREDICATE_SQL}
GROUP BY account, stream`
}

/**
 * The eventful half of uniswap_v3_fee: the pool's protocol share booked per
 * swap under dest = 'accrued', each row naming the swapper who paid it — or ''
 * where the stream blanked a pallet's own swap, which stays booked as
 * unattributed rather than dropped. Read into the accumulator, not inserted:
 * the same account may also hold a share of a vault realization for the month
 * (dest = '', spread by the realization pass), and the two must add up into
 * one row for the key.
 */
export function accountRevenueV3AccruedSql(partition: string, revenueTable = REVENUE_EVENTS_TABLE): string {
  return `-- rev:account-revenue:v3-accrued
SELECT account, toString(sum(amount_usd)) AS usd
FROM ${revenueTable}
WHERE toYYYYMM(block_timestamp) = ${partition}
  AND stream = 'uniswap_v3_fee' AND dest = 'accrued'
  AND ${PROTOCOL_REVENUE_PREDICATE_SQL}
GROUP BY account`
}

/**
 * How many (account, stream) keys the staged month holds more than once. Any
 * is a bug in the build above — a second writer for a stream — and the month
 * must not be published: a ReplacingMergeTree would keep one row per key and
 * lose the other's revenue at its next merge. The staged month is a few
 * thousand rows, so the exact count is cheap.
 */
export function accountRevenueKeyCollisionsSql(partition: string, staging = `${ACCOUNT_REVENUE_TABLE}_staging`): string {
  return `SELECT count() - uniqExact(account, stream) AS n FROM ${staging} WHERE month = ${partition}`
}

/**
 * Where a month's hollar_borrow weights window ends: the month's end, or inside
 * the live month the stream's mark — the start of its last booked hour, the
 * dashboard's rule — so the split covers exactly the interest revenue_events has
 * booked and never reads past the published hours.
 */
export function hollarWeightsEndSeconds(monthEndSeconds: number, markSeconds: number | null): number {
  return markSeconds == null ? monthEndSeconds : Math.min(monthEndSeconds, markSeconds)
}

const accountRevenueRebuilt = new Map<string, string>()

interface MintRow { reserve: string; block_height: number; event_index: number; mint_ts: string; prev_ts: string }
interface V3RealizationRow { pool: string; asset_id: number; usd: string; ts: string; prev_ts: string }

export async function runAccountRevenue(
  client: ClickHouseClient, table = ACCOUNT_REVENUE_TABLE, revenueTable = REVENUE_EVENTS_TABLE,
): Promise<DerivationResult> {
  const model = 'account_revenue'
  const live = table
  const res = await client.query({ query: accountRevenueStaleMonthsSql(table, revenueTable), format: 'JSONEachRow' })
  const candidates = await res.json<PartitionCandidate>()
  if (!partitionsNeedingRebuild(candidates, accountRevenueRebuilt).length) return { model, rows: 0 }
  const markRes = await client.query({
    query: `SELECT toString(max(block_timestamp)) AS mark FROM ${revenueTable} WHERE stream = 'hollar_borrow'`,
    format: 'JSONEachRow',
  })
  const mark = (await markRes.json<{ mark: string }>())[0]?.mark
  const markSeconds = mark && chTimestampSeconds(mark) > 0 ? chTimestampSeconds(mark) : null

  const built = await publishPartitions(client, model, live, candidates, accountRevenueRebuilt, async (p, staging) => {
    const { startSeconds, endSeconds } = monthBounds(p)
    await client.command({ query: accountRevenueEventfulInsertSql(p, staging, revenueTable) })

    // Borrow attribution rows, accumulated per (account, stream) then inserted
    // in one batch. All arithmetic BigInt at the 1e-12 USD scale.
    const attributed = new Map<string, bigint>()
    const key = (account: string, stream: string) => `${stream} ${account}`

    const hollarTotalRes = await client.query({
      query: `SELECT toString(sum(amount_usd)) AS total FROM ${revenueTable}
              WHERE toYYYYMM(block_timestamp) = ${p} AND stream = 'hollar_borrow'
                AND internal_payer = 0`,
      format: 'JSONEachRow',
    })
    const hollarTotal = scaledUsd((await hollarTotalRes.json<{ total: string | null }>())[0]?.total ?? '0')
    if (hollarTotal > 0n) {
      const weights = await externalBorrowWeights(
        client, HOLLAR_RESERVE_ADDRESS, startSeconds, hollarWeightsEndSeconds(endSeconds, markSeconds),
      )
      for (const [account, usd] of distributeUsd1e12(hollarTotal, weights)) {
        const k = key(account, 'hollar_borrow')
        attributed.set(k, (attributed.get(k) ?? 0n) + usd)
      }
    }

    const mintUsdRes = await client.query({
      query: `SELECT block_height, event_index, toString(amount_usd) AS usd FROM ${revenueTable}
              WHERE toYYYYMM(block_timestamp) = ${p} AND stream = 'asset_reserve'
                AND internal_payer = 0`,
      format: 'JSONEachRow',
    })
    const mintUsd = new Map((await mintUsdRes.json<{ block_height: number; event_index: number; usd: string }>())
      .map(r => [`${r.block_height}-${r.event_index}`, scaledUsd(r.usd)]))
    if (mintUsd.size) {
      const mintsRes = await client.query({
        query: assetReserveMintsSql(),
        query_params: { end: chTimestamp(endSeconds) },
        format: 'JSONEachRow',
      })
      const mints = (await mintsRes.json<MintRow>())
        .map(m => ({ ...m, usd: mintUsd.get(`${m.block_height}-${m.event_index}`) ?? 0n }))
        .filter(m => m.usd > 0n)
      const weights = await externalWindowBorrowWeights(client, mints.map(m => ({
        reserve: m.reserve, start: chTimestampSeconds(m.prev_ts), end: chTimestampSeconds(m.mint_ts),
      })))
      for (const [i, mint] of mints.entries()) {
        for (const [account, share] of distributeUsd1e12(mint.usd, weights[i]!)) {
          const k = key(account, 'asset_reserve')
          attributed.set(k, (attributed.get(k) ?? 0n) + share)
        }
      }
    }

    // Uniswap v3 protocol fees. The pool-level share is booked per swap and
    // already carries its swapper, so its month is a GROUP BY — folded in HERE
    // rather than inserted by the eventful statement, because the same account
    // may take a share of a realization below and the key admits one row.
    const accruedRes = await client.query({
      query: accountRevenueV3AccruedSql(p, revenueTable),
      format: 'JSONEachRow',
    })
    for (const row of await accruedRes.json<{ account: string; usd: string }>()) {
      const k = key(row.account, 'uniswap_v3_fee')
      attributed.set(k, (attributed.get(k) ?? 0n) + scaledUsd(row.usd))
    }

    // Only the Gamma vault's REALIZATION needs spreading: it pays the Treasury a
    // lump covering many swaps, and the vault is not the payer — see
    // services/uniswapV3Attribution.ts.
    const realizationsRes = await client.query({
      query: uniswapV3RealizationsSql(revenueTable),
      query_params: { partition: Number(p) },
      format: 'JSONEachRow',
    })
    const realizations = (await realizationsRes.json<V3RealizationRow>())
      .map(r => ({ ...r, amount: scaledUsd(r.usd) }))
      .filter(r => r.amount > 0n)
    if (realizations.length) {
      // Payments of one timestamp share their window, so each is asked for once.
      const windowOf = (r: V3RealizationRow) => `${r.pool} ${r.asset_id} ${r.prev_ts} ${r.ts}`
      const windows = new Map(realizations.map(r => [windowOf(r), { pool: r.pool, asset: Number(r.asset_id), start: chTimestampSeconds(r.prev_ts), end: chTimestampSeconds(r.ts) }]))
      const payers = await loadV3FeePayers(client, [...windows.values()])
      // A realization names no payer, so an internal swapper among its weights
      // would put protocol money on a protocol account's page. Their share
      // falls to the unattributed bucket instead: the lump itself stays booked
      // (it is a Treasury RECEIPT from an external vault, not a fee the
      // protocol charged itself), so only the attribution moves.
      const internal = await loadInternalPayerAccounts(client)
      const weights = new Map([...windows.keys()].map((k, i) =>
        [k, payers[i]!.filter(w => !internal.has(w.account.toLowerCase()))]))
      for (const realization of realizations) {
        for (const [account, share] of distributeUsd1e12(realization.amount, weights.get(windowOf(realization))!)) {
          const k = key(account, 'uniswap_v3_fee')
          attributed.set(k, (attributed.get(k) ?? 0n) + share)
        }
      }
    }

    if (attributed.size) {
      await client.insert({
        table: staging,
        values: [...attributed].map(([k, usd]) => {
          const [stream, account] = k.split(' ')
          return { account, stream, month: Number(p), revenue_usd: usd1e12String(usd) }
        }),
        format: 'JSONEachRow',
      })
    }

    // Refuse to publish a month that would lose revenue at its next merge; the
    // live table keeps serving the month's previous publication and the error
    // reaches the cycle log (the runner catches per job).
    const collisionsRes = await client.query({ query: accountRevenueKeyCollisionsSql(p, staging), format: 'JSONEachRow' })
    const collisions = Number((await collisionsRes.json<{ n: string }>())[0]?.n ?? 0)
    if (collisions > 0) {
      throw new Error(`account_revenue ${p}: ${collisions} (account, stream) keys written twice — a ReplacingMergeTree keeps one row per key, so the month was not published`)
    }
  })
  return { model, rows: await countPublished(client, live, 'month', built) }
}

// ───────────────────────────── xcm_arrivals ─────────────────────────────
// Store the inbound-XCM arrivals the activity feed already decodes, so they can be
// answered in SQL. `raw_xcm_activity.recipient` is NULL on all 988,879 inbound and
// processed rows — the chain emits no beneficiary for an arrival, it lives in the XCM
// program's un-emitted `DepositAsset` — so nothing in the database could attribute an
// arrival to an account for analysis or the Data API.
//
// This job CALLS the feed's own walk (`xcmInboundCreditsForBlocks`) rather than
// restating it in SQL. A SQL restatement was written first and measured against the
// walk: it drifted four separate ways (a barrier set missing `DmpQueue.ExecutedDownward`,
// a credit set missing `Balances.Issued`/`Minted`, reserved-account prefixes of
// `modl|ETH\0` instead of `modl|sibl|para`, and no handling of the crossable events the
// run must step over — without crossing `EVM.Log`, 149 of the first 151 HOLLAR arrivals
// decode to nothing). One walk, two consumers, parity by construction.
//
// Coverage is an INGEST-TIME watermark per month, like every other job here, never a
// block range between the derived table's own min and max. A block range cannot
// express this model's coverage at all, for two reasons that both lose rows
// silently:
//   * a block that processed a message but decoded to no credit writes nothing,
//     so "there is a derived row at block N" is not "block N has been walked" —
//     a low-end fill interrupted after its first chunk moved the derived minimum
//     down to the source minimum and every block in between was then considered
//     covered forever;
//   * a raw row CORRECTED inside the covered range is invisible to a range, so
//     the arrival it should have produced (or withdrawn) never materialised.
// An ingest-time watermark answers both: a backfilled or corrected row carries a
// newer `ingested_at` than the derived partition's `computed_at`, whatever block
// it sits at.
//
// The same barrier list the walk terminates on, so this selects exactly the blocks the
// walk can decode — a second copy here is how the SQL version started drifting.
const XCM_MESSAGE_EVENTS = XCM_BARRIER_EVENTS.map(n => `'${n}'`).join(',')

// Blocks handed to one walk call. The walk reads per block, so a chunk bounds
// both the ClickHouse reads it issues and the rows held in memory.
const XCM_ARRIVALS_CHUNK_BLOCKS = 5_000

/** Splits a block list into bounded walk chunks, in order, covering it exactly. */
export function xcmArrivalsChunks(blocks: readonly number[], size = XCM_ARRIVALS_CHUNK_BLOCKS): number[][] {
  const chunks: number[][] = []
  for (let start = 0; start < blocks.length; start += size) chunks.push(blocks.slice(start, start + size))
  return chunks
}

/**
 * Ingest-time slack on the per-partition re-walk.
 *
 * A pass stamps `computed_at = now()` on the rows it writes, so a raw row that
 * landed WHILE the pass was running carries an `ingested_at` below that stamp and
 * would never be selected again. Re-walking the blocks whose raw rows were
 * ingested in the hour before the partition's own derivation closes that window;
 * the walk is idempotent (replacement is per (block_height, event_index)), so the
 * overlap costs reads and never correctness.
 */
export const XCM_ARRIVALS_INGEST_OVERLAP_SECONDS = 3_600

export function xcmArrivalsStaleMonthsSql(): string {
  return `
    SELECT toString(src.p) AS p, toString(src.src_ingest) AS src_ingest, toString(der.der_computed) AS der_computed,
           src.src_ingest <= now() - INTERVAL ${INGEST_SETTLE_SECONDS} SECOND AS settled
    FROM (
      SELECT toYYYYMM(block_timestamp) AS p, max(ingested_at) AS src_ingest
      FROM price_data.raw_xcm_activity
      WHERE name IN (${XCM_MESSAGE_EVENTS})
      GROUP BY p
    ) AS src
    LEFT JOIN (
      SELECT toYYYYMM(block_timestamp) AS p, max(computed_at) AS der_computed
      FROM price_data.xcm_arrivals
      GROUP BY p
    ) AS der ON src.p = der.p
    -- Same non-nullable LEFT JOIN rule as staleBucketsSql above: an absent
    -- derived month carries the DateTime epoch, never NULL.
    -- Within the settle margin, not only after it: a row can become visible after a
    -- pass that is stamped later than it.
    WHERE der.der_computed = toDateTime(0) OR src.src_ingest > der.der_computed - INTERVAL ${INGEST_SETTLE_SECONDS} SECOND
    ORDER BY src.p`
}

/**
 * The blocks of one month whose XCM rows the derived month has not seen: every
 * message block when the month has never been derived, otherwise the ones whose
 * raw rows were (re-)ingested since it was, plus the overlap above.
 */
export function xcmArrivalsPendingBlocksSql(): string {
  return `SELECT DISTINCT block_height FROM price_data.raw_xcm_activity
          WHERE toYYYYMM(block_timestamp) = {partition:UInt32}
            AND name IN (${XCM_MESSAGE_EVENTS})
            AND ingested_at > {since:DateTime}
          ORDER BY block_height
          ${FULL_HISTORY_SETTINGS}`
}

// A month whose message blocks all decode to nothing writes no arrivals, so the
// LEFT JOIN miss would re-mark it stale on every cycle forever. Same idiom as
// partitionsNeedingRebuild above.
const xcmArrivalsRebuilt = new Map<string, string>()

interface XcmArrivalsPartition { p: string; src_ingest: string; der_computed: string; settled: number }

export async function runXcmArrivals(client: ClickHouseClient): Promise<DerivationResult> {
  const model = 'xcm_arrivals'
  const res = await client.query({ query: xcmArrivalsStaleMonthsSql(), format: 'JSONEachRow' })
  const candidates = await res.json<XcmArrivalsPartition>()
  const stale = new Set(partitionsNeedingRebuild([...candidates], xcmArrivalsRebuilt))
  if (!stale.size) return { model, rows: 0 }

  let written = 0
  for (const candidate of candidates) {
    if (!stale.has(candidate.p)) continue
    const blocks = await pendingXcmBlocks(client, candidate)
    for (const chunk of xcmArrivalsChunks(blocks)) {
      const credits = await xcmInboundCreditsForBlocks(chunk)
      if (!credits.length) continue
      await insertXcmArrivals(client, credits)
      written += credits.length
    }
    // Only once the whole month walked — a chunk that threw leaves the month a
    // candidate, and the next cycle re-walks it from the same watermark — and only
    // once settled, so its newest second is walked again after its rows stop landing.
    if (Number(candidate.settled)) xcmArrivalsRebuilt.set(candidate.p, candidate.src_ingest)
  }
  return { model, rows: written }
}

// Only the blocks that actually processed a message; the walk is given nothing else.
async function pendingXcmBlocks(client: ClickHouseClient, candidate: XcmArrivalsPartition): Promise<number[]> {
  const derived = Math.floor(Date.parse(`${candidate.der_computed.trim().replace(' ', 'T')}Z`) / 1000)
  const since = Number.isFinite(derived) && derived > 0
    ? Math.max(0, derived - XCM_ARRIVALS_INGEST_OVERLAP_SECONDS)
    : 0
  const res = await client.query({
    query: xcmArrivalsPendingBlocksSql(),
    query_params: { partition: Number(candidate.p), since: chTimestamp(since) },
    format: 'JSONEachRow',
  })
  return (await res.json<{ block_height: number }>()).map(x => Number(x.block_height))
}

function sqlQuote(v: string): string {
  return `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

async function insertXcmArrivals(client: ClickHouseClient, credits: XcmInboundCredit[]): Promise<void> {
  const values = credits.map(c => `(${c.blockHeight},${c.eventIndex},${sqlQuote(c.ts)},${sqlQuote(c.who)},` +
    `${c.assetId},${sqlQuote(c.amount)},${sqlQuote(c.messageId ?? '')},${c.barrierEventIndex},` +
    `${Math.min(c.barriersInContext, 255)},` +
    `${sqlQuote(c.barriersInContext === 1 ? 'exact' : 'ambiguous')},` +
    `${sqlQuote(c.fromChain ?? '')},${c.fromParachainId ?? 'NULL'},now())`).join(',')
  await client.command({
    query: `INSERT INTO price_data.xcm_arrivals
      (block_height, event_index, block_timestamp, account, asset_id, amount, message_id,
       message_event_index, barriers_in_context, attribution, from_chain, from_parachain_id, computed_at)
      VALUES ${values}`,
  })
}

// ───────────────────────── pair_route_ohlc ─────────────────────────
// Route-priced pair candles (services/pairRouteFold.ts; the tables' declaration in
// clickhouse/schema/014_pair_routes.sql carries the model). A progressive bucket
// fold whose bucket is a chain-time hour of raw_block_snapshots:
//
//  * The watermarks. pair_route_hour_watermarks holds both sides of the staleness
//    test per hour: the source side MV-fed from raw_block_snapshots' three narrow
//    key columns (newest snapshot ingest, block span), the derived side written by
//    this job once it has published the hour (when it computed it, how far into it
//    it got). The v3 pools' logs have a watermark of their own (below); the
//    Omnipool fee legs the fee estimates read (raw_events → pool_swap_legs) land
//    with the same raw ranges as the snapshots.
//  * The cut. The head hour is folded while it fills (recomputed every cycle until
//    its newest snapshot has settled), so the stored model trails the chain by
//    about one cycle — the readers fold the rest on request; an hour is folded only
//    once the price pipeline has reached it (its priced asset set and USD
//    notionals come from ohlc_1h) and never below the price pipeline's floor.
//  * Publication. A recomputed hour is ONE insert per table of its rows plus an
//    is_deleted row for each key the hour held and no longer does, into
//    ReplacingMergeTree(computed_at, is_deleted): a recomputed hour equals a fresh
//    build of it, the insert is atomic (one part), and a cycle writes only in the
//    hours it recomputed. A row this process already wrote with the same content,
//    and that the table still holds under the stamp it wrote it with, is left as it
//    is (publishPairRouteWindow); a new process writes a window whole. A day
//    touched is then re-aggregated from its hourly rows the same way. Readers read
//    FINAL on one pair's primary-key prefix.
//  * The filling hour is folded on from its last closed 5 minutes while the inputs
//    before that point are the ones already folded, and from its start otherwise
//    (FoldResume) — the same rows either way.
//  * A cycle folds at most PAIR_ROUTE_HOURS_PER_CYCLE stale hours, newest first:
//    the head stays fresh while a history refold proceeds a slice per cycle.
//  * The v3 pools. A pool's state at an hour replays every log of it before the
//    hour, so a v3 log's ingest (v3_ingest, MV-fed by topic from raw_evm_logs)
//    re-marks its own hour and every later one: the stale test reads the running
//    max of v3_ingest. A new pool, a backfilled or repaired log refolds from its
//    hour on; a live log lands in the head hour.
//  * The rule. Each hour is fingerprinted on the route rule now in force for it
//    (pairRoutes ROUTE_RULE_BASE for every hour, ROUTE_RULE_V3 for an hour at or
//    after the first v3 pool's creation, ROUTE_RULE_OMNI_SLIP at or after the first
//    Omnipool.SlipFeeSet) XOR the inputs of each part the hour can see (the v3 pools
//    created at or below its last block with their tokens' registry mapping, fee
//    and tick spacing; every SlipFeeSet at or below it); the fold stores the
//    fingerprint it computed under (der_rule), and a differing one is stale.
//    Changing the rule — a new slip fee, a pool's token gaining its registry
//    entry — re-marks exactly the hours it can touch, with no marker.
//  * Prices and the registry. An hour's priced set and USD notionals are its own
//    candles: a price row written for the hour (price_ingest, MV-fed from
//    price_data.prices) re-marks it. Each asset's decimals are in the hour's
//    fingerprint from the first hour the asset was priced, so a decimals
//    correction re-marks exactly the hours it can change.
//  * Hour boundaries. An hour starts on the routes the previous hour closed on (its
//    1h rows' `route`); refolding an hour whose closing routes change re-marks the
//    next one, which stops at the first hour whose closing routes come out alike.

export const PAIR_ROUTE_HOURS_PER_CYCLE = 72

/** The route-rule fingerprint of an hour whose last block is `maxb` (UInt64 SQL; reads the WITH scalars of pairRouteStaleHoursSql). */
function pairRouteRuleFingerprintSql(maxb: string, hour: string): string {
  const part = (name: string, version: number) => (version ? `cityHash64('pair-route:${name}', toUInt64(${version}))` : 'toUInt64(0)')
  // Each part: its rule version, XOR the inputs of it the hour can see.
  // Each input list is ONE array of (from, hash) pairs: two separate groupArray
  // scalars over one CTE need not list its rows in the same order (parallel
  // aggregation), which paired hashes with the wrong blocks and made the
  // fingerprint differ between evaluations of the same inputs.
  const scoped = (from: string, name: string, version: number, pairs: string) => `if(${maxb} >= ${from},
         bitXor(${part(name, version)},
                arrayReduce('groupBitXor', arrayMap(p -> if(tupleElement(p, 1) <= ${maxb}, tupleElement(p, 2), toUInt64(0)), ${pairs}))),
         toUInt64(0))`
  return `bitXor(bitXor(bitXor(${part('base', ROUTE_RULE_BASE)},
      ${scoped('v3_from', 'v3', ROUTE_RULE_V3, 'v3_pairs')}),
      ${scoped('slip_from', 'omni-slip', ROUTE_RULE_OMNI_SLIP, 'slip_pairs')}),
      arrayReduce('groupBitXor', arrayMap(p -> if(tupleElement(p, 1) <= toUnixTimestamp(${hour}), tupleElement(p, 2), toUInt64(0)), dec_pairs)))`
}

/** The Omnipool slip fee's inputs: every SlipFeeSet and, from runtime 459, every per-asset AssetSlipFeeLevelSet, oldest first. */
export interface PairRouteSlipEvents { fees: SlipFeeRow[]; levels: SlipLevelRow[] }
const pairRouteSlipEvents = new PartitionedRareEvents<{ block_height: number; event_index: number; event_name: string; permill: number; asset: number; level: number }>({
  eventNames: ['Omnipool.SlipFeeSet', 'Omnipool.AssetSlipFeeLevelSet'],
  columnsSql: `block_height, event_index, event_name, toUInt32(JSONExtractUInt(args_json, 'slipFee', 'maxSlipFee')) AS permill,
               toUInt32(JSONExtractUInt(args_json, 'assetId')) AS asset, toUInt32(JSONExtractUInt(args_json, 'level')) AS level`,
})
async function readPairRouteSlipEvents(client: ClickHouseClient): Promise<PairRouteSlipEvents> {
  const events = (await pairRouteSlipEvents.rows(client)).map(r => ({ ...r, b: r.block_height, ei: r.event_index }))
  return {
    fees: events.filter(e => e.event_name === 'Omnipool.SlipFeeSet').map(({ b, ei, permill }) => ({ b, ei, permill })),
    levels: events.filter(e => e.event_name === 'Omnipool.AssetSlipFeeLevelSet').map(({ b, ei, asset, level }) => ({ b, ei, asset, level })),
  }
}

export function pairRouteStaleHoursSql(slip: PairRouteSlipEvents): string {
  return staleBucketsSql({
    with: `least((SELECT max(hour) FROM ${PAIR_ROUTE_WATERMARKS_TABLE}),
      toStartOfHour((SELECT max(block_timestamp) FROM price_data.blocks)),
      (SELECT max(interval_start) FROM price_data.ohlc_1h)) AS cut,
    ${PRICED_FLOOR_SQL} AS floor,
    ${V3_TOKEN_ASSETS_CTE},
    v3_pools AS (
      SELECT min(p.block_height) AS created,
             cityHash64(lower(p.pool_address), any(p.fee), any(p.tick_spacing),
                        any(${v3TokenAssetSql('t0.asset_id', 'p.token0')}), any(${v3TokenAssetSql('t1.asset_id', 'p.token1')})) AS h
      FROM price_data.uniswap_v3_pools AS p
      LEFT JOIN token_assets AS t0 ON t0.addr = lower(p.token0)
      LEFT JOIN token_assets AS t1 ON t1.addr = lower(p.token1)
      GROUP BY lower(p.pool_address)
    ),
    (SELECT if(count() = 0, toUInt32(4294967295), toUInt32(min(created))) FROM v3_pools) AS v3_from,
    (SELECT groupArray((created, h)) FROM v3_pools) AS v3_pairs,
    -- The Omnipool slip fee's inputs (pairRoutes omniSlipSide). A level set re-marks
    -- exactly the hours at or after it.
    slip_sets AS (
      SELECT tupleElement(e, 1) AS b, cityHash64(b, tupleElement(e, 2), tupleElement(e, 3)) AS h
      FROM (SELECT arrayJoin(CAST([${slip.fees.map(e => `(${e.b},${e.ei},${e.permill})`).join(',')}], 'Array(Tuple(UInt32, UInt32, UInt64))')) AS e)
      UNION ALL
      SELECT tupleElement(e, 1) AS b, cityHash64('level', b, tupleElement(e, 2), tupleElement(e, 3), tupleElement(e, 4)) AS h
      FROM (SELECT arrayJoin(CAST([${slip.levels.map(e => `(${e.b},${e.ei},${e.asset},${e.level})`).join(',')}], 'Array(Tuple(UInt32, UInt32, UInt64, UInt64))')) AS e)
    ),
    (SELECT if(count() = 0, toUInt32(4294967295), toUInt32(min(b))) FROM slip_sets) AS slip_from,
    (SELECT groupArray((b, h)) FROM slip_sets) AS slip_pairs,
    -- Each asset's decimals from the first hour it was priced (an unpriced asset is
    -- in no pair yet, so a registration re-marks nothing, a decimals correction
    -- every hour the asset was priced in).
    dec_assets AS (
      SELECT o.asset_id AS a, toUnixTimestamp(min(o.interval_start)) AS first_t, cityHash64(o.asset_id, any(r.decimals)) AS h
      FROM price_data.ohlc_1h AS o
      INNER JOIN (SELECT asset_id, argMax(decimals, observed_block) AS decimals FROM price_data.assets GROUP BY asset_id) AS r ON r.asset_id = o.asset_id
      GROUP BY o.asset_id
    ),
    (SELECT groupArray((first_t, h)) FROM dec_assets) AS dec_pairs,
    src AS (
      SELECT bucket, greatest(snap_ingest, v3_cum, price_ing) AS src_ingest, minb, maxb
      FROM (
        SELECT hour AS bucket, max(src_ingest) AS snap_ingest, min(minb) AS minb, max(maxb) AS maxb, max(price_ingest) AS price_ing,
               max(max(v3_ingest)) OVER (ORDER BY hour ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS v3_cum
        FROM ${PAIR_ROUTE_WATERMARKS_TABLE}
        GROUP BY hour
      )
      WHERE maxb > 0
    )`,
    // The alias reuses the column's name, so n reads the alias (the aggregate)
    // rather than nesting max() in max().
    derived: `SELECT hour AS bucket, max(der_computed) AS der_computed, toUInt64(der_computed > toDateTime(0)) AS n,
        tupleElement(max(der_rule), 2) AS fp_min, fp_min AS fp_max
      FROM ${PAIR_ROUTE_WATERMARKS_TABLE}
      GROUP BY hour`,
    valued: false,
    bucketFingerprint: pairRouteRuleFingerprintSql('maxb', 'bucket'),
    gate: 'src.bucket <= cut AND src.bucket >= floor',
    columns: 'toString(src.minb) AS minb, toString(src.maxb) AS maxb',
  })
}

export interface PairRouteStaleHour extends StaleBucket { minb: string; maxb: string }

/** What every hour of one fold run shares: the reserve map, decimals, the priced sets and notionals. */
async function pairRouteShared(client: ClickHouseClient, hours: readonly string[]): Promise<{
  reservePairs: Set<string>
  priced: Map<string, { ids: number[]; usd: Map<number, number> }>
  v3From: number
}> {
  const [rp, pr, v3] = await Promise.all([
    client.query({ query: PAIR_ROUTE_RESERVE_PAIRS_SQL, format: 'JSONEachRow' }),
    client.query({ query: pairRoutePricedSql(), query_params: { hours: [...hours] }, format: 'JSONEachRow' }),
    client.query({ query: `SELECT min(block_height) AS b FROM price_data.uniswap_v3_events WHERE kind = 'pool'`, format: 'JSONEachRow' }),
  ])
  const reservePairs = new Set((await rp.json<{ u: number; a: number }>()).map(r => `${r.u}:${r.a}`))
  const priced = new Map<string, { ids: number[]; usd: Map<number, number> }>()
  for (const r of await pr.json<{ hour: string; ids: number[]; opens: number[] }>()) {
    const ids = r.ids.map(Number)
    priced.set(r.hour, { ids, usd: new Map(ids.map((id, i) => [id, Number(r.opens[i])])) })
  }
  const v3From = Number((await v3.json<{ b: number | string }>())[0]?.b ?? 0) || Number.MAX_SAFE_INTEGER
  return { reservePairs, priced, v3From }
}

/**
 * Folds one day partition's stale hours into the staging twin: each hour's rows
 * from pairRouteFold.foldHour, then the day's rows from the twin's hourly rows.
 * Exported for the history refold, which runs day partitions in parallel through
 * this same function.
 */
type StoredInterval = keyof typeof PAIR_ROUTE_TABLES

/** The keys a table holds in [from, to) (their newest versions), as `lo:hi:unix` → the key's stored route. */
/**
 * The keys a window of one table holds (newest version, not deleted), with the
 * hourly and daily rows' `route` — the 1h route is the next hour's seed. The
 * 5-minute table's projection carries the keys only, so its route reads ''.
 */
export function pairRouteHeldSql(iv: StoredInterval): string {
  return `-- pair-route:held
      SELECT asset_lo, asset_hi, toUnixTimestamp(t_start) AS t, toString(v_computed_at) AS v_at, ${iv === '5min' ? "'' AS v_route" : 'v_route'}
      FROM (${pairRouteLatestSql(PAIR_ROUTE_TABLES[iv], iv === '5min' ? ['computed_at'] : ['computed_at', 'route'])})`
}

/** A held key's newest version: when it was computed, and its route (the 1h and 1d tables'). */
interface HeldRow { at: string; route: string }

async function heldKeys(client: ClickHouseClient, iv: StoredInterval, from: number, to: number): Promise<Map<string, HeldRow>> {
  const res = await client.query({
    query: pairRouteHeldSql(iv),
    query_params: { from: chTimestamp(from), to: chTimestamp(to) },
    format: 'JSONEachRow',
  })
  return new Map((await res.json<{ asset_lo: number; asset_hi: number; t: number; v_at: string; v_route: string }>())
    .map(r => [`${r.asset_lo}:${r.asset_hi}:${r.t}`, { at: r.v_at, route: r.v_route }]))
}

/** Per `lo:hi`, the route in force at the close of the hour starting at `hour` (its stored 1h rows). */
async function closingRoutes(client: ClickHouseClient, hour: number): Promise<Map<string, string>> {
  const held = await heldKeys(client, '1h', hour, hour + 3_600)
  return new Map([...held].map(([k, { route }]) => [k.split(':').slice(0, 2).join(':'), route]))
}

const rowKey = (r: { asset_lo: number; asset_hi: number; interval_start: string }) =>
  `${r.asset_lo}:${r.asset_hi}:${chTimestampSeconds(r.interval_start)}`

/**
 * What this process last wrote of the windows it recomputes while they fill, per key:
 * the row's content and the computed_at it was written under. A recomputed row equal to
 * it, that the table still holds under that same stamp, is already published and is not
 * written again. In memory: a new process writes a window whole the first time, and so
 * does any key another writer replaced or a hand dropped.
 */
const pairRoutePublished = new Map<string, Map<string, { at: string; content: string }>>()
/** Windows remembered: the filling hour's two and its day's, and the ones before them while they settle. */
const PAIR_ROUTE_PUBLISHED_WINDOWS = 6

const rowContent = ({ computed_at: _at, ...r }: PairRouteRow): string => JSON.stringify(r)

/** Test seam: forget what was published, as a new process starts. */
export function resetPairRouteMemory(): void {
  pairRoutePublished.clear()
  pairRouteResumes.clear()
}

/**
 * Publishes one window of one table: its recomputed rows that are not already there,
 * and an is_deleted row for every key the window held that the recomputation no longer
 * has — one insert.
 */
export async function publishPairRouteWindow(
  client: ClickHouseClient, iv: StoredInterval, from: number, to: number, rows: readonly PairRouteRow[], computedAt: string,
): Promise<number> {
  const held = await heldKeys(client, iv, from, to)
  const now = new Set(rows.map(rowKey))
  const window = `${iv}@${from}`
  const before = pairRoutePublished.get(window)
  const after = new Map<string, { at: string; content: string }>()
  const values: Array<Record<string, unknown>> = []
  for (const row of rows) {
    const key = rowKey(row)
    const content = rowContent(row)
    const last = before?.get(key)
    if (last && last.content === content && held.get(key)?.at === last.at) { after.set(key, last); continue }
    after.set(key, { at: computedAt, content })
    const { iv: _iv, ...r } = row
    values.push({ ...r, is_deleted: 0 })
  }
  // Forgotten until the insert has landed: a failed one leaves the table's state unknown.
  pairRoutePublished.delete(window)
  const remember = () => {
    pairRoutePublished.set(window, after)
    for (const k of pairRoutePublished.keys()) { if (pairRoutePublished.size <= PAIR_ROUTE_PUBLISHED_WINDOWS) break; pairRoutePublished.delete(k) }
  }
  for (const k of held.keys()) {
    if (now.has(k)) continue
    const [lo, hi, t] = k.split(':').map(Number) as [number, number, number]
    values.push({
      asset_lo: lo, asset_hi: hi, interval_start: chTimestamp(t), open: '0', high: '0', low: '0', close: '0', route: '', routes: 0,
      fee_ppm: 0, buckets: 0, complete: 0, first_block: 0, last_block: 0, computed_at: computedAt, is_deleted: 1,
    })
  }
  if (values.length) await client.insert({ table: PAIR_ROUTE_TABLES[iv], values, format: 'JSONEachRow' })
  remember()
  return values.length
}

/**
 * The folds of the hours a cycle recomputes again and again — the filling one and the
 * one before it while it settles — kept so the next cycle goes on from the last closed
 * 5 minutes (FoldResume). Hour start → its fold.
 */
const pairRouteResumes = new Map<number, FoldResume>()
const PAIR_ROUTE_RESUMED_HOURS = 2
/** The v3 pools' logs, held so a cycle reads the new ones only (V3EventLog: the statement's own answer). */
const pairRouteV3Log = new V3EventLog()

/**
 * Folds stale hours and publishes them (each hour, then each day it touched, then
 * the hour's derived watermark). Exported for the history refold, which runs hours
 * in parallel through this same function.
 */
export async function foldPairRouteHours(client: ClickHouseClient, hours: readonly PairRouteStaleHour[], computedAtSec = Math.floor(Date.now() / 1000)): Promise<number> {
  if (!hours.length) return 0
  const computedAt = chTimestamp(computedAtSec)
  const shared = await pairRouteShared(client, hours.map(h => h.bucket))
  const decimals = (id: number) => assetDescriptor(id).decimals
  const days = new Set<number>()
  const inRun = new Set(hours.map(h => chTimestampSeconds(h.bucket)))
  const resumes = new Map([...inRun].sort((a, b) => b - a).slice(0, PAIR_ROUTE_RESUMED_HOURS)
    .map(hour => [hour, pairRouteResumes.get(hour) ?? new FoldResume()]))
  const decimalsKey = allExplorerAssets().map(a => `${a.assetId}:${a.decimals}`).sort().join(' ')
  for (const [hour, resume] of resumes) { resume.decimalsKey = decimalsKey; pairRouteResumes.set(hour, resume) }
  for (const hour of [...pairRouteResumes.keys()].sort((a, b) => b - a).slice(PAIR_ROUTE_RESUMED_HOURS)) pairRouteResumes.delete(hour)
  // Their v3 logs, read once up to the newest block of the run: an earlier hour's are the ones at or below its own.
  const newestBlock = Math.max(...hours.map(h => Number(h.maxb)))
  let logs: Promise<V3EventRow[]> | null = null
  const v3 = async (b1: number) => (await (logs ??= pairRouteV3Log.upTo(client, newestBlock))).filter(r => Number(r.b) <= b1)
  const slip = await readPairRouteSlipEvents(client)
  const slipFee = async (b1: number) => slip.fees.filter(r => r.b <= b1)
  const slipLevel = async (b1: number) => slip.levels.filter(r => r.b <= b1)
  let written = 0
  for (const h of hours) {
    const hour = chTimestampSeconds(h.bucket)
    const pricedHour = shared.priced.get(h.bucket)
    let rows: PairRouteRow[] = []
    let lastBlock = 0, lastTs = 0
    if (pricedHour?.ids.length) {
      const inputs = await loadFoldHourInputs(client, { hour, minb: Number(h.minb), maxb: Number(h.maxb) }, {
        priced: pricedHour.ids, usd: pricedHour.usd, decimals, reservePairs: shared.reservePairs, computedAt,
        v3: Number(h.maxb) >= shared.v3From,
      }, { slipFee, slipLevel, ...(resumes.has(hour) ? { v3 } : {}) })
      // The hour starts on the routes the previous hour closed on, so a route held
      // by the switch margin carries across the hour boundary as it does across buckets.
      const out = foldHour({ ...inputs, seed: await closingRoutes(client, hour - 3_600) }, resumes.get(hour))
      rows = out.rows
      lastBlock = out.lastBlock
      lastTs = out.lastTs
    } else {
      // No candle that hour: nothing to route, but the hour is still folded.
      const res = await client.query({ query: pairRouteBlocksSql(), query_params: { b0: Number(h.minb), b1: Number(h.maxb) }, format: 'JSONEachRow' })
      const blocks = await res.json<{ b: number; t: number }>()
      const last = blocks[blocks.length - 1]
      lastBlock = Number(last?.b ?? 0)
      lastTs = Number(last?.t ?? 0)
    }
    written += await publishPairRouteWindow(client, '5min', hour, hour + 3_600, rows.filter(r => r.iv === '5min'), computedAt)
    const before = await closingRoutes(client, hour)
    written += await publishPairRouteWindow(client, '1h', hour, hour + 3_600, rows.filter(r => r.iv === '1h'), computedAt)
    // The next hour started on this hour's closing routes: when they changed, it is
    // stale (unless this run folds it next). The cascade stops at the first hour
    // whose closing routes come out the same.
    const after = new Map(rows.filter(r => r.iv === '1h').map(r => [`${r.asset_lo}:${r.asset_hi}`, r.route]))
    if (!inRun.has(hour + 3_600) && !sameRoutes(before, after)) await markPairRouteHourStale(client, hour + 3_600)
    await client.insert({
      table: PAIR_ROUTE_WATERMARKS_TABLE,
      values: [{
        hour: h.bucket, src_ingest: chTimestamp(0), minb: 4_294_967_295, maxb: 0, v3_ingest: chTimestamp(0),
        der_computed: computedAt, der_last_block: lastBlock, der_last_ts: chTimestamp(lastTs), der_rule: [computedAt, h.fingerprint],
      }],
      format: 'JSONEachRow',
    })
    days.add(Math.floor(hour / 86_400) * 86_400)
  }
  for (const day of days) {
    const hoursRes = await client.query({
      query: `SELECT uniqExact(hour) AS n FROM ${PAIR_ROUTE_WATERMARKS_TABLE} WHERE hour >= {day:DateTime} AND hour < {day:DateTime} + INTERVAL 1 DAY AND maxb > 0`,
      query_params: { day: chTimestamp(day) },
      format: 'JSONEachRow',
    })
    const dayHours = Number((await hoursRes.json<{ n: string }>())[0]?.n ?? 0)
    const res = await client.query({ query: pairRouteDailyRowsSql(), query_params: { from: chTimestamp(day), to: chTimestamp(day + 86_400), hours: dayHours }, format: 'JSONEachRow' })
    const daily = (await res.json<Record<string, string | number>>()).map(r => ({
      iv: '1d' as const, asset_lo: Number(r.asset_lo), asset_hi: Number(r.asset_hi), interval_start: String(r.d_start),
      open: String(r.d_open), high: String(r.d_high), low: String(r.d_low), close: String(r.d_close),
      route: String(r.d_route), routes: Number(r.d_routes), fee_ppm: Number(r.d_fee), buckets: Number(r.d_buckets),
      complete: Number(r.d_complete), first_block: Number(r.d_first), last_block: Number(r.d_last), computed_at: computedAt,
    }))
    written += await publishPairRouteWindow(client, '1d', day, day + 86_400, daily, computedAt)
  }
  return written
}

const sameRoutes = (a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean =>
  a.size === b.size && [...a].every(([k, v]) => b.get(k) === v)

/** Re-marks an already folded hour (its seed changed): a newer derived rule stamp with fingerprint 0. */
async function markPairRouteHourStale(client: ClickHouseClient, hour: number): Promise<void> {
  const res = await client.query({
    query: `SELECT max(der_computed) > toDateTime(0) AS folded FROM ${PAIR_ROUTE_WATERMARKS_TABLE} WHERE hour = {hour:DateTime}`,
    query_params: { hour: chTimestamp(hour) },
    format: 'JSONEachRow',
  })
  if (!Number((await res.json<{ folded: number }>())[0]?.folded ?? 0)) return
  pairRouteCascadeMarks++
  await client.insert({
    table: PAIR_ROUTE_WATERMARKS_TABLE,
    values: [{ hour: chTimestamp(hour), src_ingest: chTimestamp(0), minb: 4_294_967_295, maxb: 0, v3_ingest: chTimestamp(0), der_rule: [chTimestamp(Math.floor(Date.now() / 1000)), '0'] }],
    format: 'JSONEachRow',
  })
}

/** Hours re-marked by a changed seed since the process started (a diagnostic the cycle logs). */
export let pairRouteCascadeMarks = 0

export async function runPairRouteOhlc(client: ClickHouseClient, hoursPerCycle = PAIR_ROUTE_HOURS_PER_CYCLE): Promise<DerivationResult> {
  const model = 'pair_route_ohlc'
  if (!allExplorerAssets().length) {
    console.log(`[derivations] ${model} skipped: asset registry empty`)
    return { model, rows: 0 }
  }
  // computed_at is the instant the cycle read the watermarks, so a snapshot
  // ingested while the cycle runs re-marks its hour.
  const computedAtSec = Math.floor(Date.now() / 1000)
  const res = await client.query({ query: pairRouteStaleHoursSql(await readPairRouteSlipEvents(client)), format: 'JSONEachRow' })
  const stale = await res.json<PairRouteStaleHour>()
  if (!stale.length) return { model, rows: 0 }
  const slice = [...stale].sort((a, b) => b.bucket.localeCompare(a.bucket)).slice(0, hoursPerCycle)
  // Oldest first within the slice, so a day's hours are folded before it is re-aggregated.
  slice.sort((a, b) => a.bucket.localeCompare(b.bucket))
  const marksBefore = pairRouteCascadeMarks
  const rows = await foldPairRouteHours(client, slice, computedAtSec)
  if (pairRouteCascadeMarks > marksBefore) console.log(`[derivations] ${model}: ${pairRouteCascadeMarks - marksBefore} next hour(s) re-marked by a changed closing route`)
  return { model, rows }
}

// ─────────────────────────── user revenue ───────────────────────────
// What users EARN on Hydration, net, booked when it accrues (services/
// userRevenueStreams.ts for the semantics, services/userRevenueFold.ts and
// userRevenueWindow.ts for the computation, clickhouse/schema/016_user_revenue.sql
// for the tables). Two jobs over ONE computation (computeUserRevenueWindow):
//
//  * account_user_revenue — the MONTH is the bucket. A stale month is rebuilt
//    whole from its opening exposure anchor (anchor(m), what every pot's holders
//    held at the month's start) and published in this order: the next month's
//    anchor into the anchor's staging twin, then the month's day-grain facts
//    (account_user_revenue_daily) and the same build's hourly facts
//    (user_revenue_hourly) by REPLACE PARTITION, then anchor(m+1) by REPLACE
//    PARTITION LAST. Every daily row carries the fingerprint of the anchor it
//    opened from (opening_fp) and of the anchor it wrote (closing_fp), so a
//    changed anchor re-queues the month that read it — the cascade stops at the
//    first month whose anchor content is unchanged — and a crash between the
//    facts and the anchor leaves the live anchor's fingerprint different from the
//    month's closing_fp, which re-queues the month. The month still filling is
//    rebuilt over its closed hours whenever the hourly fold published one, right
//    after it (when the hour closes, and when it is restated), and otherwise an hour after its last build (closing_fp 0,
//    no anchor).
//  * user_revenue_hourly — the HOUR is the bucket, for the head's freshness: the
//    newest stale closed hours of the current and the previous month (a month
//    whose anchor exists) are recomputed from that anchor (advanced to the hours
//    by the month's own sources) and republished into the month's hourly
//    partition, its other hours kept. Restating older months is the account
//    fold's: its month build republishes the hourly partition as well.
// Because both publish sums of the same per-(account, hour) cells, a month's
//   Σ daily == Σ hourly   per (stream, holder_class)
// holds whenever both last folded it from the same inputs (the account fold's
// month build writes both).
//
// Staleness, from ingest-time watermarks (never a forward cursor):
//   * own-hour sources, which re-mark only the hours they name — the venues' fee
//     legs (pool_swap_hour_watermarks), the price rows
//     (pair_route_hour_watermarks.price_ingest: the hour and the next, whose
//     events are valued at its candle), the 600-block pool state grids
//     (user_revenue_hour_watermarks 'pool_state', the hour and the next: a grid
//     interval spans the boundary), a farm sync (every hour from the farm's
//     previous sync to it — the interpolation it decides) and a voter's reward
//     record (its referendum's allocation hour, where E3 books it);
//   * cumulative sources, whose rows move every LATER hour's opening exposure —
//     every raw event and extrinsic (staking and position events, claims), the
//     money market's scaled deltas and indices ('events'/'debt' in
//     revenue_hour_watermarks), balance observations and ERC-20 deltas
//     ('state'), incentive indices, v3 rows, farm configuration, and the
//     block-bucketed liquidity-mining and XYK-share rows
//     (user_revenue_block_watermarks, mapped to hours through blocks; a bucket
//     over an hour boundary is resolved by its source rows' own blocks): an hour
//     is stale when the running max of these up to it is newer than its
//     computation (minus INGEST_SETTLE_SECONDS);
//   * definitions — a bucket's registry_fp is the registry valuation
//     fingerprint XOR-ed over the assets its cells were valued in, XOR the rule
//     version and the protocol-holder set (ruleFingerprint), XOR the identities
//     of the token-rate segments it overlaps (a later peg move decides how
//     earlier hours accrued: userRevenueTokens.pegBucketFingerprints), so a
//     registry, rule, tag or decided-segment change re-values exactly what it
//     touches; a month holding an ETH-mapped account a substrate account has
//     since bound is rebuilt under the owner's key ('binding').
// Every staleness read maps only source rows ingested after the oldest stored
// computation (`since`) to hours; older rows cannot make anything stale.
// Only CLOSED, PRICED hours are folded (below the revenue fold's cut, at or after
// the price floor). One nothing is held for is folded once the batch that closed it
// has landed (RAW_HEAD_HOUR_LANDED_SQL); a held one again only once it is SETTLED
// (sources older than INGEST_SETTLE_SECONDS), the first fold made inside that margin
// included, and the live month follows both times.
//
// The bounded catch-up lane: each job spends at most USER_REVENUE_CYCLE_BUDGET_S
// per cycle — head first (the live month, the newest stale hours), then the
// OLDEST unbuilt history — and yields between buckets, never inside one; every
// query runs under USER_REVENUE_QUERY_SETTINGS (max_threads 4, 6 GB). History
// completes over a few days of cycles while every other job keeps its cadence;
// the surfaces state the coverage meanwhile.

import { computeUserRevenueWindow, lastBlockBefore, ruleFingerprint, type AnchorIn, type AnchorRow } from '../services/userRevenueWindow.ts'
import type { HolderMembers } from '../services/userRevenueFold.ts'
import { HOUR as UR_HOUR, PRICE_CARRY_SECONDS as UR_PRICE_CARRY_SECONDS, loadFoldWindow, monthBoundsOf, monthOf, nextMonth } from '../services/userRevenueFold.ts'
import { EVM_BINDINGS_SQL } from '../services/userRevenueMm.ts'
import { loadPegGrid, pegBucketFingerprints, tokenSegments } from '../services/userRevenueTokens.ts'

export interface UserRevenueTables { hourly: string; daily: string; anchor: string }
export const USER_REVENUE_TABLES: UserRevenueTables = {
  hourly: 'price_data.user_revenue_hourly',
  daily: 'price_data.account_user_revenue_daily',
  anchor: 'price_data.user_revenue_exposure_anchor',
}
export const USER_REVENUE_HOUR_WATERMARKS_TABLE = 'price_data.user_revenue_hour_watermarks'
export const USER_REVENUE_BLOCK_WATERMARKS_TABLE = 'price_data.user_revenue_block_watermarks'
/** The tables whose rows user_revenue_block_watermarks marks (016_user_revenue.sql's MVs into it). */
export const USER_REVENUE_BLOCK_SOURCES = [
  'price_data.raw_lm_farm_entries', 'price_data.lm_deposit_farm_events', 'price_data.lm_yield_farm_events', 'price_data.xyk_lp_share_observations',
] as const

/** Per-cycle time budget of each user-revenue job, seconds (USER_REVENUE_CYCLE_BUDGET_S, default 180: a month build takes up to ~2 min). */
export function userRevenueBudgetSeconds(raw = process.env.USER_REVENUE_CYCLE_BUDGET_S): number {
  const n = Number(raw?.trim())
  return Number.isFinite(n) && n > 0 ? n : 180
}

/** Whatever else moved, the live month is rebuilt this long after its last build (liveHourClosed below names a closed hour sooner). */
export const USER_REVENUE_LIVE_MONTH_INTERVAL_S = 3_600
/** At most this many hours per hourly-fold window. */
export const USER_REVENUE_MAX_WINDOW_HOURS = 168
/** How far a candle is carried forward (userRevenueFold.PRICE_CARRY_SECONDS), in hours. */
const PRICE_CARRY_HOURS = UR_PRICE_CARRY_SECONDS / 3_600

/**
 * Per hour: the newest ingest of every source that moves it (own-hour and the
 * running max of the cumulative ones), whether it may be folded at all (closed and
 * priced, and settled or the batch that closed it landed), and whether its sources
 * have settled.
 *
 * `{since:DateTime}` bounds the expensive branches: a source row ingested at or
 * before it cannot make any bucket stale (every stored bucket was computed after
 * since + INGEST_SETTLE_SECONDS), so only newer rows are mapped to hours — the
 * farm syncs, the voting records and the block-bucketed rows, whose block → hour
 * mapping reads price_data.blocks only for the blocks those rows name. The
 * watermark tables themselves are small and always read whole (they enumerate
 * the foldable hours).
 *
 * Own-hour marks (re-mark the hours they name, no forward cascade):
 *   pool_state (the hour and the next — a grid interval spans the boundary),
 *   the fee legs, the price rows (the hour, valued at its own candle, and the
 *   next, whose events are valued at it), a farm sync (every hour from the
 *   farm's PREVIOUS sync to it: the interpolation between them), a voting record
 *   (its referendum's allocation hour, where E3 books it).
 * Cumulative marks (a row moves every later hour's opening exposure):
 *   revenue 'events'/'debt', user 'state'/'mm_inc'/'v3'/'lm_config', and the
 *   block-bucketed 'lm'/'xyk_shares' rows.
 */
export function userRevenueSourceHoursSql(): string {
  return `
    WITH ${hourlyFoldCutSql({ watermarks: REVENUE_HOUR_WATERMARKS_TABLE, valued: true })} AS cut,
    ${PRICED_FLOOR_SQL} AS floor,
    ${RAW_HEAD_HOUR_LANDED_SQL} AS landed,
    recent_buckets AS (
      SELECT bucket, max(src_ingest) AS ing FROM ${USER_REVENUE_BLOCK_WATERMARKS_TABLE}
      WHERE src_ingest > {since:DateTime} GROUP BY bucket
    ),
    -- The hours each bucket holds, each with its first block, in order. A bucket's rows are CUMULATIVE marks: the hour
    -- a row falls in is the one to re-mark (the running max carries it to every later hour).
    bucket_hours AS (
      SELECT bucket, arraySort(groupArray((first_block, hour))) AS spans FROM (
        SELECT intDiv(block_height, 600) AS bucket, toStartOfHour(block_timestamp) AS hour, min(block_height) AS first_block
        FROM price_data.blocks
        WHERE block_height >= ifNull((SELECT minOrNull(bucket) FROM recent_buckets), 4294967295) * 600
          AND intDiv(block_height, 600) IN (SELECT bucket FROM recent_buckets)
        GROUP BY bucket, hour)
      GROUP BY bucket
    ),
    -- A bucket over an hour boundary does not say which side its rows are on, so its source rows do, block by block: a
    -- row of the new hour neither holds back nor re-marks the hour before it.
    split_rows AS (
      SELECT block_height AS b, max(ingested_at) AS ing FROM (
        ${USER_REVENUE_BLOCK_SOURCES.map(t => `SELECT block_height, ingested_at FROM ${t}
        WHERE ingested_at > {since:DateTime} AND intDiv(block_height, 600) IN (SELECT bucket FROM bucket_hours WHERE length(spans) > 1)`).join(`
        UNION ALL
        `)})
      GROUP BY b
    ),
    -- The farms' syncs DEDUPLICATED to one row per identity first (the table is replayable: a re-inserted copy is
    -- its own neighbour and would hide the real previous sync), then each recent one's neighbours: an inserted sync
    -- changes the interpolation from the previous sync up to the NEXT one.
    recent_syncs AS (
      SELECT sb AS b, prev, next, ing FROM (
        SELECT block_height AS sb, ing,
               lagInFrame(block_height, 1, block_height) OVER (PARTITION BY pallet, yield_farm_id
                 ORDER BY block_height, event_index ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS prev,
               leadInFrame(block_height, 1, block_height) OVER (PARTITION BY pallet, yield_farm_id
                 ORDER BY block_height, event_index ROWS BETWEEN CURRENT ROW AND 1 FOLLOWING) AS next
        FROM (
          SELECT pallet, yield_farm_id, block_height, event_index, max(ingested_at) AS ing
          FROM price_data.lm_yield_farm_events
          WHERE event_kind = 'sync' AND (pallet, yield_farm_id) IN (
            SELECT pallet, yield_farm_id FROM price_data.lm_yield_farm_events WHERE event_kind = 'sync' AND ingested_at > {since:DateTime})
          GROUP BY pallet, yield_farm_id, block_height, event_index))
      WHERE ing > {since:DateTime}
    ),
    sync_block_hours AS (
      SELECT block_height AS b, toStartOfHour(block_timestamp) AS hour FROM price_data.blocks
      WHERE block_height IN (SELECT b FROM recent_syncs UNION ALL SELECT prev FROM recent_syncs UNION ALL SELECT next FROM recent_syncs)
    ),
    per_hour AS (
      SELECT hour, max(own) AS own, max(cum) AS cum, min(minb) AS minb, max(maxb) AS maxb
      FROM (
        SELECT hour, toDateTime(0) AS own, max(src_ingest) AS cum, min(src_minb) AS minb, max(src_maxb) AS maxb
        FROM ${REVENUE_HOUR_WATERMARKS_TABLE} GROUP BY hour
        UNION ALL
        SELECT hour, maxIf(src_ingest, kind = 'pool_state') AS own, maxIf(src_ingest, kind != 'pool_state') AS cum,
               min(src_minb) AS minb, max(src_maxb) AS maxb
        FROM ${USER_REVENUE_HOUR_WATERMARKS_TABLE} GROUP BY hour
        UNION ALL
        -- A grid interval spans the hour boundary: a pool-state row re-marks the next hour too.
        SELECT hour + INTERVAL 1 HOUR AS hour, max(src_ingest) AS own, toDateTime(0) AS cum, toUInt32(4294967295) AS minb, toUInt32(0) AS maxb
        FROM ${USER_REVENUE_HOUR_WATERMARKS_TABLE} WHERE kind = 'pool_state' GROUP BY hour
        UNION ALL
        SELECT hour, max(src_ingest) AS own, toDateTime(0) AS cum, toUInt32(4294967295) AS minb, toUInt32(0) AS maxb
        FROM ${POOL_SWAP_HOUR_WATERMARKS_TABLE} GROUP BY hour
        UNION ALL
        -- A price row values its own hour's accruals and the NEXT hour's events (the candle closed before them),
        -- and a later hour without a candle of its own CARRIES it (HourPricer.closeAt, up to PRICE_CARRY_SECONDS):
        -- a newly ingested hour re-marks itself and every hour the carry can reach. The watermark is per hour, not
        -- per asset, so the bound is the carry limit (late price rows are rare: 0 hours ingested > 3 h late).
        SELECT arrayJoin(arrayMap(i -> hour + toIntervalHour(i), range(0, ${PRICE_CARRY_HOURS} + 2))) AS hour, max(price_ingest) AS own,
               toDateTime(0) AS cum, toUInt32(4294967295) AS minb, toUInt32(0) AS maxb
        FROM price_data.pair_route_hour_watermarks WHERE price_ingest > {since:DateTime} GROUP BY hour
        UNION ALL
        SELECT bh.spans[1].2 AS hour, toDateTime(0) AS own, max(r.ing) AS cum, toUInt32(4294967295) AS minb, toUInt32(0) AS maxb
        FROM recent_buckets AS r INNER JOIN bucket_hours AS bh ON bh.bucket = r.bucket
        WHERE length(bh.spans) = 1
        GROUP BY hour
        UNION ALL
        -- A block price_data.blocks does not hold takes the hour of the nearest one before it (the bucket's first otherwise).
        SELECT bh.spans[greatest(1, arrayCount(s -> s.1 <= sr.b, bh.spans))].2 AS hour, toDateTime(0) AS own, max(sr.ing) AS cum, toUInt32(4294967295) AS minb, toUInt32(0) AS maxb
        FROM split_rows AS sr INNER JOIN bucket_hours AS bh ON bh.bucket = intDiv(sr.b, 600)
        GROUP BY hour
        UNION ALL
        -- A farm sync decides the interpolation from the farm's PREVIOUS sync to its NEXT one (an inserted sync splits
        -- that gap): it re-marks those hours, no later one.
        SELECT toDateTime(arrayJoin(range(toUInt32(hp.hour), toUInt32(hn.hour) + 1, 3600))) AS hour, max(s.ing) AS own,
               toDateTime(0) AS cum, toUInt32(4294967295) AS minb, toUInt32(0) AS maxb
        FROM recent_syncs AS s
        INNER JOIN sync_block_hours AS hp ON hp.b = s.prev
        INNER JOIN sync_block_hours AS hn ON hn.b = s.next
        GROUP BY hour
        UNION ALL
        -- A voter's reward record is booked at its referendum's ALLOCATION: it re-marks that hour only.
        SELECT toStartOfHour(a.ts) AS hour, max(r.ing) AS own, toDateTime(0) AS cum, toUInt32(4294967295) AS minb, toUInt32(0) AS maxb
        FROM (SELECT ref_index AS ref, min(block_timestamp) AS ts FROM price_data.gigahdx_reward_allocations GROUP BY ref) AS a
        INNER JOIN (SELECT ref_index AS ref, max(ingested_at) AS ing FROM price_data.gigahdx_reward_records
                    WHERE ingested_at > {since:DateTime} GROUP BY ref) AS r ON r.ref = a.ref
        GROUP BY hour
      )
      GROUP BY hour
    )
    SELECT hour, greatest(own, max(cum) OVER (ORDER BY hour ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)) AS src_ingest,
           minb, maxb, src_ingest <= now() - INTERVAL ${INGEST_SETTLE_SECONDS} SECOND AS settled,
           hour < cut AND hour >= floor AND (settled OR landed) AS foldable
    FROM per_hour`
}

/** The registry valuation fingerprint per asset, for the assets a build valued cells in. */
async function registryFingerprints(client: ClickHouseClient, assets: readonly number[]): Promise<Map<number, bigint>> {
  if (!assets.length) return new Map()
  const res = await client.query({
    query: `SELECT a, toString(${valuationRegistryFingerprintSql('a')}) AS fp FROM (SELECT arrayJoin({assets:Array(UInt32)}) AS a)`,
    query_params: { assets: [...assets] },
    format: 'JSONEachRow',
  })
  return new Map((await res.json<{ a: number; fp: string }>()).map(r => [Number(r.a), BigInt(r.fp)]))
}

const xorFp = (fps: ReadonlyMap<number, bigint>, assets: Iterable<number>, base: string): string => {
  let h = BigInt(base)
  for (const a of assets) h ^= fps.get(a) ?? 0n
  return h.toString()
}

/**
 * The current registry fingerprint per stored bucket, over the asset set its
 * cells were valued in — read from the HOURLY table for both folds (a month's
 * daily cells are the same cells, so its asset set is its hours' union): the
 * distinct (bucket, asset) pairs first, the fingerprint per pair after.
 */
function storedBucketFpSql(hourly: string, bucketExpr: string, ruleFp: string, where = ''): string {
  // GROUP BY, not DISTINCT: the month form is then answered by the hourly table's assets_by_month projection
  // (a few thousand rows instead of the table).
  return `SELECT bucket, bitXor(toUInt64(${ruleFp}), groupBitXor(${valuationRegistryFingerprintSql('a')})) AS cur_fp
    FROM (SELECT ${bucketExpr} AS bucket, asset_id AS a FROM ${hourly} WHERE stream != ''${where ? ` AND ${where}` : ''} GROUP BY bucket, a)
    GROUP BY bucket`
}

/**
 * The token-rate segments' identities per bucket (userRevenueTokens.pegBucketFingerprints),
 * as query parameters: a later peg move decides how earlier hours accrued, so the
 * segments a bucket overlaps join its expected fingerprint — a decided segment
 * re-marks exactly the buckets it spans. Buckets whose value is 0 are omitted.
 */
const PEG_FP_SQL = 'mapFromArrays({tfk:Array(UInt32)}, {tfv:Array(UInt64)})'
async function pegFingerprintParams(client: ClickHouseClient, buckets: ReadonlyArray<readonly [number, number]>, keys: readonly number[]): Promise<{ tfk: number[]; tfv: bigint[] }> {
  const fps = pegBucketFingerprints(tokenSegments(await loadPegGrid(client)), buckets)
  const tfk: number[] = []
  const tfv: bigint[] = []
  fps.forEach((fp, i) => { if (fp !== 0n) { tfk.push(keys[i]); tfv.push(fp) } })
  return { tfk, tfv }
}

/** The lower bound on what can still make a stored bucket stale: the oldest stored computation, less the settle and an hour (unix seconds). */
async function userRevenueSince(client: ClickHouseClient, query: string): Promise<string> {
  const res = await client.query({ query, format: 'JSONEachRow' })
  const t = Number((await res.json<{ t: string }>())[0]?.t ?? 0)
  return chTimestamp(Math.max(0, t - INGEST_SETTLE_SECONDS - 3_600))
}

export interface UserRevenueStaleHour { hour: string; src_ingest: string; minb: string; maxb: string }

/**
 * The stale hours of the hourly fold (the section note's rules) from
 * `{fromHour:UInt32}` on (the hourly fold folds the head months only), oldest first.
 * Params: since, fromHour, tfk/tfv (pegFingerprintParams over those hours).
 */
export function userRevenueStaleHoursSql(tables: UserRevenueTables, ruleFp: string): string {
  const expected = `bitXor(if(cur.bucket = toDateTime(0), toUInt64(${ruleFp}), cur.cur_fp), ${PEG_FP_SQL}[toUInt32(s.hour)])`
  return `
    SELECT toString(s.hour) AS hour, toString(s.src_ingest) AS src_ingest, toString(s.minb) AS minb, toString(s.maxb) AS maxb
    FROM (${userRevenueSourceHoursSql()}) AS s
    LEFT JOIN (
      SELECT hour, count() AS n, max(computed_at) AS der_computed, min(registry_fp) AS fp_min, max(registry_fp) AS fp_max
      FROM ${tables.hourly} WHERE hour >= toDateTime({fromHour:UInt32}) GROUP BY hour
    ) AS der ON der.hour = s.hour
    LEFT JOIN (${storedBucketFpSql(tables.hourly, 'hour', ruleFp, 'hour >= toDateTime({fromHour:UInt32})')}) AS cur ON cur.bucket = s.hour
    WHERE s.foldable AND s.hour >= toDateTime({fromHour:UInt32})
      AND (der.n = 0
        OR (s.settled AND (s.src_ingest > der.der_computed - INTERVAL ${INGEST_SETTLE_SECONDS} SECOND
          OR der.fp_max != ${expected}
          OR der.fp_min != ${expected})))
    ORDER BY s.hour`
}

export interface UserRevenueStaleMonth { p: string; src_ingest: string; reason: string; live: number; last_foldable: string; last_settled: string }

/**
 * The months the account fold must rebuild (the section note's rules), oldest
 * first. The live month (still filling) is rebuilt once an hour, whatever moved:
 * when the hourly fold has published an hour the last build does not hold
 * ({hourCut:UInt32}, rebuildLiveMonthIfRestated), else an hour after that build.
 * A month holding an ETH-mapped account whose H160 a substrate account has since
 * bound is rebuilt ('binding'): its facts move to the owner's key. Params: since,
 * hourCut, tfk/tfv (pegFingerprintParams over the months), rebound
 * (userRevenueReboundMonths). A quiet cycle reads the watermark tables, the marker
 * rows and two projections.
 */
/**
 * The months holding an ETH-mapped account whose H160 a substrate account has
 * bound (EVM_BINDINGS_SQL): their facts move to the owner's key ('binding'). A
 * read of the account projection over every month (~46 MiB), so the job runs it
 * only when the binding set changed (userRevenueReboundMonths).
 */
export function userRevenueReboundMonthsSql(tables: UserRevenueTables): string {
  return `SELECT toYYYYMM(day) AS p FROM ${tables.daily}
      WHERE startsWith(account, '0x45544800') AND account IN (
        SELECT concat('0x45544800', substring(h, 3, 40), '0000000000000000') FROM (${EVM_BINDINGS_SQL}))
      GROUP BY p ORDER BY p`
}
/** The binding set's identity (a 3 MiB read): the rebound months can change only when it does, or by a rebuild. */
export const USER_REVENUE_BINDINGS_FP_SQL = `SELECT toString(groupBitXor(cityHash64(h, owner))) AS fp FROM (${EVM_BINDINGS_SQL})`

/**
 * The rebound months, recomputed only when the binding set changed. Otherwise
 * the last answer stands, less the months rebuilt since (`forget`): a build
 * books every bound key under its owner with the binding set it read, so a
 * rebuilt month holds no rebound key while that set is unchanged — and a set
 * that changed between the read and the build changes the fingerprint the next
 * cycle compares. Per process; a restart recomputes once.
 */
const reboundCache = new Map<string, { fp: string; months: Set<number> }>()
export async function userRevenueReboundMonths(client: ClickHouseClient, tables: UserRevenueTables): Promise<{ months: number[]; recomputed: boolean }> {
  const fpRes = await client.query({ query: `-- ur:bindings-fp\n${USER_REVENUE_BINDINGS_FP_SQL}`, format: 'JSONEachRow', clickhouse_settings: { log_comment: 'ur:bindings-fp' } })
  const fp = (await fpRes.json<{ fp: string }>())[0]?.fp ?? '0'
  const cached = reboundCache.get(tables.daily)
  if (cached && cached.fp === fp) return { months: [...cached.months].sort((a, b) => a - b), recomputed: false }
  const res = await client.query({ query: `-- ur:rebound\n${userRevenueReboundMonthsSql(tables)}`, format: 'JSONEachRow', clickhouse_settings: { log_comment: 'ur:rebound' } })
  const months = (await res.json<{ p: string | number }>()).map(r => Number(r.p))
  reboundCache.set(tables.daily, { fp, months: new Set(months) })
  return { months, recomputed: true }
}
/** A rebuilt month left the rebound set (see userRevenueReboundMonths). */
export function userRevenueReboundForget(tables: UserRevenueTables, month: number): void {
  reboundCache.get(tables.daily)?.months.delete(month)
}

/**
 * A month's holder-set fingerprint: per (month, account) with a fact in the month's daily partition and a tag-driven
 * holder class, cityHash64(account, class) XOR-ed — the members are the query parameters {hk}/{hc}
 * (HolderMembers). Only accounts the month booked are read (the daily table is account-first), so a tag change
 * re-marks exactly the months holding a fact of an account whose class changed; at build time the same hash is taken
 * over the build's own accounts (userRevenueHolderFp).
 */
export function userRevenueHolderMonthFpSql(daily: string): string {
  return `SELECT x.p AS p, groupBitXor(cityHash64(x.account, m.cls)) AS hfp
    FROM (SELECT toYYYYMM(day) AS p, account FROM ${daily} WHERE account IN {hk:Array(String)} AND stream != '' GROUP BY p, account) AS x
    INNER JOIN (SELECT tupleElement(t, 1) AS account, tupleElement(t, 2) AS cls FROM (SELECT arrayJoin(arrayZip({hk:Array(String)}, {hc:Array(String)})) AS t)) AS m
      ON m.account = x.account
    GROUP BY x.p`
}

/** The build-time twin of userRevenueHolderMonthFpSql: the same hash over the given (account, class) pairs. */
export async function userRevenueHolderFp(client: ClickHouseClient, accounts: Iterable<string>, members: HolderMembers): Promise<bigint> {
  const cls = new Map(members.accounts.map((a, i) => [a, members.classes[i]]))
  const hk: string[] = []
  const hc: string[] = []
  for (const a of new Set(accounts)) { const c = cls.get(a); if (c) { hk.push(a); hc.push(c) } }
  if (!hk.length) return 0n
  const res = await client.query({
    query: `SELECT toString(groupBitXor(cityHash64(tupleElement(t, 1), tupleElement(t, 2)))) AS fp FROM (SELECT arrayJoin(arrayZip({hk:Array(String)}, {hc:Array(String)})) AS t)`,
    query_params: { hk, hc }, format: 'JSONEachRow', clickhouse_settings: { log_comment: 'ur:holder-fp' },
  })
  return BigInt((await res.json<{ fp: string }>())[0]?.fp ?? '0')
}

export function accountUserRevenueStaleMonthsSql(tables: UserRevenueTables, ruleFp: string): string {
  // `ruleFp` here is the RULE alone (ruleFingerprint('0')); the holder set joins per month (holders.hfp).
  const expected = `bitXor(bitXor(if(cur.bucket = 0, toUInt64(${ruleFp}), cur.cur_fp), ${PEG_FP_SQL}[toUInt32(src.p)]), holders.hfp)`
  const sources = `src.src_ingest > der.der_computed - INTERVAL ${INGEST_SETTLE_SECONDS} SECOND`
  const registry = `(der.fp_max != ${expected} OR der.fp_min != ${expected})`
  const closing = `(src.p < src.last_p AND der.closing_fp != a_next.fp)`
  const isLive = 'src.p = src.last_p'
  const buildMismatch = '(hb.h_min < der.der_computed)'
  // A cascade that changed the live month's opening anchor (the previous month rebuilt) is not throttled: the live
  // month's facts were built on an anchor that no longer exists.
  const liveOpeningMoved = `(${isLive} AND der.opening_fp != a_open.fp)`
  // Nor is a live month whose HOURS the hourly fold republished after the month's build (a token restatement — a
  // peg move deciding earlier hours): the hourly totals already state the new figures, and an hourly throttle would
  // leave the account totals disagreeing with them for up to an hour.
  const liveHoursRestated = `(${isLive} AND hr.r_max > der.der_computed)`
  // Nor, for the caller that asks ({hourCut} > 0, the end of the hours its build would fold), is a live month with a
  // foldable hour its build does not hold. That build holds every hour below {hourCut}, so once it is published this
  // stays false until another hour can be folded.
  const liveHourClosed = `(${isLive} AND src.last_foldable >= der.folded_through AND der.folded_through < toDateTime({hourCut:UInt32}))`
  return `
    WITH src AS (
      -- Read ONCE below: a CTE is computed again wherever it is named, and this one is the statement's cost, so each
      -- month carries the newest one (last_p) instead of a subquery naming src a second time.
      -- An unsettled hour counts as one to hold, never yet as a changed source.
      SELECT toYYYYMM(hour) AS p, maxIf(src_ingest, settled) AS src_ingest, max(hour) AS last_foldable, maxIf(hour, settled) AS last_settled,
             max(p) OVER () AS last_p
      FROM (${userRevenueSourceHoursSql()}) WHERE foldable GROUP BY p
    ),
    der AS (
      -- Each published month's MARKER row (account '' — the key prefix — stream '') carries its build's stamps.
      SELECT toYYYYMM(day) AS p, max(computed_at) AS der_computed, any(opening_fp) AS opening_fp, max(closing_fp) AS closing_fp,
             min(registry_fp) AS fp_min, max(registry_fp) AS fp_max, count() AS n, max(folded_through) AS folded_through
      FROM ${tables.daily} WHERE account = '' AND stream = '' GROUP BY p
    ),
    anchors AS (
      -- Answered by the anchor table's fp_by_month projection (one row per month part).
      SELECT month AS p, groupBitXor(cityHash64(pot, holder, exposure_id, toString(units), aux)) AS fp
      FROM ${tables.anchor} GROUP BY month
    ),
    cur AS (${storedBucketFpSql(tables.hourly, 'toYYYYMM(hour)', ruleFp)}),
    holders AS (${userRevenueHolderMonthFpSql(tables.daily)}),
    -- The month build publishes the daily partition, then the hourly one, both stamped with ONE computed_at (the
    -- build's identity; the hourly fold only ever restates hours with a later one). A month whose hours' newest
    -- computation is older than the daily marker's build is a build that crashed between the two swaps: rebuild
    -- it. Per hour max(computed_at) is the computed_by_hour projection's (a 2 MiB read, not the table's).
    hourly_build AS (
      SELECT toYYYYMM(hour) AS p, min(dc) AS h_min FROM (SELECT hour, max(computed_at) AS dc FROM ${tables.hourly} GROUP BY hour) GROUP BY p
    ),
    -- Per month, the newest computation of an hour the month's build already covered — an hour that starts before
    -- the marker's folded_through, the end of the last hour the build folded (never a guess from the build's own
    -- clock: an hour that closed before the build but was not yet priced is NOT covered, and its first fold is new
    -- data, not a restatement) — when it is NEWER than the build: the hourly fold restated it since.
    -- Same computed_by_hour projection read as hourly_build.
    hourly_restated AS (
      SELECT h.p AS p, max(h.dc) AS r_max
      FROM (SELECT toYYYYMM(hour) AS p, hour, max(computed_at) AS dc FROM ${tables.hourly} GROUP BY hour) AS h
      INNER JOIN der ON der.p = h.p
      WHERE h.hour < der.folded_through AND h.dc > der.der_computed
      GROUP BY h.p
    ),
    -- userRevenueReboundMonths: recomputed only when the binding set changed.
    rebound AS (SELECT arrayJoin({rebound:Array(UInt32)}) AS p)
    SELECT toString(src.p) AS p, toString(src.src_ingest) AS src_ingest,
           multiIf(der.n = 0, 'unbuilt',
                   ${buildMismatch}, 'build-mismatch',
                   -- Before hour-closed, which is tried only once for an hour just closed and once for it settled (rebuildLiveMonthIfRestated).
                   ${liveOpeningMoved}, 'opening-anchor',
                   ${liveHoursRestated}, 'hours-restated',
                   ${liveHourClosed}, 'hour-closed',
                   ${sources}, 'sources',
                   der.opening_fp != a_open.fp, 'opening-anchor',
                   ${closing}, 'closing-anchor',
                   ${registry}, 'registry',
                   src.p IN (SELECT p FROM rebound), 'binding',
                   'live-month') AS reason,
           ${isLive} AS live, toString(toUnixTimestamp(src.last_foldable)) AS last_foldable,
           toString(toUnixTimestamp(src.last_settled)) AS last_settled
    FROM src
    LEFT JOIN der ON der.p = src.p
    LEFT JOIN anchors AS a_open ON a_open.p = src.p
    LEFT JOIN anchors AS a_next ON a_next.p = if(src.p % 100 = 12, src.p + 89, src.p + 1)
    LEFT JOIN cur ON cur.bucket = src.p
    LEFT JOIN hourly_build AS hb ON hb.p = src.p
    LEFT JOIN holders ON holders.p = src.p
    LEFT JOIN hourly_restated AS hr ON hr.p = src.p
    WHERE der.n = 0
       OR ${buildMismatch}
       OR ${liveOpeningMoved}
       OR ${liveHoursRestated}
       OR ${liveHourClosed}
       OR ((NOT ${isLive} OR der.der_computed < now() - INTERVAL ${USER_REVENUE_LIVE_MONTH_INTERVAL_S} SECOND)
           AND (${sources}
             OR der.opening_fp != a_open.fp
             OR ${closing}
             OR ${registry}
             OR src.p IN (SELECT p FROM rebound)
             OR (${isLive} AND src.last_foldable >= toStartOfHour(der.der_computed))))
    ORDER BY src.p`
}

/** Month m's anchor rows, the block they hold at, and their content fingerprint (0 when absent). */
async function readAnchor(client: ClickHouseClient, tables: UserRevenueTables, month: number): Promise<{ anchor: AnchorIn | null; fp: string }> {
  const res = await client.query({
    query: `SELECT pot, holder, exposure_id, toString(units) AS units, aux FROM ${tables.anchor} WHERE month = {m:UInt32}`,
    query_params: { m: month }, format: 'JSONEachRow',
  })
  const rowsIn = await res.json<{ pot: string; holder: string; exposure_id: string; units: string; aux: string }>()
  const fpRes = await client.query({
    query: `SELECT toString(groupBitXor(cityHash64(pot, holder, exposure_id, toString(units), aux))) AS fp FROM ${tables.anchor} WHERE month = {m:UInt32}`,
    query_params: { m: month }, format: 'JSONEachRow',
  })
  const fp = (await fpRes.json<{ fp: string }>())[0]?.fp ?? '0'
  if (!rowsIn.length) return { anchor: null, fp: '0' }
  const block = await lastBlockBefore(client, monthBoundsOf(month).start)
  return { anchor: { rows: rowsIn.map(r => ({ ...r, units: BigInt(r.units) })), block }, fp }
}

async function insertRows(client: ClickHouseClient, table: string, values: Record<string, unknown>[]): Promise<void> {
  for (let i = 0; i < values.length; i += 50_000) {
    await client.insert({ table, values: values.slice(i, i + 50_000), format: 'JSONEachRow' })
  }
}

const anchorValues = (month: number, anchorRows: readonly AnchorRow[], computedAt: string) =>
  anchorRows.map(r => ({ month, pot: r.pot, holder: r.holder, exposure_id: r.exposure_id, units: r.units.toString(), aux: r.aux, computed_at: computedAt }))

/** The first instant the fold may value (the price floor) and the cut (the first hour it may not fold), as unix seconds. */
export async function userRevenueBounds(client: ClickHouseClient): Promise<{ floor: number; cut: number }> {
  const res = await client.query({
    query: `SELECT toUnixTimestamp(${PRICED_FLOOR_SQL}) AS floor, toUnixTimestamp(${hourlyFoldCutSql({ watermarks: REVENUE_HOUR_WATERMARKS_TABLE, valued: true })}) AS cut`,
    format: 'JSONEachRow',
  })
  const r = (await res.json<{ floor: string; cut: string }>())[0]
  return { floor: Number(r?.floor ?? 0), cut: Number(r?.cut ?? 0) }
}

export interface UserRevenueBuild { month: number; hours: number; dailyRows: number; hourlyRows: number; anchorRows: number; ms: number; complete: boolean }

/**
 * Builds month `month` whole and publishes it (the section note's order). The
 * window is the month's FOLDABLE hours (from the price floor, below the cut);
 * the next month's anchor is written only when the month is complete.
 */
export async function buildUserRevenueMonth(
  client: ClickHouseClient, month: number, tables: UserRevenueTables = USER_REVENUE_TABLES,
  bounds?: { floor: number; cut: number },
): Promise<UserRevenueBuild | null> {
  const t0 = Date.now()
  const { start, end } = monthBoundsOf(month)
  const { floor, cut } = bounds ?? await userRevenueBounds(client)
  const from = Math.max(start, Math.ceil(floor / UR_HOUR) * UR_HOUR)
  const to = Math.min(end, Math.floor(cut / UR_HOUR) * UR_HOUR)
  if (to <= from) return null
  const complete = to === end
  const nowRes = await client.query({ query: 'SELECT toString(now()) AS t', format: 'JSONEachRow' })
  const computedAt = (await nowRes.json<{ t: string }>())[0].t
  const { anchor, fp: openingFp } = await readAnchor(client, tables, month)
  const w = await loadFoldWindow(client, month, from, to)
  // A window that opens past the month's start (the price floor's month) has no anchor block of its own.
  const result = await computeUserRevenueWindow(client, w, from === start ? anchor : null)
  const ruleFp = ruleFingerprint(result.protocolFp)
  const fps = await registryFingerprints(client, result.sink.assets())
  // The token-rate segments the build booked by join each bucket's fingerprint (accountUserRevenueStaleMonthsSql);
  // the month carries the rule alone and the holder set narrowed to the accounts it booked.
  const [pegMonthFp] = pegBucketFingerprints(result.pegSegments, [[start, end]])
  const holderFp = await userRevenueHolderFp(client, result.sink.accounts(), result.holderMembers)
  const monthFp = (BigInt(xorFp(fps, result.sink.assets(), ruleFingerprint('0'))) ^ pegMonthFp ^ holderFp).toString()
  const hourAssets = result.sink.hourAssets()
  const pegHourFps = pegBucketFingerprints(result.pegSegments, Array.from({ length: w.hours }, (_, h) => [w.fromHour + h * UR_HOUR, w.fromHour + (h + 1) * UR_HOUR] as const))
  const hourFp = (hourStart: number) => {
    const h = (hourStart - w.fromHour) / UR_HOUR
    return (BigInt(xorFp(fps, hourAssets.get(h) ?? [], ruleFp)) ^ (pegHourFps[h] ?? 0n)).toString()
  }

  const stagingDaily = `${tables.daily}_staging`
  const stagingHourly = `${tables.hourly}_staging`
  const stagingAnchor = `${tables.anchor}_staging`
  for (const st of [stagingDaily, stagingHourly, stagingAnchor]) {
    if (await stagingBusy(client, st)) throw new Error(`user revenue ${month}: ${st} busy in another process`)
  }
  // 1. The next month's anchor into its staging twin, and its fingerprint (the month's closing_fp).
  const next = nextMonth(month)
  let closingFp = '0'
  await client.command({ query: `ALTER TABLE ${stagingAnchor} DROP PARTITION ${next}` })
  if (complete) {
    await insertRows(client, stagingAnchor, anchorValues(next, result.anchorOut, computedAt))
    const fpRes = await client.query({
      query: `SELECT toString(groupBitXor(cityHash64(pot, holder, exposure_id, toString(units), aux))) AS fp FROM ${stagingAnchor} WHERE month = {m:UInt32}`,
      query_params: { m: next }, format: 'JSONEachRow',
    })
    closingFp = (await fpRes.json<{ fp: string }>())[0]?.fp ?? '0'
  }
  // 2. The month's facts, daily and hourly, each swapped in whole.
  const daily = result.sink.dailyRows(openingFp, closingFp, monthFp, computedAt)
  const hourly = result.sink.hourlyRows(hourFp, computedAt)
  for (const [staging, live, values] of [[stagingDaily, tables.daily, daily], [stagingHourly, tables.hourly, hourly]] as const) {
    await client.command({ query: `ALTER TABLE ${staging} DROP PARTITION ${month}` })
    await insertRows(client, staging, values as Record<string, unknown>[])
    await client.command({ query: `ALTER TABLE ${live} REPLACE PARTITION ${month} FROM ${staging}` })
    await client.command({ query: `ALTER TABLE ${staging} DROP PARTITION ${month}` })
  }
  // 3. The next month's anchor LAST.
  if (complete) {
    await client.command({ query: `ALTER TABLE ${tables.anchor} REPLACE PARTITION ${next} FROM ${stagingAnchor}` })
    await client.command({ query: `ALTER TABLE ${stagingAnchor} DROP PARTITION ${next}` })
  }
  const ms = Date.now() - t0
  console.log(`[derivations] user revenue ${month}: ${w.hours} h, ${daily.length} daily / ${hourly.length} hourly / ${complete ? result.anchorOut.length : 0} anchor rows in ${ms} ms; ${userRevenueStatsLine(result.stats)} (${JSON.stringify(result.stats.ms)})`)
  return { month, hours: w.hours, dailyRows: daily.length, hourlyRows: hourly.length, anchorRows: complete ? result.anchorOut.length : 0, ms, complete }
}

/** The month whose anchor a window needs, present? (The first foldable month needs none.) */
async function anchorPresent(client: ClickHouseClient, tables: UserRevenueTables, month: number, firstMonth: number): Promise<boolean> {
  if (month <= firstMonth) return true
  const res = await client.query({ query: `SELECT count() AS n FROM ${tables.anchor} WHERE month = {m:UInt32}`, query_params: { m: month }, format: 'JSONEachRow' })
  return Number((await res.json<{ n: string }>())[0]?.n ?? 0) > 0
}

async function protocolRuleFp(client: ClickHouseClient): Promise<string> {
  const { loadProtocolHolders } = await import('../services/userRevenueFold.ts')
  return ruleFingerprint((await loadProtocolHolders(client)).fp)
}

/** The account fold's stale months (accountUserRevenueStaleMonthsSql with its parameters); `members` overrides the tag-driven holder set, `hourCut` 0 leaves a newly closed hour to the hourly throttle. */
export async function userRevenueStaleMonths(
  client: ClickHouseClient, tables: UserRevenueTables, bounds: { floor: number; cut: number }, members?: HolderMembers, hourCut = 0,
): Promise<UserRevenueStaleMonth[]> {
  const { loadProtocolHolders } = await import('../services/userRevenueFold.ts')
  const holders = members ?? (await loadProtocolHolders(client)).members
  const months: number[] = []
  for (let m = monthOf(bounds.floor); bounds.cut > bounds.floor && m <= monthOf(bounds.cut - 1); m = nextMonth(m)) months.push(m)
  const since = await userRevenueSince(client, `SELECT toUnixTimestamp(min(computed_at)) AS t FROM ${tables.daily} WHERE account = '' AND stream = ''`)
  const peg = await pegFingerprintParams(client, months.map(m => { const b = monthBoundsOf(m); return [b.start, b.end] as const }), months)
  const rebound = await userRevenueReboundMonths(client, tables)
  const res = await client.query({
    query: `-- ur:stale-months\n${accountUserRevenueStaleMonthsSql(tables, ruleFingerprint('0'))}`, format: 'JSONEachRow',
    query_params: { since, hourCut, rebound: rebound.months, ...peg, hk: holders.accounts, hc: holders.classes }, clickhouse_settings: { log_comment: 'ur:stale-months' },
  })
  return res.json<UserRevenueStaleMonth>()
}

/** account_user_revenue: the live month first (when its throttle has lapsed; a newly closed hour is the hourly fold's same-cycle re-check's), then the oldest stale months, within the budget. */
export async function runAccountUserRevenue(
  client: ClickHouseClient, tables: UserRevenueTables = USER_REVENUE_TABLES, budgetSeconds = userRevenueBudgetSeconds(),
): Promise<DerivationResult> {
  const model = 'account_user_revenue'
  if (!allExplorerAssets().length) return { model, rows: 0 }
  const deadline = Date.now() + budgetSeconds * 1000
  const bounds = await userRevenueBounds(client)
  const stale = await userRevenueStaleMonths(client, tables, bounds)
  if (!stale.length) return { model, rows: 0 }
  const live = stale.filter(s => Number(s.live))
  const order = [...live, ...stale.filter(s => !Number(s.live))]
  let rows = 0
  for (const [i, s] of order.entries()) {
    // The head always gets its turn; history only while the budget lasts.
    if (i > 0 && Date.now() >= deadline) break
    const built = await buildUserRevenueMonth(client, Number(s.p), tables, bounds)
    if (built) { userRevenueReboundForget(tables, Number(s.p)); rows += built.dailyRows }
  }
  return { model, rows }
}

/** user_revenue_hourly: the newest stale hours first (contiguous runs inside one month whose anchor exists), within the budget. */
export async function runUserRevenueHourly(
  client: ClickHouseClient, tables: UserRevenueTables = USER_REVENUE_TABLES, budgetSeconds = userRevenueBudgetSeconds(),
): Promise<DerivationResult> {
  const model = 'user_revenue_hourly'
  if (!allExplorerAssets().length) return { model, rows: 0 }
  const deadline = Date.now() + budgetSeconds * 1000
  const ruleFp = await protocolRuleFp(client)
  const { floor, cut } = await userRevenueBounds(client)
  if (cut <= floor) return { model, rows: 0 }
  const firstMonth = monthOf(floor)
  // The hourly fold is the HEAD's freshness: the month the cut is in and the one before it. A restatement
  // further back is the account fold's (its month build republishes the month's hours too).
  const headMonth = monthOf(cut - 1)
  const prevMonth = monthOf(monthBoundsOf(headMonth).start - 1)
  const fromHour = monthBoundsOf(prevMonth).start
  const hourKeys: number[] = []
  for (let h = fromHour; h < cut; h += UR_HOUR) hourKeys.push(h)
  const since = await userRevenueSince(client, `SELECT toUnixTimestamp(min(computed_at)) AS t FROM ${tables.hourly} WHERE stream = '' AND hour >= toDateTime(${fromHour})`)
  const peg = await pegFingerprintParams(client, hourKeys.map(h => [h, h + UR_HOUR] as const), hourKeys)
  const res = await client.query({
    query: `-- ur:stale-hours\n${userRevenueStaleHoursSql(tables, ruleFp)}`, format: 'JSONEachRow',
    query_params: { since, fromHour, ...peg }, clickhouse_settings: { log_comment: 'ur:stale-hours' },
  })
  const stale = (await res.json<UserRevenueStaleHour>()).map(h => Math.floor(Date.parse(`${h.hour.replace(' ', 'T')}Z`) / 1000))
  if (!stale.length) return { model, rows: 0 }
  // Runs of consecutive stale hours within one month, newest first.
  const runs: Array<{ month: number; from: number; to: number }> = []
  for (const h of [...stale].sort((a, b) => b - a)) {
    if (monthOf(h) !== headMonth && monthOf(h) !== prevMonth) continue
    const m = monthOf(h)
    const last = runs.at(-1)
    if (last && last.month === m && last.from === h + UR_HOUR && last.to - h <= USER_REVENUE_MAX_WINDOW_HOURS * UR_HOUR) last.from = h
    else runs.push({ month: m, from: h, to: h + UR_HOUR })
  }
  let rows = 0
  let headFolded = false
  for (const [i, run] of runs.entries()) {
    if (i > 0 && Date.now() >= deadline) break
    if (!await anchorPresent(client, tables, run.month, firstMonth)) continue
    rows += await foldUserRevenueHours(client, run.month, run.from, run.to, tables)
    if (run.month === headMonth) headFolded = true
  }
  // Same-cycle re-check (the account fold ran BEFORE this job): hours this fold just restated in the live month
  // (hours-restated) would otherwise leave the account totals disagreeing with the hourly ones until the next cycle.
  // The stale-month read is ~0.6 s (ur:stale-months, 2 days of query_log: avg 592 ms, max 1.5 s) and runs only
  // when the head month was folded; a live month it names again — for an hour just folded that the last build does
  // not hold (hour-closed), for a reason the hourly throttle does not hold back (hours-restated, a moved opening
  // anchor), or because that throttle lapsed between the two jobs — is rebuilt now, so the account totals follow
  // the hourly ones in the same cycle.
  if (headFolded) rows += await rebuildLiveMonthIfRestated(client, tables, { floor, cut })
  return { model, rows }
}

/** Per tables, the closed hour the live month was last rebuilt for, and whether it had settled. In memory: a new process may try it once more. */
const liveMonthTriedHour = new Map<string, string>()

/**
 * Rebuilds the live month when the stale-month read names it (see
 * runUserRevenueHourly); the daily rows written. A closed hour is tried once when
 * it is first folded and once when it has settled: a build that failed, or could
 * not run, leaves the hour to the next of these, then to the hourly throttle.
 */
export async function rebuildLiveMonthIfRestated(client: ClickHouseClient, tables: UserRevenueTables, bounds: { floor: number; cut: number }): Promise<number> {
  const live = (await userRevenueStaleMonths(client, tables, bounds, undefined, bounds.cut)).find(s => Number(s.live))
  if (!live) return 0
  if (live.reason === 'hour-closed') {
    // The newest closed hour this build would hold.
    const hour = Math.min(Number(live.last_foldable), bounds.cut - UR_HOUR)
    const tried = `${hour}|${Number(live.last_settled) >= hour ? 'settled' : 'early'}`
    if (liveMonthTriedHour.get(tables.daily) === tried) return 0
    liveMonthTriedHour.set(tables.daily, tried)
  }
  const built = await buildUserRevenueMonth(client, Number(live.p), tables, bounds)
  if (!built) return 0
  userRevenueReboundForget(tables, Number(live.p))
  console.log(`[derivations] user revenue ${live.p}: live month rebuilt in the hourly fold's cycle (${live.reason})`)
  return built.dailyRows
}

/** Recomputes [from, to) of `month` from the month's anchor and republishes the month's hourly partition (its other hours kept). */
export async function foldUserRevenueHours(client: ClickHouseClient, month: number, from: number, to: number, tables: UserRevenueTables = USER_REVENUE_TABLES): Promise<number> {
  const nowRes = await client.query({ query: 'SELECT toString(now()) AS t', format: 'JSONEachRow' })
  const computedAt = (await nowRes.json<{ t: string }>())[0].t
  const { start } = monthBoundsOf(month)
  const { anchor } = await readAnchor(client, tables, month)
  const w = await loadFoldWindow(client, month, from, to)
  const result = await computeUserRevenueWindow(client, w, anchor && from >= start ? anchor : null)
  const ruleFp = ruleFingerprint(result.protocolFp)
  const fps = await registryFingerprints(client, result.sink.assets())
  const hourAssets = result.sink.hourAssets()
  const pegHourFps = pegBucketFingerprints(result.pegSegments, Array.from({ length: w.hours }, (_, h) => [w.fromHour + h * UR_HOUR, w.fromHour + (h + 1) * UR_HOUR] as const))
  const hourly = result.sink.hourlyRows(hourStart => {
    const h = (hourStart - w.fromHour) / UR_HOUR
    return (BigInt(xorFp(fps, hourAssets.get(h) ?? [], ruleFp)) ^ (pegHourFps[h] ?? 0n)).toString()
  }, computedAt)
  const staging = `${tables.hourly}_staging`
  if (await stagingBusy(client, staging)) throw new Error(`user revenue hours ${month}: ${staging} busy in another process`)
  await client.command({ query: `ALTER TABLE ${staging} DROP PARTITION ${month}` })
  await client.command({
    query: `INSERT INTO ${staging} SELECT * FROM ${tables.hourly}
            WHERE toYYYYMM(hour) = ${month} AND NOT (hour >= toDateTime({from:DateTime}) AND hour < toDateTime({to:DateTime}))`,
    query_params: { from: chTimestamp(from), to: chTimestamp(to) },
  })
  await insertRows(client, staging, hourly)
  await client.command({ query: `ALTER TABLE ${tables.hourly} REPLACE PARTITION ${month} FROM ${staging}` })
  await client.command({ query: `ALTER TABLE ${staging} DROP PARTITION ${month}` })
  console.log(`[derivations] user revenue hours ${month} ${chTimestamp(from)} → ${chTimestamp(to)}: ${hourly.length} rows; ${userRevenueStatsLine(result.stats)}`)
  return hourly.length
}

/**
 * The fold's own incompleteness counters for a build's log line: what it could not state (Omnipool inflows on an
 * unstated sub-pool, farm entries/hours with no claimable, dry farm gaps, unresolved index updates) and the v3
 * replay's checks — so a regression is visible in the log, not only in the facts.
 */
export function userRevenueStatsLine(stats: { omnipoolUnstated: number; farmUnstated: number; farmUnmeasuredHours?: number; farmDryGaps: number; unresolvedIndexUpdates?: number; v3?: { swaps: number; swapStateMismatch: number; dustNegative: number; collects: number; collectsExact: number } }): string {
  const v3 = stats.v3
  return [
    `omnipoolUnstated=${stats.omnipoolUnstated}`,
    `farmUnstated=${stats.farmUnstated}`,
    `farmUnmeasuredHours=${stats.farmUnmeasuredHours ?? 0}`,
    `farmDryGaps=${stats.farmDryGaps}`,
    `unresolvedIndexUpdates=${stats.unresolvedIndexUpdates ?? 0}`,
    v3 ? `v3 swaps=${v3.swaps} stateMismatch=${v3.swapStateMismatch} dustNegative=${v3.dustNegative} collects=${v3.collectsExact}/${v3.collects}` : 'v3 -',
  ].join(' ')
}

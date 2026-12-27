import type { ClickHouseClient } from '../db/client.ts'
import { cachedSwr } from './cache.ts'
import { displayDescriptor, knownExplorerAsset } from './explorerAssets.ts'

// The money-market cap model, shared by the public `/lending/v1/caps` facade and
// the explorer's cap alert (notifications/evaluator.ts). One reader for each of
// the three indexed sources and ONE composition of them into per-reserve caps, so
// the number a subscriber is paged about is the number the public route serves.
// This module is an import leaf the public tree is allowed to reach (see
// api/tests/public/isolation.test.ts): it depends on nothing but the client, the
// cache and the asset registry.
//
// WHERE THE CAPS COME FROM. Nothing here reads the chain:
//
//  * CAPS. The Aave fork's PoolConfigurator emits `SupplyCapChanged` and
//    `BorrowCapChanged` (asset indexed, old/new cap in data). They are in
//    `raw_evm_logs` as UNDECODED rows — no ABI is registered for the configurator
//    — so they are decoded here from topics and data: 87 cap events plus 27
//    `ReserveInitialized` across the chain's whole history, read by topic in
//    ~0.18 s. Aave stores caps in WHOLE TOKENS, not raw units; `reserveCaps`
//    scales them to raw so every consumer compares like with like.
//  * HOLLAR HAS NO AAVE CAP, because HOLLAR is minted by a facilitator rather than
//    supplied by lenders. Its limit is the facilitator's bucket capacity, from
//    `FacilitatorAdded` / `FacilitatorBucketCapacityUpdated` in
//    `raw_money_market_reserves`. On 2026-08-12 the newest capacity for
//    facilitator 0x8c0f3b96… was 12,000,000 — exactly the `borrowCap` the
//    incumbent endpoint served. Unlike an Aave cap, a bucket has no zero
//    exemption (GHO's `level + amount <= capacity`): capacity 0 is a frozen
//    facilitator, not "no cap".
//  * WHAT A BUCKET HOLDS is its LEVEL — the HOLLAR the facilitator has minted,
//    moved only by `FacilitatorBucketLevelUpdated` on a borrow or a repaid
//    principal, never by interest (repaid interest goes to the treasury). So
//    `level <= capacity` always holds, while the reserve's DEBT (principal plus
//    accrued interest) runs past the capacity: GIGAHDX on 2026-09-30 held 511,235
//    of debt against a 505,555.5 bucket that was exactly full. Judging the bucket
//    by its debt read it as full for good, through every opening a capacity raise
//    made, so a facilitator's borrow side is held against its level.
//  * A FACILITATOR IS A MARKET'S HOLLAR ATOKEN. Verified against
//    `atoken_reserve_map`: 0x8c0f3b96… is the core market's HOLLAR aToken,
//    0x116d7bb8… GIGAHDX's and 0xef313c2b… BIL's. That is what attributes a
//    capacity to a market without a hardcoded list. The remaining facilitators
//    (the HSM pallet and one other) are no market's aToken and are ignored —
//    they mint HOLLAR outside the money market.
//  * CURRENT SUPPLY AND BORROW are the reserve's totals from
//    `money_market_reserve_state_current` — scaled balances × the reserve's
//    indices, which IS the aToken's / variable-debt token's `totalSupply`.

/** keccak256('SupplyCapChanged(address,uint256,uint256)'). */
const SUPPLY_CAP_TOPIC = '0x0263602682188540a2d633561c0b4453b7d8566285e99f9f6018b8ef2facef49'
/** keccak256('BorrowCapChanged(address,uint256,uint256)'). */
const BORROW_CAP_TOPIC = '0xc51aca575985d521c5072ad11549bad77013bb786d57f30f94b40ed8f8dc9bc4'
/** keccak256('ReserveInitialized(address,address,address,address,address)') — asset and aToken indexed. */
const RESERVE_INITIALIZED_TOPIC = '0x3a0ca721fc364424566385a1aa271ed508cc2c0949c2272575fb3013a163a45f'
/** keccak256('FacilitatorBucketCapacityUpdated(address,uint256,uint256)'). */
const FACILITATOR_CAPACITY_TOPIC = '0xc795c0a4927c3b6645e4e49a5a519af936b3c1c0e4c323a3f7251063f3f4bb0e'
/** The first topics of the logs capChangesInWindow reads its changes from. */
export const CAP_CHANGE_TOPICS: ReadonlySet<string> = new Set([SUPPLY_CAP_TOPIC, BORROW_CAP_TOPIC, FACILITATOR_CAPACITY_TOPIC])

/**
 * Every configurator event that carries a cap, plus the initializations that say
 * which market each configurator configures.
 *
 * `raw_evm_logs` is a ReplacingMergeTree over a replayable range, so the rows are
 * collapsed on their (block_height, event_index) identity before decoding rather
 * than trusted as unique. The topic filter is selective enough to read in ~0.18 s
 * over 34 M rows.
 *
 * The inner aggregates are named `log_*` and the filter is table-qualified for one
 * reason: ClickHouse resolves a bare column in WHERE (and inside another
 * aggregate) against the SELECT's own aliases FIRST, so `argMax(topic0, …) AS
 * topic0` next to `WHERE topic0 IN (…)` fails with "aggregate function found in
 * WHERE" — the same alias-shadowing trap 007_money_market_history.sql documents.
 */
const CAP_EVENTS_SQL = `-- mm:caps:aave
SELECT log_configurator AS configurator,
       multiIf(log_topic0 = '${SUPPLY_CAP_TOPIC}', 'supply', log_topic0 = '${BORROW_CAP_TOPIC}', 'borrow', 'init') AS kind,
       concat('0x', right(log_topics[2], 40)) AS asset,
       if(length(log_topics) >= 3, concat('0x', right(log_topics[3], 40)), '') AS atoken,
       toString(reinterpretAsUInt256(reverse(unhex(right(log_data, 64))))) AS new_cap,
       block_height,
       toString(log_time) AS block_timestamp
FROM (
  SELECT block_height, event_index,
         argMax(lower(contract_address), ingested_at) AS log_configurator,
         argMax(ifNull(topic0, ''), ingested_at) AS log_topic0,
         argMax(arrayMap(t -> lower(t), topics), ingested_at) AS log_topics,
         argMax(data, ingested_at) AS log_data,
         argMax(block_timestamp, ingested_at) AS log_time
  FROM price_data.raw_evm_logs
  WHERE raw_evm_logs.topic0 IN ('${SUPPLY_CAP_TOPIC}', '${BORROW_CAP_TOPIC}', '${RESERVE_INITIALIZED_TOPIC}')
  GROUP BY block_height, event_index
)
ORDER BY block_height, event_index`

/**
 * The newest bucket capacity per HOLLAR facilitator. `FacilitatorAdded` carries the
 * opening capacity and `FacilitatorBucketCapacityUpdated` every later one, so both
 * feed one argMax over the events' full ordering key — a replayed row resolves to
 * the same winner without a FINAL pass.
 *
 * The block columns are aliased `last_*`, not to their own names: an alias that
 * shadows a source column is resolved before the column inside the sibling
 * argMax's ordering tuple, which fails as "aggregate function found inside another
 * aggregate function".
 */
const FACILITATOR_CAPS_SQL = `-- mm:caps:facilitator
SELECT lower(JSONExtractString(decoded_args_json, 'facilitatorAddress')) AS facilitator,
       argMax(if(event_name = 'FacilitatorAdded',
                 JSONExtractString(decoded_args_json, 'bucketCapacity'),
                 JSONExtractString(decoded_args_json, 'newCapacity')),
              tuple(block_height, event_index, ingested_at)) AS capacity,
       max(block_height) AS last_block,
       toString(max(block_timestamp)) AS last_time
FROM price_data.raw_money_market_reserves
WHERE raw_money_market_reserves.event_name IN ('FacilitatorAdded', 'FacilitatorBucketCapacityUpdated')
GROUP BY facilitator`

/**
 * The newest bucket level per facilitator at or above a block — read
 * incrementally (facilitatorLevels): the level events number over a million, and
 * a full pass (~0.5 s, 770 MiB) on every cap-state refresh is not affordable, while
 * a pass above the last block seen reads a few rows on the sort key.
 */
const FACILITATOR_LEVELS_SQL = `-- mm:caps:facilitator-level
SELECT lower(JSONExtractString(decoded_args_json, 'facilitatorAddress')) AS facilitator,
       argMax(JSONExtractString(decoded_args_json, 'newLevel'), tuple(block_height, event_index, ingested_at)) AS level,
       argMax(block_height, tuple(block_height, event_index, ingested_at)) AS last_block,
       argMax(event_index, tuple(block_height, event_index, ingested_at)) AS last_index
FROM price_data.raw_money_market_reserves
WHERE raw_money_market_reserves.event_name = 'FacilitatorBucketLevelUpdated'
  AND raw_money_market_reserves.block_height >= {from:UInt32}
GROUP BY facilitator`

/** Every facilitator capacity change in a block window, collapsed on its replay identity. */
const FACILITATOR_CAPACITY_CHANGES_SQL = `-- mm:caps:facilitator-changes
SELECT block_height, event_index,
       lower(JSONExtractString(args, 'facilitatorAddress')) AS facilitator,
       JSONExtractString(args, 'oldCapacity') AS old_cap,
       JSONExtractString(args, 'newCapacity') AS new_cap
FROM (
  SELECT block_height, event_index, argMax(decoded_args_json, ingested_at) AS args
  FROM price_data.raw_money_market_reserves
  WHERE raw_money_market_reserves.event_name = 'FacilitatorBucketCapacityUpdated'
    AND raw_money_market_reserves.block_height > {from:UInt32} AND raw_money_market_reserves.block_height <= {to:UInt32}
  GROUP BY block_height, event_index
)
ORDER BY block_height, event_index`

/**
 * A facilitator's level right after a block's event: the newest level event at or
 * before it, looked back over a bounded span (a bucket that moved in none of those
 * blocks is left without one rather than scanned for).
 */
const FACILITATOR_LEVEL_AT_SQL = `-- mm:caps:facilitator-level-at
SELECT argMax(JSONExtractString(decoded_args_json, 'newLevel'), tuple(block_height, event_index, ingested_at)) AS level,
       count() AS n
FROM price_data.raw_money_market_reserves
WHERE raw_money_market_reserves.event_name = 'FacilitatorBucketLevelUpdated'
  AND raw_money_market_reserves.block_height BETWEEN {from:UInt32} AND {block:UInt32}
  AND lower(JSONExtractString(decoded_args_json, 'facilitatorAddress')) = {facilitator:String}
  AND (raw_money_market_reserves.block_height < {block:UInt32} OR raw_money_market_reserves.event_index <= {index:UInt32})`
const LEVEL_LOOKBACK_BLOCKS = 100_000

/** Every configurator cap change in a block window, old and new cap decoded from the data words. */
const CAP_CHANGES_SQL = `-- mm:caps:aave-changes
SELECT block_height, event_index, log_configurator AS configurator,
       if(log_topic0 = '${SUPPLY_CAP_TOPIC}', 'supply', 'borrow') AS kind,
       concat('0x', right(log_topics[2], 40)) AS asset,
       toString(reinterpretAsUInt256(reverse(unhex(substring(right(log_data, 128), 1, 64))))) AS old_cap,
       toString(reinterpretAsUInt256(reverse(unhex(right(log_data, 64))))) AS new_cap
FROM (
  SELECT block_height, event_index,
         argMax(lower(contract_address), ingested_at) AS log_configurator,
         argMax(ifNull(topic0, ''), ingested_at) AS log_topic0,
         argMax(arrayMap(t -> lower(t), topics), ingested_at) AS log_topics,
         argMax(data, ingested_at) AS log_data
  FROM price_data.raw_evm_logs
  WHERE raw_evm_logs.topic0 IN ('${SUPPLY_CAP_TOPIC}', '${BORROW_CAP_TOPIC}')
    AND raw_evm_logs.block_height > {from:UInt32} AND raw_evm_logs.block_height <= {to:UInt32}
  GROUP BY block_height, event_index
)
ORDER BY block_height, event_index`

/**
 * Every (contract, holder) that can have a scaled delta above a block: the parties of the
 * Mint/Burn/BalanceTransfer logs there, which lead the delta table's own key.
 */
export const DELTA_PARTIES_ABOVE_CUT = `
      SELECT DISTINCT lower(contract_address), lower(JSONExtractString(decoded_args_json, party))
      FROM price_data.raw_evm_logs ARRAY JOIN ['onBehalfOf', 'from', 'to'] AS party
      WHERE raw_evm_logs.block_height > {cut:UInt32}
        AND raw_evm_logs.event_name IN ('Mint', 'Burn', 'BalanceTransfer')`

/**
 * Every aToken's and debt token's scaled total supply: the anchor, the cold part's sums
 * through the cut, and the deltas above it. See RESERVE_STATE_SQL for the split.
 */
const SCALED_TOTALS_SELECT = `SELECT contract, sum(scaled) AS scaled FROM (
  SELECT lower(contract_address) AS contract, toInt256(argMax(scaled_balance, updated_at)) AS scaled
  FROM price_data.atoken_scaled_anchor WHERE holder = '' GROUP BY contract
  UNION ALL
  SELECT tupleElement(c, 1) AS contract, toInt256(tupleElement(c, 2)) AS scaled
  FROM (SELECT arrayJoin(arrayZip({cold_contracts:Array(String)}, {cold_scaled:Array(String)})) AS c)
  UNION ALL
  SELECT contract_address AS contract, sum(scaled_delta) AS scaled
  FROM price_data.atoken_scaled_deltas_by_contract FINAL
  WHERE atoken_scaled_deltas_by_contract.block_height > {cut:UInt32}
    AND (contract_address, holder) IN (${DELTA_PARTIES_ABOVE_CUT})
  GROUP BY contract_address
) GROUP BY contract`

/**
 * Current per-reserve state joined to the reserve map that names its market — the
 * `money_market_reserve_state_current` view, read in two parts so a call costs a
 * few blocks of rows instead of the whole delta table.
 *
 * The view sums EVERY post-anchor scaled delta under FINAL (16 M rows, ~2.3 GiB and
 * ~2.3 CPU-s a call, measured 2026-10-15) and takes every reserve's newest index
 * from the whole index table. Both are sums and maxima over block-keyed rows, so
 * they split exactly at a block `cut`: the COLD part (anchor, cut] is computed by
 * `RESERVE_COLD_*_SQL` now and then and handed back in as parameters, and the
 * per-call statement below reads only the rows above the cut. That tail is found
 * on the delta table's own key: its (contract, holder) prefixes are the parties of
 * the Mint/Burn/BalanceTransfer logs above the cut in `raw_evm_logs` (block-keyed),
 * which are exactly the holders `atoken_scaled_deltas_by_contract_mv` writes a
 * delta under (onBehalfOf, from, to — taking all three for every log only widens
 * the candidate set), so the read is a few hundred granules, not the table. The
 * tail is re-read whole on every call, under FINAL, so a block that lands late or
 * a replay above the cut is counted exactly once, like the view counts it.
 *
 * The map is a ReplacingMergeTree the anchor snapshotter REWRITES IN FULL every
 * cycle and never deletes from, so a reserve dropped from a pool's `reservesList`
 * keeps its last row — and its last balance — forever. The honest tell for a
 * delisting is the map's own refresh generation: every cycle inserts the WHOLE
 * current reserves list under a single `updated_at`, so a still-listed reserve
 * carries the newest generation and a delisted one is frozen at an older stamp.
 * `listed` reports that comparison; readers drop `listed = 0` rows rather than
 * report them as current state.
 *
 * The generation is resolved INSIDE the query rather than passed in from a cached
 * read: a generation resolved a moment ago can already have been superseded. The
 * anchor block is too, and comes back as `state_anchor`: the cold sums start at the
 * anchor they were computed from, so a statement that sees another anchor is
 * discarded and re-run on a cold part rebuilt for it.
 */
const RESERVE_STATE_SQL = `-- mm:reserve-state
WITH (SELECT max(updated_at) FROM price_data.atoken_reserve_map) AS map_generation,
     (SELECT max(anchor_block) FROM price_data.atoken_scaled_anchor) AS anchor_block,
contracts AS (
  SELECT lower(atoken) AS contract, lower(pool_proxy) AS pool_address, lower(asset_address) AS reserve_address, 1 AS kind
  FROM price_data.atoken_reserve_map FINAL WHERE anchor_block > 0
  UNION ALL
  SELECT lower(vdebt) AS contract, lower(pool_proxy) AS pool_address, lower(asset_address) AS reserve_address, 2 AS kind
  FROM price_data.atoken_reserve_map FINAL WHERE anchor_block > 0
),
scaled AS (
${SCALED_TOTALS_SELECT}
),
totals AS (
  SELECT c.pool_address AS pool_address, c.reserve_address AS reserve_address,
         sumIf(s.scaled, c.kind = 1) AS supplied_scaled, sumIf(s.scaled, c.kind = 2) AS debt_scaled
  FROM contracts AS c LEFT JOIN scaled AS s ON s.contract = c.contract
  GROUP BY pool_address, reserve_address
),
indices AS (
  SELECT pool_address, reserve_address,
         argMax(li, rank) AS liquidity_index, argMax(vbi, rank) AS variable_borrow_index,
         max(bh) AS index_block_height, max(bts) AS index_block_timestamp
  FROM (
    -- The cold part's newest row per reserve, ranked by its block alone: every
    -- tail row is above the cut, so it outranks it whatever its event index.
    SELECT tupleElement(x, 1) AS pool_address, tupleElement(x, 2) AS reserve_address,
           toUInt256(tupleElement(x, 3)) AS li, toUInt256(tupleElement(x, 4)) AS vbi,
           tupleElement(x, 5) AS bh, toDateTime(tupleElement(x, 6)) AS bts,
           tuple(tupleElement(x, 5), toUInt32(0), toDateTime(0)) AS rank
    FROM (SELECT arrayJoin(arrayZip({cold_pools:Array(String)}, {cold_reserves:Array(String)}, {cold_li:Array(String)},
                                    {cold_vbi:Array(String)}, {cold_blocks:Array(UInt32)}, {cold_times:Array(String)})) AS x)
    UNION ALL
    SELECT pool_address, reserve_address, liquidity_index AS li, variable_borrow_index AS vbi,
           block_height AS bh, block_timestamp AS bts, tuple(block_height, event_index, ingested_at) AS rank
    FROM price_data.money_market_reserve_indices
    WHERE money_market_reserve_indices.block_height > {cut:UInt32}
  )
  GROUP BY pool_address, reserve_address
),
state AS (
  SELECT t.pool_address AS pool_address, t.reserve_address AS reserve_address,
         i.index_block_height AS block_height, i.index_block_timestamp AS block_timestamp,
         intDiv(t.supplied_scaled * toInt256(i.liquidity_index), toInt256(toUInt256('1000000000000000000000000000'))) AS supplied,
         intDiv(t.debt_scaled * toInt256(i.variable_borrow_index), toInt256(toUInt256('1000000000000000000000000000'))) AS debt
  FROM totals AS t INNER JOIN indices AS i ON i.pool_address = t.pool_address AND i.reserve_address = t.reserve_address
)
SELECT s.pool_address                                AS pool_address,
       s.reserve_address                             AS reserve_address,
       m.market_key                                  AS market_key,
       m.atoken                                      AS atoken,
       s.block_height                                AS block_height,
       toString(s.block_timestamp)                   AS block_timestamp,
       toString(s.supplied)                          AS supplied,
       toString(s.debt)                              AS debt,
       toUInt8(m.updated_at >= map_generation)       AS listed,
       anchor_block                                  AS state_anchor
FROM state AS s
LEFT JOIN (
  SELECT DISTINCT lower(asset_address) AS reserve_address, lower(pool_proxy) AS pool_address,
                  market_key, lower(atoken) AS atoken, updated_at
  FROM price_data.atoken_reserve_map FINAL
) AS m ON m.reserve_address = s.reserve_address AND m.pool_address = s.pool_address
ORDER BY market_key, reserve_address`

/** The scaled totals alone, with the anchor they start from (`state_anchor`, as above). */
const SCALED_TOTALS_SQL = `-- mm:scaled-totals
SELECT contract, toString(scaled) AS total,
       (SELECT max(anchor_block) FROM price_data.atoken_scaled_anchor) AS state_anchor
FROM (
${SCALED_TOTALS_SELECT}
)`

/** Where the cold part ends: the anchor block, and the live head the cut trails. */
const RESERVE_COLD_BOUNDS_SQL = `-- mm:reserve-cold:bounds
SELECT (SELECT max(anchor_block) FROM price_data.atoken_scaled_anchor) AS anchor,
       (SELECT max(last_block) FROM price_data.raw_ingestion_state) AS head`

/** Every contract's post-anchor scaled deltas through the cut, deduplicated as the view deduplicates them. */
const RESERVE_COLD_SCALED_SQL = `-- mm:reserve-cold:scaled
SELECT contract_address AS contract, toString(sum(scaled_delta)) AS scaled
FROM price_data.atoken_scaled_deltas_by_contract FINAL
WHERE atoken_scaled_deltas_by_contract.block_height > {anchor:UInt32}
  AND atoken_scaled_deltas_by_contract.block_height <= {cut:UInt32}
GROUP BY contract_address`

/** Every reserve's newest index at or below the cut, ranked as the view ranks it. */
const RESERVE_COLD_INDICES_SQL = `-- mm:reserve-cold:indices
SELECT pool_address, reserve_address,
       toString(argMax(liquidity_index, tuple(block_height, event_index, ingested_at))) AS li,
       toString(argMax(variable_borrow_index, tuple(block_height, event_index, ingested_at))) AS vbi,
       max(block_height) AS bh, toString(max(block_timestamp)) AS bts
FROM price_data.money_market_reserve_indices
WHERE money_market_reserve_indices.block_height <= {cut:UInt32}
GROUP BY pool_address, reserve_address`

/**
 * How far below the live head the cold part ends. Everything above the cut is
 * re-read on every call, so a block whose delta rows land after its checkpoint, or
 * are replayed, is still counted exactly once. 150 blocks is about fifteen minutes;
 * the per-call read grows with it (measured 0.03 CPU-s at 5 blocks, 0.12 at 600).
 */
const RESERVE_COLD_MARGIN_BLOCKS = 150
/**
 * How often the cold part is rebuilt (in the background — readers keep the previous
 * one meanwhile, which stays exact for every block above its own cut). The rebuild is
 * what brings a row backfilled BELOW the cut into the totals, so this is how late such
 * a repair can show; rows at the head are never late. Each rebuild is one full pass
 * (~2 CPU-s), which reading the view would cost on every call.
 */
const RESERVE_COLD_REFRESH_MS = 15 * 60_000
// The FINAL reads are a few hundred granules (tail) or the whole table (cold);
// either way extra threads only add merge overhead (measured 0.06 CPU-s on one
// thread against 0.2 on the default pool for the tail).
const RESERVE_TAIL_SETTINGS = { max_threads: 1 }
const RESERVE_COLD_SETTINGS = { max_threads: 2 }

/** The cold part of the reserve state: sums and newest indices at or below `cut`. */
interface ReserveStateCold {
  anchor: number
  cut: number
  builtAt: number
  scaled: Array<{ contract: string; scaled: string }>
  indices: Array<{ pool_address: string; reserve_address: string; li: string; vbi: string; bh: number | string; bts: string }>
}

// Per client: the public API and the explorer each keep their own, and a test's
// fake client never sees another's cold part.
const coldParts = new WeakMap<ClickHouseClient, { value: ReserveStateCold | null; building: Promise<ReserveStateCold> | null }>()

async function buildReserveCold(client: ClickHouseClient): Promise<ReserveStateCold> {
  const boundsRes = await client.query({ query: RESERVE_COLD_BOUNDS_SQL, format: 'JSONEachRow' })
  const bounds = (await boundsRes.json<{ anchor: number | string | null; head: number | string | null }>())[0]
  const anchor = Number(bounds?.anchor ?? 0)
  const cut = Math.max(anchor, Number(bounds?.head ?? 0) - RESERVE_COLD_MARGIN_BLOCKS)
  // No anchor, no state: the view lists no contract until the anchor exists.
  if (!anchor) return { anchor, cut, builtAt: Date.now(), scaled: [], indices: [] }
  const [scaledRes, indicesRes] = await Promise.all([
    client.query({ query: RESERVE_COLD_SCALED_SQL, query_params: { anchor, cut }, clickhouse_settings: RESERVE_COLD_SETTINGS, format: 'JSONEachRow' }),
    client.query({ query: RESERVE_COLD_INDICES_SQL, query_params: { cut }, clickhouse_settings: RESERVE_COLD_SETTINGS, format: 'JSONEachRow' }),
  ])
  return {
    anchor, cut, builtAt: Date.now(),
    scaled: await scaledRes.json<ReserveStateCold['scaled'][number]>(),
    indices: await indicesRes.json<ReserveStateCold['indices'][number]>(),
  }
}

/**
 * The cold part to read against: built on first use, rebuilt in the background once
 * it is RESERVE_COLD_REFRESH_MS old (single flight), and rebuilt before use when
 * `force` says the one held was computed from another anchor.
 */
async function reserveCold(client: ClickHouseClient, force = false): Promise<ReserveStateCold> {
  let slot = coldParts.get(client)
  if (!slot) coldParts.set(client, slot = { value: null, building: null })
  const rebuild = (): Promise<ReserveStateCold> => {
    if (!slot!.building) {
      slot!.building = buildReserveCold(client)
        .then(value => { slot!.value = value; return value })
        .finally(() => { slot!.building = null })
    }
    return slot!.building
  }
  if (!slot.value || force) return rebuild()
  if (Date.now() - slot.value.builtAt >= RESERVE_COLD_REFRESH_MS) {
    rebuild().catch(err => console.warn('[mm] reserve-state cold rebuild failed; keeping the previous one', err instanceof Error ? err.message : err))
  }
  return slot.value
}

/** Runs a read against the cold part, again on a rebuilt one when it saw another anchor. */
async function readAgainstCold<T extends { state_anchor: number | string }>(client: ClickHouseClient, read: (cold: ReserveStateCold) => Promise<T[]>): Promise<T[]> {
  const cold = await reserveCold(client)
  const rows = await read(cold)
  return rows.some(row => Number(row.state_anchor) !== cold.anchor) ? read(await reserveCold(client, true)) : rows
}

async function readReserveStateAgainst(client: ClickHouseClient, cold: ReserveStateCold): Promise<Array<ReserveStateRow & { state_anchor: number | string }>> {
  const res = await client.query({
    query: RESERVE_STATE_SQL,
    query_params: {
      cut: cold.cut,
      cold_contracts: cold.scaled.map(r => r.contract),
      cold_scaled: cold.scaled.map(r => r.scaled),
      cold_pools: cold.indices.map(r => r.pool_address),
      cold_reserves: cold.indices.map(r => r.reserve_address),
      cold_li: cold.indices.map(r => r.li),
      cold_vbi: cold.indices.map(r => r.vbi),
      cold_blocks: cold.indices.map(r => Number(r.bh)),
      cold_times: cold.indices.map(r => r.bts),
    },
    clickhouse_settings: RESERVE_TAIL_SETTINGS,
    format: 'JSONEachRow',
  })
  return res.json<ReserveStateRow & { state_anchor: number | string }>()
}

export interface CapEventRow {
  configurator: string
  kind: 'supply' | 'borrow' | 'init'
  asset: string
  atoken: string
  new_cap: string
  block_height: string | number
  block_timestamp: string
}

export interface FacilitatorRow {
  facilitator: string
  capacity: string
  last_block: string | number
  last_time: string
}

export interface ReserveStateRow {
  pool_address: string
  reserve_address: string
  market_key: string | null
  atoken: string | null
  block_height: string | number
  block_timestamp: string
  supplied: string
  debt: string
  listed: string | number
}

export async function readCapEvents(client: ClickHouseClient): Promise<CapEventRow[]> {
  const res = await client.query({ query: CAP_EVENTS_SQL, format: 'JSONEachRow' })
  return res.json<CapEventRow>()
}

export async function readFacilitatorCaps(client: ClickHouseClient): Promise<FacilitatorRow[]> {
  const res = await client.query({ query: FACILITATOR_CAPS_SQL, format: 'JSONEachRow' })
  return res.json<FacilitatorRow>()
}

/**
 * Every reserve's current state as of the newest indexed rows — exactly what the
 * `money_market_reserve_state_current` view returns, read as a cold part plus the
 * blocks above it (see RESERVE_STATE_SQL), so it is current to the head on every
 * call at a few blocks' cost.
 */
export async function readReserveStateRows(client: ClickHouseClient): Promise<ReserveStateRow[]> {
  const rows = await readAgainstCold(client, cold => readReserveStateAgainst(client, cold))
  return rows.map(({ state_anchor: _anchor, ...row }) => row)
}

/**
 * Every aToken's and debt token's scaled total supply by lower-case contract, current
 * to the head. A holder-to-holder transfer nets to zero, so this is anchor + mints − burns.
 */
export async function readScaledTotals(client: ClickHouseClient): Promise<Map<string, bigint>> {
  const rows = await readAgainstCold(client, async cold => {
    const res = await client.query({
      query: SCALED_TOTALS_SQL,
      query_params: { cut: cold.cut, cold_contracts: cold.scaled.map(r => r.contract), cold_scaled: cold.scaled.map(r => r.scaled) },
      clickhouse_settings: RESERVE_TAIL_SETTINGS,
      format: 'JSONEachRow',
    })
    return res.json<{ contract: string; total: string; state_anchor: number | string }>()
  })
  return new Map(rows.map(row => [row.contract, BigInt(row.total)]))
}

/**
 * A raw on-chain amount as a whole-token JSON number.
 *
 * The division happens on the integer, and `Number` is applied ONCE to the
 * resulting decimal string — so a 27-digit HOLLAR debt loses only the precision a
 * double cannot hold, rather than the precision a float division would have thrown
 * away before rounding.
 */
export function tokenAmount(raw: bigint, decimals: number): number {
  const unit = 10n ** BigInt(decimals)
  const negative = raw < 0n
  const magnitude = negative ? -raw : raw
  const whole = magnitude / unit
  const fraction = (magnitude % unit).toString().padStart(decimals, '0')
  return Number(`${negative ? '-' : ''}${whole}${decimals > 0 ? `.${fraction}` : ''}`)
}

/**
 * Borrowed over supplied, to six decimal places, computed on the integers.
 *
 * Null when nothing is supplied: a reserve with debt and no supply (HOLLAR, which
 * is minted rather than deposited) has no utilization ratio, and 0 or Infinity
 * would both be a claim this data does not make.
 */
export function utilizationRatio(supplied: bigint, debt: bigint): number | null {
  if (supplied <= 0n) return null
  return Number((debt * 1_000_000n) / supplied) / 1_000_000
}

/**
 * Attribute each configurator to the market it configures, via the aTokens its
 * `ReserveInitialized` events created.
 *
 * A configurator that never initialized a reserve this reserve map knows — a market
 * added since the map was last refreshed — resolves nothing, and its caps fall back
 * to the asset's own market below. Doing it this way rather than by asset alone
 * matters because HOLLAR is a reserve of all three markets at once.
 */
export function configuratorMarkets(events: CapEventRow[], aTokenPool: Map<string, string>): Map<string, string> {
  const byConfigurator = new Map<string, string>()
  for (const event of events) {
    if (event.kind !== 'init') continue
    const pool = aTokenPool.get(event.atoken)
    if (pool) byConfigurator.set(event.configurator, pool)
  }
  return byConfigurator
}

/** The latest cap of one kind per `${pool}:${reserve}`, in Aave's WHOLE tokens. */
function capIndex(events: CapEventRow[], configuratorPool: Map<string, string>, assetPools: Map<string, string[]>): { supply: Map<string, bigint>; borrow: Map<string, bigint> } {
  const supply = new Map<string, bigint>()
  const borrow = new Map<string, bigint>()
  // Events arrive in block order, so a later one simply overwrites an earlier one.
  for (const event of events) {
    if (event.kind === 'init') continue
    const pools = configuratorPool.has(event.configurator)
      ? [configuratorPool.get(event.configurator) as string]
      // Fallback: no initialization tied this configurator to a market. The cap
      // still applies to the asset, and it is unambiguous whenever the asset is a
      // reserve of exactly one pool. An asset shared by several (HOLLAR) is left
      // alone rather than attributed to a guess.
      : (assetPools.get(event.asset) ?? [])
    if (pools.length !== 1) continue
    if (!/^\d+$/.test(event.new_cap)) continue
    const key = `${pools[0]}:${event.asset}`
    ;(event.kind === 'supply' ? supply : borrow).set(key, BigInt(event.new_cap))
  }
  return { supply, borrow }
}

/** What `reserveCaps` needs to know about one reserve of one pool. */
export interface ReserveCapInput {
  poolAddress: string
  reserveAddress: string
  /** The market's aToken for this reserve — also its HOLLAR facilitator address. */
  aTokenAddress: string | null
  /** The asset's decimals, or null when the registry does not know the asset — an Aave cap cannot be scaled then. */
  decimals: number | null
}

/** The `${pool}:${reserve}` key every cap map is addressed by. The readers already lowercase both; this keeps a caller that did not honest. */
export const reserveKey = (poolAddress: string, reserveAddress: string): string =>
  `${poolAddress.toLowerCase()}:${reserveAddress.toLowerCase()}`

/** One reserve's caps, in RAW units. */
export interface ReserveCaps {
  /** Null when no cap was ever set. Aave's 0 ("no cap") stays 0n — the consumer decides what it means. */
  borrowCap: bigint | null
  /** Which control set `borrowCap`: the market's HOLLAR facilitator bucket, or the pool configurator. */
  borrowCapSource: 'facilitator' | 'poolConfigurator' | null
  supplyCap: bigint | null
}

/**
 * The one composition of the three sources: per `${pool}:${reserve}`, the caps a
 * reserve is subject to, scaled to raw units so a cap and a balance compare
 * directly.
 *
 * A facilitator-minted reserve's real limit is its bucket capacity; the pool
 * configurator never sets a borrow cap for it. Where both exist the facilitator
 * wins, because it is the constraint the chain actually enforces on minting. A
 * facilitator capacity is already a raw amount; an Aave cap is whole tokens and
 * is scaled by the reserve's decimals here — and withheld (null) for a reserve
 * whose decimals are unknown, since a guessed scale would compare a cap in one
 * unit against a balance in another.
 */
export function reserveCaps(reserves: readonly ReserveCapInput[], capEvents: CapEventRow[], facilitatorRows: FacilitatorRow[]): Map<string, ReserveCaps> {
  const aTokenPool = new Map<string, string>()
  const assetPools = new Map<string, string[]>()
  for (const reserve of reserves) {
    if (reserve.aTokenAddress) aTokenPool.set(reserve.aTokenAddress, reserve.poolAddress)
    assetPools.set(reserve.reserveAddress, [...(assetPools.get(reserve.reserveAddress) ?? []), reserve.poolAddress])
  }
  // Only a facilitator that IS a market's aToken describes a reserve of this
  // market; the HSM pallet's facilitator mints HOLLAR outside it.
  const facilitatorCaps = new Map<string, bigint>()
  for (const row of facilitatorRows) {
    if (!aTokenPool.has(row.facilitator)) continue
    if (!/^\d+$/.test(row.capacity)) continue
    facilitatorCaps.set(row.facilitator, BigInt(row.capacity))
  }
  const caps = capIndex(capEvents, configuratorMarkets(capEvents, aTokenPool), assetPools)

  const out = new Map<string, ReserveCaps>()
  for (const reserve of reserves) {
    const key = reserveKey(reserve.poolAddress, reserve.reserveAddress)
    const unit = reserve.decimals == null ? null : 10n ** BigInt(reserve.decimals)
    const facilitator = reserve.aTokenAddress ? facilitatorCaps.get(reserve.aTokenAddress) : undefined
    const configuredBorrow = unit == null ? undefined : caps.borrow.get(key)
    const configuredSupply = unit == null ? undefined : caps.supply.get(key)
    out.set(key, {
      borrowCap: facilitator ?? (configuredBorrow == null ? null : configuredBorrow * unit!),
      borrowCapSource: facilitator != null ? 'facilitator' : configuredBorrow != null ? 'poolConfigurator' : null,
      supplyCap: configuredSupply == null ? null : configuredSupply * unit!,
    })
  }
  return out
}

/* ============ the cap alert's reading of a reserve ============ */

/** Headroom under which a reserve reads as FULL, in basis points of its cap. */
export const CAP_FULL_BPS = 10n
/** Headroom at or above which a reserve reads as OPEN again, in basis points of its cap. */
export const CAP_OPEN_BPS = 50n

/**
 * Whether a reserve side is full, read through a hysteresis band.
 *
 * "Full" is not `used >= cap`: interest accrual carries a borrowed HOLLAR bucket
 * past its capacity and every small repay brings it a few tokens under, so a
 * plain comparison would flip on every tick around the line. Under 0.1 % of the
 * cap there is nothing anybody can meaningfully borrow or supply, so that reads
 * as full; at 0.5 % or more it reads as open; in between, the previous reading
 * stands. First sight inside the band is "open", so the fill that follows is
 * still reported.
 *
 * Null for an uncapped side: a cap never set, or — where `zeroIsNoCap` — Aave's
 * own 0 sentinel, which means "no cap" rather than "frozen" (stHDX ships
 * supplyCap 0 against 1.23 B supplied). There is no state to keep for it. A
 * HOLLAR facilitator bucket has no such exemption: capacity 0 is a frozen
 * facilitator that nothing can be minted against, so the caller passes
 * `zeroIsNoCap = false` for it and 0 reads as full.
 */
export function capIsFull(prevFull: boolean | null, used: bigint, cap: bigint | null, zeroIsNoCap = true): boolean | null {
  if (cap == null || cap < 0n) return null
  if (cap === 0n) return zeroIsNoCap ? null : true
  const headroomBps = ((cap - used) * 10_000n) / cap
  if (headroomBps < CAP_FULL_BPS) return true
  if (headroomBps >= CAP_OPEN_BPS) return false
  return prevFull ?? false
}

/** One listed reserve of one isolated market, with its current totals and caps, all in raw units. */
export interface ReserveCapState {
  /** The isolated market's pool proxy — the identity a market is matched on (see explorerService's MM_MARKET_BY_POOL). */
  poolAddress: string
  reserveAddress: string
  /** Registry id of the reserve's asset, or null when the address is neither the precompile nor a known deployment. */
  assetId: number | null
  symbol: string | null
  /** For rendering. 18 when the registry does not know the asset — its Aave caps are then null, so nothing is compared at that scale. */
  decimals: number
  supplied: bigint
  debt: bigint
  /**
   * What the borrow side holds AGAINST its cap: a facilitator bucket's level (the
   * HOLLAR minted, without interest), else the debt. Null for a facilitator whose
   * level is not known — its side is then not judged, rather than judged by debt.
   */
  borrowUsed: bigint | null
  borrowCap: bigint | null
  /** Decides what a borrow cap of 0 means: a facilitator bucket of 0 is frozen, an Aave 0 is "no cap". */
  borrowCapSource: ReserveCaps['borrowCapSource']
  supplyCap: bigint | null
  /** The reserve's aToken — for a HOLLAR reserve, the facilitator its bucket belongs to. */
  aTokenAddress: string | null
}

/** A ClickHouse integer column as a bigint; anything that is not a plain integer string reads as 0. */
export const rawUnits = (value: string | number | null | undefined): bigint => {
  const input = String(value ?? '').trim()
  return /^-?\d+$/.test(input) ? BigInt(input) : 0n
}

/**
 * Every listed reserve's current totals and caps, for the cap alert.
 *
 * `assetIdOf` maps a reserve's EVM address to its registry id; it is passed in
 * because the two surfaces keep their own copy of that mapping (the explorer's is
 * env-extensible, the public API's is not) and this leaf may import neither.
 * Delisted reserves are dropped, as the public facade drops them: a reserve the
 * map no longer lists is not a reserve anybody can fill.
 *
 * Cached stale-while-revalidate: it reads the cap events and facilitator
 * capacities beside the reserve state, and a cap is current state read every
 * snapshot tick, not a row lane with a cursor.
 */
export function moneyMarketCapStates(client: ClickHouseClient, assetIdOf: (reserveAddress: string) => number | null): Promise<ReserveCapState[]> {
  return cachedSwr('mm:cap-states', 60_000, 300_000, async () => {
    const [rows, capEvents, facilitators, levels] = await Promise.all([
      readReserveStateRows(client), readCapEvents(client), readFacilitatorCaps(client), facilitatorLevels(client),
    ])
    const listed = rows.filter(row => Number(row.listed) === 1).map(row => {
      const assetId = assetIdOf(row.reserve_address)
      // Only a registry-known asset has decimals to scale an Aave cap by; the
      // descriptor's fallback would be a guess, and a guess here is a wrong comparison.
      // Named for display (a Hydrated share's reserve is GDOT, as on the Borrow tab);
      // the face keeps the share's own decimals.
      const registry = assetId != null && knownExplorerAsset(assetId) ? displayDescriptor(assetId) : null
      return { row, assetId, symbol: registry?.symbol ?? null, decimals: registry?.decimals ?? null }
    })
    const caps = reserveCaps(listed.map(r => ({
      poolAddress: r.row.pool_address, reserveAddress: r.row.reserve_address, aTokenAddress: r.row.atoken || null, decimals: r.decimals,
    })), capEvents, facilitators)
    return listed.map(({ row, assetId, symbol, decimals }): ReserveCapState => {
      const cap = caps.get(reserveKey(row.pool_address, row.reserve_address))
      const aTokenAddress = row.atoken || null
      const debt = rawUnits(row.debt)
      return {
        poolAddress: row.pool_address,
        reserveAddress: row.reserve_address,
        assetId, symbol, decimals: decimals ?? 18,
        supplied: rawUnits(row.supplied),
        debt,
        borrowUsed: cap?.borrowCapSource === 'facilitator' ? (aTokenAddress ? levels.get(aTokenAddress) ?? null : null) : debt,
        borrowCap: cap?.borrowCap ?? null,
        borrowCapSource: cap?.borrowCapSource ?? null,
        supplyCap: cap?.supplyCap ?? null,
        aTokenAddress,
      }
    })
  })
}

/* ============ facilitator levels ============ */

// The newest level per facilitator, kept across refreshes and topped up from the
// last block seen (inclusive, so a row landing late in that block still counts).
// Process-lifetime: after a restart the first read is the one full pass.
const levelCache = new Map<string, { level: bigint; block: number; index: number }>()
let levelWatermark = 0

/** Every facilitator's current bucket level, raw. */
export async function facilitatorLevels(client: ClickHouseClient): Promise<Map<string, bigint>> {
  const res = await client.query({ query: FACILITATOR_LEVELS_SQL, query_params: { from: levelWatermark }, format: 'JSONEachRow' })
  const rows = await res.json<{ facilitator: string; level: string; last_block: number | string; last_index: number | string }>()
  let watermark = levelWatermark
  for (const row of rows) {
    const at = { level: rawUnits(row.level), block: Number(row.last_block), index: Number(row.last_index) }
    const known = levelCache.get(row.facilitator)
    if (!known || at.block > known.block || (at.block === known.block && at.index >= known.index)) levelCache.set(row.facilitator, at)
    watermark = Math.max(watermark, at.block)
  }
  levelWatermark = watermark
  return new Map([...levelCache].map(([facilitator, at]) => [facilitator, at.level]))
}

/* ============ cap changes ============ */

/** One cap of one reserve side moving, at the block and event that moved it — all amounts raw. */
export interface CapChange {
  blockHeight: number
  eventIndex: number
  poolAddress: string
  reserveAddress: string
  side: 'borrow' | 'supply'
  source: 'facilitator' | 'poolConfigurator'
  /** Null for Aave's 0 "no cap" sentinel; a facilitator bucket of 0 is frozen, so it stays 0. */
  from: bigint | null
  to: bigint | null
  /** A facilitator's bucket level right after the change, when it is known; null otherwise. */
  usedAfter: bigint | null
}

const configuratorEvents = (client: ClickHouseClient) => cachedSwr('mm:cap-events', 60_000, 300_000, () => readCapEvents(client))

/**
 * Every cap change in `(from, to]` on a listed reserve of `reserves` — the rows
 * the cap alert reports a cap moving from, so none is missed between two readings
 * of the current state (a capacity raise re-borrowed within 18 s never showed as
 * open to a 30 s poll). A change is attributed to its market the way the current
 * caps are: a facilitator IS a market's HOLLAR aToken, a configurator is tied to
 * its market by the reserves it initialized (or by an asset only one market lists).
 */
export async function capChangesInWindow(
  client: ClickHouseClient, window: { from: number; to: number }, reserves: readonly ReserveCapState[],
): Promise<CapChange[]> {
  const params = { from: window.from, to: window.to }
  const [facilitatorRes, configuratorRes, events] = await Promise.all([
    client.query({ query: FACILITATOR_CAPACITY_CHANGES_SQL, query_params: params, format: 'JSONEachRow' }),
    client.query({ query: CAP_CHANGES_SQL, query_params: params, format: 'JSONEachRow' }),
    configuratorEvents(client),
  ])
  const byAToken = new Map(reserves.filter(r => r.aTokenAddress).map(r => [r.aTokenAddress as string, r]))
  const aTokenPool = new Map([...byAToken].map(([aToken, r]) => [aToken, r.poolAddress]))
  const configuratorPool = configuratorMarkets(events, aTokenPool)
  const out: CapChange[] = []

  for (const row of await facilitatorRes.json<{ block_height: number | string; event_index: number | string; facilitator: string; old_cap: string; new_cap: string }>()) {
    const reserve = byAToken.get(row.facilitator)
    if (!reserve || reserve.borrowCapSource !== 'facilitator') continue
    const from = rawUnits(row.old_cap), to = rawUnits(row.new_cap)
    if (from === to) continue
    const blockHeight = Number(row.block_height), eventIndex = Number(row.event_index)
    const levelRes = await client.query({
      query: FACILITATOR_LEVEL_AT_SQL,
      query_params: { facilitator: row.facilitator, block: blockHeight, index: eventIndex, from: Math.max(0, blockHeight - LEVEL_LOOKBACK_BLOCKS) },
      format: 'JSONEachRow',
    })
    const level = (await levelRes.json<{ level: string; n: number | string }>())[0]
    out.push({
      blockHeight, eventIndex, poolAddress: reserve.poolAddress, reserveAddress: reserve.reserveAddress,
      side: 'borrow', source: 'facilitator', from, to,
      usedAfter: level && Number(level.n) > 0 ? rawUnits(level.level) : null,
    })
  }

  for (const row of await configuratorRes.json<{ block_height: number | string; event_index: number | string; configurator: string; kind: 'supply' | 'borrow'; asset: string; old_cap: string; new_cap: string }>()) {
    const candidates = reserves.filter(r => r.reserveAddress === row.asset)
    const pool = configuratorPool.get(row.configurator) ?? (candidates.length === 1 ? candidates[0].poolAddress : null)
    const reserve = pool ? candidates.find(r => r.poolAddress === pool) : undefined
    // Aave caps are whole tokens; a reserve whose decimals the registry does not
    // know has no cap to compare (see reserveCaps), so no change to report either.
    if (!reserve || reserve.assetId == null || !knownExplorerAsset(reserve.assetId)) continue
    // A HOLLAR reserve's enforced borrow limit is its facilitator bucket; an Aave
    // borrow cap set beside it is not what binds, so it is not reported as one.
    if (row.kind === 'borrow' && reserve.borrowCapSource === 'facilitator') continue
    const unit = 10n ** BigInt(reserve.decimals)
    const scaled = (whole: bigint): bigint | null => (whole === 0n ? null : whole * unit)
    const from = scaled(rawUnits(row.old_cap)), to = scaled(rawUnits(row.new_cap))
    if (from === to) continue
    out.push({
      blockHeight: Number(row.block_height), eventIndex: Number(row.event_index),
      poolAddress: reserve.poolAddress, reserveAddress: reserve.reserveAddress,
      side: row.kind, source: 'poolConfigurator', from, to, usedAfter: null,
    })
  }
  return out.sort((a, b) => a.blockHeight - b.blockHeight || a.eventIndex - b.eventIndex)
}

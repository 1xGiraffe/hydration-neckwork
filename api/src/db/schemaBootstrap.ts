import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { ClickHouseError } from '@clickhouse/client'
import { createDefaultDatabaseClickHouseClient, type ClickHouseClient } from './client.ts'
import { ACCOUNT_ACTIVITY_MV, catchUpAccountActivityWindow } from './accountActivityCatchUp.ts'
import { ACTIVE_EVENTS_MV, eventSourceOf, fromEventSource, rawEventsReplay, viewQuery } from './eventViews.ts'
import { ATOKEN_PARTY_TRANSFERS_SELECT, ATOKEN_PARTY_TRANSFERS_WHERE, PARTY_TRANSFERS_SELECT, PARTY_TRANSFERS_WHERE, catchUpTransferDeltasWindow } from '../services/erc20WalletService.ts'
import { BIL_LOGS_SELECT, BIL_LOGS_WHERE } from '../services/bil.ts'
import { HOLLAR_DEBT_LOGS_SELECT, HOLLAR_DEBT_LOGS_WHERE } from '../services/hollarDiscount.ts'
import { HOUR_CLOSE_SQL } from '../services/hourCloses.ts'

// xcm_call_destinations_mv's own SELECT and WHERE over raw_extrinsics (013), verbatim:
// the replay of its swap window and the backfill of `execute` history read the source
// exactly as the view does. A test pins the two to the schema file.
export const XCM_CALL_DESTINATIONS_SELECT = "block_height, extrinsic_index, block_timestamp, call_name, JSONExtractRaw(call_args_json, 'dest') AS dest_json, JSONExtractRaw(call_args_json, 'beneficiary') AS beneficiary_json, JSONExtractRaw(call_args_json, 'customXcmOnDest') AS custom_xcm_on_dest_json, ingested_at, JSONExtractRaw(call_args_json, 'message') AS message_json"
export const XCM_CALL_DESTINATIONS_WHERE = "startsWith(call_name, 'PolkadotXcm.') AND (JSONHas(call_args_json, 'dest') OR call_name = 'PolkadotXcm.execute')"

/**
 * Rows raw_extrinsics took while xcm_call_destinations_mv was being recreated: the
 * blocks ingested in the window (± a margin, read from raw_blocks), replayed through
 * the view's SELECT. The table's ReplacingMergeTree key makes a replayed row harmless.
 */
export async function catchUpXcmCallDestinationsWindow(c: ClickHouseClient, window: { from: string; to: string }, marginSeconds = 300): Promise<string> {
  const res = await c.query({
    query: `SELECT min(block_height) AS lo, max(block_height) AS hi FROM price_data.raw_blocks
            WHERE ingested_at BETWEEN {from:DateTime} - INTERVAL {margin:UInt32} SECOND AND {to:DateTime} + INTERVAL {margin:UInt32} SECOND`,
    query_params: { from: window.from, to: window.to, margin: marginSeconds }, format: 'JSONEachRow',
  })
  const r = (await res.json<{ lo: number | string | null; hi: number | string | null }>())[0]
  const lo = Number(r?.lo ?? 0), hi = Number(r?.hi ?? 0)
  if (!(hi >= lo && hi > 0)) return `no blocks ingested ${window.from}..${window.to} ±${marginSeconds}s`
  await c.command({
    query: `INSERT INTO price_data.xcm_call_destinations SELECT ${XCM_CALL_DESTINATIONS_SELECT} FROM price_data.raw_extrinsics
            PREWHERE block_height >= {lo:UInt32} AND block_height <= {hi:UInt32} AND (${XCM_CALL_DESTINATIONS_WHERE})`,
    query_params: { lo, hi },
    clickhouse_settings: { max_threads: 4, max_memory_usage: '3000000000' },
  })
  return `blocks ${lo}..${hi} replayed through the view's SELECT`
}

/**
 * A raw_events view's own rows for the blocks ingested while it was being recreated:
 * the LIVE (new) definition's SELECT, replayed over that block range. The range and
 * the view's predicate go in ONE PREWHERE — never an explicit PREWHERE beside a
 * separate WHERE, which on CH 26.3 silently returns a fraction of the rows. Only for
 * views writing a ReplacingMergeTree, where a replayed row is harmless.
 */
export function viewReplaySql(create: string, target: string): string {
  const { select, where } = rawEventsReplay(create)
  return `INSERT INTO ${target} ${select}
          PREWHERE block_height >= {lo:UInt32} AND block_height <= {hi:UInt32}${where == null ? '' : ` AND (${where})`}`
}
function catchUpRawEventsView(view: string, target: string) {
  return async (c: ClickHouseClient, window: { from: string; to: string }, marginSeconds = 300): Promise<string> => {
    const live = (await (await c.query({
      query: `SELECT create_table_query AS q FROM system.tables WHERE concat(database, '.', name) = {qname:String}`,
      query_params: { qname: view }, format: 'JSONEachRow',
    })).json<{ q: string }>())[0]?.q
    if (!live) throw new Error(`${view} is not live; nothing can be replayed through it`)
    const res = await c.query({
      query: `SELECT min(block_height) AS lo, max(block_height) AS hi FROM price_data.raw_blocks
              WHERE ingested_at BETWEEN {from:DateTime} - INTERVAL {margin:UInt32} SECOND AND {to:DateTime} + INTERVAL {margin:UInt32} SECOND`,
      query_params: { from: window.from, to: window.to, margin: marginSeconds }, format: 'JSONEachRow',
    })
    const r = (await res.json<{ lo: number | string | null; hi: number | string | null }>())[0]
    const lo = Number(r?.lo ?? 0), hi = Number(r?.hi ?? 0)
    if (!(hi >= lo && hi > 0)) return `no blocks ingested ${window.from}..${window.to} ±${marginSeconds}s`
    await c.command({ query: viewReplaySql(live, target), query_params: { lo, hi }, clickhouse_settings: { max_threads: 4, max_memory_usage: '3000000000' } })
    return `blocks ${lo}..${hi} replayed through ${view}'s live SELECT`
  }
}

export const DEFAULT_SCHEMA_DIRECTORY = fileURLToPath(new URL('../../../clickhouse/schema/', import.meta.url))

function containsSql(statement: string): boolean {
  return statement
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/--.*$/gm, '')
    .trim().length > 0
}

// ClickHouse's HTTP interface accepts one statement per request. Split schema
// files without treating semicolons inside strings or comments as boundaries.
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = []
  let current = ''
  let quote: "'" | '"' | '`' | null = null
  let lineComment = false
  let blockComment = false

  for (let i = 0; i < sql.length; i++) {
    const char = sql[i]
    const next = sql[i + 1]

    if (lineComment) {
      current += char
      if (char === '\n') lineComment = false
      continue
    }
    if (blockComment) {
      current += char
      if (char === '*' && next === '/') {
        current += next
        i++
        blockComment = false
      }
      continue
    }
    if (quote != null) {
      current += char
      if (char === '\\' && next != null) {
        current += next
        i++
      } else if (char === quote) {
        if (next === quote) {
          current += next
          i++
        } else {
          quote = null
        }
      }
      continue
    }

    if (char === '-' && next === '-') {
      current += char + next
      i++
      lineComment = true
    } else if (char === '/' && next === '*') {
      current += char + next
      i++
      blockComment = true
    } else if (char === "'" || char === '"' || char === '`') {
      current += char
      quote = char
    } else if (char === ';') {
      const statement = current.trim()
      if (containsSql(statement)) statements.push(statement)
      current = ''
    } else {
      current += char
    }
  }

  if (quote != null || blockComment) throw new Error('Unterminated SQL string or block comment')
  const statement = current.trim()
  if (containsSql(statement)) statements.push(statement)
  return statements
}

export function selectSchemaFiles(fileNames: string[]): string[] {
  return fileNames
    .map(fileName => ({ fileName, number: Number(fileName.match(/^(\d+)_.*\.sql$/)?.[1]) }))
    .filter(({ number }) => Number.isInteger(number))
    .sort((a, b) => a.number - b.number)
    .map(entry => entry.fileName)
}

/**
 * Materialized views whose definition changed in a way `CREATE … IF NOT EXISTS`
 * cannot carry to an existing deployment. Each names a marker its current
 * definition contains; a live view without it is dropped and recreated from the
 * schema file (the one idempotent upgrade step — a view already current is left
 * alone, so re-running the bootstrap changes nothing). Rows inserted between the
 * DROP and the CREATE reach neither view, so every entry carries its `catchUp`, which
 * swapView RUNS after every swap that leaves a definition live (clean, recovered or
 * restored) over the server-clock window from just before the DROP to just after the
 * CREATE (or restore). It must be bounded and idempotent — insert only the keys the
 * table lacks — because the bootstrap re-runs and windows overlap. `backfill` is the
 * operator's instruction for the states swapView cannot finish (UNKNOWN, ABSENT, a
 * failed catch-up): a re-run bootstrap finds the view current and swaps nothing, so it
 * never runs the catch-up again by itself.
 *
 *   erc20_transfer_deltas_mv — from a hand-kept contract list to the derived
 *   erc20_wallet_contracts set. Its catch-up is the ERC-20 wallet refresher's own
 *   insert-only-missing fill (erc20WalletService.catchUpTransferDeltasWindow: the
 *   active set's Transfer logs ingested in the window, by bucket, through this view's
 *   own SELECT). The refresher's whole-history check (syncTransferDeltas, on every api
 *   start and every 6 h) stays the net under it.
 *   account_activity_v3_mv — stops turning event hashes and EVM-log words (signature
 *   topic, zero-padded H160s and amounts) into accounts (003_materialized_views.sql).
 *   Its catch-up re-reads the blocks raw_blocks recorded as ingested in the window
 *   through the view's live SELECT, inserting only the missing keys
 *   (accountActivityCatchUp.ts). The rows the old definition wrote are removed once,
 *   ad hoc, during rollout — not here.
 */
export interface MvUpgrade {
  name: string
  marker: string
  backfill: string
  catchUp: (client: ClickHouseClient, window: { from: string; to: string }) => Promise<string>
}
export const MV_UPGRADES: ReadonlyArray<MvUpgrade> = [
  {
    name: 'price_data.erc20_transfer_deltas_mv',
    marker: 'erc20_wallet_contracts',
    backfill: 'erc20WalletService.catchUpTransferDeltasWindow over that window (or restart api: syncTransferDeltas compares the whole history on its first cycle)',
    catchUp: catchUpTransferDeltasWindow,
  },
  {
    // Runtime 455: a MatchFirstSwap intent's terms sit under `data.swap`, not
    // `data.value`; the view reads either, and keeps its matching window.
    name: 'price_data.intent_orders_mv',
    marker: 'match_until_ms',
    backfill: 'schemaBootstrap viewReplaySql over that window (the live SELECT, replayed per block range)',
    catchUp: catchUpRawEventsView('price_data.intent_orders_mv', 'price_data.intent_orders'),
  },
  {
    // Same change: an intent's two assets, from `data.value` or `data.swap`.
    name: 'price_data.activity_histogram_events_mv',
    marker: "'data', 'swap', 'assetIn'",
    backfill: 'schemaBootstrap viewReplaySql over that window (the live SELECT, replayed per block range)',
    catchUp: catchUpRawEventsView('price_data.activity_histogram_events_mv', 'price_data.activity_histogram_events'),
  },
  {
    // The view keeps PolkadotXcm.execute and its `message` slice.
    name: 'price_data.xcm_call_destinations_mv',
    marker: 'message_json',
    backfill: 'schemaBootstrap.catchUpXcmCallDestinationsWindow over that window; the execute history itself is the DATA_UPGRADES entry',
    catchUp: catchUpXcmCallDestinationsWindow,
  },
  {
    name: ACCOUNT_ACTIVITY_MV,
    marker: 'operationStack',
    backfill: 'accountActivityCatchUp.catchUpAccountActivityWindow over that window (it re-reads the window\'s blocks through the live view and inserts only missing keys)',
    catchUp: catchUpAccountActivityWindow,
  },
]

/** The views to recreate: listed upgrades whose live definition (system.tables create_table_query) lacks the marker. */
export function mvUpgradePlan(live: ReadonlyMap<string, string>): string[] {
  return MV_UPGRADES.filter(u => live.has(u.name) && !live.get(u.name)!.includes(u.marker)).map(u => u.name)
}

/**
 * Materialized views whose SELECT changed and nothing else: the same source table,
 * target table and columns. These are altered in place (`ALTER TABLE … MODIFY QUERY`),
 * which replaces the definition in one step: every insert runs through either the old
 * SELECT or the new one, so no row misses the view and no catch-up is needed. The
 * marker works as in MV_UPGRADES. A view that needs another source, target or column is
 * an MV_UPGRADES entry instead.
 *
 *   the pool_swap_legs views — build a fill's legs once per event in a subquery and
 *   unfold them outside it (006_public.sql).
 *   raw_events_active_mv — the event names it leaves out are its whole definition.
 *   account_activity_v3_mv — leaves the same names out itself; they carry no account.
 *
 * An insert already running keeps the source it began with, so a view that moved from
 * raw_events to raw_events_active under it would miss its rows. The ALTER here leaves a view
 * on the one it reads; moving it is db/eventViewSwitch.ts, with nothing inserting.
 */
export const MV_QUERY_UPGRADES: ReadonlyArray<{ name: string; marker: string }> = [
  ...[ACTIVE_EVENTS_MV, ACCOUNT_ACTIVITY_MV].map(name => ({ name, marker: "WHERE event_name NOT IN ('System.ExtrinsicSuccess', 'RelayChainInfo.CurrentBlockNumbers', 'Treasury.UpdatedInactive')" })),
  ...['pool_swap_legs_mv', 'pool_swap_legs_omnipool_legacy_mv', 'pool_swap_legs_stableswap_legacy_mv',
    'pool_swap_legs_xyk_legacy_mv', 'pool_swap_legs_lbp_legacy_mv',
  ].map(view => ({ name: `price_data.${view}`, marker: 'ARRAY JOIN legs AS leg,' })),
]

/** The views to alter in place: listed ones whose live definition lacks the marker. */
export function mvQueryUpgradePlan(live: ReadonlyMap<string, string>): string[] {
  return MV_QUERY_UPGRADES.filter(u => live.has(u.name) && !live.get(u.name)!.includes(u.marker)).map(u => u.name)
}

/** The schema's definition of a view, reading whichever of raw_events and raw_events_active the live one reads. */
export function onLiveEventSource(create: string, live: string): string {
  const source = eventSourceOf(create) && eventSourceOf(live)
  return source && !create.includes(` ${ACTIVE_EVENTS_MV} `) ? fromEventSource(create, source) : create
}

/** The CREATE statement of a view in the schema's statements, by its qualified name. */
export function createStatementFor(statements: readonly string[], name: string): string | undefined {
  // The name ends at any whitespace: a CREATE may break the line after it.
  return statements.find(st => new RegExp(`^(--[^\\n]*\\n\\s*)*CREATE MATERIALIZED VIEW IF NOT EXISTS ${name.replace('.', '\\.')}\\s`).test(st))
}

/**
 * One-time data upgrades for existing deployments: a NEW MV table whose history an
 * upgrading database lacks (an MV only sees inserts made after it exists, while a
 * fresh database fills it from the declaration as raw is indexed). Each is the MV's
 * own SELECT/WHERE replayed from raw, and is
 *
 *   - complete by COVERAGE, not by a boundary: the required range is raw's first
 *     record of the event up to raw's head, cut into 100k-block chunks, and a chunk
 *     is complete only when every raw (block_height, event_index) key of the event
 *     in it is present in the table (an anti-join per chunk). A boundary test (the
 *     table's lowest row reaching raw's first record) would call a backfill whose
 *     LATER chunk failed complete, because chunks insert oldest-first;
 *   - idempotent: only incomplete chunks are replayed, and the table's
 *     ReplacingMergeTree key makes a replayed chunk harmless; a re-run (every
 *     deploy) costs one bounded anti-join per chunk whose raw or table side moved
 *     since its recorded check (DATA_UPGRADE_CHECKS_TABLE);
 *   - bounded (AGENTS.md, Schema and derivations): raw_events and raw_evm_logs are
 *     ordered by (block_height, event_index), so each chunk is ONE PREWHERE on a
 *     100k-block range AND the MV's own predicate (never an explicit PREWHERE paired
 *     with a separate WHERE: on CH 26.3 that form silently returns a fraction of the
 *     rows), at max_threads 4 and a 3 GB memory cap.
 *
 *   gigahdx_reward_records — GigaHdxRewards.UserRewardRecorded, the per-voter GIGAHDX
 *   reward records (016_user_revenue.sql). `fromBlock` sits below the pallet's first
 *   event (block 12,959,351; its first UserRewardRecorded is 12,971,080), and the
 *   search for raw's first record starts there.
 *   wormhole_ntt_logs — the Wormhole NTT logs the backing monitor reads
 *   (017_narrow_event_tables.sql); the first is at block 13,155,273.
 *   referendum_preimage_events — the referendum/preimage hash events the proposal
 *   decoder reads (017_narrow_event_tables.sql); the first is at block 783,359.
 *   hdx_balance_hours — per (account, hour) the last non-zero and last zero HDX
 *   observation blocks the churn chart dates exits by (017_narrow_event_tables.sql).
 *   juicer_logs — the Juicer strategy contracts' logs the activity feed and the
 *   /juicer page read (018_juicer.sql); the first is at block 16,630,305.
 *   xcm_nested_call_destinations — the destination of each PolkadotXcm call made inside
 *   another call (030_xcm_nested_calls.sql).
 *   transfer_call_dests — the receiver each local token-transfer call names
 *   (031_transfer_call_dests.sql).
 *   xcswap_intent_orders / xcswap_intent_fills — the two logs of a cross-chain swap an
 *   ICE intent placed (029_xcswap_v2.sql); the first is at block 17,187,994.
 *   bil_logs — the BIL vault's, its deposit zap's and the Decentral pool's logs and the
 *   pool's non-vault HOLLAR transfers the activity feed and the /bil page read
 *   (019_bil.sql); the Decentral pool was created at block 11,507,379.
 *   hdx_large_deposits — every Balances.Deposit of at least 10M HDX, the HDX
 *   dashboard's allocation mints (017_narrow_event_tables.sql); the first is at block
 *   2,750,400.
 *   fee_receiver_changes — every change of the account a fee stream pays
 *   (033_fee_receivers.sql); the runtime that emits it is newer than block 18,700,000.
 *   lbp_activity — every LBP pool event, the HDX bonds' LBP sale source
 *   (020_lbp.sql); the first is at block 3,681,428.
 *   conviction_voting_state / account_vote_locks_state — every observed
 *   ConvictionVoting.VotingFor and Balances.Locks of an account
 *   (022_governance_state.sql), keyed (account_id, block_height); the observations
 *   start with the seed read at block 15,622,703.
 *   treasury_events — the Treasury's proposal and spend events, the governance
 *   calendar's spend dates (022_governance_state.sql); the first is at block 1,905,497.
 *   hollar_debt_logs — HOLLAR's variable-debt tokens' Mint, Burn and
 *   DiscountPercentUpdated logs, the borrow-discount fold's input
 *   (025_hollar_debt_logs.sql); the first is at block 9,333,143.
 *   account_balance_hour_closes / reserve_hour_closes — per entity and hour the
 *   newest balance observation / ReserveDataUpdated (027_hour_closes.sql), the
 *   bucketed history readers' closes. Aggregated views: each chunk replays with the
 *   view's GROUP BY, and coverage compares each hour's merged state with raw's own
 *   (hourCloseKey), not key presence.
 */
/**
 * The identity coverage is judged on: a raw row's key (`raw`, a SELECT list over
 * the source) and the same key in the table (`columns`), with `tableWhere` bounding
 * the table side of a chunk's anti-join ({lo:UInt32}/{hi:UInt32} are the chunk's
 * blocks). Default: the raw row's own (block_height, event_index).
 */
export interface DataUpgradeKey {
  raw: string
  columns: string
  tableWhere: string
  /**
   * The table's keys per chunk, for the verification memo's fingerprint: a SELECT
   * yielding `chunk` (the chunk's index, intDiv(block − {first}, {size})) and `h`
   * (cityHash64 of the key columns) for every key in the region `tableWhere` bounds
   * that chunk's anti-join to, over {first:UInt32}..{head:UInt32}. Omitted: the
   * block-range tableWhere, keyed on the table's own block_height (a test pins every
   * key that omits it to that tableWhere). A table too large to list may fold each
   * chunk's keys into one `h` (their XOR, over deduplicated keys) instead.
   */
  tableChunks?: string
  /**
   * An aggregated table's own chunk check, in place of the key anti-join: a statement
   * yielding `v`, how many of the chunk's ({lo:UInt32}..{hi:UInt32}) keys the table
   * does not hold in the state raw implies. Presence alone proves nothing for an
   * aggregate — a key lands with the first of its rows — so the check compares values
   * (hourCloseKey).
   */
  missing?: string
}
export const RAW_ROW_KEY: DataUpgradeKey = {
  raw: 'block_height, event_index',
  columns: 'block_height, event_index',
  tableWhere: 'block_height >= {lo:UInt32} AND block_height < {hi:UInt32}',
}
/** An account-state observation's identity, carried by the 022 tables as their own key. */
const ACCOUNT_STATE_KEY: DataUpgradeKey = {
  raw: 'account_id, block_height',
  columns: 'account_id, block_height',
  tableWhere: 'block_height >= {lo:UInt32} AND block_height < {hi:UInt32}',
}
// The 022 views' SELECTs over raw_account_state_observations, verbatim (a test pins
// them to the schema file). Each lock is the Balances.Locks entry's amount by its
// 8-byte id — 'pyconvot' (conviction voting), 'stk_stks' (legacy staking),
// 'ghdxlock' (GIGAHDX) — and '0' when the account holds none.
const lockAmountSql = (idHex: string): string => {
  const pick = `JSONExtractString(arrayFirst(l -> (JSONExtractString(l, 'id') = '${idHex}'), JSONExtractArrayRaw(value_json)), 'amount')`
  return `if(${pick} = '', '0', ${pick})`
}
export const CONVICTION_VOTING_STATE_SELECT = 'account_id, block_height, block_timestamp, value_json, ingested_at'
export const ACCOUNT_VOTE_LOCKS_SELECT = `account_id, block_height, block_timestamp, ${lockAmountSql('0x7079636f6e766f74')} AS conviction_lock, ${lockAmountSql('0x73746b5f73746b73')} AS staking_lock, ${lockAmountSql('0x676864786c6f636b')} AS gigahdx_lock, ingested_at`

// The 027 views' SELECTs, WHEREs and GROUP BYs over raw, verbatim (a test pins them to
// the schema file), and their coverage (hourCloseKey). The hour is the readers' own
// (hourCloses.ts).
export const BALANCE_HOUR_CLOSES_WHERE = "raw_balance_observations.account_id != '' AND raw_balance_observations.asset_id != ''"
export const BALANCE_HOUR_CLOSES_SELECT = `account_id, asset_id, ${HOUR_CLOSE_SQL} AS hour, argMaxState(toUInt256OrZero(ifNull(raw_balance_observations.total, '')), tuple(block_height, observation_id, ingested_at)) AS balance_state, minState(block_height) AS first_block_state, maxState(block_height) AS last_block_state, minState(block_timestamp) AS first_timestamp_state, maxState(block_timestamp) AS last_timestamp_state`
const RESERVE_ENTITY_SQL = "lower(if(raw_money_market_reserves.pool_address = '', contract_address, raw_money_market_reserves.pool_address)) AS pool_address, lower(ifNull(raw_money_market_reserves.reserve_address, '')) AS reserve_address"
const RESERVE_VERSION_SQL = 'tuple(block_height, event_index, ingested_at)'
const reserveFieldSql = (json: string, field: string): string => `toUInt256OrZero(JSONExtractString(${json}, '${field}'))`
export const RESERVE_HOUR_CLOSES_WHERE = "raw_money_market_reserves.event_name = 'ReserveDataUpdated' AND ifNull(raw_money_market_reserves.reserve_address, '') != ''"
export const RESERVE_HOUR_CLOSES_SELECT = `${RESERVE_ENTITY_SQL}, ${HOUR_CLOSE_SQL} AS hour, argMaxState(${reserveFieldSql('decoded_args_json', 'liquidityIndex')}, ${RESERVE_VERSION_SQL}) AS liquidity_index_state, argMaxState(${reserveFieldSql('decoded_args_json', 'variableBorrowIndex')}, ${RESERVE_VERSION_SQL}) AS variable_borrow_index_state, argMaxState(${reserveFieldSql('metrics_json', 'liquidityRate')}, ${RESERVE_VERSION_SQL}) AS liquidity_rate_state, argMaxState(${reserveFieldSql('metrics_json', 'variableBorrowRate')}, ${RESERVE_VERSION_SQL}) AS variable_borrow_rate_state, minState(block_height) AS first_block_state, maxState(block_height) AS last_block_state`

/**
 * Blocks read past each end of a chunk so the hours straddling its boundaries are
 * whole: an hour holds at most this many at one-second blocks (the chain's fastest
 * has been two seconds).
 */
export const HOUR_MARGIN_BLOCKS = 3_600

/**
 * An hourly-close table's coverage (027_hour_closes.sql). A close is one
 * AggregatingMergeTree row per (entity, hour) merging every observation of the hour,
 * so its key is present as soon as ANY of those rows landed: an anti-join on keys would
 * call a half-replayed chunk complete. Instead, per chunk, raw's own merged state of
 * every (entity, hour) the chunk's rows fall in — the winning value(s) and the hour's
 * first and last block, over the WHOLE hour (HOUR_MARGIN_BLOCKS either side, since an
 * hour straddling a chunk boundary takes rows from both chunks) — must be held by the
 * table exactly; `v` counts the hours it is not. A missing hour, a winner that never
 * landed, a chunk replayed in part each leave one. A straddling hour is complete only
 * once both its chunks landed, so a failed chunk can show its neighbour incomplete
 * too, and replaying both is harmless (every state is idempotent). The table side is
 * read on its primary key: the chunk's entities, within the chunk's hours (`tableWhere`,
 * which the memo's tableChunks also bounds by).
 */
function hourCloseKey(o: { table: string; source: DataUpgrade['source']; where: string; entity: string; entityColumns: string; rawState: string[]; tableState: string[] }): DataUpgradeKey {
  const chunk = `block_height >= {lo:UInt32} AND block_height < {hi:UInt32} AND (${o.where})`
  const tableWhere = `hour >= (SELECT toStartOfHour(min(block_timestamp) - toIntervalSecond(1)) FROM price_data.${o.source} PREWHERE ${chunk})
         AND hour <= (SELECT toStartOfHour(max(block_timestamp) - toIntervalSecond(1)) FROM price_data.${o.source} PREWHERE ${chunk})`
  const states = o.rawState.map((_, i) => `s${i}`)
  return {
    raw: `${o.entity}, ${HOUR_CLOSE_SQL} AS hour`,
    columns: `${o.entityColumns}, hour`,
    tableWhere,
    // Each chunk's hours, from the hour its first row closes through the one its last
    // row closes, joined on the hour (as hdx_balance_hours) — folded to one XOR per chunk
    // here, over the table's keys deduplicated by FINAL: tens of millions of closes are
    // too many to list for the memo's DISTINCT, and an unmerged key would cancel itself
    // in an XOR. FINAL reads the key columns only, merging as it streams.
    tableChunks: `SELECT chunk, groupBitXor(h) AS h FROM (
         SELECT b.chunk AS chunk, cityHash64(${[...o.entityColumns.split(', '), 'hour'].map(c => `t.${c}`).join(', ')}) AS h
         FROM ${o.table} AS t FINAL
         INNER JOIN (
           SELECT chunk, arrayJoin(arrayMap(i -> lo + toIntervalHour(i), range(toUInt32(intDiv(toUInt32(hi) - toUInt32(lo), 3600) + 1)))) AS hour
           FROM (
             SELECT intDiv(block_height - {first:UInt32}, {size:UInt32}) AS chunk, toStartOfHour(min(block_timestamp) - toIntervalSecond(1)) AS lo, toStartOfHour(max(block_timestamp) - toIntervalSecond(1)) AS hi
             FROM price_data.${o.source} WHERE block_height >= {first:UInt32} AND block_height <= {head:UInt32} GROUP BY chunk
           )
         ) AS b ON t.hour = b.hour
       ) GROUP BY chunk`,
    missing: `SELECT count() AS v FROM (
         SELECT ${o.entity}, ${HOUR_CLOSE_SQL} AS hour, ${o.rawState.map((s, i) => `${s} AS ${states[i]}`).join(', ')}
         FROM price_data.${o.source}
         PREWHERE block_height >= greatest({lo:UInt32}, ${HOUR_MARGIN_BLOCKS}) - ${HOUR_MARGIN_BLOCKS} AND block_height < {hi:UInt32} + ${HOUR_MARGIN_BLOCKS} AND (${o.where})
         GROUP BY ${o.entityColumns}, hour
         HAVING countIf(block_height >= {lo:UInt32} AND block_height < {hi:UInt32}) > 0
       ) WHERE (${o.entityColumns}, hour, ${states.join(', ')}) NOT IN (
         SELECT ${o.entityColumns}, hour, ${o.tableState.join(', ')}
         FROM ${o.table}
         WHERE (${o.entityColumns}) IN (SELECT ${o.entity} FROM price_data.${o.source} PREWHERE ${chunk})
           AND ${tableWhere}
         GROUP BY ${o.entityColumns}, hour
       )`,
  }
}
const HOUR_BOUNDS_RAW = ['min(block_height)', 'max(block_height)']
const HOUR_BOUNDS_TABLE = ['minMerge(first_block_state)', 'maxMerge(last_block_state)']

export interface DataUpgrade {
  table: string
  /** The raw table the MV reads; all are ordered by block_height first. */
  source: 'raw_events' | 'raw_evm_logs' | 'raw_balance_observations' | 'raw_extrinsics' | 'raw_calls' | 'raw_account_state_observations' | 'raw_money_market_reserves'
  /** Coverage identity, when the table does not carry the raw row's (block_height, event_index). */
  key?: DataUpgradeKey
  /** The MV's WHERE over the source, verbatim (columns qualified by the source's name). */
  where: string
  /**
   * Set when `where` replays only the part of the MV's WHERE the view newly admits: the
   * MV's own WHERE, verbatim. The rest of the table is already filled by the view, and
   * a narrower replay predicate keeps the per-deploy coverage check cheap.
   */
  mvWhere?: string
  fromBlock: number
  /** The MV's SELECT list over the source, verbatim. */
  select: string
  /** The MV's GROUP BY, verbatim, for a view that aggregates: each chunk's replay groups the same way. */
  groupBy?: string
  /**
   * Replay each chunk in sub-ranges of this many blocks: an aggregating view whose
   * states for a whole chunk outgrow the memory cap. Each sub-range is a complete,
   * idempotent insert; the chunk's check still judges the chunk whole.
   */
  replayBlocks?: number
}
export const DATA_UPGRADES: ReadonlyArray<DataUpgrade> = [
  {
    table: 'price_data.xcm_nested_call_destinations',
    source: 'raw_calls',
    key: {
      raw: 'block_height, assumeNotNull(extrinsic_index) AS extrinsic_index, call_address',
      columns: 'block_height, extrinsic_index, call_address',
      tableWhere: 'block_height >= {lo:UInt32} AND block_height < {hi:UInt32}',
    },
    where: "raw_calls.call_address != 'root' AND startsWith(raw_calls.call_name, 'PolkadotXcm.') AND raw_calls.extrinsic_index IS NOT NULL AND ifNull(raw_calls.success, 1) = 1 AND (JSONHas(raw_calls.args_json, 'dest') OR raw_calls.call_name = 'PolkadotXcm.execute')",
    fromBlock: 2_000_000,
    select: "block_height, assumeNotNull(extrinsic_index) AS extrinsic_index, call_address, block_timestamp, call_name, JSONExtractRaw(args_json, 'dest') AS dest_json, JSONExtractRaw(args_json, 'beneficiary') AS beneficiary_json, JSONExtractRaw(args_json, 'customXcmOnDest') AS custom_xcm_on_dest_json, JSONExtractRaw(args_json, 'message') AS message_json, ingested_at",
  },
  {
    // Whom each local transfer call names (031_transfer_call_dests.sql): the receiver and
    // the extrinsic are the whole answer, so a call's repeats in one extrinsic are one row.
    table: 'price_data.transfer_call_dests',
    source: 'raw_calls',
    key: {
      raw: "JSONExtractString(args_json, 'dest') AS dest, block_height, ifNull(extrinsic_index, 4294967295) AS xi",
      columns: 'dest, block_height, xi',
      tableWhere: 'block_height >= {lo:UInt32} AND block_height < {hi:UInt32}',
    },
    where: "raw_calls.call_name IN ('Balances.transfer', 'Balances.transfer_keep_alive', 'Balances.transfer_all', 'Balances.transfer_allow_death', 'Tokens.transfer', 'Tokens.transfer_all', 'Tokens.transfer_keep_alive', 'Currencies.transfer', 'Currencies.transfer_native_currency')",
    fromBlock: 0,
    select: "JSONExtractString(args_json, 'dest') AS dest, block_height, ifNull(extrinsic_index, 4294967295) AS xi, ingested_at",
  },
  {
    table: 'price_data.xcswap_intent_orders',
    source: 'raw_evm_logs',
    where: "raw_evm_logs.topic0 = '0xcb3187501e56c1eb798fb813beed29615f71cddbecd6bbd244a6f4be4c5bd3da' AND lower(raw_evm_logs.contract_address) = '0x2c967d7e00a18c1c926fd77de733a27c3fdb3f2b' AND length(topics) = 4 AND length(data) >= 2 + (64 * 6)",
    fromBlock: 17_100_000,
    select: "block_height, event_index, extrinsic_index, block_timestamp, toUInt64(reinterpretAsUInt256(reverse(unhex(substring(topics[3], 3, 64))))) AS order_sequence, lower(topics[2]) AS auth_path, lower(concat('0x', substring(topics[4], 27))) AS caller, lower(concat('0x45544800', substring(topics[4], 27), '0000000000000000')) AS caller_account_id, lower(concat('0x', substring(data, 3 + 24, 40))) AS deposit_address, toString(reinterpretAsUInt256(reverse(unhex(substring(data, 3 + 64, 64))))) AS eth_out, toUInt64(reinterpretAsUInt256(reverse(unhex(substring(data, 3 + (64 * 3), 64))))) AS message_sequence, lower(concat('0x', substring(data, 3 + (64 * 6), 2 * toUInt32(reinterpretAsUInt256(reverse(unhex(substring(data, 3 + (64 * 5), 64)))))))) AS terms, ingested_at",
  },
  {
    table: 'price_data.xcswap_intent_fills',
    source: 'raw_evm_logs',
    where: "raw_evm_logs.topic0 = '0xe8fa9039f2281a5532e794c74cfd748dfd50199c9e6e7e86abdfbd79806c621e' AND lower(raw_evm_logs.contract_address) = '0x2c967d7e00a18c1c926fd77de733a27c3fdb3f2b' AND length(topics) = 3 AND length(data) >= 2 + (64 * 2)",
    fromBlock: 17_100_000,
    select: "block_height, event_index, extrinsic_index, block_timestamp, toUInt64(reinterpretAsUInt256(reverse(unhex(substring(topics[2], 3, 64))))) AS order_sequence, reinterpretAsUInt128(reverse(unhex(substring(topics[3], 3 + 32, 32)))) AS intent_id, toString(reinterpretAsUInt256(reverse(unhex(substring(data, 3 + 64, 64))))) AS amount_in, ingested_at",
  },
  {
    // PolkadotXcm.execute's rows in xcm_call_destinations (013) are replayed here
    // over its history. Coverage is the extrinsic's own key, and the predicate names
    // only call_name, so a chunk's check never reads call_args_json — the widest
    // column in the database — beyond the execute rows themselves. The first execute
    // is at block 2,094,994.
    table: 'price_data.xcm_call_destinations',
    source: 'raw_extrinsics',
    key: {
      raw: 'block_height, extrinsic_index',
      columns: 'block_height, extrinsic_index',
      tableWhere: 'block_height >= {lo:UInt32} AND block_height < {hi:UInt32}',
    },
    where: "raw_extrinsics.call_name = 'PolkadotXcm.execute'",
    mvWhere: XCM_CALL_DESTINATIONS_WHERE,
    fromBlock: 2_000_000,
    select: XCM_CALL_DESTINATIONS_SELECT,
  },
  {
    // The pots' own Omnipool sales (account_swap_activity_pots_mv), the first at block
    // 4,221,781. The table is keyed account-first, so coverage names the two accounts.
    table: 'price_data.account_swap_activity',
    source: 'raw_events',
    key: {
      raw: "JSONExtractString(args_json, 'who') AS account, block_height, event_index",
      columns: 'account, block_height, event_index',
      tableWhere: "account IN ('0x6d6f646c726566657272616c0000000000000000000000000000000000000000', '0x6d6f646c66656570726f632f0000000000000000000000000000000000000000') AND block_height >= {lo:UInt32} AND block_height < {hi:UInt32}",
    },
    where: "raw_events.event_name = 'Omnipool.SellExecuted' AND raw_events.extrinsic_index IS NULL AND JSONExtractString(raw_events.args_json, 'who') IN ('0x6d6f646c726566657272616c0000000000000000000000000000000000000000', '0x6d6f646c66656570726f632f0000000000000000000000000000000000000000')",
    fromBlock: 4_200_000,
    select: "JSONExtractString(args_json, 'who') AS account, block_height, event_index, extrinsic_index, block_timestamp, event_name, '' AS signer, toUInt32(greatest(0, JSONExtractInt(args_json, 'assetIn'))) AS asset_in, toUInt32(greatest(0, JSONExtractInt(args_json, 'assetOut'))) AS asset_out, JSONExtractString(args_json, 'amountIn') AS amount_in, JSONExtractString(args_json, 'amountOut') AS amount_out, ingested_at",
  },
  {
    // The DIA push receiver's updates (oracle_intent_logs_mv), the first at block
    // 16,091,941; the table's other rows are oracle_feed_logs_mv's.
    table: 'price_data.oracle_feed_logs',
    source: 'raw_evm_logs',
    where: "raw_evm_logs.topic0 = '0x2650c7785ae31a8c40f6045aea9d3b47c04ec29b96698e93579310b65a3622cf'",
    fromBlock: 16_000_000,
    select: "lower(raw_evm_logs.contract_address) AS contract_address, block_height, event_index, extrinsic_index, block_timestamp, ifNull(raw_evm_logs.topic0, '') AS topic0, topics, data, ingested_at",
  },
  {
    table: 'price_data.fee_receiver_changes',
    source: 'raw_events',
    where: "raw_events.event_name = 'Parameters.FeeReceiverSet'",
    fromBlock: 18_700_000,
    select: "block_height, event_index, block_timestamp, JSONExtractString(args_json, 'stream', '__kind') AS stream, lower(JSONExtractString(args_json, 'receiver')) AS receiver, ingested_at",
  },
  {
    table: 'price_data.gigahdx_reward_records',
    source: 'raw_events',
    where: "raw_events.event_name = 'GigaHdxRewards.UserRewardRecorded'",
    fromBlock: 12_900_000,
    select: "JSONExtractUInt(args_json, 'refIndex') AS ref_index, lower(JSONExtractString(args_json, 'who')) AS who, JSONExtractString(args_json, 'rewardAmount') AS reward, block_height, event_index, block_timestamp, ingested_at",
  },
  {
    table: 'price_data.wormhole_ntt_logs',
    source: 'raw_evm_logs',
    where: "raw_evm_logs.topic0 IN ('0x6eb224fb001ed210e379b335e35efe88672a8ce935d981a6896b27ffdf52a3b2', '0xf6fc529540981400dc64edf649eb5e2e0eb5812a27f8c81bac2c1d317e71a5f0', '0x504e6efe18ab9eed10dc6501a417f5b12a2f7f2b1593aed9b89f9bce3cf29a91', '0xe54e51e42099622516fa3b48e9733581c9dbdcb771cafb093f745a0532a35982', '0x7f63c9251d82a933210c2b6d0b0f116252c3c116788120e64e8e8215df6f3162', '0x1456404e7f41f35c3daac941bb50bad417a66275c3040061b4287d787719599d', '0xa559263ee060c7a2560843b3a064ff0376c9753ae3e2449b595a3b615d326466')",
    fromBlock: 13_100_000,
    select: "block_height, event_index, extrinsic_index, block_timestamp, lower(raw_evm_logs.contract_address) AS contract_address, ifNull(raw_evm_logs.topic0, '') AS topic0, topics, data, ingested_at",
  },
  {
    table: 'price_data.referendum_preimage_events',
    source: 'raw_events',
    where: "raw_events.event_name IN ('Preimage.Noted', 'Referenda.Submitted', 'Democracy.PreimageNoted', 'Democracy.PreimageUsed')",
    fromBlock: 700_000,
    select: "block_height, event_index, extrinsic_index, event_name, lower(multiIf(raw_events.event_name = 'Preimage.Noted', JSONExtractString(args_json, 'hash'), raw_events.event_name = 'Referenda.Submitted', JSONExtractString(args_json, 'proposal', 'hash'), JSONExtractString(args_json, 'proposalHash'))) AS hash, ingested_at",
  },
  {
    // The chain-wide feed's ERC-20 party transfers (001_tables.sql); the first
    // wallet-contract Transfer is HOLLAR's at block 9,333,143. A contract that joins the
    // set later is filled by the wallet refresher's catch-up, and the next deploy's
    // coverage check finds anything that reached neither.
    table: 'price_data.erc20_party_transfers',
    source: 'raw_evm_logs',
    where: PARTY_TRANSFERS_WHERE,
    fromBlock: 9_300_000,
    select: PARTY_TRANSFERS_SELECT,
  },
  {
    // The aTokens' party transfers (001_tables.sql); the first BalanceTransfer is at block
    // 6,611,031. No contract set, so no catch-up: the view keeps every market's.
    table: 'price_data.atoken_party_transfers',
    source: 'raw_evm_logs',
    where: ATOKEN_PARTY_TRANSFERS_WHERE,
    fromBlock: 6_600_000,
    select: ATOKEN_PARTY_TRANSFERS_SELECT,
  },
  {
    // The rewards distributor's Claimed (mm_distributor_claims, 001_tables.sql); the
    // distributor was created at block 17,176,135, so every claim is at or after it.
    table: 'price_data.mm_distributor_claims',
    source: 'raw_evm_logs',
    where: "raw_evm_logs.contract_address = '0x5ca17568846ed083fd0eb307382c69232bd787f0' AND raw_evm_logs.topic0 = '0xf7a40077ff7a04c7e61f6f26fb13774259ddf1b6bce9ecf26a8276cdd3992683' AND length(raw_evm_logs.topics) = 3 AND length(raw_evm_logs.data) = 66",
    fromBlock: 17_170_000,
    select: "lower(raw_evm_logs.contract_address) AS distributor_address, lower(concat('0x', substring(topics[2], 27, 40))) AS user_address, lower(concat('0x', substring(topics[3], 27, 40))) AS reward_address, block_height, event_index, block_timestamp, reinterpretAsUInt256(reverse(unhex(substring(data, 3, 64)))) AS amount, ingested_at",
  },
  {
    // The Juicer strategy's logs (018_juicer.sql); its contracts were created at block
    // 16,630,305, so the search for raw's first record starts just below.
    table: 'price_data.juicer_logs',
    source: 'raw_evm_logs',
    where: "raw_evm_logs.topic0 IN ('0x73a19dd210f1a7f902193214c0ee91dd35ee5b4d920cba8d519eca65a7b488ca', '0x1d3135f7e52d949fd35b86ab673aeb906bdee851ec045f9539dc9a33fbfbe482', '0x6dc83b2b4249c95db32c0425ee1720f24b33553482a672c27cfae3f9cd26b5df', '0xb1c0c2e07488f4aa1df44007c536731d967f82433a7b84165277d42539b2fd7f', '0xfd1a04eeaf1025d8607aac73d41599dd887b57e743c0098da99e2670506bd748', '0x4ec90e965519d92681267467f775ada5bd214aa92c0dc93d90a5e880ce9ed026', '0x8e55ccfc9778ff8eba1646d765cf1982537ce0f9257054a17b48aad745250183', '0xc257294ad49c215e1a248c91a86bc2612b4781d9677285cc9c14498f485ef122', '0x5e8d4127e6ec0b1c7d569e172d279634cb4c958854a86b9097b4cc784e294291', '0x29a87c0fb05270894205d39dc3d391b0225438e392b727f99abdc8dc0a751f21', '0x62e78cea01bee320cd4e420270b5ea74000d11b0c9f74754ebdbfc544b05a258', '0x5db9ee0a495bf2e6ff9c91a7834c1ba4fdd244a5e8aa4e537bd38aeae4b073aa', '0xfb5f43e3eb2833d020c71477c280fe339de3c2770691e1a67d65cd12eb6ea72d', '0x907affd07d507e1612862c5a5ff36f1a853b28f5e735b8bdb3bb7fac1d39bd2c', '0xb290e765bc36448563c8c8a8bdf512550cd18c6b4d7e3f3c472794e12fe86f80', '0xb57536a0e253526e84274d61a4649afa0fc49e044b9235aa18974e30444db5ae', '0xed1f3e12429ce88e77b14ddf9c2eb89f0b9e1e0faa7e33a95d0ce1bbc90a1c2f', '0xdc6b42828e03ea0b28a942f3c814c84c608207f3e38f9a69ead06acc75adcaef', '0x74526d6729c142a6e5df37263dd611255125ebfbe40b3bdcc7a884f6e643d365', '0xedbd60129f57789cfab63ebccda712fe907f483793e4facb02d0244d729907a0', '0xe79fd7d860df2c45b8a610c7420edf6bcec13675af36b9d2523378b1a83c279c', '0x40f0544b1c1f4fec29c2ffa81737598ecaa047e4e993011387699ed956bfa4eb', '0x060c1a8b7e19e0e6e3deffe56fd2fef99a7d5a4bc2234061734f110cf5b6367c', '0xb52b99b9e83551fcbd069b559cc3e823e2a1a3bad8ece46561ea77524394c850', '0xa34080a97c7bd5a0cc1fe33cb5d3332d55c380e90902d1b4453e96537a3d1006', '0x58b283ab2bf97081e73797c76c83642af1e9e330a6b0173dd0e638bd84fc5995', '0xef307ecc2880448842675e7d171caa0bcc3474fd35bb18cad19f4ff36e00d0d1', '0x4f8a50ec1fe3d316970fdadd1f94e0b822f92d31e2bac3c9dc2c6c287de07107', '0x23e5bc5f063963f9e7b37609ce9794ed733f8df8c8122736a34380f2f4039a75', '0x98e3263d243be6fa54f64665eb035d2af14f3873f13b350f25d26184c6036035', '0x345b03f5c035388db76a0f8edb9be72736d2c47998b185aee8ee8b4d9d5a882b') AND lower(raw_evm_logs.contract_address) IN ('0x98db179d65b8abc53946bd89b3433a4fd3bfb60c', '0x2df1d70f413b5edd16bb794791117948a7436a45', '0x91454e38b5ec11f3e9d6c23ca631e0f65388daf9', '0x4b1f2fc264986a7d792af4c4fc1c878cb98f1518', '0x9e9e273df28b4f54a4b7227517fe56d7ffa24843', '0x6a00bd956908bccdbac3523f862740ae9de38550')",
    fromBlock: 16_600_000,
    select: "block_height, event_index, extrinsic_index, block_timestamp, lower(raw_evm_logs.contract_address) AS contract_address, ifNull(raw_evm_logs.topic0, '') AS topic0, topics, data, multiIf(ifNull(raw_evm_logs.topic0, '') = '0x73a19dd210f1a7f902193214c0ee91dd35ee5b4d920cba8d519eca65a7b488ca' AND length(topics) >= 2, lower(concat('0x', substring(topics[2], 27, 40))), ifNull(raw_evm_logs.topic0, '') IN ('0x1d3135f7e52d949fd35b86ab673aeb906bdee851ec045f9539dc9a33fbfbe482', '0x4ec90e965519d92681267467f775ada5bd214aa92c0dc93d90a5e880ce9ed026', '0x060c1a8b7e19e0e6e3deffe56fd2fef99a7d5a4bc2234061734f110cf5b6367c') AND length(topics) >= 3, lower(concat('0x', substring(topics[3], 27, 40))), '') AS party, ingested_at",
  },
  {
    // The SubLoop's loop-building logs, the second view into juicer_logs (018_juicer.sql).
    table: 'price_data.juicer_logs',
    source: 'raw_evm_logs',
    where: "raw_evm_logs.topic0 IN ('0x14a13f958d7fe38fb8529e8d43353b6d9120f52444e486a4077f68a3fc77dcbf', '0x81472a96709c8315c82af40d41ef624a642ad53864b097e53af675593bb4e035', '0xf47be53a3800f408a772b4ce403212b043ad8c0eff97ec1a583cbc250aa91c89', '0x3a51313280fc2f1e8e1ce3435821f506bc14cf540e387a22d71c54dffc7bc7b3') AND lower(raw_evm_logs.contract_address) IN ('0x2df1d70f413b5edd16bb794791117948a7436a45')",
    fromBlock: 16_600_000,
    select: "block_height, event_index, extrinsic_index, block_timestamp, lower(raw_evm_logs.contract_address) AS contract_address, ifNull(raw_evm_logs.topic0, '') AS topic0, topics, data, '' AS party, ingested_at",
  },
  {
    // The fee controller's exit-yield fee logs, the third view into juicer_logs (018_juicer.sql).
    table: 'price_data.juicer_logs',
    source: 'raw_evm_logs',
    where: "raw_evm_logs.topic0 IN ('0xcf657569f70a271ef14e43654679450e1cee0cfd668599413511f1b4cd14331e') AND lower(raw_evm_logs.contract_address) IN ('0x9e9e273df28b4f54a4b7227517fe56d7ffa24843')",
    fromBlock: 16_600_000,
    select: "block_height, event_index, extrinsic_index, block_timestamp, lower(raw_evm_logs.contract_address) AS contract_address, ifNull(raw_evm_logs.topic0, '') AS topic0, topics, data, '' AS party, ingested_at",
  },
  {
    // The jBTC vault's and its Main ledger's logs, the fourth view into juicer_logs
    // (018_juicer.sql); the pair was created at block 17,681,010, so the search for raw's
    // first record starts just below.
    table: 'price_data.juicer_logs',
    source: 'raw_evm_logs',
    where: "raw_evm_logs.topic0 IN ('0x73a19dd210f1a7f902193214c0ee91dd35ee5b4d920cba8d519eca65a7b488ca', '0x1d3135f7e52d949fd35b86ab673aeb906bdee851ec045f9539dc9a33fbfbe482', '0x6dc83b2b4249c95db32c0425ee1720f24b33553482a672c27cfae3f9cd26b5df', '0xb1c0c2e07488f4aa1df44007c536731d967f82433a7b84165277d42539b2fd7f', '0xfd1a04eeaf1025d8607aac73d41599dd887b57e743c0098da99e2670506bd748', '0x4ec90e965519d92681267467f775ada5bd214aa92c0dc93d90a5e880ce9ed026', '0x8e55ccfc9778ff8eba1646d765cf1982537ce0f9257054a17b48aad745250183', '0xc257294ad49c215e1a248c91a86bc2612b4781d9677285cc9c14498f485ef122', '0x5e8d4127e6ec0b1c7d569e172d279634cb4c958854a86b9097b4cc784e294291', '0x29a87c0fb05270894205d39dc3d391b0225438e392b727f99abdc8dc0a751f21', '0x62e78cea01bee320cd4e420270b5ea74000d11b0c9f74754ebdbfc544b05a258', '0x5db9ee0a495bf2e6ff9c91a7834c1ba4fdd244a5e8aa4e537bd38aeae4b073aa', '0xfb5f43e3eb2833d020c71477c280fe339de3c2770691e1a67d65cd12eb6ea72d', '0x907affd07d507e1612862c5a5ff36f1a853b28f5e735b8bdb3bb7fac1d39bd2c', '0xb290e765bc36448563c8c8a8bdf512550cd18c6b4d7e3f3c472794e12fe86f80', '0xb57536a0e253526e84274d61a4649afa0fc49e044b9235aa18974e30444db5ae', '0xed1f3e12429ce88e77b14ddf9c2eb89f0b9e1e0faa7e33a95d0ce1bbc90a1c2f', '0xdc6b42828e03ea0b28a942f3c814c84c608207f3e38f9a69ead06acc75adcaef', '0x74526d6729c142a6e5df37263dd611255125ebfbe40b3bdcc7a884f6e643d365', '0xedbd60129f57789cfab63ebccda712fe907f483793e4facb02d0244d729907a0', '0xe79fd7d860df2c45b8a610c7420edf6bcec13675af36b9d2523378b1a83c279c', '0x40f0544b1c1f4fec29c2ffa81737598ecaa047e4e993011387699ed956bfa4eb', '0x060c1a8b7e19e0e6e3deffe56fd2fef99a7d5a4bc2234061734f110cf5b6367c', '0xb52b99b9e83551fcbd069b559cc3e823e2a1a3bad8ece46561ea77524394c850', '0xa34080a97c7bd5a0cc1fe33cb5d3332d55c380e90902d1b4453e96537a3d1006', '0x58b283ab2bf97081e73797c76c83642af1e9e330a6b0173dd0e638bd84fc5995', '0xef307ecc2880448842675e7d171caa0bcc3474fd35bb18cad19f4ff36e00d0d1', '0x4f8a50ec1fe3d316970fdadd1f94e0b822f92d31e2bac3c9dc2c6c287de07107', '0x23e5bc5f063963f9e7b37609ce9794ed733f8df8c8122736a34380f2f4039a75', '0x98e3263d243be6fa54f64665eb035d2af14f3873f13b350f25d26184c6036035', '0x345b03f5c035388db76a0f8edb9be72736d2c47998b185aee8ee8b4d9d5a882b') AND lower(raw_evm_logs.contract_address) IN ('0x507b64e0f1b2044be9971bb3112349f79e796ee9', '0x7301602ac355c580fdfca60aca59248ec37a19b0')",
    fromBlock: 17_680_000,
    select: "block_height, event_index, extrinsic_index, block_timestamp, lower(raw_evm_logs.contract_address) AS contract_address, ifNull(raw_evm_logs.topic0, '') AS topic0, topics, data, multiIf(ifNull(raw_evm_logs.topic0, '') = '0x73a19dd210f1a7f902193214c0ee91dd35ee5b4d920cba8d519eca65a7b488ca' AND length(topics) >= 2, lower(concat('0x', substring(topics[2], 27, 40))), ifNull(raw_evm_logs.topic0, '') IN ('0x1d3135f7e52d949fd35b86ab673aeb906bdee851ec045f9539dc9a33fbfbe482', '0x4ec90e965519d92681267467f775ada5bd214aa92c0dc93d90a5e880ce9ed026', '0x060c1a8b7e19e0e6e3deffe56fd2fef99a7d5a4bc2234061734f110cf5b6367c') AND length(topics) >= 3, lower(concat('0x', substring(topics[3], 27, 40))), '') AS party, ingested_at",
  },
  {
    // The BIL strategy's logs (019_bil.sql): the predicate and select are bil.ts's own
    // constants, which the MV states verbatim (bilSchema.test.ts). The Decentral pool was
    // created at block 11,507,379, so the search for raw's first record starts just below.
    table: 'price_data.bil_logs',
    source: 'raw_evm_logs',
    where: BIL_LOGS_WHERE,
    fromBlock: 11_500_000,
    select: BIL_LOGS_SELECT,
  },
  {
    // Every Mint, Burn and DiscountPercentUpdated of HOLLAR's variable-debt tokens
    // (025_hollar_debt_logs.sql), the discount fold's input (services/hollarDiscount.ts).
    // The core token's first log is at block 9,333,143, so the search for raw's first
    // record starts just below.
    table: 'price_data.hollar_debt_logs',
    source: 'raw_evm_logs',
    where: HOLLAR_DEBT_LOGS_WHERE,
    fromBlock: 9_300_000,
    select: HOLLAR_DEBT_LOGS_SELECT,
  },
  {
    // HDX deposits of at least 10M (017_narrow_event_tables.sql): the HDX dashboard's
    // allocation-realization mints. The first is the Treasury's at block 2,750,400; the
    // search starts at the chain's start, since a deposit that large is not datable.
    table: 'price_data.hdx_large_deposits',
    source: 'raw_events',
    where: "raw_events.event_name = 'Balances.Deposit' AND length(JSONExtractString(raw_events.args_json, 'amount')) >= 20",
    fromBlock: 0,
    select: "block_height, event_index, block_timestamp, JSONExtractString(args_json, 'who') AS who, JSONExtractString(args_json, 'amount') AS amount, ingested_at",
  },
  {
    // Every LBP event (020_lbp.sql): the HDX bonds' LBP sale source reads the family
    // whole. The first is the first bond round's pool at block 3,681,428.
    table: 'price_data.lbp_activity',
    source: 'raw_events',
    where: "raw_events.event_name IN ('LBP.PoolCreated', 'LBP.PoolUpdated', 'LBP.LiquidityAdded', 'LBP.LiquidityRemoved', 'LBP.SellExecuted', 'LBP.BuyExecuted')",
    fromBlock: 3_600_000,
    select: 'block_height, event_index, extrinsic_index, block_timestamp, event_name, args_json, ingested_at',
  },
  {
    table: 'price_data.hdx_balance_hours',
    source: 'raw_balance_observations',
    // An (account, hour) row aggregates every observation in it, so its identity is
    // the pair; the table side is bounded to the chunk's hours. An hour straddling
    // two chunks is present once either chunk landed — a failed chunk still shows
    // its other hours missing, and a replay is harmless (max is idempotent).
    key: {
      raw: 'account_id, toStartOfHour(block_timestamp) AS interval_start',
      columns: 'account_id, interval_start',
      tableWhere: `interval_start >= (SELECT toStartOfHour(min(block_timestamp)) FROM price_data.raw_balance_observations WHERE block_height >= {lo:UInt32} AND block_height < {hi:UInt32})
         AND interval_start <= (SELECT max(block_timestamp) FROM price_data.raw_balance_observations WHERE block_height >= {lo:UInt32} AND block_height < {hi:UInt32})`,
      // The same bounds for every chunk at once: each chunk's hours, from the start of
      // its first observation's hour through its last observation, joined on the hour.
      tableChunks: `SELECT b.chunk AS chunk, cityHash64(t.account_id, t.interval_start) AS h
         FROM price_data.hdx_balance_hours AS t
         INNER JOIN (
           SELECT chunk, arrayJoin(arrayMap(i -> lo + toIntervalHour(i), range(toUInt32(intDiv(toUInt32(hi) - toUInt32(lo), 3600) + 1)))) AS hour
           FROM (
             SELECT intDiv(block_height - {first:UInt32}, {size:UInt32}) AS chunk, toStartOfHour(min(block_timestamp)) AS lo, max(block_timestamp) AS hi
             FROM price_data.raw_balance_observations WHERE block_height >= {first:UInt32} AND block_height <= {head:UInt32} GROUP BY chunk
           )
         ) AS b ON t.interval_start = b.hour`,
    },
    where: "raw_balance_observations.asset_id = '0' AND raw_balance_observations.account_id != '' AND raw_balance_observations.source_kind != 'snapshot_bootstrap' AND isNotNull(toUInt256OrNull(raw_balance_observations.total))",
    fromBlock: 0,
    select: "account_id, toStartOfHour(block_timestamp) AS interval_start, if(toUInt256OrZero(ifNull(raw_balance_observations.total, '')) > 0, block_height, toUInt32(0)) AS last_nonzero_block, if(toUInt256OrZero(ifNull(raw_balance_observations.total, '')) = 0, block_height, toUInt32(0)) AS last_zero_block",
  },
  {
    // Every observed ConvictionVoting.VotingFor (022_governance_state.sql). An
    // observation's identity is (block, account) — one row per kind per account per
    // block (sub_key is '' for this kind) — which is the table's own key.
    table: 'price_data.conviction_voting_state',
    source: 'raw_account_state_observations',
    key: ACCOUNT_STATE_KEY,
    where: "raw_account_state_observations.kind = 'conviction_voting'",
    fromBlock: 15_600_000,
    select: CONVICTION_VOTING_STATE_SELECT,
  },
  {
    // The conviction-voting and staking locks out of every observed Balances.Locks
    // (022_governance_state.sql), on the same identity.
    table: 'price_data.account_vote_locks_state',
    source: 'raw_account_state_observations',
    key: ACCOUNT_STATE_KEY,
    where: "raw_account_state_observations.kind = 'balances_locks'",
    fromBlock: 15_600_000,
    select: ACCOUNT_VOTE_LOCKS_SELECT,
  },
  {
    // Treasury proposals and spends (022_governance_state.sql): the first is a legacy
    // Treasury.Proposed at block 1,905,497.
    table: 'price_data.treasury_events',
    source: 'raw_events',
    where: "raw_events.event_name IN ('Treasury.Proposed', 'Treasury.Awarded', 'Treasury.Rejected', 'Treasury.SpendApproved', 'Treasury.AssetSpendApproved', 'Treasury.Paid', 'Treasury.PaymentFailed', 'Treasury.SpendProcessed', 'Treasury.AssetSpendVoided')",
    fromBlock: 1_900_000,
    select: 'block_height, event_index, extrinsic_index, block_timestamp, event_name, args_json, ingested_at',
  },
  {
    // Every balance observation's hourly close (027_hour_closes.sql), from block 1.
    table: 'price_data.account_balance_hour_closes',
    source: 'raw_balance_observations',
    key: hourCloseKey({
      table: 'price_data.account_balance_hour_closes',
      source: 'raw_balance_observations',
      where: BALANCE_HOUR_CLOSES_WHERE,
      entity: 'account_id, asset_id',
      entityColumns: 'account_id, asset_id',
      rawState: ["argMax(toUInt256OrZero(ifNull(raw_balance_observations.total, '')), tuple(block_height, observation_id, ingested_at))", ...HOUR_BOUNDS_RAW],
      tableState: ['argMaxMerge(balance_state)', ...HOUR_BOUNDS_TABLE],
    }),
    where: BALANCE_HOUR_CLOSES_WHERE,
    fromBlock: 0,
    select: BALANCE_HOUR_CLOSES_SELECT,
    groupBy: 'account_id, asset_id, hour',
    // A dense chunk (mid-2026: 3.2M observations, 1.9M closes) took 3 GB as one insert;
    // a 10k-block insert peaks at 0.6 GB.
    replayBlocks: 10_000,
  },
  {
    // Every ReserveDataUpdated's hourly close (027_hour_closes.sql); the first is at
    // block 6,468,408.
    table: 'price_data.reserve_hour_closes',
    source: 'raw_money_market_reserves',
    key: hourCloseKey({
      table: 'price_data.reserve_hour_closes',
      source: 'raw_money_market_reserves',
      where: RESERVE_HOUR_CLOSES_WHERE,
      entity: RESERVE_ENTITY_SQL,
      entityColumns: 'pool_address, reserve_address',
      rawState: [
        ...['liquidityIndex', 'variableBorrowIndex'].map(f => `argMax(${reserveFieldSql('decoded_args_json', f)}, ${RESERVE_VERSION_SQL})`),
        ...['liquidityRate', 'variableBorrowRate'].map(f => `argMax(${reserveFieldSql('metrics_json', f)}, ${RESERVE_VERSION_SQL})`),
        ...HOUR_BOUNDS_RAW,
      ],
      tableState: ['argMaxMerge(liquidity_index_state)', 'argMaxMerge(variable_borrow_index_state)', 'argMaxMerge(liquidity_rate_state)', 'argMaxMerge(variable_borrow_rate_state)', ...HOUR_BOUNDS_TABLE],
    }),
    where: RESERVE_HOUR_CLOSES_WHERE,
    fromBlock: 6_400_000,
    select: RESERVE_HOUR_CLOSES_SELECT,
    groupBy: 'pool_address, reserve_address, hour',
  },
]
export const DATA_UPGRADE_CHUNK_BLOCKS = 100_000
const DATA_UPGRADE_SETTINGS = { max_threads: 4, max_memory_usage: '3000000000', max_execution_time: 600 } as const
/**
 * An aggregated entry's replay and check group a chunk's states (up to ~2M hourly closes
 * a chunk at the densest), and spill that grouping to disk past this size rather than
 * reach the cap: measured, a dense chunk's check peaks at 0.7 GB with it and 2.5 GB without.
 */
export const AGGREGATED_UPGRADE_SETTINGS = { ...DATA_UPGRADE_SETTINGS, max_bytes_before_external_group_by: '700000000' } as const
/**
 * raw_calls holds runtime upgrades whole, megabytes in one args_json, so a default read
 * block of its rows can pass the memory cap: a 100k-block chunk peaks at 0.2 GB in blocks
 * of 1,024 rows and above 3 GB without.
 */
const LARGE_ROW_UPGRADE_SETTINGS = { ...DATA_UPGRADE_SETTINGS, max_block_size: '1024' } as const
/**
 * A tableChunks joins the whole table (tens of millions of keys) to a small list of
 * hours. The planner may hash either side, and hashing the table's reaches the memory
 * cap, which leaves the fingerprint unreadable and every chunk to be checked again: the
 * list is always the hashed side.
 */
export const TABLE_CHUNKS_SETTINGS = { ...DATA_UPGRADE_SETTINGS, query_plan_join_swap_table: 'false' } as const
const settingsOf = (u: DataUpgrade): Record<string, string | number> =>
  u.groupBy != null ? AGGREGATED_UPGRADE_SETTINGS : u.source === 'raw_calls' ? LARGE_ROW_UPGRADE_SETTINGS : DATA_UPGRADE_SETTINGS

/** The chunks covering raw's first record through its head ([from, to) each), or none when raw holds no record. */
export function dataUpgradeChunks(rawFirst: number | null, rawHead: number): Array<{ from: number; to: number }> {
  if (rawFirst == null) return []
  const out: Array<{ from: number; to: number }> = []
  for (let lo = rawFirst; lo <= rawHead; lo += DATA_UPGRADE_CHUNK_BLOCKS) out.push({ from: lo, to: Math.min(lo + DATA_UPGRADE_CHUNK_BLOCKS, rawHead + 1) })
  return out
}

/** A chunk's replay statements' block ranges: the chunk whole, or `[from, to)` cut every `blocks` blocks. */
export function replayRanges(chunk: { from: number; to: number }, blocks?: number): Array<{ from: number; to: number }> {
  if (!blocks || blocks <= 0) return [chunk]
  const out: Array<{ from: number; to: number }> = []
  for (let lo = chunk.from; lo < chunk.to; lo += blocks) out.push({ from: lo, to: Math.min(lo + blocks, chunk.to) })
  return out
}

/** Merges adjacent incomplete chunks into ranges, for reporting. */
export function mergeRanges(ranges: ReadonlyArray<{ from: number; to: number }>): Array<{ from: number; to: number }> {
  const out: Array<{ from: number; to: number }> = []
  for (const r of [...ranges].sort((a, b) => a.from - b.from)) {
    const last = out[out.length - 1]
    if (last && last.to >= r.from) last.to = Math.max(last.to, r.to)
    else out.push({ ...r })
  }
  return out
}

async function scalar(client: ClickHouseClient, query: string, params: Record<string, unknown> = {}, settings: Record<string, string | number> = DATA_UPGRADE_SETTINGS): Promise<number | null> {
  const res = await client.query({ query, query_params: params, format: 'JSONEachRow', clickhouse_settings: settings })
  const v = (await res.json<{ v: string | number | null }>())[0]?.v
  return v == null ? null : Number(v)
}

/** raw's first record of the event at or above `from`, searched chunk by chunk (bounded). */
async function rawFirstRecord(client: ClickHouseClient, u: DataUpgrade, head: number): Promise<number | null> {
  for (let lo = u.fromBlock; lo <= head; lo += DATA_UPGRADE_CHUNK_BLOCKS) {
    const first = await scalar(client,
      `SELECT if(count() = 0, NULL, min(block_height)) AS v FROM price_data.${u.source}
       PREWHERE block_height >= {lo:UInt32} AND block_height < {hi:UInt32} AND (${u.where})`,
      { lo, hi: lo + DATA_UPGRADE_CHUNK_BLOCKS }, settingsOf(u))
    if (first != null) return first
  }
  return null
}

/**
 * The verification memo (DATA_UPGRADE_CHECKS_TABLE, 026_data_upgrade_checks.sql). The
 * coverage check is exact but reads raw's predicate columns over the whole chain — a few
 * thousand anti-joins, ~190 CPU-s and ~290 GiB per deploy — while nearly every chunk is
 * the same as at the previous deploy. A chunk found complete is recorded with the
 * server time its check began and the fingerprint (count and XOR of cityHash64 over
 * the DISTINCT keys) of the table's keys in the region its anti-join reads, and a later
 * check skips the anti-join ONLY while both sides provably stand still:
 *   - the table: its keys in that region fingerprint the same now, so no key was lost
 *     (a DELETE, a TRUNCATE, a dropped and recreated table, a lost partition) — and any
 *     key it gained re-checks the chunk too;
 *   - raw: no active part of the source holding a block in the chunk carries data
 *     newer than the recorded check — neither a part numbered past the source's
 *     newest insert/mutation number at the check (`raw_mark`: max of max_block_number
 *     and data_version over its active parts; an insert, an ATTACH and a mutation each
 *     take a new number, which a merge carries along), nor one written or rewritten
 *     since the recorded time less RAW_CHANGE_MARGIN_SECONDS (a mutation queued before
 *     the check that rewrites a part after it). Block ranges come from the primary
 *     index (mergeTreeIndex). Raw rows that reached the source without reaching the
 *     view (a view missing or being swapped, an insert begun before the view existed,
 *     an attached partition, an UPDATE that makes a row match) arrive in such a part.
 * Anything else — no memo, a changed definition (`dataUpgradeFingerprint`), moved chunk
 * boundaries, the head chunk, a failed memo read — runs the anti-join, so a lost or
 * empty memo costs one full check and never a pass. The memo is never a completion
 * marker: nothing reads it but this check, and it only lets a check skip work whose
 * answer cannot have changed.
 */
export const DATA_UPGRADE_CHECKS_TABLE = 'price_data.data_upgrade_checks'
/** Raw parts modified within this long BEFORE a chunk's recorded check also re-check it (a part's write can straddle the check's start). */
export const RAW_CHANGE_MARGIN_SECONDS = 3600

/** A stable id of everything a chunk's verdict depends on but its blocks: a changed entry re-checks every chunk. */
export function dataUpgradeFingerprint(u: DataUpgrade): string {
  const key = u.key ?? RAW_ROW_KEY
  // The aggregated entries' fields join only when set, so every other entry keeps its recorded fingerprint.
  const aggregated = key.missing != null || u.groupBy != null ? [key.missing ?? '', u.groupBy ?? ''] : []
  return createHash('sha256').update(JSON.stringify([u.table, u.source, key.raw, key.columns, key.tableWhere, key.tableChunks ?? '', u.where, u.mvWhere ?? '', u.select, ...aggregated])).digest('hex').slice(0, 32)
}

/** The table side's keys per chunk index: SELECT chunk, h (see DataUpgradeKey.tableChunks). */
export function tableChunksSql(u: DataUpgrade): string {
  const key = u.key ?? RAW_ROW_KEY
  return key.tableChunks ?? `SELECT intDiv(block_height - {first:UInt32}, {size:UInt32}) AS chunk, cityHash64(${key.columns}) AS h
     FROM ${u.table} WHERE block_height >= {first:UInt32} AND block_height <= {head:UInt32}`
}

interface ChunkFingerprint { n: string; x: string }
interface ChunkMemo extends ChunkFingerprint { t: number; mark: number }
interface RawPartChange { lo: number; hi: number; t: number; v: number }
const chunkId = (c: { from: number; to: number }): string => `${c.from}-${c.to}`

/** The server clock (epoch s), or null when unreadable (nothing is then skipped or recorded). */
async function serverEpoch(client: ClickHouseClient): Promise<number | null> {
  try {
    return await scalar(client, 'SELECT toUnixTimestamp(now()) AS v')
  } catch (error) {
    console.warn(`[schema-bootstrap] server clock unreadable, checking every chunk: ${(error as Error).message}`)
    return null
  }
}

/** Every recorded chunk per upgrade fingerprint; a failed read is no memo (every chunk is then checked). */
async function readChunkMemos(client: ClickHouseClient, fps: string[]): Promise<Map<string, Map<string, ChunkMemo>>> {
  const out = new Map<string, Map<string, ChunkMemo>>()
  try {
    const res = await client.query({
      query: `SELECT upgrade_fp, chunk_from, chunk_to, toString(table_keys) AS n, toString(table_xor) AS x, toUnixTimestamp(verified_at) AS t, raw_mark AS mark
              FROM ${DATA_UPGRADE_CHECKS_TABLE} FINAL WHERE upgrade_fp IN {fps:Array(String)}`,
      query_params: { fps }, format: 'JSONEachRow', clickhouse_settings: DATA_UPGRADE_SETTINGS,
    })
    for (const r of await res.json<{ upgrade_fp: string; chunk_from: number | string; chunk_to: number | string; n: string; x: string; t: number | string; mark: number | string }>()) {
      const m = out.get(r.upgrade_fp) ?? out.set(r.upgrade_fp, new Map()).get(r.upgrade_fp)!
      m.set(chunkId({ from: Number(r.chunk_from), to: Number(r.chunk_to) }), { n: String(r.n), x: String(r.x), t: Number(r.t), mark: Number(r.mark) })
    }
  } catch (error) {
    console.warn(`[schema-bootstrap] data upgrade memo unreadable, checking every chunk: ${(error as Error).message}`)
    out.clear()
  }
  return out
}

/** The table's key fingerprint per chunk index (absent = no key), or null when unreadable (no chunk is then skipped or recorded). */
async function tableChunkFingerprints(client: ClickHouseClient, u: DataUpgrade, first: number, head: number): Promise<Map<number, ChunkFingerprint> | null> {
  try {
    const res = await client.query({
      query: `SELECT chunk, toString(count()) AS n, toString(groupBitXor(h)) AS x FROM (SELECT DISTINCT chunk, h FROM (${tableChunksSql(u)})) GROUP BY chunk`,
      query_params: { first, head, size: DATA_UPGRADE_CHUNK_BLOCKS }, format: 'JSONEachRow', clickhouse_settings: TABLE_CHUNKS_SETTINGS,
    })
    return new Map((await res.json<{ chunk: number | string; n: string; x: string }>()).map(r => [Number(r.chunk), { n: String(r.n), x: String(r.x) }]))
  } catch (error) {
    console.warn(`[schema-bootstrap] ${u.table}: key fingerprint unreadable, checking every chunk: ${(error as Error).message}`)
    return null
  }
}

const PART_MARK_SQL = 'greatest(max_block_number, data_version)'

/** Each raw source's newest insert/mutation number over its active parts; null when unreadable (nothing is then skipped or recorded). */
async function rawMarks(client: ClickHouseClient): Promise<Map<string, number> | null> {
  try {
    const res = await client.query({
      query: `SELECT table, max(${PART_MARK_SQL}) AS mark FROM system.parts
              WHERE database = 'price_data' AND table IN {sources:Array(String)} AND active GROUP BY table`,
      query_params: { sources: [...new Set(DATA_UPGRADES.map(u => u.source))] }, format: 'JSONEachRow', clickhouse_settings: DATA_UPGRADE_SETTINGS,
    })
    return new Map((await res.json<{ table: string; mark: number | string }>()).map(r => [r.table, Number(r.mark)]))
  } catch (error) {
    console.warn(`[schema-bootstrap] raw part numbers unreadable, checking every chunk: ${(error as Error).message}`)
    return null
  }
}

/** Block ranges of the source's active parts numbered past `mark` or modified at or after `since` (epoch s), or null when unreadable (no chunk is then skipped). */
async function rawPartChanges(client: ClickHouseClient, source: DataUpgrade['source'], since: number, mark: number): Promise<RawPartChange[] | null> {
  try {
    const parts = await (await client.query({
      query: `SELECT name, toUnixTimestamp(modification_time) AS t, ${PART_MARK_SQL} AS v FROM system.parts
              WHERE database = 'price_data' AND table = {source:String} AND active
                AND (modification_time >= toDateTime({since:UInt32}) OR ${PART_MARK_SQL} > {mark:UInt64})`,
      query_params: { source, since, mark }, format: 'JSONEachRow', clickhouse_settings: DATA_UPGRADE_SETTINGS,
    })).json<{ name: string; t: number | string; v: number | string }>()
    if (!parts.length) return []
    const ranges = new Map((await (await client.query({
      query: `SELECT part_name, min(block_height) AS lo, max(block_height) AS hi FROM mergeTreeIndex('price_data', '${source}')
              WHERE part_name IN {names:Array(String)} GROUP BY part_name`,
      query_params: { names: parts.map(p => p.name) }, format: 'JSONEachRow', clickhouse_settings: DATA_UPGRADE_SETTINGS,
    })).json<{ part_name: string; lo: number | string; hi: number | string }>()).map(r => [r.part_name, { lo: Number(r.lo), hi: Number(r.hi) }]))
    // A part merged away between the two reads has no range left to read: it may hold any block.
    return parts.map(p => ({ ...(ranges.get(p.name) ?? { lo: 0, hi: Number.MAX_SAFE_INTEGER }), t: Number(p.t), v: Number(p.v) }))
  } catch (error) {
    console.warn(`[schema-bootstrap] ${source}: part changes unreadable, checking every chunk: ${(error as Error).message}`)
    return null
  }
}

/** Whether a recorded chunk may skip its anti-join: the table's keys fingerprint the same and no raw part in it changed since its check. */
export function chunkStillVerified(chunk: { from: number; to: number }, memo: ChunkMemo | undefined, now: ChunkFingerprint | undefined, changes: readonly RawPartChange[] | null): boolean {
  if (!memo || !changes) return false
  const fp = now ?? { n: '0', x: '0' }
  if (fp.n !== memo.n || fp.x !== memo.x) return false
  return !changes.some(p => (p.v > memo.mark || p.t >= memo.t - RAW_CHANGE_MARGIN_SECONDS) && p.lo < chunk.to && p.hi >= chunk.from)
}

async function recordChunkMemos(client: ClickHouseClient, table: string, fp: string, rows: Array<{ chunk: { from: number; to: number }; now: ChunkFingerprint }>, verifiedAt: number, rawMark: number): Promise<void> {
  try {
    await client.insert({
      table: DATA_UPGRADE_CHECKS_TABLE,
      values: rows.map(({ chunk, now }) => ({ upgrade_fp: fp, chunk_from: chunk.from, chunk_to: chunk.to, table_keys: now.n, table_xor: now.x, raw_mark: rawMark, verified_at: verifiedAt })),
      format: 'JSONEachRow',
    })
  } catch (error) {
    console.warn(`[schema-bootstrap] ${table}: data upgrade memo not recorded (the next check reads every chunk): ${(error as Error).message}`)
  }
}

/** How many of raw's event keys in [from, to) the table lacks (0 = the chunk is complete); an aggregated table's own check where it states one. */
async function chunkMissingKeys(client: ClickHouseClient, u: DataUpgrade, from: number, to: number): Promise<number> {
  const key = u.key ?? RAW_ROW_KEY
  if (key.missing != null) return (await scalar(client, key.missing, { lo: from, hi: to }, AGGREGATED_UPGRADE_SETTINGS)) ?? 0
  return (await scalar(client,
    `SELECT count() AS v FROM (
       SELECT DISTINCT ${key.raw} FROM price_data.${u.source}
       PREWHERE block_height >= {lo:UInt32} AND block_height < {hi:UInt32} AND (${u.where})
     ) WHERE (${key.columns}) NOT IN (
       SELECT ${key.columns} FROM ${u.table} WHERE ${key.tableWhere}
     )`,
    { lo: from, hi: to }, settingsOf(u))) ?? 0
}

export interface DataUpgradeCheckOptions {
  /** Record the chunks found complete in the memo (the `--apply` run; `--validate` alone writes nothing). */
  record?: boolean
}

/**
 * Each data upgrade's incomplete chunks (empty `incomplete` = complete) and `missing`, the
 * same merged into ranges; `checked`/`skipped` count the chunks that ran their anti-join
 * and those the memo let stand (see DATA_UPGRADE_CHECKS_TABLE).
 */
export async function dataUpgradeState(client: ClickHouseClient, options: DataUpgradeCheckOptions = {}): Promise<Array<{ table: string; incomplete: Array<{ from: number; to: number }>; missing: Array<{ from: number; to: number }>; checked: number; skipped: number }>> {
  const head = (await scalar(client, 'SELECT max(block_height) AS v FROM price_data.raw_events')) ?? 0
  // Taken before anything is read: a raw part written after it, or during the reads
  // below, is newer than the recorded time and re-checks its chunks next time.
  const startedAt = await serverEpoch(client)
  const marks = startedAt == null ? null : await rawMarks(client)
  const fps = DATA_UPGRADES.map(dataUpgradeFingerprint)
  const memos = await readChunkMemos(client, [...new Set(fps)])
  const changesBySource = new Map<DataUpgrade['source'], RawPartChange[] | null>()
  const out: Array<{ table: string; incomplete: Array<{ from: number; to: number }>; missing: Array<{ from: number; to: number }>; checked: number; skipped: number }> = []
  for (const [i, u] of DATA_UPGRADES.entries()) {
    const chunks = dataUpgradeChunks(await rawFirstRecord(client, u, head), head)
    const mine = memos.get(fps[i])
    // The fingerprint is read BEFORE the anti-joins: a key lost after it differs next time,
    // a key lost before an anti-join fails that chunk now.
    const rawMark = marks?.get(u.source)
    const fingerprints = rawMark == null ? null : chunks.length ? await tableChunkFingerprints(client, u, chunks[0].from, head) : new Map<number, ChunkFingerprint>()
    let changes: RawPartChange[] | null = null
    if (mine?.size && fingerprints) {
      if (!changesBySource.has(u.source)) {
        let oldest = Infinity
        let lowestMark = Infinity
        for (const [fp, m] of memos) {
          if (!DATA_UPGRADES.some((d, j) => fps[j] === fp && d.source === u.source)) continue
          for (const memo of m.values()) { oldest = Math.min(oldest, memo.t); lowestMark = Math.min(lowestMark, memo.mark) }
        }
        changesBySource.set(u.source, await rawPartChanges(client, u.source, Math.max(0, oldest - RAW_CHANGE_MARGIN_SECONDS), lowestMark))
      }
      changes = changesBySource.get(u.source) ?? null
    }
    const incomplete: Array<{ from: number; to: number }> = []
    const verified: Array<{ chunk: { from: number; to: number }; now: ChunkFingerprint }> = []
    let skipped = 0
    for (const [index, chunk] of chunks.entries()) {
      const now = fingerprints?.get(index) ?? { n: '0', x: '0' }
      if (fingerprints && chunkStillVerified(chunk, mine?.get(chunkId(chunk)), now, changes)) {
        skipped++
        verified.push({ chunk, now })
      } else if (await chunkMissingKeys(client, u, chunk.from, chunk.to) > 0) incomplete.push(chunk)
      else if (fingerprints) verified.push({ chunk, now })
    }
    if (options.record && verified.length && rawMark != null && startedAt != null) await recordChunkMemos(client, u.table, fps[i], verified, startedAt, rawMark)
    out.push({ table: u.table, incomplete, missing: mergeRanges(incomplete), checked: chunks.length - skipped, skipped })
  }
  return out
}

/** Replays every incomplete chunk (and only those) from raw; a failed chunk throws, and the next run replays what is still incomplete. */
export async function applyDataUpgrades(client: ClickHouseClient): Promise<number> {
  let statements = 0
  // dataUpgradeState answers in DATA_UPGRADES order, one entry each: a table two views
  // feed (juicer_logs) has an entry per view, each replayed by its own predicate.
  const state = await dataUpgradeState(client, { record: true })
  const checked = state.reduce((n, s) => n + s.checked, 0)
  console.log(`[schema-bootstrap] data upgrades: ${checked} chunk(s) checked against raw, ${state.reduce((n, s) => n + s.skipped, 0)} unchanged since their recorded check`)
  for (const [i, { table, incomplete, missing }] of state.entries()) {
    if (!incomplete.length) continue
    const u = DATA_UPGRADES[i]
    console.log(`[schema-bootstrap] backfilling ${table} from raw: ${incomplete.length} incomplete chunk(s), blocks ${missing.map(r => `${r.from}..${r.to - 1}`).join(', ')}`)
    for (const chunk of incomplete) {
      for (const { from, to } of replayRanges(chunk, u.replayBlocks)) {
        await client.command({
          query: `INSERT INTO ${table} SELECT ${u.select} FROM price_data.${u.source}
                  PREWHERE block_height >= {lo:UInt32} AND block_height < {hi:UInt32} AND (${u.where})${u.groupBy == null ? '' : `
                  GROUP BY ${u.groupBy}`}`,
          query_params: { lo: from, hi: to },
          clickhouse_settings: settingsOf(u),
        })
        statements++
      }
    }
  }
  return statements
}

/** A view's live definition (system.tables create_table_query), or null when it is absent. */
async function liveDefinition(client: ClickHouseClient, name: string): Promise<string | null> {
  const res = await client.query({
    query: `SELECT create_table_query AS q FROM system.tables WHERE concat(database, '.', name) = {qname:String}`,
    query_params: { qname: name }, format: 'JSONEachRow',
  })
  return (await res.json<{ q: string }>())[0]?.q ?? null
}

/** The server's clock, so a reported gap is in the timestamps `ingested_at` carries. */
async function serverNow(client: ClickHouseClient): Promise<string> {
  const res = await client.query({ query: 'SELECT toString(now()) AS t', format: 'JSONEachRow' })
  return (await res.json<{ t: string }>())[0]?.t ?? 'unknown'
}

/**
 * How the swap's recovery reads the server back. Every readback is retried with
 * exponential backoff (`delayMs`, doubling, `attempts` tries): the recovery runs exactly
 * when the connection has just failed, and a readback that gave up on the first
 * transient error would leave a dropped view absent without even trying the restore.
 * `settleAttempts` bounds the wait for a statement whose client errored to leave
 * system.processes — an ambiguous DROP may still be EXECUTING when the error reaches
 * the client, and the view read back before it finishes is the view it is about to drop.
 */
export interface SwapViewOptions {
  attempts?: number
  delayMs?: number
  settleAttempts?: number
  sleep?: (ms: number) => Promise<void>
}
const SWAP_VIEW_DEFAULTS = { attempts: 6, delayMs: 500, settleAttempts: 20 } as const

async function withRetries<T>(what: string, attempts: number, delayMs: number, sleep: (ms: number) => Promise<void>, fn: () => Promise<T>): Promise<T> {
  let last: unknown
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn()
    } catch (error) {
      last = error
      if (attempt < attempts) await sleep(delayMs * 2 ** (attempt - 1))
    }
  }
  throw new Error(`${what} failed after ${attempts} attempts: ${last instanceof Error ? last.message : String(last)}`)
}

/**
 * Whether the statements have left system.processes (true), or were still running
 * (or could not be checked) after `settleAttempts` polls `delayMs` apart (false).
 */
export async function statementsSettled(client: ClickHouseClient, queryIds: string[], settleAttempts: number, delayMs: number, sleep: (ms: number) => Promise<void>): Promise<boolean> {
  for (let attempt = 1; attempt <= settleAttempts; attempt++) {
    try {
      const res = await client.query({
        query: 'SELECT toString(count()) AS n FROM system.processes WHERE query_id IN {ids:Array(String)}',
        query_params: { ids: queryIds }, format: 'JSONEachRow',
      })
      if (Number((await res.json<{ n: string }>())[0]?.n ?? 0) === 0) return true
    } catch { /* a failed check is not a settled statement: poll again */ }
    if (attempt < settleAttempts) await sleep(delayMs)
  }
  return false
}

/**
 * Runs an upgrade's catch-up over a swap window (retried as a whole: it is
 * idempotent) and logs it. Returns the catch-up's summary, or the error it ended on.
 */
async function runCatchUp(client: ClickHouseClient, name: string, upgrade: SwapViewUpgrade, window: { from: string; to: string }, attempts: number, delayMs: number, sleep: (ms: number) => Promise<void>): Promise<{ summary: string } | { error: string }> {
  console.log(`[schema-bootstrap] ${name}: running its catch-up for rows inserted ${window.from}..${window.to} (server clock)`)
  try {
    const summary = await withRetries(`${name}'s catch-up`, attempts, delayMs, sleep, () => upgrade.catchUp(client, window))
    console.log(`[schema-bootstrap] ${name}: catch-up done: ${summary}`)
    return { summary }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[schema-bootstrap] ${name}: catch-up failed: ${message}`)
    return { error: message }
  }
}

/** What swapView needs of an MV_UPGRADES entry. */
export type SwapViewUpgrade = Pick<MvUpgrade, 'marker' | 'backfill' | 'catchUp'>

/**
 * Replaces a live view with its schema definition, never leaving the database
 * without one and never trusting a client error about what the server did. The old
 * definition (system.tables create_table_query, the same text SHOW CREATE returns)
 * is captured by the caller before the drop. The DROP and the CREATE both sit
 * inside the recovery path, each under its own query_id. Whatever the client
 * reported, the swap then waits for both query_ids to leave system.processes and
 * reads the outcome back from system.tables — a statement can execute on the server
 * while the client times out, and one still listed can still change the view, so no
 * outcome (success included) is claimed for statements that have not settled; every
 * readback is retried with backoff (SwapViewOptions):
 *
 *   - the new definition is live (its marker present) and both statements have
 *     settled: the swap took (despite the error, if there was one), and the
 *     upgrade's catch-up is RUN over the window from just before the DROP to now —
 *     rows inserted between the DROP and the CREATE reached no view. A failed
 *     catch-up fails the upgrade, naming the window and the `backfill`;
 *   - the new definition is live but either statement is still in system.processes
 *     after the wait: the state is UNKNOWN — no success, no catch-up — and the error
 *     names the unsettled query_ids;
 *   - the old definition is still live and both statements have settled (the DROP
 *     never ran): nothing was missed, and the upgrade fails with the view untouched;
 *     if they had NOT settled, it fails saying so, without claiming nothing was missed;
 *   - the view is absent but either statement is still in system.processes after the
 *     wait: the state is UNKNOWN — a pending DROP could drop a restored view again, a
 *     pending CREATE could land beside it — so nothing is restored and the error names
 *     the unsettled query_ids for the operator to wait out and re-run;
 *   - the view is absent and both statements have settled: the old one is recreated
 *     from the captured text — the restore's own client error is reconciled the same
 *     way, by reading back — the catch-up is run over the window from just before the
 *     drop to just after the restore (the only rows that missed both views), and the
 *     upgrade fails NAMING THAT GAP and whether the catch-up filled it. Each restore
 *     runs under its own query_id and, when its client errored, is waited out of
 *     system.processes before it is read back. If even the restore fails, the error
 *     says the view is ABSENT — but only once the restore has settled and the state
 *     read back; a restore still running after the wait, or a state that cannot be
 *     read, is reported as UNKNOWN. The live definition is read back once more before
 *     returning, and the error states what is actually live.
 *   - the state cannot be read back at all: the error says the view may be ABSENT.
 *
 * After a clean CREATE the live definition is checked for the marker too: `CREATE …
 * IF NOT EXISTS` is a silent no-op when a DROP reported success but did not run.
 */
export async function swapView(client: ClickHouseClient, name: string, oldCreate: string, newCreate: string, upgrade: SwapViewUpgrade, options: SwapViewOptions = {}): Promise<number> {
  const { marker, backfill } = upgrade
  const attempts = options.attempts ?? SWAP_VIEW_DEFAULTS.attempts
  const delayMs = options.delayMs ?? SWAP_VIEW_DEFAULTS.delayMs
  const settleAttempts = options.settleAttempts ?? SWAP_VIEW_DEFAULTS.settleAttempts
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
  const readBack = (what: string) => withRetries(`reading ${name}'s live definition back (${what})`, attempts, delayMs, sleep, () => liveDefinition(client, name))
  const readClock = () => withRetries('reading the server clock', attempts, delayMs, sleep, () => serverNow(client))
  const from = await serverNow(client)
  const dropId = randomUUID()
  const createId = randomUUID()
  let cause: unknown
  try {
    await client.command({ query: `DROP VIEW IF EXISTS ${name}`, query_id: dropId })
    await client.command({ query: newCreate, query_id: createId })
  } catch (error) {
    cause = error
  }
  const why = cause == null ? 'the CREATE reported success' : cause instanceof Error ? cause.message : String(cause)
  const how = cause == null ? 'reported success' : `failed (${why})`
  // Settlement gates every outcome, success included: a client that returned does
  // not prove its statement left system.processes, and one still listed can still
  // change what reads back.
  const settled = await statementsSettled(client, [dropId, createId], settleAttempts, delayMs, sleep)
  const unsettledIds = `query_id ${dropId} [DROP], ${createId} [CREATE]`
  let live: string | null
  try {
    live = await readBack('after the swap')
  } catch (readError) {
    const rwhy = readError instanceof Error ? readError.message : String(readError)
    throw new Error(`[schema-bootstrap] ${name}: the swap ${how} and its outcome could not be read back (${rwhy}) — the view may be ABSENT; check system.tables, recreate it from the schema if so, then run its backfill for rows since ${from}: ${backfill}`)
  }
  if (live != null && live.includes(marker)) {
    if (!settled) {
      throw new Error(`[schema-bootstrap] ${name}: the swap ${how} and the NEW definition reads back live, but the view's state is UNKNOWN: the swap's statements (${unsettledIds}) were still in system.processes after the wait, so either may still change it — no success is claimed and NO catch-up was run; wait until those query_ids leave system.processes, check system.tables (recreate the view from the schema if it is absent), then run its backfill for rows since ${from}: ${backfill}`)
    }
    if (cause != null) console.warn(`[schema-bootstrap] ${name}: the swap reported an error (${why}) but the new definition is live and its statements have settled`)
    let to: string
    try {
      to = await readClock()
    } catch (clockError) {
      throw new Error(`[schema-bootstrap] ${name}: the NEW definition is live, but the end of its swap window could not be read (${clockError instanceof Error ? clockError.message : String(clockError)}), so its catch-up was NOT run; run its backfill for rows since ${from}: ${backfill}`)
    }
    const caught = await runCatchUp(client, name, upgrade, { from, to }, attempts, delayMs, sleep)
    if ('error' in caught) {
      throw new Error(`[schema-bootstrap] ${name}: the NEW definition is live, but its catch-up for rows inserted between ${from} and ${to} (server clock) failed (${caught.error}); those rows reached no view — run its backfill for that window: ${backfill}`)
    }
    return 2
  }
  if (live != null) {
    if (!settled) {
      throw new Error(`[schema-bootstrap] ${name}: the swap ${how} and its statements (${unsettledIds}) were still in system.processes after the wait — the OLD definition read back live but the DROP may still be executing; check system.tables, and if the view is gone recreate it and run its backfill for rows since ${from}: ${backfill}`)
    }
    throw new Error(`[schema-bootstrap] ${name}: the swap ${how} and the OLD definition is still live — the drop never ran, so no rows were missed; nothing to backfill`)
  }
  // Absent — but only a SETTLED absence may be restored. A DROP or CREATE still in
  // system.processes after the wait can land at any moment: the pending CREATE would
  // collide with (or be shadowed by) the restore, and a pending DROP that completes
  // after the restore drops the view again, leaving it ABSENT behind a "restored"
  // report. So no restore is issued and no outcome is claimed: the state is UNKNOWN
  // until the named statements leave system.processes, and the operator re-runs then.
  if (!settled) {
    throw new Error(`[schema-bootstrap] ${name}: the swap ${how} and the view's state is UNKNOWN: it read back absent, but the swap's statements (${unsettledIds}) were still in system.processes after the wait, so either may still land — NO restore was issued; wait until those query_ids leave system.processes, check system.tables, then re-run the bootstrap (or recreate the view by hand if it is absent) and run its backfill for rows since ${from}: ${backfill}`)
  }
  // Absent: restore the captured definition. The restore's client error is no more
  // trustworthy than the swap's, so each attempt runs under its own query_id and, when its
  // client errored, is waited out of system.processes before its outcome is read back —
  // a CREATE still executing reads back as an absent view it is about to restore. The
  // restore is retried only while the view is absent AND the previous attempt has
  // settled; one that never settles, or a state that cannot be read back, is reported as
  // UNKNOWN, never as ABSENT.
  let restoreError: unknown
  let restored: string | null = null
  let unsettledRestore: string | null = null
  let unread = false
  for (let attempt = 1; attempt <= attempts && restored == null; attempt++) {
    const restoreId = randomUUID()
    let restoreFailed = false
    try {
      await client.command({ query: oldCreate, query_id: restoreId })
      restoreError = undefined
    } catch (error) {
      restoreError = error
      restoreFailed = true
    }
    const restoreSettled = !restoreFailed || await statementsSettled(client, [restoreId], settleAttempts, delayMs, sleep)
    unread = false
    try {
      restored = await readBack('after the restore')
    } catch (readError) {
      restoreError = restoreError ?? readError
      unread = true
    }
    if (restored == null && !restoreSettled) { unsettledRestore = restoreId; break }
    if (restored == null && attempt < attempts) await sleep(delayMs * 2 ** (attempt - 1))
  }
  if (restored == null) {
    const rwhy = restoreError instanceof Error ? restoreError.message : restoreError == null ? 'the CREATE reported success but no view reads back' : String(restoreError)
    if (unsettledRestore != null) {
      throw new Error(`[schema-bootstrap] ${name}: the swap failed (${why}) and the view's state is UNKNOWN (restore may still be running): the restore (query_id ${unsettledRestore}) errored at the client (${rwhy}) and was still in system.processes after the wait; check system.tables — if the view is absent, recreate it by hand — then run its backfill for rows since ${from}: ${backfill}`)
    }
    if (unread) {
      throw new Error(`[schema-bootstrap] ${name}: the swap failed (${why}) and after the restore (${rwhy}) the view's state is UNKNOWN (it could not be read back); check system.tables — if the view is absent, recreate it by hand — then run its backfill for rows since ${from}: ${backfill}`)
    }
    throw new Error(`[schema-bootstrap] ${name}: the swap failed (${why}) AND restoring the old definition failed (${rwhy}) — the view is ABSENT and every row inserted since ${from} is missing from its table; recreate it by hand, then run its backfill: ${backfill}`)
  }
  // The final state, as read back: the captured definition, or — had something else
  // recreated it meanwhile — whatever is live now, named rather than assumed.
  const state = restored.includes(marker)
    ? 'the NEW definition is live after the restore (recreated concurrently)'
    : restored === oldCreate ? 'the old definition was restored' : `the old definition was restored (live definition differs from the captured text: ${restored.slice(0, 200)})`
  // A view is live again, so the gap is closed at its far end: the catch-up fills it
  // (the refresher fills the same rows by the same insert whichever definition is live).
  let to: string | null = null
  try { to = await readClock() } catch { /* named below */ }
  if (to == null) {
    throw new Error(`[schema-bootstrap] ${name}: the swap failed (${why}); ${state} — rows inserted from ${from} until the restore missed both views; the end of that window could not be read, so its catch-up was NOT run — run its backfill: ${backfill}`)
  }
  const caught = await runCatchUp(client, name, upgrade, { from, to }, attempts, delayMs, sleep)
  const gap = 'error' in caught
    ? `its catch-up FAILED (${caught.error}), so they need its backfill: ${backfill}`
    : `its catch-up filled them (${caught.summary})`
  throw new Error(`[schema-bootstrap] ${name}: the swap failed (${why}); ${state} — rows inserted between ${from} and ${to} (server clock) missed both views; ${gap}`)
}

/**
 * Gives a live view its schema definition's SELECT in place (MV_QUERY_UPGRADES). The
 * server applies the statement whole or not at all, so whatever it reports a complete
 * definition stays live and no row is missed; the outcome is read back rather than taken
 * from the client, and a view still on its old SELECT fails the bootstrap, which a
 * re-run tries again.
 */
export async function alterViewQuery(client: ClickHouseClient, name: string, newCreate: string, marker: string, options: Pick<SwapViewOptions, 'attempts' | 'delayMs' | 'sleep'> = {}): Promise<number> {
  const attempts = options.attempts ?? SWAP_VIEW_DEFAULTS.attempts
  const delayMs = options.delayMs ?? SWAP_VIEW_DEFAULTS.delayMs
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
  let cause: unknown
  try {
    await client.command({ query: `ALTER TABLE ${name} MODIFY QUERY ${viewQuery(newCreate)}` })
  } catch (error) {
    cause = error
  }
  const live = await withRetries(`reading ${name}'s live definition back`, attempts, delayMs, sleep, () => liveDefinition(client, name))
  if (live?.includes(marker)) return 1
  const why = cause == null ? 'the ALTER reported success' : cause instanceof Error ? cause.message : String(cause)
  throw new Error(`[schema-bootstrap] ${name}: its SELECT was not replaced (${why}); ${live == null ? 'the view is ABSENT' : 'the old definition is still live and no rows were missed'} — re-run the bootstrap`)
}

/**
 * Projections the schema files add to a table an existing database already holds rows
 * of. `ADD PROJECTION` covers new parts only; these are the ones worth building for the
 * parts already there, and `replaces` names the projection that goes once the new one
 * covers every part. Where a fold publishes the table from a `_staging` twin, both
 * declare the projection.
 */
export interface ProjectionUpgrade { table: string; projection: string; replaces?: string }
export const PROJECTION_UPGRADES: ReadonlyArray<ProjectionUpgrade> = [
  { table: 'price_data.account_trade_volume', projection: 'by_account' },
  { table: 'price_data.account_user_revenue_daily', projection: 'by_account_month_1024', replaces: 'by_account_month' },
]

async function partsLackingProjection(client: ClickHouseClient, u: ProjectionUpgrade): Promise<number> {
  const res = await client.query({
    query: `SELECT toString(count()) AS n FROM system.parts
            WHERE active AND rows > 0 AND concat(database, '.', table) = {qname:String} AND NOT has(projections, {projection:String})`,
    query_params: { qname: u.table, projection: u.projection }, format: 'JSONEachRow',
  })
  return Number((await res.json<{ n: string }>())[0]?.n ?? 0)
}

/**
 * Builds each PROJECTION_UPGRADES projection for the parts that lack it, then drops the
 * one it replaces. Idempotent, and a no-op once every part holds it. A read is right with
 * or without a projection, so a build that does not finish fails nothing: the old
 * projection stays and the next run carries on. A part can still lack it after a build,
 * when a fold published one written before the projection was added; the second round
 * covers that.
 *
 * The replaced projection leaves the staging twin first: REPLACE PARTITION accepts a
 * live table with a projection its twin lacks and refuses the reverse, so a fold
 * publishing at any point of this succeeds.
 */
export async function applyProjectionUpgrades(client: ClickHouseClient, upgrades: ReadonlyArray<ProjectionUpgrade> = PROJECTION_UPGRADES): Promise<number> {
  let statements = 0
  for (const u of upgrades) {
    let lacking = await partsLackingProjection(client, u)
    for (let round = 0; lacking > 0 && round < 2; round++) {
      console.log(`[schema-bootstrap] ${u.table}: building projection ${u.projection} for ${lacking} parts`)
      try {
        await client.command({ query: `ALTER TABLE ${u.table} MATERIALIZE PROJECTION ${u.projection}`, clickhouse_settings: { mutations_sync: '1' } })
        statements++
      } catch (error) {
        console.warn(`[schema-bootstrap] ${u.table}: building ${u.projection} reported ${error instanceof Error ? error.message : String(error)}`)
      }
      lacking = await partsLackingProjection(client, u)
    }
    if (lacking > 0) {
      console.warn(`[schema-bootstrap] ${u.table}: ${lacking} parts still lack ${u.projection}; reads stay correct and the next run builds the rest`)
      continue
    }
    if (!u.replaces) continue
    for (const table of [`${u.table}_staging`, u.table]) {
      // Only where it is declared: the server rewrites every part for a DROP PROJECTION,
      // IF EXISTS of an absent one included. The rewrite itself needs no waiting for.
      if (!(await liveDefinition(client, table))?.includes(`PROJECTION ${u.replaces} `)) continue
      await client.command({ query: `ALTER TABLE ${table} DROP PROJECTION IF EXISTS ${u.replaces}`, clickhouse_settings: { alter_sync: '0' } })
      statements++
    }
  }
  return statements
}

/** Every object the schema files declare, by qualified name. */
export function declaredObjects(statements: readonly string[]): string[] {
  const out: string[] = []
  for (const st of statements) {
    const m = /^(?:--[^\n]*\n\s*)*CREATE (?:TABLE|MATERIALIZED VIEW|VIEW) IF NOT EXISTS ([A-Za-z0-9_]+\.[A-Za-z0-9_]+)[\s(]/.exec(st)
    if (m) out.push(m[1])
  }
  return out
}

// The statement without its `--` comments (outside quoted text), so an apostrophe in a
// comment is not read as a quote.
function stripLineComments(sql: string): string {
  let out = ''
  let quote: string | null = null
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i]
    if (quote) {
      out += c
      if (c === '\\' && i + 1 < sql.length) out += sql[++i]
      else if (c === quote) quote = null
      continue
    }
    if (c === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i++
      out += '\n'
      continue
    }
    if (c === "'" || c === '"' || c === '`') quote = c
    out += c
  }
  return out
}

// The index of the parenthesis closing the one at `open`, skipping quoted text.
function closingParen(sql: string, open: number): number {
  let depth = 0
  let quote: string | null = null
  for (let i = open; i < sql.length; i++) {
    const c = sql[i]
    if (quote) {
      if (c === '\\') i++
      else if (c === quote) quote = null
      continue
    }
    if (c === "'" || c === '"' || c === '`') quote = c
    else if (c === '(') depth++
    else if (c === ')' && --depth === 0) return i
  }
  return -1
}

// Splits on the commas at parenthesis depth 0, outside quotes.
function topLevelItems(body: string): string[] {
  const out: string[] = []
  let depth = 0
  let quote: string | null = null
  let start = 0
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if (quote) {
      if (c === '\\') i++
      else if (c === quote) quote = null
      continue
    }
    if (c === "'" || c === '"' || c === '`') quote = c
    else if (c === '(') depth++
    else if (c === ')') depth--
    else if (c === ',' && depth === 0) { out.push(body.slice(start, i)); start = i + 1 }
  }
  out.push(body.slice(start))
  return out.map(item => item.trim()).filter(Boolean)
}

// `name Type …modifiers` → [name, Type], the type read to the end of its balanced
// parentheses (`Nullable(String)`, `Array(Tuple(a UInt8, b String))`).
function columnDefinition(item: string): [string, string] | null {
  const m = /^(?:`([^`]+)`|([A-Za-z_][A-Za-z0-9_]*))\s+/.exec(item)
  if (!m) return null
  const name = m[1] ?? m[2]
  if (!m[1] && /^(INDEX|PROJECTION|CONSTRAINT|PRIMARY)$/i.test(name)) return null
  const rest = item.slice(m[0].length)
  const head = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest)
  if (!head) return null
  let end = head[0].length
  if (rest[end] === '(') end = closingParen(rest, end) + 1
  return [name, rest.slice(0, end)]
}

/** A column type compared as text with all whitespace removed, as system.columns spells it either way. */
export function normalizeColumnType(type: string): string {
  return type.replace(/\s+/g, '')
}

/**
 * Every column the schema files declare per table, with its type: the CREATE TABLE
 * column lists plus every `ALTER TABLE … ADD COLUMN`. Views are not included — a view's
 * columns are its SELECT's, not a declaration a migration could miss.
 */
export function declaredColumns(statements: readonly string[]): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>()
  const columnsOf = (table: string) => out.get(table) ?? out.set(table, new Map()).get(table)!
  for (const raw of statements) {
    const st = stripLineComments(raw).trim()
    const create = /^CREATE TABLE IF NOT EXISTS ([A-Za-z0-9_]+\.[A-Za-z0-9_]+)\s*\(/.exec(st)
    if (create) {
      const open = create[0].length - 1
      const close = closingParen(st, open)
      if (close < 0) continue
      const columns = columnsOf(create[1])
      for (const item of topLevelItems(st.slice(open + 1, close))) {
        const def = columnDefinition(item)
        if (def) columns.set(def[0], def[1])
      }
      continue
    }
    const alter = /^ALTER TABLE ([A-Za-z0-9_]+\.[A-Za-z0-9_]+)\s+ADD COLUMN(?:\s+IF NOT EXISTS)?\s+([\s\S]*)$/.exec(st)
    if (alter) {
      const def = columnDefinition(alter[2].trim())
      if (def) columnsOf(alter[1]).set(def[0], def[1])
    }
  }
  return out
}

/** Declared columns the live table lacks or holds under another type (empty = in agreement). */
export function columnProblems(declared: ReadonlyMap<string, ReadonlyMap<string, string>>, live: ReadonlyMap<string, ReadonlyMap<string, string>>): string[] {
  const problems: string[] = []
  for (const [table, columns] of declared) {
    const liveColumns = live.get(table)
    if (!liveColumns) continue // the table itself is reported missing
    for (const [column, type] of columns) {
      const liveType = liveColumns.get(column)
      if (liveType == null) problems.push(`missing column: ${table}.${column} ${type}`)
      else if (normalizeColumnType(liveType) !== normalizeColumnType(type)) problems.push(`column type differs: ${table}.${column} is ${liveType}, declared ${type}`)
    }
  }
  return problems
}

/**
 * Checks a database against the schema files without changing it: every declared
 * table and view exists, every declared table column exists with its declared type
 * (system.columns — a missed ADD COLUMN fails here), every MV_UPGRADES and
 * MV_QUERY_UPGRADES view carries its marker, and no data upgrade has a missing range. Returns the problems (empty = valid).
 */
export async function validateSchema(client: ClickHouseClient, schemaDir = DEFAULT_SCHEMA_DIRECTORY, options: DataUpgradeCheckOptions = {}): Promise<string[]> {
  const statements: string[] = []
  for (const fileName of selectSchemaFiles(await readdir(schemaDir))) {
    statements.push(...splitSqlStatements(await readFile(join(schemaDir, fileName), 'utf8')))
  }
  const declared = declaredObjects(statements)
  const res = await client.query({
    query: `SELECT concat(database, '.', name) AS qname, create_table_query AS q FROM system.tables WHERE concat(database, '.', name) IN {names:Array(String)}`,
    query_params: { names: declared }, format: 'JSONEachRow',
  })
  const live = new Map((await res.json<{ qname: string; q: string }>()).map(r => [r.qname, r.q]))
  const problems = declared.filter(name => !live.has(name)).map(name => `missing: ${name}`)
  const columns = declaredColumns(statements)
  const colRes = await client.query({
    query: `SELECT concat(database, '.', table) AS qname, name AS column, type FROM system.columns WHERE concat(database, '.', table) IN {names:Array(String)}`,
    query_params: { names: [...columns.keys()] }, format: 'JSONEachRow',
  })
  const liveColumns = new Map<string, Map<string, string>>()
  for (const r of await colRes.json<{ qname: string; column: string; type: string }>()) {
    (liveColumns.get(r.qname) ?? liveColumns.set(r.qname, new Map()).get(r.qname)!).set(r.column, r.type)
  }
  problems.push(...columnProblems(columns, liveColumns))
  const onRaw = declared.filter(name => live.has(name) && eventSourceOf(live.get(name)!) === 'raw' && eventSourceOf(createStatementFor(statements, name) ?? '') === 'active')
  if (onRaw.length) console.log(`[schema-bootstrap] ${onRaw.length} view(s) read raw_events rather than raw_events_active: the same rows for more work per insert; ops/move-event-views.sh moves them`)
  for (const name of [...mvUpgradePlan(live), ...mvQueryUpgradePlan(live)]) problems.push(`stale definition (upgrade marker absent): ${name}`)
  for (const { table, missing } of await dataUpgradeState(client, options)) {
    if (missing.length) problems.push(`data upgrade incomplete: ${table} lacks raw rows in blocks ${missing.map(r => `${r.from}..${r.to - 1}`).join(', ')}`)
  }
  return problems
}

interface ApplySchemaOptions {
  schemaDir?: string
  onFile?: (fileName: string) => void
}

// The workloads (032_workloads.sql) decide who gets the CPU first, never what a table holds.
const isWorkloadStatement = (statement: string): boolean => /^CREATE (?:OR REPLACE )?(?:RESOURCE|WORKLOAD)\b/.test(stripLineComments(statement).trim())

export async function applySchema(
  client: ClickHouseClient,
  options: ApplySchemaOptions = {},
): Promise<{ files: string[]; statements: number }> {
  const { schemaDir = DEFAULT_SCHEMA_DIRECTORY, onFile } = options
  const files = selectSchemaFiles(await readdir(schemaDir))
  let statements = 0
  const all: string[] = []
  for (const fileName of files) {
    onFile?.(fileName)
    const sql = await readFile(join(schemaDir, fileName), 'utf8')
    for (const query of splitSqlStatements(sql)) {
      try {
        await client.command({ query })
      } catch (error) {
        // Ingestion is correct without workloads, so a server that refuses one keeps its schema.
        if (!isWorkloadStatement(query) || !(error instanceof ClickHouseError)) throw error
        console.warn(`[schema-bootstrap] ${fileName}: the server refused a workload statement and runs without it: ${error.message}`)
        continue
      }
      all.push(query)
      statements++
    }
  }
  // Upgrades of existing deployments (MV_UPGRADES, MV_QUERY_UPGRADES): after every file, so a view
  // recreated here reads tables the files just created. The qualified name is
  // aliased `qname`, never `name`: ClickHouse substitutes a SELECT alias into WHERE,
  // so `AS name` would turn the filter into concat(database, '.', concat(…)) and
  // match nothing — silently planning no upgrade at all.
  const definitions = async (names: string[]) => {
    const res = await client.query({
      query: `SELECT concat(database, '.', name) AS qname, create_table_query AS q FROM system.tables WHERE concat(database, '.', name) IN {names:Array(String)}`,
      query_params: { names }, format: 'JSONEachRow',
    })
    return new Map((await res.json<{ qname: string; q: string }>()).map(r => [r.qname, r.q]))
  }
  const live = await definitions(MV_UPGRADES.map(u => u.name))
  for (const name of mvUpgradePlan(live)) {
    const create = createStatementFor(all, name)
    if (!create) throw new Error(`[schema-bootstrap] no CREATE statement for ${name} in the schema files`)
    const upgrade = MV_UPGRADES.find(u => u.name === name)!
    console.log(`[schema-bootstrap] upgrading ${name}: live definition predates the schema (its catch-up runs over the swap window)`)
    statements += await swapView(client, name, live.get(name)!, create, upgrade)
  }
  // Read after the swaps: a view recreated above is current already.
  const swapped = await definitions(MV_QUERY_UPGRADES.map(u => u.name))
  for (const name of mvQueryUpgradePlan(swapped)) {
    const create = createStatementFor(all, name)
    if (!create) throw new Error(`[schema-bootstrap] no CREATE statement for ${name} in the schema files`)
    console.log(`[schema-bootstrap] altering ${name} in place: live definition predates the schema`)
    statements += await alterViewQuery(client, name, onLiveEventSource(create, swapped.get(name)!), MV_QUERY_UPGRADES.find(u => u.name === name)!.marker)
  }
  statements += await applyProjectionUpgrades(client)
  // Data upgrades (DATA_UPGRADES): after the views exist, so the MV is already
  // catching new rows while the missing tail is replayed below it.
  statements += await applyDataUpgrades(client)
  return { files, statements }
}

// Resolves the schema directory for the CLI entrypoint: `SCHEMA_DIR` env var
// first (the compose service sets this to the read-only `/schema` mount),
// then a `--schema-dir=<path>` CLI arg, then `applySchema`'s own built-in
// relative default (undefined here defers to that default).
export function resolveSchemaDirArg(): string | undefined {
  const envDir = process.env.SCHEMA_DIR?.trim()
  if (envDir) return envDir
  const argPrefix = '--schema-dir='
  const argDir = process.argv.find(arg => arg.startsWith(argPrefix))?.slice(argPrefix.length).trim()
  return argDir || undefined
}

// One-shot CLI entrypoint for the `schema-bootstrap` compose service: applies
// every schema file to a fresh ClickHouse server (before `price_data` exists)
// and exits 0, or exits nonzero so `depends_on: service_completed_successfully`
// blocks `api`/`indexer`/`raw-live`/`ingestion-supervisor`/`derivations` on failure.
// `--apply` applies, then validates; `--validate` only validates (read-only). Either
// exits nonzero on a problem, which is what ops/deploy-api.sh gates its rollout on.
async function main(): Promise<void> {
  const client = createDefaultDatabaseClickHouseClient()
  try {
    if (process.argv.includes('--apply')) {
      const result = await applySchema(client, {
        schemaDir: resolveSchemaDirArg(),
        onFile: fileName => console.log('[schema-bootstrap] ' + fileName),
      })
      console.log(`[schema-bootstrap] applied ${result.files.length} file(s), ${result.statements} statement(s)`)
    }
    // After an apply the validation may record what it verified; `--validate` alone writes nothing.
    const problems = await validateSchema(client, resolveSchemaDirArg(), { record: process.argv.includes('--apply') })
    for (const p of problems) console.error(`[schema-bootstrap] INVALID ${p}`)
    if (problems.length) throw new Error(`${problems.length} schema problem(s)`)
    console.log('[schema-bootstrap] valid: every declared object exists, MV upgrades current, data upgrades complete')
  } finally {
    await client.close().catch(() => {})
  }
}

const isMainModule = import.meta.url === `file://${process.argv[1]}`
if (isMainModule && (process.argv.includes('--apply') || process.argv.includes('--validate'))) {
  main()
    .then(() => process.exit(0))
    .catch(error => {
      console.error('[schema-bootstrap] failed', error)
      process.exit(1)
    })
}

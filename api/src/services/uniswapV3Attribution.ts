import type { ClickHouseClient } from '../db/client.ts'
import { attributablePayerSql, TREASURY_H160 } from './revenueStreams.ts'

// Per-account attribution for the `uniswap_v3_fee` stream.
//
// Most eventful streams name their payer on the revenue row itself, because the fee
// and the payment are the same event. The pool's own protocol fee does too, now that
// it is booked where it accrues: one row per swap, carrying that swap's swapper, so
// it needs nothing from this module.
//
// A Gamma vault's fee share is the case that still does. Its positions earn across
// many swaps and one `Transfer` pays the Treasury, so the payer of that lump is
// never the account that triggered it — attributing it to the vault or the Treasury
// would name the protocol as its own customer. The payers are the swappers whose
// fees accrued it, which is what these two queries reconstruct — the same shape
// `asset_reserve` uses for its inter-mint window (services/borrowAttribution.ts).
//
// The split is exact by construction: `distributeUsd1e12` floors cumulatively and
// puts every remainder — including the whole amount of a realization whose window
// holds no indexed swap — on account '', so the per-account sum always equals the
// stream's own revenue_events total. A window that cannot be attributed degrades
// to unattributed revenue, never to a wrong payer.

/**
 * Every `uniswap_v3_fee` realization in `{partition}`, with the pool it belongs to
 * and the accrual window it closes.
 *
 * `prev_ts` is the previous realization on the same pool and asset, which is
 * routinely in an EARLIER month — so the walk covers every realization and only
 * then narrows to the partition being rebuilt. A first-ever realization opens its
 * window at the epoch, which is correct: the pool cannot have accrued anything
 * before its own first swap. `revenueTable` is the revenue_events table the
 * build reads.
 *
 * The treasury Transfer logs are read only at the realizations' own (block,
 * event) keys — a primary-key point read, where the unbounded scan of every
 * Transfer log the treasury ever received cost ~11 CPU-s per rebuilt month.
 */
export function uniswapV3RealizationsSql(revenueTable = 'price_data.revenue_events'): string {
  return `-- rev:v3-realizations
WITH pools AS (
  SELECT pool_address, token0, token1, fee FROM price_data.uniswap_v3_pools FINAL
),
-- A vault names no pool; it is the pool with the same pair and fee tier, which is
-- exactly how the factory keyed both of them.
vault_pools AS (
  SELECT v.vault_address AS vault, p.pool_address AS pool
  FROM price_data.uniswap_v3_vaults AS v FINAL
  INNER JOIN pools AS p ON p.token0 = v.token0 AND p.token1 = v.token1 AND p.fee = v.fee
),
-- The two kinds accrue on different clocks and must never share a window: a vault
-- pays out on each ZeroBurn (roughly hourly), while the pool's own protocol fee
-- accrues from the moment setFeeProtocol turned it on until someone collects. Each
-- vault is its own clock too, since two vaults on one pool pay independently.
-- Only the vault arm is a realization. A pool's own protocol fee is booked where
-- it ACCRUES, per swap and already naming its payer, so it needs no spreading —
-- and a CollectProtocol moves a balance that stream already recognised.
sources AS (
  SELECT l.block_height AS block_height, l.event_index AS event_index, vp.pool AS pool,
         concat('vault:', vp.vault) AS kind
  FROM price_data.raw_evm_logs AS l
  INNER JOIN vault_pools AS vp
    ON vp.vault = lower(JSONExtractString(l.decoded_args_json, 'from'))
  WHERE l.event_name = 'Transfer'
    AND (l.block_height, l.event_index) IN (
      SELECT block_height, event_index FROM ${revenueTable} WHERE stream = 'uniswap_v3_fee' AND dest = ''
    )
    AND lower(JSONExtractString(l.decoded_args_json, 'to')) = '${TREASURY_H160}'
),
realizations AS (
  SELECT r.block_height AS block_height, r.event_index AS event_index, r.leg_index AS leg_index,
         s.pool AS pool, s.kind AS kind, r.asset_id AS asset_id, r.block_timestamp AS ts,
         toString(r.amount_usd) AS usd, toYYYYMM(r.block_timestamp) AS p
  FROM ${revenueTable} AS r
  INNER JOIN sources AS s ON s.block_height = r.block_height AND s.event_index = r.event_index
  WHERE r.stream = 'uniswap_v3_fee'
),
-- Per DISTINCT timestamp, not per row: a Gamma rebalance collects both tokens and
-- pays the Treasury twice in the same block, and walking row by row would hand the
-- second payment a window of (prev, this] with prev == this — empty, so its whole
-- amount would degrade to unattributed. Measured before this: 23 of 94
-- realizations, carrying 90% of the stream. Payments that share a timestamp
-- accrued over the same period, so they share its window and each splits its own
-- amount over the same payers.
ts_windows AS (
  SELECT pool, asset_id, kind, ts,
         lagInFrame(ts, 1, toDateTime(0)) OVER (
           PARTITION BY pool, asset_id, kind ORDER BY ts
           ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS prev_ts
  FROM (SELECT DISTINCT pool, asset_id, kind, ts FROM realizations)
)
SELECT r.block_height AS block_height, r.event_index AS event_index, r.leg_index AS leg_index,
       r.pool AS pool, r.asset_id AS asset_id, r.usd AS usd,
       toString(r.ts) AS ts,
       toString(w.prev_ts) AS prev_ts
FROM realizations AS r
INNER JOIN ts_windows AS w
  ON w.pool = r.pool AND w.asset_id = r.asset_id AND w.kind = r.kind AND w.ts = r.ts
WHERE r.p = {partition:UInt32}
ORDER BY r.block_height, r.event_index, r.leg_index`
}

/** One accrual window of a pool's fees in one asset: (start, end], in unix seconds. */
export interface V3FeeWindow { pool: string; asset: number; start: number; end: number }

/**
 * What each account paid in gross swap fees over accrual windows — the weights a
 * realization is split by. One statement for every window asked
 * ({pools:Array(String)}, {assets:Array(UInt32)}, {starts:Array(UInt32)} and
 * {ends:Array(UInt32)} in unix seconds, parallel): the legs are read once, and a row
 * names its window by its 1-based position `w`.
 *
 * A window is half-open on the left (`>` prev, `<=` this) so two consecutive
 * realizations can never both claim the same swap.
 *
 * `pool_swap_legs` is a ReplacingMergeTree: a corrected v3 leg is inserted beside
 * the version it supersedes (the `uniswap_v3_legs` job writes only new or changed
 * legs), and a replayed range duplicates every venue's legs, so one leg can be
 * present several times until a merge collapses them. Deduplicating to the newest
 * row per leg identity BEFORE summing is what keeps a re-written swapper from being
 * weighted twice — a `FINAL` here would be correct too, but the explicit fold reads
 * as the deliberate choice it is and stays bounded to the pools' own key prefixes.
 */
export function uniswapV3FeePayersSql(): string {
  return `-- rev:v3-fee-payers
-- A pallet account is not a payer: a swap the Router or another pallet filled for
-- itself pays its fee with protocol money, and crediting it would list the
-- protocol among its own customers. The rule is the stream module's own
-- (attributablePayerSql), which covers the native \`modl…\` form as well as the
-- ETH-mapped one plus the placeholder swapper and the HSM executor — a local test
-- for just the mapped form would still have named a native pallet swapper. Such a
-- leg keeps its WEIGHT, because the fee was really paid; only the payer blanks.
WITH windows AS (
  SELECT tupleElement(t, 1) AS w, tupleElement(t, 2) AS pool, tupleElement(t, 3) AS asset,
         toDateTime(tupleElement(t, 4)) AS s, toDateTime(tupleElement(t, 5)) AS e
  FROM (SELECT arrayJoin(arrayZip(arrayEnumerate({pools:Array(String)}), {pools:Array(String)}, {assets:Array(UInt32)},
                                  {starts:Array(UInt32)}, {ends:Array(UInt32)})) AS t)
)
SELECT w, ${attributablePayerSql('payer')} AS account,
       toString(sum(amount)) AS weight
FROM (
  SELECT toUInt32(m.w) AS w, l.payer AS payer, l.amount AS amount
  FROM (
    SELECT pool_key, asset_id, any(block_timestamp) AS ts,
           argMax(swapper, ingested_at) AS payer,
           argMax(toUInt256OrZero(amount), ingested_at) AS amount
    FROM price_data.pool_swap_legs
    WHERE venue = 'uniswapv3'
      AND pool_key IN {pools:Array(String)}
      AND leg_kind = 'fee'
      AND asset_id IN {assets:Array(UInt32)}
      AND block_timestamp > toDateTime(arrayMin({starts:Array(UInt32)}))
      AND block_timestamp <= toDateTime(arrayMax({ends:Array(UInt32)}))
    GROUP BY pool_key, asset_id, block_height, event_index, leg_index
  ) AS l
  INNER JOIN windows AS m ON m.pool = l.pool_key AND m.asset = l.asset_id
  WHERE l.ts > m.s AND l.ts <= m.e
)
WHERE amount > 0
GROUP BY w, account
ORDER BY w, account`
}

/** Windows one statement carries: its parameters travel in the request line, which is bounded. */
export const V3_FEE_WINDOWS_PER_QUERY = 1_000

/** The gross fees each account paid over each window, per window in the order asked. */
export async function loadV3FeePayers(
  client: ClickHouseClient, windows: readonly V3FeeWindow[],
): Promise<Array<Array<{ account: string; weight: bigint }>>> {
  const out: Array<Array<{ account: string; weight: bigint }>> = windows.map(() => [])
  for (let from = 0; from < windows.length; from += V3_FEE_WINDOWS_PER_QUERY) {
    const part = windows.slice(from, from + V3_FEE_WINDOWS_PER_QUERY)
    const res = await client.query({
      query: uniswapV3FeePayersSql(),
      query_params: {
        pools: part.map(w => w.pool),
        assets: part.map(w => w.asset),
        starts: part.map(w => w.start),
        ends: part.map(w => w.end),
      },
      format: 'JSONEachRow',
    })
    for (const r of await res.json<{ w: number; account: string; weight: string }>()) {
      out[from + Number(r.w) - 1]!.push({ account: r.account, weight: BigInt(r.weight) })
    }
  }
  return out
}

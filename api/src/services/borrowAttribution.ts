// Per-account borrow-interest attribution for account_revenue — the borrow
// streams' account-grain truth.
//
// The core is Aave's own bookkeeping identity. A holder's debt balance is
// scaled × index / RAY, and every balance-changing event's principal flow is
// scaled_delta × index_at_event (the exact formulas the atoken_scaled_deltas
// MV applies — its declaration is in
// clickhouse/schema/003_materialized_views.sql). Interest accrued over a window
// [start, end) is therefore
//
//   interest = (scaled_end × idx1 − scaled_start × idx0) / RAY − Σ principal
//
// which needs no per-hour walk, and summed over holders telescopes to the
// reserve-level series (Σ scaled × Δindex) — the algebraic identity the
// conservation validation pins. USD is then split pro-rata over these planck
// weights against the stream's OWN revenue_events total (hollar_borrow's
// hourly rows; each MintedToTreasury's valued amount), cumulative-floor exact
// with the remainder on account = '' — so per-account USD sums equal the
// stream totals to the last 1e-12 USD by construction, whatever the weights.
//
// Known bounded imperfection, documented rather than hidden: the asset-10
// (USDT) debt token has a genuine pre-anchor log gap (~9.9% of its pre-B0
// total; every other debt token reconstructs to ≤0.01%), so pre-B0 windows
// skew that reserve's SHARES slightly. Conservation is unaffected.

import type { ClickHouseClient } from '../db/client.ts'
import { chTimestamp } from './clickhouseTime.ts'
import { excusedInterest, loadHollarDiscounts } from './hollarDiscount.ts'
import { attributablePayerSql, ethMappedAccountSql, HOLLAR_RESERVE_ADDRESS, internalPayerFlagSql } from './revenueStreams.ts'
import { ethMappedAccount } from './userRevenueStreams.ts'

/** Aave's RAY as the Int256 SQL literal (string form — never a float). */
const RAY_INT_SQL = "toInt256(toUInt256('1000000000000000000000000000'))"

/**
 * Per-account interest accrued on reserves' variable debt over windows
 * [starts[w], ends[w]) of reserves[w] ({reserves:Array(String)} lowercased reserve
 * addresses, {starts:Array(DateTime)}, {ends:Array(DateTime)}, parallel), as
 * (w, account, internal, interest) rows: w the window's 1-based position, account in
 * the ETH-mapped substrate form every attribution surface uses, interest in
 * reserve planck, clamped at zero (integer-division dust can round a hair
 * negative). A window's rows are the same whatever other windows are asked with it;
 * each source is read once for all of them.
 *
 * Sources, all replay-safe:
 *  * openings — the B0 anchor (only when the window starts after the anchor;
 *    earlier windows reconstruct from deltas alone, the measured-fidelity
 *    recipe) plus cumulative pre-window deltas from
 *    atoken_scaled_deltas_by_contract FINAL (ReplacingMergeTree — FINAL or the
 *    replayed range double-counts);
 *  * window deltas — same table, same FINAL;
 *  * principal flows — the raw Mint/Burn args (value/balanceIncrease exactly
 *    as the atoken_scaled_deltas MVs in
 *    clickhouse/schema/003_materialized_views.sql consume them: Mint.value
 *    includes balanceIncrease, Burn.value excludes it), deduplicated on the
 *    event identity;
 *  * indices — money_market_reserve_indices at the window bounds, argMax on
 *    (block, event, ingested_at).
 */
export function accountBorrowInterestSql(): string {
  return `-- rev:borrow-weights
WITH
windows AS (
  SELECT tupleElement(t, 1) AS w, tupleElement(t, 2) AS reserve, tupleElement(t, 3) AS s, tupleElement(t, 4) AS e
  FROM (SELECT arrayJoin(arrayZip(arrayEnumerate({reserves:Array(String)}), {reserves:Array(String)}, {starts:Array(DateTime)}, {ends:Array(DateTime)})) AS t)
),
b0 AS (SELECT max(anchor_block) AS b FROM price_data.atoken_scaled_anchor),
b0ts AS (
  SELECT max(block_timestamp) AS ts FROM price_data.blocks
  WHERE block_height <= (SELECT b FROM b0)
),
vdebts AS (
  SELECT DISTINCT lower(vdebt) AS contract, lower(pool_proxy) AS pool, lower(asset_address) AS reserve
  FROM price_data.atoken_reserve_map FINAL
  WHERE vdebt != '' AND lower(asset_address) IN {reserves:Array(String)}
),
spans AS (
  SELECT w.w AS w, v.contract AS contract, v.pool AS pool, v.reserve AS reserve, w.s AS s, w.e AS e,
         (SELECT ts FROM b0ts) < w.s AS anchored
  FROM windows AS w INNER JOIN vdebts AS v ON v.reserve = w.reserve
),
idx AS (
  SELECT m.w AS w, m.contract AS contract,
         argMaxIf(i.variable_borrow_index, (i.block_height, i.event_index, i.ingested_at), i.block_timestamp <= m.s) AS idx0,
         argMax(i.variable_borrow_index, (i.block_height, i.event_index, i.ingested_at)) AS idx1
  FROM price_data.money_market_reserve_indices AS i
  INNER JOIN spans AS m ON m.pool = i.pool_address AND m.reserve = i.reserve_address
  WHERE i.reserve_address IN {reserves:Array(String)} AND i.block_timestamp <= m.e
    AND i.block_timestamp <= arrayMax({ends:Array(DateTime)})
  GROUP BY m.w, m.contract
),
flows AS (
  SELECT contract, ts,
         lower(JSONExtractString(args, if(en = 'Mint', 'onBehalfOf', 'from'))) AS holder,
         if(en = 'Mint',
            toInt256(toUInt256OrZero(JSONExtractString(args, 'value'))) - toInt256(toUInt256OrZero(JSONExtractString(args, 'balanceIncrease'))),
            -(toInt256(toUInt256OrZero(JSONExtractString(args, 'value'))) + toInt256(toUInt256OrZero(JSONExtractString(args, 'balanceIncrease'))))) AS principal
  FROM (
    SELECT lower(contract_address) AS contract, block_height, event_index, any(block_timestamp) AS ts,
           any(event_name) AS en, argMax(decoded_args_json, ingested_at) AS args
    FROM price_data.raw_evm_logs
    WHERE event_name IN ('Mint', 'Burn')
      AND lower(contract_address) IN (SELECT contract FROM vdebts)
      AND block_timestamp >= arrayMin({starts:Array(DateTime)}) AND block_timestamp < arrayMax({ends:Array(DateTime)})
    GROUP BY contract, block_height, event_index
  )
),
per_holder AS (
  SELECT w, contract, holder, sum(s0) AS s0, sum(dw) AS dw, sum(pr) AS pr
  FROM (
    SELECT m.w AS w, d.contract_address AS contract, d.holder AS holder,
           if(d.block_timestamp < m.s, toInt256(d.scaled_delta), toInt256(0)) AS s0,
           if(d.block_timestamp < m.s, toInt256(0), toInt256(d.scaled_delta)) AS dw, toInt256(0) AS pr
    FROM (
      SELECT contract_address, holder, block_height, block_timestamp, scaled_delta
      FROM price_data.atoken_scaled_deltas_by_contract FINAL
      WHERE contract_address IN (SELECT contract FROM vdebts) AND block_timestamp < arrayMax({ends:Array(DateTime)})
    ) AS d
    INNER JOIN spans AS m ON m.contract = d.contract_address
    WHERE d.block_timestamp < m.e
      AND (d.block_timestamp >= m.s OR NOT m.anchored OR d.block_height > (SELECT b FROM b0))
    UNION ALL
    SELECT m.w AS w, m.contract AS contract, a.holder AS holder, a.scaled AS s0, toInt256(0) AS dw, toInt256(0) AS pr
    FROM (
      SELECT lower(contract_address) AS contract, lower(holder) AS holder, toInt256(scaled_balance) AS scaled
      FROM price_data.atoken_scaled_anchor AS a FINAL
      WHERE lower(a.contract_address) IN (SELECT contract FROM vdebts) AND a.holder != ''
    ) AS a
    INNER JOIN spans AS m ON m.contract = a.contract
    WHERE m.anchored
    UNION ALL
    SELECT m.w AS w, f.contract AS contract, f.holder AS holder, toInt256(0) AS s0, toInt256(0) AS dw, f.principal AS pr
    FROM flows AS f
    INNER JOIN spans AS m ON m.contract = f.contract
    WHERE f.ts >= m.s AND f.ts < m.e
  )
  GROUP BY w, contract, holder
)
-- Protocol-internal holders (pallet accounts acting through their truncated
-- H160, and the runtime executor) blank to the unattributed bucket through the
-- shared payer predicate, applied to the mapped account so this surface and the
-- revenue streams recognise exactly the same set: their weight still
-- participates, so conservation holds while no protocol actor lists among its
-- own payers. internal is read off the account BEFORE the blanking: the
-- Treasury pallet pays as a blank, and a split that cannot tell its weight from
-- an unknown payer's would count the protocol's own interest as earned.
SELECT toUInt32(w) AS w, ${attributablePayerSql('mapped')} AS account, ${internalPayerFlagSql('mapped')} AS internal, interest
FROM (
  SELECT p.w AS w, ${ethMappedAccountSql('holder')} AS mapped,
         toString(sum(greatest(
           intDiv((p.s0 + p.dw) * toInt256(i.idx1) - p.s0 * toInt256(i.idx0), ${RAY_INT_SQL}) - p.pr,
           toInt256(0))) AS total) AS interest
  FROM per_holder p
  INNER JOIN idx i ON i.w = p.w AND i.contract = p.contract
  GROUP BY p.w, holder
  HAVING total > 0
)
ORDER BY w, account`
}

/** One debt holder's part of a reserve's interest over a window. */
export interface BorrowWeight {
  /** Ready for attribution: '' where the holder is a protocol actor. */
  account: string
  /** The holder is one of the protocol's own accounts (INTERNAL_PAYER_TAGS). */
  internal: boolean
  weight: bigint
}

/** The borrow index of every debt token of a reserve at the window's bounds. */
function debtTokenIndexBoundsSql(): string {
  return `-- rev:borrow-weights:index-bounds
SELECT m.contract AS contract,
       toString(argMaxIf(i.variable_borrow_index, (i.block_height, i.event_index, i.ingested_at), i.block_timestamp <= {start:DateTime})) AS idx0,
       toString(argMax(i.variable_borrow_index, (i.block_height, i.event_index, i.ingested_at))) AS idx1
FROM price_data.money_market_reserve_indices i
INNER JOIN (
  SELECT DISTINCT lower(vdebt) AS contract, lower(pool_proxy) AS pool
  FROM price_data.atoken_reserve_map FINAL
  WHERE vdebt != '' AND lower(asset_address) = {reserve:String}
) m ON m.pool = i.pool_address
WHERE i.reserve_address = {reserve:String} AND i.block_timestamp <= {end:DateTime}
GROUP BY m.contract`
}

/** A reserve and the unix seconds [start, end) its debt accrued over. */
export interface BorrowWindow { reserve: string; start: number; end: number }

/**
 * What each holder's debt on a window's reserve accrued over it, per window in the
 * order asked: the weights every split of a borrow stream runs over. A HOLLAR
 * borrower on a discount is charged only part of the interest their debt accrues,
 * and the stream books only that part, so their weight is the part they pay
 * (hollarDiscount.ts).
 */
export async function loadWindowBorrowWeights(client: ClickHouseClient, windows: readonly BorrowWindow[]): Promise<BorrowWeight[][]> {
  if (!windows.length) return []
  const res = await client.query({
    query: accountBorrowInterestSql(),
    query_params: {
      reserves: windows.map(w => w.reserve),
      starts: windows.map(w => chTimestamp(w.start)),
      ends: windows.map(w => chTimestamp(w.end)),
    },
    format: 'JSONEachRow',
  })
  const out: BorrowWeight[][] = windows.map(() => [])
  for (const r of await res.json<{ w: number; account: string; internal: number; interest: string }>()) {
    out[Number(r.w) - 1]!.push({ account: r.account, internal: Number(r.internal) === 1, weight: BigInt(r.interest) })
  }
  for (const [i, w] of windows.entries()) {
    if (w.reserve === HOLLAR_RESERVE_ADDRESS && out[i]!.length) out[i] = await paidHollarWeights(client, w, out[i]!)
  }
  return out
}

/** A HOLLAR window's weights less the interest its discounted borrowers are excused. */
async function paidHollarWeights(client: ClickHouseClient, window: BorrowWindow, weights: BorrowWeight[]): Promise<BorrowWeight[]> {
  const folds = await loadHollarDiscounts(client, { seconds: window.end - 1 })
  if (!folds.length) return weights
  const boundsRes = await client.query({
    query: debtTokenIndexBoundsSql(),
    query_params: { reserve: window.reserve, start: chTimestamp(window.start), end: chTimestamp(window.end) },
    format: 'JSONEachRow',
  })
  const bounds = new Map((await boundsRes.json<{ contract: string; idx0: string; idx1: string }>()).map(r => [r.contract, r]))
  const excused = new Map<string, bigint>()
  for (const fold of folds) {
    const bound = bounds.get(fold.contract)
    if (!bound) continue
    const account = ethMappedAccount(fold.holder)
    excused.set(account, (excused.get(account) ?? 0n) + excusedInterest(fold, {
      start: window.start, end: window.end, startIndex: BigInt(bound.idx0), endIndex: BigInt(bound.idx1),
    }))
  }
  return weights.map(w => {
    const paid = w.weight - (excused.get(w.account.toLowerCase()) ?? 0n)
    return { ...w, weight: paid > 0n ? paid : 0n }
  })
}

/** loadWindowBorrowWeights of one window. */
export async function loadBorrowWeights(
  client: ClickHouseClient, reserve: string, startSeconds: number, endSeconds: number,
): Promise<BorrowWeight[]> {
  return (await loadWindowBorrowWeights(client, [{ reserve, start: startSeconds, end: endSeconds }]))[0]!
}

/**
 * The weights an EXTERNAL split runs over, per window. The internal payers' own
 * interest is already carved out of the stream's booked total (revenue_events), so
 * leaving their weight in would spread the total over too much debt: part of every
 * borrower's payment would land on the protocol's accounts. Dropping the weight
 * and the total together keeps the two sides equal.
 */
export async function externalWindowBorrowWeights(client: ClickHouseClient, windows: readonly BorrowWindow[]): Promise<BorrowWeight[][]> {
  return (await loadWindowBorrowWeights(client, windows)).map(weights => weights.filter(w => !w.internal))
}

/** externalWindowBorrowWeights of one window. */
export async function externalBorrowWeights(
  client: ClickHouseClient, reserve: string, startSeconds: number, endSeconds: number,
): Promise<BorrowWeight[]> {
  return (await externalWindowBorrowWeights(client, [{ reserve, start: startSeconds, end: endSeconds }]))[0]!
}

/**
 * Every MintedToTreasury at or below {end:DateTime}, deduplicated, with the
 * previous mint's timestamp on the same reserve (epoch for a reserve's first
 * mint, so its attribution window reaches back to the reserve's beginning).
 * The caller keeps the mints of the month it is rebuilding; the lookback rows
 * exist so that month's first mint knows its window start.
 */
export function assetReserveMintsSql(): string {
  return `-- rev:reserve-mints
SELECT reserve, block_height, event_index, toString(mint_ts) AS mint_ts, toString(prev_ts) AS prev_ts
FROM (
  SELECT reserve, block_height, event_index, mint_ts,
         lagInFrame(mint_ts, 1, toDateTime(0)) OVER (PARTITION BY reserve ORDER BY block_height, event_index
                                                     ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS prev_ts
  FROM (
    SELECT lower(any(ifNull(reserve_address, ''))) AS reserve, block_height, event_index,
           min(block_timestamp) AS mint_ts
    FROM price_data.raw_money_market_reserves
    WHERE event_name = 'MintedToTreasury' AND block_timestamp <= {end:DateTime}
    GROUP BY block_height, event_index
  )
)
ORDER BY block_height, event_index`
}

/**
 * How much of a lump the INTERNAL payers generated — the protocol's own share of
 * a reserve-level amount that names no payer, taken against the same weights the
 * attribution splits it by.
 *
 * Floored, so the internal side never rounds up into money external borrowers
 * generated: the external remainder carries the dust, exactly as
 * distributeUsd1e12 leaves it on the last share. Zero weight anywhere (no
 * borrowers, or none of them internal) is zero internal share, never the whole
 * lump.
 */
export function internalShareOf(gross: bigint, internalWeight: bigint, totalWeight: bigint): bigint {
  if (gross <= 0n || internalWeight <= 0n || totalWeight <= 0n) return 0n
  if (internalWeight >= totalWeight) return gross
  return (gross * internalWeight) / totalWeight
}

/**
 * Splits `total` (1e-12 USD) over `weights` exactly: cumulative floors, so the
 * shares sum to `total` to the last unit, with any weightless remainder (or
 * the whole total, when no weights exist) attributed to '' — never scaled
 * onto known payers and never dropped.
 */
export function distributeUsd1e12(
  total: bigint,
  weights: ReadonlyArray<{ account: string; weight: bigint }>,
): Map<string, bigint> {
  const out = new Map<string, bigint>()
  const add = (account: string, value: bigint): void => {
    if (value <= 0n) return
    out.set(account, (out.get(account) ?? 0n) + value)
  }
  if (total <= 0n) return out
  const positive = weights.filter(w => w.weight > 0n)
  const weightSum = positive.reduce((a, w) => a + w.weight, 0n)
  if (weightSum <= 0n) {
    add('', total)
    return out
  }
  let cumulative = 0n
  let assigned = 0n
  for (const { account, weight } of positive) {
    const before = (total * cumulative) / weightSum
    cumulative += weight
    const after = (total * cumulative) / weightSum
    add(account, after - before)
    assigned += after - before
  }
  // Cumulative floors always land exactly on total; anything else is a bug.
  if (assigned !== total) add('', total - assigned)
  return out
}

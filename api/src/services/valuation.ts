// Venue-neutral money and event-time valuation helpers shared by the public
// pool surfaces (services/poolVolumes.ts re-exports everything here so
// its consumers keep one import site) and the revenue read models
// (services/revenueStreams.ts). Moved out of the public tree because the
// public API is an import LEAF (api/tests/public/isolation.test.ts): shared
// code lives outside it and is allow-listed into it, never the reverse.
//
// The rules these helpers encode are the house valuation rules:
//  * USD is an integer count of 1e-12 USD end to end; the only float conversion
//    happens at a wire boundary, once.
//  * A flow is valued at the last 1h candle that had already CLOSED when it
//    happened (`interval_start + 1 HOUR <= block_timestamp`); the fill's own
//    hour is a future price and is never used.
//  * `pool_swap_legs` is ReplacingMergeTree — every reader collapses the leg
//    identity (the table's ORDER BY) BEFORE summing.

import { H2O_ASSET_ID, PRICE_ALIAS_ID, allExplorerAssets, priceAssetId } from './explorerAssets.ts'
import { JUICER_CUSTODY_CONTRACTS } from './juicer.ts'
import { BIL_CUSTODY_CONTRACTS } from './bil.ts'
import { BONDS_POT_ACCOUNT } from './bonds.ts'
import { oracleFillIds, oracleFillReserves, oracleFillRowsSql } from './oracleFill.ts'

/**
 * The Omnipool's own pallet account, `modl` + `omnipool` — the fee recipient that
 * means "the fee stayed in the pool", i.e. the liquidity providers' share.
 *
 * The Omnipool splits its asset fee across recipients and emits ONE FEE LEG PER
 * RECIPIENT, so who received a fee is a `fee_recipient` question and not a
 * `fee_dest` one: `fee_dest` only tells burned from routed-to-an-account. Measured
 * over the whole projection, the non-hub recipients are this account (5.01 M legs,
 * 2025-01-25 →), staking (2.34 M) and referrals (2.33 M) until 2026-06-22, and the
 * fee processor (336 k) that replaced both from 2026-06-22 — so roughly half of a
 * non-burned asset fee never reaches an LP.
 *
 * Legs before 2025-01-25 (2.26 M of them) carry an EMPTY recipient: the legacy
 * per-pallet projections have nothing to read. Surfaces that need the LP share
 * decide per surface how to treat that unknown, and say so where they do.
 */
export const OMNIPOOL_ACCOUNT = '0x6d6f646c6f6d6e69706f6f6c0000000000000000000000000000000000000000'

/**
 * A pool account's holding of its OWN hub asset is a balance, never a value:
 * shown as the amount it is, counted in no total.
 *
 * The Omnipool prices H2O off the assets it pools (TVL ÷ hub reserve), so the
 * hub reserve the pallet account holds, valued at that price, restates the
 * pooled assets the same total already counts — the two together state the pool
 * twice (measured live: a $25.3M account against a $12.7M TVL). The rule is
 * exactly (pool account, its hub asset): only the Omnipool has a hub asset, and
 * nobody else's H2O is excluded — an LP's hub leg, the treasury's H2O and a
 * wallet's H2O are claims on the pool, not the pool.
 *
 * Every surface that states the account's value applies it: the explorer's
 * balance rows (`AddressBalance.uncounted`), the account and tag values, the
 * value chart, the accounts directory, the hover cards, the public
 * `/v1/accounts/balances` and the Data API's balance totals.
 */
export const POOL_OWN_HUB_HOLDINGS: ReadonlyArray<{ account: string; assetId: number }> = [
  { account: OMNIPOOL_ACCOUNT, assetId: H2O_ASSET_ID },
]

export function isPoolOwnHubHolding(accountId: string, assetId: number): boolean {
  const account = accountId.toLowerCase()
  return POOL_OWN_HUB_HOLDINGS.some(holding => holding.account === account && holding.assetId === assetId)
}

/**
 * The same rule as a SQL predicate over a lowercase String account-id column and
 * a String asset-id column (the balance tables' types).
 */
export function poolOwnHubHoldingSql(accountExpr: string, assetExpr: string): string {
  return `(${POOL_OWN_HUB_HOLDINGS.map(holding => `(${accountExpr} = '${holding.account}' AND ${assetExpr} = '${holding.assetId}')`).join(' OR ')})`
}

/**
 * pallet-currencies' `ReserveAccount`, `modl` + `curreser`. For a currency bound to an
 * ERC-20 contract (HOLLAR, the money-market aTokens, …) `reserve_named` — an OTC order,
 * an intent, any named reserve — moves the real tokens from the owner to this account
 * and mints the owner an orml Tokens receipt for the same amount, reserved; unreserve
 * burns the receipt and moves the tokens back. So the account's ERC-20 balance and the
 * owners' Tokens balances of the asset are the SAME tokens: the pallet keeps
 * Σ receipts = the account's ERC-20 balance (a rebasing aToken's balance here also
 * accrues interest no receipt names). Every Tokens balance of a bound currency is such
 * a receipt. The owners keep them (their pages show them as `reserved`); the account
 * is custody (CUSTODY_ACCOUNT_IDS) and, in every supply and holder list, keeps only
 * its residual: currencyReserveResidual.
 */
export const CURRENCY_RESERVE_ACCOUNT = '0x6d6f646c63757272657365720000000000000000000000000000000000000000'
const CURRENCY_RESERVE_ETH_FORM = '0x45544800' + CURRENCY_RESERVE_ACCOUNT.slice(2, 42) + '0'.repeat(16)
export function isCurrencyReserveAccount(accountId: string): boolean {
  const account = accountId.toLowerCase()
  return account === CURRENCY_RESERVE_ACCOUNT || account === CURRENCY_RESERVE_ETH_FORM
}

/**
 * What the currency reserve holds of an asset beyond the receipts its owners hold:
 * pot − Σ receipts, never below zero. With it the holder rows of a bound currency
 * conserve the supply exactly —
 *   Σ_{a ≠ reserve} bal_a + Σ receipts + residual = Σ_a bal_a = totalSupply
 * whenever pot ≥ Σ receipts (the pallet's invariant; a lagging index can only state
 * fewer receipts, never more tokens).
 */
export function currencyReserveResidual(pot: bigint, receipts: bigint): bigint {
  return pot > receipts ? pot - receipts : 0n
}

/**
 * The SQL twin of currencyReserveResidual over the ERC-20 wallet pot: rows
 * (account_id, asset_id, bal UInt256) of `erc20_wallet_balances` for the assets
 * `assetPredicate` selects (a predicate on a bare `asset_id`), the currency reserve's
 * row reduced to its residual over the asset's receipts (every Tokens-side balance of
 * the asset, from the asset-first latest-balance projection). The one ERC-20 side of
 * every supply and holder union, so the reserved tokens count once, at their owners.
 */
export function erc20WalletPotSql(assetPredicate: string): string {
  // ifNull: an asset with no receipts finds no row in `r`, NULL under join_use_nulls.
  const receipts = 'ifNull(r.receipts, toUInt256(0))'
  return `SELECT e.account_id AS account_id, e.asset_id AS asset_id,
            if(e.account_id = '${CURRENCY_RESERVE_ACCOUNT}',
               if(e.bal > ${receipts}, toUInt256(e.bal - ${receipts}), toUInt256(0)), e.bal) AS bal
          FROM (
            SELECT account_id, asset_id, toUInt256OrZero(argMax(total, updated_at)) AS bal
            FROM price_data.erc20_wallet_balances
            WHERE ${assetPredicate}
            GROUP BY account_id, asset_id
          ) AS e
          LEFT JOIN (
            SELECT asset_id, sum(b) AS receipts FROM (
              SELECT asset_id, account_id, toUInt256OrZero(argMaxMerge(total_state)) AS b
              FROM price_data.asset_account_latest_balances
              WHERE asset_id IN (
                SELECT asset_id FROM price_data.erc20_wallet_balances
                WHERE account_id = '${CURRENCY_RESERVE_ACCOUNT}' AND ${assetPredicate})
              GROUP BY asset_id, account_id
            ) GROUP BY asset_id
          ) AS r ON r.asset_id = e.asset_id`
}

/**
 * A strategy's CUSTODY account holds what its share token's holders own: the Juicer
 * vault (Main's collateral, its synthetic and debt, the escrowed shares), the SubLoop
 * (the PRIME loop Main's debt funds) and the yield accounting (the funded earnings
 * fund) — JUICER_CUSTODY_CONTRACTS; the BIL vault (uBIL escrowed by open redemption
 * requests, HOLLAR reserved for settled claims, idle HOLLAR) and the Decentral pool it
 * invests in (the invested HOLLAR its borrower has not drawn) — BIL_CUSTODY_CONTRACTS.
 * Each share token (jETH, uBIL and BIL over it) is priced at what a share redeems for and
 * its beneficial balances are attributed to the holders (juicerBeneficialBalances,
 * bilBeneficialBalances), so every holding of these accounts, their money-market
 * positions included, is a balance and never a value: counting both would state the
 * strategy twice. The Bonds pallet pot (BONDS_POT_ACCOUNT) is one too: it holds the
 * underlying of every outstanding bond until it is redeemed, and the bond holders' bonds
 * — valued by the bond rule (bonds.ts) — are that claim. The currency reserve
 * (CURRENCY_RESERVE_ACCOUNT) is one too: it holds the reserved ERC-20-bound tokens whose
 * owners keep them as `reserved` receipts. Same surfaces and the same `uncounted`
 * mechanics as the hub rule above.
 */
export const CUSTODY_ACCOUNT_IDS: ReadonlySet<string> = new Set([
  ...[...JUICER_CUSTODY_CONTRACTS, ...BIL_CUSTODY_CONTRACTS].map(h => '0x45544800' + h.slice(2).toLowerCase() + '0'.repeat(16)),
  BONDS_POT_ACCOUNT,
  // Both forms: its Tokens and ERC-20 rows are keyed by the substrate id, its
  // money-market (aToken) positions by the ETH form of its first 20 bytes.
  CURRENCY_RESERVE_ACCOUNT,
  CURRENCY_RESERVE_ETH_FORM,
])
export function isCustodyAccount(accountId: string): boolean {
  return CUSTODY_ACCOUNT_IDS.has(accountId.toLowerCase())
}
/** The H160s the custody accounts' EVM-side (ERC-20) holdings are keyed by: an ETH-form account's own, a substrate account's first 20 bytes. */
export const CUSTODY_H160S: ReadonlySet<string> = new Set([...CUSTODY_ACCOUNT_IDS].map(a => a.startsWith('0x45544800') ? '0x' + a.slice(10, 50) : a.slice(0, 42)))
export function isCustodyH160(h160: string): boolean {
  return CUSTODY_H160S.has(h160.toLowerCase())
}
export function custodyAccountSql(accountExpr: string): string {
  return `(lower(${accountExpr}) IN (${[...CUSTODY_ACCOUNT_IDS].map(a => `'${a}'`).join(', ')}))`
}
/** Either rule: a holding no value counts (the pool's own hub reserve, a custody account's). */
export function isUncountedHolding(accountId: string, assetId: number): boolean {
  return isPoolOwnHubHolding(accountId, assetId) || isCustodyAccount(accountId)
}
export function uncountedHoldingSql(accountExpr: string, assetExpr: string): string {
  return `(${poolOwnHubHoldingSql(accountExpr, assetExpr)} OR ${custodyAccountSql(accountExpr)})`
}

/**
 * THE price staleness rule, one bound for every surface that values an amount at a
 * price — an event at its hourly close or pre-trade tick, a bucket of a history at its
 * candle, a balance at the current price. A price may value an amount only when it
 * became known no more than PRICE_LOOKBACK_DAYS before the moment valued (the event,
 * the bucket's end, now). Past that the asset is UNPRICED there: its value is null —
 * never 0 standing in for one, and never the last known price carried on.
 *
 * It is the explorer's current-price rule (a feed with no tick in the last
 * PRICE_LOOKBACK_DAYS has no current price), so "unpriced now" and "unpriced at T"
 * mean the same thing. The price writer publishes every priced asset every hour — the
 * longest gap a live feed has had is 8 hours — so the bound only ever reaches a feed
 * that stopped: an asset whose liquidity the writer no longer prices.
 */
export const PRICE_LOOKBACK_DAYS = 7
export const PRICE_LOOKBACK_SEC = PRICE_LOOKBACK_DAYS * 86_400

/**
 * The staleness rule as a test: whether a price that became known at `priceSec` (a
 * candle's close time, a tick's block time; unix seconds) may value the moment `atSec`.
 * The age is counted from the start of `atSec`'s hour — the grain every valuation
 * caches its closes at — so the TypeScript valuers and the SQL twin
 * (explorerService freshCloseSql) agree on every row, the bound included.
 */
export function priceIsFresh(priceSec: number, atSec: number): boolean {
  return priceSec <= atSec && priceSec >= atSec - (((atSec % 3_600) + 3_600) % 3_600) - PRICE_LOOKBACK_SEC
}

/**
 * THE staleness rule in SQL, over a row ASOF-joined to a closes relation under `alias`
 * (columns `price_time`, `close`): the close it matched when that close became known
 * at most PRICE_LOOKBACK_DAYS before the start of the row's hour (`tsExpr`), else 0 —
 * "no close", exactly what an unmatched ASOF LEFT JOIN already yields, so every
 * consumer's unpriced branch (`close > 0`) takes it. Judged from the row's HOUR, the
 * grain priceIsFresh and the explorer's close cache use, so a SQL value and a
 * TypeScript one never disagree at the bound. Every read of a matched close goes
 * through this: the match alone has no age limit.
 */
export function freshCloseSql(alias: string, tsExpr: string): string {
  return `if(${alias}.price_time >= toStartOfHour(${tsExpr}) - INTERVAL ${PRICE_LOOKBACK_DAYS} DAY, ${alias}.close, toDecimal128(0, 12))`
}

// USD is carried as an integer count of 1e-12 USD — the exact scale of the
// Decimal(38,12) columns the queries return, so every sum and comparison below
// happens at full precision and no JavaScript float ever touches money. The
// single rounding to the wire's 2 decimals happens once, in renderUsd.
const USD_SCALE = 12
const USD_UNIT = 10n ** BigInt(USD_SCALE)

/**
 * How a value carrying more precision than the requested scale is reduced to it.
 * Named at every call site rather than defaulted per helper: the two answers
 * differ in the last published digit, and which one a surface is on is part of
 * its frozen wire.
 */
export type DecimalRounding = 'truncate' | 'half-up'

/**
 * A decimal string (or ClickHouse number) as an integer count of 10^-scale.
 *
 * The one parser: every fixed-point surface (USD at 1e-12, CoinGecko quantities
 * at 1e-18, percentages at 1e-4, candle closes) reads its decimals through this,
 * so a rounding rule cannot drift between two copies of the same three lines.
 * Empty is 0; anything that is not a decimal throws rather than reading as 0,
 * because a silent 0 is a published number.
 */
export function scaledDecimal(value: string | number | null | undefined, scale: number, rounding: DecimalRounding): bigint {
  const input = String(value ?? '').trim()
  if (!input) return 0n
  const match = /^(-?)(\d*)(?:\.(\d*))?$/.exec(input)
  if (!match) throw new RangeError(`not a decimal: ${input}`)
  const fraction = match[3] ?? ''
  const kept = fraction.slice(0, scale).padEnd(scale, '0')
  // The first dropped digit decides a half-up rounding; truncation ignores it.
  const next = rounding === 'half-up' ? fraction.charCodeAt(scale) : Number.NaN
  const magnitude = BigInt(`${match[2] || '0'}${kept}`) + (next >= 0x35 && next <= 0x39 ? 1n : 0n)
  return match[1] === '-' ? -magnitude : magnitude
}

/** A decimal string (or ClickHouse number) as an integer count of 10^-USD_SCALE. */
export function scaledUsd(value: string | number | null | undefined): bigint {
  return scaledDecimal(value, USD_SCALE, 'truncate')
}

/**
 * A raw on-chain integer amount as a decimal string in token units, trailing
 * fractional zeros dropped.
 *
 * BigInt throughout: an 18-decimal amount passes 2^64 routinely and the 25-digit
 * stableswap share issuances this renders are past a double's 2^53 of exact
 * integers, so any float step would silently round the value. The input must be
 * an integer — a value that already carries a decimal point has been through a
 * scale somewhere and is not a raw amount.
 */
export function formatUnits(raw: string, decimals: number): string {
  const input = (raw ?? '').trim()
  if (!input) return '0'
  if (!/^-?\d+$/.test(input)) throw new RangeError(`not a raw integer amount: ${raw}`)
  const negative = input.startsWith('-')
  const digits = negative ? input.slice(1) : input
  if (decimals <= 0) return `${negative && digits !== '0' ? '-' : ''}${BigInt(digits)}`
  const padded = digits.padStart(decimals + 1, '0')
  const whole = padded.slice(0, -decimals).replace(/^0+(?=\d)/, '')
  const fraction = padded.slice(-decimals).replace(/0+$/, '')
  const sign = negative && (whole !== '0' || fraction) ? '-' : ''
  return `${sign}${whole}${fraction ? `.${fraction}` : ''}`
}

/**
 * The wire form of a USD value: 2 decimals, rounded half-up (spec § Wire
 * conventions). Every `*Usd` field on the public surface carries this shape,
 * matching formatUsd in accountBalances.ts — the accounts and pool surfaces must
 * not publish the same kind of number in two different precisions.
 *
 * This is the ONLY rounding on the path: callers accumulate at the full 1e-12
 * scale and render once, so a sum of thousands of legs is not a sum of thousands
 * of already-rounded cents.
 */
export function renderUsd(scaled: bigint): string {
  const negative = scaled < 0n
  const magnitude = negative ? -scaled : scaled
  const cents = (magnitude * 100n + USD_UNIT / 2n) / USD_UNIT
  const whole = cents / 100n
  const fraction = (cents % 100n).toString().padStart(2, '0')
  return `${negative && cents > 0n ? '-' : ''}${whole}.${fraction}`
}

/** A Decimal(38,12) column as it goes on the wire. */
export function usdString(value: string | number | null | undefined): string {
  return renderUsd(scaledUsd(value))
}

/**
 * A routed trade's single-counted value: the larger of what entered and what left
 * across the route's boundary assets (spec § Semantics 2, the
 * `account_trade_volume` netting rule). The two sides differ by fees and
 * slippage, and a multi-hop route's intermediate assets have already cancelled in
 * the per-asset net, so taking the max counts the trade exactly once.
 *
 * It answers at the full 1e-12 scale, not as a wire string: the caller sums
 * hundreds of thousands of these, and rounding each one to cents first would move
 * the platform total by the accumulated rounding error.
 */
export function nettedTradeScaled(inUsd: string, outUsd: string): bigint {
  const a = scaledUsd(inUsd)
  const b = scaledUsd(outUsd)
  return a > b ? a : b
}

/** Decimal columns arrive quoted, so a 38-digit value never passes through a double. */
export const DECIMAL_STRINGS = { output_format_json_quote_decimals: 1 } as const

// ---------------------------------------------------------------------------
// SQL fragments
// ---------------------------------------------------------------------------

/** asset id → 10^decimals, the divisor that turns a raw amount into token units. */
export function amountUnitSql(expr: string): string {
  const assets = allExplorerAssets()
  const ids = assets.map(a => a.assetId)
  const units = assets.map(a => `'${10n ** BigInt(a.decimals)}'`)
  // 12 decimals is the chain's most common scale and the registry's own default
  // for an asset this snapshot has not seen yet.
  return `toDecimal256(transform(toUInt32(${expr}), [${ids.join(',') || '0'}], [${units.join(',') || "'1'"}], '${10n ** 12n}'), 0)`
}

/**
 * asset id → the id whose ohlc feed prices it. aTokens price through their
 * reserve asset and pool-share tokens through their main underlying: unlike
 * accountTradeVolume.ts, share tokens are aliased here too, because their own
 * feeds are all but empty (2-Pool-GDOT has six candles, from April 2025) while
 * they appear as trade legs thousands of times a day, and leaving them unaliased
 * reports those fills as zero volume.
 */
export function priceAliasSql(expr: string): string {
  const from = Object.keys(PRICE_ALIAS_ID).map(Number).filter(id => priceAssetId(id) !== id)
  const to = from.map(id => priceAssetId(id))
  if (!from.length) return `toUInt32(${expr})`
  return `transform(toUInt32(${expr}), [${from.join(',')}], [${to.join(',')}], toUInt32(${expr}))`
}

/** Every asset id that can carry or supply a price, for the price join's key filter. */
function priceIdUniverse(): string {
  const ids = new Set<number>()
  for (const a of allExplorerAssets()) { ids.add(a.assetId); ids.add(priceAssetId(a.assetId)) }
  return [...ids].join(',') || '0'
}

/**
 * A fingerprint of everything the registry contributes to valuing a leg of the
 * asset `assetExpr` (a UInt32 SQL expression): its decimal unit (amountUnitSql),
 * the id whose feed prices it (priceAliasSql) and whether that id is in the
 * price join's universe (priceIdUniverse) — the three registry inputs
 * pricedCteSql bakes into a leg's USD. A read model that stores event-time USD
 * XORs it over a bucket's asset set, keeps that per row and recomputes a bucket
 * whose stored value no longer matches, so a registry change re-values exactly
 * the buckets whose legs it touches. Any new registry input to pricedCteSql
 * belongs here too.
 */
export function valuationRegistryFingerprintSql(assetExpr: string): string {
  // The oracle fill's membership (oracleFill.ts) is a valuation input too: an asset
  // entering or leaving it re-values exactly the buckets holding it. XOR-ed in only for
  // a member, so every other asset's fingerprint is exactly what it was without it.
  const fill = oracleFillIds()
  const base = `cityHash64(${assetExpr}, ${amountUnitSql(assetExpr)}, ${priceAliasSql(assetExpr)},
           has([${priceIdUniverse()}], ${priceAliasSql(assetExpr)}))`
  return fill.length
    ? `bitXor(${base}, if(has([${fill.join(',')}], ${priceAliasSql(assetExpr)}), cityHash64('oracle-fill', ${priceAliasSql(assetExpr)}), toUInt64(0)))`
    : base
}

/**
 * The rolling window every anchored surface reads: the last {hours} before the
 * anchor, half-open at the bottom so consecutive windows cannot both claim a
 * boundary block. The DefiLlama backfill passes an explicit calendar range
 * instead (see `public/services/defillama.ts`), which is why the predicate is a
 * parameter of the two CTE builders rather than baked into them.
 */
export const ANCHORED_LEG_WINDOW = `block_timestamp > {anchor:DateTime} - INTERVAL {hours:UInt32} HOUR
      AND block_timestamp <= {anchor:DateTime}`

/** The candle window that covers ANCHORED_LEG_WINDOW plus the staleness bound before its first hour. */
export const ANCHORED_PRICE_WINDOW = `interval_start > {anchor:DateTime} - INTERVAL {hours:UInt32} HOUR - INTERVAL ${PRICE_LOOKBACK_DAYS} DAY - INTERVAL 2 HOUR
        AND interval_start <= {anchor:DateTime}`

/**
 * The closed 1h closes available inside the window, keyed by the hour they became
 * usable (`interval_start + 1 HOUR`), so an ASOF join on `price_time <=
 * block_timestamp` picks the newest price that already existed at the fill — and,
 * where no venue prices a primary-market reserve, the market's oracle (oracleFill.ts),
 * keyed by the moment each change was observed. Read the matched close through
 * freshCloseSql: the match alone has no age limit.
 */
export function priceSourceSql(windowPredicate: string = ANCHORED_PRICE_WINDOW): string {
  const fill = oracleFillReserves()
  return `(
      SELECT asset_id, interval_start + INTERVAL 1 HOUR AS price_time, argMaxMerge(close_state) AS close
      FROM price_data.ohlc_1h
      WHERE asset_id IN (${priceIdUniverse()})
        AND ${windowPredicate}
      GROUP BY asset_id, interval_start${fill.length ? `
      UNION ALL
      SELECT asset_id, t AS price_time, close
      FROM (SELECT asset_id, t, close, toStartOfHour(t) AS interval_start FROM ${oracleFillRowsSql(fill)})
      WHERE asset_id IN (${priceIdUniverse()})
        AND ${windowPredicate}` : ''}
    )`
}

/**
 * The window's legs, one row per leg identity. The GROUP BY is the destination
 * table's ORDER BY: the replacement key of a ReplacingMergeTree, collapsed here so
 * a replayed range cannot contribute a leg twice.
 *
 * `extraColumns` widens the projection for a consumer that needs a column this
 * base set does not carry (`swapper` and `extrinsic_index` for the DexScreener
 * feed, `fee_recipient` for the LP fee APR). Each is folded with the same
 * argMax(…, ingested_at) as the rest, so widening the read never means restating
 * the deduplication.
 */
export function legsCteSql(venuePredicate: string, timePredicate: string = ANCHORED_LEG_WINDOW, extraColumns: string[] = []): string {
  const extra = extraColumns.map(column => `\n           argMax(${column}, ingested_at) AS ${column},`).join('')
  return `legs AS (
    SELECT venue, pool_key, block_height, event_index, leg_kind,${extra}
           argMax(asset_id, ingested_at) AS asset_id,
           argMax(amount, ingested_at) AS amount,
           argMax(fee_dest, ingested_at) AS fee_dest,
           argMax(op_key, ingested_at) AS op_key,
           min(block_timestamp) AS block_time
    FROM price_data.pool_swap_legs
    WHERE ${venuePredicate}
      AND ${timePredicate}
    GROUP BY venue, pool_key, block_height, event_index, leg_kind, leg_index
  )`
}

/**
 * A leg's event-time USD value: `amount × close ÷ 10^decimals`, at the 1e-12
 * scale, with 0 standing in for an asset that had no fresh close (freshCloseSql).
 *
 * The plain decimal OPERATORS, not `multiplyDecimal`/`divideDecimal`. The two
 * forms are the same integer arithmetic — `Decimal256(0) * Decimal256(12)` is a
 * `Decimal256(12)` by scale addition, so the product is exact and never rounded,
 * and dividing it by a `Decimal256(0)` keeps the dividend's scale and truncates
 * toward zero exactly as `divideDecimal(…, 12)` does — but the adaptive-scale
 * functions are a per-row code path where the operators are vectorised, and on
 * this expression that is the difference between 42 and 2.9 CPU-seconds per
 * 2.7 M legs (MEASURED; the 30-day netted-volume query went 48.7 → 9.0).
 *
 * The equality is not an argument, it is a measurement: over 12.2 M legs spanning
 * 2023-01 to the live head, the two forms produced the same Decimal(76,12) type
 * and bit-identical per-leg values (0 mismatches, identical `sum` and identical
 * `sum(cityHash64(toString(usd)))`). Any change here must be re-proved the same
 * way — this value is the input to every published volume, fee and APR figure.
 */
export function pricedCteSql(extraColumns: string[] = [], priceSource: string = priceSourceSql()): string {
  const extra = extraColumns.length ? `${extraColumns.map(c => `l.${c} AS ${c}`).join(', ')}, ` : ''
  return `priced AS (
    SELECT ${extra}l.block_height AS block_height, l.event_index AS event_index, l.leg_kind AS leg_kind,
           l.asset_id AS asset_id,
           toDecimal256(l.amount, 0) * toDecimal256(${freshCloseSql('p', 'l.block_time')}, 12) / ${amountUnitSql('l.asset_id')} AS usd
    FROM legs l
    ASOF LEFT JOIN ${priceSource} p
      ON p.asset_id = ${priceAliasSql('l.asset_id')} AND p.price_time <= l.block_time
  )`
}

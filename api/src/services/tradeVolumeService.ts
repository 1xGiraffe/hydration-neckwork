import type { ClickHouseClient } from '../db/client.ts'
import type { OmniwatchCandleSummary, OmniwatchTrader } from '../types.ts'
import { accountIcon, ensureSnakewatchEmojiSourceLoaded, polkadotAddress, shortAccount } from './omniwatchIdentity.ts'
import { normalizeAddress } from './addressIdentity.ts'
import { toClickHouseDateTime, type OHLCVInterval } from './ohlcvService.ts'

const INTERVAL_BUCKET: Record<OHLCVInterval, string> = {
  '5min':  'toStartOfFiveMinute(b.block_timestamp)',
  '15min': 'toStartOfInterval(b.block_timestamp, INTERVAL 15 MINUTE)',
  '30min': 'toStartOfInterval(b.block_timestamp, INTERVAL 30 MINUTE)',
  '1h':    'toStartOfHour(b.block_timestamp)',
  '4h':    'toStartOfInterval(b.block_timestamp, INTERVAL 4 HOUR)',
  '1d':    'toStartOfDay(b.block_timestamp)',
  '1w':    'toStartOfWeek(b.block_timestamp, 1)',
  '1M':    'toStartOfMonth(b.block_timestamp)',
}

/**
 * Per-account volume sums, plus the same sums restricted to the PRINCIPAL side.
 *
 * An OTC fill books both of its accounts — the taker with the trade's own legs and
 * the maker with them mirrored (see `counterparty` in src/db/schema.ts), because a
 * resting order that gets hit is a real trade for its owner. So an account's own
 * figures are the unrestricted sums, while anything summed ACROSS accounts has to
 * take the principal side only: the two rows of one fill describe the same tokens
 * from both ends, and adding them would report a candle's volume twice.
 *
 * Every row written before OTC fills were two-sided carries `counterparty = 0`, so
 * the restricted sums equal the plain ones over all of that history.
 */
const PER_ACCOUNT_VOLUME_SUMS_SQL = `
      sum(tv.usd_volume_buy) AS volume_buy,
      sum(tv.usd_volume_sell) AS volume_sell,
      sum(tv.usd_volume_buy) + sum(tv.usd_volume_sell) AS volume_total,
      sum(tv.usd_volume_buy) - sum(tv.usd_volume_sell) AS net_volume,
      sum(tv.trade_count) AS trade_count,
      sum(tv.native_volume_buy) AS native_volume_buy,
      sum(tv.native_volume_sell) AS native_volume_sell,
      sum(tv.native_volume_buy) + sum(tv.native_volume_sell) AS native_volume_total,
      sum(tv.native_volume_buy) - sum(tv.native_volume_sell) AS native_net_volume,
      sumIf(tv.usd_volume_buy, tv.counterparty = 0) AS principal_volume_buy,
      sumIf(tv.usd_volume_sell, tv.counterparty = 0) AS principal_volume_sell,
      sumIf(tv.trade_count, tv.counterparty = 0) AS principal_trade_count,
      sumIf(tv.native_volume_buy, tv.counterparty = 0) AS principal_native_volume_buy,
      sumIf(tv.native_volume_sell, tv.counterparty = 0) AS principal_native_volume_sell`

/** The cross-account totals, over the per-account rows the SQL above produces. */
const CROSS_ACCOUNT_TOTALS_SQL = `
            toString(count()) AS account_count,
            toString(sum(principal_trade_count)) AS trade_count,
            toString(sum(principal_volume_buy)) AS volume_buy,
            toString(sum(principal_volume_sell)) AS volume_sell,
            toString(sum(principal_volume_buy) + sum(principal_volume_sell)) AS volume_total,
            toString(sum(principal_volume_buy) - sum(principal_volume_sell)) AS net_volume`

const INTERVAL_SECONDS: Record<OHLCVInterval, number> = {
  '5min': 300,
  '15min': 900,
  '30min': 1800,
  '1h': 3600,
  '4h': 14400,
  '1d': 86400,
  '1w': 604800,
  '1M': 2592000,
}

interface SummaryRow {
  interval_start: string
  account: string
  account_count: string
  total_trade_count: string
  total_volume_buy: string
  total_volume_sell: string
  total_volume_total: string
  total_net_volume: string
  total_native_net_volume: string
  trade_count: string
  volume_buy: string
  volume_sell: string
  volume_total: string
  net_volume: string
  native_volume_buy: string
  native_volume_sell: string
  native_volume_total: string
  native_net_volume: string
}

interface DetailRow {
  account: string
  volume_buy: string
  volume_sell: string
  volume_total: string
  net_volume: string
  trade_count: string
  native_volume_buy: string
  native_volume_sell: string
  native_volume_total: string
  native_net_volume: string
}

export interface TradeVolumeDetails {
  accounts: OmniwatchTrader[]
  accountCount: number
  tradeCount: number
  volumeBuy: number
  volumeSell: number
  volumeTotal: number
  netVolume: number
  // Candle totals in the base asset's raw integer units (exact decimal strings).
  nativeVolumeBuy: string
  nativeVolumeSell: string
  nativeVolumeTotal: string
  nativeNetVolume: string
  /**
   * The candle's OWN volume over the same window: the asset's price rows, which
   * the candles aggregate (USD) and which carry the native amounts the candles do
   * not. It is POOL volume; the per-account figures above are what each account
   * traded. The two differ by design (src/blocks/icePotSettlement.ts): volume no
   * account is booked for — a hop of an ICE route that could not be attributed to
   * one intent (one that mixed several owners' funds, say), the fee processor's conversions — is in the candle
   * and in no account,
   * and the part of an ICE intent matched peer-to-peer against another, never
   * touching a pool, is in its owner's figures and in no candle. Readers state the
   * difference (candle minus the accounts' principal sum) rather than hide it.
   */
  candleVolumeBuy: number
  candleVolumeSell: number
  candleVolumeTotal: number
  candleNativeVolumeBuy: string
  candleNativeVolumeSell: string
  candleNativeVolumeTotal: string
  limit: number
  offset: number
  hasMore: boolean
  nextOffset: number | null
}

interface CandleTotalsRow {
  volume_buy: string
  volume_sell: string
  native_volume_buy: string
  native_volume_sell: string
}

interface DetailTotalsRow {
  account_count: string
  trade_count: string
  volume_buy: string
  volume_sell: string
  volume_total: string
  net_volume: string
  native_volume_buy: string
  native_volume_sell: string
  native_volume_total: string
  native_net_volume: string
}

function isMissingTradeVolumeTable(error: unknown): boolean {
  return error instanceof Error && error.message.includes('trade_volume_by_account')
}

function toUnixSeconds(clickhouseDateTime: string): number {
  return Math.floor(new Date(`${clickhouseDateTime.replace(' ', 'T')}Z`).getTime() / 1000)
}

function parseNumber(value: string | number | null | undefined): number {
  return Number(value) || 0
}

// Raw-unit amounts stay strings end to end: a 38-digit integer loses its tail
// as a JavaScript number, so the queries stringify them and we only validate.
function parseRawAmount(value: string | number | null | undefined): string {
  const text = String(value ?? '')
  return /^-?\d+$/.test(text) ? text : '0'
}

// The explorer's account notation, for the one identity preis renders: an EVM
// account shows its H160, everything else its Polkadot SS58 (`accountRef`). The
// stored id is an AccountId32 either way, so encoding it unconditionally would
// give an unbound EVM trader an SS58 nobody else ever shows it under — a
// different last-three code on the chart marker than on its own explorer pill,
// and one the explorer's suffix search cannot find. `normalizeAddress` also
// folds the module/sovereign ETH-prefixed truncations back to the real
// substrate account, as the pill does.
function displayAddress(account: string): string {
  const n = normalizeAddress(account)
  return n?.evmAddress ?? n?.ss58Polkadot ?? polkadotAddress(account)
}

function toTrader(row: {
  account: string
  volume_buy: string
  volume_sell: string
  volume_total: string
  net_volume: string
  trade_count: string
  native_volume_buy: string
  native_volume_sell: string
  native_volume_total: string
  native_net_volume: string
}): OmniwatchTrader {
  const address = displayAddress(row.account)
  const icon = accountIcon(row.account)
  return {
    account: address,
    shortAccount: shortAccount(address),
    emoji: icon.emoji,
    ...(icon.emojiName ? { emojiName: icon.emojiName } : {}),
    ...(icon.emojiUrl ? { emojiUrl: icon.emojiUrl } : {}),
    volumeBuy: parseNumber(row.volume_buy),
    volumeSell: parseNumber(row.volume_sell),
    volumeTotal: parseNumber(row.volume_total),
    netVolume: parseNumber(row.net_volume),
    tradeCount: Number(row.trade_count) || 0,
    nativeVolumeBuy: parseRawAmount(row.native_volume_buy),
    nativeVolumeSell: parseRawAmount(row.native_volume_sell),
    nativeVolumeTotal: parseRawAmount(row.native_volume_total),
    nativeNetVolume: parseRawAmount(row.native_net_volume),
  }
}

export async function queryTradeVolumeSummaries(
  client: ClickHouseClient,
  options: { assetId: number; startTime: Date; endTime: Date; interval: OHLCVInterval }
): Promise<Map<number, OmniwatchCandleSummary>> {
  const bucket = INTERVAL_BUCKET[options.interval]
  const startTime = toClickHouseDateTime(options.startTime)
  const endTime = toClickHouseDateTime(options.endTime)

  try {
    const emojiSourceReady = ensureSnakewatchEmojiSourceLoaded()
    const result = await client.query({
      query: `
        WITH
          (SELECT min(block_height) FROM price_data.blocks
            WHERE block_timestamp >= {start_time:DateTime}
              AND block_timestamp < {end_time:DateTime}) AS from_block,
          (SELECT max(block_height) FROM price_data.blocks
            WHERE block_timestamp >= {start_time:DateTime}
              AND block_timestamp < {end_time:DateTime}) AS to_block
        SELECT
          interval_start,
          tupleElement(top_trader, 1) AS account,
          toString(tupleElement(top_trader, 2)) AS volume_buy,
          toString(tupleElement(top_trader, 3)) AS volume_sell,
          toString(tupleElement(top_trader, 4)) AS volume_total,
          toString(tupleElement(top_trader, 5)) AS net_volume,
          toString(tupleElement(top_trader, 6)) AS trade_count,
          toString(tupleElement(top_trader, 7)) AS native_volume_buy,
          toString(tupleElement(top_trader, 8)) AS native_volume_sell,
          toString(tupleElement(top_trader, 9)) AS native_volume_total,
          toString(tupleElement(top_trader, 10)) AS native_net_volume,
          toString(account_count) AS account_count,
          toString(total_trade_count) AS total_trade_count,
          toString(total_volume_buy) AS total_volume_buy,
          toString(total_volume_sell) AS total_volume_sell,
          toString(total_volume_total) AS total_volume_total,
          toString(total_net_volume) AS total_net_volume,
          toString(total_native_net_volume) AS total_native_net_volume
        FROM (
          SELECT
            interval_start,
            argMax(tuple(account, volume_buy, volume_sell, volume_total, net_volume, trade_count, native_volume_buy, native_volume_sell, native_volume_total, native_net_volume), volume_total) AS top_trader,
            count() AS account_count,
            sum(principal_trade_count) AS total_trade_count,
            sum(principal_volume_buy) AS total_volume_buy,
            sum(principal_volume_sell) AS total_volume_sell,
            sum(principal_volume_buy) + sum(principal_volume_sell) AS total_volume_total,
            sum(principal_volume_buy) - sum(principal_volume_sell) AS total_net_volume,
            sum(principal_native_volume_buy) - sum(principal_native_volume_sell) AS total_native_net_volume
          FROM (
            SELECT
              ${bucket} AS interval_start,
              tv.account AS account,${PER_ACCOUNT_VOLUME_SUMS_SQL}
            FROM price_data.trade_volume_by_account AS tv
            INNER JOIN price_data.blocks b ON tv.block_height = b.block_height
            WHERE tv.asset_id = {asset_id:UInt32}
              AND tv.block_height BETWEEN from_block AND to_block
              AND b.block_timestamp >= {start_time:DateTime}
              AND b.block_timestamp < {end_time:DateTime}
            GROUP BY interval_start, tv.account
            -- The bucket straddling the window start holds only the trades after it,
            -- so its totals would depend on the request window. Candle rows drop that
            -- leading partial bucket; a summary must not outlive its candle.
            HAVING interval_start >= {start_time:DateTime}
          )
          GROUP BY interval_start
        )
        ORDER BY interval_start ASC
      `,
      query_params: {
        asset_id: options.assetId,
        start_time: startTime,
        end_time: endTime,
      },
      format: 'JSONEachRow',
    })

    const rows = await result.json<SummaryRow>()
    await emojiSourceReady
    const summaries = new Map<number, OmniwatchCandleSummary>()

    for (const row of rows) {
      const intervalStart = toUnixSeconds(row.interval_start)
      summaries.set(intervalStart, {
        topTrader: toTrader(row),
        accountCount: Number(row.account_count) || 0,
        tradeCount: Number(row.total_trade_count) || 0,
        volumeBuy: parseNumber(row.total_volume_buy),
        volumeSell: parseNumber(row.total_volume_sell),
        volumeTotal: parseNumber(row.total_volume_total),
        netVolume: parseNumber(row.total_net_volume),
        nativeNetVolume: parseRawAmount(row.total_native_net_volume),
      })
    }

    return summaries
  } catch (error) {
    if (isMissingTradeVolumeTable(error)) return new Map()
    throw error
  }
}

function intervalEnd(start: Date, interval: OHLCVInterval): Date {
  if (interval === '1M') {
    return new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, start.getUTCDate(), start.getUTCHours(), start.getUTCMinutes(), start.getUTCSeconds()))
  }
  return new Date(start.getTime() + INTERVAL_SECONDS[interval] * 1000)
}

export async function queryTradeVolumeDetails(
  client: ClickHouseClient,
  options: { assetId: number; intervalStart: Date; interval: OHLCVInterval; limit?: number; offset?: number }
): Promise<TradeVolumeDetails> {
  const startTime = toClickHouseDateTime(options.intervalStart)
  const endTime = toClickHouseDateTime(intervalEnd(options.intervalStart, options.interval))
  const limit = options.limit ?? 200
  const offset = options.offset ?? 0
  const perAccountQuery = `
    WITH
      (SELECT min(block_height) FROM price_data.blocks
        WHERE block_timestamp >= {start_time:DateTime}
          AND block_timestamp < {end_time:DateTime}) AS from_block,
      (SELECT max(block_height) FROM price_data.blocks
        WHERE block_timestamp >= {start_time:DateTime}
          AND block_timestamp < {end_time:DateTime}) AS to_block
    SELECT
      tv.account AS account,${PER_ACCOUNT_VOLUME_SUMS_SQL}
    FROM price_data.trade_volume_by_account AS tv
    INNER JOIN price_data.blocks b ON tv.block_height = b.block_height
    WHERE tv.asset_id = {asset_id:UInt32}
      AND tv.block_height BETWEEN from_block AND to_block
      AND b.block_timestamp >= {start_time:DateTime}
      AND b.block_timestamp < {end_time:DateTime}
    GROUP BY tv.account
  `

  try {
    const emojiSourceReady = ensureSnakewatchEmojiSourceLoaded()
    const queryParams = {
      asset_id: options.assetId,
      start_time: startTime,
      end_time: endTime,
      limit,
      offset,
    }

    const [pageResult, totalsResult, candleResult] = await Promise.all([
      client.query({
        query: `
          SELECT
            account,
            volume_buy,
            volume_sell,
            volume_total,
            net_volume,
            trade_count,
            toString(native_volume_buy) AS native_volume_buy,
            toString(native_volume_sell) AS native_volume_sell,
            toString(native_volume_total) AS native_volume_total,
            toString(native_net_volume) AS native_net_volume
          FROM (${perAccountQuery})
          ORDER BY volume_total DESC, account ASC
          LIMIT {limit:UInt32} OFFSET {offset:UInt32}
        `,
        query_params: queryParams,
        format: 'JSONEachRow',
      }),
      client.query({
        query: `
          SELECT${CROSS_ACCOUNT_TOTALS_SQL},
            toString(sum(principal_native_volume_buy)) AS native_volume_buy,
            toString(sum(principal_native_volume_sell)) AS native_volume_sell,
            toString(sum(principal_native_volume_buy) + sum(principal_native_volume_sell)) AS native_volume_total,
            toString(sum(principal_native_volume_buy) - sum(principal_native_volume_sell)) AS native_net_volume
          FROM (${perAccountQuery})
        `,
        query_params: queryParams,
        format: 'JSONEachRow',
      }),
      // One row per (asset, block) before summing: `prices` is a ReplacingMergeTree
      // and a replayed block leaves copies until a merge — the candle rebuild's
      // own rule (src/ohlc/repair.ts), so this equals the candle it describes.
      client.query({
        query: `
          WITH
            (SELECT min(block_height) FROM price_data.blocks
              WHERE block_timestamp >= {start_time:DateTime}
                AND block_timestamp < {end_time:DateTime}) AS from_block,
            (SELECT max(block_height) FROM price_data.blocks
              WHERE block_timestamp >= {start_time:DateTime}
                AND block_timestamp < {end_time:DateTime}) AS to_block
          SELECT
            toString(sum(vb)) AS volume_buy,
            toString(sum(vs)) AS volume_sell,
            toString(sum(nb)) AS native_volume_buy,
            toString(sum(ns)) AS native_volume_sell
          FROM (
            SELECT p.block_height,
              any(p.usd_volume_buy) AS vb, any(p.usd_volume_sell) AS vs,
              any(p.native_volume_buy) AS nb, any(p.native_volume_sell) AS ns
            FROM price_data.prices AS p
            WHERE p.asset_id = {asset_id:UInt32}
              AND p.block_height BETWEEN from_block AND to_block
            GROUP BY p.block_height
          )
        `,
        query_params: queryParams,
        format: 'JSONEachRow',
      }),
    ])

    const [rows, totalsRows, candleRows] = await Promise.all([
      pageResult.json<DetailRow>(),
      totalsResult.json<DetailTotalsRow>(),
      candleResult.json<CandleTotalsRow>(),
    ])
    const candle = candleRows[0]
    const candleNativeBuy = parseRawAmount(candle?.native_volume_buy)
    const candleNativeSell = parseRawAmount(candle?.native_volume_sell)
    await emojiSourceReady
    const accounts = rows.map(toTrader)
    const totals = totalsRows[0]
    const accountCount = Number(totals?.account_count) || 0
    const hasMore = offset + accounts.length < accountCount

    return {
      accounts,
      accountCount,
      tradeCount: Number(totals?.trade_count) || 0,
      volumeBuy: parseNumber(totals?.volume_buy),
      volumeSell: parseNumber(totals?.volume_sell),
      volumeTotal: parseNumber(totals?.volume_total),
      netVolume: parseNumber(totals?.net_volume),
      nativeVolumeBuy: parseRawAmount(totals?.native_volume_buy),
      nativeVolumeSell: parseRawAmount(totals?.native_volume_sell),
      nativeVolumeTotal: parseRawAmount(totals?.native_volume_total),
      nativeNetVolume: parseRawAmount(totals?.native_net_volume),
      candleVolumeBuy: parseNumber(candle?.volume_buy),
      candleVolumeSell: parseNumber(candle?.volume_sell),
      candleVolumeTotal: parseNumber(candle?.volume_buy) + parseNumber(candle?.volume_sell),
      candleNativeVolumeBuy: candleNativeBuy,
      candleNativeVolumeSell: candleNativeSell,
      candleNativeVolumeTotal: (BigInt(candleNativeBuy) + BigInt(candleNativeSell)).toString(),
      limit,
      offset,
      hasMore,
      nextOffset: hasMore ? offset + accounts.length : null,
    }
  } catch (error) {
    if (isMissingTradeVolumeTable(error)) {
      return {
        accounts: [],
        accountCount: 0,
        tradeCount: 0,
        volumeBuy: 0,
        volumeSell: 0,
        volumeTotal: 0,
        netVolume: 0,
        nativeVolumeBuy: '0',
        nativeVolumeSell: '0',
        nativeVolumeTotal: '0',
        nativeNetVolume: '0',
        candleVolumeBuy: 0,
        candleVolumeSell: 0,
        candleVolumeTotal: 0,
        candleNativeVolumeBuy: '0',
        candleNativeVolumeSell: '0',
        candleNativeVolumeTotal: '0',
        limit,
        offset,
        hasMore: false,
        nextOffset: null,
      }
    }
    throw error
  }
}

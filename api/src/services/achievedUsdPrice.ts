import type { ClickHouseClient } from '../db/client.ts'
import { loadHourlyFlowPricer, type HourlyFlowPricer } from './eventTimeCloses.ts'

// The price a DCA achieved, in dollars: an old DCA schedule's executions or an intent's
// fills, summed per hour and valued at event time (eventTimeCloses.ts: each hour at the
// hourly candle closed when it began). Two figures, one per side of the trade:
//   perOutUsd — dollars SPENT per 1 asset_out received (what each unit bought cost);
//   perInUsd  — dollars RECEIVED per 1 asset_in sold (what each unit sold fetched).
// Both are over the same hours: those where BOTH legs have a price, so the two never
// average different stretches of the order. `pricedShare` is how much of the filled
// asset_in those hours hold (1 = all of it); an order with no priced hour has none.

export interface AchievedUsd {
  perOutUsd: number | null
  perInUsd: number | null
  /** Dollars spent and received over the priced hours, at event time. */
  spentUsd: number
  receivedUsd: number
  /** The share of the filled asset_in the priced hours hold, 0..1. */
  pricedShare: number
}

export interface HourlyLegs { hourSec: number; amountIn: bigint; amountOut: bigint }
export interface PricedAsset { assetId: number; decimals: number }

const E12 = 10n ** 12n

/** Pure: the achieved prices of `hours` under `pricer`, or null when no hour is priced on both legs. */
export function achievedUsd(hours: readonly HourlyLegs[], assetIn: PricedAsset, assetOut: PricedAsset, pricer: HourlyFlowPricer): AchievedUsd | null {
  let spent = 0n, received = 0n, pricedIn = 0n, pricedOut = 0n, totalIn = 0n
  for (const h of hours) {
    totalIn += h.amountIn
    if (h.amountIn <= 0n || h.amountOut <= 0n) continue
    const usdIn = pricer.usd(assetIn.assetId, h.amountIn, h.hourSec)
    const usdOut = pricer.usd(assetOut.assetId, h.amountOut, h.hourSec)
    if (usdIn == null || usdOut == null) continue
    spent += usdIn; received += usdOut; pricedIn += h.amountIn; pricedOut += h.amountOut
  }
  if (pricedIn <= 0n || pricedOut <= 0n) return null
  // usd() is 1e-12 USD integers; per-unit = usd × 10^decimals / raw, still in 1e-12.
  const perUnit = (usd: bigint, raw: bigint, decimals: number): number => Number((usd * 10n ** BigInt(decimals)) / raw) / 1e12
  return {
    perOutUsd: perUnit(spent, pricedOut, assetOut.decimals),
    perInUsd: perUnit(received, pricedIn, assetIn.decimals),
    spentUsd: Number(spent) / Number(E12),
    receivedUsd: Number(received) / Number(E12),
    pricedShare: totalIn > 0n ? Number((pricedIn * 1_000_000n) / totalIn) / 1_000_000 : 0,
  }
}

/** Hourly sums as SQL returns them (`h` the hour's start in unix seconds, amounts as decimal strings). */
export function hourlyLegsFrom(rows: ReadonlyArray<{ h: number | string; tin: string; tout: string }>): HourlyLegs[] {
  const big = (s: string): bigint => (/^\d+$/.test(s ?? '') ? BigInt(s) : 0n)
  return rows.map(r => ({ hourSec: Number(r.h), amountIn: big(r.tin), amountOut: big(r.tout) })).filter(h => h.hourSec > 0)
}

/**
 * Hours per close read. A long-running schedule trades in tens of thousands of distinct
 * hours, and the read sends every (feed, hour) as a query parameter capped at 128 KiB
 * (an hour encodes to about 11 bytes): 3,000 hours are 6,000 pairs, about 66 KB.
 */
export const ACHIEVED_HOURS_PER_READ = 3_000

/**
 * Loads the closes the hours need, in bounded reads, and prices them. Never throws: the
 * price is an addition to the page, so a failed read states no price (null) instead of
 * failing the order it sits on.
 */
export async function loadAchievedUsd(client: ClickHouseClient, hours: readonly HourlyLegs[], assetIn: PricedAsset, assetOut: PricedAsset): Promise<AchievedUsd | null> {
  if (!hours.length) return null
  try {
    const byHour = new Map<number, HourlyFlowPricer>()
    for (let i = 0; i < hours.length; i += ACHIEVED_HOURS_PER_READ) {
      const slice = hours.slice(i, i + ACHIEVED_HOURS_PER_READ)
      const pricer = await loadHourlyFlowPricer(client, slice.flatMap(h => [{ assetId: assetIn.assetId, hourSec: h.hourSec }, { assetId: assetOut.assetId, hourSec: h.hourSec }]))
      for (const h of slice) byHour.set(h.hourSec, pricer)
    }
    return achievedUsd(hours, assetIn, assetOut, { usd: (assetId, amount, hourSec) => byHour.get(hourSec)?.usd(assetId, amount, hourSec) ?? null })
  } catch (err) {
    console.warn(`[achieved-usd] ${assetIn.assetId}→${assetOut.assetId} over ${hours.length} hours: ${(err as Error).message}`)
    return null
  }
}

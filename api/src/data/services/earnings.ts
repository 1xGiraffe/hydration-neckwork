import type { ClickHouseClient } from '../../db/client.ts'
import { partLooperHoldings, wholeLooperAccounts, type LooperHolding } from '../../services/looper.ts'
import { accountUserRevenueBuckets, utcDay } from '../../services/userRevenueRead.ts'

type EarningsRow = Awaited<ReturnType<typeof accountUserRevenueBuckets>>[number]

const DAY_S = 86_400

/** The days [first, last] of a stretch inside a window, or null when it touches none; the day a position passed on in is the next holder's. */
export function looperDays(h: LooperHolding, fromDay: string, toDay: string): { fromDay: string; toDay: string } | null {
  const first = utcDay(h.fromTime)
  const last = h.toTime == null ? toDay : utcDay(h.toTime - DAY_S)
  const from = first > fromDay ? first : fromDay
  const to = last < toDay ? last : toDay
  return from <= to ? { fromDay: from, toDay: to } : null
}

/**
 * User Revenue per (bucket, stream, class) of an account's identities and of its Looper
 * positions, each for the days it was held. The facts are whole UTC days.
 */
export async function accountEarnings(client: ClickHouseClient, identities: readonly string[], loopers: readonly LooperHolding[], opts: { grain: 'day' | 'month'; fromDay: string; toDay: string }): Promise<EarningsRow[]> {
  const rows = await accountUserRevenueBuckets(client, [...new Set([...identities, ...wholeLooperAccounts(loopers)])], { ...opts, hollarSlice: true })
  const parts = partLooperHoldings(loopers).flatMap(h => {
    const days = looperDays(h, opts.fromDay, opts.toDay)
    return days ? [{ account: h.account, days }] : []
  })
  if (!parts.length) return rows
  const byKey = new Map(rows.map(r => [`${r.t}:${r.stream}:${r.holderClass}`, r]))
  for (const { account, days } of parts) {
    for (const r of await accountUserRevenueBuckets(client, [account], { grain: opts.grain, ...days, hollarSlice: true })) {
      const key = `${r.t}:${r.stream}:${r.holderClass}`
      const sum = byKey.get(key)
      byKey.set(key, sum ? {
        ...sum, earned: sum.earned + r.earned, paid: sum.paid + r.paid, net: sum.net + r.net, unpriced: sum.unpriced + r.unpriced,
        ...(sum.hollar && r.hollar ? { hollar: { earned: sum.hollar.earned + r.hollar.earned, paid: sum.hollar.paid + r.hollar.paid, net: sum.hollar.net + r.hollar.net } } : {}),
      } : r)
    }
  }
  return [...byKey.values()].sort((a, b) => a.t - b.t || (a.stream < b.stream ? -1 : a.stream > b.stream ? 1 : 0) || (a.holderClass < b.holderClass ? -1 : a.holderClass > b.holderClass ? 1 : 0))
}

import type { ExplorerAsset } from './explorerAssets.ts'
import type { AccountRef } from './explorerService.ts'
import type { OraclesOverview } from './oracleService.ts'

// The accounts that send the oracle prices in use, and how long their gas lasts. A sender
// that cannot pay for its transactions stops every price it delivers at once, and nothing
// on the chain says so beforehand. Who they are comes from the feeds' own updates, and what
// they spend from their own balances, so a new sender is watched as soon as it delivers.

const DAY = 86_400

export const GAS_RULES = {
  /** A sender is low once its balance covers no more than this many days. */
  lowDays: 2,
  /** The days its usual spending is taken from, and the least of them that must have been seen. */
  rangeDays: 7,
  minDays: 2,
} as const

export interface OracleSender { account: AccountRef; feeds: string[] }

/** Everyone who delivered an update to a feed in use over the last week, with the feeds they deliver. */
export function oracleSenders(o: Pick<OraclesOverview, 'feeds' | 'asOf'>): OracleSender[] {
  const since = Date.parse(o.asOf.now) - GAS_RULES.rangeDays * DAY * 1000
  const found = new Map<string, OracleSender>()
  for (const f of o.feeds) {
    if (!f.consumers.length || f.status === 'static') continue
    for (const { account, lastAt } of f.pushers) {
      if (Date.parse(lastAt) < since) continue
      const s = found.get(account.accountId) ?? { account, feeds: [] }
      if (!s.feeds.includes(f.pair)) s.feeds.push(f.pair)
      found.set(account.accountId, s)
    }
  }
  return [...found.values()]
}

/** A balance and the moment it changed to it, ascending. */
export type BalancePoint = [t: number, balance: number]

/**
 * What an account spends on a usual day, in the balance's own unit: the median of its last
 * days, so neither a day of extreme fees nor a withdrawal counts as usual; the mean for one
 * that spends on fewer than half of them. Incoming amounts never count. Null until enough
 * days were seen: a new sender's first hours are no measure.
 */
export function dailySpend(points: readonly BalancePoint[], nowSec: number): number | null {
  const seen = points.length ? Math.min(GAS_RULES.rangeDays, Math.floor((nowSec - points[0][0]) / DAY)) : 0
  if (seen < GAS_RULES.minDays) return null
  const days = new Array<number>(seen).fill(0)
  for (let i = 1; i < points.length; i++) {
    const day = Math.floor((nowSec - points[i][0]) / DAY)
    if (day < seen) days[day] += Math.max(0, points[i - 1][1] - points[i][1])
  }
  const sorted = [...days].sort((a, b) => a - b)
  return sorted[Math.floor((seen - 1) / 2)] || days.reduce((s, v) => s + v, 0) / seen || null
}

/** The balance an account pays its fees from: the one that goes down most often. */
export function gasBalance<T extends { points: readonly BalancePoint[] }>(balances: readonly T[]): T | null {
  const falls = (b: T) => b.points.filter((p, i) => i > 0 && p[1] < b.points[i - 1][1]).length
  return balances.reduce<T | null>((best, b) => (!best || falls(b) > falls(best) ? b : best), null)
}

export interface OracleSenderRow extends OracleSender {
  /** What it pays gas with, and how much of it is left; null while no balance of it is known. */
  asset: ExplorerAsset | null
  balance: number | null
  dailySpend: number | null
  /** How long the balance lasts at its usual spending; null until that is known. */
  daysLeft: number | null
  low: boolean
}

export function senderRow(sender: OracleSender, balances: readonly { asset: ExplorerAsset; points: readonly BalancePoint[] }[], nowSec: number): OracleSenderRow {
  const gas = gasBalance(balances)
  const unit = 10 ** (gas?.asset.decimals ?? 0)
  const left = gas?.points.at(-1)?.[1] ?? null
  const spend = gas && dailySpend(gas.points, nowSec)
  const daysLeft = left != null && spend ? left / spend : null
  return {
    ...sender, asset: gas?.asset ?? null, balance: left == null ? null : left / unit, dailySpend: spend ? spend / unit : null,
    daysLeft, low: daysLeft != null && daysLeft <= GAS_RULES.lowDays,
  }
}

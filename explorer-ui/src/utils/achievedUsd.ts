import type { AchievedUsd } from '../types'

// A dollar-pegged leg's per-unit figure is ≈ $1 and says nothing; the other leg is the
// price a reader looks for (BTC bought with HOLLAR, DOT sold for USDT), so it leads.
const nearDollar = (v: number | null) => v != null && v > 0.97 && v < 1.03

/** Lead with the leg that is not a dollar: a pure rule, so both pages order alike. */
export function achievedUsdOrder(a: Pick<AchievedUsd, 'perOutUsd' | 'perInUsd'>): 'bought-first' | 'sold-first' {
  return nearDollar(a.perOutUsd) && !nearDollar(a.perInUsd) ? 'sold-first' : 'bought-first'
}

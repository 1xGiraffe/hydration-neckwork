// What an account lends out without using it as collateral, on the value-history chart.
//
// The chart takes a money-market position from the pool's own totals
// (getUserAccountData), and those leave out every reserve whose usage-as-collateral bit
// is off: lent money that backs nothing, but is the account's all the same. This adds
// it, from the reconstructed supply of each reserve and the bit's history.
//
// The bit's history can be wrong in one direction: some transfers of an aToken set it
// without an event, and it then reads as off while the pool's total already holds the
// supply. So a stretch with the bit off is added only where that total agrees the supply
// is missing from it, decided once for the whole stretch: the total and the supply are
// priced by different sources, and deciding point by point would flicker.

/** The usage-as-collateral bit of one reserve per bucket. */
export type CollateralBits = readonly boolean[]

export interface SupplySeries {
  /** The market the reserve belongs to, for one holder: whose total its value may be in. */
  position: string
  /** The value supplied, per bucket. */
  usd: readonly number[]
  /** Null where nothing was ever observed: such a reserve was never collateral. */
  bits: CollateralBits | null
}

/** Per series and bucket, the value the position's collateral total does not hold. */
export function uncollateralisedValue(series: readonly SupplySeries[], collateralUsd: ReadonlyMap<string, readonly number[]>, n: number): number[][] {
  const isOff = (s: SupplySeries, b: number): boolean => s.bits?.[b] !== true
  const inUse = new Map<string, number[]>()
  for (const s of series) {
    const sum = inUse.get(s.position) ?? new Array<number>(n + 1).fill(0)
    for (let b = 0; b <= n; b++) if (!isOff(s, b)) sum[b] += s.usd[b] ?? 0
    inUse.set(s.position, sum)
  }
  return series.map(s => {
    const out = new Array<number>(n + 1).fill(0)
    const total = collateralUsd.get(s.position)
    const used = inUse.get(s.position)!
    for (let from = 0; from <= n;) {
      if (!isOff(s, from)) { from++; continue }
      let to = from, supplied = 0, unexplained = 0
      for (; to <= n && isOff(s, to); to++) {
        const usd = s.usd[to] ?? 0
        if (usd <= 0) continue
        supplied += usd
        unexplained += (total?.[to] ?? 0) - used[to]
      }
      if (unexplained < supplied / 2) for (let b = from; b < to; b++) out[b] = s.usd[b] ?? 0
      from = to
    }
    return out
  })
}

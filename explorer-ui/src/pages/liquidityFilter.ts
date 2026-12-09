import type { PoolKind, PoolListEntry } from '../types'

// The pool-type filter. The Omnipool is one row, so it needs no filter of its own:
// it stays in "All" and drops out once a type is picked.
export type PoolTypeFilter = 'all' | Exclude<PoolKind, 'omnipool'>
export const POOL_TYPE_FILTERS: { v: PoolTypeFilter; label: string }[] = [
  { v: 'all', label: 'All' }, { v: 'stableswap', label: 'Stableswap' }, { v: 'xyk', label: 'XYK' }, { v: 'uniswapv3', label: 'Uniswap v3' },
]
export function parsePoolType(value: string | null): PoolTypeFilter {
  return POOL_TYPE_FILTERS.find(f => f.v === value)?.v ?? 'all'
}
export function poolsOfType(pools: PoolListEntry[], type: PoolTypeFilter): PoolListEntry[] {
  return type === 'all' ? pools : pools.filter(p => p.kind === type)
}

// What a set of pools holds, each pool's liquidity once. A pool holding another
// listed pool's share — the Omnipool's GETH over stableswap 4200, a v3 pool
// pairing HOLLAR with it — counts that pool's reserves again; the api marks such a
// leg `nested` (the rule behind its own total). It is left out only when the pool
// it claims is in the same set: outside it, the leg is the only place that value
// is counted. An unpriced pool adds nothing.
export function pooledTotalUsd(pools: PoolListEntry[]): number {
  const shares = new Set(pools.filter(p => (p.kind === 'stableswap' || p.kind === 'xyk') && p.poolId != null && p.tvlUsd != null).map(p => p.poolId))
  let total = 0
  for (const p of pools) {
    if (p.tvlUsd == null) continue
    total += p.tvlUsd
    for (const c of p.composition) if (c.nested && shares.has(c.nested.poolId)) total -= c.nested.usd
  }
  return total
}


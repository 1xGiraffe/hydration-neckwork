import type { ReserveYield } from '../../types'
import { reserveBorrowPct, reserveSupplyPct } from './borrowMath'
import { YieldHover } from './YieldHover'
import { yieldComponentRow, type YieldRow } from './yieldFormat'

function supplyRows(y: ReserveYield): YieldRow[] {
  // The full composition when the API states it: the reserve's rate, the
  // underlying's own accrual (token yield, a share's fee and legs) and incentives.
  if (y.supply) return y.supply.components.map((c, i) => ({ ...yieldComponentRow(c, i), ...(c.kind === 'mm-incentive' ? { group: 'Incentives' } : {}) }))
  return [
    { key: 'base', label: 'Supply APY', pct: y.supplyApyPct },
    ...y.supplyIncentives.map((inc, i) => ({ key: `inc${i}`, label: inc.rewardAsset.symbol, asset: inc.rewardAsset, pct: inc.aprPct, group: 'Incentives' })),
  ]
}
function borrowRows(y: ReserveYield): YieldRow[] {
  return [
    { key: 'base', label: 'Borrow APY', pct: y.borrowApyPct },
    ...y.borrowIncentives.map((inc, i) => ({ key: `inc${i}`, label: inc.rewardAsset.symbol, asset: inc.rewardAsset, pct: inc.aprPct == null ? null : -inc.aprPct, group: 'Incentives (lower the cost)' })),
  ]
}

/** One reserve's supply or borrow rate in one market, broken down on hover where it has parts. */
export function ReserveRate({ y, side, loading }: { y: ReserveYield | undefined; side: 'supply' | 'borrow'; loading: boolean }) {
  if (loading) return <span className="muted">…</span>
  if (!y) return <span className="muted" title="No known rate">—</span>
  const incentives = side === 'supply' ? y.supplyIncentives : y.borrowIncentives
  const total = side === 'supply' ? reserveSupplyPct(y) : reserveBorrowPct(y)
  // A bare rate needs no card; incentives and accrual are what the breakdown is for.
  const composed = side === 'supply' && (y.supply?.components.length ?? 0) > 1
  if (!incentives.length && !composed) return <YieldHover total={total} rows={[]} />
  return <YieldHover total={total} rows={side === 'supply' ? supplyRows(y) : borrowRows(y)} icons={incentives.map(i => i.rewardAsset)}
    title={side === 'supply' ? 'Supply APY' : 'Borrow APY'}
    note={side === 'supply' ? 'Lending interest, what the token earns by itself, and incentives. Rates change.' : 'Interest minus incentives. The rate changes.'} />
}

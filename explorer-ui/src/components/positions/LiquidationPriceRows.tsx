import { F } from '../ui'
import type { AssetRef } from '../../types'
import { liquidationUnitPrices, type LiquidationLeg } from '../../utils/liquidationPrices'

/**
 * A liquidation's per-unit prices in a hover card (the value chart's and the borrow
 * history's liquidation markers): 1 collateral and 1 debt unit at the hourly close
 * when it happened, then what the liquidator paid per unit seized and how far under
 * the collateral's price that was. A row whose price is unknown is left out.
 */
export function LiquidationPriceRows({ collateral, debt }: { collateral: LiquidationLeg; debt: LiquidationLeg }) {
  const p = liquidationUnitPrices(collateral, debt)
  const rows: Array<{ k: string; v: string; note?: string }> = []
  if (p.collateral?.priceUsd != null) rows.push({ k: `1 ${p.collateral.asset.symbol}`, v: F.priceUsd(p.collateral.priceUsd) })
  if (p.debt?.priceUsd != null) rows.push({ k: `1 ${p.debt.asset.symbol}`, v: F.priceUsd(p.debt.priceUsd) })
  if (p.collateral && p.paidPerUnitUsd != null) {
    rows.push({
      k: `Paid per 1 ${p.collateral.asset.symbol}`, v: F.priceUsd(p.paidPerUnitUsd),
      note: p.underMarket != null ? `${(Math.abs(p.underMarket) * 100).toFixed(1)}% ${p.underMarket >= 0 ? 'under' : 'over'} market` : undefined,
    })
  }
  if (!rows.length) return null
  return <>
    {rows.map(r => (
      <div className="apx-mark-row" key={r.k}>
        <span className="t-k">{r.k}</span>
        <span className="mono">{r.v}</span>
        {r.note && <span className="muted">{r.note}</span>}
      </div>
    ))}
  </>
}

/**
 * A liquidation's line in a grouped marker's list: the collateral seized and the
 * price of one unit of it when it happened ("0.38 DOT seized at $0.82").
 */
export function LiquidationSeized({ asset, amount, priceUsd }: { asset: AssetRef; amount: string; priceUsd: number | null | undefined }) {
  return <span className="mono">{F.amount(amount, asset.decimals)} {asset.symbol} seized{priceUsd != null && <span className="muted"> at {F.priceUsd(priceUsd)}</span>}</span>
}

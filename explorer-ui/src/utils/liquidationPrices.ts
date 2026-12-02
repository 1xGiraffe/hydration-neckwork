import type { AssetRef } from '../types'

// The per-unit prices of one money-market liquidation, from its two legs: the price
// of 1 collateral and 1 debt unit when it happened, what the liquidator paid per unit
// it seized (debt repaid ÷ collateral seized, at those prices) and how far that sits
// under the collateral's price — mostly the liquidation bonus.

export interface LiquidationLeg { asset: AssetRef | null; amount: string | null; priceUsd: number | null }
export interface LiquidationUnitPrices {
  collateral: { asset: AssetRef; priceUsd: number | null } | null
  debt: { asset: AssetRef; priceUsd: number | null } | null
  paidPerUnitUsd: number | null
  /** 0.06 = paid 6 % under the collateral's price; null when either leg is unpriced. */
  underMarket: number | null
}

const units = (raw: string | null, decimals: number): number | null => {
  if (raw == null || !/^\d+$/.test(raw)) return null
  const n = Number(raw) / 10 ** decimals
  return Number.isFinite(n) && n > 0 ? n : null
}

export function liquidationUnitPrices(collateral: LiquidationLeg, debt: LiquidationLeg): LiquidationUnitPrices {
  const c = collateral.asset ? { asset: collateral.asset, priceUsd: collateral.priceUsd } : null
  const d = debt.asset ? { asset: debt.asset, priceUsd: debt.priceUsd } : null
  const cu = collateral.asset ? units(collateral.amount, collateral.asset.decimals) : null
  const du = debt.asset ? units(debt.amount, debt.asset.decimals) : null
  const paid = cu != null && du != null && d?.priceUsd != null ? (du * d.priceUsd) / cu : null
  const under = paid != null && c?.priceUsd != null && c.priceUsd > 0 ? 1 - paid / c.priceUsd : null
  return { collateral: c, debt: d, paidPerUnitUsd: paid, underMarket: under }
}

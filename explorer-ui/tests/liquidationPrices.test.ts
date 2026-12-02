import { describe, expect, it } from 'vitest'
import { liquidationUnitPrices } from '../src/utils/liquidationPrices'
import type { AssetRef } from '../src/types'

const DOT = { assetId: 5, symbol: 'DOT', decimals: 10 } as AssetRef
const USDC = { assetId: 22, symbol: 'USDC', decimals: 6 } as AssetRef

describe('liquidationUnitPrices', () => {
  it('states each unit price, what was paid per unit seized and how far under market', () => {
    // 8.92 DOT seized for 20.8474 USDC repaid, DOT at $2.4101, USDC at $1.0005 (21 Nov 2025)
    const p = liquidationUnitPrices({ asset: DOT, amount: '89200577044', priceUsd: 2.4101 }, { asset: USDC, amount: '20847400', priceUsd: 1.0005 })
    expect(p.collateral?.priceUsd).toBe(2.4101)
    expect(p.paidPerUnitUsd).toBeCloseTo(20.8474 * 1.0005 / 8.9200577044, 9)
    expect(p.underMarket).toBeCloseTo(1 - p.paidPerUnitUsd! / 2.4101, 9)
  })
  it('states no paid price or discount when a leg is unpriced or missing', () => {
    expect(liquidationUnitPrices({ asset: DOT, amount: '1', priceUsd: 2 }, { asset: USDC, amount: '1', priceUsd: null }).paidPerUnitUsd).toBeNull()
    expect(liquidationUnitPrices({ asset: DOT, amount: '1', priceUsd: null }, { asset: USDC, amount: '1', priceUsd: 1 }).underMarket).toBeNull()
    expect(liquidationUnitPrices({ asset: null, amount: null, priceUsd: null }, { asset: USDC, amount: '1', priceUsd: 1 }).collateral).toBeNull()
  })
})

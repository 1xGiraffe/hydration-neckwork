import { describe, expect, it } from 'vitest'
import { liquidationContexts, type LiquidationContextEvent } from '../src/services/mmLiquidationContext.ts'

// The shape of a GIGAHDX liquidation: the LiquidationCall in the GIGAHDX market, then the
// pallet's report of the HDX the seized stake was unwrapped into.
const TREASURY_H160 = '0x6d6f646c70792f74727372790000000000000000'
const USER = '0x' + 'f6'.repeat(20)
const OTHER = '0x' + '0b'.repeat(20)
const HOLLAR_RESERVE = '0x' + 'ab'.repeat(20)
const COLLATERAL = '0x000000000000000000000000000000010000029e'
const DEBT = '56936810000000000'

const liquidation = (eventIndex: number, over: Partial<Record<string, unknown>> = {}, extrinsicIndex: number | null = 2): LiquidationContextEvent => ({
  kind: 'LiquidationCall', blockHeight: 900_000, eventIndex, extrinsicIndex,
  args: {
    collateralAsset: COLLATERAL, debtAsset: HOLLAR_RESERVE, user: USER, debtToCover: DEBT,
    liquidatedCollateralAmount: '14029956216104', liquidator: TREASURY_H160, receiveAToken: true, ...over,
  },
})
const gigaLiquidated = (eventIndex: number, over: Partial<Record<string, unknown>> = {}, extrinsicIndex: number | null = 2): LiquidationContextEvent => ({
  kind: 'GigaHdxLiquidated', blockHeight: 900_000, eventIndex, extrinsicIndex,
  args: { user: USER, debtRepaid: DEBT, hdxSeized: '14282948076083', gigahdxSeized: '14029956216104', ...over },
})

describe('liquidationContexts', () => {
  it('reads the debt leg and the liquidator from the LiquidationCall itself', () => {
    expect(liquidationContexts([liquidation(20)]).get('900000:20')).toMatchObject({
      user: USER, liquidator: TREASURY_H160, debtAsset: HOLLAR_RESERVE, debtToCover: DEBT, hdxSeized: null,
    })
  })

  it('takes a GIGAHDX liquidation\'s HDX seized from the pallet\'s report', () => {
    expect(liquidationContexts([liquidation(20), gigaLiquidated(24)]).get('900000:20')?.hdxSeized).toBe('14282948076083')
  })

  it('counts a replayed event once', () => {
    const out = liquidationContexts([liquidation(20), liquidation(20), gigaLiquidated(24), gigaLiquidated(24)])
    expect(out.size).toBe(1)
    expect(out.get('900000:20')?.hdxSeized).toBe('14282948076083')
  })

  it('matches H160s regardless of case', () => {
    const ctx = liquidationContexts([liquidation(20, { user: USER.toUpperCase().replace('0X', '0x') }), gigaLiquidated(24)]).get('900000:20')
    expect(ctx?.user).toBe(USER)
    expect(ctx?.hdxSeized).not.toBeNull()
  })

  it('takes nothing from another extrinsic, another user, or before the LiquidationCall', () => {
    const out = liquidationContexts([
      gigaLiquidated(6, {}, 1),             // another extrinsic
      gigaLiquidated(15),                   // before the LiquidationCall
      liquidation(20),
      gigaLiquidated(24, { user: OTHER }),  // another user
    ])
    expect(out.get('900000:20')?.hdxSeized).toBeNull()
  })

  it('pairs two liquidations in one extrinsic one-to-one, each with its nearest report', () => {
    const second = '0x' + 'e7'.repeat(20)
    const out = liquidationContexts([
      liquidation(8), gigaLiquidated(9),
      liquidation(18, { user: second }), gigaLiquidated(19, { user: second, hdxSeized: '7' }),
    ])
    expect(out.get('900000:8')?.hdxSeized).toBe('14282948076083')
    expect(out.get('900000:18')?.hdxSeized).toBe('7')
  })

  it('keeps an event whose extrinsic is unknown to its own args', () => {
    expect(liquidationContexts([liquidation(20, {}, null), gigaLiquidated(24, {}, null)]).get('900000:20'))
      .toMatchObject({ debtToCover: DEBT, liquidator: TREASURY_H160, hdxSeized: null })
  })

  it('states no amount it cannot read', () => {
    expect(liquidationContexts([liquidation(20, { debtToCover: '1e18', liquidator: 'nobody' }), gigaLiquidated(24, { hdxSeized: null })]).get('900000:20'))
      .toMatchObject({ debtToCover: null, liquidator: null, hdxSeized: null })
  })
})

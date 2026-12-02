import { describe, expect, it } from 'vitest'
import { achievedUsdOrder } from '../src/utils/achievedUsd'

describe('achievedUsdOrder', () => {
  it('leads with what was bought when the order spends dollars (BIL → BTC)', () => {
    expect(achievedUsdOrder({ perOutUsd: 66_000, perInUsd: 1.0 })).toBe('bought-first')
  })
  it('leads with what was sold when the order receives dollars (DOT → USDT)', () => {
    expect(achievedUsdOrder({ perOutUsd: 1.001, perInUsd: 1.21 })).toBe('sold-first')
  })
  it('keeps bought first when neither or both legs are dollars', () => {
    expect(achievedUsdOrder({ perOutUsd: 3.1, perInUsd: 1.4 })).toBe('bought-first')
    expect(achievedUsdOrder({ perOutUsd: 1.0, perInUsd: 0.999 })).toBe('bought-first')
  })
})

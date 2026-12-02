import { describe, expect, it } from 'vitest'
import { unitUsdFromExact } from '../src/services/eventTimeCloses.ts'

describe('unitUsdFromExact', () => {
  it('prices one unit from the exact value, where the cent-rounded value cannot', () => {
    // 0.0384136902 DOT worth $0.031630... at $0.8234: rounded to $0.03 it would read $0.781
    const raw = 384_136_902n, usd = 31_630_000_000n // 1e-12 USD
    expect(unitUsdFromExact(usd, raw, 10)).toBeCloseTo(0.823404, 5)
    expect(0.03 / 0.0384136902).toBeCloseTo(0.781, 3)
    expect(unitUsdFromExact(null, raw, 10)).toBeNull()
    expect(unitUsdFromExact(usd, 0n, 10)).toBeNull()
  })
})

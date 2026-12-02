import { describe, expect, it } from 'vitest'
import { F } from '../src/components/ui'

describe('F.priceUsd', () => {
  it('shows one decimal in the hundreds, none when it is zero', () => {
    expect(F.priceUsd(799.978)).toBe('$800')
    expect(F.priceUsd(812.34)).toBe('$812.3')
    expect(F.priceUsd(100)).toBe('$100')
  })
  it('lets a value that rounds up to 1,000 take the thousands form', () => {
    expect(F.priceUsd(999.97)).toBe('$1,000')
    expect(F.priceUsd(60_495.58)).toBe('$60,496')
  })
  it('keeps the smaller bands as they were', () => {
    expect(F.priceUsd(1.0607)).toBe('$1.06')
    expect(F.priceUsd(2.9091)).toBe('$2.91')
    expect(F.priceUsd(0.0055043)).toBe('$0.005504')
  })
})

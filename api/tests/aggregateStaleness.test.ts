import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { resetOracleFill, setOracleFillReserves } from '../src/services/oracleFill.ts'
import { HourPricer, PRICE_CARRY_SECONDS } from '../src/services/userRevenueFold.ts'
import { ANCHORED_PRICE_WINDOW, PRICE_LOOKBACK_SEC, freshCloseSql, priceSourceSql, pricedCteSql, valuationRegistryFingerprintSql } from '../src/services/valuation.ts'

// The aggregate models (USD volume, pair volume, revenue, yield, user revenue,
// account trade volume) value every leg by the one staleness rule — the same bound,
// per leg, as every other surface — and take the oracle fill where no venue prices
// a primary-market reserve.

afterEach(() => resetOracleFill())

describe('the aggregate valuation', () => {
  it('reads every leg’s close through the rule', () => {
    expect(pricedCteSql()).toContain(`toDecimal256(l.amount, 0) * toDecimal256(${freshCloseSql('p', 'l.block_time')}, 12) /`)
  })

  it('reaches the bound before the window’s first hour, no further', () => {
    expect(ANCHORED_PRICE_WINDOW).toContain('- INTERVAL {hours:UInt32} HOUR - INTERVAL 7 DAY - INTERVAL 2 HOUR')
    // No module keeps a second, longer reach.
    for (const f of ['valuation.ts', 'poolVolumes.ts', 'pairVolume.ts', 'revenueStreams.ts']) {
      expect(readFileSync(new URL(`../src/services/${f}`, import.meta.url), 'utf8')).not.toMatch(/INTERVAL 30 DAY|30 \* DAY|AGGREGATE_PRICE_LOOKBACK/)
    }
  })

  it('takes the oracle fill in its price source, and re-marks the buckets of a reserve entering it', () => {
    const before = valuationRegistryFingerprintSql('a')
    expect(priceSourceSql()).not.toContain('raw_money_market_oracle_prices')
    setOracleFillReserves([19])
    expect(priceSourceSql()).toContain('raw_money_market_oracle_prices')
    expect(priceSourceSql()).toContain('SELECT asset_id, t AS price_time, close')
    const after = valuationRegistryFingerprintSql('a')
    expect(after).not.toBe(before)
    // Only a member's fingerprint moves: every other asset keeps the exact hash it had.
    expect(after).toBe(`bitXor(${before}, if(has([19], ${after.slice(after.lastIndexOf('has([19], ') + 10, after.lastIndexOf('), cityHash64('))}), cityHash64('oracle-fill', ${after.slice(after.lastIndexOf('has([19], ') + 10, after.lastIndexOf('), cityHash64('))}), toUInt64(0)))`)
  })
})

describe('the user-revenue fold', () => {
  it('carries a candle at most the staleness bound', () => {
    expect(PRICE_CARRY_SECONDS).toBe(PRICE_LOOKBACK_SEC)
    const pricer = new HourPricer({ fromHour: 0, hours: 1 } as never)
    const series = (pricer as unknown as { series: Map<number, { t: number[]; c: bigint[] }> }).series
    series.set(991_301, { t: [1_000_000], c: [5n] })
    expect(pricer.closeAt(991_301, 1_000_000 + PRICE_LOOKBACK_SEC)).toBe(5n)
    expect(pricer.closeAt(991_301, 1_000_000 + PRICE_LOOKBACK_SEC + 3_600)).toBeNull()
  })
})

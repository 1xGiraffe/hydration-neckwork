import { describe, expect, it } from 'vitest'
import { giveTurn, runInSlices, runWhole } from '../src/services/loopSlices.ts'
import {
  buildMoneyMarketAccountValueClaims,
  mmReserveAddressForAsset,
  moneyMarketAccountValueClaimSteps,
  type LatestMoneyMarketAggregate,
  type MmReserveToken,
  type MoneyMarketScaledHolding,
} from '../src/services/explorerService.ts'

const hold = (ms: number): void => { const until = performance.now() + ms; while (performance.now() < until) { /* hold the loop */ } }

describe('runInSlices', () => {
  function* squares(n: number): Generator<void, number[]> {
    const out: number[] = []
    for (let i = 0; i < n; i++) { yield; hold(1); out.push(i * i) }
    return out
  }

  it('answers what the whole pass answers, with turns of the event loop in between', async () => {
    let turns = 0
    let on = true
    const count = (): void => { turns++; if (on) setImmediate(count) }
    setImmediate(count)
    const sliced = await runInSlices(squares(40), 5)
    on = false
    expect(sliced).toEqual(runWhole(squares(40)))
    expect(turns).toBeGreaterThanOrEqual(4)
  })

  it('rejects with what the pass throws', async () => {
    function* bad(): Generator<void, void> { yield; throw new Error('inconsistent row') }
    await expect(runInSlices(bad())).rejects.toThrow('inconsistent row')
  })

  it('builds the same money-market claims sliced and whole', async () => {
    const RAY = 10n ** 27n
    const pool = `0x${'34'.repeat(20)}`
    const h160 = (n: number): string => `0x${n.toString(16).padStart(40, '0')}`
    const tokens: MmReserveToken[] = [5, 10, 22].map((assetId, i) => ({
      asset: mmReserveAddressForAsset(assetId)[0], aToken: h160(1_000_000 + i), vDebt: h160(2_000_000 + i), poolProxy: pool, marketKey: 'core',
    }))
    const indices = new Map(tokens.map((t, i) => [`${pool}:${t.asset}`, { liq: RAY + BigInt(i), vbi: 2n * RAY }]))
    const holdings: MoneyMarketScaledHolding[] = []
    const aggregates: LatestMoneyMarketAggregate[] = []
    for (let n = 300; n > 0; n--) {
      holdings.push({ holder: h160(n), contract: tokens[n % 3].aToken, scaled: BigInt(n) * 10n ** 12n })
      if (n % 2) holdings.push({ holder: h160(n), contract: tokens[(n + 1) % 3].vDebt, scaled: BigInt(n) })
      if (n % 5) aggregates.push({
        holder: h160(n), poolAddress: pool, marketKey: 'core', totalCollateralBase: BigInt(n), totalDebtBase: 1n, availableBorrowsBase: 2n,
        liquidationThreshold: 8_000, ltv: 7_000n, healthFactor: RAY, blockHeight: n, blockTimestamp: '2026-01-01 00:00:00',
      })
    }
    const flags = new Map([[h160(7), new Map([[`${pool}:${tokens[0].asset}`, true]])]])
    const whole = buildMoneyMarketAccountValueClaims(holdings, tokens, indices, aggregates, flags)
    expect(whole.length).toBeGreaterThan(700)
    // A budget of nothing gives the loop back after every row.
    expect(await runInSlices(moneyMarketAccountValueClaimSteps(holdings, tokens, indices, aggregates, flags), 0)).toEqual(whole)
  })
})

describe('giveTurn', () => {
  it('lets waiting work run during a loop whose own awaits are all settled, and only once per slice', async () => {
    let turns = 0
    let on = true
    const count = (): void => { turns++; if (on) setImmediate(count) }
    setImmediate(count)
    for (let i = 0; i < 40; i++) { hold(1); await Promise.resolve() }
    expect(turns).toBe(0)
    for (let i = 0; i < 40; i++) { hold(1); await giveTurn(5) }
    on = false
    expect(turns).toBeGreaterThanOrEqual(4)
    expect(turns).toBeLessThan(20)
  })
})

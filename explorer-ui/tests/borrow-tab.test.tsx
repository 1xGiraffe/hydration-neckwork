import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { BorrowTab } from '../src/components/positions/BorrowTab'
import { BorrowHistoryCharts } from '../src/components/positions/BorrowHistory'
import { closedLoopers, holderBorrowAreas, tagBorrowAreas } from '../src/components/positions/borrowAreas'
import { looperStatus } from '../src/components/positions/looperState'
import { HF_CAP, programmeNotice, yieldsWithoutProgramme, borrowCards, earnedRows, exposureLines, healthFactorLines, marketEarned, marketSeries, netApy, netEarnedRows, netEarnedUsd, paidRows, parseHealthFactor, reserveBorrowPct, reserveEarnedIndex, reserveRows, reserveSupplyPct, windowedMarketSeries } from '../src/components/positions/borrowMath'
import { MM_DIP, mockMoneyMarketEarned, mockMoneyMarketHistory, mockMoneyMarketYields } from './fixtures/positionsMock'
import type { LooperPositionRef, MmReserve, MoneyMarketHistoryMarket, MoneyMarketHistoryReserve, MoneyMarketPosition, ReserveYield } from '../src/types'

const HDX = { assetId: 0, symbol: 'HDX', name: 'Hydration', decimals: 12, parachainId: null }
const FOX = '1L53bUTBopXqDXSXjBdQXFV7jZ8FtdRZS5JoMjGq5z3Cv2zr'

const reserve = (o: Partial<MmReserve>): MmReserve => ({ assetId: 5, symbol: 'DOT', decimals: 10, supplied: '0', debt: '0', suppliedUsd: null, debtUsd: null, collateral: false, ...o })
const ry = (o: Partial<ReserveYield>): ReserveYield => ({ supplyApyPct: 0, borrowApyPct: 0, supplyIncentives: [], borrowIncentives: [], ...o })

function position(o: Partial<MoneyMarketPosition> = {}): MoneyMarketPosition {
  return {
    marketKey: 'core', market: 'Money Market', role: 'primary', defiSimSupported: true, blockHeight: 1, timestamp: '2026-09-25 00:00:00',
    totalCollateralBase: '3000000000000', totalDebtBase: '1000000000000', availableBorrowsBase: '0', liquidationThreshold: '7800', ltv: '6500',
    healthFactor: '1800000000000000000',
    reserves: [reserve({ assetId: 43, symbol: 'PRIME', decimals: 6, supplied: '30000000000', suppliedUsd: 30_000, collateral: true }), reserve({ assetId: 1000, symbol: 'HOLLAR', decimals: 18, debt: '1', debtUsd: 10_000 })],
    ...o,
  }
}

describe('reserve rates', () => {
  it('adds supply incentives and nets borrow incentives off the cost', () => {
    expect(reserveSupplyPct(ry({ supplyApyPct: 4, supplyIncentives: [{ rewardAsset: HDX, aprPct: 1.5 }] }))).toBeCloseTo(5.5)
    expect(reserveBorrowPct(ry({ borrowApyPct: 7, borrowIncentives: [{ rewardAsset: HDX, aprPct: 1 }] }))).toBeCloseTo(6)
  })
  it('is unknown when any term is unknown', () => {
    expect(reserveSupplyPct(ry({ supplyApyPct: 4, supplyIncentives: [{ rewardAsset: HDX, aprPct: null }] }))).toBeNull()
    expect(reserveBorrowPct(ry({ borrowApyPct: null }))).toBeNull()
    expect(reserveSupplyPct(undefined)).toBeNull()
  })
})

describe('netApy', () => {
  const reserves = [
    reserve({ assetId: 43, supplied: '1', suppliedUsd: 30_000 }),
    reserve({ assetId: 1000, debt: '1', debtUsd: 10_000 }),
  ]
  it('weights each side by USD over net and splits the parts', () => {
    const r = netApy(reserves, { 43: ry({ supplyApyPct: 4, supplyIncentives: [{ rewardAsset: HDX, aprPct: 2 }] }), 1000: ry({ borrowApyPct: 8, borrowIncentives: [{ rewardAsset: HDX, aprPct: 1 }] }) })
    // (30k × 6% − 10k × (8% − 1%)) / 20k = (1800 − 700) / 20k = 5.5%
    expect(r.netPct).toBeCloseTo(5.5)
    expect(r.supplyBasePct).toBeCloseTo(6)
    expect(r.supplyIncentivePct).toBeCloseTo(3)
    expect(r.borrowBasePct).toBeCloseTo(-4)
    expect(r.borrowIncentivePct).toBeCloseTo(0.5)
    expect(r.supplyBasePct + r.supplyIncentivePct + r.borrowBasePct + r.borrowIncentivePct).toBeCloseTo(r.netPct!)
  })
  it('propagates an unknown rate, a missing yield, an unpriced side, or a non-positive net as null', () => {
    const ok = { 43: ry({ supplyApyPct: 4 }), 1000: ry({ borrowApyPct: 8 }) }
    expect(netApy(reserves, { ...ok, 1000: ry({ borrowApyPct: null }) }).netPct).toBeNull()
    expect(netApy(reserves, { 43: ok[43] }).netPct).toBeNull()
    expect(netApy(reserves, undefined).netPct).toBeNull()
    expect(netApy([reserves[0], reserve({ assetId: 1000, debt: '1', debtUsd: null })], ok).netPct).toBeNull()
    expect(netApy([reserve({ assetId: 43, supplied: '1', suppliedUsd: 5_000 }), reserves[1]], ok).netPct).toBeNull()
    expect(netApy([], ok).netPct).toBeNull()
  })
  // The Hydration UI's total supply APY: a supplied yield-bearing token (vDOT
  // inside GDOT's pool, say) adds its own accrual to the reserve's rate.
  it('counts the supplied token\'s own yield from the supply composition', () => {
    const supply = { totalAprPct: 9, farms: [], components: [
      { kind: 'mm-supply' as const, aprPct: 4 },
      { kind: 'token-yield' as const, aprPct: 3, asset: HDX },
      { kind: 'mm-incentive' as const, aprPct: 2, asset: HDX },
    ] }
    const y = { 43: ry({ supplyApyPct: 4, supplyIncentives: [{ rewardAsset: HDX, aprPct: 2 }], supply }), 1000: ry({ borrowApyPct: 8 }) }
    expect(reserveSupplyPct(y[43])).toBe(9)
    const r = netApy(reserves, y)
    // (30k × 9% − 10k × 8%) / 20k = 9.5%, of which token yield 30k × 3% / 20k = 4.5%
    expect(r.netPct).toBeCloseTo(9.5)
    expect(r.supplyAccrualPct).toBeCloseTo(4.5)
    expect(r.supplyIncentivePct).toBeCloseTo(3)
    expect(netApy(reserves, { ...y, 43: ry({ ...y[43], supply: { ...supply, totalAprPct: null } }) }).netPct).toBeNull()
  })
  // The off-chain PRIME programme pays nobody with HOLLAR debt above its limit:
  // such an account's net APY leaves its rate out, and nothing else.
  it('leaves the rewards programme\'s rate out for an account it does not pay', () => {
    const supply = { totalAprPct: 10, farms: [], components: [
      { kind: 'mm-supply' as const, aprPct: 4 },
      { kind: 'mm-incentive' as const, aprPct: 2, asset: HDX },
      { kind: 'mm-incentive' as const, aprPct: 4, asset: HDX, incentiveSource: 'distributor' as const },
    ] }
    const y = { 43: ry({ supplyApyPct: 4, supplyIncentives: [{ rewardAsset: HDX, aprPct: 2 }, { rewardAsset: HDX, aprPct: 4, source: 'distributor' as const }], supply }), 1000: ry({ borrowApyPct: 8 }) }
    // Earning: (30k × 10% − 10k × 8%) / 20k = 11%; not: (30k × 6% − 800) / 20k = 5%.
    expect(netApy(reserves, y).netPct).toBeCloseTo(11)
    const r = netApy(reserves, y, { withoutProgramme: true })
    expect(r.netPct).toBeCloseTo(5)
    expect(r.supplyIncentivePct).toBeCloseTo(3)
    expect(r.supplyAccrualPct).toBeCloseTo(0)
  })
  it('ignores reserves the position does not hold', () => {
    const r = netApy([...reserves, reserve({ assetId: 99 })], { 43: ry({ supplyApyPct: 4 }), 1000: ry({ borrowApyPct: 8 }) })
    expect(r.netPct).toBeCloseTo((1200 - 800) / 20_000 * 100)
  })
})

describe('the PRIME rewards programme for an account it does not pay', () => {
  const rp = (status: string, reason: string | null) => ({ rewardAsset: { symbol: 'PRIME' }, assets: ['HUSDC', 'HUSDT'], maxHollarDebtUsd: '5.00', accounts: [{ status, reason }] })
  const paid = ry({ supplyApyPct: 6, supplyIncentives: [{ rewardAsset: HDX, aprPct: 4, source: 'distributor' }] })
  const husdc = reserve({ assetId: 1110, symbol: 'HUSDC', decimals: 6, supplied: '1000000', suppliedUsd: 1 })
  const yields = { 1110: paid, 5: ry({ supplyApyPct: 3 }) }
  it('states the Hydration app\'s notice to a supplier of the programme\'s assets, and nothing for an earning account', () => {
    expect(programmeNotice(rp('not-earning', 'hollar_debt'), [husdc], yields)).toBe('No PRIME rewards on HUSDC, HUSDT while this account has more than $5.00 of HOLLAR debt.')
    expect(programmeNotice(rp('not-earning', 'other'), [husdc], yields)).toBe('This account is excluded from PRIME rewards on HUSDC, HUSDT.')
    expect(programmeNotice(rp('earning', null), [husdc], yields)).toBeNull()
    expect(programmeNotice(undefined, [husdc], yields)).toBeNull()
  })
  // The programme's snapshot lists every HOLLAR borrower, supplier or not: the notice
  // is only for an account that has something there to not earn on.
  it('says nothing to an account that supplies none of the programme\'s assets', () => {
    const dot = reserve({ supplied: '1', suppliedUsd: 1 })
    expect(programmeNotice(rp('not-earning', 'hollar_debt'), [dot, reserve({ assetId: 1110, symbol: 'HUSDC', debt: '1' })], yields)).toBeNull()
    expect(programmeNotice(rp('not-earning', 'hollar_debt'), [], yields)).toBeNull()
  })
  it('knows a programme asset by its name while the rates load', () => {
    expect(programmeNotice(rp('not-earning', 'hollar_debt'), [husdc], undefined)).not.toBeNull()
    expect(programmeNotice(rp('not-earning', 'hollar_debt'), [reserve({ supplied: '1' })], undefined)).toBeNull()
  })
  it('takes the programme\'s incentive out of every reserve rate, and leaves other reserves as they are', () => {
    const supply = { totalAprPct: 10, farms: [], components: [
      { kind: 'mm-supply' as const, aprPct: 6 },
      { kind: 'mm-incentive' as const, aprPct: 4, asset: HDX, incentiveSource: 'distributor' as const },
    ] }
    const plain = ry({ supplyApyPct: 3 })
    const out = yieldsWithoutProgramme({ 110: ry({ supplyApyPct: 6, supplyIncentives: [{ rewardAsset: HDX, aprPct: 4, source: 'distributor' }], supply }), 5: plain })!
    expect(reserveSupplyPct(out['110'])).toBe(6)
    expect(out['110'].supplyIncentives).toEqual([])
    expect(out['110'].supply?.components.map(c => c.kind)).toEqual(['mm-supply'])
    expect(out['5']).toBe(plain)
  })
})

describe('parseHealthFactor', () => {
  it('reads 1e18 fixed point', () => {
    expect(parseHealthFactor('1420000000000000000')).toEqual({ value: 1.42, capped: false })
  })
  it('caps and marks huge, infinite and debt-free values', () => {
    expect(parseHealthFactor('115792089237316195423570985008687907853269984665640564039457584007913129639935')).toEqual({ value: HF_CAP, capped: true })
    expect(parseHealthFactor('inf')).toEqual({ value: HF_CAP, capped: true })
    expect(parseHealthFactor('1000000000000000000', '0')).toEqual({ value: HF_CAP, capped: true })
  })
  it('is null when unknown', () => {
    expect(parseHealthFactor('unknown').value).toBeNull()
    expect(parseHealthFactor('garbage').value).toBeNull()
    expect(parseHealthFactor(null).value).toBeNull()
  })
})

describe('earned per market (the User Revenue facts\' per-market slice)', () => {
  it('finds a market\'s slice: unread is undefined, read without facts is null (a real $0)', () => {
    const e = mockMoneyMarketEarned()
    expect(marketEarned(undefined, 'core')).toBeUndefined()
    expect(marketEarned(e, 'core')?.earnedUsd).toBe(1_874.25)
    expect(marketEarned(e, 'bil')).toBeNull()
  })
  it('groups the hover lending → token yield → pool fees under their subtotals, borrow interest apart', () => {
    const core = marketEarned(mockMoneyMarketEarned(), 'core')!
    const rows = earnedRows(core, (label, usd) => `${label} · ${usd}`)
    expect(rows.map(r => [r.group, r.label, r.pct, r.note ?? null])).toEqual([
      ['Lending interest · 512.4', 'PRIME lending interest', 512.4, null],
      ['Token yield · 1290.1', 'PRIME yield', 1_290.1, null],
      ['Pool fees · 71.75', 'DOT pool fees', 71.75, 'in DOT'],
    ])
    // The category subtotals add up to Earned.
    expect(core.lendingUsd + core.tokenYieldUsd + core.poolFeesUsd + core.otherUsd).toBeCloseTo(core.earnedUsd, 9)
    expect(paidRows(core).map(r => [r.label, r.pct])).toEqual([['HOLLAR borrow interest', 903.6]])
  })
  it('heads the card with Net earned = earned − interest paid, both sides and their parts on hover', () => {
    const core = marketEarned(mockMoneyMarketEarned(), 'core')!
    // Derived from an api without the field; the api's own figure wins when present.
    expect(netEarnedUsd(core)).toBeCloseTo(1_874.25 - 903.6, 9)
    expect(netEarnedUsd({ ...core, netEarnedUsd: 970.66 })).toBe(970.66)
    const rows = netEarnedRows(core, (label, usd) => `${label} · ${usd}`)
    expect(rows.map(r => [r.group, r.label, r.pct])).toEqual([
      ['Net earned = earned − interest paid', 'Earned', 1_874.25],
      ['Net earned = earned − interest paid', 'Interest paid', -903.6],
      ['Lending interest · 512.4', 'PRIME lending interest', 512.4],
      ['Token yield · 1290.1', 'PRIME yield', 1_290.1],
      ['Pool fees · 71.75', 'DOT pool fees', 71.75],
      ['Interest paid · -903.6', 'HOLLAR borrow interest', -903.6],
    ])
    // A market with nothing borrowed states a zero cost, never a negative zero.
    const noDebt = { ...core, paidUsd: 0, items: core.items.filter(i => i.category !== 'paid') }
    expect(netEarnedRows(noDebt, l => l).find(r => r.key === 'net-paid')?.pct).toBe(0)
    expect(netEarnedRows(noDebt, l => l).some(r => r.label === 'HOLLAR borrow interest')).toBe(false)
  })
  it('answers a reserve by either id it is named with — the aToken held or the reserve asset', () => {
    const idx = reserveEarnedIndex(marketEarned(mockMoneyMarketEarned(), 'gigahdx'))
    expect(idx.get(67)).toEqual({ earnedUsd: 64.2, paidUsd: 0 })
    expect(idx.get(670)).toBe(idx.get(67))
    expect(idx.get(1000)).toEqual({ earnedUsd: 0, paidUsd: 12.5 })
    expect(reserveEarnedIndex(null).size).toBe(0)
  })
})

describe('marketSeries', () => {
  it('starts at the market\'s first point, nulls reserve amounts before the floor and keeps the HF there', () => {
    const h = mockMoneyMarketHistory()
    const s = marketSeries(h, h.markets[0])
    const first = h.markets[0].points[0].i
    expect(s.dates[0]).toBe(h.dates[first])
    expect(s.supplied[0]).toBeNull()
    expect(s.hf[0]).not.toBeNull()
    expect(s.supplied[s.supplied.length - 1]).toBeGreaterThan(0)
    expect(Math.min(...s.hf.filter((v): v is number => v != null))).toBeLessThan(1.5)
  })
  it('charts the lowest health factor in each bucket, not the close', () => {
    const h = mockMoneyMarketHistory()
    const m = h.markets[0]
    const s = marketSeries(h, m)
    // Bucket 38 (38 % 7 === 3) dipped sharply below its close.
    const p = m.points.find(x => x.i === 38)!
    const k = s.dates.indexOf(h.dates[38])
    const close = Number(p.observation!.healthFactor) / 1e18
    expect(s.hf[k]).toBeCloseTo(Number(p.observation!.lowestHealthFactor) / 1e18, 9)
    expect(s.hf[k]).toBeCloseTo(close - MM_DIP, 6)
  })
  it('draws the market\'s own collateral and debt before the floor only, never blended', () => {
    const h = mockMoneyMarketHistory()
    const m = h.markets[0]
    const s = marketSeries(h, m)
    const floor = s.supplied.findIndex(v => v != null)
    expect(floor).toBeGreaterThan(0)
    const o = m.points[0].observation!
    expect(s.collateralChain[0]).toBeCloseTo(Number(o.totalCollateralBase) / 1e8, 6)
    expect(s.debtChain[0]).toBeCloseTo(Number(o.totalDebtBase) / 1e8, 6)
    // Exactly complementary: the chain lines exist where the reserve lines are unknown.
    s.supplied.forEach((v, k) => {
      expect(v == null).toBe(s.collateralChain[k] != null)
      expect(s.borrowed[k] == null).toBe(s.debtChain[k] != null)
    })
  })
  it('reads an absent bucket after the floor as an empty position', () => {
    const h = mockMoneyMarketHistory()
    const m = { ...h.markets[0], points: h.markets[0].points.filter(p => p.i !== 20) }
    const s = marketSeries(h, m)
    const k = s.dates.indexOf(h.dates[20])
    expect(s.supplied[k]).toBe(0)
    expect(s.hf[k]).toBeNull()
    expect(s.collateralChain[k]).toBeNull()
  })
})

describe('borrowCards', () => {
  it('uses the current markets, primary first', () => {
    const cards = borrowCards([position({ marketKey: 'gigahdx', market: 'GIGAHDX', role: 'supplemental' }), position()], mockMoneyMarketHistory(FOX))
    expect(cards.map(c => c.marketKey)).toEqual(['core', 'gigahdx'])
    expect(cards.every(c => c.current)).toBe(true)
  })
  it('derives closed cards from history when no current market remains', () => {
    const cards = borrowCards([], mockMoneyMarketHistory(FOX))
    expect(cards.map(c => [c.marketKey, c.current])).toEqual([['core', null], ['gigahdx', null]])
    expect(cards[1].stakingBacked).toBe(true)
    expect(borrowCards([], undefined)).toEqual([])
  })
})

describe('Looper positions', () => {
  const contract = (id: string) => ({ accountId: `0x${id}`, address: `0x${id.padStart(40, '0')}`, emoji: '🦊' })
  const looper = (id: string) => ({ id, contract: contract(id) })
  const own = position()
  const held = [position({ looper: looper('9') }), position({ looper: looper('12') })]

  it('gives each held position its own area, at its contract, after the account\'s own markets', () => {
    const areas = holderBorrowAreas({ address: FOX, markets: [own, ...held], defisimAddress: '0xf0' })
    expect(areas.map(a => [a.address, a.looper?.id, a.markets.length, a.defisimAddress])).toEqual([
      [FOX, undefined, 1, '0xf0'],
      [contract('9').address, '9', 1, contract('9').address],
      [contract('12').address, '12', 1, contract('12').address],
    ])
  })

  it('leaves a tag member\'s empty own area out and keeps the member on the position\'s card', () => {
    const member = { accountId: '0x01', address: FOX, emoji: '🦊' }
    const areas = tagBorrowAreas([{ account: member, markets: held }], [])
    expect(areas.map(a => [a.account?.address, a.looper?.id])).toEqual([[FOX, '9'], [FOX, '12']])
  })

  it('counts as closed the held positions no area shows', () => {
    const areas = holderBorrowAreas({ address: FOX, markets: held })
    expect(closedLoopers([looper('1'), looper('9'), looper('12')], areas).map(l => l.id)).toEqual(['1'])
    expect(closedLoopers(undefined, areas)).toEqual([])
  })

  it('names a position\'s card and links it to its contract', () => {
    const html = renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}><BorrowTab areas={holderBorrowAreas({ address: FOX, markets: [own, ...held] })} /></QueryClientProvider>)
    expect(html).toContain('Looper position #9</a>')
    expect(html).toContain(`href="/account/${contract('12').address}"`)
    expect(html.match(/data-market-key="core"/g)).toHaveLength(3)
  })

  const asset = (assetId: number, symbol: string) => ({ assetId, symbol, name: symbol, decimals: 12, parachainId: null, origin: null })
  const card = (extra: Partial<LooperPositionRef>, mm: Partial<MoneyMarketPosition> = {}) => renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}><BorrowTab areas={holderBorrowAreas({ address: FOX, markets: [own, position({ ...mm, looper: { ...looper('9'), ...extra } })] })} /></QueryClientProvider>)

  it('states the pair, the way it bets and the leverage', () => {
    const html = card({ pair: { collateral: asset(23, 'USDT'), debt: asset(34, 'ETH'), side: 'short' }, targetLeverage: 3 }, { totalSuppliedBase: '30000000000', totalCollateralBase: '30000000000', totalDebtBase: '20000000000' })
    expect(html).toContain('title="Holds USDT, borrows ETH"')
    expect(html).toContain('short ETH')
    expect(html).toMatch(/Leverage<\/span><span class="v">3×<\/span>/)
    expect(html).toContain('opened for 3×')
    // The account's own market is no leveraged position.
    expect(html.match(/>Leverage</g)).toHaveLength(1)
  })

  it('says what a position is in the middle of, and why it stopped', () => {
    expect(card({ state: { status: 'active' } })).not.toMatch(/badge (pending|fail)/)
    expect(card({ state: { status: 'building' }, targetLeverage: 4 })).toMatch(/badge pending">building<[\s\S]*of 4×/)
    const html = card({ state: { status: 'paused', work: 'closing', reason: 'tailUnfunded' } })
    expect(html).toContain('badge fail">paused<')
    expect(html).toContain('Paused while closing: there is still debt to repay. Only its owner can continue it.')
  })

  it('takes a step that is long past its time for a stop', () => {
    const state = { status: 'building', stepBy: 1_000 } as const
    expect(looperStatus(state, 1_060)).toEqual({ label: 'building', paused: false })
    expect(looperStatus(state, 2_000)).toMatchObject({ paused: true, note: 'Paused while building up: a swap took too long. Only its owner can continue it.' })
    // A reason newer than this list still reads as a stop.
    expect(looperStatus({ status: 'paused' }, 0)?.note).toBe('Paused. Only its owner can continue it.')
  })

  it('tells two factories\' positions of one number apart', () => {
    const other = position({ looper: { id: '9', contract: contract('77') } })
    expect(holderBorrowAreas({ address: FOX, markets: [...held, other] }).filter(a => a.looper?.id === '9')).toHaveLength(2)
  })
})

describe('<BorrowTab>', () => {
  function render(areas: Parameters<typeof BorrowTab>[0]['areas'], seed: Record<string, unknown>, showOwner = false) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    qc.setQueryData(['explorer-yields'], { asOf: '', feeWindow: '30d', omnipool: {}, stableswap: {}, xyk: {}, uniswapV3: {}, moneyMarket: mockMoneyMarketYields() })
    for (const [addr, data] of Object.entries(seed)) {
      qc.setQueryData(['money-market-history', addr], data)
      qc.setQueryData(['money-market-earned', addr], mockMoneyMarketEarned())
    }
    return renderToStaticMarkup(<QueryClientProvider client={qc}><BorrowTab areas={areas} showOwner={showOwner} /></QueryClientProvider>)
  }

  it('renders one card per market, DefiSim per simulable market, and with several cards every one collapsed', () => {
    const html = render([{ address: FOX, markets: [position(), position({ marketKey: 'gigahdx', market: 'GIGAHDX', role: 'supplemental', defiSimSupported: true, stakingBacked: true })], defisimAddress: '0xabc' }], { [FOX]: mockMoneyMarketHistory(FOX) })
    expect(html.match(/data-market-key="core"/g)).toHaveLength(1)
    expect(html.match(/data-market-key="gigahdx"/g)).toHaveLength(1)
    // Each isolated market links DefiSim opened on that market.
    expect(html.match(/Open in DefiSim/g)).toHaveLength(2)
    expect(html).toContain('defisim.neckwork.net/?address=0xabc&amp;market=HYDRATION_MAIN')
    expect(html).toContain('defisim.neckwork.net/?address=0xabc&amp;market=HYDRATION_GIGAHDX')
    // Collapsed: the summary (HF, LTV bar, KPIs) stays; no reserves table, no charts.
    expect(html.match(/class="bw-rule"[^>]*aria-expanded="false"/g)).toHaveLength(2)
    expect(html).not.toMatch(/class="bw-rule[^"]*"[^>]*aria-expanded="true"/)
    expect(html).not.toContain('data-chart="')
    expect(html).not.toContain('bw-tbl')
    expect(html.match(/class="bw-risk"/g)).toHaveLength(2)
    expect(html.match(/class="bw-hf"/g)).toHaveLength(2)
    // Net earned (earned − interest paid) is the market's slice of the User Revenue
    // facts, its breakdown on hover; paid beside it.
    expect(html).toContain('<span class="k">Net earned</span>')
    expect(html).not.toContain('<span class="k">Earned</span>')
    expect(html).not.toContain('Interest earned')
    expect(html).toContain('$971') // core: 1,874.25 − 903.60
    expect(html).toContain('$51.70') // gigahdx: 64.20 − 12.50
    expect(html).not.toContain('$1.87k')
    // Net earned already nets the borrow interest off: no separate Interest paid figure.
    expect(html).not.toContain('<span class="k">Interest paid</span>')
    expect(html).toContain('Show details &amp; history')
    // The collapsed rule names what is inside: reserve count and the history span.
    expect(html).toContain('2 assets · since ' + mockMoneyMarketHistory(FOX).dates[4].slice(0, 10))
    expect(html).toContain('/67/icon')
  })

  it('opens a lone card with its details and history, closed reserves behind a toggle', () => {
    const html = render([{ address: FOX, markets: [position()] }], { [FOX]: mockMoneyMarketHistory(FOX) })
    expect(html.match(/class="bw-rule"[^>]*aria-expanded="true"/g)).toHaveLength(1)
    expect(html.match(/data-chart="history"/g)).toHaveLength(1)
    expect(html).toContain('Hide details &amp; history')
    // Only current reserves are rows; the ones this position no longer holds (DOT,
    // and USDT, closed mid-window) wait behind the toggle.
    expect(html).toContain('>PRIME<')
    expect(html).not.toContain('>USDT<')
    expect(html).not.toContain('>DOT<')
    expect(html).toMatch(/class="bw-rule bw-rule-sub"[^>]*aria-expanded="false"/)
    expect(html).toContain('Show 2 past assets<')
    // One chart: USD on the axis, the lowest HF per bucket on its own unlabelled
    // scale, the pre-floor chain series — every sub-note on one line; no HF
    // bands, no date labels (the tooltip names the date).
    expect(html).toContain('Supplied, borrowed &amp; health factor')
    expect(html).toContain('lowest value of each period')
    expect(html.match(/class="bw-chart-note"/g)).toHaveLength(1)
    expect(html).toContain('data-series="hf"')
    // The liquidation zone under $0, where HF 1 meets the floor line.
    expect(html).toContain('class="mlc-floor-zone"')
    expect(html).not.toContain('liquidation</text>')
    expect(html).not.toMatch(/>(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) /)
    expect(html).toContain('data-series="colChain"')
    expect(html).toContain('data-series="debtChain"')
    expect(html).toContain('stroke-dasharray="5 4"')
    expect(html).toContain('show only collateral and debt')
    // The chart carries the card's zoom window.
    expect(html.match(/data-zoom-key="zmm-core"/g)).toHaveLength(1)
  })

  it('offers DefiSim only for markets it can simulate', () => {
    const html = render([{ address: FOX, markets: [
      position({ marketKey: 'bil', market: 'BIL', role: 'supplemental', defiSimSupported: true, stakingBacked: false }),
      // An env-configured market DefiSim has no id for.
      position({ marketKey: 'market4', market: 'Other', role: 'supplemental', defiSimSupported: false, stakingBacked: false }),
    ], defisimAddress: '0xabc' }], { [FOX]: mockMoneyMarketHistory(FOX) })
    expect(html.match(/Open in DefiSim/g)).toHaveLength(1)
    expect(html).toContain('market=HYDRATION_BIL')
  })

  it('renders history-only markets as closed cards, collapsed when there are several', () => {
    const html = render([{ address: FOX, markets: [] }], { [FOX]: mockMoneyMarketHistory(FOX) })
    expect(html.match(/bw-closed-badge/g)).toHaveLength(2)
    expect(html).not.toContain('Open in DefiSim')
    expect(html.match(/class="bw-rule"[^>]*aria-expanded="false"/g)).toHaveLength(2)
    expect(html).toContain('4 past assets')
  })

  it('opens a lone history-only card, with every (closed) reserve behind the toggle', () => {
    const html = render([{ address: '0xdef', markets: [] }], { '0xdef': mockMoneyMarketHistory('0xdef') })
    expect(html.match(/bw-closed-badge/g)).toHaveLength(1)
    expect(html.match(/data-chart="/g)).toHaveLength(1)
    expect(html).not.toContain('bw-tbl')
    expect(html).toContain('Show 4 past assets')
  })

  it('names each member on a tag, draws no chart while every card is collapsed, and loads the KPI summary', () => {
    const acc = (address: string) => ({ accountId: address, address, emoji: '🦊', tag: null })
    const html = render([
      { address: FOX, account: acc(FOX), markets: [position()] },
      { address: '0xdef', account: acc('0xdef'), markets: [position()] },
    ], {}, true)
    expect(html.match(/data-market-key="core"/g)).toHaveLength(2)
    expect(html).toContain('data-address="0xdef"')
    expect(html).not.toContain('data-chart="')
    // The KPI row's history-backed figures are loading, never a dash that reads as "none".
    expect(html).toContain('<span class="k">Net earned</span><span class="v"><span class="muted">…</span>')
  })
})

// The history files a reserve under its underlying and carries the aToken beside
// it, while a current row names a supplied reserve by the aToken held (aDOT) and a
// debt-only one by the asset owed (DOT): the join answers to both ids, so a reserve
// still held never doubles as a "closed" one and its interest lands on its own row.
describe('borrow history charts', () => {
  it('draws one chart on the card\'s zoom window, told apart per member on a tag', () => {
    const h = mockMoneyMarketHistory(FOX)
    const html = renderToStaticMarkup(<BorrowHistoryCharts history={h} market={h.markets[0]} address={FOX} zoomKey="zmm-core-3cv2zr" />)
    expect(html.match(/data-zoom-key="zmm-core-3cv2zr"/g)).toHaveLength(1)
    const acc = { accountId: FOX, address: FOX, emoji: '🦊', tag: null }
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    qc.setQueryData(['money-market-history', FOX], h)
    const tag = renderToStaticMarkup(<QueryClientProvider client={qc}><BorrowTab areas={[{ address: FOX, account: acc, markets: [position()] }]} showOwner /></QueryClientProvider>)
    expect(tag.match(/data-zoom-key="zmm-core-3cv2zr"/g)).toHaveLength(1)
  })
  it('without any health factor draws the exposure lines alone, with no right axis', () => {
    const h = mockMoneyMarketHistory(FOX)
    const m = h.markets[0]
    const noHf = { ...m, points: m.points.map(p => ({ ...p, observation: p.observation && { ...p.observation, lowestHealthFactor: '' } })) }
    const html = renderToStaticMarkup(<BorrowHistoryCharts history={h} market={noHf} address={FOX} zoomKey="zmm-core" />)
    expect(html).toContain('Supplied vs borrowed')
    expect(html).not.toContain('Health factor')
    expect(html).not.toContain('data-series="hf"')
    expect(html).not.toContain('mlc-floor')
  })
  it('refines a zoom window to the same lines on the finer grid', () => {
    const h = mockMoneyMarketHistory(FOX)
    const c = { supplied: 's', borrowed: 'b', healthFactor: 'h' }
    const w = windowedMarketSeries(h, 'core')!
    expect(w.dates).toEqual(marketSeries(h, h.markets[0]).dates)
    // The line set is decided by the base view, so a window carries the same keys.
    expect(exposureLines(w, true, c).map(l => l.key)).toEqual(['sup', 'debt', 'colChain', 'debtChain'])
    expect(exposureLines(w, false, c).map(l => l.key)).toEqual(['sup', 'debt'])
    expect(exposureLines(w, true, c).filter(l => l.dashed).map(l => l.key)).toEqual(['colChain', 'debtChain'])
    expect(healthFactorLines(w, c).map(l => l.key)).toEqual(['hf'])
    for (const l of [...exposureLines(w, true, c), ...healthFactorLines(w, c)]) expect(l.values).toHaveLength(w.dates.length)
    // A window in which the market has no point, or an unknown market, refines nothing.
    expect(windowedMarketSeries(h, 'nope')).toBeNull()
    expect(windowedMarketSeries({ ...h, dates: h.dates.slice(0, 1) }, 'core')).toBeNull()
  })
})

describe('reserveRows', () => {
  const DOT = { assetId: 5, symbol: 'DOT', name: 'Polkadot', decimals: 10, parachainId: null }
  const ADOT = { assetId: 1001, symbol: 'aDOT', name: null, decimals: 10, parachainId: null }
  const HOLLAR = { assetId: 1000, symbol: 'HOLLAR', name: null, decimals: 18, parachainId: null }
  const GETH = { assetId: 420, symbol: 'GETH', name: 'GIGAETH', decimals: 18, parachainId: null }
  const hist = (asset: MoneyMarketHistoryReserve['asset'], aToken: MoneyMarketHistoryReserve['aToken'], earnedUsd: number, paidUsd = 0): MoneyMarketHistoryReserve =>
    ({ asset, aToken, reserveAddress: `0x${asset.assetId}`, points: [], interest: { interestEarned: '1', interestPaid: '0', interestEarnedUsd: earnedUsd, interestPaidUsd: paidUsd, interestIncomplete: false } })
  const market = { marketKey: 'core', reserves: [hist(DOT, ADOT, 94), hist(HOLLAR, null, 0, 12), hist(GETH, null, 3)] } as unknown as MoneyMarketHistoryMarket
  const spec = { marketKey: 'core', label: 'Money Market', role: 'primary' as const, stakingBacked: false, current: position({ reserves: [
    reserve({ assetId: 1001, symbol: 'aDOT', decimals: 10, supplied: '50', suppliedUsd: 5, collateral: true }),
    reserve({ assetId: 1000, symbol: 'HOLLAR', decimals: 18, debt: '7', debtUsd: 7 }),
  ] }) }

  it('matches a supplied reserve shown as its aToken to the history filed under the underlying, and closes only what no current row claimed', () => {
    // Earned / paid come from the earned read, keyed by the reserve asset or the aToken; a reserve it names nothing for reads $0.
    const earned = new Map([[5, { earnedUsd: 94, paidUsd: 0 }], [1001, { earnedUsd: 94, paidUsd: 0 }], [1000, { earnedUsd: 0, paidUsd: 12 }]])
    const rows = reserveRows(spec, market, earned)
    expect(rows.map(r => [r.asset.symbol, r.closed, r.interest?.earnedUsd ?? null, r.interest?.paidUsd ?? null]))
      .toEqual([['aDOT', false, 94, 0], ['HOLLAR', false, 0, 12], ['GETH', true, 0, 0]])
    // Unread: no figure, never a $0.
    expect(reserveRows(spec, market).every(r => r.interest === null)).toBe(true)
  })
  it('lists every history reserve as closed when nothing is held now', () => {
    const rows = reserveRows({ ...spec, current: null }, market)
    expect(rows.map(r => [r.asset.symbol, r.closed])).toEqual([['DOT', true], ['HOLLAR', true], ['GETH', true]])
  })
})

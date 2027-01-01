import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'
import type { OracleSourceRef, OraclesOverview } from '../src/services/oracleService.ts'

const { getOraclesOverview, indexedRawHead, cutoffHeightForWindow } = vi.hoisted(() => ({
  getOraclesOverview: vi.fn(), indexedRawHead: vi.fn(), cutoffHeightForWindow: vi.fn(),
}))
vi.mock('../src/services/oracleService.ts', async importOriginal => ({ ...await importOriginal<object>(), getOraclesOverview }))
vi.mock('../src/services/explorerService.ts', async importOriginal => ({ ...await importOriginal<object>(), indexedRawHead, cutoffHeightForWindow }))

import { ORACLE_TOPICS } from '../src/services/oracleDecode.ts'
import { currentOracleWatch, feedSilence, initOracleWatch, resetOracleWatchForTests, watchedSubjects, type OracleWatchView } from '../src/services/oracleWatch.ts'

const POOL = '0x1b02e051683b5cfac5929c25e84adb26ecf87b38'
const address = (id: number) => '0x' + '0'.repeat(30) + '01' + id.toString(16).padStart(8, '0')
const asset = (assetId: number, symbol: string, name = symbol) => ({ assetId, symbol, name, decimals: 10, parachainId: null }) as OraclesOverview['pegs'][number]['asset']
const contract = (n: number) => '0x' + String(n).repeat(40)
const push = (n: number, label: string, over: Partial<OracleSourceRef> = {}): OracleSourceRef => ({
  address: contract(n), kind: 'push', label, feedId: contract(n), provider: null, value: '1', updatedAt: null, ageSec: 0, status: 'live', note: null, ...over,
})
const composite = (...components: OracleSourceRef[]): OracleSourceRef => ({ ...push(9, 'composite'), kind: 'composite', feedId: null, components })
const reserve = (id: number, symbol: string, source: OracleSourceRef, name?: string) =>
  ({ asset: asset(id, symbol, name), reserve: address(id), oraclePrice: '1', marketPrice: 1, marketNote: null, deviationPct: 0, source })

const DOT_USD = push(1, 'DOT/USD'), USDC_USD = push(2, 'USDC/USD'), EUR_USD = push(3, 'EUR/USD · Short'), VDOT_DOT = push(4, 'vDOT/DOT × discount')
const overview = (over: Partial<OraclesOverview> = {}) => ({
  markets: [
    { key: 'core', label: 'Main', oracle: null, fallbackOracle: null, reserves: [
      reserve(5, 'DOT', DOT_USD), reserve(15, 'vDOT', composite(VDOT_DOT, DOT_USD)),
      reserve(22, 'USDC', USDC_USD, 'USD Coin (Polkadot)'), reserve(21, 'USDC', USDC_USD, 'USD Coin (Wormhole)'),
    ] },
    { key: 'gigahdx', label: 'GIGAHDX', oracle: null, fallbackOracle: null, reserves: [reserve(5, 'DOT', DOT_USD)] },
    { key: 'unknown', label: 'No such market', oracle: null, fallbackOracle: null, reserves: [reserve(0, 'HDX', DOT_USD)] },
  ],
  pegs: [
    { pool: asset(100, '2-Pool'), poolAssets: [], asset: asset(44, 'EURC'), peg: '1', source: EUR_USD },
    { pool: asset(101, '2-Pool'), poolAssets: [], asset: asset(45, 'OLD'), peg: '1', source: push(5, 'set once', { status: 'static' }) },
  ],
  feeds: [], ema: [], asOf: { liveReadAt: null, liveBlock: null, indexedHead: null, now: '2026-09-01T00:00:00.000Z' },
  ...over,
}) as unknown as OraclesOverview

describe('watchedSubjects', () => {
  it('takes an asset once, by its first market, and only from a market it knows', () => {
    expect(watchedSubjects(overview()).prices.map(r => r.id)).toEqual(['core:5', 'core:15', 'core:22', 'core:21'])
  })
  it('compares an asset nobody trades with the one that tracks the same coin, while nobody trades it', () => {
    const of = (marketPrice: number | null) => watchedSubjects(overview({ markets: [{ key: 'core', label: 'Main', oracle: null, fallbackOracle: null, reserves: [
      { ...reserve(19, 'WBTC', push(6, 'WBTC/USD')), marketPrice }, reserve(1000765, 'tBTC', push(7, 'tBTC/USD')),
    ] }] })).prices[0]
    expect(of(null)).toMatchObject({ id: 'core:19', priceId: 1000765, comparedWith: { symbol: 'tBTC' } })
    expect(of(50_000)).toMatchObject({ priceId: 19, comparedWith: null })
  })
  it('takes a pool’s pegged asset by its USD feed, unless a market’s reserve covers it or the peg is a ratio', () => {
    const peg = (id: number, symbol: string, source: OracleSourceRef) => ({ pool: asset(100, '2-Pool'), poolAssets: [], asset: asset(id, symbol), peg: '1', source })
    const feed = (n: number) => ({ feedId: contract(n), decimals: 18 }) as OraclesOverview['feeds'][number]
    const { prices } = watchedSubjects(overview({
      feeds: [feed(1), feed(4), feed(6)],
      pegs: [peg(1000625, 'sUSDe', push(6, 'sUSDe/USD')), peg(5, 'DOT', DOT_USD), peg(77, 'ratio', VDOT_DOT), peg(78, 'unread', push(8, 'X/USD'))],
    }))
    expect(prices.slice(4)).toMatchObject([{ id: 'peg:1000625', oracle: { feedId: contract(6), decimals: 18 }, baseId: null }])
  })
  it('names a reserve that stands for no asset', () => {
    const juicer = { ...reserve(1, 'Synthetic', push(6, 'Constant')), reserve: contract(7) }
    const o = overview()
    expect(watchedSubjects({ ...o, markets: [{ ...o.markets[0], reserves: [juicer] }] })).toMatchObject({ prices: [], unpriced: [{ symbol: 'Synthetic' }] })
  })
  it('judges a reserve priced through another one beside it', () => {
    const by = Object.fromEntries(watchedSubjects(overview()).prices.map(r => [r.id, r.baseId]))
    expect(by).toEqual({ 'core:5': null, 'core:15': 'core:5', 'core:22': null, 'core:21': null })
  })
  it('watches the pegs’ feeds and the stablecoins’, but no value that was set once', () => {
    expect(watchedSubjects(overview()).feeds.map(f => [f.label, f.assets.map(a => a.symbol)])).toEqual([['EUR/USD', ['EURC']], ['USDC/USD', ['USDC']]])
  })
})

describe('feedSilence', () => {
  const HOUR = 3600
  const feed = (over: object) => ({
    feedId: contract(1), pair: 'DOT/USD', status: 'live', updatedAt: '2026-08-31T20:00:00.000Z', cadence: { longestGapSec: 2 * HOUR, silentAfterSec: 4 * HOUR },
    consumers: [
      { kind: 'reserve', market: 'core', asset: asset(5, 'DOT') }, { kind: 'reserve', market: 'gigahdx', asset: asset(5, 'DOT') },
      { kind: 'peg', pool: asset(100, '2-Pool'), asset: asset(5, 'DOT') },
    ], ...over,
  }) as unknown as OraclesOverview['feeds'][number]
  const rows = (...feeds: OraclesOverview['feeds']) => feedSilence(overview({ feeds }))

  it('calls a feed silent once it is past its limit, as of the overview’s build', () => {
    expect(rows(feed({}))).toEqual([{
      feedId: contract(1), label: 'DOT/USD', usedBy: [asset(5, 'DOT'), asset(100, '2-Pool')], updatedAt: '2026-08-31T20:00:00.000Z', longestGapSec: 2 * HOUR, silent: false,
    }])
    expect(rows(feed({ updatedAt: '2026-08-31T19:59:54.000Z' }))[0].silent).toBe(true)
  })
  it('keeps a feed that has been quiet for a month, and leaves out what nothing uses or was set once', () => {
    expect(rows(feed({ status: 'retired', updatedAt: '2026-07-01T00:00:00.000Z' }), feed({ consumers: [] }), feed({ status: 'static' })).map(r => r.silent)).toEqual([true])
  })
  it('watches the rate Bifrost sends, but no average of trades made here', () => {
    const source = (name: string, label: string) => ({
      source: name, label, pairRows: [{ ...feed({}), feedId: `ema:${name}:5-15`, assetA: asset(5, 'DOT'), assetB: asset(15, 'vDOT'), longestGapSec: HOUR, silentAfterSec: 2 * HOUR }],
    }) as unknown as OraclesOverview['ema'][number]
    expect(feedSilence(overview({ ema: [source('bifrosto', 'Bifrost'), source('omnipool', 'Omnipool')] }))).toMatchObject([{ feedId: 'ema:bifrosto:5-15', label: 'Bifrost vDOT/DOT', silent: true }])
  })
})

/* One block a minute: block 1000 + m is minute m. */
const T0 = 1_788_220_800
const BLOCK0 = 1000
type Series = (m: number) => number
let price: Record<number, Series>, oracle: Record<number, Series>
let steps: { m: number; feed: string; value: number }[]
let balances: { account: string; asset: string; points: [number, number][] }[]
let head: number
const queries: { tag: string; lo: number }[] = []

const client = {
  query: async ({ query_params: p, clickhouse_settings: s }: { query_params: Record<string, never>; clickhouse_settings: { log_comment: string } }) => {
    const tag = s.log_comment.split(':')[1]
    queries.push({ tag, lo: Number(p.lo ?? 0) })
    const range = (series: Series): [number, number][] => {
      const out: [number, number][] = []
      for (let b = Number(p.lo) + 1; b <= Number(p.hi); b++) {
        const m = b - BLOCK0, t = T0 + m * 60
        if (m >= 0 && t < Number(p.to) && t >= Number(p.from ?? 0)) out.push([t, series(m)])
      }
      return out
    }
    const rows = (): unknown[] => {
      if (tag === 'senders') return balances.filter(b => (p.accounts as string[]).includes(b.account))
      if (tag === 'head') return [{ b: head, t: T0 + (head - BLOCK0) * 60 + 30 }]
      if (tag === 'market') return (p.ids as number[]).filter(id => price[id]).map(id => ({ id, minutes: range(price[id]) }))
      if (tag === 'oracle') {
        return Object.keys(oracle).filter(id => (p.reserves as string[]).includes(address(Number(id))))
          .map(id => ({ pool: POOL, reserve: address(Number(id)), minutes: range(oracle[Number(id)]) }))
      }
      return steps.filter(x => BLOCK0 + x.m > Number(p.lo) && BLOCK0 + x.m <= Number(p.hi) && (p.contracts as string[]).includes(x.feed)).map(x => ({
        b: BLOCK0 + x.m, e: 0, t: T0 + x.m * 60, c: x.feed, topic0: ORACLE_TOPICS.priceUpdated,
        topics: [ORACLE_TOPICS.priceUpdated], data: '0x' + Math.round(x.value * 1e8).toString(16).padStart(64, '0') + '0'.repeat(64),
      }))
    }
    return { json: async () => rows() }
  },
} as unknown as ClickHouseClient

const DAY = 1440
const NOW = 3 * DAY
/** The view with the indexed head at minute `m`; the first call after a reset replays behind the caller. */
async function viewAt(m: number): Promise<OracleWatchView> {
  head = BLOCK0 + m
  vi.setSystemTime(Date.now() + 20_000)
  await currentOracleWatch()
  await vi.waitFor(async () => { expect((await currentOracleWatch())?.block).toBe(head) })
  return (await currentOracleWatch())!
}
const rowOf = (v: OracleWatchView, id: string) => v.deviations.find(d => d.id === id)!

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: (T0 + NOW * 60) * 1000 })
  resetOracleWatchForTests()
  initOracleWatch(client)
  getOraclesOverview.mockReset().mockImplementation(async () => overview())
  indexedRawHead.mockReset().mockImplementation(async () => head)
  cutoffHeightForWindow.mockReset().mockResolvedValue(BLOCK0 - 1)
  queries.length = 0
  steps = []
  balances = []
  price = { 5: () => 4, 15: () => 6, 22: () => 1, 21: () => 1 }
  oracle = { 5: () => 4, 15: () => 6, 22: () => 1, 21: () => 1 }
})
afterEach(() => { vi.useRealTimers(); resetOracleWatchForTests() })

describe('currentOracleWatch', () => {
  it('is null until the history has been replayed', async () => {
    head = BLOCK0 + NOW
    expect(await currentOracleWatch()).toBeNull()
    expect((await viewAt(NOW)).deviations).toHaveLength(4)
  })

  it('reports a crossing with both prices, and tells two assets of one symbol apart', async () => {
    oracle[22] = m => (m >= NOW - 30 ? 0.99 : 1)
    const v = await viewAt(NOW)
    expect(v.deviations[0]).toMatchObject({ id: 'core:22', name: 'USDC (Polkadot)', oraclePrice: 0.99, marketPrice: 1, episode: { side: 'below' } })
    expect(v.deviations[0].deviationPct).toBeCloseTo(-1)
    expect(v.recent).toMatchObject([{ kind: 'deviation', name: 'USDC (Polkadot)', side: 'below', endedAt: null }])
    expect(rowOf(v, 'core:21').episode).toBeNull()
  })

  it('reports a base’s deviation once, not again for what is priced through it', async () => {
    oracle[5] = m => (m >= NOW - 30 ? 3.9 : 4)
    oracle[15] = m => (m >= NOW - 30 ? 5.85 : 6)
    const v = await viewAt(NOW)
    expect(rowOf(v, 'core:5').episode?.side).toBe('below')
    expect(rowOf(v, 'core:15')).toMatchObject({ base: { symbol: 'DOT' }, episode: null })
    expect(rowOf(v, 'core:15').totalPct).toBeCloseTo(-2.5)
    expect(rowOf(v, 'core:15').deviationPct).toBeCloseTo(0)
  })

  it('reports a feed that jumps back and forth', async () => {
    steps = Array.from({ length: 9 }, (_, i) => ({ m: NOW - 90 + i * 10, feed: contract(3), value: i % 2 ? 1.003 : 1 }))
    const v = await viewAt(NOW)
    expect(v.jitter[0]).toMatchObject({ label: 'EUR/USD', episode: { peak: { turns: 7 } } })
    expect(v.jitter[1]).toMatchObject({ label: 'USDC/USD', episode: null })
  })

  it('reaches the same state by following along as by replaying it all', async () => {
    price[5] = m => 4 + 0.02 * Math.sin(m / 50)
    oracle[22] = m => (m >= NOW + 5 && m < NOW + 40 ? 1.01 : 1)
    steps = Array.from({ length: 12 }, (_, i) => ({ m: NOW - 30 + i * 9, feed: contract(3), value: i % 2 ? 1.003 : 1 }))
    await viewAt(NOW)
    queries.length = 0
    for (const m of [NOW + 1, NOW + 7, NOW + 20, NOW + 90]) await viewAt(m)
    expect(queries.filter(q => q.tag === 'market')).toHaveLength(4)
    expect(Math.min(...queries.filter(q => q.tag === 'market').map(q => q.lo))).toBeGreaterThan(BLOCK0 + NOW - 100)
    const followed = await viewAt(NOW + 120)
    resetOracleWatchForTests()
    initOracleWatch(client)
    expect(followed).toEqual(await viewAt(NOW + 120))
    expect(followed.recent.map(e => e.kind).sort()).toEqual(['deviation', 'jitter'])
  })

  it('leaves out a reserve whose oracle or market price is missing or has stopped', async () => {
    delete price[21]
    const stop = oracle[15]
    await viewAt(NOW)
    delete oracle[15]
    expect((await viewAt(NOW + 60)).deviations.map(d => d.id)).toContain('core:15')
    expect((await viewAt(NOW + 400)).deviations.map(d => d.id).sort()).toEqual(['core:22', 'core:5'])
    oracle[15] = stop
  })

  it('says how long the gas of whoever sends the prices lasts', async () => {
    const account = { accountId: '0xa1', address: '0xa1' }
    const at = new Date((T0 + NOW * 60) * 1000).toISOString()
    getOraclesOverview.mockImplementation(async () => overview({
      feeds: [{ feedId: contract(1), pair: 'DOT/USD', status: 'live', updatedAt: at, cadence: {}, consumers: [{ kind: 'reserve', asset: asset(5, 'DOT') }], pushers: [{ account, updates: 9, lastAt: at }] }] as unknown as OraclesOverview['feeds'],
      asOf: { liveReadAt: null, liveBlock: null, indexedHead: 1, now: at },
    }))
    const t = T0 + NOW * 60
    balances = [{ account: '0xa1', asset: '20', points: [[t - 3 * 86_400, 4e15], [t - 2.5 * 86_400, 3e15], [t - 1.5 * 86_400, 2e15], [t - 3600, 1e15]] }]
    const v = await viewAt(NOW)
    expect(v.senders).toMatchObject([{ account, feeds: ['DOT/USD'], low: true }])
    expect(v.senders[0].daysLeft).toBeCloseTo(1)
    expect(v.rules.gasDays).toBe(2)
  })

  it('names what it holds against nothing', async () => {
    delete price[21]
    expect((await viewAt(NOW)).unchecked.map(a => a.name)).toEqual(['USD Coin (Wormhole)'])
  })

  it('reads a pegged asset’s oracle price from the feed, whose last update stands until the next', async () => {
    getOraclesOverview.mockImplementation(async () => overview({
      feeds: [{ feedId: contract(6), decimals: 8, consumers: [] }] as unknown as OraclesOverview['feeds'],
      pegs: [{ pool: asset(100, '2-Pool'), poolAssets: [], asset: asset(1000625, 'sUSDe'), peg: '1', source: push(6, 'sUSDe/USD') }],
    }))
    price[1000625] = () => 1.2
    steps = [{ m: 10, feed: contract(6), value: 1.2 }, { m: NOW + 30, feed: contract(6), value: 1.224 }]
    expect(rowOf(await viewAt(NOW), 'peg:1000625')).toMatchObject({ oraclePrice: 1.2, episode: null })
    const v = rowOf(await viewAt(NOW + 60), 'peg:1000625')
    expect(v.deviationPct).toBeCloseTo(2)
    expect(v).toMatchObject({ oraclePrice: 1.224, episode: { side: 'above' } })
    resetOracleWatchForTests()
    initOracleWatch(client)
    expect(rowOf(await viewAt(NOW + 60), 'peg:1000625')).toEqual(v)
  })

  it('keeps the last view when a read fails', async () => {
    const before = await viewAt(NOW)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    indexedRawHead.mockRejectedValue(new Error('down'))
    vi.setSystemTime(Date.now() + 20_000)
    expect(await currentOracleWatch()).toBe(before)
    expect(error).toHaveBeenCalled()
    error.mockRestore()
  })
})

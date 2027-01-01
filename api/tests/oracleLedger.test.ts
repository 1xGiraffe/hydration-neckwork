import { beforeEach, describe, expect, it, vi } from 'vitest'

// The oracle service's ledgers against a fake ClickHouse: the EMA load pages a pair by a
// keyset however many rows it holds, a load that fails half way leaves nothing behind
// for its retry to count twice, and a row inserted below a settled floor is picked up by
// a reload. Plus the two pure pieces the review fixed: which consumer the market overlay
// follows, and when an EMA adapter's label may state an orientation.
const HEAD = 1_000_000
vi.mock('../src/services/explorerService.ts', () => ({
  accountRef: (id: string) => ({ accountId: id, address: id }),
  cutoffHeightForWindow: async () => 0,
  ensurePriceState: async () => ({ map: new Map(), oracleFilled: new Set(), gen: 1, head: HEAD, base: null }),
  indexedRawHead: async () => HEAD,
  priceIsOracleFallback: () => false,
}))
vi.mock('../src/services/poolService.ts', () => ({ decodePegSource: () => null }))

const svc = await import('../src/services/oracleService.ts')
const { __testing, ensureEmaLedger, feedSubjects, adapterEmaLabel, EMA_PAGE_ROWS } = svc

const BIG = { source: '0x6f6d6e69706f6f6c', asset_a: 0, asset_b: 1, n: Math.floor(EMA_PAGE_ROWS * 2.4) }
const SMALL = { source: '0x626966726f73746f', asset_a: 5, asset_b: 15, n: 30 }
const rowsOf = (p: typeof BIG) => Array.from({ length: p.n }, (_, i) => ({
  source: p.source, asset_a: p.asset_a, asset_b: p.asset_b, block_height: 10 + Math.floor((i * (HEAD - 20)) / p.n), event_index: i % 7,
  t: 1_800_000_000 - (p.n - i) * 10, short_ratio: 1.5, day_ratio: 1.4,
}))
const ALL = new Map([BIG, SMALL].map(p => [p.source, rowsOf(p)]))

interface Call { tag: string; params: Record<string, unknown> }
let calls: Call[] = []
let failOnce: ((c: Call) => boolean) | null = null
let belowFloor = 100
const fake = {
  query: async ({ query, query_params }: { query: string; query_params?: Record<string, unknown> }) => {
    const tag = /--\s*(oracles:[a-z-]+)/.exec(query)?.[1] ?? 'untagged'
    const call = { tag, params: query_params ?? {} }
    calls.push(call)
    if (failOnce?.(call)) { failOnce = null; throw new Error('boom') }
    let out: unknown[] = []
    if (tag === 'oracles:ema-pairs') out = [BIG, SMALL].map(({ source, asset_a, asset_b }) => ({ source, asset_a, asset_b }))
    else if (tag === 'oracles:ema') {
      const q = call.params as { src: string; cb: number; ce: number; hi: number; floor: number; lim: number }
      out = (ALL.get(q.src) ?? [])
        .filter(r => r.block_height > q.floor && r.block_height <= q.hi && (r.block_height > q.cb || (r.block_height === q.cb && r.event_index > q.ce)))
        .sort((x, y) => x.block_height - y.block_height || x.event_index - y.event_index)
        .slice(0, q.lim)
    } else if (tag === 'oracles:floor-probe') out = [{ held: String(belowFloor), next: String(belowFloor) }]
    return { json: async () => out }
  },
}

beforeEach(() => {
  __testing.reset()
  __testing.setClient(fake as never)
  calls = []; failOnce = null; belowFloor = 100
  vi.useRealTimers()
})

const pairTimes = () => [...__testing.emaPairs().values()].map(p => [p.source, p.times.length])

describe('EMA ledger load', () => {
  it('pages a pair past the row guard by keyset and keeps every row once', async () => {
    await ensureEmaLedger()
    await __testing.emaInit()
    expect(pairTimes()).toEqual([['omnipool', BIG.n], ['bifrosto', SMALL.n]])
    const pages = calls.filter(c => c.tag === 'oracles:ema' && c.params.src === BIG.source)
    expect(pages).toHaveLength(Math.ceil(BIG.n / EMA_PAGE_ROWS) + (BIG.n % EMA_PAGE_ROWS === 0 ? 1 : 0))
    for (const p of pages) expect(p.params.lim).toBe(EMA_PAGE_ROWS)
  })

  it('leaves the served ledger untouched when a load fails, and its retry counts nothing twice', async () => {
    failOnce = c => c.tag === 'oracles:ema' && c.params.src === SMALL.source
    await ensureEmaLedger()
    await expect(__testing.emaInit()).rejects.toThrow('boom')
    expect(__testing.emaPairs().size).toBe(0)
    expect(__testing.emaComplete()).toBe(false)
    await new Promise(r => setTimeout(r, 0))
    expect(__testing.emaInit()).toBeNull()
    await ensureEmaLedger()
    await __testing.emaInit()
    expect(pairTimes()).toEqual([['omnipool', BIG.n], ['bifrosto', SMALL.n]])
  })

  it('reloads when a row lands below the tail’s floor', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(1_800_000_000_000)
    await ensureEmaLedger(); await __testing.emaInit()
    const loads = () => calls.filter(c => c.tag === 'oracles:ema-pairs').length
    expect(loads()).toBe(1)
    vi.setSystemTime(1_800_000_400_000) // tail due
    await ensureEmaLedger()
    expect(calls.filter(c => c.tag === 'oracles:floor-probe')).toHaveLength(2)
    expect(loads()).toBe(1)
    belowFloor = 200 // a backfilled row below the floor
    vi.setSystemTime(1_800_000_800_000)
    await ensureEmaLedger()
    await __testing.emaInit()
    expect(loads()).toBe(2)
    expect(pairTimes()).toEqual([['omnipool', BIG.n], ['bifrosto', SMALL.n]])
  })

  it('keys the long-chart buckets on the range, so a 12M chart is cached across seconds', async () => {
    const pair = { sourceHex: SMALL.source, source: 'bifrosto', a: 5, b: 15, times: [], timesSorted: true, hourly: new Map(), recent: [] }
    await __testing.emaBuckets(pair as never, '12m', 1_000, 86_400)
    await __testing.emaBuckets(pair as never, '12m', 1_001, 86_400)
    expect(calls.filter(c => c.tag === 'oracles:ema-long')).toHaveLength(1)
  })
})

const asset = (assetId: number) => ({ assetId, iconAssetId: assetId, symbol: `#${assetId}`, name: null, decimals: 12, parachainId: null })

describe('market overlay subject', () => {
  it('follows the consumer that reads the feed directly before one that reads it as an input', () => {
    const subjects = feedSubjects([
      { kind: 'reserve', market: 'core', marketLabel: 'Money Market', asset: asset(4200) as never, via: '0xgeth', depth: 1 },
      { kind: 'reserve', market: 'core', marketLabel: 'Money Market', asset: asset(34) as never, via: '0xethadapter', depth: 0 },
    ], new Map())
    expect(subjects.map(s => s.asset.assetId)).toEqual([34, 4200])
  })
  it('prices a peg in its pool’s other leg, an aToken leg through its underlying, a HOLLAR leg as USD', () => {
    const pools = new Map([[90001, { assetIds: [40, 1001] }], [143, { assetIds: [43, 222] }]])
    const [peg] = feedSubjects([{ kind: 'peg', poolId: 90001, pool: asset(90001) as never, asset: asset(40) as never, via: null, depth: 0 }], pools)
    expect(peg.quote?.assetId).toBe(5) // aDOT 1001 → DOT 5 (currentPriceAssetId)
    const [usd] = feedSubjects([{ kind: 'peg', poolId: 143, pool: asset(143) as never, asset: asset(43) as never, via: null, depth: 0 }], pools)
    expect(usd.quote).toBeNull()
  })
})

// The HUSDS and HUSDe pegs read a DIA key whose contract logs no updates here: it has no
// feed page to link, and its age comes from the time it reports.
describe('a DIA source without indexed updates', () => {
  const adapter = `0x${'4b'.repeat(20)}`, oracle = `0x${'dd'.repeat(20)}`
  const source = { dia: { oracle, key: 'sUSDS/USD' }, answer: '112183024', decimals: 8, round: { roundId: '9', answer: '112183024', updatedAt: 900 }, ema: null }
  const ctx = (feedRows: Map<string, unknown>) => ({ nowSec: 1_000, snap: { block: 9, sources: new Map([[adapter, source]]) }, feedRows, view: { feeds: new Map() }, emaRows: new Map() }) as never

  it('names no feed page and states the age it reports', () => {
    const ref = __testing.sourceRef(adapter, ctx(new Map()))
    expect(ref).toMatchObject({ kind: 'dia', label: 'sUSDS/USD', feedId: null, ageSec: 100, status: 'unknown' })
  })

  it('links the feed and takes its age when updates are indexed', () => {
    const id = svc.diaFeedId(oracle, 'sUSDS/USD')
    const row = { updatedAt: '1970-01-01T00:16:00.000Z', ageSec: 40, status: 'live' }
    expect(__testing.sourceRef(adapter, ctx(new Map([[id, row]])))).toMatchObject({ feedId: id, ageSec: 40, status: 'live' })
  })
})

// A feed a market or a pool reads still sets a price with its last value, so it is never retired.
describe('a feed in use past 30 days without an update', () => {
  const contract = `0x${'6e'.repeat(20)}`, idle = `0x${'6f'.repeat(20)}`, adapter = `0x${'5a'.repeat(20)}`
  const row = () => ({ pair: 'X/USD', provider: null, updatedAt: null, ageSec: 31 * 86_400, status: 'retired', allTimeUpdates: 40, consumers: [] as unknown[] })
  const ctx = () => ({
    nowSec: 1_000, snap: { block: 9, sources: new Map<string, object>([[contract, {}], [idle, {}], [adapter, { composite: { ratio: contract, usd: idle, verified: true } }]]) },
    feedRows: new Map([[contract, row()], [idle, row()]]), view: { feeds: new Map() }, emaRows: new Map(),
  })

  it('stays stale while one nothing reads is retired', () => {
    const c = ctx()
    const consumer = { kind: 'reserve', market: 'core', marketLabel: 'Money Market', asset: asset(5), via: null, depth: 0 }
    __testing.attachConsumers(c as never, new Map([[contract, [consumer as never]]]))
    expect(c.feedRows.get(contract)).toMatchObject({ status: 'stale', consumers: [consumer] })
    expect(c.feedRows.get(idle)).toMatchObject({ status: 'retired', consumers: [] })
  })

  it('reads stale in every part of the source that uses it', () => {
    const ref = __testing.sourceRef(adapter, ctx() as never)
    expect(ref.status).toBe('retired')
    const used = __testing.sourceInUse(ref)
    expect([used.status, ...used.components!.map(s => s.status)]).toEqual(['stale', 'stale', 'stale'])
  })
})

// The Core market lists the Juicer's synthetic token, which no registry asset stands for.
describe('a reserve outside the asset registry', () => {
  it('is named by its contract, never as asset 0', () => {
    expect(__testing.reserveAsset('0xb94025f14fdc01f8e3b0c34311bcbae0febd1a4a', null)).toMatchObject({ assetId: -1, symbol: 'Juicer synthetic' })
    expect(__testing.reserveAsset(`0x${'ab'.repeat(20)}`, null).symbol).toMatch(/^0xab/)
  })
})

describe('EMA adapter labels', () => {
  const info = (a: number, b: number, source = 'bifrosto') => ({ period: 'TenMinutes' as const, source, assetA: a, assetB: b })
  it('states an orientation only when the adapter’s answer verifies it one way', () => {
    // The event's ratio is the max-id asset priced in the min-id one: 1 #15 = 1.6625 #5.
    expect(adapterEmaLabel(info(5, 15), '1.6625', { short: 1.6625 })).toMatch(/ #15\/#5 · TenMinutes$/)
    // The same pair answered the other way round.
    expect(adapterEmaLabel(info(5, 15), String(1 / 1.6625), { short: 1.6625 })).toMatch(/ #5\/#15 · TenMinutes$/)
  })
  it('names the pair without an orientation when nothing verifies it', () => {
    expect(adapterEmaLabel(info(670, 0, 'gigahdxs'), '1.0115', null)).toMatch(/ #670–#0 · TenMinutes$/)
    // A ratio within 1 % of 1 matches both ways round: no orientation.
    expect(adapterEmaLabel(info(5, 15), '1.004', { short: 1.004 })).toMatch(/ #5–#15 · TenMinutes$/)
  })
  it('names the all-zero source by its id', () => {
    expect(svc.emaSourceLabel('')).toBe('Source 0x0000000000000000')
    expect(adapterEmaLabel(info(10, 0, ''), '0.0073', null)).toBe('Source 0x0000000000000000 #10–#0 · TenMinutes')
  })
})

describe('DIA push receiver feeds', () => {
  const receiver = '0x944b7c9a5dea567b1c76133a8ba2f474ae5477ed', dia = '0x48ae7803cd09c48434e3fc5629f15fb76f0b5ce5'
  const topic = '0x2650c7785ae31a8c40f6045aea9d3b47c04ec29b96698e93579310b65a3622cf'
  const susds = '0xd7e775230f1cf5ad8ca217b351d4d45fc019e453fd38fe46fa21fa85446cee84'
  const word = (v: bigint | number) => v.toString(16).padStart(64, '0')
  const log = (block_height: number, hash: string) => ({
    block_height, event_index: 1, extrinsic_index: 2, t: 1_800_000_000, contract_address: receiver, topic0: topic,
    topics: [topic, '0x' + word(1), hash, '0x' + word(2)], data: '0x' + word(1_121_830_246_546_976_000n) + word(1_799_999_990),
  })
  const spelled = {
    block_height: 5, event_index: 0, extrinsic_index: 1, t: 1_700_000_000, contract_address: dia,
    topic0: '0xa7fc99ed7617309ee23f63ae90196a1e490d362e6f6a547a59bc809ee2291782', topics: [],
    data: '0x' + word(96) + word(112_000_000) + word(1_700_000_000) + word(9) + Buffer.from('sUSDS/USD').toString('hex').padEnd(64, '0'),
  }
  it('names a key from its hash once some log spells it out, and keeps 18 decimals', () => {
    __testing.addLogRow(log(10, susds))
    __testing.addLogRow(spelled)
    const f = __testing.buildView().feeds.get(`dia:${receiver}:sUSDS/USD`)!
    expect(f).toMatchObject({ kind: 'dia', key: 'sUSDS/USD', decimals: 18, b: [10], reported: [1_799_999_990] })
    expect(__testing.buildView().feeds.get(`dia:${dia}:sUSDS/USD`)).toMatchObject({ decimals: 8 })
  })
  it('links an adapter behind the decimals converter to the delivery it answers, and only to that', () => {
    __testing.addLogRow(log(10, susds))
    const unnamed = { view: __testing.buildView(), feedRows: new Map() }
    const adapter = (answer: string, updatedAt: number, key = 'sUSDS/USD') =>
      ({ decimals: 8, dia: { oracle: '0xdd917bd698afaffc4d72365d54e281c483f8c57a', key }, round: { roundId: '1', answer, updatedAt } }) as never
    __testing.reset()
    __testing.addLogRow(log(10, susds))
    __testing.addLogRow(spelled)
    const named = { view: __testing.buildView(), feedRows: new Map() }
    expect(__testing.diaFeedOf(adapter('112183024', 1_799_999_990), named)).toBe(`dia:${receiver}:sUSDS/USD`)
    expect(__testing.diaFeedOf(adapter('112183025', 1_799_999_990), named)).toBeNull()
    expect(__testing.diaFeedOf(adapter('112183024', 1_799_999_991), named)).toBeNull()
    expect(__testing.diaFeedOf(adapter('112183024', 1_799_999_990, 'sUSDe/USD'), named)).toBeNull()
    // Before anything spells the key out, the feed has no name to match.
    expect(__testing.diaFeedOf(adapter('112183024', 1_799_999_990), unnamed)).toBeNull()
  })
  it('keeps an unknown key apart, under the start of its hash', () => {
    __testing.addLogRow(log(11, '0x' + 'ab'.repeat(32)))
    expect([...__testing.buildView().feeds.keys()]).toEqual([`dia:${receiver}:0xabababab`])
  })
})

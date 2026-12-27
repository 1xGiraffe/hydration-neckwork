import { beforeEach, describe, expect, it, vi } from 'vitest'

// The feed-log and EMA ledgers over a table that keeps growing: rows that settle with the
// head cost no reload, and a row that comes late is taken in by the next probe wherever
// it lands. The fake table answers the marks from its rows the way the SQL does.
let head = 100_000
vi.mock('../src/services/explorerService.ts', () => ({
  accountRef: (id: string) => ({ accountId: id, address: id }),
  cutoffHeightForWindow: async () => 0,
  ensurePriceState: async () => ({ map: new Map(), oracleFilled: new Set(), gen: 1, head, base: null }),
  indexedRawHead: async () => head,
  priceIsOracleFallback: () => false,
}))
vi.mock('../src/services/poolService.ts', () => ({ decodePegSource: () => null }))
const { __testing, ensureEmaLedger, ensureLogLedger, FLOOR_PROBE_MS } = await import('../src/services/oracleService.ts')

// Block times: inside the 30 days the EMA ledger keeps.
const T0 = 1_800_000_000
const TOPIC = '0xa7fc99ed7617309ee23f63ae90196a1e490d362e6f6a547a59bc809ee2291782'
const word = (v: number) => v.toString(16).padStart(64, '0')
interface Row { block_height: number; event_index: number; ingested: number; value: number }
let rows: Row[] = []
const add = (block_height: number, value = 1, ingested = 1) => { rows.push({ block_height, event_index: 0, ingested, value }) }
const logOf = (r: Row) => ({
  block_height: r.block_height, event_index: r.event_index, extrinsic_index: 1, t: T0 + r.block_height, contract_address: `0x${'aa'.repeat(20)}`, topic0: TOPIC, topics: [],
  data: '0x' + word(96) + word(r.value) + word(r.block_height) + word(7) + Buffer.from('DOT/USD').toString('hex').padEnd(64, '0'),
})
const PAIR = { source: '0x6f6d6e69706f6f6c', asset_a: 0, asset_b: 1 }
const emaOf = (r: Row) => ({ ...PAIR, block_height: r.block_height, event_index: r.event_index, t: T0 + r.block_height, short_ratio: r.value, day_ratio: r.value })

let reads: { tag: string; lo: number; hi: number; rows: number }[] = []
let onRead: ((tag: string) => void) | null = null
const fake = {
  query: async ({ query, query_params: p = {} }: { query: string; query_params?: Record<string, number> }) => {
    const tag = /--\s*oracles:([a-z-]+)/.exec(query)?.[1] ?? 'untagged'
    onRead?.(tag)
    const within = (lo: number, hi: number) => rows.filter(r => r.block_height > lo && r.block_height <= hi)
    let out: unknown[] = []
    if (tag === 'history' || tag === 'tail') out = within(p.lo, p.hi).map(logOf)
    else if (tag === 'ema-tail') out = within(p.lo, p.hi).map(emaOf)
    else if (tag === 'ema-pairs') out = [PAIR]
    else if (tag === 'ema') out = within(p.floor, p.hi).filter(r => r.block_height > p.cb).map(emaOf)
    else if (tag === 'floor-probe') {
      const mark = (hi: number) => within(p.from, hi).map(r => `${r.block_height}/${r.event_index}/${r.ingested}`).sort().join()
      out = [{ held: mark(p.floor), next: mark(p.next) }]
    }
    reads.push({ tag, lo: p.lo, hi: p.hi, rows: out.length })
    return { json: async () => out }
  },
}
const count = (tag: string) => reads.filter(r => r.tag === tag).length

let clock = 1_800_000_000_000
const later = (ms: number) => { clock += ms; vi.setSystemTime(clock) }
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  later(3_600_000)
  __testing.reset()
  __testing.setClient(fake as never)
  head = 100_000; rows = []; reads = []; onRead = null
  for (let b = 1_000; b <= head; b += 100) add(b)
})

const ledgers = [
  {
    name: 'feed logs', whole: 'history', tail: 'tail',
    load: async () => { await ensureLogLedger(); await vi.waitFor(async () => { if (!__testing.buildView().historyComplete) throw new Error('loading') }) },
    step: async () => { await ensureLogLedger() },
    held: () => [...__testing.buildView().feeds.values()][0].b,
  },
  {
    name: 'EMA updates', whole: 'ema-pairs', tail: 'ema-tail',
    load: async () => { await ensureEmaLedger(); await __testing.emaInit() },
    step: async () => { await ensureEmaLedger(); await __testing.emaInit() },
    held: () => [...__testing.emaPairs().values()][0].times.map(t => t - T0).sort((a, b) => a - b),
  },
]
const table = () => rows.map(r => r.block_height).sort((a, b) => a - b)

describe.each(ledgers)('$name', ({ whole, tail, load, step, held }) => {
  it('take in what the head brings without a reload, however far it moves', async () => {
    await load()
    const loads = count(whole)
    // 12 hours, a tail every minute: every block settles below the floor in its turn.
    for (let i = 0; i < 720; i += 1) {
      head += 30
      if (i % 3 === 0) add(head)
      later(60_000)
      await step()
    }
    expect(held()).toEqual(table())
    expect(count('floor-probe')).toBeGreaterThan(100)
    expect(count(whole)).toBe(loads)
  })

  it.each([
    ['far below the floor', () => 5_050],
    ['just below the floor the last probe held', () => head - 30 * 5 - 605],
    ['between the two floors, after its tail had passed', () => head - 625],
  ])('take in a row that comes late %s, by the next probe', async (_where, at) => {
    await load()
    for (let i = 0; i < 12; i += 1) { head += 30; add(head); later(60_000); await step() }
    // Right after a probe, the longest wait there is.
    const probes = count('floor-probe')
    while (count('floor-probe') === probes) { head += 30; add(head); later(60_000); await step() }
    for (let i = 0; i < 4; i += 1) { head += 30; add(head); later(60_000); await step() }
    const late = at()
    expect(table()).not.toContain(late)
    add(late, 1, 2)
    head += 30
    later(60_000)
    await step()
    expect(held()).toEqual(table())
  })

  it('take in a late row that lands while the probe runs, by the one after it', async () => {
    await load()
    later(FLOOR_PROBE_MS)
    let landed = false
    onRead = t => { if (t === tail && !landed) { landed = true; add(5_050, 1, 2) } }
    await step()
    expect(landed).toBe(true)
    later(FLOOR_PROBE_MS)
    await step()
    expect(held()).toEqual(table())
  })

  it('miss nothing when the read after a probe fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await load()
    head += 300; add(head)
    later(60_000)
    await step()
    add(head - 650, 1, 2) // below the tail's floor, above the held one
    head += 300
    later(FLOOR_PROBE_MS)
    onRead = t => { if (t === tail) { onRead = null; throw new Error('refused') } }
    await step()
    later(60_000)
    await step()
    expect(held()).toEqual(table())
    vi.restoreAllMocks()
  })

  it('read their tail when the probe fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await load()
    head += 30; add(head)
    later(FLOOR_PROBE_MS)
    onRead = t => { if (t === 'floor-probe') throw new Error('refused') }
    await step()
    expect(held()).toEqual(table())
    vi.restoreAllMocks()
  })
})

describe('the view of the feed logs', () => {
  it('is built again for a new or changed row only', async () => {
    await ledgers[0].load()
    await ledgers[0].step()
    const view = __testing.buildView()
    later(60_000)
    await ledgers[0].step()
    expect(count('tail')).toBeGreaterThan(1)
    expect(__testing.buildView()).toBe(view)
    rows[rows.length - 1].value = 2 // the same log, replayed with another value
    later(60_000)
    await ledgers[0].step()
    expect([...__testing.buildView().feeds.values()][0].v.at(-1)).toBe(2n)
  })
})

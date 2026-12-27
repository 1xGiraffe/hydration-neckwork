import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BASE_MAX_AGE_MS, BASE_REFRESH_MS, readATokenHoldings } from '../src/services/aTokenHolders.ts'

const TOKEN = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const DEBT = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
const ALICE = '0x1111111111111111111111111111111111111111'
const BOB = '0x2222222222222222222222222222222222222222'

interface Delta { contract: string; holder: string; block: number; event: number; amount: bigint }

// Answers the three statements from an anchor and delta rows, one row per (contract, holder,
// block, event) as the table's FINAL read gives them.
function chain() {
  const state = {
    anchorBlock: 1_000, anchorVersion: '1000:first', head: 2_000,
    anchor: [{ contract: TOKEN, holder: ALICE, amount: 100n }],
    deltas: [] as Delta[],
    failing: '',
  }
  const reads: string[] = []
  const fold = (rows: { contract: string; holder: string; amount: bigint }[]) => {
    const sums = new Map<string, bigint>()
    for (const r of rows) sums.set(`${r.contract} ${r.holder}`, (sums.get(`${r.contract} ${r.holder}`) ?? 0n) + r.amount)
    return [...sums].map(([key, sum]) => ({ contract: key.split(' ')[0], who: key.split(' ')[1], scaled: sum.toString() }))
  }
  const final = () => [...new Map(state.deltas.map(d => [`${d.contract} ${d.holder} ${d.block} ${d.event}`, d])).values()]
  const query = vi.fn(async ({ query: sql, query_params: params }: { query: string; query_params?: Record<string, number> }) => {
    const kind = /-- mm:holders:(\w+)/.exec(sql)![1]
    reads.push(kind)
    if (state.failing === kind) throw new Error('refused')
    if (kind === 'bounds') return { json: async () => [{ anchor: state.anchorBlock, anchor_version: state.anchorVersion, head: state.head }] }
    if (kind === 'base') {
      const rows = fold([...state.anchor, ...final().filter(d => d.block > params!.anchor && d.block <= params!.cut)])
      return { json: async () => rows.filter(r => r.scaled !== '0').map(r => ({ contract: r.contract, holder: r.who, scaled: r.scaled })) }
    }
    const rows = fold(final().filter(d => d.block > params!.cut)).map(r => ({ contract: r.contract, party: r.who, scaled: r.scaled }))
    return { json: async () => [...rows, { contract: '', party: '', scaled: state.anchorVersion }] }
  })
  const client = { query } as never
  const held = async (contract = TOKEN, opts = {}) =>
    Object.fromEntries((await readATokenHoldings(client, opts)).holdersOf(contract).map(h => [h.holder, h.scaled]))
  return { state, reads, held, client }
}

describe('aToken holders', () => {
  beforeEach(() => { vi.useFakeTimers({ now: 1_800_000_000_000 }) })
  afterEach(() => { vi.useRealTimers() })

  it('adds the rows above the cut to the base, and lists only positive balances', async () => {
    const c = chain()
    c.state.deltas.push(
      { contract: TOKEN, holder: ALICE, block: 1_500, event: 1, amount: -40n },
      { contract: TOKEN, holder: BOB, block: 1_500, event: 1, amount: 40n },
      { contract: TOKEN, holder: BOB, block: 1_990, event: 1, amount: -40n },
      { contract: DEBT, holder: BOB, block: 1_995, event: 2, amount: 7n },
    )
    expect(await c.held()).toEqual({ [ALICE]: 60n })
    expect(await c.held(DEBT.toUpperCase().replace('0X', '0x'))).toEqual({ [BOB]: 7n })
    expect(await c.held('0xcccccccccccccccccccccccccccccccccccccccc')).toEqual({})
    expect(c.reads.filter(r => r === 'base')).toHaveLength(1)
  })

  it('counts a row replayed above the cut once, and shows a new one on the next read', async () => {
    const c = chain()
    const row = { contract: TOKEN, holder: BOB, block: 1_990, event: 1, amount: 5n }
    c.state.deltas.push(row)
    expect(await c.held()).toEqual({ [ALICE]: 100n, [BOB]: 5n })
    c.state.deltas.push({ ...row }, { ...row, block: 1_900, event: 3 })
    expect(await c.held()).toEqual({ [ALICE]: 100n, [BOB]: 10n })
  })

  it('shows a row repaired below the cut without a wait once the base is due, and never reads an older one', async () => {
    const c = chain()
    await c.held()
    c.state.deltas.push({ contract: TOKEN, holder: BOB, block: 1_200, event: 1, amount: 9n })
    vi.advanceTimersByTime(BASE_REFRESH_MS)
    expect(await c.held()).toEqual({ [ALICE]: 100n })
    await vi.waitFor(async () => expect(await c.held()).toEqual({ [ALICE]: 100n, [BOB]: 9n }))

    c.state.deltas.push({ contract: TOKEN, holder: BOB, block: 1_201, event: 1, amount: 1n })
    vi.advanceTimersByTime(BASE_MAX_AGE_MS)
    expect(await c.held()).toEqual({ [ALICE]: 100n, [BOB]: 10n })
  })

  it('keeps the base when a background rebuild fails, but not past its age', async () => {
    const c = chain()
    await c.held()
    c.state.failing = 'base'
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.advanceTimersByTime(BASE_REFRESH_MS)
    expect(await c.held()).toEqual({ [ALICE]: 100n })
    await vi.waitFor(() => expect(warn).toHaveBeenCalled())
    vi.advanceTimersByTime(BASE_MAX_AGE_MS - BASE_REFRESH_MS)
    await expect(c.held()).rejects.toThrow('refused')
    warn.mockRestore()
  })

  it('reads a new base when one is asked for', async () => {
    const c = chain()
    await c.held()
    c.state.deltas.push({ contract: TOKEN, holder: BOB, block: 1_200, event: 1, amount: 9n })
    expect(await c.held(TOKEN, { newBase: true })).toEqual({ [ALICE]: 100n, [BOB]: 9n })
  })

  it('starts again from an anchor the base was not read from', async () => {
    const c = chain()
    c.state.deltas.push({ contract: TOKEN, holder: ALICE, block: 1_500, event: 1, amount: 11n })
    expect(await c.held()).toEqual({ [ALICE]: 111n })
    Object.assign(c.state, { anchorBlock: 1_600, anchorVersion: '1600:second', anchor: [{ contract: TOKEN, holder: ALICE, amount: 111n }, { contract: TOKEN, holder: BOB, amount: 3n }] })
    expect(await c.held()).toEqual({ [ALICE]: 111n, [BOB]: 3n })
  })

  it('lists nobody before there is an anchor', async () => {
    const c = chain()
    Object.assign(c.state, { anchorBlock: 0, anchorVersion: ':', anchor: [] })
    c.state.deltas.push({ contract: TOKEN, holder: BOB, block: 1_990, event: 1, amount: 5n })
    expect(await c.held()).toEqual({})
  })

  it('shares one read of the rows above the cut between readers that ask together', async () => {
    const c = chain()
    await c.held()
    c.reads.length = 0
    await Promise.all([c.held(), c.held(DEBT), c.held()])
    expect(c.reads).toEqual(['tail'])
  })
})

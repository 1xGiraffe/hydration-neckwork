import Fastify from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { collapseShortTimers } from './support/shortTimers.ts'
import { OVERVIEW_PART_BUDGET_MS } from '../src/services/scopeOverview.ts'

// GET …/overview (account, system tag, list tag) is the page's first reads in one
// request. Its parts must be the standalone routes' answers — the same service call
// with the same arguments, so the same value and the same cache entry — and a part
// still running at the budget must come back `pending`, never as a zero.
const COUNTS = { extrinsics: 4, extrinsicsOnBehalf: 1, events: 9, votes: 2 }
const PRESENCE = { orderHistory: 3, liquidityHistory: true, moneyMarketHistory: false, mmActivityMarkets: [] }
const total = (q: { tab: string }) => ({ total: q.tab === 'votes' ? 2 : 117, complete: true })
let slowActivity = false
const never = () => new Promise<never>(() => {})

vi.mock('../src/services/explorerService.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/explorerService.ts')>(),
  getAddress: vi.fn(async (a: string) => (a === 'missing' ? null : { accountId: a, balances: [] })),
  getTag: vi.fn(async (t: string) => (t === 'missing' ? null : { tagId: t, members: [] })),
  getAddressActivityMark: vi.fn(async () => 18_000_123),
  getTagActivityMark: vi.fn(async () => 18_000_456),
  getAddressTabCounts: vi.fn(async () => COUNTS),
  getTagTabCounts: vi.fn(async () => COUNTS),
  getListTagTabCounts: vi.fn(async () => COUNTS),
  getAddressListTotal: vi.fn(async (_a: string, q: { tab: string }) => (slowActivity && q.tab === 'activity' ? never() : total(q))),
  getTagListTotal: vi.fn(async (_t: string, q: { tab: string }) => total(q)),
  getListTagListTotal: vi.fn(async (_l: string, _t: string, _m: string[], q: { tab: string }) => total(q)),
  tagMembers: vi.fn((t: string) => (t === 'missing' ? null : MEMBERS)),
}))
vi.mock('../src/services/positionsPresence.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/positionsPresence.ts')>(),
  getAddressPositionsPresence: vi.fn(async () => PRESENCE),
  getTagPositionsPresence: vi.fn(async () => PRESENCE),
  getListTagPositionsPresence: vi.fn(async () => PRESENCE),
}))

const svc = await import('../src/services/explorerService.ts')
const presence = await import('../src/services/positionsPresence.ts')
const { explorerRoutes } = await import('../src/routes/explorer.ts')
const { listTagReadRoutes } = await import('../src/routes/listTagRoutes.ts')

const MEMBERS = [`0x${'aa'.repeat(32)}`, `0x${'bb'.repeat(32)}`]
const ADDR = '7KATdGakyhfBGnAt3XVgXTL7cYjzRXeSZHezKNtENcbwWibb'

// The budget timer only; the pending part itself never settles.
collapseShortTimers(OVERVIEW_PART_BUDGET_MS)

describe('scope overview routes', () => {
  const app = Fastify()
  beforeAll(async () => {
    await app.register(explorerRoutes)
    await app.register(async f => listTagReadRoutes(f, {
      base: '/test/list-tag/:tagId',
      resolve: () => ({ listId: 'L1', tagId: 'T1', tag: { name: 'n', color: '#000', icon: '', note: '', members: MEMBERS } }),
      valueFilters: () => ({}),
    }))
  })
  afterAll(async () => { await app.close() })
  beforeEach(() => { vi.clearAllMocks(); slowActivity = false })

  // The standalone routes the page fires today, by the URLs it sends.
  const standalone = async (base: string) => ({
    counts: (await app.inject(`${base}/counts`)).json(),
    activity: (await app.inject(`${base}/list-count?tab=activity&type=all`)).json(),
    votes: (await app.inject(`${base}/list-count?tab=votes`)).json(),
    presence: (await app.inject(`${base}/positions-presence`)).json(),
  })

  for (const [name, base, listTotal] of [
    ['account', `/explorer/address/${ADDR}`, () => vi.mocked(svc.getAddressListTotal)],
    ['system tag', '/explorer/tag/treasury', () => vi.mocked(svc.getTagListTotal)],
    ['list tag', '/test/list-tag/T1', () => vi.mocked(svc.getListTagListTotal)],
  ] as const) {
    it(`answers the ${name} page's four reads exactly as their own routes do`, async () => {
      const alone = await standalone(base)
      const aloneCalls = listTotal().mock.calls.map(c => c.slice(1))
      vi.clearAllMocks()
      const res = await app.inject(`${base}/overview`)
      expect(res.statusCode).toBe(200)
      expect(res.headers['cache-control']).toBeUndefined()
      expect(res.json()).toEqual({
        counts: { state: 'ready', value: alone.counts },
        listCounts: { activity: { state: 'ready', value: alone.activity }, votes: { state: 'ready', value: alone.votes } },
        positionsPresence: { state: 'ready', value: alone.presence },
      })
      // The same list queries, argument for argument: the same cache keys.
      expect(listTotal().mock.calls.map(c => c.slice(1))).toEqual(aloneCalls)
    })
  }

  it('answers a part still running at the budget as pending, not as a zero, and is not cacheable', async () => {
    slowActivity = true
    const res = await app.inject(`/explorer/address/${ADDR}/overview`)
    expect(res.statusCode).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    const body = res.json()
    expect(body.listCounts.activity).toEqual({ state: 'pending' })
    expect(body.listCounts.votes).toEqual({ state: 'ready', value: { total: 2, complete: true } })
    expect(body.counts.state).toBe('ready')
    expect(vi.mocked(presence.getAddressPositionsPresence)).toHaveBeenCalledWith(ADDR)
  })

  it('answers a failed part as failed, never as a value', async () => {
    vi.mocked(svc.getTagTabCounts).mockRejectedValueOnce(new Error('boom'))
    const body = (await app.inject('/explorer/tag/treasury/overview')).json()
    expect(body.counts).toEqual({ state: 'failed' })
    expect(body.positionsPresence.state).toBe('ready')
  })

  it('404s what the standalone routes 404', async () => {
    expect((await app.inject('/explorer/address/not-an-address/overview')).statusCode).toBe(404)
    expect((await app.inject('/explorer/tag/missing/overview')).statusCode).toBe(404)
  })

  it('carries the activity mark on the account and tag details, never on the hover summary', async () => {
    const detail = (await app.inject(`/explorer/address/${ADDR}`)).json()
    expect(detail.activityMark).toBe(18_000_123)
    expect(vi.mocked(svc.getAddressActivityMark)).toHaveBeenCalledWith(ADDR)
    vi.clearAllMocks()
    const summary = (await app.inject(`/explorer/address/${ADDR}?summary=1`)).json()
    expect(summary.activityMark).toBeUndefined()
    expect(vi.mocked(svc.getAddressActivityMark)).not.toHaveBeenCalled()
    expect((await app.inject('/explorer/tag/treasury')).json().activityMark).toBe(18_000_456)
  })

  it('leaves the mark off when it cannot be read, and still 404s an unknown account', async () => {
    vi.mocked(svc.getAddressActivityMark).mockRejectedValueOnce(new Error('down'))
    const res = await app.inject(`/explorer/address/${ADDR}`)
    expect(res.statusCode).toBe(200)
    expect(res.json()).not.toHaveProperty('activityMark')
    expect((await app.inject('/explorer/address/missing')).statusCode).toBe(404)
  })
})

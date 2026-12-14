import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildPublicApp } from '../../src/public/app.ts'
import type { ClickHouseClient } from '../../src/db/client.ts'
import { resetCacheForTests } from '../../src/services/cache.ts'
import { setExplorerFetch } from '../../src/public/services/explorerUpstream.ts'
import { publicReferendum, publicReferendumStatus, REFERENDUM_STATUSES, type ExplorerReferendumState } from '../../src/public/services/governance.ts'

// The governance routes read the explorer's referendum state list and account vote
// reconstruction and map them field by field. Every status word the explorer's OpenGov
// fold produces has exactly one public status.
const VOTER = `0x${'a1'.repeat(32)}`
const moment = (blockHeight: number) => ({ blockHeight, timestamp: '2026-01-01 00:00:00' })
const state = (index: number, status: string, over: Partial<ExplorerReferendumState> = {}): ExplorerReferendumState => ({
  index, track: { id: 1, name: 'whitelisted_caller' }, title: `  Referendum   ${index} `, status, enactment: null,
  submitted: moment(100), statusAt: moment(200), concludedAt: null, tally: { ayes: '3', nays: '1', support: '2', source: 'live' }, ...over,
})
const STATES = [
  state(12, 'deciding'), state(11, 'confirming'), state(10, 'submitted', { tally: null }),
  state(9, 'executed', { enactment: 'ok', concludedAt: moment(150), tally: { ayes: '3', nays: '1', support: '2', source: 'final' } }),
  state(8, 'timed out'), state(7, 'rejected'),
]
const VOTES = {
  account: VOTER,
  related: [VOTER],
  votes: [
    { account: VOTER, referendumIndex: 9, kind: 'Standard', aye: true, conviction: 6, balance: '7', ayeBalance: '7', nayBalance: '0', abstainBalance: '0', votedAt: { blockHeight: 120, extrinsicIndex: 2, timestamp: '2026-01-01 00:00:00' } },
    { account: VOTER, referendumIndex: 7, kind: 'SplitAbstain', aye: null, conviction: 0, balance: '6', ayeBalance: '1', nayBalance: '2', abstainBalance: '3', votedAt: { blockHeight: 110, extrinsicIndex: null, timestamp: '2026-01-01 00:00:00' } },
  ],
}

describe('referendum status vocabulary', () => {
  it('maps every explorer status word to one public status, and nothing else', () => {
    const words = ['submitted', 'deciding', 'confirming', 'approved', 'executed', 'rejected', 'cancelled', 'killed', 'timed out']
    expect(words.map(publicReferendumStatus)).toEqual(['preparing', 'deciding', 'confirming', 'approved', 'executed', 'rejected', 'cancelled', 'killed', 'timedOut'])
    expect(new Set(words.map(publicReferendumStatus))).toEqual(new Set(REFERENDUM_STATUSES))
    expect(publicReferendumStatus('unknown')).toBeNull()
    expect(publicReferendumStatus('constructor')).toBeNull()
  })

  it('maps a referendum field by field, with its explorer page', () => {
    expect(publicReferendum(STATES[3])).toEqual({
      index: 9, trackId: 1, trackName: 'whitelisted_caller', title: 'Referendum 9', status: 'executed',
      statusBlockHeight: 200, statusTimestamp: '2026-01-01T00:00:00.000Z',
      submittedBlockHeight: 100, submittedTimestamp: '2026-01-01T00:00:00.000Z',
      concludedBlockHeight: 150, concludedTimestamp: '2026-01-01T00:00:00.000Z',
      enactment: 'ok', tally: { ayes: '3', nays: '1', support: '2', source: 'final' },
      explorerPath: '/referendum/opengov/9',
    })
  })
})

describe('governance routes', () => {
  let app: FastifyInstance
  const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const upstream = (overrides: Record<string, Response | (() => Response)> = {}) => {
    fetchMock.mockImplementation(async url => {
      const path = new URL(url).pathname
      if (Object.hasOwn(overrides, path)) { const o = overrides[path]; return typeof o === 'function' ? o() : o }
      if (path === '/explorer/governance/referendum-states') return json(STATES)
      if (path === `/explorer/address/${VOTER}/referendum-votes`) return json(VOTES)
      return json({ error: 'Not found' }, 404)
    })
  }

  beforeAll(async () => {
    setExplorerFetch((url, init) => fetchMock(url, init))
    app = await buildPublicApp({ client: { query: vi.fn() } as unknown as ClickHouseClient, logger: false })
    await app.ready()
  })
  afterAll(async () => {
    setExplorerFetch(null)
    await app?.close()
  })
  beforeEach(() => {
    resetCacheForTests()
    fetchMock.mockReset()
    upstream()
  })

  it('lists newest first with an exact total, filtered by state and by ids', async () => {
    const all = (await app.inject('/v1/governance/referenda')).json()
    expect(all.totalCount).toBe(6)
    expect(all.items.map((r: { index: number }) => r.index)).toEqual([12, 11, 10, 9, 8, 7])
    const ongoing = (await app.inject('/v1/governance/referenda?status=ongoing')).json()
    expect(ongoing.items.map((r: { status: string }) => r.status)).toEqual(['deciding', 'confirming', 'preparing'])
    const finished = (await app.inject('/v1/governance/referenda?status=finished&limit=2&offset=1')).json()
    expect(finished).toMatchObject({ totalCount: 3, items: [{ index: 8, status: 'timedOut' }, { index: 7 }] })
    const ids = (await app.inject('/v1/governance/referenda?ids=7,12,9999')).json()
    expect(ids.items.map((r: { index: number }) => r.index)).toEqual([12, 7])
    // One upstream read serves every filter and page.
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('serves one referendum, and 404 for one that does not exist', async () => {
    const one = await app.inject('/v1/governance/referenda/9')
    expect(one.statusCode).toBe(200)
    expect(one.json()).toMatchObject({ index: 9, status: 'executed', statusBlockHeight: 200 })
    expect(one.headers['cache-control']).toBe('public, max-age=6')
    const missing = await app.inject('/v1/governance/referenda/4')
    expect(missing.statusCode).toBe(404)
    expect(missing.json().error.code).toBe('not_found')
  })

  it('refuses malformed filters', async () => {
    for (const url of ['/v1/governance/referenda?status=open', '/v1/governance/referenda?ids=1,x', '/v1/governance/referenda?ids=,,,', '/v1/governance/referenda?ids=',
      '/v1/governance/referenda?limit=1e1', '/v1/governance/referenda/1e1', `/v1/governance/accounts/${VOTER}/votes?limit=0x10`, `/v1/governance/referenda?ids=${Array.from({ length: 101 }, (_, i) => i).join(',')}`, '/v1/governance/referenda/abc']) {
      expect([url, (await app.inject(url)).statusCode]).toEqual([url, 400])
    }
  })

  it('lists an account\'s votes with the referendum\'s current state', async () => {
    const res = await app.inject(`/v1/governance/accounts/${VOTER.toUpperCase().replace('0X', '0x')}/votes`)
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.totalCount).toBe(2)
    expect(body.items[0]).toEqual({
      referendumIndex: 9, account: VOTER, kind: 'standard', aye: true, conviction: 6, convictionName: 'locked6x',
      balance: '7', ayeBalance: '7', nayBalance: '0', abstainBalance: '0',
      votedBlockHeight: 120, votedExtrinsicIndex: 2, votedTimestamp: '2026-01-01T00:00:00.000Z',
      referendum: { trackId: 1, title: 'Referendum 9', status: 'executed', statusBlockHeight: 200, statusTimestamp: '2026-01-01T00:00:00.000Z', concludedBlockHeight: 150, concludedTimestamp: '2026-01-01T00:00:00.000Z', explorerPath: '/referendum/opengov/9' },
    })
    expect(body.items[1]).toMatchObject({ kind: 'splitAbstain', aye: null, convictionName: 'none', abstainBalance: '3', referendum: { status: 'rejected' } })
    expect(res.headers['cache-control']).toBe('public, max-age=10')
  })

  it('answers an account the explorer does not know with no votes, and a bad address with 400', async () => {
    const other = `0x${'b2'.repeat(20)}`
    const res = await app.inject(`/v1/governance/accounts/${other}/votes`)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ items: [], totalCount: 0 })
    expect((await app.inject('/v1/governance/accounts/12MJVUCgWedG2ru6SqW1X4cjcsoMgFHAyZuo1sCseoEdJxvk/votes')).statusCode).toBe(400)
  })

  it('maps an upstream failure to the error envelope', async () => {
    upstream({ '/explorer/governance/referendum-states': json({ error: 'x' }, 500) })
    const res = await app.inject('/v1/governance/referenda')
    expect(res.statusCode).toBe(502)
    expect(res.json().error.code).toBe('upstream_error')
    upstream({ '/explorer/governance/referendum-states': json([{ index: 'nine' }]) })
    expect((await app.inject('/v1/governance/referenda/9')).statusCode).toBe(502)
  })
})

describe('governance cache rules', () => {
  it('are anchored to the registered paths', async () => {
    const { PUBLIC_CACHE_CONTROL } = await import('../../src/public/cacheControl.ts')
    const maxAge = (path: string): number | null => PUBLIC_CACHE_CONTROL.find(([pattern]) => pattern.test(path))?.[1] ?? null
    expect(['/v1/governance/referenda', '/v1/governance/referenda/12', `/v1/governance/accounts/${VOTER}/votes`, '/v1/activity/trades'].map(maxAge)).toEqual([6, 6, 10, 3])
    expect(['/v1/governance', '/v1/governance/referenda/12/votes', '/v1/governance/referenda-export', `/v1/governance/accounts/${VOTER}`, '/v1/activity', '/v1/activity/trades/1'].map(maxAge)).toEqual([null, null, null, null, null, null])
  })
})


describe('governance OpenAPI', () => {
  it('lists null among a nullable enum\'s values', async () => {
    const app = await buildPublicApp({ client: { query: vi.fn() } as unknown as ClickHouseClient, logger: false })
    const doc = (await app.inject('/openapi.json')).json()
    await app.close()
    const row = doc.paths['/v1/governance/referenda/{index}'].get.responses['200'].content['application/json'].schema
    expect(row.properties.status.enum).toContain(null)
    expect(row.properties.enactment.enum).toEqual(['ok', 'failed', 'unavailable', null])
    const limit = doc.paths['/v1/governance/referenda'].get.parameters.find((p: { name: string }) => p.name === 'limit')
    expect(limit.schema.type).toBe('integer')
  })
})

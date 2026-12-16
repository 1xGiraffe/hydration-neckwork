import { describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import type { ClickHouseClient } from '@clickhouse/client'
import { AdmissionError, asBackground, createLimiter, registerRequestAdmission, registerRouteLogComment } from '../src/db/admission.ts'
import { drainQueryResponses, withQueryLogComment } from '../src/db/client.ts'
import { registerErrorPolicy } from '../src/routes/errorPolicy.ts'

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

// A client whose queries stay open until the test releases them.
function heldClient() {
  const open: Array<() => void> = []
  const sent = vi.fn(() => new Promise(resolve => {
    open.push(() => resolve({ text: async () => '{"n":1}\n', query_id: 'q', response_headers: {} }))
  }))
  const client = drainQueryResponses({ query: sent } as unknown as ClickHouseClient)
  return { client, raw: { query: sent }, open }
}

describe('createLimiter', () => {
  it('admits up to its slots, queues the rest in order, and refuses past the wait or the queue', async () => {
    vi.useFakeTimers()
    try {
      const limiter = createLimiter(2, 1_000, 1)
      const a = await limiter.acquire()
      await limiter.acquire()
      const queued = limiter.acquire()
      await expect(limiter.acquire()).rejects.toBeInstanceOf(AdmissionError)
      expect(limiter.waiting).toBe(1)
      a()
      a()
      const c = await queued
      expect(limiter.active).toBe(2)
      const late = limiter.acquire()
      vi.advanceTimersByTime(1_001)
      await expect(late).rejects.toMatchObject({ statusCode: 503, code: 'API_BUSY' })
      c()
      expect(limiter.active).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('request admission', () => {
  it('holds the reads requests start to the request slots, and leaves background reads alone', async () => {
    const { client, raw, open } = heldClient()
    const app = Fastify()
    registerErrorPolicy(app)
    registerRequestAdmission(app, createLimiter(2, 60_000, 10))
    app.get('/read', async () => (await client.query({ query: 'SELECT 1', format: 'JSONEachRow' })).json())
    await app.ready()

    const requests = [1, 2, 3].map(() => app.inject('/read'))
    await vi.waitFor(() => expect(raw.query).toHaveBeenCalledTimes(2))
    await tick()
    expect(raw.query).toHaveBeenCalledTimes(2)

    // Outside a request nothing waits for a slot.
    const background = asBackground(() => client.query({ query: 'SELECT 2', format: 'JSONEachRow' }))
    await vi.waitFor(() => expect(raw.query).toHaveBeenCalledTimes(3))

    open.shift()!()
    await vi.waitFor(() => expect(raw.query).toHaveBeenCalledTimes(4))
    while (open.length) open.shift()!()
    await vi.waitFor(() => expect(open.length).toBe(0))
    while (open.length) open.shift()!()
    const done = await Promise.all(requests)
    expect(done.map(r => r.statusCode)).toEqual([200, 200, 200])
    await background
    await app.close()
  })

  it('gives the sibling service\'s reads their own lane, so they never hold the readers\' slots', async () => {
    const { client, raw, open } = heldClient()
    const app = Fastify()
    registerErrorPolicy(app)
    registerRequestAdmission(app, createLimiter(1, 60_000, 10), { userAgent: 'sibling-api', lane: createLimiter(1, 60_000, 10) })
    app.get('/read', async () => (await client.query({ query: 'SELECT 1', format: 'JSONEachRow' })).json())
    await app.ready()

    // Two sibling reads fill their own single slot and queue there...
    const sibling = [1, 2].map(() => app.inject({ url: '/read', headers: { 'user-agent': 'sibling-api' } }))
    await vi.waitFor(() => expect(raw.query).toHaveBeenCalledTimes(1))
    // ...while a reader still gets the request lane's slot at once.
    const reader = app.inject('/read')
    await vi.waitFor(() => expect(raw.query).toHaveBeenCalledTimes(2))
    await tick()
    expect(raw.query).toHaveBeenCalledTimes(2)

    while (open.length || raw.query.mock.calls.length < 3) { open.shift()?.(); await tick() }
    while (open.length) open.shift()!()
    expect((await reader).statusCode).toBe(200)
    expect((await Promise.all(sibling)).map(r => r.statusCode)).toEqual([200, 200])
    await app.close()
  })

  it('answers a refused read with a 503 that names itself and says when to retry', async () => {
    const { client, open } = heldClient()
    const app = Fastify()
    registerErrorPolicy(app)
    registerRequestAdmission(app, createLimiter(1, 60_000, 0))
    app.get('/read', async () => (await client.query({ query: 'SELECT 1', format: 'JSONEachRow' })).json())
    await app.ready()
    const first = app.inject('/read')
    await vi.waitFor(() => expect(open.length).toBe(1))
    const refused = await app.inject('/read')
    expect(refused.statusCode).toBe(503)
    expect(refused.json()).toMatchObject({ code: 'API_BUSY' })
    expect(refused.headers['retry-after']).toBe('5')
    open.shift()!()
    expect((await first).statusCode).toBe(200)
    await app.close()
  })
})

describe('route log comment', () => {
  function taggedClient() {
    const sent: Array<string | undefined> = []
    const query = vi.fn(async (p: { clickhouse_settings?: { log_comment?: string } }) => {
      sent.push(p.clickhouse_settings?.log_comment)
      return { text: async () => '{"n":1}\n', query_id: 'q', response_headers: {} }
    })
    return { client: drainQueryResponses({ query } as unknown as ClickHouseClient), sent }
  }

  it('names every read a request starts after its route, keeping a statement\'s own tag beside it', async () => {
    const { client, sent } = taggedClient()
    const app = Fastify()
    registerRouteLogComment(app, 'api')
    registerRequestAdmission(app, createLimiter(2, 60_000, 10))
    app.get('/explorer/address/:id/history', async () => {
      await client.query({ query: 'SELECT 1', format: 'JSONEachRow' })
      await client.query({ query: '-- lp:positions\nSELECT {a:String}', query_params: { a: 'x' }, format: 'JSONEachRow' })
      await client.query({ query: 'SELECT 2', format: 'JSONEachRow', clickhouse_settings: { log_comment: 'activity:exact-total' } })
      // A fill shared by every later reader is still this request's cost.
      await Promise.resolve().then(() => client.query({ query: 'SELECT 3', format: 'JSONEachRow' }))
      // Background work a request starts is not the route's.
      await asBackground(() => client.query({ query: 'SELECT 4', format: 'JSONEachRow' }))
      return { ok: true }
    })
    await app.ready()
    expect((await app.inject('/explorer/address/7abc/history?x=1')).statusCode).toBe(200)
    expect(sent).toEqual([
      'api GET /explorer/address/:id/history',
      'api GET /explorer/address/:id/history | lp:positions',
      'api GET /explorer/address/:id/history | activity:exact-total',
      'api GET /explorer/address/:id/history',
      undefined,
    ])
    await app.close()
  })

  it('leaves reads outside any request as they were', async () => {
    const { client, sent } = taggedClient()
    await client.query({ query: 'SELECT 1', format: 'JSONEachRow' })
    await withQueryLogComment('activity:window-warmup', () => client.query({ query: 'SELECT 2', format: 'JSONEachRow' }))
    expect(sent).toEqual([undefined, 'activity:window-warmup'])
  })

  it('tags an unmatched path by method alone, never by its raw url', async () => {
    const { client, sent } = taggedClient()
    const app = Fastify()
    registerRouteLogComment(app, 'data')
    app.setNotFoundHandler(async (_req, reply) => {
      await client.query({ query: 'SELECT 1', format: 'JSONEachRow' })
      return reply.code(404).send({})
    })
    await app.ready()
    await app.inject('/explorer/address/7abc/secret')
    expect(sent).toEqual(['data GET (unmatched)'])
    await app.close()
  })
})

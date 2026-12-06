import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import cors from '@fastify/cors'
import { buildPublicApp } from '../src/public/app.ts'
import { buildDataApp } from '../src/data/app.ts'
import { v3HistoryWindow } from '../src/public/routes/pools.ts'
import { krakenPairFor, platformForOneClickAsset } from '../src/services/foreignCandles.ts'
import { pageMeta } from '../src/routes/seo.ts'
import { stripCorsFromPrivate } from '../src/routes/corsPolicy.ts'
import type { ClickHouseClient } from '../src/db/client.ts'
import { sqlList } from '../src/services/wormholeNttService.ts'
import { toolErrorFromUpstream } from '../src/mcp/errors.ts'
import { AUTH, fakeDataClient } from './data/helpers.ts'

// Inputs a caller can type that used to reach a lookup or a ClickHouse bind they
// do not fit: each must be the caller's 400 (or a clean miss), never a 500 or a
// silently different answer.

describe('request-keyed lookups read own properties only', () => {
  it('misses on inherited names instead of resolving to Object.prototype', () => {
    for (const key of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(krakenPairFor(key), key).toBeUndefined()
      expect(platformForOneClickAsset(key), key).toBeUndefined()
      expect(() => pageMeta(`/governance/${key}/1`), key).not.toThrow()
    }
  })
})

describe('time windows outside the UInt32 seconds a bind can hold', () => {
  it('refuses a pre-1970 v3 history window', () => {
    const res = v3HistoryWindow('1h', '1969-12-31T00:00:00Z', '1969-12-31T23:00:00Z', 1_800_000_000)
    expect(res).toMatchObject({ error: expect.stringMatching(/1970/) })
  })
})

describe('public api', () => {
  let app: FastifyInstance
  beforeAll(async () => {
    app = await buildPublicApp({ client: { query: async () => ({ json: async () => [] }) } as never, logger: false })
  })
  afterAll(async () => { await app?.close() })

  it('serves the docs page under a CSP that no other site may frame', async () => {
    const res = await app.inject('/docs/')
    expect(res.statusCode).toBe(200)
    const csp = String(res.headers['content-security-policy'] ?? '')
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).toContain("object-src 'none'")
    expect((await app.inject('/v1/status')).headers['content-security-policy']).toBeUndefined()
  })

  it('answers an inherited token name on the supply route with a 404, not a 500', async () => {
    const res = await app.inject('/coingecko/v1/totalsupply/constructor')
    expect(res.statusCode).toBe(404)
  })

  it('refuses fee-chart instants with an expanded, negative or out-of-range year', async () => {
    for (const t of ['+275760-09-10T00:00:00Z', '-000001-01-01T00:00:00Z', '1969-12-31T00:00:00Z', '2200-01-01T00:00:00Z']) {
      const res = await app.inject(`/api/v1/fees/charts?productType=omnipool&startTime=${encodeURIComponent(t)}`)
      expect(res.statusCode, t).toBe(400)
    }
  })
})

describe('data api', () => {
  let app: FastifyInstance
  beforeAll(async () => {
    app = await buildDataApp({ client: fakeDataClient() as unknown as ClickHouseClient, logger: false })
    await app.ready()
  })
  afterAll(async () => { await app?.close() })

  it('refuses a feed window outside 1970..2106', async () => {
    for (const t of ['1960-01-01T00:00:00Z', '2200-01-01T00:00:00Z']) {
      const res = await app.inject({ url: `/v1/trades?fromTime=${encodeURIComponent(t)}`, headers: AUTH })
      expect(res.statusCode, t).toBe(400)
    }
  })

  it('refuses an OTC order id past u32 instead of wrapping onto another order', async () => {
    const res = await app.inject({ url: '/v1/otc/orders/4294967297', headers: AUTH })
    expect(res.statusCode).toBe(400)
  })
})

describe('private paths answer no CORS', () => {
  it('strips CORS from a percent-encoded /user/ path the router decodes', async () => {
    const app = Fastify()
    await app.register(cors, { origin: '*' })
    stripCorsFromPrivate(app)
    app.get('/user/me', async () => ({ ok: true }))
    app.get('/explorer/stats', async () => ({ ok: true }))
    await app.ready()
    const encoded = await app.inject({ url: '/%75ser/me', headers: { origin: 'https://example.org' } })
    expect(encoded.statusCode).toBe(200)
    expect(encoded.headers['access-control-allow-origin']).toBeUndefined()
    const plain = await app.inject({ url: '/user/me', headers: { origin: 'https://example.org' } })
    expect(plain.headers['access-control-allow-origin']).toBeUndefined()
    const open = await app.inject({ url: '/explorer/stats', headers: { origin: 'https://example.org' } })
    expect(open.headers['access-control-allow-origin']).toBe('*')
    await app.close()
  })
})

describe('values that reach SQL text or a client message', () => {
  it('quotes a SQL list value so neither a quote nor a backslash ends the literal', () => {
    expect(sqlList(['0xab', "a'b", 'c\\'])).toBe("'0xab','a\\'b','c\\\\'")
  })

  it('never repeats the message of an MCP fault of its own', () => {
    const err = toolErrorFromUpstream(new TypeError("Cannot read properties of undefined (reading 'rows')"), 'The pool')
    expect(JSON.stringify(err)).not.toMatch(/Cannot read|rows/)
  })
})

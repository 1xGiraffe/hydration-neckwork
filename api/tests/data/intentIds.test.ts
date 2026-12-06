import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildDataApp } from '../../src/data/app.ts'
import type { ClickHouseClient } from '../../src/db/client.ts'
import { AUTH, fakeDataClient } from './helpers.ts'

// A malformed intent id is the caller's error: a 400, never a 500 from the u128
// bound throwing on text BigInt cannot parse.
let app: FastifyInstance

beforeAll(async () => {
  app = await buildDataApp({ client: fakeDataClient() as unknown as ClickHouseClient, logger: false })
  await app.ready()
})

afterAll(async () => {
  await app?.close()
})

describe('data intent ids', () => {
  it('refuses a malformed or out-of-range id with a 400', async () => {
    for (const id of ["1'", 'null', '1e5', 'abc', '0xdeadbeef', '-1', '340282366920938463463374607431768211456']) {
      for (const path of [`/v1/intents/${encodeURIComponent(id)}`, `/v1/intents/${encodeURIComponent(id)}/events`]) {
        const res = await app.inject({ url: path, headers: AUTH })
        expect(res.statusCode, path).toBe(400)
      }
    }
  })
})

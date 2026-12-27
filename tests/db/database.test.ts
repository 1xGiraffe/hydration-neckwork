import { beforeEach, describe, expect, it, vi } from 'vitest'

const createClient = vi.hoisted(() => vi.fn())
vi.mock('@clickhouse/client', () => ({ createClient }))

import { Database } from '../../src/db/database.ts'

beforeEach(() => {
  createClient.mockReset()
  createClient.mockReturnValue({ query: async () => ({ json: async () => [{ last_block: 42 }] }) })
})

const insertSettings = () => createClient.mock.calls[0][0].clickhouse_settings as Record<string, unknown>

describe('Database client settings', () => {
  it('writes the live pipeline past the async-insert buffer', async () => {
    expect(await new Database('main-live').connect()).toMatchObject({ height: 42 })
    expect(insertSettings()).toMatchObject({ async_insert: 0, do_not_merge_across_partitions_select_final: 1 })
  })

  it('runs the follower, and only the follower, in the live workload', async () => {
    await new Database('main-live').connect()
    await new Database('main-range', { publishAtBlock: 9 }).connect()
    await new Database('main-backfill-1-9', { deferPublication: true, publishAtBlock: 9 }).connect()
    expect(createClient.mock.calls.map(([options]) => options.clickhouse_settings.workload)).toEqual(['live', undefined, undefined])
  })

  it('keeps the server default for backfill ranges, which run in parallel', async () => {
    await new Database('main-backfill-1-9', { deferPublication: true, publishAtBlock: 9 }).connect()
    expect(insertSettings()).not.toHaveProperty('async_insert')
  })
})

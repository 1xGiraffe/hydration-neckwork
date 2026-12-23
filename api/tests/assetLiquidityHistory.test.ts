import { beforeEach, describe, expect, it } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'
import { getAssetLiquidity, initPoolService } from '../src/services/poolService.ts'
import { resetCacheForTests } from '../src/services/cache.ts'

const POOLS = ['0x' + 'aa'.repeat(32), '0x' + 'bb'.repeat(32)]
const queries: string[] = []
const client = {
  query: async ({ query }: { query: string }) => {
    queries.push(query)
    return {
      json: async () => {
        if (query.includes('SELECT DISTINCT pool_account FROM price_data.xyk_pool_registry')) return POOLS.map(pool_account => ({ pool_account }))
        if (query.includes('xyk_pool_reserve_history') && query.includes('groupArray(d)')) {
          return [
            { pool_account: POOLS[0], ds: ['2024-01-01', '2024-01-03'], vs: ['1000000000000', '3000000000000'], partner: 5, last_ts: 1_704_240_000 },
            { pool_account: POOLS[1], ds: ['2024-01-02'], vs: ['2000000000000'], partner: 10, last_ts: 1_704_153_600 },
          ]
        }
        return []
      },
    }
  },
  insert: async () => {},
  close: async () => {},
} as unknown as ClickHouseClient

describe('an asset held by many isolated pools', () => {
  beforeEach(() => { resetCacheForTests(); queries.length = 0 })

  // DOT's pools have more daily samples together than one result may hold.
  it('reads one row per pool and charts each pool from it', async () => {
    initPoolService(client)
    const { history } = await getAssetLiquidity(0)
    const read = queries.find(q => q.includes('xyk_pool_reserve_history') && q.includes('groupArray'))
    expect(read).toMatch(/\) GROUP BY pool_account ORDER BY pool_account\s*$/)
    expect(history.buckets[0]).toBe('2024-01-01')
    const amounts = Object.fromEntries(history.series.map(({ key: name, amounts: values }) => [name, values]))
    expect(Object.keys(amounts).sort()).toEqual(['xyk:aaaaaaaa', 'xyk:bbbbbbbb'])
    expect(amounts['xyk:aaaaaaaa'][2]! / amounts['xyk:aaaaaaaa'][0]!).toBeCloseTo(3)
    expect(amounts['xyk:aaaaaaaa'][0]! / amounts['xyk:bbbbbbbb'][1]!).toBeCloseTo(0.5)
  })
})

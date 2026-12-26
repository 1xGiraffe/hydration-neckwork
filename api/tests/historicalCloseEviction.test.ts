import { expect, it } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'
import { applyHistoricalUsd, initExplorerService } from '../src/services/explorerService.ts'

// The closes read are kept in a bounded map. A request that fills it must still value
// every one of its rows, those whose close it found there before included.
const ASSET = 990_101
const at = (hour: number) => new Date(Date.UTC(2020, 0, 1) + hour * 3_600_000).toISOString().slice(0, 19).replace('T', ' ')

it('values every row of a request that evicts closes from the full cache', async () => {
  const client = {
    query: async ({ query }: { query: string }) => ({
      json: async () => query.includes('-- oracle-fill:') ? []
        : [...query.matchAll(/\((\d+),'([^']+)'\)/g)].map(([, id, ts]) => ({ asset_id: Number(id), ts, close: '2' })),
    }),
  } as unknown as ClickHouseClient
  initExplorerService(client)
  const value = async (hours: number[]) => {
    const rows = hours.map(hour => ({ ts: at(hour), valueUsd: null as number | null }))
    await applyHistoricalUsd(rows, row => ({ assetId: ASSET, decimals: 0, raw: '3', ts: row.ts }))
    return rows
  }
  await value([0])
  await value(Array.from({ length: 49_999 }, (_, i) => i + 1))
  // The cache is full and hour 0 its oldest entry: reading one more hour evicts it.
  expect((await value([0, 60_000])).map(row => row.valueUsd)).toEqual([6, 6])
  // More hours than the cache holds.
  expect((await value(Array.from({ length: 50_010 }, (_, i) => i + 100_000))).every(row => row.valueUsd === 6)).toBe(true)
})

import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetCacheForTests } from '../src/services/cache.ts'
import { publishRouteTailHead, resetRouteTailForTests } from '../src/services/pairPriceSource.ts'

vi.mock('../src/services/assetsService.ts', async original => ({
  ...await original<object>(), getAssetById: (assetId: number) => ({ assetId, symbol: `A${assetId}`, decimals: 12, isUsdPegged: false }),
}))
vi.mock('../src/services/crossPair.ts', async original => ({ ...await original<object>(), queryPairCandles: async () => [] }))
vi.mock('../src/services/tradeVolumeService.ts', async original => ({ ...await original<object>(), queryTradeVolumeSummaries: async () => new Map() }))
const heads: unknown[] = []
vi.mock('../src/services/pairVolume.ts', async original => ({
  ...await original<object>(), queryPairVolume: async (_: unknown, options: { head?: unknown }) => { heads.push(options.head); return new Map() },
}))
const { candlesRoutes } = await import('../src/routes/candles.ts')

const now = Math.floor(Date.now() / 1000)
const client = { query: async ({ query }: { query: string }) => ({
  json: async () => query.includes('raw_ingestion_state') ? [{ h: 100 }]
    : query.includes('AS settled_time') ? [{ settled_time: now - 40 }]
      : [{ b: 103, t: now - 30 }],
}) } as never

beforeEach(() => {
  resetCacheForTests()
  resetRouteTailForTests()
  heads.length = 0
})

describe('/candles pair volume', () => {
  const read = async (to: number) => {
    const app = Fastify()
    await app.register(candlesRoutes, { client })
    const res = await app.inject(`/candles?baseId=5&quoteId=420&interval=5min&from=${to - 600}&to=${to}`)
    await app.close()
    expect(res.statusCode).toBe(200)
  }

  // Legs land after their block's prices: volume built without them is not reused
  // once the raw pipeline has reached the block.
  it('is built apart before and after the raw pipeline reaches the price head', async () => {
    await read(now)
    publishRouteTailHead(103)
    await read(now)
    const price = { block: 103, time: now - 30 }
    expect(heads).toEqual([{ ...price, settled: { block: 100 } }, { ...price, settled: { block: 103 } }])
  })

  it('asks for no head on a window that ended long ago', async () => {
    await read(now - 30 * 86_400)
    expect(heads).toEqual([undefined])
  })
})

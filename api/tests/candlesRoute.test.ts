import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetCacheForTests } from '../src/services/cache.ts'
import { publishRouteTailHead, resetRouteTailForTests } from '../src/services/pairPriceSource.ts'

vi.mock('../src/services/assetsService.ts', async original => ({
  ...await original<object>(), getAssetById: (assetId: number) => ({ assetId, symbol: `A${assetId}`, decimals: 12, isUsdPegged: false }),
}))
vi.mock('../src/services/crossPair.ts', async original => ({ ...await original<object>(), queryPairCandles: async () => [] }))
vi.mock('../src/services/tradeVolumeService.ts', async original => ({ ...await original<object>(), queryTradeVolumeSummaries: async () => new Map() }))
vi.mock('../src/services/explorerService.ts', async original => ({ ...await original<object>(), ensurePriceState: async () => ({ head: 103 }) }))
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

const get = async (url: string) => {
  const app = Fastify()
  await app.register(candlesRoutes, { client })
  const res = await app.inject(url)
  await app.close()
  expect(res.statusCode).toBe(200)
}

describe('/candles pair volume', () => {
  const read = (to: number) => get(`/candles?baseId=5&quoteId=420&interval=5min&from=${to - 600}&to=${to}`)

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

describe('/explorer/pair-chart', () => {
  it('is built again once the raw pipeline reaches the price head, on the tail /candles reads', async () => {
    const read = () => get('/explorer/pair-chart?base=5&quote=420&interval=1h&count=24')
    await read()
    await read()
    expect(heads).toEqual([expect.objectContaining({ block: 103, settled: { block: 100 } })])
    publishRouteTailHead(103)
    await read()
    await read()
    expect(heads.slice(1)).toEqual([expect.objectContaining({ block: 103, settled: { block: 103 } })])
  })
})

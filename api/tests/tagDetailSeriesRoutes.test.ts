import Fastify from 'fastify'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// `series=1` on a tag's detail (system and list tags) leaves `balanceHistory` empty and
// every other field as it is; without it, or with any other value, the detail is whole.
const DETAIL = {
  name: 'n', members: ['a', 'b'], balances: [{ total: '1' }], portfolioUsd: 5, portfolioSeries: [1, 2], portfolioSeriesExHdx: [1, 1],
  portfolioDates: ['2026-01-01', '2026-01-02'], portfolioBlocks: [10, 20], balanceHistory: [{ asset: { assetId: 5 }, points: [{ v: 1 }] }],
}
vi.mock('../src/services/explorerService.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/explorerService.ts')>(),
  getTag: vi.fn(async (tagId: string) => (tagId === 'missing' ? null : DETAIL)),
  getTagActivityMark: vi.fn(async () => 7),
  getListTagDetail: vi.fn(async () => DETAIL),
}))

const { explorerRoutes } = await import('../src/routes/explorer.ts')
const { listTagReadRoutes } = await import('../src/routes/listTagRoutes.ts')

describe('tag detail without the balance history', () => {
  const app = Fastify()
  beforeAll(async () => {
    await app.register(explorerRoutes)
    await app.register(async f => listTagReadRoutes(f, {
      base: '/test/list-tag/:tagId',
      resolve: () => ({ listId: 'L1', tagId: 'T1', tag: { name: 'n', color: '#000', icon: '', note: '', members: [`0x${'aa'.repeat(32)}`] } }),
      valueFilters: () => ({}),
    }))
  })
  afterAll(async () => { await app.close() })

  for (const [path, whole] of [['/explorer/tag/treasury', { ...DETAIL, activityMark: 7 }], ['/test/list-tag/T1', { ...DETAIL, foreignMembers: [] }]] as const) {
    it(`${path}: only series=1 empties balanceHistory`, async () => {
      expect((await app.inject(path)).json()).toEqual(whole)
      expect((await app.inject(`${path}?series=0`)).json()).toEqual(whole)
      expect((await app.inject(`${path}?series=1`)).json()).toEqual({ ...whole, balanceHistory: [] })
      // The narrowed answer is a copy: the whole one, which may be a shared cache entry, stays whole.
      expect((await app.inject(path)).json()).toEqual(whole)
    })
  }

  it('still answers 404 for a tag that is not there', async () => {
    expect((await app.inject('/explorer/tag/missing?series=1')).statusCode).toBe(404)
  })
})

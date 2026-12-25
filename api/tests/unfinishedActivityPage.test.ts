import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import type { ClickHouseClient } from '../src/db/client.ts'

const account = `0x${'a1'.repeat(32)}`
const HEAD = 10_000

// The first page asked for after a mark moved is built from the snapshot the move
// superseded, and may lack the row the mark moved for. Nothing moves the mark again when
// the new snapshot lands, so such a page is held for a moment and says so.
describe('an activity page that may lack a row at its mark', () => {
  let now = 1_000_000_000
  const pass = (ms: number) => vi.setSystemTime(now += ms)
  let mark: number
  let asked: string[]
  let service: typeof import('../src/services/explorerService.ts')

  beforeEach(async () => {
    vi.resetModules()
    vi.useFakeTimers({ toFake: ['Date'], now })
    mark = HEAD - 500
    asked = []
    service = await import('../src/services/explorerService.ts')
    const client = {
      query: async ({ query }: { query: string }) => {
        asked.push(query)
        const rows = query.includes('raw_ingestion_state') ? [{ head: HEAD }]
          : query.includes('account_activity_bounds') ? [{ w: mark }]
            : query.includes('account_swap_activity_queue') ? [{ n: 0 }] : []
        return { json: async () => rows }
      },
    } as unknown as ClickHouseClient
    service.initExplorerService(client)
    // The services whose rows the page reads.
    ;(await import('../src/services/xcswapSettlements.ts')).initXcswapSettlements(client)
    ;(await import('../src/services/wormholeNttService.ts')).initWormholeNttService(client)
    ;(await import('../src/services/uniswapV3Service.ts')).initUniswapV3Service(client)
    ;(await import('../src/services/lpRewardClaims.ts')).initLpRewardClaims(client)
    ;(await import('../src/services/governanceService.ts')).initGovernanceService(client)
    ;(await import('../src/services/iceService.ts')).initIceService(client)
    ;(await import('../src/services/tagService.ts')).initTagService(client)
    ;(await import('../src/services/identityService.ts')).initIdentityService(client)
  })
  afterEach(() => { vi.useRealTimers() })

  // The statement that places a page's rows: one or more per page built, none for a held one.
  const locates = () => asked.filter(q => q.includes('WITH per_block AS')).length
  // Reads one page: whether it was called unfinished, and whether it was built.
  async function read(type = 'xcm') {
    const before = locates()
    let unfinished = false
    await service.getAddressActivity(account, type, 25, 0, undefined, {}, undefined, undefined, { onUnfinished: () => { unfinished = true } })
    return { unfinished, built: locates() > before }
  }
  // The refresh of a superseded snapshot runs behind the page that served it.
  const refreshed = () => new Promise(resolve => setTimeout(resolve, 20))

  it('is built again two seconds later, and the finished one is held', async () => {
    expect((await read()).unfinished).toBe(false)
    pass(200_000)
    mark = HEAD - 100
    expect((await read()).unfinished).toBe(true)
    await refreshed()
    // The requests of the same moment share it, and each hears what it is.
    pass(1_000)
    expect(await read()).toEqual({ unfinished: true, built: false })
    pass(1_500)
    expect(await read()).toEqual({ unfinished: false, built: true })
    pass(50_000)
    expect(await read()).toEqual({ unfinished: false, built: false })
  })

  it('is built once for readers who ask together', async () => {
    const perBuild = async (readers: number) => {
      const before = locates()
      const pages = await Promise.all(Array.from({ length: readers }, () => read()))
      expect(pages.every(page => page.unfinished)).toBe(true)
      return locates() - before
    }
    await read()
    pass(200_000)
    mark = HEAD - 50
    const alone = await perBuild(1)
    await refreshed()
    mark = HEAD - 20
    pass(200_000)
    expect(await perBuild(20)).toBeLessThanOrEqual(alone)
  })

  it('counts the list total from the refreshed snapshot', async () => {
    const total = () => service.getAddressListTotal(account, { tab: 'activity', type: 'xcm' })
    const snapshotReads = () => asked.filter(q => q.includes('raw_xcm_activity') || q.includes('xcm')).length
    await read()
    pass(200_000)
    mark = HEAD - 100
    const before = snapshotReads()
    await total()
    const once = snapshotReads()
    expect(once).toBeGreaterThan(before)
    // The snapshot now stands at the mark: a page read next is finished at once.
    expect((await read()).unfinished).toBe(false)
  })

  it('tells the browser and keeps shared caches to a second', async () => {
    const { UNFINISHED_PAGE_HEADER, markUnfinishedShared } = await import('../src/routes/unfinishedPage.ts')
    const app = Fastify()
    app.get('/page', async (_req, reply) => { markUnfinishedShared(reply); return [] })
    const { headers } = await app.inject('/page')
    expect(headers[UNFINISHED_PAGE_HEADER]).toBe('1')
    expect(headers['cache-control']).toBe('public, max-age=1')
    await app.close()
  })
})

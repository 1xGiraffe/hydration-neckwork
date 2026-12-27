import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import type { ClickHouseClient } from '../src/db/client.ts'

const account = `0x${'a1'.repeat(32)}`
const HEAD = 10_000
let filed = 0
vi.mock('../src/db/accountSwapQueue.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/db/accountSwapQueue.ts')>(),
  swapsFiledHead: () => filed,
}))

// The first page asked for after a mark moved is built from the snapshot the move
// superseded, and may lack the row the mark moved for. Nothing moves the mark again when
// the new snapshot lands, so such a page is held for a moment and says so.
describe('an activity page that may lack a row at its mark', () => {
  let now = 1_000_000_000
  const pass = (ms: number) => vi.setSystemTime(now += ms)
  let mark: number
  // Swaps queued and not filed yet, and a statement that cannot be answered.
  let waitingSwaps = 0
  let failing: string | null = null
  let hanging: string | null = null
  let asked: string[]
  let service: typeof import('../src/services/explorerService.ts')

  beforeEach(async () => {
    vi.resetModules()
    vi.useFakeTimers({ toFake: ['Date'], now })
    mark = HEAD - 500
    asked = []
    waitingSwaps = 0
    filed = 0
    failing = null
    hanging = null
    service = await import('../src/services/explorerService.ts')
    const client = {
      query: async ({ query }: { query: string }) => {
        asked.push(query)
        if (hanging && query.includes(hanging)) await new Promise(() => {})
        if (failing && query.includes(failing)) throw new Error('unavailable')
        const rows = query.includes('raw_ingestion_state') ? [{ head: HEAD }]
          : query.includes('account_activity_bounds') ? [{ w: mark }]
            : query.includes('account_swap_activity_queue') ? [{ n: waitingSwaps }] : []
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

  // An alert is sent once: a row of a block the page is not whole for may still change.
  describe('read to settle', () => {
    async function settled(settle = { leftMs: 5_000 }): Promise<number | null> {
      let whole: number | null = null
      await service.getAddressActivity(account, 'xcm', 25, 0, undefined, {}, undefined, undefined, { settle, onUnfinished: block => { whole = block } })
      return whole
    }

    it('waits for the snapshot the mark superseded', async () => {
      await settled()
      pass(200_000)
      mark = HEAD - 100
      const snapshots = asked.filter(q => q.includes('raw_xcm_activity')).length
      expect(await settled()).toBeNull()
      const once = asked.filter(q => q.includes('raw_xcm_activity')).length - snapshots
      expect(once).toBeGreaterThan(0)
      // The one re-read the page starts anyway, joined.
      await refreshed()
      pass(3_000)
      expect((await read()).unfinished).toBe(false)
      expect(asked.filter(q => q.includes('raw_xcm_activity')).length - snapshots).toBe(once)
    })

    it('says up to which block it is whole when that cannot be read', async () => {
      await settled()
      pass(200_000)
      mark = HEAD - 100
      failing = 'raw_xcm_activity'
      expect(await settled()).toBe(HEAD - 500)
    })

    it('waits no longer than the budget it was handed, and not at all once that is spent', async () => {
      await settled()
      pass(200_000)
      mark = HEAD - 100
      hanging = 'raw_xcm_activity'
      const budget = { leftMs: 5 }
      expect(await settled(budget)).toBe(HEAD - 500)
      expect(budget.leftMs).toBeLessThanOrEqual(1)
      // Far from the three seconds one page may wait.
      expect(budget.leftMs).toBeGreaterThan(-1_500)
      pass(3_000)
      const spent = { leftMs: 0 }
      const before = locates()
      expect(await settled(spent)).toBe(HEAD - 500)
      expect(spent.leftMs).toBe(0)
      // Read as it stands: built once, not again after a wait.
      const once = locates() - before
      pass(3_000)
      await read()
      expect(locates() - before).toBe(2 * once)
    })

    it('is whole up to the block whose swaps are filed', async () => {
      waitingSwaps = 1
      expect(await settled()).toBe(0)
      filed = HEAD - 520
      pass(5_000)
      expect(await settled()).toBe(HEAD - 520)
      // A reader of the page is not told: its mark moves when they are.
      expect((await read()).unfinished).toBe(false)
      waitingSwaps = 0
      pass(5_000)
      expect(await settled()).toBeNull()
    })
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

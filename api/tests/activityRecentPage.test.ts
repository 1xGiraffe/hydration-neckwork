import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'

const ACCOUNT = `0x${'a1'.repeat(32)}`
const PEER = `0x${'b2'.repeat(32)}`
const HEAD = 10_000
const FLOOR = 9_000

interface Row { block: number; event: number }

// The page's own read of the account's transfers.
const TRANSFERS = /AS to_acc, amount, asset_id\s+FROM price_data\.account_transfer_activity\s+WHERE account IN/

// The first page of an account's whole feed is read from the blocks that hold its newest
// rows; every other page, and a first page those blocks do not fill, from its whole history.
describe('the first page of an account feed', () => {
  let service: typeof import('../src/services/explorerService.ts')
  let asked: string[]
  // The account's transfers, and what the floor statement answers.
  let feed: Row[]
  let floor: { below: number; at: [number, string] }

  beforeEach(async () => {
    vi.resetModules()
    asked = []
    feed = []
    floor = { below: 0, at: [0, ''] }
    service = await import('../src/services/explorerService.ts')
    const client = {
      query: async ({ query }: { query: string }) => {
        asked.push(query)
        const from = Number(/block_height >= (\d+)/.exec(query)?.[1] ?? 0)
        const rows = query.includes('raw_ingestion_state') ? [{ head: HEAD }]
          : query.includes('account_activity_bounds') ? [{ w: HEAD - 5 }]
            : query.includes('AS telling') ? [floor]
              : TRANSFERS.test(query) ? feed.filter(r => r.block >= from).map(r => ({
                block_height: r.block, ts: '2026-12-01 00:00:00', event_index: r.event, extrinsic_index: null,
                event_name: 'Tokens.Transfer', from_acc: ACCOUNT, to_acc: PEER, amount: String(r.block * 1_000 + r.event), asset_id: 5,
              })) : []
        return { json: async () => rows }
      },
    } as unknown as ClickHouseClient
    service.initExplorerService(client)
    ;(await import('../src/services/xcswapSettlements.ts')).initXcswapSettlements(client)
    ;(await import('../src/services/wormholeNttService.ts')).initWormholeNttService(client)
    ;(await import('../src/services/erc20WalletService.ts')).initErc20WalletService(client)
    ;(await import('../src/services/uniswapV3Service.ts')).initUniswapV3Service(client)
    ;(await import('../src/services/lpRewardClaims.ts')).initLpRewardClaims(client)
    ;(await import('../src/services/governanceService.ts')).initGovernanceService(client)
    ;(await import('../src/services/iceService.ts')).initIceService(client)
    ;(await import('../src/services/tagService.ts')).initTagService(client)
    ;(await import('../src/services/identityService.ts')).initIdentityService(client)
  })

  const page = async (limit: number, offset = 0, type = 'all', filters = {}) =>
    (await service.getAddressActivity(ACCOUNT, type, limit, offset, undefined, filters))!.map(r => `${r.blockHeight}:${r.eventIndex}`)
  const located = () => asked.some(q => q.includes('WITH per_block AS'))
  const floors = () => asked.filter(q => q.includes('AS telling')).length

  it('holds the newest rows above the floor, cut inside a block they share', async () => {
    floor = { below: 0, at: [FLOOR, '2026-11-30 00:00:00'] }
    feed = [{ block: 9_900, event: 3 }, { block: 9_500, event: 9 }, { block: 9_500, event: 7 }, { block: 9_500, event: 4 }, { block: 8_000, event: 1 }]
    expect(await page(2)).toEqual(['9900:3', '9500:9'])
    expect(await page(2, 1)).toEqual(['9500:9', '9500:7'])
    expect(located()).toBe(false)
    // Every source of the page is read above the floor, the enumerated ones included.
    const transfers = asked.filter(q => TRANSFERS.test(q))
    expect(transfers.length).toBeGreaterThan(0)
    for (const q of [...transfers, ...asked.filter(q => q.includes('ConvictionVoting.Voted') && q.includes('raw_events'))]) expect(q).toContain(`block_height >= ${FLOOR}`)
  })

  it('is the whole feed of an account whose history is small, however few rows it has', async () => {
    feed = [{ block: 9_900, event: 3 }, { block: 40, event: 1 }]
    expect(await page(25)).toEqual(['9900:3', '40:1'])
    expect(located()).toBe(false)
    feed = []
    expect(await page(26)).toEqual([])
  })

  it('is located in the whole history when the blocks above the floor do not fill it', async () => {
    floor = { below: 0, at: [FLOOR, '2026-11-30 00:00:00'] }
    feed = [{ block: 9_900, event: 3 }, { block: 8_000, event: 1 }]
    await page(2)
    expect(located()).toBe(true)
  })

  it('is located, before any source of a page is read, when the newest references name too few blocks', async () => {
    floor = { below: 7_000, at: [0, ''] }
    feed = [{ block: 9_900, event: 3 }]
    await page(25)
    expect(located()).toBe(true)
    const beforeLocating = asked.slice(0, asked.findIndex(q => q.includes('WITH per_block AS')))
    expect(beforeLocating.some(q => TRANSFERS.test(q))).toBe(false)
  })

  it('reads no floor for a deeper page, another tab or a filter', async () => {
    await page(100, 99)
    await page(25, 0, 'vote')
    await page(25, 0, 'all', { token: 'DOT' })
    expect(floors()).toBe(0)
  })

  it('is located from the whole-history snapshot while one is held for the account’s present state', async () => {
    feed = [{ block: 9_900, event: 3 }]
    await page(100, 99)
    await page(25)
    expect(floors()).toBe(0)
    expect(located()).toBe(true)
  })
})

describe('recentPageRequest', () => {
  it('takes only the unfiltered, undated first page of the whole feed', async () => {
    const { recentPageRequest } = await import('../src/services/explorerService.ts')
    expect(recentPageRequest('all', 100, 0, undefined, {})).toBe(true)
    expect(recentPageRequest('all', 100, 0, undefined, { unit: 'usd' })).toBe(true)
    expect(recentPageRequest('all', 100, 1, undefined, {})).toBe(false)
    expect(recentPageRequest('all', 25, 0, 'swap', {})).toBe(false)
    expect(recentPageRequest('all', 25, 0, undefined, {}, '2026-12-01')).toBe(false)
    expect(recentPageRequest('all', 25, 0, undefined, {}, undefined, '2026-12-01')).toBe(false)
    for (const type of ['transfer', 'trade', 'liquidity', 'mm', 'xcm', 'vote', 'staking', 'otc', 'bond', 'intent']) expect(recentPageRequest(type, 25, 0, undefined, {}), type).toBe(false)
    for (const filters of [{ min: 1 }, { token: 'DOT' }, { identity: 'named' as const }, { market: 'x' }, { minRevenue: 1 }]) expect(recentPageRequest('all', 25, 0, undefined, filters)).toBe(false)
  })
})

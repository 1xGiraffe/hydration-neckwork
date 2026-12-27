import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'

const account = `0x${'a1'.repeat(32)}`

// The statement one exact total is counted by, as the service sends it: a server that
// answers every read with no row, except those `answers` names.
describe('the exact count’s statement', () => {
  let asked: string[]
  let service: typeof import('../src/services/explorerService.ts')

  beforeEach(async () => {
    vi.resetModules()
    asked = []
    service = await import('../src/services/explorerService.ts')
    const client = {
      query: async ({ query }: { query: string }) => { asked.push(query); return { json: async () => [] } },
    } as unknown as ClickHouseClient
    service.initExplorerService(client)
    ;(await import('../src/services/erc20WalletService.ts')).initErc20WalletService(client)
    ;(await import('../src/services/xcswapSettlements.ts')).initXcswapSettlements(client)
    ;(await import('../src/services/wormholeNttService.ts')).initWormholeNttService(client)
    ;(await import('../src/services/uniswapV3Service.ts')).initUniswapV3Service(client)
    ;(await import('../src/services/lpRewardClaims.ts')).initLpRewardClaims(client)
    ;(await import('../src/services/governanceService.ts')).initGovernanceService(client)
    ;(await import('../src/services/iceService.ts')).initIceService(client)
    ;(await import('../src/services/tagService.ts')).initTagService(client)
    ;(await import('../src/services/identityService.ts')).initIdentityService(client)
  })

  async function statement(type: string): Promise<string> {
    await service.getAddressListTotal(account, { tab: 'activity', type })
    const found = asked.filter(q => q.startsWith('WITH per_block AS'))
    expect(found.length).toBeGreaterThan(0)
    return found[0]
  }

  // An account's H160 emits an index update with every borrow and repayment, several
  // times its actions, and each event asked for is a primary-key read of raw_events.
  it('asks raw_events about money-market actions only', async () => {
    const reads = (await statement('all')).split('FROM price_data.account_money_market_activity').slice(1)
    // The arm, the extrinsics it owns, its hook owners and those owners' extrinsics.
    expect(reads).toHaveLength(4)
    for (const read of reads) {
      const where = read.slice(0, read.indexOf('SELECT') === -1 ? undefined : read.indexOf('SELECT'))
      expect(where).toContain("event_name IN ('Supply'")
      expect(where).toContain("lower(ifNull(pool_address, '')) IN (")
    }
  })
})

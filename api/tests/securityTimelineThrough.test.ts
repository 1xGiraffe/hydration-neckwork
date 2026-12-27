import { expect, it, vi } from 'vitest'

vi.mock('../src/services/explorerService.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/explorerService.ts')>(),
  ensurePrices: async () => new Map(),
}))
vi.mock('../src/services/poolService.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/poolService.ts')>(),
  loadCurrentPools: async () => ({ blockHeight: 0, omnipool: new Map(), stableswap: new Map(), xykByLp: new Map(), xykByAccount: new Map() }),
}))
vi.mock('../src/services/wormholeNttService.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/wormholeNttService.ts')>(),
  getWormholeSummary: async () => null,
}))

import { getSecurityDashboard, initSecurityService, securityTimelineThrough } from '../src/services/securityService.ts'
import type { ClickHouseClient } from '../src/db/client.ts'

// An alert is matched once against the timeline a block's action should be in, so a rebuild
// that began before the block landed must not answer for it.
it('answers with the block in it, whatever rebuild was already running', async () => {
  let block = 1_000
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  let builds = 0
  const pause = { block_height: 1_001, block_timestamp: '2026-08-18 10:00:00', event_index: 2, extrinsic_index: 1, event_name: 'TransactionPause.TransactionPaused', args_json: '{}', pallet_hex: '0x41', call_hex: '0x42' }
  initSecurityService({
    query: async ({ query, query_params }: { query: string; query_params?: { names?: string[] } }) => {
      const at = block
      if (query === 'SELECT max(block_height) AS head FROM price_data.raw_events') { builds++; return { json: async () => [{ head: at }] } }
      if (query.includes('FROM price_data.raw_blocks')) return { json: async () => [{ block_height: at, block_timestamp: '2026-08-18 10:00:00' }] }
      if (query_params?.names?.includes('TransactionPause.TransactionPaused')) {
        if (at === 1_000) await held
        return { json: async () => (at > 1_000 ? [pause] : []) }
      }
      return { json: async () => [] }
    },
  } as unknown as ClickHouseClient)

  const older = getSecurityDashboard()
  await new Promise(resolve => setTimeout(resolve, 10))
  block = 1_001
  const timeline = securityTimelineThrough(1_001)
  release()
  expect((await timeline).map(e => e.blockHeight)).toEqual([1_001])
  expect((await older).timeline).toEqual([])
  expect(builds).toBe(2)
  // And every other reader has it from then on.
  expect((await getSecurityDashboard()).timeline).toHaveLength(1)
})

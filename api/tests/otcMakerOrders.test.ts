import { beforeEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { initExplorerService, otcOrderIdsForAccounts } from '../src/services/explorerService.ts'
import { resetCacheForTests } from '../src/services/cache.ts'
import type { ClickHouseClient } from '../src/db/client.ts'

// The orders an account MAKES are the placements one of its accounts reserved for:
// every reserve of the order's assetOut for exactly its amountOut before the Placed
// event, in its block. The reserving accounts of every placement are read once per
// head for all account sets, and an order's are remembered once its block is final.

const A = `0x${'aa'.repeat(32)}`
const B = `0x${'bb'.repeat(32)}`
const C = `0x${'cc'.repeat(32)}`

let head = 10_000
let placed: Array<{ order_id: number; block_height: number }> = []
let reservers: Record<number, string[]> = {}
let asked: number[][] = []

function fakeClient(): ClickHouseClient {
  return {
    query: async (opts: { query: string }) => ({
      json: async () => {
        const q = opts.query
        if (q.includes('FROM price_data.raw_ingestion_state')) return [{ head }]
        if (q.includes('groupUniqArray(r.who)')) {
          const ids = [...q.matchAll(/IN \(([\d,]+)\)/g)].flatMap(m => m[1].split(',').map(Number))
          asked.push(ids)
          return ids.filter(id => reservers[id]?.length).map(id => ({ order_id: id, reservers: reservers[id] }))
        }
        if (q.includes("event_name = 'OTC.Placed'")) return placed
        return []
      },
    }),
  } as unknown as ClickHouseClient
}

describe('an account\'s OTC orders', () => {
  beforeEach(() => {
    resetCacheForTests()
    initExplorerService(fakeClient())
    asked = []
  })

  it('lists every order any of the accounts reserved for, however many reserved for it', async () => {
    head = 10_000
    placed = [{ order_id: 1, block_height: 100 }, { order_id: 2, block_height: 200 }, { order_id: 3, block_height: 300 }]
    // Order 2 has two matching reserves; both accounts make it.
    reservers = { 1: [A], 2: [B, C], 3: [] }
    expect((await otcOrderIdsForAccounts([A])).sort()).toEqual([1])
    expect((await otcOrderIdsForAccounts([C])).sort()).toEqual([2])
    expect((await otcOrderIdsForAccounts([A, B])).sort()).toEqual([1, 2])
    // Only a stored lowercase account id matches, as in the account feeds.
    expect(await otcOrderIdsForAccounts([A.toUpperCase().replace('0X', '0x')])).toEqual([])
    expect(await otcOrderIdsForAccounts([])).toEqual([])
    // One read for every account set at this head.
    expect(asked.length).toBe(1)
  })

  it('remembers a final order\'s reservers, and re-reads recent and unresolved ones', async () => {
    // Order ids are the chain's, unique for the process's life: this test's are its own.
    head = 10_000
    placed = [{ order_id: 11, block_height: 100 }, { order_id: 12, block_height: 9_900 }, { order_id: 13, block_height: 300 }]
    reservers = { 11: [A], 12: [A], 13: [] }
    expect((await otcOrderIdsForAccounts([A])).sort()).toEqual([11, 12])
    head = 10_001
    resetCacheForTests()
    reservers = { 11: [A], 12: [A], 13: [B] }
    expect((await otcOrderIdsForAccounts([B]))).toEqual([13])
    // Order 11 is final and resolved; 12 is within the finality margin; 13 was unresolved.
    expect(asked[1].sort()).toEqual([12, 13])
  })

  it('reads the signer arm only in the blocks that hold an OTC event under the page bound', () => {
    const src = readFileSync(new URL('../src/services/explorerService.ts', import.meta.url), 'utf8')
    const otc = src.slice(src.indexOf('async function getRecentOtc('), src.indexOf('// ICE intents.'))
    const arm = otc.match(/OR \(e\.block_height, e\.extrinsic_index\) IN \(([\s\S]*?)\n {12}\)/)?.[1] ?? ''
    expect(arm).toContain('SELECT block_height, extrinsic_index FROM price_data.extrinsics_by_signer')
    expect(arm).toContain('WHERE account IN (${sqlAccountList(accounts!)})')
    expect(arm).toContain('AND block_height IN (SELECT block_height FROM price_data.otc_activity WHERE ${bound})')
    expect(otc).toContain('const makerOrderIds = accountSet ? await otcOrderIdsForAccounts(accounts!) : []')
  })
})

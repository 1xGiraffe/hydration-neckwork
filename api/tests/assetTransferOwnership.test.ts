import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'
import { resetCacheForTests } from '../src/services/cache.ts'
import { loadExplorerAssets, stopExplorerAssetsRefresh } from '../src/services/explorerAssets.ts'
import { initErc20WalletService } from '../src/services/erc20WalletService.ts'
import { getAssetActivity, initExplorerService, SWAP_FEE_COLLECTORS } from '../src/services/explorerService.ts'
import { initTagService } from '../src/services/tagService.ts'

// An asset's Transfers tab decides ownership of the transfers it reads by their own
// extrinsics, as the transfer feed does: a swap's fee leg is no transfer however many
// newer swaps the asset has, on the first page, a later one and in a dated window.
const source = readFileSync(new URL('../src/services/explorerService.ts', import.meta.url), 'utf8')
const A = `0x${'a1'.repeat(32)}`
const B = `0x${'b2'.repeat(32)}`
const ASSET = 10
const HEAD = 9_000_000

// Newest first: every third transfer is the fee leg of a swap in its extrinsic.
const LEGS = Array.from({ length: 90 }, (_, i) => ({
  block_height: HEAD - 1_000 - i, ts: '2025-09-01 10:00:00', event_index: 5, extrinsic_index: 2, event_name: 'Tokens.Transfer',
  from_acc: A, to_acc: i % 3 === 0 ? SWAP_FEE_COLLECTORS[0] : B, amount: '1000000', asset_id: ASSET,
}))

// What the chain has grown by since: its head, and the transfers above the first ones.
const grown: { head: number; legs: typeof LEGS } = { head: HEAD, legs: [] }

function fakeClient(queries: string[]): ClickHouseClient {
  return {
    query: async ({ query, query_params }: { query: string; query_params?: Record<string, unknown> }) => ({
      json: async () => {
        queries.push(query)
        if (query.includes('raw_ingestion_state')) return [{ head: grown.head }]
        if (query.includes('toDate(block_timestamp)')) return [{ d: '2025-09-01' }]
        if (query.includes('FROM price_data.transfer_activity') && query.includes('AS from_acc')) {
          // Every leg lies in the newest of the ranges an undated read steps back over.
          if (query.includes('block_height <= (SELECT')) return []
          const above = Number(/block_height >= (\d+)/.exec(query)?.[1] ?? 0)
          const below = Number(/block_height < (\d+)/.exec(query)?.[1] ?? Infinity)
          const at = /AND block_height = (\d+)/.exec(query)?.[1]
          return [...grown.legs, ...LEGS].filter(leg => leg.block_height >= above && leg.block_height < below && (!at || leg.block_height === Number(at)))
            .slice(0, Number(query_params?.limit ?? LEGS.length))
        }
        if (query.includes('ev.asset_id AS asset_id, ev.ts AS ts')) {
          return [...query.matchAll(/\((\d+),'([^']+)'\)/g)].map(([, asset_id, ts]) => ({ asset_id: Number(asset_id), ts, close: '2' }))
        }
        // The swap beside each leg into the fee account.
        if (query.includes('FROM price_data.raw_events') && query.includes('(block_height, extrinsic_index) IN')) {
          return LEGS.filter(leg => leg.to_acc !== B && query.includes(`(${leg.block_height},2)`))
            .map(leg => ({ block_height: leg.block_height, event_index: 9, extrinsic_index: 2, event_name: 'Router.Executed', args_json: '{}' }))
        }
        return []
      },
    }),
  } as unknown as ClickHouseClient
}

describe('an asset’s transfers', () => {
  const queries: string[] = []
  beforeAll(async () => {
    await loadExplorerAssets({ query: async () => ({ json: async () => [ASSET, ASSET + 1].map(asset_id => (
      { asset_id, symbol: 'USDT', name: 'USDT', decimals: 6, parachain_id: null, origin_ecosystem: null, origin_chain_id: null, origin_asset_id: null })) }) } as never)
  })
  afterAll(() => stopExplorerAssetsRefresh())
  beforeEach(() => {
    queries.length = 0
    Object.assign(grown, { head: HEAD, legs: [] })
    resetCacheForTests()
    const client = fakeClient(queries)
    initExplorerService(client)
    initErc20WalletService(client)
    initTagService(client)
  })
  const sends = LEGS.filter(leg => leg.to_acc === B).map(leg => leg.block_height)

  it('leaves out a swap’s fee legs on every page', async () => {
    const pages = [...await getAssetActivity(ASSET, 'transfer', 25, 0), ...await getAssetActivity(ASSET, 'transfer', 25, 25)]
    expect(pages.map(row => row.blockHeight)).toEqual(sends.slice(0, 50))
    expect(pages.every(row => row.type === 'transfer' && row.to?.accountId === B && row.linkBlock === row.blockHeight && row.linkIndex === 2)).toBe(true)
    // Read for the one asset, with no other feed's newest rows as context.
    const reads = queries.filter(query => query.includes('FROM price_data.transfer_activity'))
    expect(reads.length).toBeGreaterThan(0)
    expect(reads.every(query => query.includes(`toUInt32(asset_id) IN (${ASSET})`))).toBe(true)
    expect(queries.some(query => /asset_swap_activity|liquidity_activity|staking_activity/.test(query))).toBe(false)
  })

  it('leaves them out of a dated window', async () => {
    const rows = await getAssetActivity(ASSET, 'transfer', 80, 0, undefined, {}, '2025-09-01', '2025-09-02')
    expect(rows.map(row => row.blockHeight)).toEqual(sends)
  })

  it('carries a held first page on from the blocks right under the head it was built at', async () => {
    const first = await getAssetActivity(ASSET + 1, 'transfer', 25, 0)
    expect(first.map(row => row.blockHeight)).toEqual(sends.slice(0, 25))
    // A transfer in two of the new blocks, and one that reached its table after the page was built.
    const at = [HEAD + 20, HEAD + 1, HEAD - 49]
    Object.assign(grown, { head: HEAD + 20, legs: at.map(block_height => ({ ...LEGS[1], block_height, asset_id: ASSET + 1 })) })
    resetCacheForTests()
    const next = await getAssetActivity(ASSET + 1, 'transfer', 25, 0)
    expect(next.map(row => row.blockHeight)).toEqual([...at, ...sends.slice(0, 22)])
  })

  it('asks a usd floor of the read itself, and of each row it returns', async () => {
    // Every row the read returns closes at $2: the first is worth $200, the others $2.
    grown.legs = [{ ...LEGS[1], block_height: HEAD - 5, amount: '100000000' }]
    const rows = await getAssetActivity(ASSET, 'transfer', 25, 0, undefined, { min: 100 })
    expect(rows.map(row => [row.blockHeight, row.valueUsd])).toEqual([[HEAD - 5, 200]])
    const reads = queries.filter(query => query.includes('FROM price_data.transfer_activity') && query.includes('AS from_acc'))
    expect(reads.length).toBeGreaterThan(0)
    // The amount check in front of the join, the exact comparison behind it.
    expect(reads.every(query => query.includes('least_amounts.1') && query.includes('transfer_price.close'))).toBe(true)
    // The ERC-20 sends beside them are joined to their closes too, which a subquery without a name cannot be.
    expect(source).toMatch(/erc20GlobalCandidateSql\(erc20Scope, rawBound, tokenIds\)\}\) AS \w+\n\s+\$\{amountFilter\.joinSql\}/)
  })
})

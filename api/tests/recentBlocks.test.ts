import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'

interface Read { query: string; params: Record<string, number> }

/** raw_blocks as a list of heights, answering the page statement as ClickHouse does. */
function chain(heights: number[], head: number): { client: ClickHouseClient; pages: Read[] } {
  const pages: Read[] = []
  const client = {
    query: async ({ query, query_params: params = {} }: { query: string; query_params?: Record<string, number> }) => {
      let rows: unknown[] = []
      if (query.includes('raw_ingestion_state')) rows = [{ head }]
      else if (query.includes('price_data.raw_blocks')) {
        pages.push({ query, params })
        const floor = query.includes('block_height > {floor:UInt32}') ? params.floor : -1
        rows = [...heights].sort((a, b) => b - a).filter(h => h > floor)
          .slice(params.offset, params.offset + params.limit)
          .map(h => ({ block_height: h, ts: '2026-01-01 00:00:00', block_hash: `0x${h}`, author: null, spec_version: 1 }))
      }
      return { json: async () => rows }
    },
  } as unknown as ClickHouseClient
  return { client, pages }
}
const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i)

async function page(heights: number[], head: number, limit: number, offset: number) {
  const { initExplorerService, getRecentBlocks } = await import('../src/services/explorerService.ts')
  const { client, pages } = chain(heights, head)
  initExplorerService(client)
  return { heights: (await getRecentBlocks(limit, offset)).map(b => b.height), pages }
}

describe('a page of blocks', () => {
  beforeEach(() => { vi.resetModules() })

  it('reads only the blocks it can hold when the chain has no gap', async () => {
    const r = await page(range(0, 1000), 1000, 25, 50)
    expect(r.heights).toEqual(range(926, 950).reverse())
    expect(r.pages.map(p => p.params.floor)).toEqual([925])
  })

  it('takes a block that landed after the head was read', async () => {
    const r = await page(range(0, 1001), 1000, 3, 0)
    expect(r.heights).toEqual([1001, 1000, 999])
    expect(r.pages).toHaveLength(1)
  })

  it('reads on when heights are missing above the page', async () => {
    const r = await page([...range(0, 900), ...range(990, 1000)], 1000, 25, 0)
    expect(r.heights).toEqual([...range(990, 1000).reverse(), ...range(887, 900).reverse()])
    expect(r.pages).toHaveLength(2)
    expect(r.pages[1].params.floor).toBeUndefined()
  })

  it('ends with the first block, and answers nothing past it', async () => {
    expect((await page(range(0, 100), 100, 25, 90)).heights).toEqual(range(0, 10).reverse())
    vi.resetModules()
    const past = await page(range(0, 100), 100, 25, 500)
    expect(past.heights).toEqual([])
    expect(past.pages).toHaveLength(1)
  })

  it('answers an empty table', async () => {
    expect((await page([], 0, 25, 0)).heights).toEqual([])
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'

const account = `0x${'a1'.repeat(20)}`

// The tables of one block land one after another and the checkpoint follows the last of
// them, so a mark above the checkpoint names a block a page may still lack rows of.
describe('the activity mark against the ingestion checkpoint', () => {
  let now = 1_000_000
  // Past every short cache: the mark's own, the head's and the alias directory's.
  const later = () => vi.setSystemTime(now += 60_000)

  beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers({ toFake: ['Date'], now })
  })
  afterEach(() => { vi.useRealTimers() })

  async function explorer(chain: { mark: number | Error; checkpoint: number | Error }) {
    const asked: string[] = []
    const client = {
      query: async ({ query }: { query: string }) => {
        asked.push(query)
        const of = (value: number | Error, column: string): unknown[] => {
          if (value instanceof Error) throw value
          return [{ [column]: value }]
        }
        const rows = query.includes('raw_ingestion_state') ? of(chain.checkpoint, 'head')
          : query.includes('account_activity_bounds') ? of(chain.mark, 'w')
          // No swap waits to be filed, which would hold the mark half a block under it.
          : query.includes('account_swap_activity_queue') ? of(0, 'n') : []
        return { json: async () => rows }
      },
    } as unknown as ClickHouseClient
    const service = await import('../src/services/explorerService.ts')
    service.initExplorerService(client)
    return { service, asked, mark: () => service.getAddressActivityMark(account) }
  }

  it('leaves a mark at or below the checkpoint as it is, whatever the head does', async () => {
    const chain = { mark: 90, checkpoint: 100 }
    const { mark } = await explorer(chain)
    expect(await mark()).toBe(90)
    later()
    chain.checkpoint = 200
    expect(await mark()).toBe(90)
    later()
    chain.mark = 200
    expect(await mark()).toBe(200)
  })

  it('keeps a block above the checkpoint out of the key until the checkpoint reaches it', async () => {
    const chain = { mark: 101, checkpoint: 100 }
    const { mark } = await explorer(chain)
    expect(await mark()).toBe(100)
    later()
    expect(await mark()).toBe(100)
    chain.checkpoint = 101
    later()
    expect(await mark()).toBe(101)
  })

  // A pushed head is what makes the page ask, so a mark read just before that block's rows
  // were there must not answer it.
  it('follows a pushed head at once, inside the mark\'s own cache time', async () => {
    const chain = { mark: 101, checkpoint: 100 }
    const { service, asked, mark } = await explorer(chain)
    expect(await mark()).toBe(100)
    service.publishIndexedRawHead(101)
    expect(await mark()).toBe(101)
    chain.mark = 102
    expect(await mark()).toBe(101)
    service.publishIndexedRawHead(102)
    expect(await mark()).toBe(102)
    // One read of the marks per head, however often it is asked for.
    const reads = asked.length
    expect(await mark()).toBe(102)
    expect(asked.slice(reads).filter(q => q.includes('account_activity_bounds'))).toEqual([])
  })

  it('counts a tab badge again once the block it was counted in is complete', async () => {
    const chain = { mark: 101, checkpoint: 100 }
    const { service, asked } = await explorer(chain)
    const counted = async () => {
      const before = asked.length
      await service.getAddressTabCounts(account)
      return asked.slice(before).filter(q => /count\w*\(/.test(q) && !q.includes('account_activity_bounds')).length
    }
    expect(await counted()).toBeGreaterThan(0)
    vi.setSystemTime(now += 3_000)
    expect(await counted()).toBe(0)
    chain.checkpoint = 101
    vi.setSystemTime(now += 3_000)
    expect(await counted()).toBeGreaterThan(0)
  })

  it('answers with the newest head it has seen when the head cannot be read', async () => {
    const chain: { mark: number; checkpoint: number | Error } = { mark: 90, checkpoint: 100 }
    const { mark } = await explorer(chain)
    expect(await mark()).toBe(90)
    later()
    chain.checkpoint = new Error('unreachable')
    chain.mark = 101
    expect(await mark()).toBe(100)
  })

  it('names no block when no head was ever seen, instead of an unchecked one', async () => {
    const chain: { mark: number | Error; checkpoint: number | Error } = { mark: 101, checkpoint: new Error('unreachable') }
    const { mark } = await explorer(chain)
    expect(await mark()).toBe(0)
    later()
    chain.mark = new Error('unreachable')
    expect(await mark()).toBe(0)
  })
})

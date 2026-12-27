import { describe, expect, it, vi } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'

// The sitemap names the accounts among the directory's first rows. It takes them from
// the ranking alone, so it must name exactly what the built rows name, in their order.
const id = (n: number) => `0x${n.toString(16).padStart(64, '0')}`
const KEYS = [id(5), 'kraken', id(2), id(9), 'omnipool', id(1), id(7)]

async function directory(ranking: () => string[]) {
  vi.resetModules()
  const seen: string[] = []
  const row = (gkey: string) => ({
    gkey, label_id: gkey.startsWith('0x') ? '' : gkey, lname: gkey, color: '', icon: '', members: '1', sample: gkey.startsWith('0x') ? gkey : id(99),
    last_block: 1, usd: 1, usd_total: 1, mm_col: 0, mm_debt: 0, mm_present: 0, mm_hf: '', mm_worst_acct: null, supplemental_present: 0,
    supplemental_debt: 0, supplemental_hf: '', has_identity: 0, activity_count: 0, activity_count_complete: 0, trading_volume_usd: 0,
    liquidation_volume_usd: 0, revenue_usd: 0, user_revenue_usd: null, ur_has_user: 1, top_assets: [], other_assets: 0,
  })
  const service = await import('../src/services/explorerService.ts')
  service.initExplorerService({
    query: async ({ query, query_params }: { query: string; query_params?: Record<string, unknown> }) => {
      seen.push(query)
      const rows = query.includes('-- explorer:accounts-rank') ? ranking().map(gkey => ({ gkey })) : (query_params?.pageKeys as string[] | undefined)?.map(row) ?? []
      return { json: async () => rows, text: async () => '' }
    },
    insert: async () => {}, command: async () => {}, close: async () => {},
  } as unknown as ClickHouseClient)
  return { service, seen }
}

describe('the accounts among the directory’s first rows', () => {
  it.each([3, 6, 7, 500])('are the accounts its first %i rows name, in their order', async limit => {
    const { service } = await directory(() => KEYS)
    const named = await service.leadingDirectoryAccounts(limit)
    const rows = (await service.getAccounts(0, limit, 'value')).rows
    expect(rows).toHaveLength(Math.min(limit, KEYS.length))
    expect(named).toEqual(rows.flatMap(row => row.account ? [row.account] : []))
  })

  it('waits for a ranking that is not held yet, and reads nothing else of the directory', async () => {
    const { service, seen } = await directory(() => KEYS)
    expect((await service.leadingDirectoryAccounts(500)).map(a => a.accountId)).toEqual([id(5), id(2), id(9), id(1), id(7)])
    expect(seen.filter(query => query.includes('-- explorer:accounts-rank'))).toHaveLength(1)
    expect(seen.some(query => query.includes('pageKeys'))).toBe(false)
  })

  it('fails without a ranking instead of naming no one', async () => {
    const failed = await directory(() => { throw new Error('ranking unavailable') })
    await expect(failed.service.leadingDirectoryAccounts(500)).rejects.toThrow('ranking unavailable')
    const empty = await directory(() => [])
    await expect(empty.service.leadingDirectoryAccounts(500)).rejects.toThrow('account ranking unavailable')
  })
})

import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'
import { initErc20WalletService } from '../src/services/erc20WalletService.ts'
import { getAccountsForMembers, initExplorerService, SPARK_WEEKS, sparklineGridFrom } from '../src/services/explorerService.ts'

// The wallet-only sparkline is a fallback: a directory row whose full-portfolio series is
// known never asks for it, and a row whose history has no series still gets it. The
// weekly-state read must therefore name the second kind of row alone, and its answer must
// land on that row.
const WITH_SERIES = `0x${'11'.repeat(32)}`
const WITHOUT_SERIES = `0x${'22'.repeat(32)}`
const twin = (id: string) => `0x45544800${id.slice(2, 42)}0000000000000000`
const fingerprint = (id: string) => createHash('sha1').update([id, twin(id)].sort().join(',')).digest('hex').slice(0, 12)

function directoryClient(queries: string[]): ClickHouseClient {
  const stored = (id: string, sparkline: number[]) => ({
    gkey: `addr:${id}`, accounts_fp: fingerprint(id), sparkline, spark_from: sparklineGridFrom(), top_assets: [], top_mm: 0,
    computed_ms: Date.now(), age_ms: 0,
  })
  const answer = (query: string): unknown[] => {
    if (query.includes('-- explorer:directory-rows')) return [stored(WITH_SERIES, new Array(SPARK_WEEKS).fill(3)), stored(WITHOUT_SERIES, [])]
    if (query.includes('mmg_supplemental_debt')) return [WITH_SERIES, WITHOUT_SERIES].map(sample => ({
      label_id: '', lname: '', color: '', icon: '', members: '1', sample, last_block: 1, usd: 5, usd_total: 7,
      mm_col: 0, mm_debt: 0, mm_present: 0, mm_hf: '', mm_worst_acct: null, supplemental_present: 0, supplemental_debt: 0,
      supplemental_hf: '', has_identity: 0, activity_count: 0, activity_count_complete: 0, trading_volume_usd: 0,
      liquidation_volume_usd: 0, revenue_usd: 0, user_revenue_usd: null, ur_has_user: 1, top_assets: [], other_assets: 0,
    }))
    if (query.includes('account_balance_weekly')) return [{ row: 0, asset_id: '5', b: -1, bal: '30000000000' }]
    if (query.includes("dateDiff('week'") && query.includes('AS close')) return [{ asset_id: '5', b: 0, close: 2 }]
    return []
  }
  return {
    query: async ({ query }: { query: string }) => { queries.push(query); return { json: async () => answer(query), text: async () => '' } },
    insert: async () => {}, command: async () => {}, close: async () => {},
  } as unknown as ClickHouseClient
}

describe('the wallet-only sparkline', () => {
  it('is read only for the rows without a full-portfolio series, and lands on them', async () => {
    const queries: string[] = []
    const client = directoryClient(queries)
    initExplorerService(client)
    initErc20WalletService(client)
    const page = await getAccountsForMembers([WITH_SERIES, WITHOUT_SERIES])

    const weekly = queries.filter(q => q.includes('account_balance_weekly'))
    expect(weekly).toHaveLength(1)
    expect(weekly[0]).toContain(WITHOUT_SERIES)
    expect(weekly[0]).not.toContain(WITH_SERIES)

    const spark = new Map(page.rows.map(r => [r.account?.accountId, r.sparkline]))
    expect(spark.get(WITH_SERIES)).toEqual([...new Array(SPARK_WEEKS - 1).fill(3), 7])
    const fallback = spark.get(WITHOUT_SERIES)
    expect(fallback).toHaveLength(SPARK_WEEKS)
    expect(fallback![0]).toBeGreaterThan(0)
    expect(fallback![SPARK_WEEKS - 1]).toBe(7)
  })
})

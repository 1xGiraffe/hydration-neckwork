import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'

// A directory page states its rows' values in the order of a ranking. A rebuild nobody
// waits on must rank first: taking the ranking through its stale window would put
// today's values in an earlier generation's order.
const id = (n: number) => `0x${n.toString(16).padStart(64, '0')}`

function movingDirectory(): { client: ClickHouseClient; value: Map<string, number>; failRanking: { on: boolean } } {
  const value = new Map([[id(1), 30], [id(2), 20], [id(3), 10]])
  const failRanking = { on: false }
  const ordered = () => [...value].sort((a, b) => b[1] - a[1]).map(([gkey]) => gkey)
  const row = (gkey: string) => ({
    gkey, label_id: '', lname: '', color: '', icon: '', members: '1', sample: gkey, last_block: 1, usd: value.get(gkey), usd_total: value.get(gkey),
    mm_col: 0, mm_debt: 0, mm_present: 0, mm_hf: '', mm_worst_acct: null, supplemental_present: 0, supplemental_debt: 0,
    supplemental_hf: '', has_identity: 0, activity_count: 0, activity_count_complete: 0, trading_volume_usd: 0,
    liquidation_volume_usd: 0, revenue_usd: 0, user_revenue_usd: null, ur_has_user: 1, top_assets: [], other_assets: 0,
  })
  const client = {
    query: async ({ query, query_params }: { query: string; query_params?: Record<string, unknown> }) => {
      if (query.includes('-- explorer:accounts-rank')) {
        if (failRanking.on) throw new Error('ranking unavailable')
        const keys = ordered().map(gkey => ({ gkey }))
        await new Promise(resolve => setTimeout(resolve, 5))
        return { json: async () => keys }
      }
      const pageKeys = query_params?.pageKeys as string[] | undefined
      const rows = pageKeys?.map(row) ?? []
      return { json: async () => rows, text: async () => '' }
    },
    insert: async () => {}, command: async () => {}, close: async () => {},
  } as unknown as ClickHouseClient
  return { client, value, failRanking }
}

describe('the order of a rebuilt directory page', () => {
  afterEach(() => { vi.useRealTimers() })

  it('is ranked from the state its values are read at', async () => {
    vi.resetModules()
    vi.useFakeTimers({ toFake: ['Date'] })
    const { getAccounts, initExplorerService } = await import('../src/services/explorerService.ts')
    const { client, value, failRanking } = movingDirectory()
    initExplorerService(client)
    const shown = async () => (await getAccounts(0, 25, 'value')).rows.map(r => [r.account?.accountId, r.portfolioUsd])
    const settle = () => new Promise(resolve => setTimeout(resolve, 60))

    await shown()
    await settle()

    // Past the fresh window a reader takes the held page; what replaces it is ordered by
    // the values it shows.
    value.set(id(3), 99)
    vi.setSystemTime(Date.now() + 61_000)
    await shown()
    await settle()
    expect(await shown()).toEqual([[id(3), 99], [id(1), 30], [id(2), 20]])

    // A ranking that fails leaves the order held, never an empty or missing page.
    failRanking.on = true
    value.set(id(2), 200)
    vi.setSystemTime(Date.now() + 61_000)
    await shown()
    await settle()
    expect((await shown()).map(([account]) => account)).toEqual([id(3), id(1), id(2)])
  })
})

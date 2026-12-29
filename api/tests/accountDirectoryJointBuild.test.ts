import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'
import {
  jointAccountPage, jointRankingSql, rankingsFromChunks,
  type AccountSort, type JointRankingChunk, type TopAccountRow,
} from '../src/services/explorerService.ts'

// The prewarm ranks every sort in one read and builds its pages together. Each page must
// be the one a build of its own makes: its sort's order, ties by the group key, and only
// the figures that sort's page states.
const id = (n: number) => `0x${n.toString(16).padStart(64, '0')}`
const chunk = (gkeys: string[], ...at: number[][]): JointRankingChunk =>
  ({ gkeys, ...Object.fromEntries(at.map((positions, i) => [`at${i}`, positions])) }) as JointRankingChunk

describe('one ranking read for several sorts', () => {
  it('orders each sort as its own ranking does, the group key last', () => {
    const sql = jointRankingSql('SELECT 1', ['value', 'user-revenue'])
    expect(sql).toContain('row_number() OVER (ORDER BY isNull(usd_total) ASC, usd_total DESC, gkey) AS r0')
    expect(sql).toMatch(/row_number\(\) OVER \(ORDER BY multiIf\([^\n]+usd_total DESC, gkey ASC, gkey\) AS r1/)
    expect(sql.match(/SELECT 1/g)).toHaveLength(1)
  })

  it('places every key at its position, whatever order the chunks arrive in', () => {
    const rankings = rankingsFromChunks([chunk(['c'], [3], [1]), chunk(['a', 'b'], [1, 2], [3, 2])], ['value', 'supplied'])
    expect(rankings.get('value')).toEqual(['a', 'b', 'c'])
    expect(rankings.get('supplied')).toEqual(['c', 'b', 'a'])
    expect(rankingsFromChunks([], ['value']).get('value')).toEqual([])
  })

  it('refuses an answer that is not the whole ranking', () => {
    expect(() => rankingsFromChunks([chunk(['a', 'b'], [1, 3])], ['value'])).toThrow('incomplete value ranking')
    expect(() => rankingsFromChunks([chunk(['a', 'b'], [1, 1])], ['value'])).toThrow('incomplete value ranking')
    expect(() => rankingsFromChunks([chunk(['a', 'b'], [1])], ['value'])).toThrow('incomplete value ranking')
  })
})

describe('a page cut from a joint build', () => {
  const row = (n: number, more: Partial<TopAccountRow> = {}): TopAccountRow => ({
    account: null, tag: null, portfolioUsd: n, lastBlock: 1, suppliedUsd: null, borrowedUsd: null, ...more,
  })
  const raw = [1, 2, 3].map(n => ({ gkey: id(n), trading_volume_usd: n * 10, liquidation_volume_usd: n * 100 }))
  const rankings = new Map<AccountSort, string[]>([
    ['value', [id(3), id(2), id(1), id(4)]], ['volume', [id(1), id(3)]], ['liquidation', [id(2)]], ['activity', [id(1)]],
  ])

  const at = new Map(raw.map((r, i) => [r.gkey, i]))
  const cut = (sort: AccountSort, rows: TopAccountRow[], offset = 0, depth?: number) =>
    jointAccountPage({ offset, sort }, rankings.get(sort)!, raw, rows, at, depth)

  it('keeps each sort\'s order and length, and leaves out a key the read no longer has', () => {
    const rows = [row(1), row(2), row(3)]
    const value = cut('value', rows), later = cut('value', rows, 50)
    expect(value.rows.map(r => r.portfolioUsd)).toEqual([3, 2, 1])
    expect(value.total).toBe(4)
    expect(later).toEqual({ rows: [], total: 4 })
  })

  it('states a ranked figure the enrichment lacks on that sort\'s page alone', () => {
    const rows = [row(1), row(2), row(3, { tradingVolumeUsd: 7 })]
    const value = cut('value', rows), volume = cut('volume', rows), liquidation = cut('liquidation', rows)
    expect(value.rows.map(r => r.tradingVolumeUsd)).toEqual([7, undefined, undefined])
    expect(value.rows.every(r => r.liquidationVolumeUsd == null)).toBe(true)
    expect(volume.rows.map(r => r.tradingVolumeUsd)).toEqual([10, 7])
    expect(liquidation.rows.map(r => r.liquidationVolumeUsd)).toEqual([200])
    expect(rows[0].tradingVolumeUsd).toBeUndefined()
  })

  it('publishes the proven depth with the activity order only', () => {
    const rows = [row(1), row(2), row(3)]
    const value = cut('value', rows, 0, 16), activity = cut('activity', rows, 0, 16)
    expect('rankedDepth' in value).toBe(false)
    expect(activity.rankedDepth).toBe(16)
  })
})

describe('the prewarm pass', () => {
  beforeEach(() => { vi.resetModules() })
  afterEach(() => { vi.restoreAllMocks() })

  const ids = Array.from({ length: 120 }, (_, i) => id(i + 1))
  type Gate = (query: string, params: string) => Promise<void> | undefined
  const directory = (jointFails: boolean, gate: Gate = () => undefined, soloUsd = 0): { client: ClickHouseClient; queries: string[]; persisted: { snapshot_key: string; payload_json: string }[]; stored: Map<string, Record<string, unknown>> } => {
    const queries: string[] = []
    const persisted: { snapshot_key: string; payload_json: string }[] = []
    const reversed = [...ids].reverse()
    const stored = new Map<string, Record<string, unknown>>()
    const answer = (query: string, params?: Record<string, unknown>): unknown[] => {
      if (query.includes('FROM price_data.account_directory_snapshots')) {
        const row = stored.get(String(params?.snapshotKey))
        return row ? [row] : []
      }
      if (query.includes('-- explorer:accounts-rank-sorts')) {
        if (jointFails) throw new Error('no joint ranking')
        const at = (order: string[]) => ids.map(key => order.indexOf(key) + 1)
        return [chunk(ids, at(ids), ...Array.from({ length: 7 }, () => at(reversed)))]
      }
      if (query.includes('-- explorer:accounts-rank')) return (query.includes('ORDER BY isNull(usd_total) ASC') ? ids : reversed).map(gkey => ({ gkey }))
      const keys = (params?.pageKeys as string[] | undefined) ?? []
      const more = keys.length > 50 ? 0 : soloUsd
      return keys.map(gkey => ({
        gkey, label_id: '', lname: '', color: '', icon: '', members: '1', sample: gkey, last_block: 1, usd: 1, usd_total: Number(gkey) + more,
        mm_col: 0, mm_debt: 0, mm_present: 0, mm_hf: '', mm_worst_acct: null, supplemental_present: 0, supplemental_debt: 0,
        supplemental_hf: '', has_identity: 0, activity_count: 0, activity_count_complete: 0, trading_volume_usd: query.includes('trade_volume AS (') ? 5 : 0,
        liquidation_volume_usd: query.includes('liquidation_volume AS (') ? 6 : 0, revenue_usd: 0, user_revenue_usd: null, ur_has_user: 1, top_assets: [], other_assets: 0,
      }))
    }
    const client = {
      query: async ({ query, query_params }: { query: string; query_params?: Record<string, unknown> }) => {
        queries.push(query)
        await gate(query, JSON.stringify(query_params ?? {}) + query)
        const rows = answer(query, query_params)
        return { json: async () => rows, text: async () => '' }
      },
      insert: async ({ table, values }: { table: string; values: { snapshot_key: string; payload_json: string }[] }) => {
        if (table.endsWith('account_directory_snapshots')) persisted.push(...values)
      },
      command: async () => {}, close: async () => {},
    } as unknown as ClickHouseClient
    return { client, queries, persisted, stored }
  }

  const run = async (jointFails: boolean) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const service = await import('../src/services/explorerService.ts')
    const { client, queries, persisted } = directory(jointFails)
    service.initExplorerService(client)
    service.startAccountsPrewarm()
    await vi.waitFor(() => expect(persisted).toHaveLength(service.prewarmedAccountBlocks().length), { timeout: 5_000 })
    service.stopExplorerBackgroundTasks()
    const pages = new Map(persisted.map(p => [p.snapshot_key, JSON.parse(p.payload_json) as { rows: { portfolioUsd: number }[]; total: number }]))
    return { queries, pages }
  }

  it('reads the directory once to rank and once for the rows of all its pages', async () => {
    const { queries, pages } = await run(false)
    expect(queries.filter(q => q.includes('-- explorer:accounts-rank'))).toHaveLength(1)
    expect(queries.filter(q => q.includes('{pageKeys:Array(String)}'))).toHaveLength(1)
    const value = [...pages].filter(([key]) => key.includes(':value:')).sort()
    expect(value.map(([, p]) => p.rows.map(r => r.portfolioUsd))).toEqual([ids.slice(0, 50).map(Number), ids.slice(50, 100).map(Number)])
    expect([...pages].find(([key]) => key.includes(':health:'))![1].rows[0].portfolioUsd).toBe(120)
  })

  it('builds the same pages one at a time when the joint build fails', async () => {
    const alone = await run(true)
    vi.resetModules()
    const joint = await run(false)
    expect(new Map([...alone.pages].sort())).toEqual(new Map([...joint.pages].sort()))
  })

  // A pass with `gate` holding some of its reads back.
  const start = async (gate: Gate, soloUsd = 0) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const service = await import('../src/services/explorerService.ts')
    const cache = await import('../src/services/cache.ts')
    const world = directory(false, gate, soloUsd)
    service.initExplorerService(world.client)
    const landed = () => world.persisted.map(p => p.snapshot_key.split(':').slice(1, 3).join(':'))
    return { service, cache, landed, ...world }
  }
  const gateway = () => {
    let open!: () => void
    const opened = new Promise<void>(resolve => { open = resolve })
    return { open, opened }
  }
  const isJointRanking = (query: string) => query.includes('-- explorer:accounts-rank-sorts')
  type Page = { rows: { portfolioUsd: number; tradingVolumeUsd?: number; liquidationVolumeUsd?: number }[]; total: number }

  it('publishes a page without waiting for the rows of a later one', async () => {
    const slow = gateway()
    // A per-row read of the other sorts' first row; the shared reads name every row.
    const { service, landed } = await start((_query, asked) => (asked.includes(id(120)) && !asked.includes(id(1)) ? slow.opened : undefined))
    service.startAccountsPrewarm()
    await vi.waitFor(() => expect(landed()).toEqual(['value:0']))
    const page = await service.getAccounts(0, 50, 'value')
    expect(page.rows[0].portfolioUsd).toBe(1)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(landed()).toEqual(['value:0'])
    slow.open()
    await vi.waitFor(() => expect(landed()).toHaveLength(service.prewarmedAccountBlocks().length))
    service.stopExplorerBackgroundTasks()
  })

  it('states a volume or liquidation figure of the ranking read on that sort\'s page alone', async () => {
    const { pages } = await run(false)
    const rows = (sort: string) => ([...pages].find(([key]) => key.includes(`:${sort}:0`))![1] as Page).rows
    expect(rows('value').every(r => r.tradingVolumeUsd == null && r.liquidationVolumeUsd == null)).toBe(true)
    expect(rows('volume').every(r => r.tradingVolumeUsd === 5 && r.liquidationVolumeUsd == null)).toBe(true)
    expect(rows('liquidation').every(r => r.liquidationVolumeUsd === 6 && r.tradingVolumeUsd == null)).toBe(true)
  })

  it('leaves its rankings for the pages it does not build', async () => {
    const { service, queries, landed } = await start(() => undefined)
    service.startAccountsPrewarm()
    await vi.waitFor(() => expect(landed()).toHaveLength(service.prewarmedAccountBlocks().length))
    const later = await service.getAccounts(100, 50, 'health')
    expect(later.rows.map(r => r.portfolioUsd)).toEqual(ids.slice(0, 20).reverse().map(Number))
    expect(queries.filter(q => q.includes('-- explorer:accounts-rank'))).toHaveLength(1)
    service.stopExplorerBackgroundTasks()
  })

  it('reads the rows the held rankings name beside the new ranking, and only a missing one after it', async () => {
    const ranking = gateway()
    const reads: string[] = []
    const { service, cache, landed } = await start((query, asked) => {
      if (query.includes('{pageKeys:Array(String)}')) reads.push(asked)
      return isJointRanking(query) ? ranking.opened : undefined
    })
    // The held ranking has every key but the one now first, and its first two swapped.
    for (const sort of ['value', 'supplied', 'borrowed', 'health', 'identity', 'activity', 'volume', 'liquidation'])
      cache.cacheInstall(service.accountDirectoryRankKey(sort), [ids[2], ids[1], ...ids.slice(3)], 1_800_000, 0)
    service.startAccountsPrewarm()
    await vi.waitFor(() => expect(reads).toHaveLength(1))
    expect(landed()).toEqual([])
    ranking.open()
    await vi.waitFor(() => expect(landed()).toHaveLength(service.prewarmedAccountBlocks().length))
    expect(reads).toHaveLength(2)
    expect(reads[1]).toContain(id(1))
    expect(reads[1]).not.toContain(id(2))
    const page = await service.getAccounts(0, 50, 'value')
    expect(page.rows.map(r => r.portfolioUsd)).toEqual(ids.slice(0, 50).map(Number))
    service.stopExplorerBackgroundTasks()
  })

  it('does not hold up the reader of a key that holds nothing', async () => {
    const slow = gateway()
    const { service, queries, persisted } = await start(query => (isJointRanking(query) ? slow.opened : undefined))
    service.startAccountsPrewarm()
    await vi.waitFor(() => expect(queries.some(isJointRanking)).toBe(true))
    const page = await service.getAccounts(0, 50, 'value')
    expect(page.rows).toHaveLength(50)
    expect(persisted.length).toBeLessThan(2)
    slow.open()
    await vi.waitFor(() => expect(persisted.length).toBeGreaterThanOrEqual(service.prewarmedAccountBlocks().length))
    service.stopExplorerBackgroundTasks()
  })

  // One key, two builds: a reader's own and the pass's. The reader's rows read 1,000 USD
  // higher, so the page left in the cache says whose it is.
  const race = async (sort: AccountSort, gate: (gates: { reader: Promise<void>; pass: Promise<void> }) => Gate) => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-01-01T00:00:00Z') })
    const reader = gateway(), pass = gateway()
    const world = await start(gate({ reader: reader.opened, pass: pass.opened }), 1_000)
    const key = `explorer:accounts:v1-r11:${sort}:0:50`
    world.cache.cacheInstall(key, { rows: [], total: 0 }, 1_800_000, 0)
    const later = () => vi.setSystemTime(Date.now() + 5_000)
    const settle = () => new Promise(resolve => setTimeout(resolve, 60))
    const finish = async (order: 'reader first' | 'pass first'): Promise<number | undefined> => {
      const gates = order === 'reader first' ? [reader, pass] : [pass, reader]
      for (const gate of gates) { gate.open(); await settle() }
      await vi.waitFor(() => expect(world.landed().length).toBeGreaterThan(world.service.prewarmedAccountBlocks().length))
      await settle()
      world.service.stopExplorerBackgroundTasks()
      return world.cache.peekCached<Page>(key)?.rows[0]?.portfolioUsd
    }
    return { ...world, later, settle, finish }
  }
  const isReaderRows = (query: string, asked: string) => query.includes('{pageKeys:Array(String)}') && (asked.match(/"0x/g)?.length ?? 0) <= 50

  it.each(['reader first', 'pass first'] as const)('replaces the build a reader started before it (%s)', async order => {
    const { service, later, settle, finish } = await race('value', gates => (query, asked) =>
      isJointRanking(query) ? gates.pass : isReaderRows(query, asked) ? gates.reader : undefined)
    void service.getAccounts(0, 50, 'value')
    await settle()
    later()
    service.startAccountsPrewarm()
    await settle()
    expect(await finish(order)).toBe(1)
  })

  it.each(['reader first', 'pass first'] as const)('leaves the build a reader started after it (%s)', async order => {
    const { service, later, settle, finish } = await race('health', gates => (query, asked) =>
      isReaderRows(query, asked) ? gates.reader
        : asked.includes(id(1)) && !asked.includes(id(120)) ? gates.pass : undefined)
    service.startAccountsPrewarm()
    await settle()
    later()
    void service.getAccounts(0, 50, 'health')
    await settle()
    expect(await finish(order)).toBe(1_120)
  })

  it.each([['older', 1_120], ['newer', 7]] as const)('takes a stored page that is %s than the one in memory by when each was read', async (age, expected) => {
    const { service, cache, later, settle, stored } = await race('health', () => () => undefined)
    later()
    void service.getAccounts(0, 50, 'health')
    await settle()
    stored.set('v1-r11:health:0:50', {
      payload_json: JSON.stringify({ rows: [{ portfolioUsd: 7 }], total: 1 }), age: 0, covers_current_generation: 1,
      read_at: Date.now() / 1000 + (age === 'older' ? -1 : 1),
    })
    service.startAccountsPrewarm()
    await settle()
    service.stopExplorerBackgroundTasks()
    expect(cache.peekCached<Page>('explorer:accounts:v1-r11:health:0:50')?.rows[0]?.portfolioUsd).toBe(expected)
  })

  it('keeps the pages before one that fails and builds the rest from the same ranking', async () => {
    const { service, cache, queries, persisted, landed } = await start((query, asked) =>
      query.includes('{pageKeys:Array(String)}') && (asked.match(/"0x/g)?.length ?? 0) === 1 ? Promise.reject(new Error('no row')) : undefined)
    // The held rankings lack only the first row of every sort but value, so the second page needs a read of its own.
    cache.cacheInstall(service.accountDirectoryRankKey('value'), ids, 1_800_000, 0)
    for (const sort of ['supplied', 'borrowed', 'health', 'identity', 'activity', 'volume', 'liquidation'])
      cache.cacheInstall(service.accountDirectoryRankKey(sort), ids.slice(0, 119).reverse(), 1_800_000, 0)
    service.startAccountsPrewarm()
    const blocks = service.prewarmedAccountBlocks().map(b => `${b.sort}:${b.offset}`)
    await vi.waitFor(() => expect(landed()).toHaveLength(blocks.length))
    service.stopExplorerBackgroundTasks()
    expect(landed()).toEqual(blocks)
    expect(queries.filter(q => q.includes('-- explorer:accounts-rank'))).toHaveLength(1)
    // One read for the first page, the failed one, and one for each page after it.
    expect(queries.filter(q => q.includes('{pageKeys:Array(String)}'))).toHaveLength(blocks.length + 1)
    const first = persisted.map(p => (JSON.parse(p.payload_json) as Page).rows[0].portfolioUsd)
    expect(first).toEqual(blocks.map(b => (b === 'value:0' ? 1 : b === 'value:50' ? 51 : 120)))
  })
})

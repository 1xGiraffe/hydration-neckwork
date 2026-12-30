import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'
import { FAST_RELAY_FILLED_TOPIC } from '../src/services/wormholeFastRelay.ts'

const account = `0x${'a1'.repeat(32)}`
const HEAD = 1_000_000

// What the plan asks before it states its arms: 1 = the source holds a row of the account.
const NOTHING = { swaps: 0, liquidity: 0, dca: 0, mm: 0, transfers: 0 }
const EVERYTHING = { swaps: 1, liquidity: 1, dca: 1, mm: 1, transfers: 1 }
type Sources = typeof NOTHING
// The read of an account's EVM-only legs, which the statement carries as literals once they
// pass the pallet transfers' own filters.
const EVM_TRANSFERS = 'SELECT block_height, event_index, ifNull(extrinsic_index, 4294967295) AS xi'
const EVM_FILTERS = 'SELECT block_height, event_index FROM (SELECT c.1 AS block_height'

// The statement one exact total is counted by, as the service sends it, against a server
// that answers every other read with no row.
describe('the exact count’s statement', () => {
  let asked: string[]
  let sources: Sources | null
  let headers: Array<{ rule_fp: string; enum_fp: string; family: string }>
  // Sources above a stored head, when they differ; served only once a header is `kept`.
  let above: Sources | null
  let kept: boolean
  let hsmTrades: boolean
  let evmTransfer: boolean
  // A read that fails the first time it is asked.
  let failing: string | null
  let fills: number[]
  let service: typeof import('../src/services/explorerService.ts')
  // The source marks' reads under way, and the most there were at once.
  let marksReading: number
  let marksTogether: number

  beforeEach(async () => {
    vi.resetModules()
    // A sampled answer is recounted off the request, which adds reads to `asked`.
    vi.stubEnv('ACTIVITY_SCOPE_STORE_SHADOW_RATE', '0')
    asked = []
    sources = null
    headers = []
    above = null
    kept = false
    hsmTrades = false
    evmTransfer = false
    failing = null
    fills = []
    marksReading = marksTogether = 0
    service = await import('../src/services/explorerService.ts')
    const client = {
      query: async ({ query }: { query: string }) => {
        asked.push(query)
        if (query.includes(' AS refs, ')) {
          marksTogether = Math.max(marksTogether, ++marksReading)
          await new Promise(resolve => setTimeout(resolve, 5))
          marksReading--
        }
        if (failing && query.includes(failing)) {
          failing = null
          throw new Error('read failed')
        }
        const rows = query.includes('raw_ingestion_state') ? [{ head: HEAD }]
          : query.includes('AS total FROM per_block') ? [{ total: '7' }]
          : query.includes('activity_scope_headers FINAL') ? (kept ? headers.slice(-1) : [])
          : query.includes(' AS swaps,') && above && query.includes('block_height > ') ? [above]
          : hsmTrades && query.startsWith("SELECT 1 FROM price_data.pool_swap_legs WHERE venue = 'hsm'") ? [{ 1: 1 }]
          : evmTransfer && query.includes('erc20:wallet-contracts:current') ? [{ contract: `0x${'cc'.repeat(20)}`, asset_id: 222, active: 1 }]
          : evmTransfer && query.startsWith('SELECT 1 FROM price_data.erc20_party_transfers') ? [{ 1: 1 }]
          : evmTransfer && query.startsWith(EVM_TRANSFERS) ? [{ block_height: 900_123, event_index: 4, xi: 2, ts: '2026-12-01 00:00:00', from_address: `0x${'a1'.repeat(20)}`, to_address: `0x${'b2'.repeat(20)}`, asset_id: 222, amount: '5' }]
          : evmTransfer && query.startsWith(EVM_FILTERS) ? [{ block_height: 900_123, event_index: 4 }]
          : query.includes('account_swap_activity_queue') ? [{ n: 0 }]
            : query.includes(' AS swaps,') && sources ? [sources]
              : query.includes(FAST_RELAY_FILLED_TOPIC) ? fills.map(block => ({ block_height: block, event_index: 1, contract: `0x${'99'.repeat(20)}` })) : []
        return { json: async () => rows }
      },
      command: async ({ query }: { query: string }) => { asked.push(query) },
      insert: async ({ table, values }: { table: string; values: typeof headers }) => { if (table.endsWith('activity_scope_headers')) headers.push(...values) },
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

  async function statement(type: string, held: Sources | null): Promise<string> {
    sources = held
    await service.getAddressListTotal(account, { tab: 'activity', type })
    const found = asked.filter(q => q.includes('INSERT INTO price_data.activity_scope_blocks'))
    expect(found).toHaveLength(1)
    return found[0]
  }

  // An account's H160 emits an index update with every borrow and repayment, several
  // times its actions, and each event asked for is a primary-key read of raw_events.
  it('asks raw_events about money-market actions only', async () => {
    const reads = (await statement('all', EVERYTHING)).split('FROM price_data.account_money_market_activity').slice(1)
    // The arm, the extrinsics it owns, its hook owners and those owners' extrinsics.
    expect(reads).toHaveLength(4)
    for (const read of reads) {
      const next = read.indexOf('SELECT')
      const where = next < 0 ? read : read.slice(0, next)
      expect(where).toContain("event_name IN ('Supply'")
      expect(where).toContain("lower(ifNull(pool_address, '')) IN (")
    }
  })

  // Every table a source's rows are read from, by any arm, ownership set or exclusion.
  const TABLES: Record<keyof Sources, RegExp> = {
    swaps: /FROM price_data\.account_swap_activity\b/,
    liquidity: /FROM price_data\.liquidity_activity(_by_account)?\b/,
    dca: /FROM price_data\.dca_events_by_account\b/,
    mm: /FROM price_data\.account_money_market_activity\b/,
    transfers: /FROM price_data\.account_transfer_activity\b/,
  }
  const read = (sql: string) => (Object.keys(TABLES) as Array<keyof Sources>).filter(source => TABLES[source].test(sql))

  it.each(Object.keys(NOTHING) as Array<keyof Sources>)('reads %s when the account has rows only there, and nothing else', async source => {
    expect(read(await statement('all', { ...NOTHING, [source]: 1 }))).toEqual([source])
  })

  it.each(Object.keys(NOTHING) as Array<keyof Sources>)('reads every other source when only %s is empty', async source => {
    // Transfers are what the ownership sets are for: without any, each source keeps its own arm.
    expect(read(await statement('all', { ...EVERYTHING, [source]: 0 }))).toEqual(Object.keys(NOTHING).filter(s => s !== source))
  })

  it('reads every source when the question went unanswered', async () => {
    expect(read(await statement('all', null))).toEqual(Object.keys(NOTHING))
  })

  it('leaves the transfers’ hook scope out only when no source can hold a hook act', async () => {
    expect(await statement('transfer', { ...NOTHING, transfers: 1 })).not.toContain('hook_')
  })
  it.each(['swaps', 'liquidity', 'dca', 'mm'] as const)('scopes hook transfers to the acts of %s', async source => {
    const sql = await statement('transfer', { ...NOTHING, transfers: 1, [source]: 1 })
    expect(sql).toContain('hook_owner AS (')
    expect(sql).toContain('LEFT JOIN hook_end')
    expect(sql).toContain('FROM hook_scope')
    expect(read(sql)).toEqual(Object.keys(NOTHING).filter(s => s === source || s === 'transfers'))
  })

  it('asks the tables and conditions the arms read, after the source marks', async () => {
    const sql = await statement('all', EVERYTHING)
    const at = asked.findIndex(q => q.includes(' AS swaps,'))
    const question = asked[at]
    expect(read(question)).toEqual(Object.keys(NOTHING))
    // Each part of the question is a condition the statement itself states.
    const plain = (text: string) => text.replaceAll(' FINAL', '').replace(/\s+/g, ' ')
    const parts = [...plain(question).matchAll(/SELECT 1 FROM (.*?) LIMIT 1\)/g)].map(m => m[1])
    expect(parts).toHaveLength(5)
    // The two schedule events are asked together, as the hook owners read them.
    for (const part of parts) expect(plain(sql).replaceAll('dca_events_by_account AS e', 'dca_events_by_account').replaceAll(' e.', ' ')).toContain(part)
    // A row that lands after the marks are read moves them, so the relation is not trusted.
    const marks = asked.map(q => q.includes(' AS refs,')).lastIndexOf(true)
    expect(marks).toBeGreaterThan(-1)
    expect(at).toBeGreaterThan(marks)
    expect(at).toBeLessThan(asked.indexOf(sql))
  })

  // A failed schedule attempt is a row of the feed without a trade.
  it('asks for failed schedule attempts as well as executed ones', async () => {
    await statement('trade', EVERYTHING)
    const question = asked.find(q => q.includes(' AS swaps,'))!
    expect(question).toContain("'DCA.TradeExecuted'")
    expect(question).toContain("'DCA.TradeFailed'")
  })

  // Direct HSM trades are in no table the question asks.
  it('counts direct HSM trades, and their transfers as theirs, without a stored swap', async () => {
    hsmTrades = true
    const sql = await statement('all', { ...NOTHING, transfers: 1 })
    const own = sql.slice(sql.indexOf('own_ext AS ('))
    expect(sql).toContain('toUInt8(1) AS hsm')
    expect(own).toMatch(/toUInt8\(1\) AS part_key FROM \(SELECT[^;]*?venue = 'hsm'/)
  })

  it('counts EVM-only transfers without a stored transfer', async () => {
    evmTransfer = true
    expect(await statement('transfer', NOTHING)).toContain('(900123,4,2,')
  })

  // The share leg of a liquidity act is that act's row, not a trade.
  it('leaves share legs of liquidity acts out of the trades exactly when there are such acts', async () => {
    expect(await statement('trade', { ...NOTHING, swaps: 1, liquidity: 1 })).toMatch(/AND NOT \(\(rep_in IN .*\s+AND \(block_height, ext_index\) IN \(\s+SELECT block_height, extrinsic_index FROM price_data\.liquidity_activity_by_account/)
    ;(await import('../src/services/cache.ts')).resetCacheForTests()
    asked = []
    expect(await statement('trade', { ...NOTHING, swaps: 1 })).not.toContain('AND NOT ((rep_in IN')
  })

  it('reads the marks of the account’s sources side by side', async () => {
    await statement('all', EVERYTHING)
    // The indexed events, the ERC-20 and aToken legs, the money market and the two strategies.
    expect(marksTogether).toBe(6)
  })

  it('counts the rows above a stored head by the sources and EVM transfers found above it', async () => {
    evmTransfer = true
    await statement('all', { ...NOTHING, swaps: 1 })
    ;(await import('../src/services/cache.ts')).resetCacheForTests()
    asked = []
    kept = true
    above = { ...NOTHING, dca: 1, transfers: 1 }
    await service.getAddressListTotal(account, { tab: 'activity', type: 'all' })
    expect(asked.some(q => q.includes('INSERT INTO price_data.activity_scope_blocks'))).toBe(false)
    const questions = asked.filter(q => q.includes(' AS swaps,'))
    expect(questions).toHaveLength(1)
    const floor = questions[0].match(/block_height > (\d+)/)![0]
    for (const part of questions[0].split('SELECT 1 FROM ').slice(1)) expect(part).toContain(floor)
    const evmReads = asked.filter(q => q.startsWith(EVM_TRANSFERS))
    expect(evmReads).toHaveLength(1)
    expect(evmReads[0]).toContain(floor)
    const delta = asked.filter(q => q.includes('toString(rows) AS rows FROM per_block'))
    expect(delta).toHaveLength(1)
    expect(read(delta[0])).toEqual(['dca', 'transfers'])
  })

  it.each([['source question', ' AS swaps,'], ['EVM transfer read', EVM_TRANSFERS]])('still answers when one %s fails', async (_, query) => {
    sources = EVERYTHING
    evmTransfer = true
    failing = query
    expect(await service.getAddressListTotal(account, { tab: 'activity', type: 'all' })).toMatchObject({ total: 7 })
    expect(failing).toBeNull()
    expect(asked.filter(q => q.includes(query)).length).toBeGreaterThan(1)
  })

  it('is not asked for a feed of one counted family', async () => {
    await statement('mm', NOTHING)
    expect(asked.some(q => q.includes(' AS swaps,'))).toBe(false)
  })

  // An account's first swap must not retire the relation stored before it as another rule's.
  it('stores the relation under one rule whatever the account holds', async () => {
    await statement('all', NOTHING)
    ;(await import('../src/services/cache.ts')).resetCacheForTests()
    asked = []
    await statement('all', EVERYTHING)
    expect(headers).toHaveLength(2)
    expect(headers[0].rule_fp).toMatch(/^[0-9a-f]{40}$/)
    expect(headers[1].rule_fp).toBe(headers[0].rule_fp)
  })

  // Every scope's transfers leave out every relay delivery's legs, so a new delivery, which
  // changes no block below it, must not retire the relations stored below it.
  it('keeps a stored relation through a relay delivery above its head, and not through one below', async () => {
    const stored = async (blocks: number[]) => {
      fills = blocks
      asked = []
      ;(await import('../src/services/cache.ts')).resetCacheForTests()
      const sql = await statement('all', EVERYTHING)
      for (const block of blocks) expect(sql).toMatch(new RegExp(`toUInt32\\(block_height\\) IN \\([\\d,]*\\b${block}\\b`))
      const { rule_fp, enum_fp } = headers.pop()!
      return { rule_fp, enum_fp }
    }
    const before = await stored([500_000])
    expect(await stored([500_000, HEAD])).toEqual(before)
    const below = await stored([500_000, 600_000, HEAD])
    expect(below.rule_fp).toBe(before.rule_fp)
    expect(below.enum_fp).not.toBe(before.enum_fp)
  })

  // The routes state the default unit on every request, the sweep of the totals states none.
  it('stores one relation for a feed asked for with the default unit and without one', async () => {
    const familyOf = async (value?: { unit: 'usd' | 'token'; token?: string }) => {
      ;(await import('../src/services/cache.ts')).resetCacheForTests()
      await service.getAddressListTotal(account, { tab: 'activity', type: 'all', ...(value ? { value } : {}) })
      return headers.pop()!.family
    }
    const swept = await familyOf()
    expect(await familyOf({ unit: 'usd' })).toBe(swept)
    expect(await familyOf({ unit: 'token' })).not.toBe(swept)
    expect(await familyOf({ unit: 'usd', token: '5' })).not.toBe(swept)
  })
})

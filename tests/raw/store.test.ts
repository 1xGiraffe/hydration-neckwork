import { afterEach, describe, expect, it } from 'vitest'
import { RawDatabase } from '../../src/raw/database.ts'
import { RawClickHouseStore } from '../../src/raw/store.ts'
import type { RawBalanceObservationRow } from '../../src/raw/types.ts'

class FakeClickHouseClient {
  readonly inserts: Array<{ table: string; values: unknown[] }> = []

  async insert(options: { table: string; values: unknown[] }): Promise<void> {
    this.inserts.push({ table: options.table, values: options.values })
  }
}

function balanceRow(blockHeight: number, id: number): RawBalanceObservationRow {
  return {
    block_height: blockHeight,
    block_timestamp: '2026-07-01 00:00:00',
    observation_id: `event:${id}`,
    account_id: `0x${id.toString(16).padStart(64, '0')}`,
    asset_kind: 'substrate',
    asset_id: '0',
    free: '1',
    reserved: '0',
    frozen: '0',
    total: '1',
    nonce: 0,
    flags: null,
    source_kind: 'event',
    source_name: 'Balances.Transfer',
    source_event_index: id,
    source_call_address: null,
    evidence_json: '{}',
    ingest_source: 'test',
  }
}

describe('RawClickHouseStore balance observation inserts', () => {
  afterEach(() => {
    delete process.env.RAW_BALANCE_INSERT_CHUNK_SIZE
    delete process.env.RAW_BALANCE_INSERT_MAX_BYTES
  })

  it('chunks large balance observation flushes by row count', async () => {
    process.env.RAW_BALANCE_INSERT_CHUNK_SIZE = '2'
    const fake = new FakeClickHouseClient()
    const store = new RawClickHouseStore(fake as never, 10_000)

    store.addBalanceObservations([
      balanceRow(10, 1),
      balanceRow(11, 2),
      balanceRow(12, 3),
      balanceRow(13, 4),
      balanceRow(14, 5),
    ])

    await store.flushBalanceObservations()

    expect(fake.inserts.map(i => i.values.length)).toEqual([2, 2, 1])
    expect(fake.inserts.map(i => i.table)).toEqual([
      'price_data.raw_balance_observations',
      'price_data.raw_balance_observations',
      'price_data.raw_balance_observations',
    ])
    // Every observation is written exactly once, in order: chunking must not drop
    // or repeat a row, and the ReplacingMergeTree key is what makes a replay safe.
    expect(fake.inserts.flatMap(i => (i.values as RawBalanceObservationRow[]).map(row => row.block_height)))
      .toEqual([10, 11, 12, 13, 14])
  })

  it('splits balance observation inserts by estimated JSON bytes', async () => {
    process.env.RAW_BALANCE_INSERT_CHUNK_SIZE = '100'
    process.env.RAW_BALANCE_INSERT_MAX_BYTES = '900'
    const fake = new FakeClickHouseClient()
    const store = new RawClickHouseStore(fake as never, 10_000)

    const rows = [balanceRow(20, 1), balanceRow(21, 2), balanceRow(22, 3)]
      .map((row, i) => ({ ...row, evidence_json: JSON.stringify({ payload: 'x'.repeat(500), i }) }))
    store.addBalanceObservations(rows)

    await store.flushBalanceObservations()

    expect(fake.inserts).toHaveLength(3)
    expect(fake.inserts.every(i => i.values.length === 1)).toBe(true)
    expect(fake.inserts.flatMap(i => (i.values as RawBalanceObservationRow[]).map(row => row.block_height)))
      .toEqual([20, 21, 22])
  })
})

const settle = () => new Promise(resolve => setImmediate(resolve))

// Every insert stays open until the test lets it finish, so the test sees which ones overlap.
class GatedClickHouseClient {
  readonly started: string[] = []
  private readonly open = new Map<string, { resolve: () => void; reject: (error: Error) => void }>()

  insert({ table }: { table: string }): Promise<void> {
    const name = table.replace('price_data.', '')
    this.started.push(name)
    return new Promise((resolve, reject) => this.open.set(name, { resolve, reject }))
  }

  running(): string[] {
    return [...this.open.keys()]
  }

  async finish(table: string, error?: Error): Promise<void> {
    const insert = this.open.get(table)
    if (insert == null) throw new Error(`${table} is not being inserted`)
    this.open.delete(table)
    if (error == null) insert.resolve()
    else insert.reject(error)
    await settle()
  }
}

// The inserts at the start of the first step that nothing orders among themselves.
const CORE = ['raw_blocks', 'raw_extrinsics', 'raw_calls']

// Two lanes per step; the first lane of the first step starts once CORE is written.
const STEPS = [
  [
    ['raw_events'],
    ['raw_block_snapshots', 'raw_account_aliases', 'raw_balance_observations'],
  ],
  [
    ['raw_evm_logs', 'raw_money_market_events', 'raw_money_market_reserves', 'raw_xcm_activity'],
    [
      'raw_money_market_positions', 'raw_lm_farm_entries', 'raw_account_state_observations',
      'raw_money_market_oracle_prices', 'money_market_collateral_anchor', 'raw_parser_warnings',
    ],
  ],
]

function fillEveryTable(store: RawClickHouseStore): void {
  const rows = [{ block_height: 10 }] as never
  store.addBlocks(rows)
  store.addExtrinsics(rows)
  store.addCalls(rows)
  store.addEvents(rows)
  store.addSnapshots(rows)
  store.addAccountAliases(rows)
  store.addBalanceObservations(rows)
  store.addEvmLogs(rows)
  store.addMoneyMarketEvents(rows)
  store.addMoneyMarketPositions(rows)
  store.addMoneyMarketReserves(rows)
  store.addXcmActivity(rows)
  store.addLmFarmEntries(rows)
  store.addAccountStateObservations(rows)
  store.addMoneyMarketOraclePrices(rows)
  store.addMoneyMarketCollateralAnchors(rows)
  store.addParserWarnings(rows)
}

function gatedTransaction(): { client: GatedClickHouseClient; done: Promise<void> } {
  const client = new GatedClickHouseClient()
  const store = new RawClickHouseStore(client as never)
  const database = new RawDatabase('raw-live')
  ;(database as unknown as { store: RawClickHouseStore }).store = store
  const done = database.transact(
    { nextHead: { height: 10, hash: '0x10' }, isOnTop: true } as never,
    async () => fillEveryTable(store),
  )
  return { client, done }
}

describe('RawClickHouseStore flush order', () => {
  it.each([[0, 1], [1, 0]])('starts the logs only once events and balances are in, and the checkpoint last (lane %i slower)', async (slow, quick) => {
    const { client, done } = gatedTransaction()
    await settle()
    expect(client.running().sort()).toEqual([...CORE, STEPS[0][1][0]].sort())
    for (const table of CORE) await client.finish(table)
    for (const lanes of STEPS) {
      expect(client.running().sort()).toEqual([lanes[0][0], lanes[1][0]].sort())
      for (const table of lanes[quick]) await client.finish(table)
      expect(client.running()).toEqual([lanes[slow][0]])
      for (const table of lanes[slow]) await client.finish(table)
    }
    expect(client.running()).toEqual(['raw_ingestion_state'])
    await client.finish('raw_ingestion_state')
    await done
    // Every table once, each lane in its own order.
    expect(client.started).toHaveLength(CORE.length + STEPS.flat(2).length + 1)
    for (const lane of STEPS.flat()) expect(client.started.filter(table => lane.includes(table))).toEqual(lane)
  })

  it.each(CORE)('starts the events only once %s is in, whichever of the three is last', async last => {
    const { client, done } = gatedTransaction()
    await settle()
    for (const table of CORE.filter(table => table !== last)) await client.finish(table)
    expect(client.started).not.toContain('raw_events')
    await client.finish(last)
    expect(client.started).toContain('raw_events')

    for (const table of [...STEPS.flat(2), 'raw_ingestion_state']) await client.finish(table)
    await done
  })

  it.each(CORE)('a failed %s insert surfaces after everything running has stopped, and nothing else starts', async refused => {
    const { client, done } = gatedTransaction()
    let error: unknown
    void done.catch(reason => { error = reason })
    await settle()

    await client.finish(refused, new Error('insert refused'))
    for (const table of CORE.filter(table => table !== refused)) await client.finish(table)
    expect(error).toBeUndefined()
    for (const table of STEPS[0][1]) await client.finish(table)

    expect(error).toEqual(new Error('insert refused'))
    expect(client.running()).toEqual([])
    expect(client.started.sort()).toEqual([...CORE, ...STEPS[0][1]].sort())
  })

  it.each([[0, 0], [0, 1], [1, 0], [1, 1]])('step %i: a failure in lane %i surfaces after the other lane has stopped, and leaves the checkpoint', async (step, lane) => {
    const { client, done } = gatedTransaction()
    let error: unknown
    void done.catch(reason => { error = reason })
    await settle()
    for (const table of [...CORE, ...STEPS.slice(0, step).flat(2)]) await client.finish(table)

    await client.finish(STEPS[step][lane][0], new Error('insert refused'))
    expect(error).toBeUndefined()
    for (const table of STEPS[step][1 - lane]) await client.finish(table)

    expect(error).toEqual(new Error('insert refused'))
    expect(client.running()).toEqual([])
    for (const table of STEPS[step][lane].slice(1)) expect(client.started).not.toContain(table)
    expect(client.started).not.toContain('raw_ingestion_state')
    if (step === 0) expect(client.started).not.toContain('raw_evm_logs')
  })
})

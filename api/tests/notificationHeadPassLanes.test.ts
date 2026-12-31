import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The head pass's half for the kinds that watch rows rather than accounts. It brings their
// alerts forward and the ticks stay the ones that lose nothing, so each test ends with what
// was written and sent by both together.

let filed = 0
let onFiled: (() => void) | null = null
// The snapshot lane reads the fee multiplier from the node for every all-events rule.
vi.mock('../src/services/feeMultiplier.ts', () => ({ readFeeMultiplier: async () => null }))
vi.mock('../src/db/accountSwapQueue.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/db/accountSwapQueue.ts')>(),
  swapsFiledHead: () => filed,
  onSwapsFiled: (listener: () => void) => { onFiled = listener; return () => { onFiled = null } },
}))

interface Transfer { blockHeight: number; eventIndex: number }
let transfers: Transfer[] = []
let feedReads: (string | undefined)[] = []
let feedFails = false
let feedGate: Promise<void> | null = null
vi.mock('../src/services/explorerService.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/explorerService.ts')>(),
  getRecentActivity: async (_limit: number, from?: string, _to?: string, _offset?: number, type?: string) => {
    feedReads.push(from)
    if (feedGate) await feedGate
    if (feedFails) throw new Error('unavailable')
    return type !== 'transfer' ? [] : transfers.map(t => ({
      type: 'transfer', timestamp: '2026-08-18 10:00:00', extrinsicIndex: 1, who: null, to: null, valueUsd: 5_000, amount: '1000000000000',
      asset: { assetId: 0, iconAssetId: 0, symbol: 'HDX', name: 'HDX', decimals: 12, parachainId: null, origin: null }, ...t,
    }))
  },
}))

let actions: { blockHeight: number }[] = []
let timelineReads: number[] = []
const timeline = () => actions.map(a => ({
  kind: 'pause', label: `Call paused at ${a.blockHeight}`, detail: 'Omnipool.sell', blockHeight: a.blockHeight,
  blockTimestamp: '2026-08-18 10:00:00', extrinsicIndex: 1, asset: null,
}))
vi.mock('../src/services/securityService.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/securityService.ts')>(),
  getSecurityDashboard: async () => ({ timeline: timeline() }),
  securityTimelineThrough: async (block: number) => { timelineReads.push(block); return timeline() },
}))

import {
  evaluatorCursors, evaluatorParkedSubmissions, evaluatorStatus, initEvaluator, resetEvaluatorForTests, runEvaluatorTick,
  startNotificationEvaluator, stopNotificationEvaluator,
} from '../src/notifications/evaluator.ts'
import { createRule, initNotifications, loadNotifications, upsertTelegramChannel } from '../src/notifications/notificationStore.ts'
import { resetDeliveryStateForTests } from '../src/notifications/delivery.ts'
import { fakeClient, insertedRows, type FakeClient } from './helpers/userFakes.ts'

const OWNER = '0x' + 'aa'.repeat(32)

interface ChainEvent { block: number; index: number; name: string }
let client: FakeClient
let events: ChainEvent[]
let tables: Record<string, Record<string, unknown>[]>
let sends: string[]

const settle = () => new Promise(resolve => setTimeout(resolve, 20))
const inbox = () => insertedRows(client, 'user_notification_inbox')
const alerts = () => inbox().map(r => `${r.kind}@${r.block_height}`).sort()
const head = (block: number) => { tables.raw_ingestion_state[0].head = block }
const quiet = (block: number): ChainEvent => ({ block, index: 0, name: 'System.ExtrinsicSuccess' })
/** The checkpoint names the block; what of it is readable is whatever `events` holds. */
const file = (block: number) => { head(block); filed = block; onFiled?.() }

// The rows of the block-window reads, as the statements ask for them.
function chainClient(): FakeClient {
  const fake = fakeClient(tables)
  const base = fake.query.bind(fake) as unknown as (p: unknown) => Promise<{ json: () => Promise<unknown[]> }>
  fake.query = (async (p: { query: string; query_params?: { from?: number; to?: number } }) => {
    const { from = 0, to = 0 } = p.query_params ?? {}
    const inWindow = events.filter(e => e.block > from && e.block <= to)
    if (p.query.includes('GROUP BY event_name')) {
      const top = new Map<string, number>()
      for (const e of inWindow) top.set(e.name, Math.max(top.get(e.name) ?? 0, e.block))
      return { json: async () => [...top].map(([event_name, t]) => ({ event_name, top: t })) }
    }
    if (p.query.includes('FROM price_data.raw_events') && p.query.includes('{sections:')) {
      return { json: async () => inWindow.filter(e => e.name.startsWith('HSM.')).map(e => ({ block_height: e.block, event_index: e.index, extrinsic_index: 1, event_name: e.name })) }
    }
    if (p.query.includes('FROM price_data.referendum_lifecycle_events') && p.query_params) {
      return { json: async () => inWindow.filter(e => e.name.startsWith('Referenda.')).map(e => ({ ref_index: 7, block_height: e.block, event_index: e.index, event_name: e.name })) }
    }
    if (p.query.includes('FROM price_data.blocks')) return { json: async () => [{ ts: '2026-08-18 10:00:00', f: '2026-08-18', t: '2026-08-18', n: 2 }] }
    return base(p)
  }) as unknown as typeof fake.query
  return fake
}

async function boot(): Promise<void> {
  resetEvaluatorForTests()
  resetDeliveryStateForTests()
  client = chainClient()
  initNotifications(client)
  await loadNotifications()
  initEvaluator(client)
  startNotificationEvaluator(3_600_000)
}

/** The process ends as it stands and starts again on what it had written. */
async function restart(): Promise<void> {
  const written = client.inserts
  const rowsOf = (table: string) => written.filter(i => i.table === `price_data.${table}`).flatMap(i => i.values)
  tables.user_notification_rules = [...tables.user_notification_rules ?? [], ...rowsOf('user_notification_rules')]
  tables.user_notification_channels = [...tables.user_notification_channels ?? [], ...rowsOf('user_notification_channels')]
  tables.user_notification_state = [...tables.user_notification_state ?? [], ...rowsOf('user_notification_state')]
  tables.user_notification_inbox = [...tables.user_notification_inbox ?? [], ...rowsOf('user_notification_inbox')]
  await boot()
}

beforeEach(async () => {
  process.env.TELEGRAM_BOT_TOKEN = 'test-token'
  sends = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body?: string }) => {
    sends.push(String(JSON.parse(init?.body ?? '{}').text ?? ''))
    return { ok: true, status: 200 } as Response
  }))
  filed = 0; events = [quiet(1_000)]; transfers = []; feedReads = []; feedFails = false; feedGate = null; actions = [{ blockHeight: 900 }]; timelineReads = []
  tables = { raw_ingestion_state: [{ head: 1_000 }] }
  await boot()
  await upsertTelegramChannel(OWNER, { chatId: '99', username: 'alice' })
})
afterEach(async () => {
  await stopNotificationEvaluator()
  vi.unstubAllGlobals()
  delete process.env.TELEGRAM_BOT_TOKEN
})

const watchEvents = () => createRule(OWNER, { kind: 'event', params: { section: 'HSM' } })
const watchTransfers = () => createRule(OWNER, { kind: 'large-transfer', params: { minUsd: 1_000 } })

describe('a head pass over the row lanes', () => {
  it('delivers a row once, before the tick that matches it again', async () => {
    await watchEvents()
    await watchTransfers()
    await runEvaluatorTick()
    events.push({ block: 1_001, index: 4, name: 'HSM.ArbitrageExecuted' })
    transfers = [{ blockHeight: 1_001, eventIndex: 6 }]
    file(1_001)
    await settle()
    expect(alerts()).toEqual(['event@1001', 'large-transfer@1001'])
    expect(sends).toHaveLength(2)
    expect(evaluatorCursors()).toMatchObject({ event: 1_000, 'large-transfer': 1_000 })

    await runEvaluatorTick()
    head(1_002)
    events.push(quiet(1_002))
    await runEvaluatorTick()
    await settle()
    expect(alerts()).toEqual(['event@1001', 'large-transfer@1001'])
    expect(sends).toHaveLength(2)
    expect(evaluatorCursors()).toMatchObject({ event: 1_002, 'large-transfer': 1_002 })
  })

  it('reads no source for blocks that hold nothing but their own bookkeeping', async () => {
    await watchTransfers()
    await createRule(OWNER, { kind: 'safety', params: {} })
    await runEvaluatorTick()
    feedReads = []
    events.push(quiet(1_001))
    file(1_001)
    await settle()
    expect(feedReads).toEqual([])
    expect(timelineReads).toEqual([])
    // The blocks are done with: the next pass opens above them.
    events.push({ block: 1_002, index: 3, name: 'Balances.Transfer' })
    file(1_002)
    await settle()
    expect(feedReads).toEqual(['2026-08-18 10:00:00#1001'])
  })

  it('leaves the lane that fails to the tick and runs the others', async () => {
    await watchEvents()
    await watchTransfers()
    await runEvaluatorTick()
    events.push({ block: 1_001, index: 4, name: 'HSM.ArbitrageExecuted' })
    transfers = [{ blockHeight: 1_001, eventIndex: 6 }]
    feedFails = true
    file(1_001)
    await settle()
    expect(alerts()).toEqual(['event@1001'])
    expect(evaluatorStatus().laneAlarm.active).toBe(false)
    feedFails = false
    await runEvaluatorTick()
    await settle()
    expect(alerts()).toEqual(['event@1001', 'large-transfer@1001'])
    expect(sends).toHaveLength(2)
  })

  it('loses nothing when the inbox refuses a write halfway', async () => {
    await watchEvents()
    await watchTransfers()
    await runEvaluatorTick()
    events.push({ block: 1_001, index: 4, name: 'HSM.ArbitrageExecuted' })
    transfers = [{ blockHeight: 1_001, eventIndex: 6 }]
    const insert = client.insert.bind(client)
    client.insert = (async (p: { table: string; values: { kind?: string }[] }) => {
      if (p.values.some(v => v.kind === 'large-transfer')) throw new Error('refused')
      return insert(p as never)
    }) as unknown as typeof client.insert
    file(1_001)
    await settle()
    client.insert = insert as unknown as typeof client.insert
    expect(alerts()).toEqual(['event@1001'])
    expect(sends).toHaveLength(1)
    await runEvaluatorTick()
    await settle()
    expect(alerts()).toEqual(['event@1001', 'large-transfer@1001'])
    expect(sends).toHaveLength(2)
  })

  it('is not repeated by a restart between the record and the send', async () => {
    await watchEvents()
    await runEvaluatorTick()
    events.push({ block: 1_001, index: 4, name: 'HSM.ArbitrageExecuted' })
    // The process goes while its messages are still on their way out.
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})))
    file(1_001)
    await settle()
    expect(alerts()).toEqual(['event@1001'])
    await restart()
    vi.stubGlobal('fetch', vi.fn(async () => { sends.push('again'); return { ok: true, status: 200 } as Response }))
    await runEvaluatorTick()
    file(1_001)
    await settle()
    expect(alerts()).toEqual([])
    expect(tables.user_notification_inbox).toHaveLength(1)
    expect(sends).toEqual([])
  })

  it('is made up for after a restart before the record', async () => {
    await watchEvents()
    await runEvaluatorTick()
    events.push({ block: 1_001, index: 4, name: 'HSM.ArbitrageExecuted' })
    const insert = client.insert
    client.insert = (async () => { throw new Error('refused') }) as unknown as typeof client.insert
    file(1_001)
    await settle()
    client.insert = insert
    expect(alerts()).toEqual([])
    await restart()
    await runEvaluatorTick()
    await settle()
    expect(alerts()).toEqual(['event@1001'])
    expect(sends).toHaveLength(1)
  })

  it('waits for a block whose rows are not readable yet', async () => {
    await watchEvents()
    await runEvaluatorTick()
    file(1_001)
    await settle()
    expect(alerts()).toEqual([])
    events.push({ block: 1_001, index: 4, name: 'HSM.ArbitrageExecuted' }, quiet(1_002))
    file(1_002)
    await settle()
    expect(alerts()).toEqual(['event@1001'])
  })

  it('leaves a row that joins a block it has read to the tick', async () => {
    await watchEvents()
    await runEvaluatorTick()
    events.push(quiet(1_001))
    file(1_001)
    await settle()
    events.push({ block: 1_001, index: 4, name: 'HSM.ArbitrageExecuted' })
    await runEvaluatorTick()
    await settle()
    expect(alerts()).toEqual(['event@1001'])
    expect(sends).toHaveLength(1)
  })

  it('stops between lanes for a tick that comes due, which matches the rest', async () => {
    await createRule(OWNER, { kind: 'large-trade', params: { minUsd: 1_000 } })
    await watchTransfers()
    await runEvaluatorTick()
    feedReads = []
    let open!: () => void
    feedGate = new Promise(resolve => { open = resolve })
    events.push({ block: 1_001, index: 6, name: 'Balances.Transfer' })
    transfers = [{ blockHeight: 1_001, eventIndex: 6 }]
    file(1_001)
    await settle()
    expect(feedReads).toHaveLength(1)
    const due = runEvaluatorTick()
    feedGate = null
    open()
    await due
    await settle()
    // The pass's trades, then the tick's trades and transfers.
    expect(feedReads).toHaveLength(3)
    expect(alerts()).toEqual(['large-transfer@1001'])
    expect(sends).toHaveLength(1)
  })

  it('parks no untitled submission: the tick does', async () => {
    await createRule(OWNER, { kind: 'referendum', params: { phases: ['submitted'] } })
    await runEvaluatorTick()
    events.push({ block: 1_001, index: 2, name: 'Referenda.Submitted' })
    file(1_001)
    await settle()
    expect(evaluatorParkedSubmissions()).toEqual({})
    await runEvaluatorTick()
    expect(alerts()).toEqual([])
    expect(evaluatorParkedSubmissions()).toMatchObject({ 7: { blockHeight: 1_001, eventIndex: 2 } })
  })

  it('asks for the security timeline only when the blocks hold an action', async () => {
    await createRule(OWNER, { kind: 'safety', params: {} })
    await runEvaluatorTick()
    events.push({ block: 1_001, index: 2, name: 'Balances.Transfer' })
    file(1_001)
    await settle()
    expect(timelineReads).toEqual([])
    events.push({ block: 1_002, index: 2, name: 'TransactionPause.TransactionPaused' })
    actions.push({ blockHeight: 1_002 })
    file(1_002)
    await settle()
    expect(timelineReads).toEqual([1_002])
    expect(alerts()).toEqual(['safety@1002'])
    expect(evaluatorCursors().safety).toBe(900)
    await runEvaluatorTick()
    await settle()
    expect(alerts()).toEqual(['safety@1002'])
    expect(sends).toHaveLength(1)
  })
})

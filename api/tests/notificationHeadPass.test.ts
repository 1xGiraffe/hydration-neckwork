import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The pass that delivers a watched account's alert as soon as its block is filed. The
// ticks do the same work after it, so what matters is what the two do to each other: no
// alert twice, none lost, never both at once.

let filed = 0
let onFiled: (() => void) | null = null
vi.mock('../src/db/accountSwapQueue.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/db/accountSwapQueue.ts')>(),
  swapsFiledHead: () => filed,
  onSwapsFiled: (listener: () => void) => { onFiled = listener; return () => { onFiled = null } },
}))

let rows: { blockHeight: number; eventIndex: number; type?: string }[] = []
// The block the page is whole up to, when it says so.
let wholeTo: number | null = null
let failing: string | null = null
let checks: number[] = []
let pages: string[] = []
// What each page read may still wait; each spends three seconds of it.
let budgets: number[] = []
// Every page read waits for `gate`; `reading` counts those under way.
let gate: Promise<void> | null = null
let reading = 0, mostReading = 0
vi.mock('../src/services/explorerService.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/explorerService.ts')>(),
  activityScopesAbove: async (scopes: Map<string, unknown>, floor: number) => {
    checks.push(floor)
    return new Set(rows.some(r => r.blockHeight > floor) ? scopes.keys() : [])
  },
  getAddressActivity: async (address: string, ...rest: unknown[]) => {
    pages.push(address)
    const opts = rest[7] as { settle?: { leftMs: number }; onUnfinished?: (wholeTo: number) => void }
    budgets.push(opts.settle!.leftMs)
    opts.settle!.leftMs -= 3_000
    if (opts.settle && wholeTo != null) opts.onUnfinished?.(wholeTo)
    mostReading = Math.max(mostReading, ++reading)
    try {
      if (gate) await gate
      if (address === failing) throw new Error('unavailable')
      return rows.map(r => ({
        type: 'trade', timestamp: '2026-08-18 10:00:00', extrinsicIndex: 1, who: null, to: null, asset: null, amount: null, valueUsd: 50,
        amountIn: '1000000000000', amountOut: '1000000',
        assetIn: { assetId: 0, iconAssetId: 0, symbol: 'HDX', name: 'HDX', decimals: 12, parachainId: null, origin: null },
        assetOut: { assetId: 10, iconAssetId: 10, symbol: 'USDT', name: 'USDT', decimals: 6, parachainId: null, origin: null },
        ...r,
      }))
    } finally { reading-- }
  },
}))

import {
  evaluatorCounters, evaluatorCursors, evaluatorStatus, initEvaluator, resetEvaluatorForTests, runEvaluatorTick, startNotificationEvaluator, stopNotificationEvaluator,
} from '../src/notifications/evaluator.ts'
import { createRule, initNotifications, loadNotifications, upsertTelegramChannel } from '../src/notifications/notificationStore.ts'
import { resetDeliveryStateForTests } from '../src/notifications/delivery.ts'
import { fakeClient, insertedRows, type FakeClient } from './helpers/userFakes.ts'

const OWNER = '0x' + 'aa'.repeat(32)
const WATCHED = ['15DajYeqgb4ADkb8scVCcNaXjfM1SV9PLvqjNDkpH6kBDRLZ', '13QPUtNGb84S8QTs5CjRfHNGjxeuPFyfXBFcYaHqweUmzHZJ']

let client: FakeClient
let tables: { raw_ingestion_state: { head: number }[]; user_notification_state: { key: string; value: string }[] }
let sends: string[]
const settle = () => new Promise(resolve => setTimeout(resolve, 20))
const alerts = () => insertedRows(client, 'user_notification_inbox').map(r => r.block_height)
const head = (block: number) => { tables.raw_ingestion_state[0].head = block }
// The block is indexed and its swaps are filed.
const file = (block: number) => { head(block); filed = block; onFiled?.() }

beforeEach(async () => {
  resetEvaluatorForTests()
  resetDeliveryStateForTests()
  process.env.TELEGRAM_BOT_TOKEN = 'test-token'
  sends = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body?: string }) => {
    sends.push(String(JSON.parse(init?.body ?? '{}').text ?? ''))
    return { ok: true, status: 200 } as Response
  }))
  filed = 0; rows = []; wholeTo = null; failing = null; checks = []; pages = []; budgets = []; gate = null; reading = 0; mostReading = 0
  tables = { raw_ingestion_state: [{ head: 1_000 }], user_notification_state: [] }
  client = fakeClient(tables)
  initNotifications(client)
  await loadNotifications()
  initEvaluator(client)
  await upsertTelegramChannel(OWNER, { chatId: '99', username: 'alice' })
  startNotificationEvaluator(3_600_000)
})
afterEach(async () => {
  await stopNotificationEvaluator()
  vi.unstubAllGlobals()
  delete process.env.TELEGRAM_BOT_TOKEN
})

const watch = async (...addresses: string[]) => {
  for (const address of addresses) await createRule(OWNER, { kind: 'account-activity', params: { address } })
}

describe('alerts on a filed block', () => {
  it('are delivered at once, and not again by the ticks that match the block later', async () => {
    await watch(WATCHED[0])
    await runEvaluatorTick()
    rows = [{ blockHeight: 1_001, eventIndex: 4 }]
    file(1_001)
    await settle()
    expect(alerts()).toEqual([1_001])
    expect(sends).toHaveLength(1)
    // It only looked at the new block, and the lane's cursor is the ticks' own.
    expect(checks.at(-1)).toBe(1_000)
    expect(evaluatorCursors()['account-activity']).toBe(1_000)

    await runEvaluatorTick()
    head(1_002)
    await runEvaluatorTick()
    await settle()
    expect(alerts()).toEqual([1_001])
    expect(sends).toHaveLength(1)
    expect(evaluatorCursors()['account-activity']).toBe(1_002)
  })

  it('ask nothing for a block a tick or a pass has matched, nor before there is a cursor or a rule', async () => {
    file(999)
    await settle()
    await watch(WATCHED[0])
    file(1_000)
    await settle()
    expect(checks).toEqual([])
    await runEvaluatorTick()
    head(1_003)
    await runEvaluatorTick()
    checks = []
    file(1_003)
    await settle()
    expect(checks).toEqual([])
    file(1_004)
    await settle()
    file(1_004)
    await settle()
    expect(checks).toEqual([1_003])
    expect(pages).toEqual([])
  })

  it('never run beside a tick, and neither is skipped for the other', async () => {
    await watch(WATCHED[0])
    await runEvaluatorTick()
    let open!: () => void
    gate = new Promise(resolve => { open = resolve })
    rows = [{ blockHeight: 1_001, eventIndex: 4 }]
    // A tick comes due during a pass, and two blocks are filed during the tick.
    file(1_001)
    await settle()
    expect(reading).toBe(1)
    const due = runEvaluatorTick()
    await settle()
    expect(evaluatorCounters().ticks).toBe(1)
    rows = [{ blockHeight: 1_001, eventIndex: 4 }, { blockHeight: 1_003, eventIndex: 2 }]
    file(1_002)
    file(1_003)
    await settle()
    expect(reading).toBe(1)
    open()
    await due
    await settle()
    expect(evaluatorCounters().ticks).toBe(2)
    expect(mostReading).toBe(1)
    expect(alerts().sort()).toEqual([1_001, 1_003])
    expect(sends).toHaveLength(2)
  })

  it('leave a target that cannot be read to the tick, without holding it back', async () => {
    await watch(...WATCHED)
    await runEvaluatorTick()
    rows = [{ blockHeight: 1_001, eventIndex: 4 }]
    failing = WATCHED[1]
    file(1_001)
    await settle()
    expect(alerts()).toEqual([1_001])
    expect(evaluatorStatus().laneAlarm.active).toBe(false)
    failing = null
    await runEvaluatorTick()
    expect(alerts()).toEqual([1_001, 1_001])
    expect(evaluatorCursors()['account-activity']).toBe(1_001)
  })

  it('are delivered by the tick when the pass could not store them', async () => {
    await watch(WATCHED[0])
    await runEvaluatorTick()
    rows = [{ blockHeight: 1_001, eventIndex: 4 }]
    const insert = client.insert
    client.insert = (async () => { throw new Error('refused') }) as unknown as typeof client.insert
    file(1_001)
    await settle()
    client.insert = insert
    expect(sends).toHaveLength(0)
    await runEvaluatorTick()
    await settle()
    expect(alerts()).toEqual([1_001])
    expect(sends).toHaveLength(1)
  })

  // In a block the page is not whole for, a swap still reads as the transfers it made.
  it('wait for a block the page is not whole for, and are then sent once, as what they are', async () => {
    await watch(WATCHED[0])
    await runEvaluatorTick()
    rows = [{ blockHeight: 1_002, eventIndex: 3, type: 'transfer' }, { blockHeight: 1_001, eventIndex: 4 }]
    wholeTo = 1_001
    file(1_002)
    await settle()
    expect(alerts()).toEqual([1_001])
    // The tick finds it no more finished, and holds its cursor there.
    await runEvaluatorTick()
    expect(alerts()).toEqual([1_001])
    expect(evaluatorCursors()['account-activity']).toBe(1_000)
    expect(evaluatorCounters().unfinishedGroups).toBe(1)
    rows = [{ blockHeight: 1_002, eventIndex: 7 }, { blockHeight: 1_001, eventIndex: 4 }]
    wholeTo = null
    await runEvaluatorTick()
    expect(alerts()).toEqual([1_001, 1_002])
    expect(sends).toHaveLength(2)
    expect(sends.every(text => !/transfer/i.test(text))).toBe(true)
    expect(evaluatorCursors()['account-activity']).toBe(1_002)
  })

  it('come from the pass that follows the filing when a tick met the block before it', async () => {
    await watch(WATCHED[0])
    await runEvaluatorTick()
    rows = [{ blockHeight: 1_001, eventIndex: 3, type: 'transfer' }]
    wholeTo = 1_000
    head(1_001)
    await runEvaluatorTick()
    expect(alerts()).toEqual([])
    rows = [{ blockHeight: 1_001, eventIndex: 7 }]
    wholeTo = null
    file(1_001)
    await settle()
    expect(alerts()).toEqual([1_001])
  })

  it('leave the blocks of a restart to the first tick', async () => {
    tables.user_notification_state = [{ key: 'cursor:account-activity', value: '990' }]
    await loadNotifications()
    await watch(WATCHED[0])
    rows = [{ blockHeight: 1_000, eventIndex: 4 }]
    file(1_000)
    await settle()
    expect(checks).toEqual([])
    expect(alerts()).toEqual([])
    // A first tick that could not read the head has caught up on nothing.
    head(0)
    await runEvaluatorTick()
    await settle()
    expect(pages).toEqual([])
    head(1_000)
    await runEvaluatorTick()
    expect(alerts()).toEqual([1_000])
  })

  it('do not start while a tick reads, and start once it is done', async () => {
    await watch(WATCHED[0])
    await runEvaluatorTick()
    let open!: () => void
    gate = new Promise(resolve => { open = resolve })
    rows = [{ blockHeight: 1_001, eventIndex: 4 }]
    head(1_001)
    const running = runEvaluatorTick()
    await settle()
    expect(reading).toBe(1)
    rows = [{ blockHeight: 1_001, eventIndex: 4 }, { blockHeight: 1_002, eventIndex: 2 }]
    checks = []
    file(1_002)
    await settle()
    expect(checks).toEqual([])
    open()
    await running
    await settle()
    // The pass, not a later tick, looked above the tick's window.
    expect(evaluatorCounters().ticks).toBe(2)
    expect(checks).toEqual([1_001])
    expect(alerts().sort()).toEqual([1_001, 1_002])
  })

  it('are looked for again after a pass during which another block was filed', async () => {
    await watch(WATCHED[0])
    await runEvaluatorTick()
    let open!: () => void
    gate = new Promise(resolve => { open = resolve })
    rows = [{ blockHeight: 1_001, eventIndex: 4 }]
    file(1_001)
    await settle()
    expect(reading).toBe(1)
    checks = []
    file(1_002)
    await settle()
    expect(checks).toEqual([])
    rows = [{ blockHeight: 1_001, eventIndex: 4 }, { blockHeight: 1_002, eventIndex: 2 }]
    open()
    await settle()
    expect(evaluatorCounters().ticks).toBe(1)
    expect(checks).toEqual([1_001])
    expect(alerts().sort()).toEqual([1_001, 1_002])
  })

  it('wait for their pages out of one budget per pass', async () => {
    await watch(...WATCHED)
    await runEvaluatorTick()
    rows = [{ blockHeight: 1_001, eventIndex: 4 }]
    file(1_001)
    await settle()
    rows = [{ blockHeight: 1_002, eventIndex: 4 }]
    file(1_002)
    await settle()
    expect(budgets).toEqual([5_000, 2_000, 5_000, 2_000])
  })

  it('stop with the evaluator', async () => {
    await stopNotificationEvaluator()
    expect(onFiled).toBeNull()
  })
})

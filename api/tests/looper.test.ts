import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'
import { resetCacheForTests } from '../src/services/cache.ts'
import { accountIsNamed, accountRef, activityRowMatchesFilters, looperAct, type ActivityRow } from '../src/services/explorerService.ts'
import { knownLooperPositions, looperHolderAt, looperPositions, looperPositionsFromLogs, LOOPER_CREATED_TOPIC, LOOPER_FACTORIES, LOOPER_TRANSFER_TOPIC, type LooperLog } from '../src/services/looper.ts'

const word = (h: string) => `0x${h.replace(/^0x/, '').padStart(64, '0')}`
const ALICE = '0x' + 'a1'.repeat(20), BOB = '0x' + 'b0'.repeat(20), NOBODY = '0x' + '0'.repeat(40)
const POSITION = '0x' + 'c7'.repeat(20)
const evmAccount = (h160: string) => `0x45544800${h160.slice(2)}0000000000000000`
const log = (block_height: number, event_index: number, topics: string[], data = '0x'): LooperLog => ({ block_height, event_index, contract_address: LOOPER_FACTORIES[0], topics, data })
const transfer = (block: number, index: number, from: string, to: string, id = 12) => log(block, index, [LOOPER_TRANSFER_TOPIC, word(from), word(to), word(id.toString(16))])
const opened = [transfer(100, 38, NOBODY, ALICE), log(100, 54, [LOOPER_CREATED_TOPIC, word('c')], word(POSITION))]

const row = (extra: Partial<ActivityRow> = {}): ActivityRow => ({
  type: 'mm', blockHeight: 110, timestamp: '2026-12-22 10:00:00', eventIndex: 15, extrinsicIndex: 3,
  who: { ...accountRef(evmAccount(POSITION)) }, to: null, asset: null, assetIn: null, assetOut: null,
  amount: '1', amountIn: null, amountOut: null, valueUsd: 1, mmAction: 'Borrow', ...extra,
})

describe('the positions a factory logged', () => {
  it('are named by their contract, with their number and holder', () => {
    const p = looperPositionsFromLogs([...opened].reverse()).get(POSITION)!
    expect(p.id).toBe('12')
    expect(looperHolderAt(p)).toBe(ALICE)
    // The deposit is made in the opening transaction, some of it before the token is logged.
    expect(looperHolderAt(p, 100, 2)).toBe(ALICE)
  })

  it('belong to the holder at the time', () => {
    const p = looperPositionsFromLogs([...opened, transfer(200, 5, ALICE, BOB)]).get(POSITION)!
    expect(looperHolderAt(p, 199, 90)).toBe(ALICE)
    expect(looperHolderAt(p, 200, 4)).toBe(ALICE)
    expect(looperHolderAt(p, 200, 5)).toBe(BOB)
    expect(looperHolderAt(p)).toBe(BOB)
  })

  it('stay the last holder\'s once the token is burnt', () => {
    const p = looperPositionsFromLogs([...opened, transfer(300, 9, ALICE, NOBODY)]).get(POSITION)!
    expect(looperHolderAt(p)).toBe(ALICE)
  })

  it('ignores logs of another shape', () => {
    expect(looperPositionsFromLogs([log(1, 1, ['0x' + 'ee'.repeat(32)]), log(1, 2, [LOOPER_TRANSFER_TOPIC, word(ALICE), word(BOB)])]).size).toBe(0)
    // A position without a holder is nobody's to name.
    expect(looperPositionsFromLogs([opened[1]]).size).toBe(0)
  })
})

describe('a position\'s act', () => {
  const positions = looperPositionsFromLogs([...opened, transfer(200, 5, ALICE, BOB)])

  it('is its owner\'s, through the position', () => {
    const act = looperAct(row(), positions)!
    expect(act.who.accountId).toBe(evmAccount(ALICE))
    expect(act.looper).toMatchObject({ id: '12', contract: { accountId: evmAccount(POSITION) } })
    expect(looperAct(row({ blockHeight: 201 }), positions)!.who.accountId).toBe(evmAccount(BOB))
  })

  it('is the current owner\'s while it has no block yet', () => {
    expect(looperAct(row({ blockHeight: 0, eventIndex: null }), positions)!.who.accountId).toBe(evmAccount(BOB))
  })

  it('leaves a transfer and everybody else\'s rows alone', () => {
    expect(looperAct(row({ type: 'transfer' }), positions)).toBeNull()
    expect(looperAct(row({ who: accountRef(evmAccount(BOB)) }), positions)).toBeNull()
    expect(looperAct(row({ who: null }), positions)).toBeNull()
  })
})

describe('the loaded positions', () => {
  beforeEach(() => resetCacheForTests())
  const client = (logs: LooperLog[]) => ({ query: vi.fn(async ({ query }: { query: string }) => ({ json: async () => query.includes('raw_evm_logs') ? logs : [{ m: String(logs.length) }] })) }) as unknown as ClickHouseClient

  it('name the contract and judge the identity filter on the owner', async () => {
    await looperPositions(client(opened))
    const contract = accountRef(evmAccount(POSITION))
    expect(contract.contractName).toBe('Looper position #12')
    expect(accountIsNamed(contract)).toBe(true)
    // The owner has no name, so the act is an unnamed account's.
    expect(activityRowMatchesFilters(row({ who: contract }), { identity: 'unnamed' })).toBe(true)
    expect(activityRowMatchesFilters(row({ who: contract }), { identity: 'named' })).toBe(false)
  })

  it('survive a failed read', async () => {
    await looperPositions(client(opened))
    resetCacheForTests()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const failing = { query: async () => { throw new Error('down') } } as unknown as ClickHouseClient
    expect((await looperPositions(failing)).size).toBe(1)
    expect(knownLooperPositions().size).toBe(1)
    expect(warn).toHaveBeenCalledOnce()
    warn.mockRestore()
  })
})

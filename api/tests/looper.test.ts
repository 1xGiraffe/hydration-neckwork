import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'
import { resetCacheForTests } from '../src/services/cache.ts'
import { accountIsNamed, accountRef, activityRowMatchesFilters, initExplorerService, looperAct, looperFold, looperPair, looperScope, summedMarkets, withMarketRewards, type ActivityRow, type AssetRef, type MmReserve, type MoneyMarketPosition, type MoneyMarketRewards } from '../src/services/explorerService.ts'
import { heldLoopers, knownLooperPositions, looperEarlierHolderSql, looperHeldAt, looperHolderAt, looperHoldingsKey, looperHoldingsOf, looperOwnerPairs, looperPositions, looperPositionsFromLogs, looperRowsSql, looperStateOf, looperStates, looperTermsOf, partLooperHoldings, positionsOfHoldings, wholeLooperAccounts, LOOPER_STATE_TOPICS, LOOPER_CREATED_TOPIC, LOOPER_FACTORIES, LOOPER_TRANSFER_TOPIC, type LooperLog } from '../src/services/looper.ts'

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

// 15 March and 2 May 2026, UTC.
const MARCH = 1773576000, MAY = 1777680000
const at = (l: LooperLog, ts: number): LooperLog => ({ ...l, ts })
const kept = looperPositionsFromLogs(opened.map(l => at(l, MARCH)))
const sold = looperPositionsFromLogs([...opened.map(l => at(l, MARCH)), at(transfer(200, 5, ALICE, BOB), MAY)])

describe('what an owner holds of a position', () => {
  it('is all of it while they opened it and never passed it on', () => {
    const holdings = looperHoldingsOf(kept, new Set([ALICE]))
    expect(holdings).toMatchObject([{ id: '12', contract: POSITION, account: evmAccount(POSITION), from: 100, to: null, whole: true }])
    expect(wholeLooperAccounts(holdings)).toEqual([evmAccount(POSITION)])
    expect(partLooperHoldings(holdings)).toEqual([])
    expect(looperHoldingsOf(kept, new Set([BOB]))).toEqual([])
  })

  it('ends where the next holder\'s begins', () => {
    const [alice] = looperHoldingsOf(sold, new Set([ALICE])), [bob] = looperHoldingsOf(sold, new Set([BOB]))
    expect(alice).toMatchObject({ from: 100, to: 200, whole: false })
    expect(bob).toMatchObject({ from: 200, to: null, whole: false })
    for (const block of [100, 199, 200, 5_000]) expect(Number(looperHeldAt(alice, block)) + Number(looperHeldAt(bob, block))).toBe(1)
    expect(heldLoopers([alice, bob])).toEqual([bob])
    expect(looperHoldingsKey([alice])).not.toBe(looperHoldingsKey(looperHoldingsOf(kept, new Set([ALICE]))))
  })

  it('is whole again for a set both holders are in', () => {
    expect(looperHoldingsOf(sold, new Set([ALICE, BOB]))).toMatchObject([{ from: 100, to: null, whole: true }])
  })

  it('leaves out a position passed on within the block it came in', () => {
    const through = looperPositionsFromLogs([...opened, transfer(200, 5, ALICE, BOB), transfer(200, 6, BOB, ALICE)])
    expect(looperHoldingsOf(through, new Set([BOB]))).toEqual([])
  })
})

describe('the rows a position\'s money is read from', () => {
  const contract = evmAccount(POSITION), own = `'${evmAccount(ALICE)}'`
  it('are a plain account list while no position changed hands', () => {
    expect(looperRowsSql('account', own, 'block_height', 'block', looperHoldingsOf(kept, new Set([ALICE])))).toBe(`account IN (${own})`)
    expect(looperEarlierHolderSql('account', 'block_height', 'block', kept)).toBe('account')
  })

  it('split a sold position between its holders without a gap or an overlap', () => {
    const [alice] = looperHoldingsOf(sold, new Set([ALICE])), [bob] = looperHoldingsOf(sold, new Set([BOB]))
    const rows = (h: typeof alice, grain: 'block' | 'day' | 'month') => looperRowsSql('account', own, 'x', grain, [h])
    expect(rows(alice, 'block')).toBe(`(account IN (${own}) OR (account = '${contract}' AND x >= 100 AND x < 200))`)
    expect(rows(bob, 'block')).toContain(`(account = '${contract}' AND x >= 200)`)
    // The day and the month of the sale go whole to the buyer.
    expect(rows(alice, 'day')).toContain("x >= toDate('2026-03-15') AND x < toDate('2026-05-02')")
    expect(rows(bob, 'day')).toContain("x >= toDate('2026-05-02')")
    expect(rows(alice, 'month')).toContain('x >= 202603 AND x < 202605')
    expect(rows(bob, 'month')).toContain('x >= 202605')
  })

  it('name the seller for what came before the sale, and leave the rest to the owner now', () => {
    const nth = `transform(account, ['${contract}'], range(1, 2), 2)`
    expect(looperEarlierHolderSql('account', 'month', 'month', sold)).toBe(
      `ifNull(nullIf(arrayFirst((holder, end) -> month < end, [['${evmAccount(ALICE)}']][${nth}], [[202605]][${nth}]), ''), account)`)
    // A day is compared by its number.
    expect(looperEarlierHolderSql('account', 'day', 'day', sold)).toContain(`toUInt32(day) < end, [['${evmAccount(ALICE)}']][${nth}], [[${Math.floor(MAY / 86_400)}]][${nth}])`)
    // Only the positions a set held a part of can name an earlier holder of its rows.
    expect(positionsOfHoldings(sold, looperHoldingsOf(sold, new Set([BOB]))).size).toBe(1)
    expect(positionsOfHoldings(sold, looperHoldingsOf(sold, new Set([NOBODY]))).size).toBe(0)
    expect(looperOwnerPairs(sold)).toEqual([[contract, evmAccount(BOB)]])
  })
})

describe('an owner\'s markets', () => {
  const reserve = (assetId: number, supplied: string): MmReserve => ({ assetId, symbol: 'X', decimals: 10, supplied, debt: '0', suppliedUsd: 1, debtUsd: null, collateral: true }) as unknown as MmReserve
  const market = (extra: Partial<MoneyMarketPosition>): MoneyMarketPosition => ({ marketKey: 'core', market: 'Main', role: 'primary', defiSimSupported: true, blockHeight: 1, timestamp: '', totalCollateralBase: '100', totalDebtBase: '40', availableBorrowsBase: '0', liquidationThreshold: '8000', ltv: '7500', healthFactor: '2', ...extra })
  const looper = { id: '12', contract: accountRef(evmAccount(POSITION)) }

  it('reach the balances as one sum per market', () => {
    const own = market({ reserves: [reserve(5, '10'), reserve(22, '7')] })
    const position = market({ blockHeight: 9, totalCollateralBase: '50', reserves: [reserve(5, '3'), reserve(222, '4')], looper })
    const isolated = market({ marketKey: 'bil', reserves: [reserve(5, '1')] })
    const [core, bil] = summedMarkets([own, isolated, position])
    expect(core).toMatchObject({ marketKey: 'core', blockHeight: 9, totalCollateralBase: '150' })
    expect(core.reserves!.map(r => [r.assetId, r.supplied])).toEqual([[5, '13'], [22, '7'], [222, '4']])
    expect(bil).toBe(isolated)
    // The cards keep what they stated.
    expect(own.reserves!.map(r => r.supplied)).toEqual(['10', '7'])
  })

  it('carry the incentives of their own holder', () => {
    const item = (holder: string) => ({ marketKey: 'core', holder })
    const rewards = { asOfBlock: 1, totalUsd: 0, items: [item(ALICE), item(POSITION)] } as unknown as MoneyMarketRewards
    const [own, position] = withMarketRewards([market({}), market({ looper })], rewards)
    expect(own.unclaimedRewards).toEqual([item(ALICE)])
    expect(position.unclaimedRewards).toEqual([item(POSITION)])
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
    expect(warn).toHaveBeenCalledWith('[explorer] looper positions unavailable', 'down')
    warn.mockRestore()
  })

  it('join the accounts their owner\'s money is read from, once', async () => {
    initExplorerService(client(opened))
    const contract = evmAccount(POSITION)
    expect(await looperScope([evmAccount(ALICE)])).toMatchObject({ accounts: [evmAccount(ALICE), contract], holdings: [{ whole: true }] })
    // A set that names the contract itself reads it as that account.
    expect(await looperScope([evmAccount(ALICE), contract])).toEqual({ accounts: [evmAccount(ALICE), contract], holdings: [] })
    // The contract's own page states the contract.
    expect(await looperScope([contract])).toEqual({ accounts: [contract], holdings: [] })
  })

  it('fold into their holder where accounts are ranked', async () => {
    initExplorerService(client([...opened, transfer(200, 5, ALICE, BOB)]))
    const contract = evmAccount(POSITION), fold = await looperFold()
    expect(fold.withSql).toBe(`WITH ['${contract}'] AS looper_from, ['${evmAccount(BOB)}'] AS looper_to`)
    expect(fold.ownerSql('who')).toBe('transform(who, looper_from, looper_to, who)')
    expect(fold.forAccounts([evmAccount(ALICE)]).withSql).toBe(fold.withSql)
    expect(fold.forAccounts([evmAccount(NOBODY)]).ownerSql('who')).toBe('who')
    expect(fold.ownerOf(contract)).toBe(evmAccount(BOB))
    expect(fold.contractsOf(evmAccount(ALICE))).toEqual([contract])
    const kept = await looperFold([contract])
    expect(kept.ownerSql('who')).toBe('who')
    expect(kept.withSql).toBe('')
    expect(kept.ownerOf(contract)).toBe(contract)
  })
})

// A database holding raw logs, which answers each of looper.ts's own statements.
const chain = (logs: LooperLog[], deployed: string[] = []) => {
  const asked: string[] = []
  const query = vi.fn(async ({ query, query_params: q = {} }: { query: string; query_params?: Record<string, unknown> }) => ({ json: async () => {
    const name = /-- (looper:\w+)/.exec(query)?.[1] ?? ''
    asked.push(name)
    const from = Number(q.from ?? 0), factories = q.factories as string[] | undefined
    if (name === 'looper:factories') return [{ found: [...new Set(logs.filter(l => l.topics[0] === LOOPER_CREATED_TOPIC).map(l => l.contract_address))], tip: Math.max(...logs.map(l => l.block_height)) }]
    if (name === 'looper:deployed') return (q.contracts as string[]).filter(c => deployed.includes(c)).map(contract => ({ contract }))
    const own = logs.filter(l => factories?.includes(l.contract_address))
    if (name === 'looper:mark') return [{ m: `${own.length}:${Math.max(0, ...own.map(l => l.block_height))}` }]
    if (name === 'looper:logs') { froms.push(from); return own.filter(l => l.block_height >= from) }
    if (name === 'looper:states') return logs.filter(l => (q.contracts as string[]).includes(l.contract_address) && (q.topics as string[]).includes(l.topics[0]))
    return []
  } }))
  const froms: number[] = []
  return { client: { query } as unknown as ClickHouseClient, asked, froms }
}

describe('reading the factories', () => {
  const OTHER = '0x' + 'fa'.repeat(20), SECOND = '0x' + 'c8'.repeat(20)
  const other = (l: LooperLog): LooperLog => ({ ...l, contract_address: OTHER })
  const theirs = [other(transfer(150, 1, NOBODY, BOB, 1)), other(log(150, 2, [LOOPER_CREATED_TOPIC, word('1')], word(SECOND)))]
  beforeEach(() => { resetCacheForTests(); vi.useFakeTimers({ now: 1_798_000_000_000 }) })
  afterEach(() => { vi.useRealTimers() })

  it('takes a contract that logs positions as a factory once a deployer sent its creation', async () => {
    const { client } = chain([...opened, ...theirs], [OTHER])
    const positions = await looperPositions(client)
    expect([...positions.keys()].sort()).toEqual([POSITION, SECOND].sort())
    expect(looperHolderAt(positions.get(SECOND)!)).toBe(BOB)
  })

  it('refuses one another contract deployed, and says so once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { client, asked } = chain([...opened, ...theirs])
    expect([...(await looperPositions(client)).keys()]).toEqual([POSITION])
    vi.setSystemTime(Date.now() + 120_000)
    expect([...(await looperPositions(client)).keys()]).toEqual([POSITION])
    expect(asked.filter(a => a === 'looper:deployed')).toHaveLength(1)
    expect(warn).toHaveBeenCalledOnce()
    warn.mockRestore()
  })

  it('never lets a later factory name a position again', () => {
    const claim = [other(transfer(400, 1, NOBODY, BOB, 1)), other(log(400, 2, [LOOPER_CREATED_TOPIC, word('1')], word(POSITION)))]
    expect(looperHolderAt(looperPositionsFromLogs([...claim, ...opened]).get(POSITION)!)).toBe(ALICE)
  })

  it('reads only the newest logs for a new one, and drops what the chain replaced', async () => {
    const early = transfer(50_000, 5, ALICE, BOB), logs = [...opened, early]
    const { client, froms } = chain(logs)
    expect(looperHolderAt((await looperPositions(client)).get(POSITION)!)).toBe(BOB)
    // The sale is replaced by one in the next block.
    logs[2] = transfer(50_001, 5, ALICE, ALICE)
    vi.setSystemTime(Date.now() + 5_000)
    expect(looperHolderAt((await looperPositions(client)).get(POSITION)!)).toBe(ALICE)
    expect(froms).toEqual([0, 49_400])
  })

  it('answers with what it knows while every log is read again', async () => {
    const logs = [...opened, transfer(50_000, 5, ALICE, ALICE)]
    const { client, froms } = chain(logs)
    await looperPositions(client)
    // Filed late, in an old block, with nothing newer: only the whole read finds it.
    vi.setSystemTime(Date.now() + 11 * 60_000)
    expect((await looperPositions(client)).size).toBe(1)
    await vi.advanceTimersByTimeAsync(3_000)
    expect((await looperPositions(client)).size).toBe(1)
    expect(froms).toEqual([0, 0, 49_400])
  })
})

describe('what a position is doing', () => {
  const say = (block: number, name: keyof typeof LOOPER_STATE_TOPICS, ...words: string[]): LooperLog =>
    ({ block_height: block, event_index: 1, contract_address: POSITION, topics: [LOOPER_STATE_TOPICS[name]], data: `0x${words.map(w => w.padStart(64, '0')).join('')}`, ts: block * 10 })
  const ALL = 'f'.repeat(64)
  const built = [say(1, 'Deposited', '5'), say(1, 'RungSubmitted', '1', '1', '1', '1'), say(2, 'RungFilled', '1', '1', '1'), say(2, 'LadderCompleted', '3')]

  it('follows its own logs', () => {
    expect(looperStateOf([])).toBeNull()
    expect(looperStateOf(built.slice(0, 2))).toEqual({ status: 'building', stepBy: 310 })
    expect(looperStateOf(built.slice(0, 3))).toEqual({ status: 'building' })
    expect(looperStateOf(built)).toEqual({ status: 'active' })
    expect(looperStateOf([...built, say(3, 'WithdrawRequested', '9')])).toEqual({ status: 'withdrawing' })
    expect(looperStateOf([...built, say(3, 'WithdrawRequested', '9'), say(4, 'Withdrawn', '9', '9')])).toEqual({ status: 'active' })
    expect(looperStateOf([...built, say(3, 'WithdrawRequested', ALL)])).toEqual({ status: 'closing' })
    expect(looperStateOf([...built, say(3, 'WithdrawRequested', ALL), say(4, 'Closed')])).toEqual({ status: 'closed' })
    // Deposited into again after it closed.
    expect(looperStateOf([...built, say(4, 'Closed'), say(5, 'Deposited', '5')])).toEqual({ status: 'building' })
  })

  it('names what stopped it, until it goes on', () => {
    const stopped = [...built, say(3, 'WithdrawRequested', ALL), say(4, 'LadderStopped', '5', '7')]
    expect(looperStateOf(stopped)).toEqual({ status: 'paused', work: 'closing', reason: 'tailUnfunded' })
    expect(looperStateOf([...stopped, say(5, 'RungSubmitted', '2', '2', '1', '1')])).toEqual({ status: 'closing', stepBy: 350 })
    expect(looperStateOf([built[0], say(3, 'RungReturned', '1', '1')])).toEqual({ status: 'paused', work: 'building', reason: 'returned' })
    expect(looperStateOf([built[0], say(3, 'RungReturned', '1', '1'), say(3, 'Cancelled')])).toEqual({ status: 'paused', work: 'building', reason: 'cancelled' })
    // A reason newer than this list is no reason to hide that it stopped.
    expect(looperStateOf([built[0], say(3, 'LadderStopped', '63', '0')])).toEqual({ status: 'paused', work: 'building' })
  })

  it('is read for several positions at once', async () => {
    const { client } = chain(built)
    expect([...await looperStates(client, [POSITION, ALICE])]).toEqual([[POSITION, { status: 'active' }]])
  })
})

describe('what a position was opened with', () => {
  const w = (n: bigint | number) => n.toString(16).padStart(64, '0')
  const E18 = 10n ** 18n
  const open = (collateral: string, debt: number, leverage: bigint) => `af233429${collateral.slice(2).padStart(64, '0')}${w(1)}${w(2)}${w(3)}${w(4)}${w(debt)}${w(1005)}${w(0)}${w(2)}${w(50)}${w(leverage)}${w(11n * E18 / 10n)}${w(1)}${w(1)}${w(1)}${w(1)}${w(500)}${w(7)}`
  const vdot = '0x' + '0'.repeat(30) + '010000000f'
  const json = (...calls: string[]) => JSON.stringify({ calls: calls.map(input => ({ call: { value: { input: `0x${input}` } } })) })

  it('is read from the call, one per position it opened', () => {
    const args = json('095ea7b3' + w(1), open(vdot, 5, 7n * E18), open(vdot, 222, 5n * E18 / 2n))
    expect(looperTermsOf(args, 0)).toEqual({ collateral: vdot, debtAssetId: 5, leverage: 7 })
    expect(looperTermsOf(args, 1)).toMatchObject({ debtAssetId: 222, leverage: 2.5 })
    expect(looperTermsOf(args, 2)).toBeNull()
  })

  it('is unknown when the call is of another shape', () => {
    expect(looperTermsOf('{}', 0)).toBeNull()
    expect(looperTermsOf(json(open(vdot, 5, 7n)), 0)).toBeNull()
  })

  it('bets on the asset that is no dollar', () => {
    const asset = (symbol: string) => ({ symbol }) as AssetRef
    expect(looperPair(asset('tBTC'), asset('HOLLAR')).side).toBe('long')
    expect(looperPair(asset('USDC'), asset('ETH')).side).toBe('short')
    expect(looperPair(asset('vDOT'), asset('DOT'))).not.toHaveProperty('side')
    expect(looperPair(asset('PRIME'), asset('HOLLAR'))).not.toHaveProperty('side')
  })
})

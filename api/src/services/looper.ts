// Looper — leveraged positions opened through the LooperFactory. The pure leaf: the
// factory's address, the logs that say which contract is whose, and the lookup.
//
// How it works (the contracts' own model):
//  - The factory is an ERC-721. Opening a position mints a token to the caller, deploys a
//    contract of its own for it (a minimal proxy) and hands that contract the collateral.
//  - That contract is the account everything happens under. It supplies the collateral,
//    borrows HOLLAR and places a limit order buying more collateral. When the order fills,
//    the chain calls the contract back, which borrows and orders again, until the position
//    reaches the leverage asked for. Only the first of these steps is in a transaction the
//    owner signed; the later ones are in extrinsics nobody signed.
//  - Reducing or closing a position runs the same steps the other way round, and what is
//    left is paid to whoever holds the token at that moment.
//
// So a position belongs to its token's holder, who can change: each act is its holder's at
// the time. New position code needs a new factory, which is recognised by what it logs and
// by who deployed it (looperFactories).
//
// What a position holds, owes, trades and earns is its owner's too, for the blocks they held
// it (LooperHolding). Every surface that states an account's money reads it through the
// helpers here, and one that lists or ranks accounts states it on the owner's row ONLY: the
// contract is then no row of its own, so nothing is counted twice. The contract's own page
// still states the contract.

import type { ClickHouseClient } from '../db/client.ts'
import { mapParamChunks } from '../db/queryParams.ts'
import { cached } from './cache.ts'

/** The factories known ahead of any read; the others are found (looperFactories). */
export const LOOPER_FACTORIES: readonly string[] = ['0xc9efdc68f8a107a27ab4ac614eb3c5ed25b95522']
/** The first factory's deployment: no position is older. */
const FIRST_BLOCK = 17_514_219

/** Transfer(address indexed from, address indexed to, uint256 indexed tokenId) */
export const LOOPER_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
/** PositionCreated(uint256 indexed id, address position) */
export const LOOPER_CREATED_TOPIC = '0x6f23ba7c56b927709c898587fada36e2b38dc221747050eebf0113236beb7aac'
const ZERO = `0x${'0'.repeat(40)}`

export interface LooperLog { block_height: number; event_index: number; extrinsic_index?: number | null; contract_address: string; topics: string[]; data: string; ts?: number | string }
export interface LooperPosition {
  /** The position's token id, as a decimal string. */
  id: string
  /** The position's own contract (lowercase H160). */
  contract: string
  /** Every holder of the token in chain order (H160s; the zero address once burnt). */
  holders: { block: number; eventIndex: number; time: number; holder: string }[]
  /** The extrinsic it was opened in, and which of the positions opened there it is (from 0). */
  opened: { block: number; extrinsic: number; nth: number } | null
}

const addressOf = (word: string | undefined): string | null =>
  word && /^0x0{24}[0-9a-f]{40}$/i.test(word) ? `0x${word.slice(26).toLowerCase()}` : null

/** The positions a set of factory logs names, by contract. */
export function looperPositionsFromLogs(logs: readonly LooperLog[]): Map<string, LooperPosition> {
  const holders = new Map<string, LooperPosition['holders']>()
  const created: { key: string; id: string; contract: string; opened: LooperPosition['opened'] }[] = []
  const openings = new Map<string, number>()
  const ordered = [...logs].sort((a, b) => a.block_height - b.block_height || a.event_index - b.event_index)
  for (const log of ordered) {
    const factory = log.contract_address.toLowerCase()
    const topic = log.topics[0]?.toLowerCase()
    if (topic === LOOPER_TRANSFER_TOPIC && log.topics.length === 4) {
      const holder = addressOf(log.topics[2])
      if (!holder) continue
      const key = `${factory}:${BigInt(log.topics[3])}`
      if (!holders.has(key)) holders.set(key, [])
      holders.get(key)!.push({ block: Number(log.block_height), eventIndex: Number(log.event_index), time: Number(log.ts ?? 0), holder })
    } else if (topic === LOOPER_CREATED_TOPIC && log.topics.length === 2) {
      const contract = addressOf(log.data.slice(0, 66))
      const id = BigInt(log.topics[1]).toString()
      if (!contract) continue
      const at = `${log.block_height}:${log.extrinsic_index}`, nth = openings.get(at) ?? 0
      openings.set(at, nth + 1)
      created.push({ key: `${factory}:${id}`, id, contract, opened: log.extrinsic_index == null ? null : { block: Number(log.block_height), extrinsic: Number(log.extrinsic_index), nth } })
    }
  }
  const out = new Map<string, LooperPosition>()
  for (const { key, id, contract, opened } of created) {
    const held = holders.get(key)
    // A contract is the position it was first named as: no later log moves it to other holders.
    if (held?.length && !out.has(contract)) out.set(contract, { id, contract, holders: held, opened })
  }
  return out
}

/** Whose the position was at an event: the holder then, or the last one once the token was burnt. */
export function looperHolderAt(position: LooperPosition, block = Infinity, eventIndex = Infinity): string {
  let holder = position.holders[0].holder
  for (const h of position.holders) {
    if (h.block > block || (h.block === block && h.eventIndex > eventIndex)) break
    if (h.holder !== ZERO) holder = h.holder
  }
  return holder
}

let known: ReadonlyMap<string, LooperPosition> = new Map()

/** The positions as last read: what a synchronous caller names an account by. */
export const knownLooperPositions = (): ReadonlyMap<string, LooperPosition> => known

// A read of the newest logs starts this far under the newest ones held, so a block the
// chain replaced is read again.
const TAIL_BLOCKS = 600
// How often every log is read again, for one filed late in an old block.
const WHOLE_MS = 10 * 60_000
const DISCOVER_MS = 60_000
// How long a contract that is no factory of ours is not asked about again.
const REFUSED_MS = 60 * 60_000

/** What one client has read: the factories, their logs, and how far each read got. */
interface LooperBook {
  factories: Set<string>
  refused: Map<string, number>
  scannedTo: number
  discoverAt: number
  logs: Map<string, LooperLog>
  tip: number
  mark: string | null
  wholeAt: number
  whole: Promise<void> | null
  /** The lowest block read again since the whole read under way began. */
  tailFrom: number
}
const books = new WeakMap<ClickHouseClient, LooperBook>()
const bookOf = (client: ClickHouseClient): LooperBook => {
  let book = books.get(client)
  if (!book) books.set(client, book = { factories: new Set(LOOPER_FACTORIES), refused: new Map(), scannedTo: 0, discoverAt: 0, logs: new Map(), tip: 0, mark: null, wholeAt: 0, whole: null, tailFrom: Infinity })
  return book
}

const rowsOf = async <T>(client: ClickHouseClient, query: string, query_params: Record<string, unknown>): Promise<T[]> =>
  (await client.query({ query, query_params, format: 'JSONEachRow' })).json<T>()

/**
 * Find the factories nobody listed: contracts that logged PositionCreated. Such a log alone
 * proves nothing, and believing one lets its contract book any other's money onto anyone, so
 * a contract counts only if a transaction of its own deployed it: the chain lets no account
 * but an approved deployer send one, while a contract deployed by a contract can be anyone's.
 */
async function discoverFactories(client: ClickHouseClient, book: LooperBook, now: number): Promise<void> {
  const [scan] = await rowsOf<{ found: string[]; tip: number }>(client, `-- looper:factories
    SELECT groupUniqArrayIf(lower(contract_address), topics[1] = {topic:String}) AS found, max(block_height) AS tip
    FROM price_data.raw_evm_logs WHERE block_height >= {from:UInt32}`,
    { topic: LOOPER_CREATED_TOPIC, from: book.scannedTo ? Math.max(FIRST_BLOCK, book.scannedTo - TAIL_BLOCKS) : FIRST_BLOCK })
  for (const contract of scan?.found ?? []) if (!book.factories.has(contract) && !book.refused.has(contract)) book.refused.set(contract, 0)
  const asked = [...book.refused].filter(([, until]) => until <= now).map(([contract]) => contract)
  if (asked.length) {
    const deployed = new Set((await rowsOf<{ contract: string }>(client, `-- looper:deployed
      SELECT DISTINCT lower(to_address) AS contract FROM price_data.evm_executed
      WHERE lower(to_address) IN ({contracts:Array(String)}) AND exit_kind = 'Succeed'
        AND (block_height, assumeNotNull(extrinsic_index)) IN (
          SELECT block_height, extrinsic_index FROM price_data.evm_create_transactions FINAL WHERE success = 1)`,
      { contracts: asked })).map(r => r.contract))
    for (const contract of asked) {
      if (deployed.has(contract)) {
        book.refused.delete(contract)
        book.factories.add(contract)
        book.mark = null
        book.wholeAt = 0
      } else {
        if (!book.refused.get(contract)) console.warn(`[explorer] ${contract} logs looper positions but was deployed by a contract; not read as a factory`)
        book.refused.set(contract, now + REFUSED_MS)
      }
    }
  }
  book.scannedTo = Math.max(book.scannedTo, Number(scan?.tip ?? 0))
  book.discoverAt = now + DISCOVER_MS
}

const readLogs = (client: ClickHouseClient, factories: ReadonlySet<string>, from: number): Promise<LooperLog[]> => rowsOf<LooperLog>(client, `-- looper:logs
    SELECT block_height, event_index, extrinsic_index, contract_address, topics, data, toUnixTimestamp(block_timestamp) AS ts
    FROM price_data.raw_evm_logs FINAL
    WHERE block_height IN (
        SELECT block_height FROM price_data.evm_logs_by_contract WHERE contract_address IN ({factories:Array(String)}) AND block_height >= {from:UInt32})
      AND contract_address IN ({factories:Array(String)}) AND topics[1] IN ({topics:Array(String)})
    ORDER BY block_height, event_index`,
  { factories: [...factories], from, topics: [LOOPER_TRANSFER_TOPIC, LOOPER_CREATED_TOPIC] })

const logKey = (l: LooperLog): string => `${l.block_height}:${l.event_index}`
/** Put what was read from `from` on in place of what was held there. */
function takeLogs(book: LooperBook, rows: readonly LooperLog[], from: number, keepFrom = Infinity): void {
  for (const [key, l] of book.logs) if (Number(l.block_height) >= from && Number(l.block_height) < keepFrom) book.logs.delete(key)
  for (const l of rows) if (Number(l.block_height) < keepFrom) book.logs.set(logKey(l), l)
  book.tip = 0
  for (const l of book.logs.values()) book.tip = Math.max(book.tip, Number(l.block_height))
}

/** Every log read again beside the readers: what the tail reads brought meanwhile stays. */
function readWhole(client: ClickHouseClient, book: LooperBook): Promise<void> {
  if (book.whole) return book.whole
  book.tailFrom = Infinity
  const factories = new Set(book.factories)
  return book.whole = readLogs(client, factories, 0).then(rows => {
    takeLogs(book, rows, 0, book.tailFrom)
    // A factory found meanwhile is not in it.
    if (factories.size === book.factories.size) book.wholeAt = Date.now()
    book.mark = null
  }).finally(() => { book.whole = null })
}

/**
 * Every position. Only the newest logs are read when a factory has logged something new, so
 * the read stays small however many positions there are. A failed read answers with what is
 * known already: a row then names the position's contract instead of its holder, which is
 * true too, and the next read makes up for it.
 */
export async function looperPositions(client: ClickHouseClient): Promise<ReadonlyMap<string, LooperPosition>> {
  try {
    known = await cached('explorer:looper-positions', 2_000, async () => {
      const book = bookOf(client), now = Date.now()
      if (now >= book.discoverAt) {
        await discoverFactories(client, book, now).catch(error => {
          book.discoverAt = now + DISCOVER_MS
          console.warn('[explorer] looper factories not searched', (error as Error).message)
        })
      }
      const [row] = await rowsOf<{ m: string }>(client, `-- looper:mark
        SELECT concat(toString(count()), ':', toString(max(block_height)), ':', toString(max(ingested_at))) AS m
        FROM price_data.evm_logs_by_contract WHERE contract_address IN ({factories:Array(String)})`, { factories: [...book.factories] })
      const mark = row?.m ?? ''
      if (!book.wholeAt) await readWhole(client, book)
      else if (mark !== book.mark) {
        const from = Math.max(0, book.tip - TAIL_BLOCKS)
        book.tailFrom = Math.min(book.tailFrom, from)
        takeLogs(book, await readLogs(client, book.factories, from), from)
      } else if (now - book.wholeAt < WHOLE_MS) return known
      else {
        void readWhole(client, book).catch(error => console.warn('[explorer] looper positions not read again', (error as Error).message))
        return known
      }
      book.mark = mark
      return looperPositionsFromLogs([...book.logs.values()])
    })
  } catch (error) {
    console.warn('[explorer] looper positions unavailable', (error as Error).message)
  }
  return known
}

/**
 * A stretch of blocks in which one owner set held a position: from the block they got it in,
 * up to but not including the block it passed on in (null while they hold it). A burn ends
 * nothing: what is left was paid to the last holder.
 */
export interface LooperHolding {
  id: string
  /** The position's contract as an H160, and as the account id its rows are filed under. */
  contract: string
  account: string
  from: number
  fromTime: number
  to: number | null
  toTime: number | null
  /** Held since it was opened and still held: every row of the contract is the set's. */
  whole: boolean
}

export const looperAccountId = (h160: string): string => `0x45544800${h160.slice(2).toLowerCase()}0000000000000000`

/** What an owner set (H160s, lowercase) held and holds, by position and then by block. */
export function looperHoldingsOf(positions: ReadonlyMap<string, LooperPosition>, owners: ReadonlySet<string>): LooperHolding[] {
  const out: LooperHolding[] = []
  for (const p of positions.values()) {
    const held = p.holders.filter(h => h.holder !== ZERO)
    let open: LooperHolding | null = null
    for (const [i, h] of held.entries()) {
      if (owners.has(h.holder)) {
        open ??= { id: p.id, contract: p.contract, account: looperAccountId(p.contract), from: h.block, fromTime: h.time, to: null, toTime: null, whole: i === 0 }
      } else if (open) {
        // Bought and passed on inside one block: never held at a block's end.
        if (h.block > open.from) out.push({ ...open, to: h.block, toTime: h.time, whole: false })
        open = null
      }
    }
    if (open) out.push(open)
  }
  return out
}

export async function looperHoldings(client: ClickHouseClient, owners: ReadonlySet<string>): Promise<LooperHolding[]> {
  const positions = await looperPositions(client)
  return positions.size && owners.size ? looperHoldingsOf(positions, owners) : []
}

/** The contracts whose every row is the set's, as accounts: they join the set's own account list. */
export const wholeLooperAccounts = (holdings: readonly LooperHolding[]): string[] => holdings.filter(h => h.whole).map(h => h.account)
/** The stretches of positions that changed hands: only the rows inside them are the set's. */
export const partLooperHoldings = (holdings: readonly LooperHolding[]): LooperHolding[] => holdings.filter(h => !h.whole)
/** The positions the set holds now, whatever it held before. */
export const heldLoopers = (holdings: readonly LooperHolding[]): LooperHolding[] => holdings.filter(h => h.to == null)
export const looperHeldAt = (h: LooperHolding, block: number): boolean => block >= h.from && (h.to == null || block < h.to)

/** A cache-key part naming the stretches: a sale changes it, and so what is served. */
export const looperHoldingsKey = (holdings: readonly LooperHolding[]): string => holdings.map(h => `${h.contract}@${h.from}-${h.to ?? ''}`).sort().join(',')

/**
 * The grain a table dates its rows by. A day or month a position changed hands in is one row
 * for both holders and goes whole to the one who held it at its end, so the holders' figures
 * still add up to the position's.
 */
export type LooperGrain = 'block' | 'day' | 'month'
/** The same bound as a plain number: the block, the day's number, the month as YYYYMM. */
const boundNumber = (grain: LooperGrain, block: number, time: number): number => {
  if (grain === 'block') return Math.floor(block)
  return grain === 'day' ? Math.floor(time / 86_400) : Number(new Date(time * 1000).toISOString().slice(0, 7).replace('-', ''))
}
const boundSql = (grain: LooperGrain, block: number, time: number): string => {
  if (grain === 'block') return String(Math.floor(block))
  const day = new Date(time * 1000).toISOString().slice(0, 10)
  return grain === 'day' ? `toDate('${day}')` : day.slice(0, 7).replace('-', '')
}
const stretchSql = (account: string, at: string, grain: LooperGrain, h: LooperHolding): string =>
  `(${account} = '${h.account}' AND ${at} >= ${boundSql(grain, h.from, h.fromTime)}${h.to == null ? '' : ` AND ${at} < ${boundSql(grain, h.to, h.toTime ?? 0)}`})`

/**
 * The rows of an account-keyed table that are a set's: every row of its accounts (`list`, a
 * quoted SQL list that already holds wholeLooperAccounts) and, of each position that changed
 * hands, those inside the stretches the set held it. Plain `IN` when none did.
 */
export function looperRowsSql(account: string, list: string, at: string, grain: LooperGrain, holdings: readonly LooperHolding[] = []): string {
  const stretches = looperStretchesSql(account, at, grain, holdings)
  const own = `${account} IN (${list || "''"})`
  return stretches ? `(${own} OR ${stretches})` : own
}
/** The second half of looperRowsSql, '' when no position changed hands: for a read that binds its accounts as a parameter. */
export function looperStretchesSql(account: string, at: string, grain: LooperGrain, holdings: readonly LooperHolding[] = []): string {
  return partLooperHoldings(holdings).map(h => stretchSql(account, at, grain, h)).join(' OR ')
}

/** The parties a position's money is stated for: its contract and the holder it has now, as account ids. */
export function looperOwnerPairs(positions: ReadonlyMap<string, LooperPosition>, accountOf: (h160: string) => string = looperAccountId): [contract: string, owner: string][] {
  return [...positions.values()].map(p => [looperAccountId(p.contract), accountOf(looperHolderAt(p))])
}

/** The pairs as two arrays a statement names once, however often it folds an account by them. */
export const looperPairsSql = (pairs: readonly (readonly [contract: string, owner: string])[]): string =>
  `${quoted(pairs.map(([contract]) => contract))} AS looper_from, ${quoted(pairs.map(([, owner]) => owner))} AS looper_to`
const quoted = (values: readonly string[]): string => `[${values.map(v => `'${v}'`).join(',')}]`

/**
 * The account a row counts for when a whole table is ranked by account: an earlier holder for
 * a row from before the position passed on, else the row's own account, which the caller then
 * folds into today's holder (looperOwnerPairs). The bare column when no position changed hands.
 *
 * Each sold position is one entry of three lists: its contract, the blocks it passed on at,
 * and who held it until each. A row looks its contract up and takes the first holder whose
 * end it lies before, so its cost does not grow with the number of sales.
 */
export function looperEarlierHolderSql(account: string, at: string, grain: LooperGrain, positions: ReadonlyMap<string, LooperPosition>, accountOf: (h160: string) => string = looperAccountId): string {
  const contracts: string[] = [], ends: string[] = [], holders: string[] = []
  for (const p of positions.values()) {
    const held = p.holders.filter(h => h.holder !== ZERO)
    const sales = held.slice(1).map((next, i) => ({ next, holder: held[i].holder })).filter(s => s.holder !== s.next.holder)
    if (!sales.length) continue
    contracts.push(looperAccountId(p.contract))
    ends.push(`[${sales.map(s => boundNumber(grain, s.next.block, s.next.time)).join(',')}]`)
    holders.push(quoted(sales.map(s => accountOf(s.holder))))
  }
  if (!contracts.length) return account
  // Past the lists' end for a contract that is not in them, which reads as an empty entry.
  const n = contracts.length, nth = `transform(${account}, ${quoted(contracts)}, range(1, ${n + 1}), ${n + 1})`
  const when = grain === 'day' ? `toUInt32(${at})` : at
  return `ifNull(nullIf(arrayFirst((holder, end) -> ${when} < end, [${holders.join(',')}][${nth}], [${ends.join(',')}][${nth}]), ''), ${account})`
}

/** The positions whose stretches a set holds: the only ones whose earlier holders its rows can name. */
export function positionsOfHoldings(positions: ReadonlyMap<string, LooperPosition>, holdings: readonly LooperHolding[] | undefined): ReadonlyMap<string, LooperPosition> {
  if (!holdings) return positions
  const held = new Set(partLooperHoldings(holdings).map(h => h.contract))
  return new Map([...positions].filter(([contract]) => held.has(contract)))
}

// ── What a position is doing ──

/** The logs a position's contract says its own state in, by topic. */
const STATE_TOPICS = {
  '0x2a89b2e3d580398d6dc2db5e0f336b52602bbaa51afa9bb5cdf59239cf0d2bea': 'Deposited', // (uint256 amount)
  '0x9c931754fc08aa4a5dd58ead8eb7d5e9cdd2b6c535357a634f1fb654c69b6c8d': 'RungSubmitted', // (uint8 kind, uint64 nonce, uint256 amountIn, uint256 minOut)
  '0x3befc24e1a62275edc54fc3c32b1ca98de4ab9190cc146837175592d6f21c3fa': 'RungFilled', // (uint8 kind, uint64 nonce, uint256 amountOut)
  '0x3a8766e0b52b0a20fe1ff6941cbf7c715891f28535abba2f7a7e151507ca5df2': 'RungReturned', // (uint8 kind, uint64 nonce)
  '0xa3dd8354356a4b93227d731645428550c231982a1a5f48aff9a952383f808f7b': 'LadderCompleted', // (uint256 leverage)
  '0x5688f766a868facb7e268e346404e1eb01c014aa08a0d053fa64eac795a994ff': 'LadderStopped', // (uint8 reason, uint256 remainder)
  '0xb24fa2ccf40fcc5e98e7ebeec74e79a5342b6d8c36c77a80c461646108c4456e': 'WithdrawRequested', // (uint256 amount)
  '0x0c875c8d391179c5cf7ad8303d268efd50b8beb78b671f85cd54bfb91eb8ef40': 'Withdrawn', // (uint256 requested, uint256 paid)
  '0x1cdde67b72a90f19919ac732a437ac2f7a10fc128d28c2a6e525d89ce5cd9d3a': 'Closed',
  '0x63b958841f79ab97cb5456da181454b9932c0e15a3b17f1cbd27e2a8bc610437': 'Cancelled',
} as const
export const LOOPER_STATE_TOPICS = Object.fromEntries(Object.entries(STATE_TOPICS).map(([topic, name]) => [name, topic])) as Record<(typeof STATE_TOPICS)[keyof typeof STATE_TOPICS], string>

/** Why a position stopped before it was done (the contract's Stall, by its number). */
const STALLS = [null, 'aaveRefused', 'intentRejected', 'intentTooSmall', 'insufficientHeadroom', 'tailUnfunded', 'returned', 'cancelled', 'feeBudgetLow'] as const
export type LooperStall = NonNullable<(typeof STALLS)[number]>
/** The work a position does in steps. */
export type LooperWork = 'building' | 'withdrawing' | 'closing'
export interface LooperState {
  /** `active` once built; `paused` when a step failed and only its owner can go on. */
  status: LooperWork | 'active' | 'paused' | 'closed'
  /** Of a paused position: what it was doing, and why it stopped (absent for a reason not known here). */
  work?: LooperWork
  reason?: LooperStall
  /** Unix seconds by which the step under way must fill. Past it the position waits for its owner. */
  stepBy?: number
}
/** A step's order lives this long (LooperLogic.TTL_MS). */
const STEP_SECONDS = 300
const MAX_UINT = 'f'.repeat(64)
const wordAt = (data: string, i: number): string => data.replace(/^0x/, '').slice(i * 64, (i + 1) * 64).toLowerCase()

/** What a position's logs, in chain order, leave it doing; null when they say nothing. */
export function looperStateOf(logs: readonly LooperLog[]): LooperState | null {
  let work: LooperWork | null = null, stopped = false, closed = false, said = false
  let reason: LooperStall | undefined, stepBy: number | undefined
  const start = (next: LooperWork): void => { work = next; stopped = closed = false; reason = stepBy = undefined }
  const done = (): void => { work = null; stopped = false; reason = stepBy = undefined }
  const stop = (why: LooperStall | null | undefined): void => { stopped = true; reason = why ?? undefined; stepBy = undefined }
  for (const log of logs) {
    const name = STATE_TOPICS[log.topics[0]?.toLowerCase() as keyof typeof STATE_TOPICS]
    if (!name) continue
    said = true
    if (name === 'Deposited') start('building')
    else if (name === 'WithdrawRequested') start(wordAt(log.data, 0) === MAX_UINT ? 'closing' : 'withdrawing')
    else if (name === 'RungSubmitted') { stopped = false; reason = undefined; stepBy = Number(log.ts ?? 0) + STEP_SECONDS }
    else if (name === 'RungFilled') stepBy = undefined
    else if (name === 'RungReturned') stop('returned')
    else if (name === 'LadderStopped') stop(STALLS[Number(BigInt(`0x${wordAt(log.data, 0) || '0'}`))])
    else if (name === 'Cancelled') stop('cancelled')
    else { done(); closed = name === 'Closed' }
  }
  if (!said) return null
  if (stopped) return { status: 'paused', ...(work ? { work } : {}), ...(reason ? { reason } : {}) }
  if (work) return { status: work, ...(stepBy ? { stepBy } : {}) }
  return { status: closed ? 'closed' : 'active' }
}

/** What each of some positions is doing, by contract. */
export async function looperStates(client: ClickHouseClient, contracts: readonly string[]): Promise<Map<string, LooperState>> {
  const byContract = new Map<string, LooperLog[]>()
  await mapParamChunks([...new Set(contracts)], async chunk => {
    for (const log of await rowsOf<LooperLog>(client, `-- looper:states
      SELECT block_height, event_index, lower(contract_address) AS contract_address, topics, data, toUnixTimestamp(block_timestamp) AS ts
      FROM price_data.raw_evm_logs FINAL
      WHERE block_height IN (
          SELECT block_height FROM price_data.evm_logs_by_contract WHERE contract_address IN ({contracts:Array(String)}) AND topic0 IN ({topics:Array(String)}))
        AND contract_address IN ({contracts:Array(String)}) AND topics[1] IN ({topics:Array(String)})
      ORDER BY block_height, event_index`, { contracts: chunk, topics: Object.keys(STATE_TOPICS) })) {
      const logs = byContract.get(log.contract_address)
      if (logs) logs.push(log); else byContract.set(log.contract_address, [log])
    }
  })
  const out = new Map<string, LooperState>()
  for (const [contract, logs] of byContract) { const state = looperStateOf(logs); if (state) out.set(contract, state) }
  return out
}

/** What a position was opened with: the assets it holds and owes, and the leverage asked for. */
export interface LooperTerms { collateral: string; debtAssetId: number; leverage: number }
const OPEN_SELECTOR = 'af233429' // open(Params, uint256 amount, uint256 feeBudget)
const OPEN_WORDS = 18

/** The terms of the nth position opened in an extrinsic, from its arguments; null when they are not in there. */
export function looperTermsOf(argsJson: string, nth: number): LooperTerms | null {
  const calls = [...argsJson.toLowerCase().matchAll(new RegExp(`${OPEN_SELECTOR}([0-9a-f]{${OPEN_WORDS * 64}})`, 'g'))]
  const data = calls[nth]?.[1]
  if (!data) return null
  const collateral = addressOf(`0x${wordAt(data, 0)}`)
  const debtAssetId = Number(BigInt(`0x${wordAt(data, 5)}`)), leverage = Number(BigInt(`0x${wordAt(data, 10)}`)) / 1e18
  return collateral && debtAssetId <= 0xffffffff && leverage > 1 && leverage < 1_000 ? { collateral, debtAssetId, leverage } : null
}

// A position's terms never change, so each is read once.
const termsRead = new Map<string, LooperTerms | null>()

/** The terms each of some positions was opened with, by contract; one whose call cannot be read is absent. */
export async function looperTerms(client: ClickHouseClient, contracts: readonly string[]): Promise<Map<string, LooperTerms>> {
  const positions = await looperPositions(client)
  const unread = [...new Set(contracts)].flatMap(c => { const opened = positions.get(c)?.opened; return opened && !termsRead.has(c) ? [{ contract: c, ...opened }] : [] })
  for (let i = 0; i < unread.length; i += 500) {
    const chunk = unread.slice(i, i + 500)
    const rows = await rowsOf<{ block_height: number; extrinsic_index: number; call_args_json: string }>(client, `-- looper:terms
      SELECT block_height, extrinsic_index, call_args_json FROM price_data.raw_extrinsics
      WHERE (block_height, extrinsic_index) IN (${chunk.map(o => `(${o.block},${o.extrinsic})`).join(',')})
      ORDER BY ingested_at DESC LIMIT 1 BY block_height, extrinsic_index`, {})
    const args = new Map(rows.map(r => [`${r.block_height}:${r.extrinsic_index}`, r.call_args_json]))
    // The extrinsic is filed apart from its logs: one not there yet is asked for again.
    for (const o of chunk) { const json = args.get(`${o.block}:${o.extrinsic}`); if (json != null) termsRead.set(o.contract, looperTermsOf(json, o.nth)) }
  }
  return new Map(contracts.flatMap(c => { const terms = termsRead.get(c); return terms ? [[c, terms] as const] : [] }))
}

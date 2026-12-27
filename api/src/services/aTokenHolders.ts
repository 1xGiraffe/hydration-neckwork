import type { ClickHouseClient } from '../db/client.ts'
import { DELTA_PARTIES_ABOVE_CUT } from './moneyMarketCaps.ts'

/**
 * Who holds how much of every aToken and variable-debt token, in scaled units: the
 * anchor plus every scaled delta above its block.
 *
 * The sum splits exactly at a block, the cut. The BASE is every holder's sum through
 * the cut, one full pass over the deltas that all readers share; a read adds the TAIL,
 * the deltas above the cut, which its (contract, holder) keys find in a few hundred
 * granules. The tail is read whole each time, so a row that lands late or is replayed
 * above the cut counts exactly once.
 */

/** How far below the head the base ends: far more than a block's rows can trail its checkpoint. */
const BASE_MARGIN_BLOCKS = 150
/**
 * A base is replaced in the background from the first age on and is never read past the
 * second. A row repaired BELOW the cut shows with the next base, and the caches over the
 * holder readers hold an answer for up to two minutes, so it shows within five.
 */
export const BASE_REFRESH_MS = 150_000
export const BASE_MAX_AGE_MS = 180_000
/** How old the oldest part of a holder figure may be when it is shown. */
const REPAIR_SHOWS_WITHIN_MS = 300_000

// Names the anchor's content: the snapshotter stamps every run's rows with its own time.
const ANCHOR_VERSION = `concat(toString(max(anchor_block)), ':', toString(max(updated_at)))`

const BASE_BOUNDS_SQL = `-- mm:holders:bounds
SELECT max(anchor_block) AS anchor, ${ANCHOR_VERSION} AS anchor_version,
       (SELECT max(last_block) FROM price_data.raw_ingestion_state) AS head
FROM price_data.atoken_scaled_anchor`

// A sum under zero is kept: the tail is added to it.
const BASE_SQL = `-- mm:holders:base
SELECT contract, party AS holder, toString(sum(amount)) AS scaled
FROM (
  SELECT lower(contract_address) AS contract, lower(holder) AS party, toInt256(scaled_balance) AS amount
  FROM price_data.atoken_scaled_anchor FINAL
  WHERE holder != ''
  UNION ALL
  SELECT contract_address AS contract, holder AS party, sum(scaled_delta) AS amount
  FROM price_data.atoken_scaled_deltas_by_contract FINAL
  WHERE block_height > {anchor:UInt32} AND block_height <= {cut:UInt32}
  GROUP BY contract, party
)
GROUP BY contract, party
HAVING sum(amount) != 0`

// The row without a contract carries the anchor the statement saw.
const TAIL_SQL = `-- mm:holders:tail
SELECT contract_address AS contract, holder AS party, toString(sum(scaled_delta)) AS scaled
FROM price_data.atoken_scaled_deltas_by_contract FINAL
WHERE atoken_scaled_deltas_by_contract.block_height > {cut:UInt32}
  AND (contract_address, holder) IN (${DELTA_PARTIES_ABOVE_CUT})
GROUP BY contract, party
UNION ALL
SELECT '' AS contract, '' AS party, ${ANCHOR_VERSION} AS scaled
FROM price_data.atoken_scaled_anchor`

type Sums = Map<string, Map<string, bigint>>

interface Base { anchor: number; anchorVersion: string; cut: number; readAt: number; sums: Sums }

interface Slot {
  base: Base | null
  building: Promise<Base> | null
  tail: { base: Base; rows: Promise<{ anchorVersion: string; sums: Sums }> } | null
}

// Per client, so a test's fake client never sees another's base.
const slots = new WeakMap<ClickHouseClient, Slot>()

function slotOf(client: ClickHouseClient): Slot {
  let slot = slots.get(client)
  if (!slot) slots.set(client, slot = { base: null, building: null, tail: null })
  return slot
}

function sumsOf(rows: { contract: string; holder: string; scaled: string }[]): Sums {
  const sums: Sums = new Map()
  for (const row of rows) {
    let holders = sums.get(row.contract)
    if (!holders) sums.set(row.contract, holders = new Map())
    holders.set(row.holder, BigInt(row.scaled))
  }
  return sums
}

async function readBase(client: ClickHouseClient): Promise<Base> {
  // Stamped before the read: a row written while it runs may be missing from it.
  const readAt = Date.now()
  const boundsRes = await client.query({ query: BASE_BOUNDS_SQL, format: 'JSONEachRow' })
  const bounds = (await boundsRes.json<{ anchor: number | string | null; anchor_version: string; head: number | string | null }>())[0]
  const anchor = Number(bounds?.anchor ?? 0)
  const anchorVersion = bounds?.anchor_version ?? ''
  const cut = Math.max(anchor, Number(bounds?.head ?? 0) - BASE_MARGIN_BLOCKS)
  // Without an anchor the deltas alone would state wrong balances: nobody holds anything yet.
  if (!anchor) return { anchor, anchorVersion, cut, readAt, sums: new Map() }
  const res = await client.query({ query: BASE_SQL, query_params: { anchor, cut }, clickhouse_settings: { max_threads: 2 }, format: 'JSONEachRow' })
  return { anchor, anchorVersion, cut, readAt, sums: sumsOf(await res.json<{ contract: string; holder: string; scaled: string }>()) }
}

function rebuild(client: ClickHouseClient, slot: Slot): Promise<Base> {
  slot.building ??= readBase(client)
    .then(base => { slot.base = base; return base })
    .finally(() => { slot.building = null })
  return slot.building
}

/** A base read after this call began. */
async function newBase(client: ClickHouseClient, slot: Slot): Promise<Base> {
  if (slot.building) await slot.building.catch(() => undefined)
  return rebuild(client, slot)
}

async function currentBase(client: ClickHouseClient, slot: Slot): Promise<Base> {
  const age = slot.base ? Date.now() - slot.base.readAt : Infinity
  if (!slot.base || age >= BASE_MAX_AGE_MS) return rebuild(client, slot)
  if (age >= BASE_REFRESH_MS) {
    rebuild(client, slot).catch(err => console.warn('[mm] holder base rebuild failed; keeping the previous one', err instanceof Error ? err.message : err))
  }
  return slot.base
}

async function readTail(client: ClickHouseClient, base: Base): Promise<{ anchorVersion: string; sums: Sums }> {
  const res = await client.query({ query: TAIL_SQL, query_params: { cut: base.cut }, clickhouse_settings: { max_threads: 1 }, format: 'JSONEachRow' })
  const rows = (await res.json<{ contract: string; party: string; scaled: string }>()).map(r => ({ contract: r.contract, holder: r.party, scaled: r.scaled }))
  return {
    anchorVersion: rows.find(r => r.contract === '')?.scaled ?? '',
    sums: sumsOf(rows.filter(r => r.contract !== '')),
  }
}

/** The tail over a base, one read shared by everyone who asks while it runs. */
function tailOver(client: ClickHouseClient, slot: Slot, base: Base): Promise<{ anchorVersion: string; sums: Sums }> {
  if (slot.tail?.base === base) return slot.tail.rows
  const rows = readTail(client, base).finally(() => { if (slot.tail?.rows === rows) slot.tail = null })
  slot.tail = { base, rows }
  return rows
}

export interface ATokenHolder { holder: string; scaled: bigint }

/** Every holder with a positive balance, per token contract, as of one read. */
export class ATokenHoldings {
  constructor(private readonly base: Sums, private readonly tail: Sums, private readonly baseReadAt: number) {}

  holdersOf(contract: string): ATokenHolder[] {
    const base = this.base.get(contract.toLowerCase())
    const tail = this.tail.get(contract.toLowerCase())
    const out: ATokenHolder[] = []
    for (const [holder, sum] of base ?? []) {
      const scaled = sum + (tail?.get(holder) ?? 0n)
      if (scaled > 0n) out.push({ holder, scaled })
    }
    for (const [holder, scaled] of tail ?? []) {
      if (scaled > 0n && !base?.has(holder)) out.push({ holder, scaled })
    }
    return out
  }

  /** How long a figure made from this read may be kept for a repaired row to show in time. */
  keepMs(): number {
    return Math.max(0, this.baseReadAt + REPAIR_SHOWS_WITHIN_MS - Date.now())
  }
}

/**
 * The holders of every token now. `newBase` reads the base again first, for a reader
 * whose own result is kept as long as a repaired row may take to show.
 */
export async function readATokenHoldings(client: ClickHouseClient, opts: { newBase?: boolean } = {}): Promise<ATokenHoldings> {
  const slot = slotOf(client)
  let base = await (opts.newBase ? newBase(client, slot) : currentBase(client, slot))
  let tail = await tailOver(client, slot, base)
  // The base's sums start at the anchor it was read from, so another anchor needs another base.
  if (tail.anchorVersion !== base.anchorVersion) {
    base = await newBase(client, slot)
    tail = await tailOver(client, slot, base)
  }
  return new ATokenHoldings(base.sums, base.anchor ? tail.sums : new Map(), base.readAt)
}

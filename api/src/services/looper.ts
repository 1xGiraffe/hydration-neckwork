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
// the time. New position code needs a new factory, which joins LOOPER_FACTORIES here.

import type { ClickHouseClient } from '../db/client.ts'
import { cached } from './cache.ts'

export const LOOPER_FACTORIES: readonly string[] = ['0xc9efdc68f8a107a27ab4ac614eb3c5ed25b95522']

/** Transfer(address indexed from, address indexed to, uint256 indexed tokenId) */
export const LOOPER_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
/** PositionCreated(uint256 indexed id, address position) */
export const LOOPER_CREATED_TOPIC = '0x6f23ba7c56b927709c898587fada36e2b38dc221747050eebf0113236beb7aac'
const ZERO = `0x${'0'.repeat(40)}`

export interface LooperLog { block_height: number; event_index: number; contract_address: string; topics: string[]; data: string }
export interface LooperPosition {
  /** The position's token id, as a decimal string. */
  id: string
  /** The position's own contract (lowercase H160). */
  contract: string
  /** Every holder of the token in chain order (H160s; the zero address once burnt). */
  holders: { block: number; eventIndex: number; holder: string }[]
}

const addressOf = (word: string | undefined): string | null =>
  word && /^0x0{24}[0-9a-f]{40}$/i.test(word) ? `0x${word.slice(26).toLowerCase()}` : null

/** The positions a set of factory logs names, by contract. */
export function looperPositionsFromLogs(logs: readonly LooperLog[]): Map<string, LooperPosition> {
  const holders = new Map<string, LooperPosition['holders']>()
  const created: { key: string; id: string; contract: string }[] = []
  const ordered = [...logs].sort((a, b) => a.block_height - b.block_height || a.event_index - b.event_index)
  for (const log of ordered) {
    const factory = log.contract_address.toLowerCase()
    const topic = log.topics[0]?.toLowerCase()
    if (topic === LOOPER_TRANSFER_TOPIC && log.topics.length === 4) {
      const holder = addressOf(log.topics[2])
      if (!holder) continue
      const key = `${factory}:${BigInt(log.topics[3])}`
      if (!holders.has(key)) holders.set(key, [])
      holders.get(key)!.push({ block: Number(log.block_height), eventIndex: Number(log.event_index), holder })
    } else if (topic === LOOPER_CREATED_TOPIC && log.topics.length === 2) {
      const contract = addressOf(log.data.slice(0, 66))
      const id = BigInt(log.topics[1]).toString()
      if (contract) created.push({ key: `${factory}:${id}`, id, contract })
    }
  }
  const out = new Map<string, LooperPosition>()
  for (const { key, id, contract } of created) {
    const held = holders.get(key)
    if (held?.length) out.set(contract, { id, contract, holders: held })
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

/**
 * Every position, read again only when the factory has logged something new. A failed read
 * answers with what is known already: a row then names the position's contract instead of
 * its holder, which is true too, and the next read makes up for it.
 */
export async function looperPositions(client: ClickHouseClient): Promise<ReadonlyMap<string, LooperPosition>> {
  try {
    const mark = await cached('explorer:looper-mark', 2_000, async () => {
      const res = await client.query({
        query: `SELECT concat(toString(count()), ':', toString(max(block_height)), ':', toString(max(ingested_at))) AS m
                FROM price_data.evm_logs_by_contract WHERE contract_address IN ({factories:Array(String)})`,
        query_params: { factories: LOOPER_FACTORIES }, format: 'JSONEachRow',
      })
      return (await res.json<{ m: string }>())[0]?.m ?? ''
    })
    known = await cached(`explorer:looper-positions:${mark}`, 10 * 60_000, async () => {
      const res = await client.query({
        query: `SELECT block_height, event_index, contract_address, topics, data
                FROM price_data.raw_evm_logs FINAL
                WHERE block_height IN (
                    SELECT block_height FROM price_data.evm_logs_by_contract WHERE contract_address IN ({factories:Array(String)}))
                  AND contract_address IN ({factories:Array(String)})
                ORDER BY block_height, event_index`,
        query_params: { factories: LOOPER_FACTORIES }, format: 'JSONEachRow',
      })
      return looperPositionsFromLogs(await res.json<LooperLog>())
    })
  } catch (error) {
    console.warn('[explorer] looper positions unavailable', (error as Error).message)
  }
  return known
}

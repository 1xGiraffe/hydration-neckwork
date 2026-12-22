import type { ClickHouseClient } from '../db/client.js'
import { decodePublished, TOPIC, type EvmLog } from './evm.js'
import type { RpcPool } from './rpc.js'
import { HYDRATION, observation, wormholeChain, type Observation } from './types.js'
import { parseSignedVaa, vaaFact, type SignedVaa, type Wormholescan } from './wormholescan.js'

// The Wormhole Relay's route through Moonbeam, April to July 2026. A message signed on
// Base was carried on by an XCM Transact, so Hydration's own data names neither the
// message nor who sent it: only the pool's `Filled` log, with recipient and amount. The
// sending contract published nothing else, so listing it accounts for every delivery.

export const RETIRED_RELAY = { chain: 30, emitter: '000000000000000000000000f5b9334e44f800382cb47fc19669401d694e529b' } as const
const FILLED_TOPIC = '0x975e82bfde4922e2ce69ecae9a999f21616c5511424de460faee50bfaea5da02'
// The direct route, whose deliveries carry their message in their own calldata, follows these blocks.
const BLOCKS = { from: 11_900_000, to: 13_400_000 }
/** The longest a delivery was seen to wait for its message is under seven hours. */
const WAIT_MS = 7 * 86_400_000

export interface RelayMessage { id: string; vaa: SignedVaa; txHash: string; token: string; amount: string; recipient: string }
export interface RelayFill { height: number; eventIndex: number; timeMs: number; token: string; amount: string; recipient: string; assetId: number }

/** The message: token, amount, recipient, id, each one word. */
export function relayMessage(raw: unknown): RelayMessage | null {
  const m = raw as { id?: unknown; vaa?: unknown; txHash?: unknown }
  const vaa = typeof m.vaa === 'string' ? parseSignedVaa(m.vaa) : null
  const txHash = typeof m.txHash === 'string' ? m.txHash.replace(/^0x/, '').toLowerCase() : ''
  if (!vaa || vaa.payload.length < 256) return null
  const word = (i: number): string => vaa.payload.slice(i * 64, i * 64 + 64)
  return {
    id: `${vaa.emitterChain}/${vaa.emitter}/${vaa.sequence}`, vaa, txHash: /^[0-9a-f]{64}$/.test(txHash) ? '0x' + txHash : '',
    token: '0x' + word(0).slice(24), amount: BigInt('0x' + word(1)).toString(), recipient: '0x' + word(2),
  }
}

/** Each delivery with the oldest unused message that names its token, amount and recipient. */
export function matchFills(fills: readonly RelayFill[], messages: readonly RelayMessage[]): { fill: RelayFill; message: RelayMessage }[] {
  const waiting = [...messages].sort((a, b) => a.vaa.timestampMs - b.vaa.timestampMs)
  return [...fills].sort((a, b) => a.height - b.height || a.eventIndex - b.eventIndex).flatMap(fill => {
    const at = waiting.findIndex(m => m.token === fill.token && m.amount === fill.amount && m.recipient === fill.recipient
      && m.vaa.timestampMs <= fill.timeMs && fill.timeMs - m.vaa.timestampMs < WAIT_MS)
    return at < 0 ? [] : [{ fill, message: waiting.splice(at, 1)[0] }]
  })
}

// Base has made a block every two seconds since its first.
const baseBlockAt = (timeMs: number): number => Math.floor((timeMs / 1000 - 1_686_789_347) / 2)

/** The transaction of a message Wormholescan lists without one, from the log it was published in. */
async function publishingTx(base: RpcPool, m: RelayMessage): Promise<string> {
  const at = baseBlockAt(m.vaa.timestampMs)
  const logs = await base.call<EvmLog[]>('eth_getLogs', [{ fromBlock: `0x${(at - 5).toString(16)}`, toBlock: `0x${(at + 5).toString(16)}`, topics: [TOPIC.wormholePublished, '0x' + m.vaa.emitter] }])
  return logs.find(l => decodePublished(l, RETIRED_RELAY.chain)?.journeyId === m.id)?.transactionHash ?? ''
}

export async function retiredRelayFacts(client: ClickHouseClient, scan: Wormholescan, base: RpcPool, log: (message: string) => void): Promise<Observation[]> {
  const res = await client.query({
    query: `SELECT block_height, event_index, toUnixTimestamp(block_timestamp) AS t, topics, data FROM price_data.raw_evm_logs
            WHERE topic0 = {topic:String} AND block_height BETWEEN {from:UInt32} AND {to:UInt32} LIMIT 1 BY block_height, event_index`,
    query_params: { topic: FILLED_TOPIC, ...BLOCKS }, format: 'JSONEachRow', clickhouse_settings: { max_threads: 3, max_memory_usage: '1000000000' },
  })
  const fills = (await res.json<{ block_height: number; event_index: number; t: number; topics: string[]; data: string }>()).map((r): RelayFill => ({
    height: Number(r.block_height), eventIndex: Number(r.event_index), timeMs: Number(r.t) * 1000,
    token: '0x' + r.topics[1].slice(26).toLowerCase(), amount: BigInt(r.data).toString(), recipient: r.topics[3].toLowerCase(),
    // The local token is the asset's ERC-20 precompile, whose address ends in the asset id.
    assetId: Number.parseInt(r.topics[2].slice(-8), 16),
  }))
  const messages: RelayMessage[] = []
  for (let page = 0; ; page++) {
    const listed = await scan.messagesOf(RETIRED_RELAY.chain, RETIRED_RELAY.emitter, page, 100)
    messages.push(...listed.flatMap(m => relayMessage(m) ?? []))
    if (listed.length < 100) break
  }
  const matched = matchFills(fills, messages)
  log(`retired relay: ${matched.length} of ${fills.length} deliveries matched to ${messages.length} messages`)
  const chain = wormholeChain(RETIRED_RELAY.chain)
  const out: Observation[] = []
  for (const { fill, message: m } of matched) {
    const txHash = m.txHash || await publishingTx(base, m)
    const tx = txHash ? await base.call<{ from?: string; blockNumber?: string; blockHash?: string } | null>('eth_getTransactionByHash', [txHash]) : null
    const shared = {
      journeyId: m.id, protocol: 'basejump' as const, originChain: chain, destChain: HYDRATION, recipient: m.recipient,
      assets: [{ id: `1/Parachain(2034)/GeneralIndex(${fill.assetId})`, amount: m.amount }], finalized: true,
    }
    out.push(
      observation({
        ...shared, stage: 'sent', chain, blockTimeMs: m.vaa.timestampMs, txHash, sender: tx?.from?.toLowerCase() ?? '',
        blockHeight: tx?.blockNumber ? Number(BigInt(tx.blockNumber)) : 0, blockHash: tx?.blockHash ?? '',
      }),
      vaaFact(m.id, m.vaa, chain, m.vaa.timestampMs),
      observation({ ...shared, stage: 'received', chain: HYDRATION, blockHeight: fill.height, blockTimeMs: fill.timeMs, eventIndex: fill.eventIndex }),
    )
  }
  return out
}

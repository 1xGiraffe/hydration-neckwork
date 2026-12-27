// Whose cross-chain send a contract's message is.
//
// Three contracts here send for the person who calls them: the ZEC gateway (zecGateway.ts)
// and the two that place cross-chain swaps. A Wormhole message names only the contract and
// the end it delivers to — a NEAR account, a deposit address on Ethereum — while the person
// and the place they asked for are in Hydration's own logs. The activity rows read those as
// they are built; this names the same two ends for a journey, which knows only its message.

import type { ClickHouseClient } from '../db/client.ts'
import { cachedFound } from './cache.ts'
import type { Journey } from './crosschainJourneys.ts'
import {
  XCSWAP_EMITTER_ACCOUNT, XCSWAP_INTENT_ACCOUNT, accountRef, farAccountRef, h160AccountId, xcswapRowsOfBlocks, zecGatewaySends, zecOnward,
  type AccountRef, type ActivityRow, type OnwardLeg,
} from './explorerService.ts'
import { ZEC_GATEWAY } from './zecGateway.ts'
import { TOPIC } from './wormholeNtt.ts'

export interface ContractSend { who: AccountRef; onward: OnwardLeg }

const SWAP_CONTRACTS: ReadonlySet<string> = new Set([XCSWAP_EMITTER_ACCOUNT, XCSWAP_INTENT_ACCOUNT])
const senderAccount = (j: Pick<Journey, 'sender'>): string => /^0x[0-9a-f]{40}$/i.test(j.sender) ? h160AccountId(j.sender).toLowerCase() : j.sender.toLowerCase()

/** A swap's caller and the place it pays out. Until that place is known, only the caller. */
export function swapSend(row: ActivityRow, contract: string): ContractSend | null {
  if (row.type !== 'xcswap' || !row.who) return null
  return {
    who: row.who,
    onward: {
      contract: accountRef(contract), chain: row.xcswapDestChainName ?? null,
      account: row.xcswapRecipient ? farAccountRef({ address: row.xcswapRecipient, url: row.xcswapRecipientUrl ?? null }, row.xcswapRecipientTagKey ?? undefined) : null,
      status: row.xcswapStatus ?? null,
    },
  }
}

/** The journeys among these that a known contract sent for someone, by journey id. */
export async function contractSends(client: ClickHouseClient, journeys: readonly Pick<Journey, 'id' | 'sender'>[]): Promise<ReadonlyMap<string, ContractSend>> {
  const out = new Map<string, ContractSend>()
  const gateway = h160AccountId(ZEC_GATEWAY).toLowerCase()
  if (journeys.some(j => senderAccount(j) === gateway)) {
    const sends = new Map((await zecGatewaySends()).map(s => [s.journeyId, s]))
    for (const j of journeys) {
      const send = senderAccount(j) === gateway ? sends.get(j.id) : undefined
      if (send) out.set(j.id, { who: accountRef(send.account), onward: zecOnward(send) })
    }
  }
  const swaps = journeys.filter(j => SWAP_CONTRACTS.has(senderAccount(j)) && /^\d+\/[0-9a-f]{64}\/\d+$/.test(j.id))
  if (swaps.length) {
    const ids = swaps.map(j => j.id).sort()
    const rows = await cachedFound(`explorer:contract-swaps:${ids.join(',')}`, 60_000, () => swapRows(client, ids), found => found.length >= ids.length)
    for (const j of swaps) {
      const row = rows.find(r => r.messageId === j.id)
      const send = row ? swapSend(row, senderAccount(j)) : null
      if (send) out.set(j.id, send)
    }
  }
  return out
}

// A swap is placed in the block that published its message.
async function swapRows(client: ClickHouseClient, ids: readonly string[]): Promise<ActivityRow[]> {
  const messages = ids.map(id => {
    const [, emitter, sequence] = id.split('/')
    return `('0x${emitter}','${BigInt(sequence).toString(16).padStart(64, '0')}')`
  })
  const res = await client.query({
    // LogMessagePublished(address indexed sender, uint64 sequence, …)
    query: `SELECT DISTINCT block_height FROM price_data.wormhole_ntt_logs
            WHERE topic0 = '${TOPIC.logMessagePublished}' AND (topics[2], substring(data, 3, 64)) IN (${messages.join(',')})`,
    format: 'JSONEachRow',
  })
  const blocks = (await res.json<{ block_height: number }>()).map(r => Number(r.block_height))
  return (blocks.length ? await xcswapRowsOfBlocks(blocks) : []).filter(r => r.messageId && ids.includes(r.messageId))
}

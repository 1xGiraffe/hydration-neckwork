// Whose cross-chain send a contract's message is.
//
// Three contracts here send for the person who calls them: the ZEC gateway (zecGateway.ts)
// and the two that place cross-chain swaps. A Wormhole message names only the contract and
// the end it delivers to — a NEAR account, a deposit address on Ethereum — while the person
// and the place they asked for are in Hydration's own logs. The activity rows read those as
// they are built; this names the same two ends for a journey, which knows only its message.
//
// The index holds a block once it is final, and a journey is shown before that. Until then a
// ZEC withdrawal is read from the log our cross-chain reader kept with the send; any other
// send of these contracts names nobody (`who: null`), because the contract is not who sent it.

import type { ClickHouseClient } from '../db/client.ts'
import { cachedFound } from './cache.ts'
import type { Journey } from './crosschainJourneys.ts'
import {
  XCSWAP_EMITTER_ACCOUNT, XCSWAP_INTENT_ACCOUNT, accountRef, farAccountRef, h160AccountId, indexedRawHead, xcswapRowsOfBlocks, zecGatewaySends, zecOnward,
  type AccountRef, type ActivityRow, type OnwardLeg,
} from './explorerService.ts'
import { NEAR_WORMHOLE_CHAIN_ID } from './nearBridge.ts'
import { ZEC_GATEWAY, decodeZecWithdrawal, isWithdrawalSend } from './zecGateway.ts'
import { TOPIC } from './wormholeNtt.ts'

/** `who` is null while the block that says so is not indexed yet. */
export interface ContractSend { who: AccountRef | null; onward: OnwardLeg }
export type SentJourney = Pick<Journey, 'id' | 'sender' | 'recipient' | 'dest' | 'assets' | 'sent' | 'request'>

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

/** A ZEC withdrawal as the gateway's own log states it, kept with the send by our reader. */
export function requestedSend(j: SentJourney): ContractSend | null {
  const w = j.request && decodeZecWithdrawal(j.request.contract, j.request.topics, j.request.data)
  if (!w || !j.dest.startsWith('near:')) return null
  const sent = { recipient: j.recipient, amount: j.assets[0]?.amount ?? '', recipientChain: NEAR_WORMHOLE_CHAIN_ID, managerSequence: j.request!.managerSequence }
  return isWithdrawalSend(w, sent) ? { who: accountRef(h160AccountId(w.caller)), onward: zecOnward(w) } : null
}

/** The journeys among these that a known contract sent for someone, by journey id. */
export async function contractSends(client: ClickHouseClient, journeys: readonly SentJourney[]): Promise<ReadonlyMap<string, ContractSend>> {
  const out = new Map<string, ContractSend>()
  const gateway = h160AccountId(ZEC_GATEWAY).toLowerCase()
  const byContract = journeys.filter(j => senderAccount(j) === gateway || SWAP_CONTRACTS.has(senderAccount(j)))
  if (!byContract.length) return out
  // Read before the rows: a block indexed in between is looked up again by the next request
  // instead of being taken for one that names nobody.
  const head = await indexedRawHead()
  if (journeys.some(j => senderAccount(j) === gateway)) {
    const sends = new Map((await zecGatewaySends()).map(s => [s.journeyId, s]))
    for (const j of journeys) {
      if (senderAccount(j) !== gateway) continue
      const send = sends.get(j.id)
      const found = send ? { who: accountRef(send.account), onward: zecOnward(send) } : requestedSend(j)
      if (found) out.set(j.id, found)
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
  for (const j of byContract) {
    if (!out.has(j.id) && (j.sent?.height ?? 0) > head) out.set(j.id, { who: null, onward: { contract: accountRef(senderAccount(j)), chain: null, account: null } })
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

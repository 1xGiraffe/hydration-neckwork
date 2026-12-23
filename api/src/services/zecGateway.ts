// The contract through which ZEC leaves Hydration for Zcash.
//
// A person hands it ZEC and names a transparent Zcash address. In the same transaction it
// keeps a small fee and sends the rest through the ZEC NTT manager to a NEAR account whose
// key pays out on Zcash. So the send's own logs name the contract as the sender and that
// NEAR account as the recipient; who asked, and which Zcash address they asked for, is only
// in the contract's WithdrawRequested log. The Zcash payout itself is not read anywhere
// here: Hydration's and NEAR's part is what the explorer states as done.

import { createHash } from 'node:crypto'
import { NEAR_WORMHOLE_CHAIN_ID, base58Check } from './nearBridge.ts'

// The one contract whose log is believed. Any contract can emit a log of this shape and
// name whomever it likes as the caller, so an address is added here by hand or not at all.
export const ZEC_GATEWAY = '0xb3e365a6241683d5d4ef2701de6bedc16dcc259e'

// WithdrawRequested(uint64 indexed sequence, bytes32 indexed nearAccount, address indexed
// caller, uint256 amount, uint256 fee, bytes zcashRecipient)
export const ZEC_WITHDRAW_TOPIC = '0x5c24001d3f35377b28232176749a61f8e348ea1b13e9f163f8883fa015632868'

// A transparent address: two version bytes (t1, t3), then the hash of its key or script.
const T_ADDRESS_VERSIONS: ReadonlySet<string> = new Set(['1cb8', '1cbd'])
const T_ADDRESS_BYTES = 22

export interface ZecWithdrawal {
  /** The ZEC manager's number for the message, which its TransferSent repeats. */
  managerSequence: string
  /** The implicit NEAR account that receives it, 64 hex digits. */
  nearAccount: string
  /** The H160 that called the contract. */
  caller: string
  /** What left for NEAR, and what the contract kept; their sum is what the caller paid. */
  amount: string
  fee: string
  zcashAddress: string
}

export function decodeZecWithdrawal(contract: string, topics: readonly string[], data: string): ZecWithdrawal | null {
  if (contract.toLowerCase() !== ZEC_GATEWAY || topics.length !== 4 || topics[0].toLowerCase() !== ZEC_WITHDRAW_TOPIC) return null
  const [sequence, nearAccount, caller] = topics.slice(1).map(t => t.replace(/^0x/, '').toLowerCase())
  if (![sequence, nearAccount, caller].every(t => /^[0-9a-f]{64}$/.test(t)) || !/^0{24}/.test(caller)) return null
  const body = data.replace(/^0x/, '').toLowerCase()
  if (body.length < 64 * 5 || /[^0-9a-f]/.test(body)) return null
  const word = (i: number): bigint => BigInt('0x' + body.slice(i * 64, (i + 1) * 64))
  if (word(2) !== 96n || word(3) !== BigInt(T_ADDRESS_BYTES)) return null
  const address = body.slice(64 * 4, 64 * 4 + T_ADDRESS_BYTES * 2)
  if (!T_ADDRESS_VERSIONS.has(address.slice(0, 4))) return null
  return {
    managerSequence: BigInt('0x' + sequence).toString(),
    nearAccount, caller: '0x' + caller.slice(24),
    amount: word(0).toString(), fee: word(1).toString(),
    zcashAddress: base58Check(Buffer.from(address, 'hex')),
  }
}

/** Whether a manager's TransferSent is the message a withdrawal left as. */
export function isWithdrawalSend(w: ZecWithdrawal, sent: { recipient: string; amount: string; recipientChain: number; managerSequence?: string }): boolean {
  return sent.recipientChain === NEAR_WORMHOLE_CHAIN_ID && sent.managerSequence === w.managerSequence && sent.amount === w.amount
    && sent.recipient.replace(/^0x/, '').toLowerCase() === createHash('sha256').update(w.nearAccount).digest('hex')
}

/** One withdrawal and where it stands in our index; `account` is the caller's account id. */
export interface ZecGatewaySend {
  block: number; event: number; extrinsic: number
  caller: string; account: string; zcashAddress: string
  journeyId: string | null
}

// The contract's sends, kept in memory: a page for one account reads the pairs its own
// calls are in instead of the contract's whole history. Blocks this far below the head are
// final and fully indexed; older ones are read again now and then for rows written late.
// A failed read serves the last good list and fails only when there is none: an empty one
// would hand every send back to the contract.
export class ZecGatewayStore {
  private base: { through: number; anchoredAt: number; sends: ZecGatewaySend[] } | null = null
  private lastGood: ZecGatewaySend[] | null = null

  constructor(private readonly opts: { marginBlocks: number; reanchorMs: number; now?: () => number; onError?: (err: unknown) => void }) {}

  async sends(head: number, read: (after: number | null) => Promise<ZecGatewaySend[]>): Promise<ZecGatewaySend[]> {
    const now = (this.opts.now ?? Date.now)()
    const base = this.base && now - this.base.anchoredAt < this.opts.reanchorMs ? this.base : null
    try {
      const sends = [...base?.sends ?? [], ...await read(base?.through ?? null)]
      const through = Math.max(base?.through ?? 0, head - this.opts.marginBlocks)
      this.base = { through, anchoredAt: base?.anchoredAt ?? now, sends: sends.filter(s => s.block <= through) }
      return this.lastGood = sends
    } catch (err) {
      this.opts.onError?.(err)
      if (!this.lastGood) throw err
      return this.lastGood
    }
  }
}

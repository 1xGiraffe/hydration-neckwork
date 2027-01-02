import { keccakAsHex } from '@polkadot/util-crypto'
import { isSendHelper } from './sendHelpers.js'
import { HYDRATION, HYDRATION_PARA_ID, HYDRATION_WORMHOLE_ID, observation, wormholeChain, type JourneyAsset, type Observation } from './types.js'

// Reading EVM logs for transfers to and from Hydration: the Snowbridge gateway on
// Ethereum and the Wormhole core bridges everywhere else. Payload layouts are pinned
// against real transactions in tests/crosschain/evm.test.ts.

export interface EvmLog {
  address: string; topics: string[]; data: string
  blockNumber: string; blockHash: string; transactionHash: string; logIndex: string
  removed?: boolean
}

export const TOPIC = {
  // OutboundMessageAccepted(bytes32 indexed channelID, uint64 nonce, bytes32 indexed messageID, bytes payload)
  snowbridgeV1Out: '0x7153f9357c8ea496bba60bf82e67143e27b64462b49041f8e689e1b05728f84f',
  // OutboundMessageAccepted(uint64 nonce, Payload payload)
  snowbridgeV2Out: '0x550e2067494b1736ea5573f2d19cdc0ac95b410fff161bf16f11c6229655ec9c',
  // InboundMessageDispatched(bytes32 indexed channelID, uint64 nonce, bytes32 indexed messageID, bool success)
  snowbridgeV1In: '0x617fdb0cb78f01551a192a3673208ec5eb09f20a90acf673c63a0dcb11745a7a',
  // InboundMessageDispatched(uint64 indexed nonce, bytes32 topic, bool success, bytes32 rewardAddress)
  snowbridgeV2In: '0x8856ab63954e6c2938803a4654fb704c8779757e7bfdbe94a578e341ec637a95',
  // LogMessagePublished(address indexed sender, uint64 sequence, uint32 nonce, bytes payload, uint8 consistencyLevel)
  wormholePublished: '0x6eb224fb001ed210e379b335e35efe88672a8ce935d981a6896b27ffdf52a3b2',
  // ReceivedMessage(bytes32 digest, uint16 emitterChainId, bytes32 emitterAddress, uint64 sequence)
  nttReceived: '0xf6fc529540981400dc64edf649eb5e2e0eb5812a27f8c81bac2c1d317e71a5f0',
  // WithdrawRequested(uint64 indexed sequence, bytes32 indexed nearAccount, address indexed caller, uint256 amount, uint256 fee, bytes zcashRecipient)
  zecWithdrawal: '0x5c24001d3f35377b28232176749a61f8e348ea1b13e9f163f8883fa015632868',
} as const

export const SNOWBRIDGE_GATEWAY = '0x27ca963c279c93801941e1eb8799c23f407d68e7'

/** Each chain's Wormhole core bridge: the one contract that publishes its messages. */
export const WORMHOLE_CORE: Readonly<Record<string, string>> = {
  'ethereum:1': '0x98f3c9e6e3face36baad05fe09d375ef1464288b',
  'ethereum:8453': '0xbebdb6c8ddc678ffa9f8748f85c815c556dd8ac6',
  'ethereum:999': '0x7c0fafc4384551f063e05aee704ab943b8b53ab3',
  'ethereum:4663': '0x141fba8ad5d61bdab45a047cf60b5ad9784987fb',
  [HYDRATION]: '0x3792a6d63c31941b2805181771795d9176fa82a1',
}

/**
 * The contract ZEC leaves Hydration through for Zcash. The transfer names it as the sender;
 * its own log says who asked and for which address, and is kept with the send as it is
 * (`detail.request`) for the api, which reads what the contract means by it.
 */
export const ZEC_GATEWAY = '0xb3e365a6241683d5d4ef2701de6bedc16dcc259e'

const strip = (h: string): string => h.replace(/^0x/, '').toLowerCase()

/** ABI words of a log's data, bounds-checked: a short log yields null, never garbage. */
class Words {
  readonly hex: string
  constructor(data: string) { this.hex = strip(data) }
  word(byteOffset: number): string | null {
    const at = byteOffset * 2
    return at >= 0 && at + 64 <= this.hex.length ? this.hex.slice(at, at + 64) : null
  }
  uint(byteOffset: number): bigint | null {
    const w = this.word(byteOffset)
    return w == null ? null : BigInt('0x' + w)
  }
  offset(byteOffset: number): number | null {
    const v = this.uint(byteOffset)
    return v != null && v < BigInt(this.hex.length) ? Number(v) : null
  }
  bytesAt(byteOffset: number): string | null {
    const length = this.offset(byteOffset)
    if (length == null) return null
    const from = (byteOffset + 32) * 2
    return from + length * 2 <= this.hex.length ? this.hex.slice(from, from + length * 2) : null
  }
}

/** Fixed-layout bytes read front to back. */
class Reader {
  private at = 0
  private readonly hex: string
  constructor(hex: string) { this.hex = strip(hex) }
  get left(): number { return this.hex.length / 2 - this.at }
  take(n: number): string {
    if (this.left < n) throw new RangeError('payload ended early')
    const out = this.hex.slice(this.at * 2, (this.at + n) * 2)
    this.at += n
    return out
  }
  u8(): number { return Number.parseInt(this.take(1), 16) }
  be(n: number): bigint { return BigInt('0x' + this.take(n)) }
  le(n: number): bigint { return BigInt('0x' + (this.take(n).match(/../g) ?? []).reverse().join('')) }
}

export interface LogContext { chain: string; timeMs: number; finalized: boolean }

const place = (log: EvmLog, ctx: LogContext) => ({
  chain: ctx.chain,
  blockHeight: Number(BigInt(log.blockNumber)), blockHash: log.blockHash, blockTimeMs: ctx.timeMs,
  eventIndex: Number(BigInt(log.logIndex)), txHash: log.transactionHash.toLowerCase(), finalized: ctx.finalized,
})

const ETHEREUM = '2/GlobalConsensus(Ethereum:1)'
const evmToken = (address: string): string => /^0+$/.test(address) ? ETHEREUM : `${ETHEREUM}/AccountKey20(0x${address})`

export interface SnowbridgeV1Message {
  sent: true; assets: JourneyAsset[]; recipient: string
  /** A Polkadot-native token is named by its bridge id, which only BridgeHub resolves. */
  foreignTokenId: string | null
}

// VersionedMessage::V1(MessageV1 { chain_id: u64, command }), SCALE: how the v1 gateway
// asks AssetHub to deliver. Null when the message is not a transfer to Hydration.
export function decodeSnowbridgeV1(payload: string): SnowbridgeV1Message | null {
  try {
    const r = new Reader(payload)
    if (r.u8() !== 0) return null
    if (r.le(8) !== 1n) return null
    const command = r.u8()
    // 0 registers a token, 1 sends an ERC-20 or ETH, 2 sends a Polkadot-native token.
    if (command !== 1 && command !== 2) return null
    const token = r.take(command === 1 ? 20 : 32)
    const kind = r.u8()
    // 0 pays an AssetHub account; 1 and 2 pay an account on another parachain.
    if (kind !== 1 && kind !== 2) return null
    if (r.le(4) !== BigInt(HYDRATION_PARA_ID)) return null
    const recipient = '0x' + r.take(kind === 1 ? 32 : 20)
    r.le(16) // the destination's own fee
    const amount = r.le(16).toString()
    return {
      sent: true, recipient,
      assets: [{ id: command === 1 ? evmToken(token) : `snowbridge:0x${token}`, amount }],
      foreignTokenId: command === 2 ? '0x' + token : null,
    }
  } catch {
    return null
  }
}

export interface SnowbridgeV2Message { nonce: string; origin: string; assets: JourneyAsset[]; xcm: string }

// Payload { address origin; Asset[] assets; Message xcm; bytes claimer; uint128 value;
// uint128 executionFee; uint128 relayerFee }. The program inside `xcm` says where it goes,
// so whether this is Hydration's is decided by decoding it (readOnwardMessage).
export function decodeSnowbridgeV2(data: string): SnowbridgeV2Message | null {
  const w = new Words(data)
  const nonce = w.uint(0)
  const base = w.offset(32)
  if (nonce == null || base == null) return null
  const origin = w.word(base)
  const assetsAt = w.offset(base + 32)
  const xcmAt = w.offset(base + 64)
  const value = w.uint(base + 128)
  if (!origin || assetsAt == null || xcmAt == null || value == null) return null
  const assets: JourneyAsset[] = []
  const list = base + assetsAt
  const count = w.offset(list)
  if (count == null || count > 32) return null
  for (let i = 0; i < count; i++) {
    const itemAt = w.offset(list + 32 + i * 32)
    if (itemAt == null) return null
    const item = list + 32 + itemAt
    const kind = w.uint(item)
    const dataAt = w.offset(item + 32)
    const body = dataAt == null ? null : w.bytesAt(item + dataAt)
    if (kind == null || !body || body.length < 128) return null
    const amount = BigInt('0x' + body.slice(64, 128)).toString()
    // Kind 0 is an ERC-20 locked here; kind 1 a Polkadot-native token by its bridge id.
    assets.push({ id: kind === 0n ? evmToken(body.slice(24, 64)) : `snowbridge:0x${body.slice(0, 64)}`, amount })
  }
  // Ether last: beside a token it only pays for the program's execution.
  if (value > 0n) assets.push({ id: ETHEREUM, amount: value.toString() })
  const xcm = base + xcmAt
  const kind = w.uint(xcm)
  const programAt = w.offset(xcm + 32)
  // Kind 0 is a program to run on AssetHub; kind 1 creates an asset and moves nothing.
  if (kind !== 0n || programAt == null) return null
  const program = w.bytesAt(xcm + programAt)
  return program ? { nonce: nonce.toString(), origin: '0x' + origin.slice(24), assets, xcm: '0x' + program } : null
}

export interface NttPayload {
  sourceManager: string; recipientManager: string; messageId: string; sender: string
  decimals: number; amount: string; sourceToken: string; to: string; toChain: number
  /** The manager's own message inside the transceiver's, as hex. */
  message: string
}

const TRANSCEIVER_PREFIX = '9945ff10'
const TRANSFER_PREFIX = '994e5454'
// Behind the prefix, both managers and the message's own length.
const MESSAGE_AT = (4 + 32 + 32 + 2) * 2

export function decodeNttPayload(payload: string): NttPayload | null {
  try {
    const r = new Reader(payload)
    if (r.take(4) !== TRANSCEIVER_PREFIX) return null
    const sourceManager = r.take(32)
    const recipientManager = r.take(32)
    const length = Number(r.be(2))
    const message = strip(payload).slice(MESSAGE_AT, MESSAGE_AT + length * 2)
    const messageId = '0x' + r.take(32)
    const sender = r.take(32)
    r.be(2)
    if (r.take(4) !== TRANSFER_PREFIX) return null
    const decimals = r.u8()
    const amount = r.be(8).toString()
    return {
      sourceManager, recipientManager, messageId, sender, decimals, amount, message,
      sourceToken: r.take(32), to: r.take(32), toChain: Number(r.be(2)),
    }
  } catch {
    return null
  }
}

/** The digest both managers know a transfer by: its source chain and message, hashed. */
export const nttDigest = (ntt: Pick<NttPayload, 'message'>, wormholeId: number): string =>
  keccakAsHex(Uint8Array.from(Buffer.from(wormholeId.toString(16).padStart(4, '0') + ntt.message, 'hex')))

/** A 32-byte Wormhole address in its chain's hex form: 20 bytes where it is EVM-padded. */
export function wormholeAddress(word: string): string {
  const h = strip(word)
  return h.startsWith('0'.repeat(24)) ? '0x' + h.slice(24) : '0x' + h
}

export interface FastRelayPayload { token: string; amount: string; recipient: string; nttMessageId: string }

// The Wormhole Relay's fast message: one ABI tuple (token, amount, recipient, NTT message
// id, bytes). See api/src/services/wormholeFastRelay.ts for the protocol.
export function decodeFastRelayPayload(payload: string): FastRelayPayload | null {
  const w = new Words(payload)
  const token = w.word(32)
  const amount = w.uint(64)
  const recipient = w.word(96)
  const id = w.word(128)
  if (w.uint(0) !== 32n || !token || !/^0{24}/.test(token) || amount == null || !recipient || !id) return null
  return { token: '0x' + token.slice(24), amount: amount.toString(), recipient: '0x' + recipient, nttMessageId: '0x' + id }
}

export interface PublishedMessage { journeyId: string; emitter: string; sequence: string; payload: string; consistency: number }

export function decodePublished(log: EvmLog, wormholeId: number): PublishedMessage | null {
  const w = new Words(log.data)
  const sequence = w.uint(0)
  const payloadAt = w.offset(64)
  const consistency = w.uint(96)
  const emitter = log.topics[1] ? strip(log.topics[1]) : null
  const payload = payloadAt == null ? null : w.bytesAt(payloadAt)
  if (sequence == null || !emitter || payload == null || consistency == null) return null
  return { journeyId: `${wormholeId}/${emitter}/${sequence}`, emitter, sequence: sequence.toString(), payload, consistency: Number(consistency) }
}

/**
 * One NTT transfer as a 'sent' fact, whoever reported it. A transfer made through a helper
 * is its caller's, who is '' until known; `detail.helper` says which contract stood between.
 */
export function nttSentFields(ntt: NttPayload, wormholeId: number, caller = ''): Pick<Observation, 'protocol' | 'originChain' | 'destChain' | 'sender' | 'recipient' | 'assets' | 'detail'> {
  const fromChain = wormholeChain(wormholeId)
  const sender = wormholeAddress(ntt.sender)
  const helped = isSendHelper(fromChain, sender)
  return {
    protocol: 'wormhole', originChain: fromChain, destChain: wormholeChain(ntt.toChain),
    sender: helped ? caller : sender, recipient: wormholeAddress(ntt.to), detail: { nttMessageId: ntt.messageId, digest: nttDigest(ntt, wormholeId), ...(helped ? { helper: sender } : {}) },
    assets: [{ id: `ntt:${wormholeAddress(ntt.toChain === HYDRATION_WORMHOLE_ID ? ntt.recipientManager : ntt.sourceManager)}`, amount: ntt.amount, decimals: ntt.decimals }],
  }
}

/**
 * The Wormhole messages of one chain's logs that concern Hydration. Logs of one
 * transaction are read together: the Wormhole Relay publishes a fast message AND the NTT
 * transfer that later settles it, and only the pair says which is which. `transceivers`
 * are the emitters whose transfers are real (see Transceivers).
 */
export function wormholeFacts(logs: readonly EvmLog[], wormholeId: number, ctx: (log: EvmLog) => LogContext, transceivers: readonly string[]): Observation[] {
  const out: Observation[] = []
  const byTx = new Map<string, EvmLog[]>()
  for (const log of logs) {
    if (log.topics[0] !== TOPIC.wormholePublished) continue
    byTx.set(log.transactionHash, [...(byTx.get(log.transactionHash) ?? []), log])
  }
  for (const txLogs of byTx.values()) {
    const published = txLogs.flatMap(log => {
      const message = decodePublished(log, wormholeId)
      return message ? [{ log, message, ntt: decodeNttPayload(message.payload) }] : []
    })
    const transfers = published.filter(p => p.ntt && transceivers.includes(p.message.emitter) && (p.ntt.toChain === HYDRATION_WORMHOLE_ID || wormholeId === HYDRATION_WORMHOLE_ID))
    if (!transfers.length) continue
    for (const { log, message, ntt } of transfers) {
      const context = ctx(log)
      // The relay contract is the NTT transfer's sender and the fast message's emitter.
      const fast = published.find(p => !p.ntt && p.message.emitter === ntt!.sender)
      const fastPayload = fast ? decodeFastRelayPayload(fast.message.payload) : null
      const relayed = fast && fastPayload && BigInt(fastPayload.nttMessageId) === BigInt(ntt!.messageId) ? { fast, fastPayload } : null
      const fields = nttSentFields(ntt!, wormholeId)
      // The manager's number for the message, which the contract's log repeats, pairs them.
      const request = context.chain === HYDRATION && fields.sender === ZEC_GATEWAY
        ? logs.find(l => l.topics[0] === TOPIC.zecWithdrawal && l.address.toLowerCase() === ZEC_GATEWAY && l.blockHash === log.blockHash && l.topics[1]?.toLowerCase() === ntt!.messageId)
        : undefined
      out.push(observation({
        ...fields, ...place(log, context), journeyId: message.journeyId, stage: 'sent',
        detail: { ...fields.detail, consistency: message.consistency, ...(request ? { request: { contract: ZEC_GATEWAY, topics: request.topics, data: request.data } } : {}), ...(relayed ? { settles: relayed.fast.message.journeyId } : {}) },
      }))
      if (!relayed) continue
      out.push(observation({
        ...fields, ...place(relayed.fast.log, ctx(relayed.fast.log)), journeyId: relayed.fast.message.journeyId, stage: 'sent',
        protocol: 'basejump', sender: '', recipient: wormholeAddress(relayed.fastPayload.recipient),
        // The amount the pool pays out, in the token's own decimals rather than NTT's trim.
        assets: [{ id: fields.assets[0].id, amount: relayed.fastPayload.amount }],
        detail: { settledBy: message.journeyId, consistency: relayed.fast.message.consistency },
      }))
    }
  }
  return out
}

/** Transfers from Hydration that an NTT transceiver on this chain accepted. */
export function nttReceiptFacts(logs: readonly EvmLog[], ctx: (log: EvmLog) => LogContext, fromHydrationOnly: boolean): Observation[] {
  const out: Observation[] = []
  for (const log of logs) {
    if (log.topics[0] !== TOPIC.nttReceived) continue
    const w = new Words(log.data)
    const chain = w.uint(32)
    const emitter = w.word(64)
    const sequence = w.uint(96)
    if (chain == null || !emitter || sequence == null) continue
    if (fromHydrationOnly && Number(chain) !== HYDRATION_WORMHOLE_ID) continue
    const context = ctx(log)
    out.push(observation({
      ...place(log, context), journeyId: `${chain}/${emitter}/${sequence}`, stage: 'received', protocol: 'wormhole',
      originChain: wormholeChain(Number(chain)), destChain: context.chain,
    }))
  }
  return out
}

/** Snowbridge receipts on Ethereum: the bridge's own statement that it dispatched a message. */
export function snowbridgeReceiptFacts(logs: readonly EvmLog[], ctx: (log: EvmLog) => LogContext, awaited: ReadonlySet<string> | null): Observation[] {
  const out: Observation[] = []
  for (const log of logs) {
    const w = new Words(log.data)
    const v1 = log.topics[0] === TOPIC.snowbridgeV1In
    if (!v1 && log.topics[0] !== TOPIC.snowbridgeV2In) continue
    const id = v1 ? log.topics[2]?.toLowerCase() : w.word(0) && '0x' + w.word(0)
    const success = w.uint(32)
    if (!id || success == null || (awaited && !awaited.has(id))) continue
    out.push(observation({
      ...place(log, ctx(log)), journeyId: id, stage: 'received', protocol: 'snowbridge',
      ok: success === 1n, detail: { version: v1 ? 1 : 2 },
    }))
  }
  return out
}

/** The v1 transfers to Hydration the gateway accepted. The depositor is the transaction's own sender. */
export function snowbridgeV1Facts(logs: readonly EvmLog[], ctx: (log: EvmLog) => LogContext): Observation[] {
  const out: Observation[] = []
  for (const log of logs) {
    if (log.topics[0] !== TOPIC.snowbridgeV1Out || !log.topics[2]) continue
    const w = new Words(log.data)
    const payloadAt = w.offset(32)
    const payload = payloadAt == null ? null : w.bytesAt(payloadAt)
    const message = payload ? decodeSnowbridgeV1(payload) : null
    if (!message) continue
    out.push(observation({
      ...place(log, ctx(log)), journeyId: log.topics[2].toLowerCase(), stage: 'sent', protocol: 'snowbridge',
      originChain: 'ethereum:1', destChain: HYDRATION, recipient: message.recipient, assets: message.assets,
      detail: { version: 1, nonce: String(w.uint(0)), ...(message.foreignTokenId ? { foreignTokenId: message.foreignTokenId } : {}) },
    }))
  }
  return out
}

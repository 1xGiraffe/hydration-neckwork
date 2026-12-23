import { blake2AsHex } from '@polkadot/util-crypto'
import { Src } from '@subsquid/scale-codec'
import { Runtime } from '@subsquid/substrate-runtime'
import { accountOf } from './location.js'
import type { RpcPool } from './rpc.js'
import { HYDRATION, HYDRATION_PARA_ID, observation, type Observation } from './types.js'
import { finalDestination, instructionsOf, readMessage, readOnwardMessage, topicOf, type MessageFacts } from './xcm.js'

// Reading one Substrate chain for transfers to and from Hydration.
//
// A parachain states every message it sends to a sibling in one storage value of the
// block that sent it, so one small read per block is the whole watch; events and
// extrinsics are fetched only for a block that did send to Hydration (or via AssetHub).

export interface DecodedEvent {
  name: string
  args: unknown
  /** The extrinsic it was emitted under; null in a hook (message processing, on_idle). */
  extrinsicIndex: number | null
  index: number
}

export interface OutboundMessage {
  recipient: number
  /** blake2-256 of the message as sent: what XcmpQueue.XcmpMessageSent names. */
  hash: string
  message: unknown
}

export interface SubstrateBlock { height: number; hash: string; timeMs: number; events: DecodedEvent[]; extrinsics: string[] }

interface EventRecord {
  phase: { __kind: string; value?: number }
  event: { __kind: string; value: { __kind: string; [k: string]: unknown } }
}

// XcmpMessageFormat, the first byte of an HRMP payload: how the rest is packed.
const CONCATENATED_VERSIONED = 0
const CONCATENATED_OPAQUE = 3

export class SubstrateRuntimes {
  private readonly bySpec = new Map<number, Runtime>()
  private readonly rpc: RpcPool
  constructor(rpc: RpcPool) { this.rpc = rpc }

  async at(hash: string): Promise<Runtime> {
    const version = await this.rpc.call<{ specName: string; specVersion: number; implName: string; implVersion: number }>('state_getRuntimeVersion', [hash])
    const known = this.bySpec.get(version.specVersion)
    if (known) return known
    const runtime = new Runtime(version, await this.rpc.call<string>('state_getMetadata', [hash]))
    // A followed chain needs the current runtime and, around an upgrade, the one before.
    if (this.bySpec.size >= 3) this.bySpec.delete(this.bySpec.keys().next().value!)
    this.bySpec.set(version.specVersion, runtime)
    return runtime
  }
}

export function versionedXcmType(runtime: Runtime): number {
  const index = runtime.description.types.findIndex(t => t.path?.at(-1) === 'VersionedXcm')
  if (index < 0) throw new Error(`${runtime.specName} ${runtime.specVersion} has no VersionedXcm type`)
  return index
}

const bytesOf = (v: unknown): Uint8Array =>
  typeof v === 'string' ? Buffer.from(v.replace(/^0x/, ''), 'hex') : new Uint8Array(v as ArrayLike<number>)

/** The messages packed into one HRMP payload. */
export function unpackXcmp(runtime: Runtime, payload: unknown, recipient: number): OutboundMessage[] {
  const data = bytesOf(payload)
  const out: OutboundMessage[] = []
  if (data[0] === CONCATENATED_VERSIONED) {
    const type = versionedXcmType(runtime)
    let rest = data.subarray(1)
    while (rest.length) {
      const src = new Src(rest)
      const message: unknown = runtime.scaleCodec.decode(type, src)
      // Src keeps its position to itself, so the length read is found by re-encoding.
      const length = runtime.scaleCodec.encodeToBinary(type, message).length
      out.push({ recipient, hash: blake2AsHex(rest.subarray(0, length), 256), message })
      rest = rest.subarray(length)
    }
  } else if (data[0] === CONCATENATED_OPAQUE) {
    const src = new Src(data.subarray(1))
    while (src.hasBytes()) {
      const bytes = src.bytes(src.compactLength())
      out.push({ recipient, hash: blake2AsHex(bytes, 256), message: decodeVersionedXcm(runtime, bytes) })
    }
  }
  return out
}

export const decodeVersionedXcm = (runtime: Runtime, bytes: Uint8Array | string): unknown =>
  runtime.scaleCodec.decodeBinary(versionedXcmType(runtime), bytes as Uint8Array)

export function decodeEvents(runtime: Runtime, storage: string | null): DecodedEvent[] {
  const records = runtime.decodeStorageValue('System.Events', storage) as EventRecord[] | undefined
  return (records ?? []).map((r, index) => ({
    name: `${r.event.__kind}.${r.event.value.__kind}`,
    args: r.event.value,
    extrinsicIndex: r.phase.__kind === 'ApplyExtrinsic' ? Number(r.phase.value) : null,
    index,
  }))
}

export async function readBlock(rpc: RpcPool, runtime: Runtime, height: number, hash: string): Promise<SubstrateBlock> {
  const [events, now, block] = await rpc.batch<unknown>([
    ['state_getStorage', [runtime.encodeStorageKey('System.Events'), hash]],
    ['state_getStorage', [runtime.encodeStorageKey('Timestamp.Now'), hash]],
    ['chain_getBlock', [hash]],
  ])
  return {
    height, hash,
    timeMs: Number(runtime.decodeStorageValue('Timestamp.Now', now as string)),
    events: decodeEvents(runtime, events as string | null),
    extrinsics: (block as { block: { extrinsics: string[] } }).block.extrinsics,
  }
}

export function signerOf(runtime: Runtime, extrinsic: string): string | null {
  try {
    const address = (runtime.decodeExtrinsic(extrinsic).signature as { address?: unknown } | undefined)?.address as { value?: unknown } | string | undefined
    const value = typeof address === 'object' ? address.value : address
    return typeof value === 'string' && /^0x([0-9a-f]{64}|[0-9a-f]{40})$/i.test(value) ? value.toLowerCase() : null
  } catch {
    // A transaction shape this metadata reader cannot decode (a v5 general extrinsic):
    // the message still stands, only its signer stays unknown.
    return null
  }
}

const field = (args: unknown, name: string): unknown => (args as Record<string, unknown> | null)?.[name]
const hex = (v: unknown): string | null => typeof v === 'string' ? v.toLowerCase() : null

const ASSET_HUB = 1000
// Its transactions deliver other networks' messages: who signed one only carried it.
const BRIDGE_HUB = 'polkadot:1002'
/** The relay chain, where a message's recipient is named by parachain. */
export const RELAY = 0

/** The messages a block put in its upward queue; the signals after the empty separator are not messages. */
export function unpackUpward(runtime: Runtime, storage: string): OutboundMessage[] {
  const queue = (runtime.decodeStorageValue('ParachainSystem.UpwardMessages', storage) as unknown[]).map(bytesOf)
  const end = queue.findIndex(m => !m.length)
  return (end < 0 ? queue : queue.slice(0, end)).map(bytes => ({ recipient: RELAY, hash: blake2AsHex(bytes, 256), message: decodeVersionedXcm(runtime, bytes) }))
}

/** The chain a processed message came from, as its queue names it. */
function broughtBy(event: DecodedEvent): string {
  const origin = field(event.args, 'origin') as { __kind?: string; value?: unknown } | undefined
  return origin?.__kind === 'Parent' ? `polkadot:${RELAY}` : origin?.__kind === 'Sibling' ? `polkadot:${Number(origin.value)}` : ''
}

/**
 * What one block of `chain` sent toward Hydration, as facts.
 *
 * A message put in the queue by an extrinsic starts a journey: that extrinsic is its
 * origin transaction. One put there while the chain processed messages is a hop of a
 * journey that started elsewhere — unless nothing in this block brought its topic in, in
 * which case this chain really is where it began (a scheduled or hook-dispatched send).
 *
 * `named` messages are known to have ended on Hydration, so they count wherever they went
 * next, under the name they are known by: some runtimes pass a message on by its hash.
 */
export function outboundFacts(runtime: Runtime, block: SubstrateBlock, chain: string, messages: readonly OutboundMessage[], finalized: boolean, named?: ReadonlySet<string>): Observation[] {
  const processed = new Map(block.events.filter(e => e.name === 'MessageQueue.Processed').map(e => [hex(field(e.args, 'id')), broughtBy(e)]))
  const sentByHash = new Map<string, DecodedEvent[]>()
  for (const e of block.events) {
    if (e.name !== 'XcmpQueue.XcmpMessageSent' && e.name !== 'ParachainSystem.UpwardMessageSent') continue
    const hash = hex(field(e.args, 'messageHash'))
    if (hash) sentByHash.set(hash, [...(sentByHash.get(hash) ?? []), e])
  }
  const out: Observation[] = []
  for (const m of messages) {
    const direct = m.recipient === HYDRATION_PARA_ID
    const facts: MessageFacts | null = direct ? readMessage(m.message)
      : m.recipient === ASSET_HUB || m.recipient === RELAY || named ? readOnwardMessage(instructionsOf(m.message), m.recipient)
        // Not a program that says where it goes on to; who sent it and in which transaction still holds.
        ?? (named?.has(m.hash) || named?.has(topicOf(instructionsOf(m.message)) ?? '') ? { ...readMessage(m.message), assets: [], recipient: null } : null) : null
    if (!facts) continue
    // Two identical messages in one block share a hash; each takes its own event.
    const event = sentByHash.get(m.hash)?.shift() ?? null
    const id = named?.has(m.hash) ? m.hash : facts.topic ?? m.hash
    out.push(sendFact({ runtime, block, chain, id, facts, hash: m.hash, event, broughtBy: processed.get(facts.topic ?? m.hash) ?? processed.get(m.hash) ?? null, destChain: HYDRATION, finalized, via: direct ? null : `polkadot:${m.recipient}` }))
  }
  return out
}

interface SendFact {
  runtime: Runtime; block: SubstrateBlock; chain: string; id: string; facts: MessageFacts; hash: string
  event: DecodedEvent | null; destChain: string; finalized: boolean
  /** Set when the message was passed on rather than started here: the chain it came from, '' when unknown. */
  broughtBy: string | null
  /** The chain the message goes through first, when that is not its destination. */
  via: string | null
}

function sendFact(s: SendFact): Observation {
  const { block, facts, event } = s
  const hop = s.broughtBy != null
  const index = event?.extrinsicIndex ?? null
  const sent = palletSentIn(block.events, index, facts.topic, s.hash)
  const extrinsic = index == null ? null : block.extrinsics[index] ?? null
  const signer = extrinsic ? signerOf(s.runtime, extrinsic) : null
  return observation({
    journeyId: s.id,
    stage: hop ? 'forwarded' : 'sent',
    chain: s.chain, protocol: 'xcm',
    originChain: s.broughtBy ?? s.chain, destChain: s.destChain,
    blockHeight: block.height, blockHash: block.hash, blockTimeMs: block.timeMs, eventIndex: event?.index ?? 0,
    // Hook-dispatched sends have no transaction; naming the block's inherent would be wrong.
    txHash: signer && extrinsic ? blake2AsHex(extrinsic, 256) : '',
    sender: hop ? '' : (sent ? accountOf(field(sent.args, 'origin')) : null) ?? facts.sender ?? (s.chain === BRIDGE_HUB ? null : signer) ?? '',
    recipient: facts.recipient ?? '',
    assets: facts.assets,
    detail: { messageHash: s.hash, ...(index == null ? {} : { extrinsicIndex: index }), ...(s.via ? { via: s.via } : {}) },
    finalized: s.finalized,
  })
}

// The pallet's own event for one message, which it names by topic or, on some runtimes, by
// hash. A send the chain dispatched itself has no extrinsic, so only that name identifies it.
const palletSentIn = (events: readonly DecodedEvent[], extrinsicIndex: number | null, topic: string | null, hash: string): DecodedEvent | null =>
  events.find(e => {
    if ((e.name !== 'PolkadotXcm.Sent' && e.name !== 'XcmPallet.Sent') || e.extrinsicIndex !== extrinsicIndex) return false
    const id = hex(field(e.args, 'messageId'))
    return id === hash || (topic ? id === topic : extrinsicIndex != null)
  }) ?? null

/** What Hydration sent out in one block, as facts, each naming where it finally delivers. */
export function hydrationSendFacts(runtime: Runtime, block: SubstrateBlock, messages: readonly OutboundMessage[], finalized: boolean): Observation[] {
  const processed = new Set(block.events.filter(e => e.name === 'MessageQueue.Processed').map(e => hex(field(e.args, 'id'))))
  return messages.flatMap(m => {
    const instructions = instructionsOf(m.message)
    const topic = topicOf(instructions)
    if (processed.has(topic ?? m.hash)) return []
    const event = block.events.find(e => e.name === 'XcmpQueue.XcmpMessageSent' && hex(field(e.args, 'messageHash')) === m.hash) ?? null
    const destChain = finalDestination(instructions, m.recipient)
    const firstHop = `polkadot:${m.recipient}`
    return [sendFact({
      runtime, block, chain: HYDRATION, id: topic ?? m.hash, hash: m.hash, event, broughtBy: null, finalized,
      facts: readMessage(m.message), destChain, via: destChain === firstHop ? null : firstHop,
    })]
  })
}

/**
 * The awaited messages this block processed: the receipt each journey is waiting for. A
 * runtime names a message by its topic or by its hash, so `awaited` maps either to the journey.
 */
export function receiptFacts(block: Pick<SubstrateBlock, 'height' | 'hash' | 'timeMs' | 'events'>, chain: string, awaited: ReadonlyMap<string, string>, finalized: boolean): Observation[] {
  const out: Observation[] = []
  for (const e of block.events) {
    if (e.name !== 'MessageQueue.Processed' && e.name !== 'MessageQueue.ProcessingFailed') continue
    const journeyId = awaited.get(hex(field(e.args, 'id')) ?? '')
    if (!journeyId) continue
    out.push(observation({
      journeyId, stage: 'received', chain, protocol: 'xcm',
      blockHeight: block.height, blockHash: block.hash, blockTimeMs: block.timeMs, eventIndex: e.index,
      ok: e.name === 'MessageQueue.Processed' && field(e.args, 'success') === true,
      finalized,
    }))
  }
  return out
}

/** Whether a block's undecoded events name any awaited message: the cheap test before a decode. */
export function namesAny(eventsHex: string | null, awaited: Iterable<string>): boolean {
  if (!eventsHex) return false
  for (const id of awaited) if (eventsHex.includes(id.slice(2))) return true
  return false
}

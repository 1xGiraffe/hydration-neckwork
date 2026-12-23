import type { Runtime } from '@subsquid/substrate-runtime'
import type { JourneyBook } from './book.js'
import { accountOf, junctionsOf, parachainOf } from './location.js'
import { RpcUnavailable, type RpcCall, type RpcPool } from './rpc.js'
import {
  hydrationSendFacts, namesAny, outboundFacts, readBlock, receiptFacts, SubstrateRuntimes, unpackXcmp,
  type OutboundMessage,
} from './substrate.js'
import { TentativeFacts } from './tentative.js'
import { HYDRATION, HYDRATION_PARA_ID, observation, type Observation } from './types.js'
import { readMessage } from './xcm.js'

export interface FollowerContext {
  book: JourneyBook
  emit: (facts: Observation[]) => void
  now: () => number
  log: (message: string) => void
  /** Checked between batches, so a long catch-up ends when the service is asked to. */
  stopped: () => boolean
}

export interface FollowerStatus { reader: string; height: number; head: number; headTimeMs: number }

interface HrmpOutbound { recipient: number; data: unknown }
interface SeenBlock { hash: string; events: string | null; facts: Observation[] }

/** Where a reader goes on: at its cursor, at the head on its very first start, or a bounded stretch back. */
export function resumeAt(cursor: number, finalized: number, maxCatchUp: number, name: string, ctx: Pick<FollowerContext, 'log'>): number {
  if (!cursor) return Math.max(0, finalized - 1)
  if (finalized - cursor <= maxCatchUp) return cursor
  ctx.log(`${name}: ${finalized - cursor} blocks behind, resuming ${maxCatchUp} back; run the backfill for the rest`)
  return finalized - maxCatchUp
}

/** Blocks asked for in one batch: enough to catch up quickly, small enough for a public node. */
const BATCH = 25

export async function blockHashes(rpc: RpcPool, from: number, to: number): Promise<string[]> {
  return rpc.batch<string>(Array.from({ length: to - from + 1 }, (_, i): RpcCall => ['chain_getBlockHash', [from + i]]))
}

/**
 * Blocks whose content cannot be read. A bad answer passes, so a block is tried a few
 * times; one that keeps failing is this reader's own limit, and the chain goes on without
 * it instead of standing still at it.
 */
export class UnreadableBlocks {
  private readonly tries = new Map<string, number>()
  private readonly log: (message: string) => void
  constructor(log: (message: string) => void) { this.log = log }

  /** Null for a block given up on. An unreachable chain is never a reason to give up. */
  async read<T>(chain: string, height: number, hash: string, read: () => Promise<T>): Promise<T | null> {
    try { return await read() } catch (error) {
      if (error instanceof RpcUnavailable) throw error
      const tries = (this.tries.get(hash) ?? 0) + 1
      this.tries.set(hash, tries)
      if (this.tries.size > 1_000) this.tries.delete(this.tries.keys().next().value!)
      if (tries < 3) throw error
      if (tries === 3) this.log(`${chain}: block ${height} cannot be read, going on without it: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }
}

/** One parachain's reader: what it sent toward Hydration, and which awaited messages it processed. */
export class SubstrateFollower {
  readonly chain: string
  readonly runtimes: SubstrateRuntimes
  private readonly rpc: RpcPool
  private readonly ctx: FollowerContext
  private readonly tentative = new TentativeFacts(20)
  private readonly seen = new Map<number, SeenBlock>()
  private readonly unreadable: UnreadableBlocks
  private readonly maxCatchUp: number
  private keys: { outbound: string; events: string } | null = null
  private cursor: number
  status: FollowerStatus

  constructor(o: { chain: string; rpc: RpcPool; ctx: FollowerContext; cursor: number; maxCatchUp: number }) {
    this.chain = o.chain
    this.rpc = o.rpc
    this.ctx = o.ctx
    this.cursor = o.cursor
    this.maxCatchUp = o.maxCatchUp
    this.unreadable = new UnreadableBlocks(o.ctx.log)
    this.runtimes = new SubstrateRuntimes(o.rpc)
    this.status = { reader: o.chain, height: o.cursor, head: 0, headTimeMs: 0 }
  }

  async tick(): Promise<void> {
    const [header, finalizedHash] = await this.rpc.batch<unknown>([['chain_getHeader', []], ['chain_getFinalizedHead', []]])
    const head = Number.parseInt((header as { number: string }).number, 16)
    const finalized = Number.parseInt((await this.rpc.call<{ number: string }>('chain_getHeader', [finalizedHash])).number, 16)
    if (!this.keys) {
      const runtime = await this.runtimes.at(finalizedHash as string)
      this.keys = { outbound: runtime.encodeStorageKey('ParachainSystem.HrmpOutboundMessages'), events: runtime.encodeStorageKey('System.Events') }
    }
    this.cursor = resumeAt(this.cursor, finalized, this.maxCatchUp, this.chain, this.ctx)
    // The newest blocks first: a restart that is catching up still shows what is happening now.
    await this.readUnfinalized(Math.max(finalized + 1, head - BATCH + 1), head)
    await this.readFinalized(finalized)
    this.status = { reader: this.chain, height: this.cursor, head, headTimeMs: this.ctx.now() }
  }

  private async readUnfinalized(from: number, to: number): Promise<void> {
    if (to < from) return
    const hashes = await blockHashes(this.rpc, from, to)
    const wanted = hashes.flatMap((hash, i) => hash && this.seen.get(from + i)?.hash !== hash ? [{ height: from + i, hash }] : [])
    for (const [height, block] of await this.scan(wanted, false)) {
      this.seen.set(height, block)
      this.write(block.facts)
    }
  }

  private async readFinalized(finalized: number): Promise<void> {
    while (this.cursor < finalized && !this.ctx.stopped()) {
      const from = this.cursor + 1
      const to = Math.min(finalized, from + BATCH - 1)
      const hashes = await blockHashes(this.rpc, from, to)
      const wanted: { height: number; hash: string }[] = []
      for (const [i, hash] of hashes.entries()) {
        const height = from + i
        const known = this.seen.get(height)
        const awaited = this.ctx.book.awaitedOn(this.chain)
        // Already read at this very hash, and nothing awaited since then is in it.
        if (known?.hash === hash && (!awaited.size || (known.events != null && !this.newlyNamed(known, awaited)))) {
          this.write(known.facts.map(f => ({ ...f, finalized: true })))
        } else {
          wanted.push({ height, hash })
        }
      }
      for (const [, block] of await this.scan(wanted, true)) this.write(block.facts)
      for (const height of this.seen.keys()) if (height <= to) this.seen.delete(height)
      this.cursor = to
      this.write(this.tentative.settle(to), true)
    }
  }

  private newlyNamed(known: SeenBlock, awaited: ReadonlyMap<string, string>): boolean {
    const stated = new Set(known.facts.filter(f => f.stage === 'received').map(f => f.journeyId))
    return namesAny(known.events, [...awaited].filter(([, journeyId]) => !stated.has(journeyId)).map(([name]) => name))
  }

  private async scan(blocks: readonly { height: number; hash: string }[], finalized: boolean): Promise<Map<number, SeenBlock>> {
    const out = new Map<number, SeenBlock>()
    if (!blocks.length || !this.keys) return out
    const awaited = this.ctx.book.awaitedOn(this.chain)
    const keys = this.keys
    const sends = await this.rpc.batch<string | null>(blocks.map((b): RpcCall => ['state_getStorage', [keys.outbound, b.hash]]))
    const events = awaited.size
      ? await this.rpc.batch<string | null>(blocks.map((b): RpcCall => ['state_getStorage', [keys.events, b.hash]]))
      : blocks.map(() => null)
    for (const [i, b] of blocks.entries()) {
      const sent = sends[i] && sends[i] !== '0x00'
      const received = namesAny(events[i], awaited.keys())
      const facts = !sent && !received ? [] : await this.unreadable.read(this.chain, b.height, b.hash, async () => {
        const runtime = await this.runtimes.at(b.hash)
        const messages = sent ? this.messagesOfInterest(runtime, sends[i]!) : []
        if (!messages.length && !received) return []
        const block = await readBlock(this.rpc, runtime, b.height, b.hash)
        return [
          ...(this.chain === HYDRATION ? hydrationSendFacts(runtime, block, messages, finalized) : outboundFacts(runtime, block, this.chain, messages, finalized)),
          ...(received ? receiptFacts(block, this.chain, awaited, finalized) : []),
        ]
      }) ?? []
      out.set(b.height, { hash: b.hash, events: events[i], facts })
    }
    return out
  }

  private messagesOfInterest(runtime: Runtime, storage: string): OutboundMessage[] {
    const outbound = runtime.decodeStorageValue('ParachainSystem.HrmpOutboundMessages', storage) as HrmpOutbound[]
    // Hydration's own sends all count; another chain's only when they can lead here:
    // straight to Hydration, or through AssetHub.
    return outbound
      .filter(m => this.chain === HYDRATION || m.recipient === HYDRATION_PARA_ID || (m.recipient === 1000 && this.chain !== 'polkadot:1000'))
      .flatMap(m => unpackXcmp(runtime, m.data, m.recipient))
  }

  private write(facts: Observation[], settled = false): void {
    const fresh = settled ? facts : this.tentative.accept(facts)
    if (!fresh.length) return
    this.ctx.book.note(fresh)
    this.ctx.emit(fresh)
  }
}

interface HrmpInbound { sentAt: number; data: unknown }
interface SentEvent { destination: unknown; origin: unknown; message: unknown; messageId?: string }

/**
 * The relay chain's reader: its own transfers to Hydration, and the channel contents it
 * holds until Hydration takes them. A channel message carries its topic, assets and
 * beneficiary; who sent it and in which transaction only the sibling itself knows. So
 * these facts are second-hand ('relay'): they are all there is for a sibling without an
 * endpoint, and the fallback for one whose endpoint is down.
 */
export class RelayFollower {
  readonly chain = 'polkadot:0'
  private readonly rpc: RpcPool
  private readonly ctx: FollowerContext
  private readonly runtimes: SubstrateRuntimes
  private readonly maxCatchUp: number
  private cursor: number
  private keys: { queue: string; channels: { sender: number; key: string }[]; readAtMs: number } | null = null
  private queueHead: string | null = null
  private readonly unreadable: UnreadableBlocks
  status: FollowerStatus

  constructor(o: { rpc: RpcPool; ctx: FollowerContext; cursor: number; maxCatchUp: number }) {
    this.rpc = o.rpc
    this.ctx = o.ctx
    this.cursor = o.cursor
    this.maxCatchUp = o.maxCatchUp
    this.unreadable = new UnreadableBlocks(o.ctx.log)
    this.runtimes = new SubstrateRuntimes(o.rpc)
    this.status = { reader: this.chain, height: o.cursor, head: 0, headTimeMs: 0 }
  }

  // Finalized blocks only: the relay finalizes within seconds, and its channel queue is
  // the second reader for these chains, not the first.
  async tick(): Promise<void> {
    const hash = await this.rpc.call<string>('chain_getFinalizedHead')
    const finalized = Number.parseInt((await this.rpc.call<{ number: string }>('chain_getHeader', [hash])).number, 16)
    if (!this.keys || this.ctx.now() - this.keys.readAtMs > 3_600_000) await this.loadKeys(await this.runtimes.at(hash), hash)
    this.cursor = resumeAt(this.cursor, finalized, this.maxCatchUp, this.chain, this.ctx)
    // A downward message shows as a change of the queue's head, so the first block read
    // after a start needs the head before it.
    this.queueHead ??= await this.rpc.call<string | null>('state_getStorage', [this.keys!.queue, (await blockHashes(this.rpc, this.cursor, this.cursor))[0]])
    while (this.cursor < finalized && !this.ctx.stopped()) {
      const from = this.cursor + 1
      const to = Math.min(finalized, from + BATCH - 1)
      const hashes = await blockHashes(this.rpc, from, to)
      const keys = this.keys!
      const all = [keys.queue, ...keys.channels.map(c => c.key)]
      const states = await this.rpc.batch<{ changes: [string, string | null][] }[]>(hashes.map((h): RpcCall => ['state_queryStorageAt', [all, h]]))
      // One block at a time: a failed read goes on from the block it failed at.
      for (const [i, state] of states.entries()) {
        const values = new Map(state[0]?.changes ?? [])
        await this.unreadable.read(this.chain, from + i, hashes[i], () => this.readState(from + i, hashes[i], values))
        this.queueHead = values.get(keys.queue) ?? this.queueHead
        this.cursor = from + i
      }
    }
    this.status = { reader: this.chain, height: this.cursor, head: finalized, headTimeMs: this.ctx.now() }
  }

  private async loadKeys(runtime: Runtime, hash: string): Promise<void> {
    const index = await this.rpc.call<string | null>('state_getStorage', [runtime.encodeStorageKey('Hrmp.HrmpIngressChannelsIndex', HYDRATION_PARA_ID), hash])
    const senders = (runtime.decodeStorageValue('Hrmp.HrmpIngressChannelsIndex', index) as number[] | undefined) ?? []
    this.keys = {
      queue: runtime.encodeStorageKey('Dmp.DownwardMessageQueueHeads', HYDRATION_PARA_ID),
      channels: senders.map(sender => ({
        sender, key: runtime.encodeStorageKey('Hrmp.HrmpChannelContents', { sender, recipient: HYDRATION_PARA_ID }),
      })),
      readAtMs: this.ctx.now(),
    }
  }

  private async readState(height: number, hash: string, state: Map<string, string | null>): Promise<void> {
    const keys = this.keys!
    const queueHead = state.get(keys.queue) ?? null
    const moved = this.queueHead != null && queueHead != null && queueHead !== this.queueHead
    const contents = keys.channels.flatMap(({ sender, key }) => {
      const raw = state.get(key)
      return raw && raw !== '0x00' ? [{ sender, raw }] : []
    })
    if (!moved && !contents.length) return
    const runtime = await this.runtimes.at(hash)
    const facts: Observation[] = []
    if (moved) facts.push(...await downwardSends(this.rpc, runtime, height, hash))
    for (const { sender, raw } of contents) {
      const entries = runtime.decodeStorageValue('Hrmp.HrmpChannelContents', raw) as HrmpInbound[]
      // The contents repeat until Hydration takes them; each is read in the block it arrived.
      const arrived = entries.filter(e => Number(e.sentAt) === height)
      if (!arrived.length) continue
      const now = await this.rpc.call<string>('state_getStorage', [runtime.encodeStorageKey('Timestamp.Now'), hash])
      const timeMs = Number(runtime.decodeStorageValue('Timestamp.Now', now))
      for (const message of arrived.flatMap(e => unpackXcmp(runtime, e.data, HYDRATION_PARA_ID))) {
        const read = readMessage(message.message)
        const chain = `polkadot:${sender}`
        facts.push(observation({
          journeyId: read.topic ?? message.hash, stage: 'sent', chain, sub: 'relay', protocol: 'xcm',
          originChain: chain, destChain: HYDRATION, blockTimeMs: timeMs,
          sender: read.sender ?? '', recipient: read.recipient ?? '', assets: read.assets,
          detail: { messageHash: message.hash, relayBlock: height }, finalized: true,
        }))
      }
    }
    if (!facts.length) return
    this.ctx.book.note(facts)
    this.ctx.emit(facts)
  }
}

/**
 * The relay chain's sends to Hydration in one block, each named by its pallet's event. One
 * whose origin is a parachain is that chain's transfer, passed on by a program it sent here.
 */
export async function downwardSends(rpc: RpcPool, runtime: Runtime, height: number, hash: string): Promise<Observation[]> {
  const chain = 'polkadot:0'
  const block = await readBlock(rpc, runtime, height, hash)
  return block.events.flatMap(e => {
    if (e.name !== 'XcmPallet.Sent') return []
    const args = e.args as SentEvent
    const first = junctionsOf(args.destination)[0]
    if (first?.__kind !== 'Parachain' || Number(first.value) !== HYDRATION_PARA_ID || !args.messageId) return []
    const read = readMessage({ value: args.message })
    const para = parachainOf(args.origin)
    return [observation({
      journeyId: args.messageId.toLowerCase(), stage: para == null ? 'sent' : 'forwarded', chain, protocol: 'xcm',
      originChain: para == null ? chain : `polkadot:${para}`, destChain: HYDRATION, blockHeight: height, blockHash: hash, blockTimeMs: block.timeMs,
      eventIndex: e.index, sender: (para == null ? accountOf(args.origin) : null) ?? '', recipient: read.recipient ?? '', assets: read.assets,
      detail: e.extrinsicIndex == null ? {} : { extrinsicIndex: e.extrinsicIndex }, finalized: true,
    })]
  })
}

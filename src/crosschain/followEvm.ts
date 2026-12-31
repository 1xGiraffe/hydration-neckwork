import { junctionsOf, locationKey, parentsOf } from './location.js'
import {
  decodeSnowbridgeV2, nttReceiptFacts, SNOWBRIDGE_GATEWAY, snowbridgeReceiptFacts, snowbridgeV1Facts, TOPIC,
  WORMHOLE_CORE, wormholeFacts, ZEC_GATEWAY, type EvmLog, type LogContext,
} from './evm.js'
import { resumeAt, type FollowerContext, type FollowerStatus } from './followSubstrate.js'
import { RpcLagging, type RpcCall, type RpcPool } from './rpc.js'
import { helperCaller, type SendReceipt } from './sendHelpers.js'
import { TentativeFacts } from './tentative.js'
import type { Transceivers } from './transceivers.js'
import { factKey, HYDRATION, observation, wormholeIdOf, type Observation } from './types.js'
import { instructionsOf, readOnwardMessage } from './xcm.js'

/**
 * What reading Snowbridge needs from the Polkadot side; absent where no endpoint serves it.
 * Both answer null for "not decodable" and throw when the read itself failed, so a failed
 * read is retried by the next tick instead of losing a transfer.
 */
export interface SnowbridgeResolver {
  /** Decodes a program written for AssetHub with AssetHub's own current types. */
  decodeAssetHubXcm: (bytes: string) => Promise<unknown>
  /** The location of a Polkadot-native token from its bridge id. */
  foreignToken: (tokenId: string) => Promise<string | null>
}

const LIVE_TOPICS = Object.values(TOPIC)
const hexOf = (n: number): string => '0x' + n.toString(16)
// Faster than any followed chain makes blocks, with room for endpoints that disagree a little.
const FASTEST_BLOCK_MS = 50
const HEAD_LEAP = 5_000
/** How long an endpoint is asked for a receipt it does not have. */
const UNNAMED_FOR_MS = 86_400_000

/** One EVM chain's reader: the bridge contracts' logs, newest blocks first, then finality. */
export class EvmFollower {
  readonly chain: string
  private readonly rpc: RpcPool
  private readonly ctx: FollowerContext
  private readonly transceivers: Transceivers
  private readonly wormholeId: number | null
  private readonly snowbridge: SnowbridgeResolver | null
  private readonly range: number
  private readonly maxCatchUp: number
  private readonly tentative = new TentativeFacts(0)
  private readonly blockTimes = new Map<string, number>()
  /** Transfers shown before it is known who called the helper that made them, and those callers by transaction. */
  private readonly unnamed = new Map<string, Observation>()
  private readonly callers = new Map<string, string>()
  private cursor: number
  private lastHead = 0
  private lastHeadAtMs = 0
  private finalized = 0
  status: FollowerStatus

  constructor(o: {
    chain: string; rpc: RpcPool; ctx: FollowerContext; cursor: number
    /** Blocks one eth_getLogs may span on this chain's endpoints. */
    range: number
    maxCatchUp: number
    transceivers: Transceivers
    snowbridge?: SnowbridgeResolver | null
  }) {
    this.chain = o.chain
    this.rpc = o.rpc
    this.ctx = o.ctx
    this.cursor = o.cursor
    this.range = o.range
    this.maxCatchUp = o.maxCatchUp
    this.wormholeId = wormholeIdOf(o.chain)
    this.snowbridge = o.snowbridge ?? null
    this.transceivers = o.transceivers
    this.status = { reader: this.readerName, height: o.cursor, head: 0, headTimeMs: 0 }
  }

  // Hydration is read twice, as a parachain and as an EVM chain; each keeps its own cursor.
  get readerName(): string { return this.chain === HYDRATION ? `${HYDRATION}:evm` : this.chain }

  private get addresses(): string[] {
    const core = WORMHOLE_CORE[this.chain]
    return [
      ...(core ? [core] : []), ...(this.wormholeId ? this.transceivers.addresses(this.wormholeId) : []),
      ...(this.chain === 'ethereum:1' ? [SNOWBRIDGE_GATEWAY] : []), ...(this.chain === HYDRATION ? [ZEC_GATEWAY] : []),
    ]
  }

  async tick(): Promise<void> {
    if (!this.addresses.length) return
    const [latest, final] = await this.rpc.batch<{ number: string } | null>([
      ['eth_getBlockByNumber', ['latest', false]], ['eth_getBlockByNumber', ['finalized', false]],
    ])
    if (!latest) throw new Error('no latest block')
    const head = Number(BigInt(latest.number))
    // One wrong answer about the head would move the cursor past blocks nobody read.
    const at = this.ctx.now()
    if (this.lastHead && head - this.lastHead > HEAD_LEAP + (at - this.lastHeadAtMs) / FASTEST_BLOCK_MS) throw new Error(`implausible head ${head} after ${this.lastHead}`)
    // A chain that finalizes at once can answer a finalized height past the head just read.
    // Endpoints also disagree on it by days; finality never moves back, so the furthest holds.
    this.finalized = Math.min(head, Math.max(this.finalized, final ? Number(BigInt(final.number)) : head))
    const finalized = this.finalized
    this.cursor = resumeAt(this.cursor, finalized, this.maxCatchUp, this.readerName, this.ctx)

    // The tip, with a small overlap so a short reorg is re-read; deeper ones are caught by
    // the finalized pass, which restates or withdraws every tentative fact. The first read
    // covers everything not yet final, which on a rollup can be hours of blocks.
    const tipFrom = Math.max(finalized + 1, this.lastHead ? this.lastHead - 3 : 0)
    if (tipFrom <= head) this.write(await this.read(tipFrom, head, false))
    this.lastHead = head
    this.lastHeadAtMs = at

    while (this.cursor < finalized && !this.ctx.stopped()) {
      const to = Math.min(finalized, this.cursor + this.range)
      this.write(await this.read(this.cursor + 1, to, true))
      this.cursor = to
      this.write(await this.confirmDropped(this.tentative.settle(to)), true)
      this.status = { reader: this.readerName, height: to, head, headTimeMs: this.ctx.now() }
    }
    this.status = { reader: this.readerName, height: this.cursor, head, headTimeMs: this.ctx.now() }
    await this.nameCallers()
  }

  /** Every fact in a block range, read in spans the endpoints accept. */
  async read(from: number, to: number, finalized: boolean, topics: readonly string[] = LIVE_TOPICS): Promise<Observation[]> {
    const out: Observation[] = []
    for (let at = from; at <= to; at += this.range) {
      const end = Math.min(to, at + this.range - 1)
      const query: RpcCall = ['eth_getLogs', [{ address: this.addresses, topics: [topics], fromBlock: hexOf(at), toBlock: hexOf(end) }]]
      // A node behind the range answers it empty rather than refusing. The newest blocks are
      // read again once final; a final range is read once, so its reader must have it all.
      const [logs] = await this.rpc.batch<unknown>(finalized ? [query, ['eth_blockNumber', []]] : [query], ([, known]) => {
        if (finalized && Number(BigInt(known as string)) < end) throw new RpcLagging(`the endpoint is behind block ${end}`)
      })
      out.push(...await this.facts((logs as EvmLog[]).filter(l => !l.removed), finalized))
    }
    return out
  }

  private async facts(logs: readonly EvmLog[], finalized: boolean): Promise<Observation[]> {
    if (!logs.length) return []
    const ctx = (): LogContext => ({ chain: this.chain, timeMs: 0, finalized })
    const facts = [
      ...(this.wormholeId ? wormholeFacts(logs, this.wormholeId, ctx, this.transceivers.on(this.wormholeId)) : []),
      ...nttReceiptFacts(logs, ctx, this.chain !== HYDRATION),
      ...snowbridgeReceiptFacts(logs, ctx, null),
      ...snowbridgeV1Facts(logs, ctx),
      ...await this.snowbridgeV2(logs, finalized),
    ]
    if (!facts.length) return []
    await this.fillTimes(facts)
    await this.fillSenders(facts)
    return Promise.all(facts.map(f => this.nameForeignTokens({ ...f, blockTimeMs: this.blockTimes.get(f.blockHash) ?? 0 })))
  }

  private async snowbridgeV2(logs: readonly EvmLog[], finalized: boolean): Promise<Observation[]> {
    const out: Observation[] = []
    for (const log of logs) {
      if (log.topics[0] !== TOPIC.snowbridgeV2Out) continue
      const message = decodeSnowbridgeV2(log.data)
      if (!message || !this.snowbridge) continue
      const program = instructionsOf(await this.snowbridge.decodeAssetHubXcm(message.xcm))
      const onward = readOnwardMessage(program, 1000)
      if (!onward?.topic) continue
      out.push(observation({
        journeyId: onward.topic, stage: 'sent', chain: this.chain, protocol: 'snowbridge',
        originChain: this.chain, destChain: HYDRATION,
        blockHeight: Number(BigInt(log.blockNumber)), blockHash: log.blockHash, blockTimeMs: 0,
        eventIndex: Number(BigInt(log.logIndex)), txHash: log.transactionHash.toLowerCase(),
        sender: message.origin, recipient: onward.recipient ?? '', assets: message.assets,
        detail: { version: 2, nonce: message.nonce }, finalized,
      }))
    }
    return out
  }

  private async fillTimes(facts: readonly Observation[]): Promise<void> {
    const missing = [...new Set(facts.map(f => f.blockHash))].filter(h => !this.blockTimes.has(h))
    const blocks = await this.rpc.batch<{ timestamp: string } | null>(missing.map((h): RpcCall => ['eth_getBlockByHash', [h, false]]))
    for (const [i, hash] of missing.entries()) {
      const block = blocks[i]
      if (!block) throw new Error(`${this.chain}: block of a read log is unknown to the endpoint`)
      this.blockTimes.set(hash, Number(BigInt(block.timestamp)) * 1000)
    }
    while (this.blockTimes.size > 2_000) this.blockTimes.delete(this.blockTimes.keys().next().value!)
  }

  // The contract that called the bridge is often a router; the person is the transaction's signer.
  private async fillSenders(facts: readonly Observation[]): Promise<void> {
    const wanted = facts.filter(f => f.stage === 'sent' && (f.protocol === 'snowbridge' || f.protocol === 'basejump'))
    const txs = await this.rpc.batch<{ from: string } | null>(wanted.map((f): RpcCall => ['eth_getTransactionByHash', [f.txHash]]))
    for (const [i, f] of wanted.entries()) if (txs[i]?.from) f.sender = txs[i]!.from.toLowerCase()
  }

  private async nameForeignTokens(fact: Observation): Promise<Observation> {
    if (!fact.assets.some(a => a.id.startsWith('snowbridge:'))) return fact
    const assets = await Promise.all(fact.assets.map(async a => {
      if (!a.id.startsWith('snowbridge:')) return a
      const id = await this.snowbridge?.foreignToken(a.id.slice('snowbridge:'.length))
      return id ? { ...a, id } : a
    }))
    return { ...fact, assets }
  }

  // An endpoint that lags its own finalized height answers an empty range, which must not
  // withdraw a transfer: the transaction itself decides.
  private async confirmDropped(facts: readonly Observation[]): Promise<Observation[]> {
    const receipts = await this.rpc.batch<{ blockHash: string; blockNumber: string } | null>(facts.map((f): RpcCall => ['eth_getTransactionReceipt', [f.txHash]]))
    return facts.map((f, i) => {
      const receipt = receipts[i]
      return receipt ? { ...f, dropped: false, finalized: true, blockHash: receipt.blockHash, blockHeight: Number(BigInt(receipt.blockNumber)) } : f
    })
  }

  // The transfer is on its way to the page already; a read that fails here holds nothing up
  // and is made again by the next tick.
  private async nameCallers(): Promise<void> {
    const now = this.ctx.now()
    for (const [key, f] of this.unnamed) if (now - f.blockTimeMs > UNNAMED_FOR_MS) this.unnamed.delete(key)
    const waiting = [...this.unnamed.values()].slice(0, 20)
    if (!waiting.length) return
    const receipts = await this.rpc.batch<SendReceipt | null>(waiting.map((f): RpcCall => ['eth_getTransactionReceipt', [f.txHash]])).catch(() => [])
    const named = waiting.filter((f, i) => {
      const receipt = receipts[i]
      if (!receipt) return false
      const caller = helperCaller(receipt, String(f.detail.helper))
      if (caller) this.callers.set(f.txHash, caller)
      else this.unnamed.delete(factKey(f))
      return caller !== ''
    })
    while (this.callers.size > 2_000) this.callers.delete(this.callers.keys().next().value!)
    this.write(named, true)
  }

  private write(facts: Observation[], settled = false): void {
    const fresh = (settled ? facts : this.tentative.accept(facts)).map(f => f.detail.helper && !f.sender ? { ...f, sender: this.callers.get(f.txHash) ?? '' } : f)
    if (!fresh.length) return
    for (const f of fresh) {
      if (f.detail.helper && !f.sender && !f.dropped) this.unnamed.set(factKey(f), f)
      else this.unnamed.delete(factKey(f))
    }
    this.ctx.book.note(fresh)
    this.ctx.emit(fresh)
  }
}

/** A location BridgeHub states from the outside (`1/GlobalConsensus(Polkadot)/…`), as Hydration names it. */
export function fromBridgeLocation(location: unknown): string | null {
  const [network, first, ...rest] = junctionsOf(location)
  if (parentsOf(location) !== 1 || network?.__kind !== 'GlobalConsensus') return null
  const named = (parents: number, junctions: typeof rest): string =>
    locationKey({ parents, interior: { __kind: `X${junctions.length}`, value: junctions } })
  if (!first) return '1'
  return first.__kind === 'Parachain' && Number(first.value) === 2034 ? named(0, rest) : named(1, [first, ...rest])
}

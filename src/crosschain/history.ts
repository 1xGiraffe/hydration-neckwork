import type { RpcCall, RpcPool } from './rpc.js'
import { blockHashes, downwardSends } from './followSubstrate.js'
import { namesAny, outboundFacts, readBlock, receiptFacts, SubstrateRuntimes, unpackUpward, unpackXcmp } from './substrate.js'
import { HYDRATION_PARA_ID, type Observation } from './types.js'
import { instructionsOf, topicOf } from './xcm.js'

// Reading one Substrate chain's past for named messages: the blocks around the moment a
// message must have been sent or received, and nothing else.

export interface TimeWindow { fromMs: number; toMs: number }

/** Overlapping windows joined, so a burst of transfers reads its blocks once. */
export function mergeWindows(windows: readonly TimeWindow[]): TimeWindow[] {
  const sorted = [...windows].sort((a, b) => a.fromMs - b.fromMs)
  const out: TimeWindow[] = []
  for (const w of sorted) {
    const last = out.at(-1)
    if (last && w.fromMs <= last.toMs) last.toMs = Math.max(last.toMs, w.toMs)
    else out.push({ ...w })
  }
  return out
}

/** How far before the asked time a found block may lie. */
export const CLOCK_TOLERANCE_MS = 15_000

/** Finds block heights by time, remembering what it read: neighbouring lookups cost one read or none. */
export class BlockClock {
  private readonly samples: { height: number; timeMs: number }[] = []
  private readonly timeAt: (height: number) => Promise<number>
  private readonly toleranceMs: number
  constructor(timeAt: (height: number) => Promise<number>, toleranceMs = CLOCK_TOLERANCE_MS) { this.timeAt = timeAt; this.toleranceMs = toleranceMs }

  async sample(height: number): Promise<number> {
    const timeMs = await this.timeAt(height)
    const at = this.samples.findIndex(s => s.height >= height)
    if (at < 0) this.samples.push({ height, timeMs })
    else if (this.samples[at].height !== height) this.samples.splice(at, 0, { height, timeMs })
    return timeMs
  }

  /** The newest height known to be at or before `timeMs`, within the tolerance. */
  async heightAt(timeMs: number): Promise<number> {
    for (let i = 0; i < 40; i++) {
      const above = this.samples.findIndex(s => s.timeMs > timeMs)
      if (above === 0) return this.samples[0].height
      const lo = above < 0 ? this.samples.at(-1)! : this.samples[above - 1]
      if (above < 0 || timeMs - lo.timeMs <= this.toleranceMs) return lo.height
      const hi = this.samples[above]
      if (hi.height - lo.height <= 1) return lo.height
      const share = (timeMs - lo.timeMs) / (hi.timeMs - lo.timeMs)
      const guess = Math.floor(lo.height + share * (hi.height - lo.height))
      // Block times drift over a chain's life, so interpolation alone can creep: alternate
      // with halving, which always converges.
      const next = i % 3 === 2 ? Math.floor((lo.height + hi.height) / 2) : guess
      await this.sample(Math.min(hi.height - 1, Math.max(lo.height + 1, next)))
    }
    throw new Error('block time search did not converge')
  }
}

class NoBlockTime extends Error {}

export class ChainHistory {
  readonly chain: string
  private readonly rpc: RpcPool
  private readonly runtimes: SubstrateRuntimes
  private clock: BlockClock | null = null
  private keys: { outbound: string; upward: string; events: string; now: string } | null = null

  constructor(chain: string, rpc: RpcPool, runtimes = new SubstrateRuntimes(rpc)) { this.chain = chain; this.rpc = rpc; this.runtimes = runtimes }

  private async ready(): Promise<{ clock: BlockClock; keys: NonNullable<ChainHistory['keys']> }> {
    if (!this.clock || !this.keys) {
      const hash = await this.rpc.call<string>('chain_getFinalizedHead')
      const head = Number.parseInt((await this.rpc.call<{ number: string }>('chain_getHeader', [hash])).number, 16)
      const runtime = await this.runtimes.at(hash)
      const keys = {
        outbound: this.chain === 'polkadot:0' ? '' : runtime.encodeStorageKey('ParachainSystem.HrmpOutboundMessages'),
        upward: this.chain === 'polkadot:0' ? '' : runtime.encodeStorageKey('ParachainSystem.UpwardMessages'),
        events: runtime.encodeStorageKey('System.Events'), now: runtime.encodeStorageKey('Timestamp.Now'),
      }
      const timeAt = async (height: number): Promise<number> => {
        const [at] = await blockHashes(this.rpc, height, height)
        const raw = await this.rpc.call<string | null>('state_getStorage', [keys.now, at])
        if (!raw) throw new NoBlockTime(`${this.chain}: block ${height} states no time`)
        // Timestamp.Now is a little-endian u64 of milliseconds in every runtime.
        return Number(Buffer.from(raw.slice(2), 'hex').readBigUInt64LE(0))
      }
      const clock = new BlockClock(timeAt)
      await clock.sample(head)
      // The oldest block that states its time: a chain's first ones can predate the pallet,
      // and a pruned node holds none of them.
      for (const height of [1, Math.floor(head / 8), Math.floor(head / 2), head - 500_000, head - 10_000, head - 200]) {
        if (height < 1) continue
        try { await clock.sample(height); break } catch (error) { if (!(error instanceof NoBlockTime)) throw error }
      }
      this.keys = keys
      this.clock = clock
    }
    return { clock: this.clock, keys: this.keys }
  }

  private async *blocks(windows: readonly TimeWindow[], batch: number): AsyncGenerator<{ height: number; hash: string }[]> {
    const { clock } = await this.ready()
    for (const w of windows) {
      const from = Math.max(1, await clock.heightAt(w.fromMs))
      // The clock answers with a block up to its tolerance early, and a relay hop takes less than that.
      const to = await clock.heightAt(w.toMs + CLOCK_TOLERANCE_MS) + 1
      for (let at = from; at <= to; at += batch) {
        const hashes = await blockHashes(this.rpc, at, Math.min(to, at + batch - 1))
        yield hashes.flatMap((hash, i) => hash ? [{ height: at + i, hash }] : [])
      }
    }
  }

  /** The sends of the named messages (topic, or message hash when a message set none). */
  async sends(ids: ReadonlySet<string>, windows: readonly TimeWindow[]): Promise<Observation[]> {
    if (this.chain === 'polkadot:0') return this.relaySends(ids, windows)
    const { keys } = await this.ready()
    const out: Observation[] = []
    for await (const blocks of this.blocks(windows, 25)) {
      const raw = await this.rpc.batch<string | null>(blocks.map((b): RpcCall => ['state_getStorage', [keys.outbound, b.hash]]))
      for (const [i, b] of blocks.entries()) {
        if (!raw[i] || raw[i] === '0x00') continue
        const runtime = await this.runtimes.at(b.hash)
        const outbound = runtime.decodeStorageValue('ParachainSystem.HrmpOutboundMessages', raw[i]) as { recipient: number; data: unknown }[]
        const messages = outbound.filter(m => m.recipient === HYDRATION_PARA_ID).flatMap(m => unpackXcmp(runtime, m.data, m.recipient))
        if (!messages.length) continue
        const facts = outboundFacts(runtime, await readBlock(this.rpc, runtime, b.height, b.hash), this.chain, messages, true)
        out.push(...facts.filter(f => ids.has(f.journeyId)))
      }
    }
    return out
  }

  /** The sends of messages another chain passed on under these ids, to whichever chain that was. */
  async onwardSends(ids: ReadonlySet<string>, windows: readonly TimeWindow[]): Promise<Observation[]> {
    if (this.chain === 'polkadot:0') return this.relaySends(ids, windows)
    const { keys } = await this.ready()
    const out: Observation[] = []
    for await (const blocks of this.blocks(windows, 12)) {
      const raw = await this.rpc.batch<string | null>(blocks.flatMap((b): RpcCall[] => [keys.outbound, keys.upward].map(key => ['state_getStorage', [key, b.hash]])))
      for (const [i, b] of blocks.entries()) {
        const [sideways, upward] = [raw[2 * i], raw[2 * i + 1]].map(v => v && v !== '0x00' ? v : null)
        if (!sideways && !upward) continue
        const runtime = await this.runtimes.at(b.hash)
        const outbound = sideways ? runtime.decodeStorageValue('ParachainSystem.HrmpOutboundMessages', sideways) as { recipient: number; data: unknown }[] : []
        const messages = [...outbound.flatMap(m => unpackXcmp(runtime, m.data, m.recipient)), ...(upward ? unpackUpward(runtime, upward) : [])]
          .filter(m => ids.has(m.hash) || ids.has(topicOf(instructionsOf(m.message)) ?? ''))
        if (!messages.length) continue
        out.push(...outboundFacts(runtime, await readBlock(this.rpc, runtime, b.height, b.hash), this.chain, messages, true, ids))
      }
    }
    return out
  }

  // The relay chain queues its messages itself; the queue's head changes in the block that sent one.
  private async relaySends(ids: ReadonlySet<string>, windows: readonly TimeWindow[]): Promise<Observation[]> {
    const out: Observation[] = []
    let head: { height: number; value: string | null } | null = null
    for await (const blocks of this.blocks(windows, 25)) {
      if (!blocks.length) continue
      const key = (await this.runtimes.at(blocks[0].hash)).encodeStorageKey('Dmp.DownwardMessageQueueHeads', HYDRATION_PARA_ID)
      const raw = await this.rpc.batch<string | null>(blocks.map((b): RpcCall => ['state_getStorage', [key, b.hash]]))
      for (const [i, b] of blocks.entries()) {
        const before: { height: number; value: string | null } | null = head
        head = { height: b.height, value: raw[i] }
        // A window's first block has nothing to compare with, so it is read.
        if (!raw[i] || (before?.height === b.height - 1 && before.value === raw[i])) continue
        out.push(...(await downwardSends(this.rpc, await this.runtimes.at(b.hash), b.height, b.hash)).filter(f => ids.has(f.journeyId)))
      }
    }
    return out
  }

  /** Where the named messages were processed. */
  async receipts(awaited: ReadonlyMap<string, string>, windows: readonly TimeWindow[]): Promise<Observation[]> {
    const { keys } = await this.ready()
    const out: Observation[] = []
    for await (const blocks of this.blocks(windows, 10)) {
      const events = await this.rpc.batch<string | null>(blocks.map((b): RpcCall => ['state_getStorage', [keys.events, b.hash]]))
      for (const [i, b] of blocks.entries()) {
        if (!namesAny(events[i], awaited.keys())) continue
        out.push(...receiptFacts(await readBlock(this.rpc, await this.runtimes.at(b.hash), b.height, b.hash), this.chain, awaited, true))
      }
    }
    return out
  }
}

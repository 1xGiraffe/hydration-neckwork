import type { ClickHouseClient } from '../db/client.js'
import { factKey, observationVersion, type JourneyAsset, type Observation, type Stage } from './types.js'
import type { FollowerStatus } from './followSubstrate.js'
import { sendHelpers } from './sendHelpers.js'
import type { Guardian } from './wormholescan.js'

const time = (ms: number): string => new Date(ms).toISOString().replace('T', ' ').replace('Z', '')

export function observationRow(o: Observation, observedAtMs: number): Record<string, unknown> {
  return {
    journey_id: o.journeyId, stage: o.stage, chain: o.chain, sub: o.sub, protocol: o.protocol,
    origin_chain: o.originChain, dest_chain: o.destChain,
    block_height: o.blockHeight, block_hash: o.blockHash, block_time: time(o.blockTimeMs), event_index: o.eventIndex,
    tx_hash: o.txHash, sender: o.sender, recipient: o.recipient,
    assets: JSON.stringify(o.assets), ok: o.ok ? 1 : 0, detail: JSON.stringify(o.detail),
    finalized: o.finalized ? 1 : 0, dropped: o.dropped ? 1 : 0,
    version: observationVersion(o.finalized, observedAtMs), observed_at: time(observedAtMs),
  }
}

interface StoredRow {
  journey_id: string; stage: Stage; chain: string; sub: string; protocol: Observation['protocol']
  origin_chain: string; dest_chain: string; block_height: string | number; block_hash: string; t: string | number
  event_index: number; tx_hash: string; sender: string; recipient: string; assets: string; ok: number
  detail: string; finalized: number; dropped: number
}

const fromRow = (r: StoredRow): Observation => ({
  journeyId: r.journey_id, stage: r.stage, chain: r.chain, sub: r.sub, protocol: r.protocol,
  originChain: r.origin_chain, destChain: r.dest_chain, blockHeight: Number(r.block_height), blockHash: r.block_hash,
  blockTimeMs: Number(r.t), eventIndex: r.event_index, txHash: r.tx_hash, sender: r.sender, recipient: r.recipient,
  assets: JSON.parse(r.assets) as JourneyAsset[], ok: r.ok === 1, detail: JSON.parse(r.detail) as Record<string, unknown>,
  finalized: r.finalized === 1, dropped: r.dropped === 1,
})

// What the server says of rows it cannot store, as opposed to a server that cannot be written to.
const REFUSED = /^(CANNOT_PARSE|CANNOT_CONVERT|ILLEGAL_|INCORRECT_DATA|TYPE_MISMATCH|VALUE_IS_OUT|ARGUMENT_OUT|DECIMAL_OVERFLOW|TOO_LARGE_STRING)/
const refused = (error: unknown): boolean => REFUSED.test(String((error as { type?: unknown } | null)?.type ?? ''))
/** Further ahead than any chain's clock runs: a time that would hold a transfer at the top of every list. */
const FUTURE_MS = 10 * 60_000
const BATCH = 5_000

/** Facts already written this run, so a poll that re-reads a page writes only what changed. */
const REMEMBERED = 50_000

export class CrosschainStore {
  private readonly client: ClickHouseClient
  private readonly now: () => number
  private readonly log: (message: string) => void
  private readonly written = new Map<string, string>()
  private queue: Observation[] = []
  private flushing: Promise<void> = Promise.resolve()

  constructor(client: ClickHouseClient, now: () => number = Date.now, log: (message: string) => void = () => {}) {
    this.client = client
    this.now = now
    this.log = log
  }

  readonly add = (facts: readonly Observation[]): void => {
    for (const f of facts) {
      const key = factKey(f)
      const content = JSON.stringify(f)
      if (this.written.get(key) === content) continue
      this.written.delete(key)
      this.written.set(key, content)
      if (this.written.size > REMEMBERED) this.written.delete(this.written.keys().next().value!)
      // A time that is none, or lies ahead, is a source's mistake and not a fact to keep.
      if (f.blockTimeMs >= 0 && f.blockTimeMs <= this.now() + FUTURE_MS) this.queue.push(f)
      else this.log(`left out ${f.stage} of ${f.journeyId.slice(0, 100)}: impossible time`)
    }
  }

  /** Writes everything queued so far. What a failed insert held stays queued, for the next flush. */
  flush(): Promise<void> {
    const run = async (): Promise<void> => {
      while (this.queue.length) {
        const batch = this.queue.slice(0, BATCH)
        // One fact queued twice gets one version for both rows, so only its last reading goes.
        await this.write([...new Map(batch.map(o => [`${factKey(o)}|${o.finalized}`, o])).values()])
        // Facts may have been queued behind these meanwhile; none before them.
        this.queue.splice(0, batch.length)
      }
    }
    // One insert at a time; whoever asks waits until the facts it queued itself are written.
    this.flushing = this.flushing.then(run, run)
    return this.flushing
  }

  // A row the server cannot store must not keep the others out: the batch is halved down
  // to that row, which is named and left out.
  private async write(batch: readonly Observation[]): Promise<void> {
    const observedAt = this.now()
    try {
      await this.client.insert({ table: 'price_data.crosschain_observations', values: batch.map(o => observationRow(o, observedAt)), format: 'JSONEachRow' })
    } catch (error) {
      if (!refused(error)) throw error
      if (batch.length === 1) { this.log(`left out ${batch[0].stage} of ${batch[0].journeyId.slice(0, 100)}: the store refuses it`); return }
      const half = batch.length >> 1
      await this.write(batch.slice(0, half))
      await this.write(batch.slice(half))
    }
  }

  async cursors(): Promise<Map<string, number>> {
    const res = await this.client.query({ query: 'SELECT reader, height FROM price_data.crosschain_cursors FINAL', format: 'JSONEachRow' })
    return new Map((await res.json<{ reader: string; height: string | number }>()).map(r => [r.reader, Number(r.height)]))
  }

  async saveCursors(statuses: readonly (FollowerStatus & { error: string })[]): Promise<void> {
    if (!statuses.length) return
    await this.client.insert({
      table: 'price_data.crosschain_cursors', format: 'JSONEachRow',
      values: statuses.map(s => ({ reader: s.reader, height: s.height, head: s.head, head_time: time(s.headTimeMs), error: s.error.slice(0, 200), updated_at: time(this.now()) })),
    })
  }

  /** Every fact of the journeys sent in the last `days`. */
  async recentJourneys(days: number): Promise<Observation[]> {
    const res = await this.client.query({
      query: `SELECT journey_id, stage, chain, sub, protocol, origin_chain, dest_chain, block_height, block_hash,
                     toUnixTimestamp64Milli(block_time) AS t, event_index, tx_hash, sender, recipient, assets, ok, detail, finalized, dropped
              FROM price_data.crosschain_observations FINAL
              WHERE journey_id IN (SELECT journey_id FROM price_data.crosschain_observations_recent WHERE stage = 'sent' AND block_time > now64(3) - toIntervalDay({days:UInt32}))`,
      query_params: { days }, format: 'JSONEachRow',
      clickhouse_settings: { max_threads: 2, max_memory_usage: '1000000000' },
    })
    return (await res.json<StoredRow>()).map(fromRow)
  }

  /** The sends whose sender is still the helper contract that made them, or nobody. */
  async sendsByHelper(): Promise<Observation[]> {
    const helpers = sendHelpers()
    const res = await this.client.query({
      query: `SELECT journey_id, stage, chain, sub, protocol, origin_chain, dest_chain, block_height, block_hash,
                     toUnixTimestamp64Milli(block_time) AS t, event_index, tx_hash, sender, recipient, assets, ok, detail, finalized, dropped
              FROM price_data.crosschain_observations FINAL
              WHERE stage = 'sent' AND dropped = 0 AND protocol = 'wormhole'
                AND ((chain, sender) IN (SELECT tupleElement(h, 1), tupleElement(h, 2) FROM (SELECT arrayJoin(arrayZip({chains:Array(String)}, {addresses:Array(String)})) AS h))
                  OR (sender = '' AND JSONExtractString(detail, 'helper') != ''))
              ORDER BY block_time DESC, journey_id, sub`,
      query_params: { chains: helpers.map(h => h.chain), addresses: helpers.map(h => h.address) }, format: 'JSONEachRow',
      clickhouse_settings: { max_threads: 2, max_memory_usage: '1000000000' },
    })
    return (await res.json<StoredRow>()).map(fromRow)
  }

  /**
   * The transceivers of every route, by Wormhole chain id: the peers Hydration's own
   * transceivers registered or have received from, and those transceivers themselves (73).
   */
  async knownTransceivers(): Promise<Map<number, string[]>> {
    const res = await this.client.query({
      // ReceivedMessage(digest, chain, emitter, sequence) and WormholePeerSet(chain, peer).
      query: `WITH topic0 = '0xf6fc529540981400dc64edf649eb5e2e0eb5812a27f8c81bac2c1d317e71a5f0' AS received
              SELECT DISTINCT toUInt32(reinterpretAsUInt16(reverse(unhex(substring(data, if(received, 127, 63), 4))))) AS chain,
                     substring(data, if(received, 131, 67), 64) AS emitter
              FROM price_data.wormhole_ntt_logs
              WHERE topic0 IN ('0xf6fc529540981400dc64edf649eb5e2e0eb5812a27f8c81bac2c1d317e71a5f0', '0xa559263ee060c7a2560843b3a064ff0376c9753ae3e2449b595a3b615d326466')
              UNION DISTINCT
              SELECT toUInt32(73) AS chain, concat(repeat('0', 24), substring(contract_address, 3)) AS emitter
              FROM price_data.wormhole_ntt_logs
              WHERE topic0 IN ('0xf6fc529540981400dc64edf649eb5e2e0eb5812a27f8c81bac2c1d317e71a5f0', '0xa559263ee060c7a2560843b3a064ff0376c9753ae3e2449b595a3b615d326466')`,
      format: 'JSONEachRow',
    })
    const out = new Map<number, string[]>()
    for (const r of await res.json<{ chain: number; emitter: string }>()) out.set(Number(r.chain), [...(out.get(Number(r.chain)) ?? []), r.emitter.toLowerCase()])
    return out
  }

  async saveGuardians(guardians: readonly Guardian[]): Promise<void> {
    if (!guardians.length) return
    await this.client.insert({
      table: 'price_data.wormhole_guardians', format: 'JSONEachRow',
      values: guardians.map(g => ({ set_index: g.setIndex, guardian_index: g.index, address: g.address, name: g.name, updated_at: time(this.now()) })),
    })
  }
}

import type { ClickHouseClient } from '../db/client.js'
import { JourneyBook } from './book.js'
import { evmSettings, type RpcUrls } from './config.js'
import { TOPIC } from './evm.js'
import { EvmFollower } from './followEvm.js'
import { ChainHistory, mergeWindows, type TimeWindow } from './history.js'
import { retiredRelayFacts } from './retiredRelay.js'
import { CrosschainStore } from './store.js'
import { Transceivers } from './transceivers.js'
import type { Observation } from './types.js'
import { createPools, snowbridgeResolver } from './watch.js'
import { LISTED_BY_EMITTER, messageFacts, operationFacts, Wormholescan } from './wormholescan.js'

export type BackfillName = 'wormhole' | 'snowbridge' | 'receipts' | 'relay' | 'xcm'

export interface BackfillOptions {
  client: ClickHouseClient; urls: RpcUrls; hydrationUrl: string; wormholescanUrl: string
  log: (message: string) => void; signal: AbortSignal; dryRun: boolean
  fromBlock: number; toBlock: number; since: string; until: string; chain: string
  /** The least time between two requests to one chain, for an endpoint that throttles. */
  paceMs: number
}

export async function runBackfill(name: BackfillName, o: BackfillOptions): Promise<void> {
  const store = new CrosschainStore(o.client, Date.now, o.log)
  let written = 0
  const save = async (facts: Observation[]): Promise<void> => {
    written += facts.length
    if (o.dryRun || !facts.length) return
    store.add(facts)
    await store.flush()
  }
  if (name === 'wormhole') await wormhole(o, store, save)
  else if (name === 'snowbridge') await snowbridge(o, save)
  else if (name === 'receipts') await receipts(o, store, save)
  else if (name === 'relay') await relay(o, save)
  else await xcm(o, save)
  o.log(`backfill ${name}: ${written} facts${o.dryRun ? ' (dry run, nothing written)' : ''}`)
}

type Save = (facts: Observation[]) => Promise<void>

// Wormholescan answers at most seven days at a time, and an undated query silently means
// the last seven. Hydration joined Wormhole in July 2026.
const WORMHOLE_WINDOW_MS = 7 * 86_400_000
const WORMHOLE_FROM = '2026-07-01'

export function dateWindows(fromMs: number, toMs: number, spanMs: number): { from: string; to: string }[] {
  const out: { from: string; to: string }[] = []
  for (let end = toMs; end > fromMs; end -= spanMs) {
    out.push({ from: new Date(Math.max(fromMs, end - spanMs)).toISOString(), to: new Date(end).toISOString() })
  }
  return out
}

async function wormhole(o: BackfillOptions, store: CrosschainStore, save: Save): Promise<void> {
  if (!o.wormholescanUrl) throw new Error('WORMHOLE_SCAN_URL is not set')
  const scan = new Wormholescan(o.wormholescanUrl)
  const from = Date.parse(`${o.since || WORMHOLE_FROM}T00:00:00Z`)
  const to = o.until ? Date.parse(`${o.until}T00:00:00Z`) : Date.now()
  const transceivers = new Transceivers(await store.knownTransceivers())
  for (const side of ['sourceChain=73', 'targetChain=73']) {
    let read = 0
    for (const window of dateWindows(from, to, WORMHOLE_WINDOW_MS)) {
      for (let page = 0; !o.signal.aborted; page++) {
        const operations = await retry(() => scan.operations(`${side}&page=${page}&pageSize=100&from=${window.from}&to=${window.to}`))
        read += operations.length
        await save(operations.flatMap(op => operationFacts(op, transceivers)))
        if (operations.length < 100) break
      }
    }
    o.log(`${side}: ${read} operations`)
  }
  for (const chain of LISTED_BY_EMITTER) for (const emitter of transceivers.on(chain)) {
    let read = 0
    for (let page = 0; !o.signal.aborted; page++) {
      const messages = await retry(() => scan.messagesOf(chain, emitter, page, 100))
      read += messages.length
      await save(messages.flatMap(m => messageFacts(m, transceivers)))
      if (messages.length < 100) break
    }
    o.log(`${chain}/${emitter}: ${read} messages`)
  }
}

async function relay(o: BackfillOptions, save: Save): Promise<void> {
  const base = createPools(o.urls, o.hydrationUrl).get('ethereum:8453')
  if (!o.wormholescanUrl || !base) throw new Error('needs WORMHOLE_SCAN_URL and an ethereum:8453 endpoint')
  await save(await retiredRelayFacts(o.client, new Wormholescan(o.wormholescanUrl), base, o.log))
}

// Snowbridge first carried a transfer toward Hydration in mid 2024.
const SNOWBRIDGE_FROM = 20_000_000

async function snowbridge(o: BackfillOptions, save: Save): Promise<void> {
  const pools = createPools(o.urls, o.hydrationUrl)
  const rpc = pools.get('ethereum:1')
  if (!rpc) throw new Error('CROSSCHAIN_RPC_URLS names no ethereum:1 endpoint')
  const { range } = evmSettings('ethereum:1')
  const reader = new EvmFollower({
    chain: 'ethereum:1', rpc, cursor: 0, range, maxCatchUp: 0, transceivers: new Transceivers(), snowbridge: snowbridgeResolver(pools),
    ctx: { book: new JourneyBook(), emit: () => {}, now: Date.now, log: o.log, stopped: () => o.signal.aborted },
  })
  const head = Number(BigInt((await rpc.call<{ number: string }>('eth_getBlockByNumber', ['finalized', false])).number))
  const to = o.toBlock || head
  const topics = [TOPIC.snowbridgeV1Out, TOPIC.snowbridgeV2Out, TOPIC.snowbridgeV1In, TOPIC.snowbridgeV2In]
  // Newest first, so what people look at is complete long before the sweep is.
  let done = 0
  for (let end = to; end >= (o.fromBlock || SNOWBRIDGE_FROM) && !o.signal.aborted; end -= range * 4) {
    const start = Math.max(o.fromBlock || SNOWBRIDGE_FROM, end - range * 4 + 1)
    await save(await retry(() => reader.read(start, end, true, topics)))
    if (++done % 100 === 0) o.log(`ethereum:1: down to block ${start}`)
  }
}

// Wormholescan learns of a redemption only when its own indexer follows the chain, which
// leaves most of Ethereum's and Robinhood's unknown; the receiving contracts log every one.
// The spans are what each chain's public endpoint answers for one narrow filter.
const RECEIPT_CHAINS: Readonly<Record<string, { from: number; span: number }>> = {
  'ethereum:1': { from: 25_600_000, span: 1_500 },
  'ethereum:4663': { from: 15_000_000, span: 100_000 },
  'ethereum:8453': { from: 67_000_000, span: 10_000 },
}

async function receipts(o: BackfillOptions, store: CrosschainStore, save: Save): Promise<void> {
  const pools = createPools(o.urls, o.hydrationUrl)
  const transceivers = new Transceivers(await store.knownTransceivers())
  for (const [chain, { from, span }] of Object.entries(RECEIPT_CHAINS)) {
    const rpc = pools.get(chain)
    if (o.chain ? o.chain !== chain : chain === 'ethereum:8453') continue
    if (!rpc) { o.log(`${chain}: no endpoint`); continue }
    const reader = new EvmFollower({
      chain, rpc, cursor: 0, range: span, maxCatchUp: 0, snowbridge: null,
      transceivers,
      ctx: { book: new JourneyBook(), emit: () => {}, now: Date.now, log: o.log, stopped: () => o.signal.aborted },
    })
    const head = Number(BigInt((await rpc.call<{ number: string }>('eth_getBlockByNumber', ['finalized', false])).number))
    let found = 0
    for (let end = o.toBlock || head; end >= (o.fromBlock || from) && !o.signal.aborted; end -= span) {
      const facts = await retry(() => reader.read(Math.max(o.fromBlock || from, end - span + 1), end, true, [TOPIC.nttReceived]))
      found += facts.length
      await save(facts)
    }
    o.log(`${chain}: ${found} redemptions`)
  }
}

// What the relay chain's own programs withdraw from and refund to: the account is their sender.
const RELAY_ACCOUNT = `0x506172656e74${'0'.repeat(52)}`

interface Arrival { message_id: string; chain: string; t: number | string }

async function xcm(o: BackfillOptions, save: Save): Promise<void> {
  const pools = createPools(o.urls, o.hydrationUrl, o.paceMs)
  const day = (v: string, fallback: string): string => /^\d{4}-\d\d-\d\d$/.test(v) ? v : fallback
  const res = await o.client.query({
    query: `SELECT message_id, concat('polkadot:', toString(ifNull(any(from_parachain_id), 0))) AS chain, toUnixTimestamp(min(block_timestamp)) AS t
            FROM price_data.xcm_arrivals
            WHERE message_id != '' AND (from_parachain_id IS NOT NULL OR from_chain = 'Polkadot') AND account != {relay:String}
              AND block_timestamp >= toDateTime({since:String}) AND block_timestamp < toDateTime({until:String})
              AND message_id NOT IN (SELECT journey_id FROM price_data.crosschain_observations FINAL WHERE stage = 'sent' AND dropped = 0 AND sender != '')
              AND message_id NOT IN (SELECT message_id FROM price_data.xcm_journey_sources WHERE from_hex != '' AND origin_tx != '')
            GROUP BY message_id ORDER BY t DESC`,
    query_params: { relay: RELAY_ACCOUNT, since: `${day(o.since, '2025-08-01')} 00:00:00`, until: `${day(o.until, '2100-01-01')} 00:00:00` },
    format: 'JSONEachRow', clickhouse_settings: { max_threads: 3, max_memory_usage: '2000000000' },
  })
  const byChain = new Map<string, Arrival[]>()
  for (const a of await res.json<Arrival>()) {
    if (o.chain && a.chain !== o.chain) continue
    byChain.set(a.chain, [...(byChain.get(a.chain) ?? []), a])
  }
  const histories = new Map<string, ChainHistory>()
  await search(o, pools, histories, byChain, save, (history, ids, windows) => history.sends(ids, windows))
  // What a chain only passed on began at the one that gave it the message, or further back.
  for (let hop = 0; hop < 3 && !o.dryRun && !o.signal.aborted; hop++) {
    const passedOn = await passedOnWithoutStart(o, day)
    if (!await search(o, pools, histories, passedOn, save, (history, ids, windows) => history.onwardSends(ids, windows))) break
  }
}

async function passedOnWithoutStart(o: BackfillOptions, day: (v: string, fallback: string) => string): Promise<Map<string, Arrival[]>> {
  const res = await o.client.query({
    query: `SELECT journey_id AS message_id, argMin(origin_chain, (block_time, origin_chain = '')) AS chain, intDiv(toUnixTimestamp64Milli(min(block_time)), 1000) + 1 AS t
            FROM price_data.crosschain_observations FINAL
            WHERE protocol = 'xcm' AND dropped = 0 AND stage IN ('sent', 'forwarded')
              AND block_time >= toDateTime({since:String}) AND block_time < toDateTime({until:String})
            GROUP BY journey_id HAVING countIf(stage = 'sent') = 0 AND chain NOT IN ('', 'polkadot:2034') ORDER BY t DESC`,
    query_params: { since: `${day(o.since, '2025-08-01')} 00:00:00`, until: `${day(o.until, '2100-01-01')} 00:00:00` },
    format: 'JSONEachRow', clickhouse_settings: { max_threads: 3, max_memory_usage: '2000000000' },
  })
  const byChain = new Map<string, Arrival[]>()
  for (const a of await res.json<Arrival>()) byChain.set(a.chain, [...(byChain.get(a.chain) ?? []), a])
  return byChain
}

type Reads = (history: ChainHistory, ids: ReadonlySet<string>, windows: readonly TimeWindow[]) => Promise<Observation[]>

/** Looks for each message on the chain it came from, and returns how many were found. */
async function search(o: BackfillOptions, pools: ReturnType<typeof createPools>, histories: Map<string, ChainHistory>, byChain: ReadonlyMap<string, Arrival[]>, save: Save, read: Reads): Promise<number> {
  const counts = await Promise.all([...byChain].map(async ([chain, arrivals]) => {
    const rpc = pools.get(chain)
    if (!rpc) { o.log(`${chain}: ${arrivals.length} arrivals without a sender, no endpoint`); return 0 }
    let found = 0
    try {
      const history = histories.get(chain) ?? new ChainHistory(chain, rpc)
      histories.set(chain, history)
      for (let at = 0; at < arrivals.length && !o.signal.aborted; at += 50) {
        const batch = arrivals.slice(at, at + 50)
        // A message is processed within a few blocks of its send; the minute and a half
        // before that holds it, except on a congested day.
        const windows = mergeWindows(batch.map(a => ({ fromMs: Number(a.t) * 1000 - 90_000, toMs: Number(a.t) * 1000 })))
        const facts = await retry(() => read(history, new Set(batch.map(a => a.message_id)), windows))
        found += new Set(facts.map(f => f.journeyId)).size
        await save(facts)
        if (at % 500 === 0) o.log(`${chain}: ${at + batch.length}/${arrivals.length} arrivals, ${found} sends found`)
      }
      o.log(`${chain}: done, ${found} of ${arrivals.length} sends found`)
    } catch (error) {
      // One chain's endpoint is no reason to stop the others.
      o.log(`${chain}: stopped: ${error instanceof Error ? error.message : String(error)}`)
    }
    return found
  }))
  return counts.reduce((a, b) => a + b, 0)
}

// Waits 2 s, then twice as long each time up to a minute: a throttled endpoint counts by the minute.
async function retry<T>(run: () => Promise<T>, attempts = 8): Promise<T> {
  for (let i = 1; ; i++) {
    try { return await run() } catch (error) {
      if (i >= attempts) throw error
      await new Promise(resolve => setTimeout(resolve, Math.min(60_000, 1_000 * 2 ** i)))
    }
  }
}

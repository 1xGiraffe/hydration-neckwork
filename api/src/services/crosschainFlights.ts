// Cross-chain journeys as the explorer shows them: a transfer under way as an activity
// row, one journey's whole timeline, and the hand-over to the row Hydration's own index
// builds once the transfer is here. Requests read the in-memory snapshot and ClickHouse;
// the snapshot is kept by crosschainJourneys.ts.

import type { ClickHouseClient } from '../db/client.ts'
import {
  HYDRATION_CHAIN, journeyBridge, journeyStatus, journeySummary, journeysFor, journeysUnderWay, startJourneysUnderWay, vaaUrl,
  type Journey, type JourneyAsset, type JourneyPoint, type JourneySummary,
} from './crosschainJourneys.ts'
import { cachedFound } from './cache.ts'
import { contractSends, type ContractSend } from './contractSends.ts'
import {
  accountRef, activityRowMatchesFilters, applyNearOrigin, asset, decodeNttReceivedMessage, ensurePrices, externalChainRef, farAccountRef, fastRelayIndex,
  getBlockActivity, getExtrinsic, getExtrinsicActivity, h160AccountId, indexedRawHead, nttJourneyMessageId, nttManagers, originTxExplorerUrl,
  resolveRelatedAccounts, tagMembers, usdValue, type AccountRef, type ActivityRow, type AssetRef, type OnwardLeg, type PriceInfo, type ValueListFilters,
} from './explorerService.ts'
import { nearAccountOfHash, nearSendDestination, type NearSendDestination } from './nearBridge.ts'
import { rescaleAmount } from './wormholeNtt.ts'
import { xcmJourneySourcesFor, type XcmJourneySource } from './xcmJourneyService.ts'
import { locationKey, xcmAssetCandidate } from './xcmLocation.ts'

const REFRESH_MS = 5 * 60_000
const RETRY_MS = 30_000

let client: ClickHouseClient
export function startCrosschainFlights(c: ClickHouseClient): void {
  client = c
  const refresh = (): void => {
    Promise.all([refreshAssetIds(), refreshRoutes()]).then(() => REFRESH_MS, error => {
      console.error('[crosschain] asset and route refresh failed:', error instanceof Error ? error.message : error)
      return RETRY_MS
    }).then(ms => { setTimeout(refresh, ms).unref() })
  }
  refresh()
  startJourneysUnderWay({ head: indexedRawHead, arrived: arrivedJourneys })
}

// ─────────────────────── assets ───────────────────────

// What a message calls an asset → the asset's id here: the registry's own location for
// an XCM transfer, the token's manager contract for a Wormhole one. Kept in memory; both
// change a few times a month.
let assetIds: ReadonlyMap<string, number> = new Map()

export function assetIdsByLocation(rows: readonly { assetId?: unknown; location?: unknown }[]): Map<string, number> {
  const ids = new Map<string, number>()
  const located = new Map<number, string>()
  for (const row of rows) {
    if (row.assetId == null || !row.location) continue
    const id = Number(row.assetId)
    // An asset has one location: a later one takes the earlier one's place.
    const old = located.get(id)
    if (old != null && ids.get(old) === id) ids.delete(old)
    const key = locationKey(row.location)
    located.set(id, key)
    ids.set(key, id)
  }
  return ids
}

// The registry's history is read once; after that only the blocks since, with a stretch
// read again for rows written late.
const REREAD_BLOCKS = 1_000
const registered = new Map<string, { assetId?: unknown; location?: unknown }>()
let registeredTo = 0

async function refreshAssetIds(): Promise<void> {
  const head = await indexedRawHead()
  const res = await client.query({
    query: `SELECT concat(toString(block_height), ':', toString(event_index)) AS at, args_json FROM price_data.raw_events
            WHERE block_height > {from:UInt32} AND event_name IN ('AssetRegistry.LocationSet', 'AssetRegistry.Registered') AND position(args_json, '"location"') > 0
            ORDER BY block_height, event_index`,
    query_params: { from: registeredTo }, format: 'JSONEachRow', clickhouse_settings: { max_threads: 2 },
  })
  for (const r of await res.json<{ at: string; args_json: string }>()) registered.set(r.at, JSON.parse(r.args_json) as { assetId?: unknown; location?: unknown })
  registeredTo = Math.max(registeredTo, head - REREAD_BLOCKS)
  const next = assetIdsByLocation([...registered.values()])
  for (const m of await nttManagers()) next.set(`ntt:${m.manager.toLowerCase()}`, m.assetId)
  assetIds = next
}

// The contracts whose Wormhole messages move an asset here or away, as `chain/emitter`: the
// peers Hydration's transceivers registered or received from, those transceivers
// themselves (73), and the relay contracts whose fast messages were paid out. The guardians
// sign any contract's message, so a transfer is believed for who published it, never for
// how it is shaped. Null until the first read.
let routes: ReadonlySet<string> | null = null
// The Wormhole Relay's contract on Base while it delivered through Moonbeam, which left no
// message of its own in Hydration's logs (src/crosschain/retiredRelay.ts records them).
const RETIRED_RELAY_ROUTE = '30/000000000000000000000000f5b9334e44f800382cb47fc19669401d694e529b'
async function refreshRoutes(): Promise<void> {
  const res = await client.query({
    // ReceivedMessage(digest, chain, emitter, sequence) and WormholePeerSet(chain, peer).
    query: `WITH topic0 = '0xf6fc529540981400dc64edf649eb5e2e0eb5812a27f8c81bac2c1d317e71a5f0' AS received
            SELECT DISTINCT concat(toString(reinterpretAsUInt16(reverse(unhex(substring(data, if(received, 127, 63), 4))))), '/', lower(substring(data, if(received, 131, 67), 64))) AS route
            FROM price_data.wormhole_ntt_logs
            WHERE topic0 IN ('0xf6fc529540981400dc64edf649eb5e2e0eb5812a27f8c81bac2c1d317e71a5f0', '0xa559263ee060c7a2560843b3a064ff0376c9753ae3e2449b595a3b615d326466')
            UNION DISTINCT
            SELECT concat('73/', repeat('0', 24), substring(contract_address, 3)) AS route
            FROM price_data.wormhole_ntt_logs
            WHERE topic0 IN ('0xf6fc529540981400dc64edf649eb5e2e0eb5812a27f8c81bac2c1d317e71a5f0', '0xa559263ee060c7a2560843b3a064ff0376c9753ae3e2449b595a3b615d326466')`,
    format: 'JSONEachRow',
  })
  const next = new Set([RETIRED_RELAY_ROUTE, ...(await res.json<{ route: string }>()).map(r => r.route)])
  for (const d of (await fastRelayIndex()).deliveryOf.values()) if (d.vaaId) next.add(routeOf(d.vaaId))
  routes = next
}
const routeOf = (id: string): string => id.slice(0, id.lastIndexOf('/'))
/** Whether a journey's message came from a contract that can state a transfer; an XCM topic names none. */
export const isRouted = (id: string, known: ReadonlySet<string> | null = routes): boolean => !id.includes('/') || (known?.has(routeOf(id)) ?? false)

// The parachain an outbound message states its assets for: the first one it goes to.
function frameOf(j: Pick<Journey, 'dest' | 'via'>): number | null {
  if (j.dest === HYDRATION_CHAIN) return null
  const first = j.via ?? j.dest
  return first.startsWith('polkadot:') ? Number(first.slice(9)) : 1000
}

export function assetIdOf(a: JourneyAsset, j: Pick<Journey, 'dest' | 'via'>, ids: ReadonlyMap<string, number> = assetIds): number | null {
  const key = a.id.startsWith('ntt:') ? a.id : xcmAssetCandidate(a.id, frameOf(j))
  return typeof key === 'number' ? key : ids.get(key) ?? null
}

export interface JourneyAssetView { asset: AssetRef | null; id: string; amount: string; valueUsd: number | null }
function assetViews(j: Journey, prices: Map<number, PriceInfo>): JourneyAssetView[] {
  return j.assets.filter(a => /^\d+$/.test(a.amount)).map(a => {
    const id = assetIdOf(a, j)
    if (id == null) return { asset: null, id: a.id, amount: a.amount, valueUsd: null }
    const ref = asset(id)
    // Wormhole states an amount in the message's own trimmed precision.
    const amount = a.decimals == null ? a.amount : rescaleAmount(BigInt(a.amount), a.decimals, ref.decimals).toString()
    return { asset: ref, id: a.id, amount, valueUsd: usdValue(prices, id, amount, ref.decimals) }
  })
}

// ─────────────────────── rows ───────────────────────

const iso = (ms: number): string => new Date(ms).toISOString()
const RAW_ACCOUNT = /^0x([0-9a-f]{40}|[0-9a-f]{64})$/
const account32 = (raw: string): string => (raw.length === 42 ? h160AccountId(raw) : raw).toLowerCase()
// A parachain's sovereign account is the far chain itself settling with us, not a person
// a transfer goes to.
const isSovereign = (raw: string): boolean => /^0x(7369626c|70617261)[0-9a-f]{8}0{48}$/.test(raw)

/**
 * A journey under way as the activity it will be, or null when it is not one a feed
 * shows: a relay settlement (its delivery is the activity), traffic between the chains'
 * own accounts, or a transfer whose asset is not one of ours. `sentFor` names who a
 * contract's message was sent for.
 */
export function flightRow(j: Journey, prices: Map<number, PriceInfo>, nowMs = Date.now(), sentFor?: ContractSend): ActivityRow | null {
  if (!j.sent || j.settles || !RAW_ACCOUNT.test(j.recipient) || isSovereign(j.recipient)) return null
  const inbound = j.dest === HYDRATION_CHAIN
  const main = assetViews(j, prices).filter(a => a.asset && a.amount !== '0')
    .reduce<JourneyAssetView | null>((best, a) => !best || (a.valueUsd ?? -1) > (best.valueUsd ?? -1) ? a : best, null)
  if (!main?.asset) return null
  const far = inbound ? farOrigin(j) : externalChainRef(j.dest, j.recipient)
  if (!far) return null
  const here = inbound ? j.recipient : j.sender
  const row: ActivityRow = {
    // No block of ours holds it yet: height 0, like a transaction still in the pool, and
    // its identity is the journey's id.
    type: 'xcm', blockHeight: 0, eventIndex: null, extrinsicIndex: null, linkBlock: null, linkIndex: null,
    timestamp: iso(j.sent.atMs).slice(0, 19).replace('T', ' '),
    who: sentFor ? sentFor.who : RAW_ACCOUNT.test(here) ? accountRef(account32(here)) : null, to: null,
    asset: main.asset, assetIn: null, assetOut: null, amount: main.amount, amountIn: null, amountOut: null, valueUsd: main.valueUsd,
    assetRefs: [main.asset.assetId],
    xcmDir: inbound ? 'in' : 'out', bridge: journeyBridge(j), messageId: j.id, finalized: false,
    ...(inbound
      ? { fromChain: far.chain, fromParachainId: far.paraId, fromAccount: far.account, fromTxUrl: originTxExplorerUrl(j.origin, j.sent.txHash || null) }
      : { destChain: far.chain, destParachainId: far.paraId, destAccount: far.account }),
    ...(sentFor ? { onward: sentFor.onward } : {}),
    journey: journeySummary(j, journeyStatus(j, nowMs)),
  }
  applyNearOrigin(row)
  // NEAR's managers name the account in the transaction itself, read a moment later; until
  // then the message's hash of it is matched with the accounts already known.
  if (inbound && j.origin.startsWith('near:') && !row.fromAccount && row.fromChain === 'NEAR') row.fromAccount = nearHashRef(j.sender)
  if (!inbound && j.dest.startsWith('near:')) row.destAccount = nearRecipient(j)
  return row
}

// A NEAR transfer's message names its sender only by hash, and Wormholescan names the
// relayer that published it; the account comes from the NEAR managers' own events
// (applyNearOrigin) or not at all.
const farOrigin = (j: Journey): ReturnType<typeof externalChainRef> => j.origin.startsWith('near:')
  ? externalChainRef(j.origin, '')
  : externalChainRef(j.origin, j.sender, j.senderNative || undefined)

export interface FlightScope { accounts?: readonly string[]; assetId?: number }
function inScope(j: Journey, row: ActivityRow, scope: FlightScope): boolean {
  if (scope.assetId != null && row.asset?.assetId !== scope.assetId) return false
  if (!scope.accounts) return true
  const mine = new Set(scope.accounts.map(a => a.toLowerCase()))
  // Either end can be the viewed account: the same key holds it on both sides. So can the
  // person a contract sent it for.
  return [j.sender, j.recipient].some(raw => RAW_ACCOUNT.test(raw) && mine.has(account32(raw)))
    || (row.onward != null && row.who != null && mine.has(row.who.accountId.toLowerCase()))
}

/** What is under way right now, newest send first. */
export async function flightRows(scope: FlightScope = {}, limit = 50): Promise<ActivityRow[]> {
  const journeys = journeysUnderWay()
  if (!journeys.length) return []
  const [prices, sentFor] = await Promise.all([ensurePrices(), contractSends(client, journeys)])
  const out: ActivityRow[] = []
  for (const j of journeys) {
    const row = isRouted(j.id) ? flightRow(j, prices, Date.now(), sentFor.get(j.id)) : null
    if (row && inScope(j, row, scope)) out.push(row)
    if (out.length >= limit) break
  }
  return out
}
export async function accountFlightScope(address: string): Promise<FlightScope | null> {
  const resolved = await resolveRelatedAccounts(address)
  return resolved ? { accounts: resolved.related } : null
}
export function tagFlightScope(tagId: string): FlightScope | null {
  const members = tagMembers(tagId)
  return members ? { accounts: members } : null
}

/**
 * A live feed's first page with the inbound transfers under way in their place. That
 * place is the moment they were sent: a parachain's seconds-long transfer leads the page,
 * while one waiting out Ethereum's finality sinks with its time instead of holding the
 * top. A transfer older than the page's last row belongs to a page further down, and is
 * left to the cross-chain list. An outbound one is not added: its own row is here already.
 * They come on top of the page's own rows, all of which stay: the next page starts at the
 * row after them, so one pushed out here would be on no page.
 */
export function mergeFlights(page: readonly ActivityRow[], flights: readonly ActivityRow[], limit: number): ActivityRow[] {
  const have = new Set(page.flatMap(r => r.type === 'xcm' && r.messageId ? r.messageId : []))
  const adding = flights.filter(f => f.xcmDir === 'in' && !have.has(f.messageId!)).sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1))
  if (!adding.length) return [...page]
  const out: ActivityRow[] = []
  let next = 0
  for (const row of page) {
    while (next < adding.length && adding[next].timestamp >= row.timestamp.slice(0, 19)) out.push(adding[next++])
    out.push(row)
  }
  if (page.length < limit) out.push(...adding.slice(next))
  return out
}

export interface LivePageQuery { limit: number; offset: number; type: string; action?: string; filters: ValueListFilters; from?: string; to?: string; finalizedOnly?: boolean }
/**
 * Applied by the routes a person reads, never inside the feed service: the notification
 * evaluator and every other forward-only reader take the service's rows, which are final.
 */
export async function withFlights(
  page: ActivityRow[], q: LivePageQuery, scopeOf: () => FlightScope | null | Promise<FlightScope | null> = () => ({}),
): Promise<ActivityRow[]> {
  if (q.offset !== 0 || q.type !== 'all' || q.action || q.from || q.to || q.finalizedOnly || q.filters.minRevenue != null) return page
  if (!journeysUnderWay().length) return page
  const scope = await scopeOf()
  if (!scope) return page
  const flights = (await flightRows(scope)).filter(r => activityRowMatchesFilters(r, q.filters))
  return mergeFlights(page, flights, q.limit)
}

// ─────────────────────── arrival ───────────────────────

// Longer than the slowest route by XCM topic and by Wormhole message stays open
// (ROUTE_LIMIT_MS), at two seconds a block.
const TOPIC_LOOKBACK_BLOCKS = 100_000
const MESSAGE_LOOKBACK_BLOCKS = 700_000

/** Of these journeys, the ones already over by an index of ours rather than by a reader. */
async function arrivedJourneys(journeys: readonly Journey[]): Promise<ReadonlySet<string>> {
  const out = new Set<string>()
  if (!journeys.length) return out
  const head = await indexedRawHead()
  const inbound = journeys.filter(j => j.dest === HYDRATION_CHAIN)
  const topics = inbound.filter(j => !j.id.includes('/')).map(j => j.id)
  const messages = inbound.filter(j => j.id.includes('/'))
  const [arrivals, redeemed, relayed] = await Promise.all([
    topics.length ? arrivalBlocks(topics, head - TOPIC_LOOKBACK_BLOCKS) : new Map<string, number>(),
    messages.length ? redemptions(head - MESSAGE_LOOKBACK_BLOCKS) : new Map<string, RedemptionPlace>(),
    messages.some(j => j.protocol === 'basejump') ? fastRelayIndex() : null,
  ])
  for (const id of arrivals.keys()) out.add(id)
  const delivered = new Set([...relayed?.deliveryOf.values() ?? []].map(d => d.vaaId))
  for (const j of messages) if (redeemed.has(j.id) || delivered.has(j.id)) out.add(j.id)
  const payouts = nearPayouts(journeys)
  for (const { journey } of payouts) out.add(journey.id)
  await keepNearPayouts(payouts)
  return out
}

interface NearPayout { journey: Journey; payout: NonNullable<NearSendDestination['payout']> }
const nearPayouts = (journeys: readonly Journey[]): NearPayout[] => journeys.flatMap(journey => {
  const payout = nearDestination(journey)?.payout
  return payout ? [{ journey, payout }] : []
})

/** A NEAR payout as the receipt a chain's own reader would have written of it. */
export function nearReceiptRow({ journey: j, payout }: NearPayout, nowMs: number): Record<string, unknown> {
  const time = (ms: number): string => new Date(ms).toISOString().replace('T', ' ').replace('Z', '')
  return {
    journey_id: j.id, stage: 'received', chain: j.dest, sub: '', protocol: j.protocol, origin_chain: j.origin, dest_chain: j.dest,
    block_height: payout.height, block_hash: '', block_time: time(payout.atMs), event_index: 0, tx_hash: payout.txHash,
    sender: '', recipient: '', assets: '[]', ok: 1, detail: '{}', finalized: 1, dropped: 0,
    // A finalized fact's rank, as src/crosschain/types.ts gives it.
    version: 2 ** 43 + nowMs, observed_at: time(nowMs),
  }
}

// The watcher has no reader on NEAR, and what nearBridge.ts reads there lives in this
// process: a payout is stored like any other receipt, so that a restart, which takes
// minutes to read NEAR again, does not show a delivered transfer as under way.
async function keepNearPayouts(payouts: readonly NearPayout[]): Promise<void> {
  const fresh = payouts.filter(p => !p.journey.received)
  if (!fresh.length) return
  const now = Date.now()
  try {
    await client.insert({ table: 'price_data.crosschain_observations', values: fresh.map(p => nearReceiptRow(p, now)), format: 'JSONEachRow' })
  } catch (error) {
    // Still delivered for this process; the next pass finds it without a receipt and tries again.
    console.error('[crosschain] NEAR receipts not stored:', error instanceof Error ? error.message : error)
  }
}

// NEAR's receipts are read by nearBridge.ts, from the managers' own events there.
function nearDestination(j: Journey): NearSendDestination | null {
  if (!j.dest.startsWith('near:') || !j.assets.length || !RAW_ACCOUNT.test(j.recipient)) return null
  return nearSendDestination(j.recipient, j.assets[0].amount, j.id)
}

const nearHashRef = (hash: string): ReturnType<typeof farAccountRef> | undefined => {
  const account = nearAccountOfHash(hash)
  return account ? farAccountRef(account) : undefined
}
const nearRecipient = (j: Journey): ReturnType<typeof farAccountRef> | undefined => {
  const near = nearDestination(j)
  return near ? farAccountRef(near.account) : nearHashRef(j.recipient)
}

async function arrivalBlocks(ids: readonly string[], fromBlock: number): Promise<Map<string, number>> {
  const res = await client.query({
    query: `SELECT message_id, min(block_height) AS b FROM price_data.xcm_arrivals
            WHERE block_height >= {floor:UInt32} AND message_id IN ({ids:Array(String)}) GROUP BY message_id`,
    query_params: { floor: Math.max(0, fromBlock), ids: [...ids] }, format: 'JSONEachRow',
    clickhouse_settings: { max_threads: 2 },
  })
  return new Map((await res.json<{ message_id: string; b: number }>()).map(r => [r.message_id, Number(r.b)]))
}

interface RedemptionPlace { block: number; extrinsic: number | null }
async function redemptions(fromBlock: number): Promise<Map<string, RedemptionPlace>> {
  const res = await client.query({
    query: `SELECT block_height, extrinsic_index, topics, data FROM price_data.wormhole_ntt_logs
            WHERE block_height >= {floor:UInt32} AND topic0 = '0xf6fc529540981400dc64edf649eb5e2e0eb5812a27f8c81bac2c1d317e71a5f0'
            LIMIT 1 BY block_height, event_index`,
    query_params: { floor: Math.max(0, fromBlock) }, format: 'JSONEachRow',
  })
  const out = new Map<string, RedemptionPlace>()
  for (const r of await res.json<{ block_height: number; extrinsic_index: number | null; topics: string[]; data: string }>()) {
    const received = decodeNttReceivedMessage(r.topics, r.data)
    const id = received ? nttJourneyMessageId(received) : null
    if (id) out.set(id, { block: Number(r.block_height), extrinsic: r.extrinsic_index == null ? null : Number(r.extrinsic_index) })
  }
  return out
}

/** Where Hydration published a Wormhole message. */
async function publishedAt(id: string): Promise<RedemptionPlace | null> {
  const [, emitter, sequence] = id.split('/')
  const res = await client.query({
    // LogMessagePublished(address indexed sender, uint64 sequence, …)
    query: `SELECT block_height, extrinsic_index FROM price_data.wormhole_ntt_logs
            WHERE topic0 = '0x6eb224fb001ed210e379b335e35efe88672a8ce935d981a6896b27ffdf52a3b2'
              AND topics[2] = {emitter:String} AND substring(data, 3, 64) = {sequence:String} LIMIT 1`,
    query_params: { emitter: `0x${emitter}`, sequence: BigInt(sequence).toString(16).padStart(64, '0') }, format: 'JSONEachRow',
  })
  const r = (await res.json<{ block_height: number; extrinsic_index: number | null }>())[0]
  return r ? { block: Number(r.block_height), extrinsic: r.extrinsic_index == null ? null : Number(r.extrinsic_index) } : null
}

// Chains' clocks disagree: a message can be redeemed here seconds before the time its own
// chain states for it, so what follows a send is looked for from ten minutes before.
const CLOCK_SLACK_BLOCKS = 300

const rowsAt = (block: number, extrinsic: number | null): Promise<ActivityRow[]> => extrinsic == null
  ? getBlockActivity(block, { revenue: false }) : getExtrinsicActivity(block, extrinsic, { revenue: false })
// One message can bring several assets: what it was sent for, and the rest of its fee. The
// transfer is the most valuable of them, and the first where value says nothing.
const mostValuable = (rows: readonly ActivityRow[]): ActivityRow | null =>
  rows.reduce<ActivityRow | null>((best, r) => best && (best.valueUsd ?? 0) >= (r.valueUsd ?? 0) ? best : r, null)
const rowOfMessage = (rows: readonly ActivityRow[], id: string): ActivityRow | null => mostValuable(rows.filter(r => r.messageId === id))

/** The activity a journey is on Hydration, once our index holds it. */
export async function activityOf(j: Journey, arrivals = arrivalBlocks): Promise<ActivityRow | null> {
  const own = (rows: readonly ActivityRow[]): ActivityRow | null => rowOfMessage(rows, j.id)
  if (j.dest === HYDRATION_CHAIN) {
    if (j.protocol === 'basejump') {
      const place = [...(await fastRelayIndex()).deliveryOf].find(([, d]) => d.vaaId === j.id)?.[0]
      return place ? own(await rowsAt(Number(place.split(':')[0]), null)) : null
    }
    const near = j.received?.height || await heightAt(j.sent?.atMs ?? 0)
    if (j.id.includes('/')) {
      const place = (await redemptions(near - CLOCK_SLACK_BLOCKS)).get(j.id)
      return place ? own(await rowsAt(place.block, place.extrinsic)) : null
    }
    // The reader names the block it saw the arrival in, minutes before `xcm_arrivals` is rebuilt.
    if (j.received?.height && j.received.height <= await indexedRawHead()) {
      const row = own(await rowsAt(j.received.height, null))
      if (row) return row
    }
    const block = near ? (await arrivals([j.id], near - CLOCK_SLACK_BLOCKS)).get(j.id) : null
    return block ? own(await rowsAt(block, null)) : null
  }
  if (j.origin !== HYDRATION_CHAIN || !j.sent) return null
  if (j.id.includes('/')) {
    const place = await publishedAt(j.id)
    return place ? own(await rowsAt(place.block, place.extrinsic)) : null
  }
  if (!j.sent.height || j.sent.height > await indexedRawHead()) return null
  return own(await rowsAt(j.sent.height, null))
}

async function heightAt(ms: number): Promise<number> {
  const res = await client.query({
    query: `SELECT max(block_height) AS b FROM price_data.raw_blocks
            WHERE block_timestamp <= toDateTime({t:UInt32}) AND block_timestamp > toDateTime({t:UInt32}) - 3600`,
    query_params: { t: Math.floor(ms / 1000) }, format: 'JSONEachRow', clickhouse_settings: { max_threads: 2 },
  })
  return Number((await res.json<{ b: number }>())[0]?.b ?? 0)
}

// ─────────────────────── one journey ───────────────────────

/** An end of a journey: `local` is the account on Hydration, `account` one elsewhere. */
export interface JourneyEnd {
  chain: string; parachainId: number | null; account: ActivityRow['destAccount'] | null; local: AccountRef | null
}
export interface JourneyStep {
  kind: 'sent' | 'hop' | 'received'
  chain: string; at: string; blockHeight: number | null; txHash: string | null; txUrl: string | null
  ok: boolean; finalized: boolean
}
export interface JourneyDetail extends JourneySummary {
  bridge: string | null
  direction: 'in' | 'out'
  from: JourneyEnd
  to: JourneyEnd
  /** Set when a contract sent it for `from`: that contract, and where it goes after `to`. */
  onward?: OnwardLeg
  /** A contract sent it, and the block that says for whom is not indexed yet. */
  senderPending?: true
  assets: JourneyAssetView[]
  steps: JourneyStep[]
  /** Wormhole only: the message's attestation, and its page on Wormholescan. */
  signing: { signedAt: string | null; url: string; signers: { index: number | null; name: string; address: string; at: string | null }[] } | null
  /** The other half of a relayed transfer: what settles this delivery, or what this settles. */
  related: { role: 'settledBy' | 'settles'; id: string } | null
  /** Where this is an activity on Hydration; null until our index holds it. */
  activity: { blockHeight: number; eventIndex: number } | null
}

function endOf(chain: string, account: string, ref: ReturnType<typeof externalChainRef>): JourneyEnd {
  if (chain === HYDRATION_CHAIN) {
    return { chain: 'Hydration', parachainId: 2034, account: null, local: RAW_ACCOUNT.test(account) ? accountRef(account32(account)) : null }
  }
  return { chain: ref?.chain ?? chain, parachainId: ref?.paraId ?? null, account: ref?.account ?? null, local: null }
}

/**
 * Where a journey began, as its activity row says it: the kept ends can know a start
 * further out than the chain our readers saw it leave (a Solana account behind Moonbeam).
 */
export function startOf(j: Journey, source: XcmJourneySource | undefined): JourneyEnd {
  if (!source || j.dest !== HYDRATION_CHAIN || source.origin === HYDRATION_CHAIN || j.origin.startsWith('near:')) return endOf(j.origin, j.sender, farOrigin(j))
  return endOf(source.origin, source.from, externalChainRef(source.origin, source.from, source.fromFormatted || undefined))
}

const stepOf = (kind: JourneyStep['kind'], p: JourneyPoint): JourneyStep => ({
  kind, chain: p.chain === HYDRATION_CHAIN ? 'Hydration' : externalChainRef(p.chain, '')?.chain ?? p.chain,
  at: iso(p.atMs), blockHeight: p.height || null, txHash: p.txHash || null,
  txUrl: originTxExplorerUrl(p.chain, p.txHash || null), ok: p.ok, finalized: p.finalized,
})

/**
 * One journey as its page shows it; null when no reader saw it, or when the contract that
 * published it is on no route here. Finding its activity classifies a block, so a page that
 * already is that activity asks without it (`locate`); an arrival no reader saw is still
 * looked up, being part of the timeline.
 */
export async function getJourney(id: string, locate = true): Promise<JourneyDetail | null> {
  const seen = (await journeysFor([id])).get(id)
  if (!seen || (routes && !isRouted(id))) return null
  const [prices, sentFor, source, activity] = await Promise.all([
    ensurePrices(), contractSends(client, [seen]).then(sends => sends.get(id)), xcmJourneySourcesFor([id]).then(sources => sources.get(id)),
    !locate && (seen.received || seen.dest !== HYDRATION_CHAIN) ? null : cachedFound(`explorer:journey-activity:${id}`, 60_000, () => activityOf(seen), found => found != null),
  ])
  // Our own index is the last word on an arrival, whatever a live reader missed.
  const near = nearDestination(seen)
  const paid: JourneyPoint | null = near?.payout
    ? { chain: seen.dest, atMs: near.payout.atMs, height: near.payout.height, eventIndex: 0, txHash: near.payout.txHash, ok: true, finalized: true }
    : null
  const received: JourneyPoint | null = seen.received ?? paid ?? (activity && seen.dest === HYDRATION_CHAIN
    ? {
        chain: HYDRATION_CHAIN, atMs: Date.parse(`${activity.timestamp.slice(0, 19).replace(' ', 'T')}Z`), height: activity.blockHeight,
        eventIndex: activity.eventIndex ?? 0, txHash: '', ok: !activity.xcmTrapped, finalized: true,
      }
    : null)
  const j: Journey = { ...seen, received }
  const from = startOf(j, source)
  if (j.origin.startsWith('near:') && activity?.fromAccount) from.account = activity.fromAccount
  const to = endOf(j.dest, j.recipient, externalChainRef(j.dest, j.recipient))
  // Hydration names a NEAR account only by its hash.
  if (j.dest.startsWith('near:')) to.account = nearRecipient(j)
  if (j.origin.startsWith('near:')) from.account ??= nearHashRef(j.sender)
  if (sentFor) from.local = sentFor.who
  return {
    ...journeySummary(j, journeyStatus(j, Date.now())),
    bridge: journeyBridge(j), direction: j.dest === HYDRATION_CHAIN ? 'in' : 'out',
    from, to, ...(sentFor ? { onward: sentFor.onward } : {}), ...(sentFor && !sentFor.who ? { senderPending: true as const } : {}),
    assets: assetViews(j, prices),
    steps: [...(j.sent ? [stepOf('sent', j.sent)] : []), ...j.hops.map(h => stepOf('hop', h)), ...(received ? [stepOf('received', received)] : [])],
    signing: j.signing ? {
      signedAt: j.signing.signedAtMs == null ? null : iso(j.signing.signedAtMs), url: vaaUrl(j)!,
      signers: j.signing.signers.map(s => ({ index: s.index, name: s.name, address: s.address, at: s.atMs == null ? null : iso(s.atMs) })),
    } : null,
    related: j.settledBy ? { role: 'settledBy', id: j.settledBy } : j.settles ? { role: 'settles', id: j.settles } : null,
    activity: placeOf(activity),
  }
}

// ─────────────────────── a transfer by any of its ids ───────────────────────

/** A transfer found by an id: its journey where a reader saw one, and where it is an activity on Hydration. */
export interface CrosschainMatch { journey: JourneyDetail | null; activity: JourneyDetail['activity'] }

const placeOf = (row: ActivityRow | null): JourneyDetail['activity'] =>
  row?.eventIndex != null ? { blockHeight: row.blockHeight, eventIndex: row.eventIndex } : null

/**
 * The message of a digest: what the token managers know a Wormhole transfer by, or the hash
 * the guardians signed. Hydration's manager logs the digest of what it pays out, in the
 * extrinsic where its transceiver has just logged the message; of what was sent the digest
 * is taken over the published message, as the managers do.
 */
async function messageOfDigest(hash: string): Promise<string | null> {
  const [received, published] = await Promise.all([
    // TransferRedeemed(digest), or InboundTransferQueued(digest) where a limit holds it back.
    firstRow<{ topics: string[]; data: string }>(`WITH (SELECT (block_height, extrinsic_index, event_index) FROM price_data.wormhole_ntt_logs
        WHERE topic0 IN ('0x504e6efe18ab9eed10dc6501a417f5b12a2f7f2b1593aed9b89f9bce3cf29a91', '0x7f63c9251d82a933210c2b6d0b0f116252c3c116788120e64e8e8215df6f3162')
          AND (topics[2] = {hash:String} OR substring(data, 3, 64) = {bare:String})
        ORDER BY block_height, event_index LIMIT 1) AS paid
      SELECT topics, data FROM price_data.wormhole_ntt_logs
      WHERE topic0 = '0xf6fc529540981400dc64edf649eb5e2e0eb5812a27f8c81bac2c1d317e71a5f0'
        AND (substring(data, 3, 64) = {bare:String} OR (block_height = paid.1 AND extrinsic_index = paid.2 AND event_index < paid.3))
      ORDER BY event_index DESC LIMIT 1`, { hash, bare: hash.slice(2) }),
    // LogMessagePublished(sender, sequence, nonce, payload, consistency): the payload starts
    // at the sixth word, and the manager's message 70 bytes into it, after its length.
    firstRow<{ emitter: string; sequence: string }>(`WITH 3 + 64 * 5 AS payload, payload + 140 AS message,
        reinterpretAsUInt16(reverse(unhex(substring(data, message - 4, 4)))) AS length
      SELECT substring(topics[2], 3) AS emitter, toString(reinterpretAsUInt64(reverse(unhex(substring(data, 3 + 48, 16))))) AS sequence
      FROM price_data.wormhole_ntt_logs
      WHERE topic0 = '0x6eb224fb001ed210e379b335e35efe88672a8ce935d981a6896b27ffdf52a3b2' AND substring(data, payload, 8) = '9945ff10'
        AND keccak256(unhex(concat('0049', substring(data, message, length * 2)))) = unhex({bare:String}) LIMIT 1`, { bare: hash.slice(2) }),
  ])
  const arrival = received && decodeNttReceivedMessage(received.topics, received.data)
  return (arrival && nttJourneyMessageId(arrival)) ?? (published ? `73/${published.emitter}/${published.sequence}` : null)
}

/**
 * The message a transaction sent or received, on any chain and in that chain's own
 * notation; or the digest of one still on its way, which only its reader has stated.
 */
async function messageOfTransaction(tx: string): Promise<string | null> {
  const [seen, kept] = await Promise.all([
    // A relayed transfer is two messages of one transaction; its delivery is the transfer.
    firstRow<{ journey_id: string }>(`SELECT journey_id FROM price_data.crosschain_observations
      WHERE stage IN ('sent', 'received') AND NOT dropped
        AND (tx_hash = {tx:String} OR (position(detail, {tx:String}) > 0 AND JSONExtractString(detail, 'digest') = {tx:String}))
      ORDER BY protocol = 'basejump' DESC, stage = 'sent' DESC, event_index LIMIT 1`, { tx }),
    firstRow<{ message_id: string }>(`SELECT message_id FROM price_data.xcm_journey_ends
      WHERE origin_tx = {tx:String} OR dest_tx = {tx:String} ORDER BY origin_tx = {tx:String} DESC LIMIT 1`, { tx }),
  ])
  return seen?.journey_id ?? kept?.message_id ?? null
}

const firstRow = async <T>(query: string, query_params: Record<string, string>): Promise<T | undefined> =>
  (await (await client.query({ query, query_params, format: 'JSONEachRow', clickhouse_settings: { max_threads: 2 } })).json<T>())[0]

// What our own index holds of a message no reader saw: most of the history before them.
async function indexedMessage(id: string): Promise<ActivityRow | null> {
  if (id.includes('/')) {
    const place = (await redemptions(0)).get(id) ?? (id.startsWith('73/') ? await publishedAt(id) : null)
    return place ? rowOfMessage(await rowsAt(place.block, place.extrinsic), id) : null
  }
  const [arrivals, sent] = await Promise.all([
    arrivalBlocks([id], 0),
    client.query({
      query: `SELECT origin_tx FROM price_data.xcm_journey_ends FINAL WHERE message_id = {id:String} AND origin_chain = {here:String}`,
      query_params: { id, here: HYDRATION_CHAIN }, format: 'JSONEachRow',
    }).then(res => res.json<{ origin_tx: string }>()),
  ])
  const block = arrivals.get(id)
  if (block) return rowOfMessage(await rowsAt(block, null), id)
  return sent[0]?.origin_tx ? extrinsicTransfer(sent[0].origin_tx, id) : null
}

/** The cross-chain transfer an extrinsic or EVM transaction made, by its hash. */
async function extrinsicTransfer(hash: string, message?: string): Promise<ActivityRow | null> {
  const ext = await getExtrinsic(hash)
  if (!ext) return null
  const rows = (await rowsAt(ext.blockHeight, ext.index)).filter(r => r.type === 'xcm' || r.type === 'xcswap')
  return (message ? rowOfMessage(rows, message) : null) ?? mostValuable(rows)
}

/**
 * A cross-chain transfer by whatever names it: its message id, its digest, or the
 * transaction that made it, a hash here or an id in another chain's notation. A message's
 * own id wins over a hash that could only collide with it.
 */
export async function findCrosschain(id: string): Promise<CrosschainMatch | null> {
  const own = await getJourney(id)
  if (own) return { journey: own, activity: own.activity }
  return cachedFound(`explorer:crosschain-id:${id}`, 5_000, async () => {
    const message = id.includes('/') ? null
      : (id.startsWith('0x') ? await messageOfDigest(id) : null) ?? await messageOfTransaction(id)
    const journey = message ? await getJourney(message) : null
    if (journey) return { journey, activity: journey.activity }
    const activity = placeOf(await indexedMessage(message ?? id) ?? (id.startsWith('0x') ? await extrinsicTransfer(id) : null))
    return activity ? { journey: null, activity } : null
  }, found => found != null)
}

/** What a search offers for an id: the transfer's page, its two chains and its asset. */
export async function nameCrosschain(id: string): Promise<{ value: string; label: string; desc?: string } | null> {
  const found = await findCrosschain(id)
  if (!found) return null
  const { journey, activity } = found
  const value = activity ? `${activity.blockHeight}-e${activity.eventIndex}` : journey!.id
  if (journey) {
    return { value, label: `${journey.from.chain} → ${journey.onward?.chain ?? journey.to.chain}`, desc: mainAsset(journey.assets)?.asset?.symbol }
  }
  const row = (await rowsAt(activity!.blockHeight, null)).find(r => r.eventIndex === activity!.eventIndex)
  const other = row?.xcmDir === 'in' ? row.fromChain : row?.onward?.chain ?? row?.destChain
  const ends = row?.xcmDir === 'in' ? [other ?? 'Another chain', 'Hydration'] : ['Hydration', other ?? 'another chain']
  return { value, label: ends.join(' → '), desc: (row?.asset ?? row?.assetIn)?.symbol }
}
const mainAsset = (assets: readonly JourneyAssetView[]): JourneyAssetView | undefined =>
  [...assets].filter(a => a.asset).sort((a, b) => (b.valueUsd ?? 0) - (a.valueUsd ?? 0))[0]

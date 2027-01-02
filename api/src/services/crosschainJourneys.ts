// Cross-chain journeys from our own readers' facts (price_data.crosschain_observations,
// written by src/crosschain and, for payouts on NEAR, by crosschainFlights.ts; the schema
// file says what one fact is).
//
// A journey's state is a pure fold of its facts, so the order they arrive in, a replay
// or a second reader of the same chain never changes the answer. Requests read the
// folded journeys by id — a primary-key lookup — or the snapshot of what is under way,
// which one background loop keeps; nothing here asks another chain.

import type { ClickHouseClient } from '../db/client.ts'
import { asJob } from './runningJobs.ts'

export const HYDRATION_CHAIN = 'polkadot:2034'
/** Two thirds of the 19 Wormhole guardians plus one: what makes a message redeemable. */
export const GUARDIAN_QUORUM = 13
export const GUARDIAN_COUNT = 19

export type JourneyStage = 'sent' | 'forwarded' | 'signature' | 'vaa' | 'received'
export type JourneyProtocol = 'xcm' | 'snowbridge' | 'wormhole' | 'basejump'
export type JourneyStatus =
  | 'sent'        // seen on the origin chain
  | 'signing'     // Wormhole: some guardians signed, not yet enough
  | 'signed'      // Wormhole: redeemable, not yet redeemed
  | 'forwarded'   // a chain in between passed it on
  | 'delivered'
  | 'failed'      // a chain it reached reported failure
  | 'unconfirmed' // no receipt seen, and none to expect: its route's time has passed, or nobody reads its destination
  | 'dropped'     // its origin block was abandoned and the transfer never included again

export interface JourneyFact {
  journeyId: string; stage: JourneyStage; chain: string; sub: string; protocol: JourneyProtocol
  origin: string; dest: string
  height: number; timeMs: number; eventIndex: number; txHash: string
  sender: string; recipient: string
  assets: JourneyAsset[]
  ok: boolean; detail: Record<string, unknown>; finalized: boolean; dropped: boolean
}
export interface JourneyAsset { id: string; amount: string; decimals?: number }

export interface JourneyPoint {
  chain: string; atMs: number; height: number; eventIndex: number; txHash: string; ok: boolean; finalized: boolean
}
export interface JourneySigner { address: string; index: number | null; name: string; atMs: number | null }
export interface Journey {
  id: string; protocol: JourneyProtocol; origin: string; dest: string
  /** The sender and recipient as raw hex, or '' where no reader could name them. */
  sender: string; recipient: string
  /** The sender in its own chain's notation, where a reader stated it (a Solana address). */
  senderNative: string
  assets: JourneyAsset[]
  /** The send. Null when only later stages were seen. */
  sent: JourneyPoint | null
  hops: JourneyPoint[]
  received: JourneyPoint | null
  signing: { signers: JourneySigner[]; signedAtMs: number | null; guardianSet: number | null } | null
  dropped: boolean
  /** On a Wormhole Relay fast message: the transfer that later settles it. And the reverse. */
  settledBy: string | null
  settles: string | null
  /** The first chain an outbound message goes through, where that is not its destination. */
  via: string | null
  /** What a contract that sent it for someone logged of their request, as our reader saw it. */
  request: SendRequest | null
}
/** The contract's log as it stands, with the manager's number for the message. */
export interface SendRequest { contract: string; topics: string[]; data: string; managerSequence: string }

export interface Guardian { setIndex: number; index: number; address: string; name: string }

// The origin chain's own reader states the send best; Wormholescan is next (it has the
// transaction), the relay chain's queue last (it has neither sender nor transaction).
const SENT_RANK: Record<string, number> = { '': 0, wormholescan: 1, relay: 2 }
const point = (f: JourneyFact): JourneyPoint => ({
  chain: f.chain, atMs: f.timeMs, height: f.height, eventIndex: f.eventIndex, txHash: f.txHash, ok: f.ok, finalized: f.finalized,
})
const text = (v: unknown): string => typeof v === 'string' ? v : ''
function requestOf(detail: Record<string, unknown>): SendRequest | null {
  const r = detail.request as { contract?: unknown; topics?: unknown; data?: unknown } | undefined
  const id = text(detail.nttMessageId)
  return r && Array.isArray(r.topics) && r.topics.every(t => typeof t === 'string') && /^0x[0-9a-f]{1,64}$/i.test(id)
    ? { contract: text(r.contract), topics: r.topics as string[], data: text(r.data), managerSequence: BigInt(id).toString() } : null
}

/** One journey from all of its facts, or null when none of them survived. */
export function foldJourney(id: string, facts: readonly JourneyFact[], guardians: readonly Guardian[] = []): Journey | null {
  if (!facts.length) return null
  const live = facts.filter(f => !f.dropped)
  // A withdrawn send says something only while nothing else is known of the journey.
  const sends = (live.some(f => f.stage === 'sent' || f.stage === 'forwarded') ? live : facts).filter(f => f.stage === 'sent')
  // Several chains can state a send under one id (a message answered under the topic of
  // the one it answers): the journey starts where it was seen first.
  const first = [...sends].sort((a, b) => a.timeMs - b.timeMs)[0]
  const ofOrigin = sends.filter(f => f.chain === first?.chain).sort((a, b) => (SENT_RANK[a.sub] ?? 9) - (SENT_RANK[b.sub] ?? 9))
  const lead = ofOrigin[0]
  const pick = <T>(read: (f: JourneyFact) => T, empty: (v: T) => boolean): T | undefined => {
    for (const f of ofOrigin) if (!empty(read(f))) return read(f)
    return undefined
  }
  const forwarded = live.filter(f => f.stage === 'forwarded').sort((a, b) => a.timeMs - b.timeMs)
  const receipts = live.filter(f => f.stage === 'received')
  const protocol = lead?.protocol ?? forwarded[0]?.protocol ?? receipts[0]?.protocol ?? facts[0].protocol
  const origin = lead?.origin || forwarded[0]?.origin || ''
  const dest = lead?.dest || forwarded[0]?.dest || (receipts.length === 1 ? receipts[0].chain : '')
  // The destination's own reader over Wormholescan, and a finalized reading over a tentative one.
  const atDest = receipts.filter(f => f.chain === dest).sort((a, b) => Number(b.finalized) - Number(a.finalized) || a.sub.length - b.sub.length)
  const received = atDest[0]
    ? { ...point(atDest[0]), txHash: atDest.find(f => f.txHash)?.txHash ?? '' }
    : null
  const hops = [...forwarded, ...receipts.filter(f => f.chain !== dest)].filter(f => f.chain !== origin).map(point)
    .sort((a, b) => a.atMs - b.atMs || Number(!!b.txHash) - Number(!!a.txHash))
    .filter((p, i, all) => all.findIndex(q => q.chain === p.chain) === i)
  const details = (key: string): string => text(pick(f => f.detail[key], v => !v))
  return {
    id, protocol, origin, dest,
    sender: pick(f => f.sender, v => !v) ?? forwarded.find(f => f.sender)?.sender ?? '',
    recipient: pick(f => f.recipient, v => !v) ?? forwarded.find(f => f.recipient)?.recipient ?? '',
    senderNative: details('senderNative'),
    assets: pick(f => f.assets, v => !v.length) ?? forwarded.find(f => f.assets.length)?.assets ?? [],
    sent: lead ? { ...point(lead), txHash: pick(f => f.txHash, v => !v) ?? '', finalized: ofOrigin.some(f => f.finalized) } : null,
    hops, received,
    signing: foldSigning(protocol, live, guardians),
    dropped: sends.length > 0 && sends.every(f => f.dropped),
    settledBy: details('settledBy') || null,
    settles: details('settles') || null,
    via: details('via') || null,
    request: pick(f => requestOf(f.detail), v => !v) ?? null,
  }
}

// Who signed: the guardians whose observations were seen, joined by the ones the signed
// message itself lists. Neither alone is complete — the message carries thirteen of the
// nineteen, and an observation can be missed — and only an observation has a time.
function foldSigning(protocol: JourneyProtocol, facts: readonly JourneyFact[], guardians: readonly Guardian[]): Journey['signing'] {
  if (protocol !== 'wormhole' && protocol !== 'basejump') return null
  const vaa = facts.find(f => f.stage === 'vaa')
  const set = typeof vaa?.detail.guardianSet === 'number' ? vaa.detail.guardianSet : null
  const known = guardians.filter(g => g.setIndex === (set ?? Math.max(...guardians.map(x => x.setIndex))))
  const signers = new Map<string, JourneySigner>()
  for (const f of facts) {
    if (f.stage !== 'signature') continue
    const guardian = known.find(g => g.address === f.sub)
    // Only the set's own members count toward the quorum, where the set is known.
    if (known.length && !guardian) continue
    signers.set(f.sub, { address: f.sub, index: guardian?.index ?? null, name: guardian?.name ?? '', atMs: f.timeMs })
  }
  const listed = Array.isArray(vaa?.detail.signers) ? vaa.detail.signers.filter((i): i is number => typeof i === 'number') : []
  for (const index of listed) {
    const guardian = known.find(g => g.index === index)
    const key = guardian?.address ?? `#${index}`
    if (!signers.has(key)) signers.set(key, { address: guardian?.address ?? '', index, name: guardian?.name ?? '', atMs: null })
  }
  return {
    signers: [...signers.values()].sort((a, b) => (a.atMs ?? Infinity) - (b.atMs ?? Infinity) || (a.index ?? 99) - (b.index ?? 99)),
    // The message's own timestamp is its send; it became redeemable with the quorum's last signature.
    signedAtMs: vaa ? quorumTime([...signers.values()]) ?? vaa.timeMs : null,
    guardianSet: set,
  }
}
function quorumTime(signers: readonly JourneySigner[]): number | null {
  const times = signers.flatMap(s => s.atMs ?? []).sort((a, b) => a - b)
  return times[GUARDIAN_QUORUM - 1] ?? null
}

// The chains whose receipts this deployment sees: the watcher's live readers, those
// Wormholescan reports arrivals on (it never does for Sui), and Hydration from its own index. Unknown (before the first
// read) counts as read, so a restart does not write every open transfer off.
let readers: ReadonlySet<string> | null = null
export const readsChain = (chain: string): boolean => chain === HYDRATION_CHAIN || !readers || readers.has(chain)
  || (readers.has('wormholescan') && /^(solana|near):/.test(chain))

const MINUTE = 60_000
/** Past this a route's transfer has either arrived or needs its owner; see 'unconfirmed'. */
const ROUTE_LIMIT_MS: Record<JourneyProtocol, number> = {
  xcm: 60 * MINUTE, snowbridge: 24 * 60 * MINUTE, basejump: 24 * 60 * MINUTE, wormhole: 14 * 24 * 60 * MINUTE,
}

export function journeyStatus(j: Journey, nowMs: number, reads: (chain: string) => boolean = readsChain): JourneyStatus {
  if (j.received) return j.received.ok ? 'delivered' : 'failed'
  if (j.dropped) return 'dropped'
  if (j.hops.some(h => !h.ok)) return 'failed'
  const start = j.sent?.atMs ?? j.hops[0]?.atMs ?? 0
  // A send from here to Ethereum is an XCM message at first and Snowbridge's after that.
  const route = j.protocol === 'xcm' && journeyBridge(j) === 'Snowbridge' ? 'snowbridge' : j.protocol
  if (nowMs - start > ROUTE_LIMIT_MS[route] || !reads(j.dest)) return 'unconfirmed'
  if (j.signing?.signedAtMs != null) return 'signed'
  if (j.hops.length) return 'forwarded'
  return j.signing?.signers.length ? 'signing' : 'sent'
}
export const isUnderWay = (s: JourneyStatus): boolean => s === 'sent' || s === 'signing' || s === 'signed' || s === 'forwarded'

/** The bridge a journey crosses, or null when it stays in XCM. */
export function journeyBridge(j: Pick<Journey, 'protocol' | 'origin' | 'dest'>): 'Snowbridge' | 'Wormhole' | null {
  if (j.protocol === 'wormhole' || j.protocol === 'basejump') return 'Wormhole'
  // A send from here to Ethereum leaves as an ordinary message to AssetHub.
  return j.protocol === 'snowbridge' || j.dest.startsWith('ethereum:') ? 'Snowbridge' : null
}

/** What an activity row says about its journey. */
export interface JourneySummary {
  id: string
  status: JourneyStatus
  sentAt: string | null
  receivedAt: string | null
  /** Wormhole only: how many guardians signed, and how many a redemption needs. */
  guardians?: { signed: number; quorum: number; total: number }
}
export function journeySummary(j: Journey, status: JourneyStatus): JourneySummary {
  const iso = (p: JourneyPoint | null): string | null => p ? new Date(p.atMs).toISOString() : null
  return {
    id: journeySlug(j.id), status, sentAt: iso(j.sent), receivedAt: iso(j.received),
    ...(j.signing ? { guardians: { signed: j.signing.signers.length, quorum: GUARDIAN_QUORUM, total: GUARDIAN_COUNT } } : {}),
  }
}

// A journey id as one URL path segment, and back. A VAA id's slashes become dashes.
export const journeySlug = (id: string): string => id.replaceAll('/', '-')
export function journeyIdOfSlug(slug: string): string | null {
  const s = slug.toLowerCase()
  if (/^0x[0-9a-f]{64}$/.test(s)) return s
  const vaa = /^(\d{1,5})-([0-9a-f]{64})-(\d{1,20})$/.exec(s)
  return vaa ? `${vaa[1]}/${vaa[2]}/${vaa[3]}` : null
}
const isJourneyId = (id: string): boolean => /^0x[0-9a-f]{64}$/.test(id) || /^\d{1,5}\/[0-9a-f]{64}\/\d{1,20}$/.test(id)

/** Wormholescan's page of one message; null for journeys no guardian signs. */
export function vaaUrl(j: Pick<Journey, 'id' | 'protocol'>): string | null {
  return j.id.includes('/') ? `https://wormholescan.io/#/tx/${j.id}` : null
}

// ─────────────────────── reading ───────────────────────

let client: ClickHouseClient | undefined
export function initCrosschainJourneys(c: ClickHouseClient): void { client = c }

interface FactRow {
  journey_id: string; stage: string; chain: string; sub: string; protocol: string; origin_chain: string; dest_chain: string
  block_height: string | number; time_ms: string | number; event_index: number; tx_hash: string; sender: string; recipient: string
  assets: string; ok: number; detail: string; finalized: number; dropped: number
}
const parsed = <T>(json: string, fallback: T): T => { try { return JSON.parse(json) as T } catch { return fallback } }

export function factOfRow(r: FactRow): JourneyFact {
  return {
    journeyId: r.journey_id, stage: r.stage as JourneyStage, chain: r.chain, sub: r.sub, protocol: r.protocol as JourneyProtocol,
    origin: r.origin_chain, dest: r.dest_chain, height: Number(r.block_height), timeMs: Number(r.time_ms), eventIndex: Number(r.event_index),
    txHash: r.tx_hash, sender: r.sender, recipient: r.recipient, assets: parsed<JourneyAsset[]>(r.assets, []),
    ok: !!r.ok, detail: parsed<Record<string, unknown>>(r.detail, {}), finalized: !!r.finalized, dropped: !!r.dropped,
  }
}

const READ_CHUNK = 1_000
async function readJourneys(ids: readonly string[]): Promise<Map<string, Journey>> {
  const out = new Map<string, Journey>()
  if (!client || !ids.length) return out
  const guardians = await knownGuardians()
  for (let at = 0; at < ids.length; at += READ_CHUNK) {
    const res = await client.query({
      query: `SELECT journey_id, stage, chain, sub, protocol, origin_chain, dest_chain, block_height,
                     toUnixTimestamp64Milli(block_time) AS time_ms, event_index, tx_hash, sender, recipient, assets, ok, detail, finalized, dropped
              FROM price_data.crosschain_observations
              WHERE journey_id IN ({ids:Array(String)})
              ORDER BY journey_id, stage, chain, sub, version DESC
              LIMIT 1 BY journey_id, stage, chain, sub`,
      query_params: { ids: ids.slice(at, at + READ_CHUNK) },
      format: 'JSONEachRow',
    })
    const grouped = new Map<string, JourneyFact[]>()
    for (const r of await res.json<FactRow>()) {
      const list = grouped.get(r.journey_id)
      if (list) list.push(factOfRow(r))
      else grouped.set(r.journey_id, [factOfRow(r)])
    }
    for (const [id, facts] of grouped) {
      const journey = foldJourney(id, facts, guardians)
      if (journey) out.set(id, journey)
    }
  }
  return out
}

let guardianMemo: { atMs: number; guardians: Guardian[] } = { atMs: 0, guardians: [] }
async function knownGuardians(): Promise<Guardian[]> {
  if (!client || Date.now() - guardianMemo.atMs < 10 * MINUTE) return guardianMemo.guardians
  const res = await client.query({
    query: `SELECT set_index, guardian_index, address, argMax(name, updated_at) AS name
            FROM price_data.wormhole_guardians GROUP BY set_index, guardian_index, address`,
    format: 'JSONEachRow',
  })
  const guardians = (await res.json<{ set_index: number; guardian_index: number; address: string; name: string }>())
    .map(r => ({ setIndex: Number(r.set_index), index: Number(r.guardian_index), address: r.address, name: r.name }))
  guardianMemo = { atMs: Date.now(), guardians }
  return guardians
}

// Journeys a request reads are mostly the same few pages' worth. A finished one never
// changes again, so it is kept; anything else — and an id nothing is known about — is
// asked again after a few seconds.
const MEMO_MAX = 20_000
const OPEN_MEMO_MS = 5_000
const UNKNOWN_MEMO_MS = 60_000
const memo = new Map<string, { journey: Journey | null; until: number }>()

function remember(id: string, journey: Journey | null, nowMs: number): void {
  const finished = journey?.received?.finalized && journey.sent?.finalized && nowMs - journey.received.atMs > 30 * MINUTE
  const idle = !journey || !isUnderWay(journeyStatus(journey, nowMs))
  memo.delete(id)
  memo.set(id, { journey, until: finished ? Infinity : nowMs + (idle ? UNKNOWN_MEMO_MS : OPEN_MEMO_MS) })
  for (const old of memo.keys()) { if (memo.size <= MEMO_MAX) break; memo.delete(old) }
}

/** The journeys of these ids as our own readers saw them; unknown ids are absent. */
export async function journeysFor(ids: Iterable<string>): Promise<Map<string, Journey>> {
  const out = new Map<string, Journey>()
  const missing: string[] = []
  const now = Date.now()
  for (const raw of new Set(ids)) {
    const id = raw.toLowerCase()
    if (!isJourneyId(id)) continue
    const open = snapshot.open.get(id)
    const hit = memo.get(id)
    if (open) out.set(id, open)
    else if (hit && hit.until > now) { if (hit.journey) out.set(id, hit.journey) }
    else missing.push(id)
  }
  if (!missing.length) return out
  try {
    const read = await readJourneys(missing)
    for (const id of missing) {
      const journey = read.get(id) ?? null
      remember(id, journey, now)
      if (journey) out.set(id, journey)
    }
  } catch (error) {
    // Rows without their journey are complete rows; the page must not fail for them.
    warnOnce('journey read failed', error)
  }
  return out
}

let warnedAt = 0
function warnOnce(what: string, error: unknown): void {
  if (Date.now() - warnedAt < MINUTE) return
  warnedAt = Date.now()
  console.error(`[crosschain] ${what}:`, error instanceof Error ? error.message : error)
}

// ─────────────────────── what is under way ───────────────────────

// The open journeys, kept by one loop. A tick asks which journeys gained a fact in the
// last hours — the time-ordered table, a few thousand narrow rows — and re-folds only
// those and the open ones; every few minutes it looks back over the whole span a slow
// route can take.
const TICK_MS = 4_000
const NEAR_MS = 90 * MINUTE
const FAR_MS = Math.max(...Object.values(ROUTE_LIMIT_MS))
const FAR_EVERY_MS = 10 * MINUTE

interface Snapshot { open: Map<string, Journey>; readAtMs: number }
let snapshot: Snapshot = { open: new Map(), readAtMs: 0 }
// Every journey not over by its own facts. One whose destination has no reader for a
// while is not shown, but is folded again with the rest and returns with the reader.
let unfinished: ReadonlySet<string> = new Set()
const seen = new Map<string, number>()
let farAt = 0

/** Every journey under way right now, newest first. Empty while the watcher or the loop is down. */
export function journeysUnderWay(): Journey[] {
  if (Date.now() - snapshot.readAtMs > 2 * MINUTE) return []
  return [...snapshot.open.values()].sort((a, b) => (b.sent?.atMs ?? 0) - (a.sent?.atMs ?? 0))
}

export interface HydrationIndex {
  /** The newest finalized block our own index holds. */
  head: () => Promise<number>
  /** Of these journeys, the ones whose arrival is known without a reader's receipt. */
  arrived: (journeys: readonly Journey[]) => Promise<ReadonlySet<string>>
}

export async function refreshJourneysUnderWay(index: HydrationIndex, now = Date.now()): Promise<void> {
  if (!client) return
  await refreshReaders(now)
  const far = now - farAt > FAR_EVERY_MS
  const res = await client.query({
    query: `SELECT journey_id, max(version) AS v
            FROM price_data.crosschain_observations_recent
            WHERE block_time > fromUnixTimestamp64Milli({since:Int64})
            GROUP BY journey_id
            HAVING countIf(stage IN ('sent', 'forwarded')) > 0`,
    query_params: { since: now - (far ? FAR_MS : NEAR_MS) }, format: 'JSONEachRow',
  })
  const touched = new Map<string, number>()
  for (const r of await res.json<{ journey_id: string; v: string }>()) {
    if (seen.get(r.journey_id) !== Number(r.v)) touched.set(r.journey_id, Number(r.v))
  }
  const read = await readJourneys([...new Set([...touched.keys(), ...unfinished, ...snapshot.open.keys()])])
  const head = await index.head()
  const inbound = (j: Journey): boolean => j.dest === HYDRATION_CHAIN
  const candidates = [...read.values()].filter(j => (j.origin === HYDRATION_CHAIN) !== inbound(j)
    // An arrival seen on a head our index has not reached yet still has no row of its
    // own there; the journey stands in until it does.
    && (isUnderWay(journeyStatus(j, now)) || (inbound(j) && j.received != null && j.received.height > head)))
  const arrived = await index.arrived(candidates)
  const open = new Map<string, Journey>()
  for (const j of candidates) if (!arrived.has(j.id)) open.set(j.id, j)
  snapshot = { open, readAtMs: Date.now() }
  unfinished = new Set([...read.values()].filter(j => !arrived.has(j.id) && isUnderWay(journeyStatus(j, now, () => true))).map(j => j.id))
  // Only now: a pass that failed on the way has to find the same journeys new again.
  for (const [id, v] of touched) seen.set(id, v)
  if (far) farAt = now
  if (seen.size > 50_000) { seen.clear(); farAt = 0 }
}

async function refreshReaders(now: number): Promise<void> {
  const res = await client!.query({
    query: `SELECT reader, toUnixTimestamp64Milli(max(head_time)) AS t FROM price_data.crosschain_cursors GROUP BY reader`,
    format: 'JSONEachRow',
  })
  const rows = (await res.json<{ reader: string; t: string }>())
  // A reader that has not answered for this long is not one a receipt can be expected from.
  readers = new Set(rows.filter(r => now - Number(r.t) < 30 * MINUTE).map(r => r.reader))
}

export function startJourneysUnderWay(index: HydrationIndex): void {
  let running = false
  const timer = setInterval(() => {
    if (running) return
    running = true
    asJob('crosschain-journeys', () => refreshJourneysUnderWay(index)).catch(error => warnOnce('in-flight refresh failed', error)).finally(() => { running = false })
  }, TICK_MS)
  timer.unref()
}

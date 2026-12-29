import { hexToU8a } from '@polkadot/util'
import type { ClickHouseClient } from '../db/client.ts'
import { storagePrefix, u128At, u64At } from './chainPrimitives.ts'
import { substrateAllKeys, substrateStorageAtBlocks, substrateStorageBatch } from './substrateRpc.ts'
import { tagged } from './queryTag.ts'
import { loadHourlyFlowPricer } from './eventTimeCloses.ts'
import { accountRef, ensurePrices, getExtrinsicActivity, parachainName, type AccountRef, type ActivityRow, type AssetRef } from './explorerService.ts'
import { displayDescriptor } from './explorerAssets.ts'
import { assetIdFromBlakeKey, egressSinkChain, withdrawLimitChainState, type WithdrawLimitChainState } from './securityService.ts'
import { loadFeeReceiverPeriods, setFeeReceivers } from './feeReceivers.ts'
import { getWormholeManagers } from './wormholeNttService.ts'
import {
  ATTRIBUTION_EVENT_NAMES, FACTOR_SCALE, PERBILL, RETENTION_FACTOR_PPB,
  allocateNet, applyDecay, blockCandidates, carry, decodeAssetType, decayParts, retainFrom, stepNet, suffixFactors,
  type Allocation, type AttributionContext, type ContributionKind, type GlobalCategory, type LedgerEvent, type LedgerStep, type StepNet,
} from './withdrawLimitLedger.ts'

// What makes up the global withdraw limit's accumulator right now: an in-memory ledger
// of every block that changed it since it last stood at zero (or since older changes
// decayed below RETENTION_FACTOR), each block's exact net split over the cross-chain
// transfers, bridge calls and fee payments that caused it (withdrawLimitLedger.ts has
// the arithmetic and the rules).
//
// It is built off the request path, on the coordinated refresher, right after the
// security snapshot and at that snapshot's own block, so the total it breaks down is
// the dashboard's figure to the planck. The first cycle walks the accumulator's
// history backwards one change at a time — each stored value names the time of its
// own last write, so one batched storage read per change finds the previous one —
// over an archive RPC; every later cycle walks only from the new head back to the
// last block it knows. Per change block it then reads that block's balance events
// (a primary-key IN list on raw_events), the extrinsics' call names and the hourly
// closes that value them.

let client: ClickHouseClient
export function initWithdrawLimitBreakdown(c: ClickHouseClient): void { client = c }

const CB = (item: string) => storagePrefix('CircuitBreaker', item)
const ACC_KEY = CB('WithdrawLimitAccumulator')
const CONFIG_KEY = CB('GlobalWithdrawLimitConfig')
const UNTIL_KEY = CB('WithdrawLockdownUntil')
const ASSETS_PREFIX = storagePrefix('AssetRegistry', 'Assets')

const HDX_DECIMALS = 12
const HDX_UNIT = 10n ** 12n
// Bounds on the cold walk. A day of steady traffic is ~2,000 changes; the walk stops
// far earlier in practice, at the last zero or at RETENTION_FACTOR.
const MAX_WALK_CHANGES = 40_000
const MAX_WALK_BLOCKS = 400_000
const BLOCK_MAP_CHUNK = 20_000
// raw_events reads per round: a primary-key IN list over this many blocks.
const EVENT_BLOCKS_PER_READ = 200
// The registry's asset types (External / Erc20) change only when governance registers
// or retypes an asset; re-read them every this many cycles.
const REGISTRY_EVERY_CYCLES = 15

export type StartKind = 'zero' | 'decayed' | 'horizon' | 'genesis'

interface Point { valueRaw: bigint; stampMs: number; windowMs: number; untilMs: number | null }
interface BlockInfo { height: number; hash: string; ts: number }

interface StepRecord {
  step: LedgerStep
  net: StepNet
  hourSec: number
  /** 1e-12 USD per HDX at the block's hour, for the contribution's USD value then. */
  hdxUsdAtHour: bigint | null
  allocations: Allocation[]
  callNames: Map<number, string>
}

interface LedgerState {
  steps: StepRecord[]
  opening: { block: number; timestampMs: number; valueRaw: bigint; kind: StartKind }
  top: { block: number; point: Point }
}

let state: LedgerState | null = null
let assetTypes: Map<number, number> | null = null
let cycles = 0
let generation = 0
let view: BreakdownView | null = null
let lastError: string | null = null
let refreshInFlight: Promise<void> | null = null

// The explorer's own reading of a contributing extrinsic (its activity feed's
// cross-chain row): who it names, where the value went or came from, over which
// bridge, and the row's page. Rows are read off the request path a few dozen per
// cycle, largest remaining contribution first, and kept for the ledger's life; a
// row not read yet renders from the events alone (the account the balance moves
// name, the extrinsic's page).
interface Enrichment { who: string | null; counterparty: string | null; bridge: string | null; activityId: string | null }
const enrichments = new Map<string, Enrichment | null>()
const enrichFailures = new Map<string, number>()
const ENRICH_PER_CYCLE = 40
// A row that fails this often is left to the events' own reading.
const ENRICH_MAX_FAILURES = 3
const enrichKey = (block: number, extrinsic: number): string => `${block}:${extrinsic}`

export function enrichmentFrom(rows: readonly ActivityRow[], direction: 'out' | 'in', assetId: number | null): Enrichment | null {
  const xcm = rows.filter(r => (r.type === 'xcm' && (r.xcmDir ?? 'out') === direction) || (r.type === 'xcswap' && direction === 'out'))
  if (!xcm.length) return null
  const row = xcm.find(r => assetId != null && r.asset?.assetId === assetId)
    ?? xcm.reduce((best, r) => ((r.valueUsd ?? -1) > (best.valueUsd ?? -1) ? r : best))
  const coords = row.eventIndex != null ? `${row.blockHeight}-e${row.eventIndex}` : row.extrinsicIndex != null ? `${row.blockHeight}-${row.extrinsicIndex}` : null
  return {
    who: row.who?.accountId ?? null,
    counterparty: (direction === 'out' ? row.destChain : row.fromChain) ?? null,
    bridge: row.bridge ?? null,
    // A cross-chain swap has no page of its own; its extrinsic is where it is read.
    activityId: row.type === 'xcm' ? coords : null,
  }
}

async function enrichPending(pending: readonly { block: number; extrinsic: number; direction: 'out' | 'in'; assetId: number | null }[]): Promise<number> {
  let done = 0
  for (const p of pending.slice(0, ENRICH_PER_CYCLE)) {
    const key = enrichKey(p.block, p.extrinsic)
    if (enrichments.has(key)) continue
    try {
      enrichments.set(key, enrichmentFrom(await getExtrinsicActivity(p.block, p.extrinsic) ?? [], p.direction, p.assetId))
      enrichFailures.delete(key)
      done++
    } catch (err) {
      const failures = (enrichFailures.get(key) ?? 0) + 1
      enrichFailures.set(key, failures)
      if (failures >= ENRICH_MAX_FAILURES) { enrichments.set(key, null); enrichFailures.delete(key) }
      console.warn(`[withdraw-ledger] activity of extrinsic ${p.block}-${p.extrinsic} unreadable (${failures}): ${err instanceof Error ? err.message : String(err)}`)
      // The next cycle tries again; stop here rather than meet the same outage forty times.
      break
    }
  }
  return done
}

// ── chain reads ───────────────────────────────────────────────────────────────

function decodePoint(acc: string | null, config: string | null, until: string | null): Point {
  const a = acc ? hexToU8a(acc) : null
  const c = config ? hexToU8a(config) : null
  const u = until ? hexToU8a(until) : null
  return {
    valueRaw: a && a.length >= 24 ? u128At(a, 0) : 0n,
    stampMs: a && a.length >= 24 ? Number(u64At(a, 16)) : 0,
    windowMs: c && c.length >= 24 ? Number(u64At(c, 16)) : 0,
    untilMs: u && u.length >= 8 ? Number(u64At(u, 0)) : null,
  }
}

let rpcRoundTrips = 0
async function readPoints(blocks: readonly BlockInfo[]): Promise<Point[]> {
  const reads = blocks.flatMap(b => [ACC_KEY, CONFIG_KEY, UNTIL_KEY].map(key => ({ key, at: b.hash })))
  rpcRoundTrips += Math.ceil(reads.length / 80)
  const values = await substrateStorageAtBlocks(reads)
  return blocks.map((b, i) => {
    const [acc, config, until] = values.slice(i * 3, i * 3 + 3)
    if (acc === undefined || config === undefined || until === undefined) throw new UnreadableBlock(b.height)
    return decodePoint(acc, config, until)
  })
}
class UnreadableBlock extends Error { constructor(readonly height: number) { super(`withdraw ledger: storage unreadable at block ${height}`) } }

const ASSET_TYPE_EXTERNAL = 4
const ASSET_TYPE_ERC20 = 5

async function loadAssetTypes(at: string): Promise<Map<number, number>> {
  const keys = await substrateAllKeys(ASSETS_PREFIX, undefined, undefined, at)
  const values = await substrateStorageBatch(keys, at)
  rpcRoundTrips += Math.ceil(keys.length / 1000) + Math.ceil(keys.length / 80)
  const out = new Map<number, number>()
  keys.forEach((k, i) => {
    const id = assetIdFromBlakeKey(k)
    const t = values[i] ? decodeAssetType(values[i]!) : null
    if (id != null && t != null) out.set(id, t)
  })
  return out
}

// ── the block map ─────────────────────────────────────────────────────────────

// Height → (hash, timestamp) from raw_blocks, loaded in chunks as the walk descends.
class BlockMap {
  private byHeight = new Map<number, BlockInfo>()
  lo = Infinity
  hi = -Infinity
  reads = 0
  constructor(private readonly ch: ClickHouseClient) {}
  async load(lo: number, hi: number): Promise<void> {
    if (hi < lo) return
    this.reads++
    const res = await this.ch.query(tagged({
      query: `-- security:withdraw-ledger-blocks
              SELECT block_height, block_hash, toUInt32(toUnixTimestamp(block_timestamp)) AS ts
              FROM price_data.raw_blocks
              WHERE block_height BETWEEN {lo:UInt32} AND {hi:UInt32}`,
      query_params: { lo, hi },
      format: 'JSONEachRow',
    }))
    for (const r of await res.json<{ block_height: number; block_hash: string; ts: number }>()) {
      this.byHeight.set(Number(r.block_height), { height: Number(r.block_height), hash: r.block_hash, ts: Number(r.ts) })
    }
    this.lo = Math.min(this.lo, lo)
    this.hi = Math.max(this.hi, hi)
  }
  async get(h: number): Promise<BlockInfo> {
    if (h < this.lo) await this.load(Math.max(1, Math.min(h, this.lo - BLOCK_MAP_CHUNK)), this.lo === Infinity ? h : this.lo - 1)
    const b = this.byHeight.get(h)
    // Not a pruned node but a hole in the index: never a reason to stop a walk early.
    if (!b) throw new Error(`withdraw ledger: block ${h} is not in raw_blocks`)
    return b
  }
  /** The blocks stamped `sec`, at or below `top`: [first, last]. */
  async stampedRun(sec: number, top: number): Promise<{ first: number; last: number } | null> {
    let h = top
    while ((await this.get(h)).ts > sec) h--
    if ((await this.get(h)).ts !== sec) return null
    const last = h
    while (h > 1 && (await this.get(h - 1)).ts === sec) h--
    return { first: h, last }
  }
}

interface RawChange { block: number; point: Point; prev: Point; blockTs: number; parentTs: number }

/**
 * Walks the accumulator's changes from `top` down to `floor` (exclusive; the cold
 * walk has none and stops at a zero, at RETENTION_FACTOR or at its bounds).
 *
 * A stored stamp t was written by a block stamped t — or, by a touch in its
 * `on_initialize`, by the block right after the last one stamped t — so the writer
 * lies in [first(t), last(t) + 1]. Every block from first(t) − 1 up to there is read,
 * every difference between neighbours is a change, and the walk continues from
 * first(t) − 1 with the value read there.
 */
async function walkChanges(map: BlockMap, top: { block: number; point: Point }, floor: { block: number; point: Point } | null): Promise<{ changes: RawChange[]; bottom: { block: number; point: Point }; kind: StartKind | null }> {
  const changes: RawChange[] = []
  let x = top.block
  let cur = top.point
  let factor = 1
  for (;;) {
    // No write since the floor: the value and its stamp are the floor's.
    if (floor && cur.valueRaw === floor.point.valueRaw && cur.stampMs === floor.point.stampMs) return { changes, bottom: floor, kind: null }
    if (floor && x <= floor.block) {
      if (cur.valueRaw !== floor.point.valueRaw || cur.stampMs !== floor.point.stampMs) throw new Error(`withdraw ledger: value at block ${floor.block} moved under the ledger`)
      return { changes, bottom: floor, kind: null }
    }
    if (!floor) {
      if (cur.stampMs === 0) return { changes, bottom: { block: x, point: cur }, kind: 'genesis' }
      if (cur.valueRaw === 0n) return { changes, bottom: { block: x, point: cur }, kind: 'zero' }
      if (factor * 1e9 < Number(RETENTION_FACTOR_PPB)) return { changes, bottom: { block: x, point: cur }, kind: 'decayed' }
      if (changes.length >= MAX_WALK_CHANGES || top.block - x >= MAX_WALK_BLOCKS) return { changes, bottom: { block: x, point: cur }, kind: 'horizon' }
    }
    const run = await map.stampedRun(Math.floor(cur.stampMs / 1000), x)
    if (!run) throw new Error(`withdraw ledger: no block at or below ${x} carries the stamp ${cur.stampMs}`)
    const lo = floor ? Math.max(run.first - 1, floor.block) : run.first - 1
    const hi = Math.min(run.last + 1, x)
    if (hi <= lo) throw new Error(`withdraw ledger: the stamp ${cur.stampMs} at block ${x} has no writer above block ${lo}`)
    const infos: BlockInfo[] = []
    for (let h = lo; h <= hi; h++) infos.push(await map.get(h))
    let points: Point[]
    try {
      points = await readPoints(infos.slice(0, -1))
    } catch (err) {
      // A cold walk that reaches pruned state stops there; an incremental one cannot.
      if (!floor && err instanceof UnreadableBlock) return { changes, bottom: { block: x, point: cur }, kind: 'horizon' }
      throw err
    }
    points.push(hi === x ? cur : (await readPoints([infos[infos.length - 1]]))[0])
    const found: RawChange[] = []
    for (let i = 1; i < points.length; i++) {
      const p = points[i - 1], v = points[i]
      if (v.valueRaw === p.valueRaw && v.stampMs === p.stampMs) continue
      found.push({ block: infos[i].height, point: v, prev: p, blockTs: infos[i].ts * 1000, parentTs: infos[i - 1].ts * 1000 })
      const locked = p.untilMs != null && v.stampMs < p.untilMs
      factor *= 1 - Number(decayParts(v.stampMs - p.stampMs, p.windowMs, locked)) / 1e9
    }
    changes.unshift(...found)
    x = lo
    cur = points[0]
  }
}

// ── attribution reads ─────────────────────────────────────────────────────────

interface EventRow { block_height: number; event_index: number; extrinsic_index: number | null; phase: string; event_name: string; args_json: string }

async function loadEvents(blocks: readonly number[]): Promise<{ events: Map<number, LedgerEvent[]>; reads: number }> {
  const events = new Map<number, LedgerEvent[]>()
  let reads = 0
  for (let i = 0; i < blocks.length; i += EVENT_BLOCKS_PER_READ) {
    const chunk = blocks.slice(i, i + EVENT_BLOCKS_PER_READ)
    reads++
    // An EVM log is read for its emitter only (a bridge is named by it); the rest of
    // its payload is the bulk of these blocks' bytes.
    const res = await client.query(tagged({
      query: `-- security:withdraw-ledger-events
              SELECT block_height, event_index, extrinsic_index, phase, event_name,
                     if(event_name = 'EVM.Log', concat('{"address":', JSONExtractRaw(args_json, 'log', 'address'), '}'), args_json) AS args_json
              FROM price_data.raw_events
              WHERE block_height IN {blocks:Array(UInt32)} AND event_name IN {names:Array(String)}`,
      query_params: { blocks: chunk, names: ATTRIBUTION_EVENT_NAMES },
      format: 'JSONEachRow',
    }))
    const seen = new Set<string>()
    for (const r of await res.json<EventRow>()) {
      const key = `${r.block_height}:${r.event_index}`
      if (seen.has(key)) continue
      seen.add(key)
      let args: Record<string, unknown> = {}
      try { const v = JSON.parse(r.args_json) as unknown; if (v && typeof v === 'object' && !Array.isArray(v)) args = v as Record<string, unknown> } catch { /* an unparseable payload counts nothing */ }
      const list = events.get(Number(r.block_height)) ?? []
      list.push({ eventIndex: Number(r.event_index), extrinsicIndex: r.extrinsic_index == null ? null : Number(r.extrinsic_index), phase: r.phase, name: r.event_name, args })
      events.set(Number(r.block_height), list)
    }
  }
  return { events, reads }
}

async function loadCallNames(keys: readonly { block: number; extrinsic: number }[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (!keys.length) return out
  const res = await client.query(tagged({
    query: `-- security:withdraw-ledger-calls
            SELECT block_height, extrinsic_index, any(call_name) AS call_name
            FROM price_data.raw_extrinsics
            WHERE block_height IN {blocks:Array(UInt32)}
            GROUP BY block_height, extrinsic_index`,
    query_params: { blocks: [...new Set(keys.map(k => k.block))] },
    format: 'JSONEachRow',
  }))
  for (const r of await res.json<{ block_height: number; extrinsic_index: number; call_name: string }>()) out.set(`${r.block_height}:${r.extrinsic_index}`, r.call_name)
  return out
}

function attributionContext(chain: WithdrawLimitChainState, types: ReadonlyMap<number, number>, valueHdx: AttributionContext['valueHdx']): AttributionContext {
  const egress = new Set(chain.egressAccounts.map(a => a.toLowerCase()))
  return {
    // runtime/hydradx/src/circuit_breaker.rs `global_asset_category`.
    category(assetId: number): GlobalCategory | null {
      const o = chain.categoryOverrides.get(assetId)
      if (o) return o
      const t = types.get(assetId)
      return t === ASSET_TYPE_EXTERNAL || t === ASSET_TYPE_ERC20 ? 'external' : null
    },
    boundErc20: (assetId: number) => types.get(assetId) === ASSET_TYPE_ERC20,
    isEgress: (account: string) => egress.has(account),
    valueHdx,
  }
}

async function attributeChanges(changes: readonly RawChange[], chain: WithdrawLimitChainState, types: ReadonlyMap<number, number>): Promise<{ records: StepRecord[]; chReads: number }> {
  if (!changes.length) return { records: [], chReads: 0 }
  const [{ events, reads }, receiverPeriods] = await Promise.all([loadEvents(changes.map(c => c.block)), loadFeeReceiverPeriods(client)])
  const hourOf = (c: RawChange) => Math.floor(c.blockTs / 3_600_000) * 3600
  const flows: { assetId: number; hourSec: number }[] = []
  for (const c of changes) {
    const hourSec = hourOf(c)
    flows.push({ assetId: 0, hourSec })
    for (const e of events.get(c.block) ?? []) {
      const id = e.args.currencyId
      if (typeof id === 'number') flows.push({ assetId: id, hourSec })
    }
  }
  const pricer = await loadHourlyFlowPricer(client, flows)
  const hdxUsd = (hourSec: number) => pricer.usd(0, HDX_UNIT, hourSec)
  const valueHdx = (assetId: number, amount: bigint, hourSec: number): bigint | null => {
    if (assetId === 0) return amount
    const usd = pricer.usd(assetId, amount, hourSec)
    const unit = hdxUsd(hourSec)
    return usd == null || unit == null || unit <= 0n ? null : (usd * HDX_UNIT) / unit
  }
  const ctx = attributionContext(chain, types, valueHdx)
  const pending: { change: RawChange; hourSec: number; cands: ReturnType<typeof blockCandidates> }[] = []
  const callKeys: { block: number; extrinsic: number }[] = []
  for (const change of changes) {
    const hourSec = hourOf(change)
    const cands = blockCandidates(events.get(change.block) ?? [], { ...ctx, feeReceivers: setFeeReceivers(receiverPeriods, 'Transaction', change.block) }, hourSec)
    for (const c of cands) if (c.extrinsicIndex != null) callKeys.push({ block: change.block, extrinsic: c.extrinsicIndex })
    pending.push({ change, hourSec, cands })
  }
  const calls = await loadCallNames(callKeys)
  const records = pending.map(({ change, hourSec, cands }) => {
    const step: LedgerStep = {
      block: change.block, timestampMs: change.point.stampMs, valueRaw: change.point.valueRaw,
      prevValueRaw: change.prev.valueRaw, prevTimestampMs: change.prev.stampMs,
      blockTimestampMs: change.blockTs, parentTimestampMs: change.parentTs,
      initTouch: cands.some(c => c.phase === 'Initialization'),
      windowMs: change.prev.windowMs,
      lockedDown: change.prev.untilMs != null && change.point.stampMs < change.prev.untilMs,
    }
    const net = stepNet(step)
    const callNames = new Map<number, string>()
    for (const c of cands) if (c.extrinsicIndex != null) { const n = calls.get(`${change.block}:${c.extrinsicIndex}`); if (n) callNames.set(c.extrinsicIndex, n) }
    return { step, net, hourSec, hdxUsdAtHour: hdxUsd(hourSec), allocations: allocateNet(net.netRaw, cands), callNames }
  })
  return { records, chReads: reads + 3 + Math.ceil(flows.length / 20_000) }
}

// ── the refresh ───────────────────────────────────────────────────────────────

const lockedAt = (p: Point, nowMs: number): boolean => p.untilMs != null && nowMs < p.untilMs
const nowPartsOf = (top: Point, nowMs: number): bigint => decayParts(nowMs - top.stampMs, top.windowMs, lockedAt(top, nowMs))

// Drops what the ledger no longer needs: everything up to the last block that left the
// value at zero, and the steps whose contributions decayed below RETENTION_FACTOR
// (their value then becomes the opening balance).
function pruned(s: LedgerState, nowParts: bigint): LedgerState {
  const steps = s.steps
  const from = retainFrom(steps.map(r => r.step), steps.map(r => r.net), nowParts)
  if (from === 0) return s
  const last = steps[from - 1].step
  const kind: StartKind = last.valueRaw === 0n ? 'zero' : 'decayed'
  return { ...s, steps: steps.slice(from), opening: { block: last.block, timestampMs: last.timestampMs, valueRaw: last.valueRaw, kind } }
}

export async function refreshWithdrawLimitLedger(): Promise<void> {
  if (refreshInFlight) return refreshInFlight
  refreshInFlight = (async () => {
    const chain = withdrawLimitChainState()
    if (!chain) return
    if (!chain.withdraw) { state = null; view = null; generation++; return }
    const started = Date.now()
    rpcRoundTrips = 0
    let chReads = 0
    try {
      if (!assetTypes || cycles % REGISTRY_EVERY_CYCLES === 0) assetTypes = await loadAssetTypes(chain.blockHash)
      cycles++
      const map = new BlockMap(client)
      const topBlock = { height: chain.block, hash: chain.blockHash, ts: Math.floor(chain.nowMs / 1000) }
      const [topPoint] = await readPoints([topBlock])
      const top = { block: chain.block, point: topPoint }
      let next: LedgerState
      let walked = 0
      if (state && state.top.block === top.block) {
        next = state
      } else if (state && state.top.block < top.block && top.block - state.top.block <= MAX_WALK_BLOCKS) {
        await map.load(state.top.block - 4, top.block)
        const { changes } = await walkChanges(map, top, state.top)
        walked = changes.length
        const { records, chReads: r } = await attributeChanges(changes, chain, assetTypes)
        chReads += r
        next = { ...state, steps: [...state.steps, ...records], top }
      } else {
        await map.load(Math.max(1, top.block - BLOCK_MAP_CHUNK), top.block)
        const { changes, bottom, kind } = await walkChanges(map, top, null)
        walked = changes.length
        const { records, chReads: r } = await attributeChanges(changes, chain, assetTypes)
        chReads += r
        const bottomTs = bottom.point.stampMs
        next = { steps: records, opening: { block: bottom.block, timestampMs: bottomTs, valueRaw: bottom.point.valueRaw, kind: kind ?? 'horizon' }, top }
      }
      chReads += map.reads
      const lastValue = next.steps.length ? next.steps[next.steps.length - 1].step.valueRaw : next.opening.valueRaw
      if (lastValue !== top.point.valueRaw) throw new Error(`withdraw ledger: replay ends at ${lastValue}, the chain holds ${top.point.valueRaw} at block ${top.block}`)
      const nowParts = nowPartsOf(top.point, chain.nowMs)
      state = pruned(next, nowParts)
      view = await buildView(state, chain)
      if (await enrichPending(view.pending)) view = await buildView(state, chain)
      const held = new Set(state.steps.flatMap(r => r.allocations.flatMap(a => a.candidate?.extrinsicIndex != null ? [enrichKey(r.step.block, a.candidate.extrinsicIndex)] : [])))
      for (const k of enrichments.keys()) if (!held.has(k)) enrichments.delete(k)
      for (const k of enrichFailures.keys()) if (!held.has(k)) enrichFailures.delete(k)
      generation++
      lastError = null
      if (walked) {
        console.log(`[withdraw-ledger] block ${top.block}: ${walked} new change${walked === 1 ? '' : 's'}, ${state.steps.length} held, ${rpcRoundTrips} rpc round trips, ${chReads} ClickHouse reads, ${Date.now() - started} ms`)
      }
    } catch (err) {
      // Keep the previous ledger: it is stale by a cycle, not wrong. A ledger that no
      // longer joins the chain is rebuilt from scratch on the next cycle.
      lastError = err instanceof Error ? err.message : String(err)
      if (/moved under the ledger|replay ends at/.test(lastError)) state = null
      throw err
    }
  })().finally(() => { refreshInFlight = null })
  return refreshInFlight
}

// ── the view ──────────────────────────────────────────────────────────────────

export type BreakdownLink =
  | { kind: 'activity'; slug: 'cross-chain'; id: string }
  | { kind: 'extrinsic'; id: string }
  | { kind: 'event'; id: string }
  | { kind: 'block'; height: number }

export interface WithdrawBreakdownRow {
  blockHeight: number
  /** The block's own time, UTC `YYYY-MM-DD HH:MM:SS`. */
  timestamp: string
  kind: ContributionKind
  direction: 'out' | 'in'
  account: AccountRef | null
  asset: AssetRef | null
  /** The principal operation's amount, raw units of `asset`. */
  amount: string | null
  operations: number
  /** The other chain or bridge: an inbound message's origin, an egress sink's chain, a bridge's origin network. */
  counterparty: string | null
  bridge: string | null
  call: string | null
  extrinsicIndex: number | null
  eventIndex: number | null
  link: BreakdownLink
  /** HDX this contribution added (+) or removed (−) when it happened. */
  valueHdx: number
  valueUsd: number | null
  /** What of it the accumulator still holds now, after every later decay step. */
  remainingHdx: number
  remainingUsd: number | null
  /** One candidate explained its block: the share is the chain's own figure. */
  exact: boolean
}

export interface WithdrawBreakdownAccount {
  account: AccountRef
  remainingHdx: number
  remainingUsd: number | null
  /** Of this side's remaining total. */
  sharePct: number
  contributions: number
}

interface BreakdownView {
  block: number
  nowMs: number
  valueHdx: number
  valueRaw: string
  storedHdx: number
  lastCreditedMs: number | null
  limitHdx: number
  windowMs: number
  usagePct: number | null
  lockedDown: boolean
  span: { fromBlock: number; fromTimestampMs: number | null; startKind: StartKind; changes: number; openingHdx: number; openingFactorPct: number }
  totals: { outflowHdx: number; inflowHdx: number; feesHdx: number; unexplainedHdx: number; roundingHdx: number; exactPct: number }
  hdxUsd: number | null
  rows: WithdrawBreakdownRow[]
  accounts: { outflow: WithdrawBreakdownAccount[]; inflow: WithdrawBreakdownAccount[] }
  /** Contributing extrinsics whose explorer row is not read yet, largest remaining first. */
  pending: { block: number; extrinsic: number; direction: 'out' | 'in'; assetId: number | null }[]
}

const ACCOUNT_LIMIT = 10
const toHdx = (raw: bigint): number => Number(raw) / 10 ** HDX_DECIMALS
const utc = (ms: number): string => new Date(ms).toISOString().slice(0, 19).replace('T', ' ')

function counterpartyOf(kind: ContributionKind, origin: { kind: string; paraId: number | null } | null, sink: string | null): string | null {
  if (kind === 'xcm-in' && origin) {
    if (origin.kind === 'Parent') return 'Polkadot'
    if (origin.kind === 'Sibling' && origin.paraId != null) return parachainName(origin.paraId)
  }
  return sink ? egressSinkChain(sink) : null
}

async function buildView(s: LedgerState, chain: WithdrawLimitChainState): Promise<BreakdownView> {
  const top = s.top.point
  const nowParts = nowPartsOf(top, chain.nowMs)
  const suffix = suffixFactors(s.steps.map(r => r.net.parts), nowParts)
  const valueNowRaw = applyDecay(top.valueRaw, nowParts)
  const openingNowRaw = carry(s.opening.valueRaw, suffix[0])
  const prices = await ensurePrices()
  const hdxUsdNow = prices.get(0)?.price ?? null
  const usdNow = (raw: bigint): number | null => (hdxUsdNow == null ? null : toHdx(raw) * hdxUsdNow)
  const managers = new Map(getWormholeManagers().map(m => [m.manager.toLowerCase(), m]))
  const rows: WithdrawBreakdownRow[] = []
  const rawRemaining: bigint[] = []
  const pending: (BreakdownView['pending'][number] & { abs: bigint })[] = []
  const pendingKeys = new Set<string>()
  let carried = openingNowRaw
  let outRaw = 0n, inRaw = 0n, feesRaw = 0n, unexplainedRaw = 0n, exactAbs = 0n, grossAbs = 0n
  s.steps.forEach((r, i) => {
    const factor = suffix[i + 1]
    for (const a of r.allocations) {
      if (a.shareRaw === 0n) continue
      const remaining = carry(a.shareRaw, factor)
      carried += remaining
      const abs = remaining < 0n ? -remaining : remaining
      grossAbs += abs
      if (a.exact) exactAbs += abs
      if (remaining > 0n) outRaw += remaining; else inRaw -= remaining
      const c = a.candidate
      const kind: ContributionKind = c?.kind ?? 'unexplained'
      if (kind === 'fee') feesRaw -= remaining
      if (kind === 'unexplained') unexplainedRaw += remaining
      const bridgeManager = c?.contracts.map(x => managers.get(x)).find(Boolean) ?? null
      const direction = a.shareRaw > 0n ? 'out' : 'in'
      const enrichable = c != null && c.extrinsicIndex != null && c.kind !== 'fee' && c.kind !== 'hook'
      const key = enrichable ? enrichKey(r.step.block, c.extrinsicIndex!) : null
      const e = key ? enrichments.get(key) : undefined
      if (key && e === undefined && !pendingKeys.has(key)) {
        pendingKeys.add(key)
        pending.push({ block: r.step.block, extrinsic: c!.extrinsicIndex!, direction, assetId: c!.principal?.assetId ?? null, abs })
      }
      const link: BreakdownLink = !c ? { kind: 'block', height: r.step.block }
        : c.kind === 'xcm-in' ? (c.creditEventIndex != null
          ? { kind: 'activity', slug: 'cross-chain', id: `${r.step.block}-e${c.creditEventIndex}` }
          : c.barrierEventIndex != null ? { kind: 'event', id: `${r.step.block}-${c.barrierEventIndex}` } : { kind: 'block', height: r.step.block })
          : e?.activityId ? { kind: 'activity', slug: 'cross-chain', id: e.activityId }
            : c.extrinsicIndex != null ? { kind: 'extrinsic', id: `${r.step.block}-${c.extrinsicIndex}` }
              : { kind: 'block', height: r.step.block }
      const account = e?.who ?? c?.account ?? null
      rows.push({
        blockHeight: r.step.block,
        timestamp: utc(r.step.blockTimestampMs),
        kind,
        direction,
        account: account ? accountRef(account) : null,
        asset: c?.principal ? displayDescriptor(c.principal.assetId) : null,
        amount: c?.principal ? c.principal.amount.toString() : null,
        operations: c?.ops.length ?? 0,
        counterparty: c ? (e?.counterparty ?? bridgeManager?.originChainName ?? counterpartyOf(c.kind, c.origin, c.sink)) : null,
        bridge: e?.bridge ?? (bridgeManager ? 'Wormhole' : null),
        call: c?.extrinsicIndex != null ? (r.callNames.get(c.extrinsicIndex) ?? null) : null,
        extrinsicIndex: c?.extrinsicIndex ?? null,
        eventIndex: c?.eventIndex ?? null,
        link,
        valueHdx: toHdx(a.shareRaw),
        valueUsd: r.hdxUsdAtHour == null ? null : Number((a.shareRaw * r.hdxUsdAtHour) / HDX_UNIT) / 1e12,
        remainingHdx: toHdx(remaining),
        remainingUsd: usdNow(remaining),
        exact: a.exact,
      })
      rawRemaining.push(remaining)
    }
  })
  const roundingRaw = valueNowRaw - carried

  // Accounts, each side on its own: what an account's outflows still hold, and what
  // its arrivals still take off. An unexplained remainder has no account.
  const sides = { outflow: new Map<string, { raw: bigint; n: number; ref: AccountRef }>(), inflow: new Map<string, { raw: bigint; n: number; ref: AccountRef }>() }
  rows.forEach((row, i) => {
    if (!row.account) return
    const raw = rawRemaining[i]
    if (raw === 0n) return
    const side = raw > 0n ? sides.outflow : sides.inflow
    const prev = side.get(row.account.accountId) ?? { raw: 0n, n: 0, ref: row.account }
    prev.raw += raw < 0n ? -raw : raw
    prev.n += 1
    side.set(row.account.accountId, prev)
  })
  const ranked = (m: Map<string, { raw: bigint; n: number; ref: AccountRef }>, total: bigint): WithdrawBreakdownAccount[] =>
    [...m.values()].sort((a, b) => (b.raw > a.raw ? 1 : b.raw < a.raw ? -1 : 0)).slice(0, ACCOUNT_LIMIT).map(e => ({
      account: e.ref,
      remainingHdx: toHdx(e.raw),
      remainingUsd: usdNow(e.raw),
      sharePct: total > 0n ? Number((e.raw * 1_000_000n) / total) / 10_000 : 0,
      contributions: e.n,
    }))
  const w = chain.withdraw!
  return {
    block: s.top.block,
    nowMs: chain.nowMs,
    valueHdx: toHdx(valueNowRaw),
    valueRaw: valueNowRaw.toString(),
    storedHdx: toHdx(top.valueRaw),
    lastCreditedMs: top.stampMs || null,
    limitHdx: toHdx(w.limitRaw),
    windowMs: top.windowMs,
    usagePct: w.limitRaw > 0n ? Number((valueNowRaw * 1_000_000n) / w.limitRaw) / 10_000 : null,
    lockedDown: lockedAt(top, chain.nowMs),
    span: {
      fromBlock: s.opening.block,
      fromTimestampMs: s.opening.timestampMs || null,
      startKind: s.opening.kind,
      changes: s.steps.length,
      openingHdx: toHdx(openingNowRaw),
      openingFactorPct: Number((suffix[0] * PERBILL * 100n) / FACTOR_SCALE) / 1e9,
    },
    totals: {
      outflowHdx: toHdx(outRaw),
      inflowHdx: toHdx(inRaw),
      feesHdx: toHdx(feesRaw),
      unexplainedHdx: toHdx(unexplainedRaw),
      roundingHdx: toHdx(roundingRaw),
      exactPct: grossAbs > 0n ? Number((exactAbs * 1_000_000n) / grossAbs) / 10_000 : 100,
    },
    hdxUsd: hdxUsdNow,
    rows,
    accounts: { outflow: ranked(sides.outflow, outRaw), inflow: ranked(sides.inflow, inRaw) },
    pending: pending.sort((x, y) => (y.abs > x.abs ? 1 : y.abs < x.abs ? -1 : 0)).map(({ abs: _abs, ...p }) => p),
  }
}

// ── the route's read ──────────────────────────────────────────────────────────

export interface WithdrawBreakdownQuery {
  dir: 'all' | 'out' | 'in'
  kind: 'transfers' | 'fees' | 'all'
  sort: 'remaining' | 'time'
  offset: number
  limit: number
}

export type WithdrawBreakdown =
  | { status: 'building' | 'unconfigured'; generation: number; error: string | null }
  | (Omit<BreakdownView, 'rows' | 'pending'> & {
    status: 'ready'
    generation: number
    asOfBlock: number
    asOfTimestamp: string
    rows: WithdrawBreakdownRow[]
    total: number
    offset: number
    limit: number
  })

export function getWithdrawLimitBreakdown(q: WithdrawBreakdownQuery): WithdrawBreakdown {
  const chain = withdrawLimitChainState()
  if (chain && !chain.withdraw) return { status: 'unconfigured', generation, error: null }
  const v = view
  if (!v) return { status: 'building', generation, error: lastError }
  let rows = v.rows
  if (q.kind === 'transfers') rows = rows.filter(r => r.kind !== 'fee')
  else if (q.kind === 'fees') rows = rows.filter(r => r.kind === 'fee')
  if (q.dir !== 'all') rows = rows.filter(r => r.direction === q.dir)
  rows = q.sort === 'time'
    ? [...rows].sort((a, b) => b.blockHeight - a.blockHeight || (b.eventIndex ?? 0) - (a.eventIndex ?? 0))
    : [...rows].sort((a, b) => Math.abs(b.remainingHdx) - Math.abs(a.remainingHdx) || b.blockHeight - a.blockHeight)
  const { rows: _all, pending: _pending, ...rest } = v
  void _all; void _pending
  return {
    ...rest,
    status: 'ready',
    generation,
    asOfBlock: v.block,
    asOfTimestamp: new Date(v.nowMs).toISOString(),
    rows: rows.slice(q.offset, q.offset + q.limit),
    total: rows.length,
    offset: q.offset,
    limit: q.limit,
  }
}

import { blake2AsU8a } from '@polkadot/util-crypto'
import { compactToU8a, stringToU8a, u8aConcat, u8aToHex } from '@polkadot/util'
import type { ClickHouseClient } from '../db/client.ts'
import { cached } from './cache.ts'
import { pollsDroppedAt } from './convictionState.ts'
import { convictionName, decodeVoteByte, weightedVotePower } from './convictionWeight.ts'
import { assetDescriptor } from './explorerAssets.ts'
import { accountRef, applyVoteTimeUsd, indexedRawHead, nestedRemovalRefs, nestedVoteInfos, removalRefsFromPermitData, voteFromPermitData, type AccountRef, type AssetRef } from './explorerService.ts'
import { RARE_EVENT_REORG_MARGIN_BLOCKS, RareEventLedger } from './rareEventLedger.ts'
import { referendumTitleFor } from './referendumTitleService.ts'
import { onBehalfActorsFor } from './onBehalfActors.ts'
import { pendingNodeApi } from './pendingHeadService.ts'
import { curveCrossingX, curveDelayPerbill, curveThresholdPerbill, mulCeilPerbill, PERBILL, perbillOfRational, trackById, undecidingTimeoutBlocks, type TrackDef } from './referendaTracks.ts'

// Governance referendum detail.
//
// Hydration has voted through two pallets and both index from 0 — Democracy
// (refIndex 0-206) and OpenGov/Referenda (pollIndex 0-369) — so a referendum is
// only ever identified by the PAIR (pallet, index). Indexing by number alone would
// merge two unrelated referenda.
export type ReferendumPallet = 'opengov' | 'democracy'

const HDX_ASSET_ID = 0

// First block that emitted ConvictionVoting.Voted. Vote CALLS predate it by ~534k
// blocks, so referenda decided before this point are only visible through the calls.
export const CONVICTION_VOTED_FIRST_BLOCK = 7_175_436

export { convictionName, convictionTenths, decodeVoteByte, weightedVotePower } from './convictionWeight.ts'

export type VoteKind = 'Standard' | 'Split' | 'SplitAbstain'

export interface ReferendumVoter {
  account: AccountRef | null
  kind: VoteKind
  // Aye/Nay for a Standard vote; Split votes back both sides at once and carry no
  // conviction, so they are their own side rather than being forced into one.
  side: 'Aye' | 'Nay' | 'Split' | 'SplitAbstain'
  conviction: string | null
  convictionIndex: number | null
  balance: string
  ayeBalance: string
  nayBalance: string
  abstainBalance: string
  // Conviction-weighted power, planck. Split/SplitAbstain carry no conviction, which the
  // pallets read as Conviction::None — so each leg weighs 0.1x, not its plain balance.
  weightedAye: string
  weightedNay: string
  weighted: string
  valueUsd: number | null
  blockHeight: number
  eventIndex: number
  extrinsicIndex: number | null
  timestamp: string
  removed: boolean
}

export interface ReferendumTally { ayes: string; nays: string; support: string | null }

// The chain's own tally, lifted off a lifecycle event, carrying the provenance that
// decides whether it is still true.
//
// `final` marks a tally from a CONCLUDING event — the referendum's last word, and the
// figure to present. While a referendum is still running the only tally-bearing event
// is Referenda.DecisionStarted, whose tally is a snapshot taken as the decision period
// opened; every vote cast afterwards is missing from it. The pallet keeps the live
// tally in Referenda.ReferendumInfoFor storage, which is not indexed, so a running
// referendum has no current chain tally at all and the consumer must fall back to what
// the indexed votes add up to rather than show a figure that has stopped moving.
export interface OnChainTally extends ReferendumTally {
  final: boolean
  blockHeight: number
  timestamp: string
}

export interface ReferendumDetail {
  pallet: ReferendumPallet
  index: number
  title: string | null
  // Who signed the submit extrinsic (OpenGov only; Democracy proposals were
  // tabled from a queue and name no single submitter).
  proposer: AccountRef | null
  track: number | null
  proposalHash: string | null
  // The proposal's actual call, decoded from its preimage by the referendum-proposals
  // service (SCALE bytes need runtime metadata, which only the indexer has). Null when
  // the preimage has not been decoded yet — the page then shows the hash alone rather
  // than implying the referendum has no proposal.
  proposalCall: { pallet: string; callName: string; args: unknown; encoded: string | null; byteLength: number; decodeError: string | null } | null
  status: string
  // How the approved call's enactment went (OpenGov only, null until it runs).
  enactment: ReferendumEnactmentOutcome | null
  submittedAt: { blockHeight: number; extrinsicIndex: number | null; timestamp: string } | null
  concludedAt: { blockHeight: number; extrinsicIndex: number | null; timestamp: string } | null
  asset: AssetRef
  // The chain's own tally from the lifecycle event, already conviction-weighted and
  // inclusive of delegated power. Authoritative only where `final` says so — see
  // OnChainTally.
  //
  // Only OpenGov has one. Referenda.DecisionStarted carries a `tally`, as do the
  // concluding Confirmed/Rejected/Cancelled/TimedOut; ConfirmStarted does NOT (all 337
  // of them on this chain carry none). The Democracy pallet carries none on any event
  // (Started{refIndex,threshold}, Passed{refIndex}, NotPassed{refIndex},
  // Cancelled{refIndex}, Executed{refIndex,result}) and keeps its Tally only inside
  // Democracy::ReferendumInfoOf while the referendum is Ongoing, replacing it with
  // Finished{approved,end} at the close. So this is null for every Democracy referendum
  // and the consumer must present `directTally` as what it is.
  onChainTally: OnChainTally | null
  // What the indexed per-account votes add up to: the chain's DIRECT tally, excluding
  // delegated power. Verified account-by-account against Democracy::VotingOf at the last
  // block before the close — for referendum 61 the 22 counted votes reproduce the chain's
  // own non-delegated ayes (14669791677216312056) exactly, and the whole remaining gap to
  // the chain tally (142267191677216312056) is the inbound delegation of four voters.
  //
  // This is the only current figure a RUNNING referendum has, because the chain
  // publishes no tally event while it runs (see OnChainTally).
  directTally: {
    ayes: string
    nays: string
    rawAyes: string
    rawNays: string
    // Pre-conviction capital backing the referendum, the same quantity the pallet
    // calls `support`: aye capital plus abstain capital, nays excluded.
    support: string
    ayeVoters: number
    nayVoters: number
    splitVoters: number
    voters: number
  }
  // onChainTally minus directTally, and only where the chain tally is FINAL. Delegated
  // voting power produces no Voted event of its own, so it can only ever show up as
  // this residual — reported rather than silently folded into a voter's own weight.
  indirectTally: ReferendumTally | null
  voters: ReferendumVoter[]
  votesShown: number
  votesTotal: number
  // Every lifecycle event, in block order — the referendum's own history, from
  // submission through deposits and phase changes to the deposit refunds that
  // trail the conclusion. Already loaded to derive `status`; here it is shown.
  timeline: ReferendumTimelineEntry[]
  /** The timeline's scheduled-execution rows stop short of the full chain (see MAX_CHAIN_*). */
  timelineTruncated: boolean
  // The track's parameters (OpenGov only; Democracy predates tracks). Present
  // for concluded referenda too — the name belongs in the header regardless.
  trackInfo: ReferendumTrackRef | null
  // The pallet's CURRENT tally, read live from Referenda.ReferendumInfoFor —
  // the figure the lifecycle events cannot carry while the referendum runs (see
  // OnChainTally). Conviction-weighted and inclusive of delegated power, like
  // the final tally. Null when the referendum is concluded (the concluding
  // event's tally is the last word), the storage read is unavailable, or the
  // pallet is Democracy.
  liveTally: LiveReferendumTally | null
  // Where the referendum stands in its track's lifecycle and when each phase
  // ends, for the progress strip. Null once concluded (and for Democracy).
  progress: ReferendumProgress | null
}

export interface ReferendumTimelineEntry {
  event: string
  blockHeight: number
  extrinsicIndex: number | null
  timestamp: string
  // Only on the enactment entry, and only when the event said which it was: whether the
  // approved call ran (`ok`), ran and errored (`failed`), or was never available to run
  // (`unavailable`). Absent everywhere else, including on an enactment event whose result
  // could not be read — an unreadable result is not a failed one.
  outcome?: ReferendumEnactmentOutcome
  // Present on the rows the enactment set in motion rather than performed itself — the
  // anonymous scheduler tasks its call filed (see loadEnactmentChain). `depth` is 1 for a
  // task the enactment filed directly, 2 for one that task filed, and so on. A task that has
  // not run carries the block it is due in as its blockHeight and no timestamp, so it sorts
  // where it is expected to happen.
  scheduled?: { depth: number; state: ScheduledExecutionState }
}

export type ReferendumEnactmentOutcome = 'ok' | 'failed' | 'unavailable'

/**
 * What became of a scheduled execution. `ran` carries the dispatch's own outcome alongside it;
 * `cancelled` saw the cancellation; `pending` is still ahead of the indexed head. `dropped` is
 * the honest remainder: its block has passed and no dispatch is indexed for it, which is what a
 * cancellation in an earlier block looks like from the due block — see loadEnactmentChain.
 */
export type ScheduledExecutionState = 'ran' | 'pending' | 'cancelled' | 'dropped'

export interface ReferendumTrackRef {
  id: number
  name: string
  // Parachain blocks, straight from the runtime constant. The UI turns them
  // into durations with the nominal slot time, never a pinned seconds-per-block.
  preparePeriod: number
  decisionPeriod: number
  confirmPeriod: number
  minEnactmentPeriod: number
  decisionDeposit: string
}

export interface LiveReferendumTally {
  ayes: string
  nays: string
  support: string
  // balances.totalIssuance at the same read — the denominator the pallet's own
  // support curve divides by. Null if that read failed independently.
  electorate: string | null
}

// One gauge of the two OpenGov thresholds: where the referendum stands against
// the track curve at this moment of the decision period. Perbill (1e9 = 100%).
export interface ReferendumGauge {
  // Null when no figure exists to compare (no live tally and no indexed votes).
  currentPerbill: number | null
  thresholdPerbill: number
  passing: boolean | null
  // What `currentPerbill` was computed from. 'chain' is ReferendumInfoFor's own
  // tally; 'attributed' is the indexed direct votes, which miss delegated power.
  source: 'chain' | 'attributed' | null
}

export interface ReferendumProgress {
  phase: 'preparing' | 'deciding' | 'confirming'
  decisionDepositPlaced: boolean
  submittedBlock: number
  decisionStartBlock: number | null
  // decisionStart + the track's decisionPeriod: when deciding stops — approval
  // by then or rejection. A confirmation straddling this boundary runs on.
  decisionEndBlock: number | null
  confirmStartBlock: number | null
  confirmEndBlock: number | null
  // Preparing only: the earliest block deciding can begin (submitted +
  // preparePeriod; an occupied track can hold it longer), and the block the
  // pallet times the referendum out if the decision deposit never arrives.
  earliestDecisionBlock: number | null
  timeoutBlock: number | null
  approval: ReferendumGauge | null
  support: ReferendumGauge | null
  // Where the referendum is HEADED, not just where it stands: OpenGov's bars
  // decay over the decision period, so trailing them today is the healthy
  // normal. 'passing' clears both bars now; 'on-track' will clear them by
  // `confirmableAtBlock` if the tally holds; 'short' cannot clear them by the
  // period's end without new votes.
  projection: {
    state: 'passing' | 'on-track' | 'short'
    confirmableAtBlock: number | null
  } | null
}

let client: ClickHouseClient
export function initGovernanceService(c: ClickHouseClient): void { client = c }


export function parseReferendumPallet(value: unknown): ReferendumPallet | null {
  return value === 'opengov' || value === 'democracy' ? value : null
}

// A CONCLUDED OpenGov referendum's outcome word. Ordered most-final first so a
// referendum that was confirmed and later refunded still reads as approved. A
// running referendum never reaches this list — its word comes from the phase
// walk below, which is the only place the running lifecycle is interpreted.
const OPENGOV_STATUS: [string, string][] = [
  ['Referenda.Killed', 'killed'],
  ['Referenda.Cancelled', 'cancelled'],
  ['Referenda.TimedOut', 'timed out'],
  ['Referenda.Rejected', 'rejected'],
  ['Referenda.Approved', 'approved'],
  ['Referenda.Confirmed', 'approved'],
]
const DEMOCRACY_STATUS: [string, string][] = [
  ['Democracy.Vetoed', 'vetoed'],
  ['Democracy.Cancelled', 'cancelled'],
  ['Democracy.Executed', 'executed'],
  ['Democracy.NotPassed', 'not passed'],
  ['Democracy.Passed', 'passed'],
  ['Democracy.Started', 'started'],
]

/**
 * Where a still-running OpenGov referendum stands, from its lifecycle event
 * names in (block, event) order. Null once any concluding event exists: a
 * concluded referendum has no phase, it has an outcome.
 *
 * Confirmation can abort — support dipping below the curve mid-confirm emits
 * Referenda.ConfirmAborted and the referendum falls back to deciding — and then
 * begin again, so "confirming" means the LAST ConfirmStarted with no
 * ConfirmAborted after it, not any ConfirmStarted at all. The positions are
 * indexes into `eventNames`, which `opengovPhase` turns into block heights.
 */
function opengovRunningPhase(eventNames: readonly string[]): {
  phase: 'preparing' | 'deciding' | 'confirming'
  decisionStartAt: number | null
  confirmStartAt: number | null
  decisionDepositPlaced: boolean
} | null {
  if (eventNames.some(isConcludingEvent)) return null
  let decisionStartAt: number | null = null
  let confirmStartAt: number | null = null
  let decisionDepositPlaced = false
  eventNames.forEach((name, at) => {
    if (name === 'Referenda.DecisionStarted') decisionStartAt ??= at
    else if (name === 'Referenda.DecisionDepositPlaced') decisionDepositPlaced = true
    else if (name === 'Referenda.ConfirmStarted') confirmStartAt = at
    else if (name === 'Referenda.ConfirmAborted') confirmStartAt = null
  })
  return {
    phase: confirmStartAt != null ? 'confirming' : decisionStartAt != null ? 'deciding' : 'preparing',
    decisionStartAt,
    confirmStartAt,
    decisionDepositPlaced,
  }
}

/**
 * The status word for one referendum. `eventNames` must be in (block, event)
 * order — a running OpenGov referendum's word comes from the SAME phase walk
 * `opengovPhase` does, so the directory and the detail page cannot disagree
 * about one referendum (reading a ConfirmStarted the chain has since aborted as
 * "confirming" while the page said "deciding" is what a second, order-blind
 * table of running states caused).
 */
export function referendumStatusFrom(pallet: ReferendumPallet, eventNames: string[]): string {
  const seen = new Set(eventNames)
  if (pallet === 'opengov') {
    const running = opengovRunningPhase(eventNames)
    if (running) {
      if (running.phase !== 'preparing') return running.phase
      return seen.has('Referenda.Submitted') ? 'submitted' : 'unknown'
    }
  }
  for (const [event, status] of pallet === 'opengov' ? OPENGOV_STATUS : DEMOCRACY_STATUS) {
    if (seen.has(event)) return status
  }
  return 'unknown'
}

// The event that ENDS the vote. Democracy.Executed is deliberately absent: it is the
// enactment, which fires `delay` blocks after Democracy.Passed (600 blocks for
// referendum 0, 43,200 for referendum 1). Treating it as the conclusion dated the
// referendum to its enactment and stretched the withdrawal window past the close, where
// a remove_vote is only a voter unlocking their balance.
const CONCLUDING_EVENTS = new Set([
  'Referenda.Confirmed', 'Referenda.Approved', 'Referenda.Rejected', 'Referenda.Cancelled',
  'Referenda.TimedOut', 'Referenda.Killed',
  'Democracy.Passed', 'Democracy.NotPassed', 'Democracy.Cancelled', 'Democracy.Vetoed',
])

export function isConcludingEvent(eventName: string): boolean {
  return CONCLUDING_EVENTS.has(eventName)
}

interface LifecycleRow {
  event_name: string
  block_height: number
  extrinsic_index: number | null
  ts: string
  args_json: string
}

// Every lifecycle event for one referendum, from the referendum-first projection
// `referendum_lifecycle_events`.
//
// The referendum is an event argument, so selecting it out of `raw_events` meant matching
// the pallet by name prefix — which, unlike an IN list, the set(200) skip index on
// `event_name` cannot use — and then decoding the index out of args_json on every row the
// scan reached, decompressing the whole table's ZSTD(6) payload to find a few hundred
// matches: 36.3M rows and 1.47 GiB for one cold page, and 1.38 TiB across three days.
// The projection stores the decoded pallet/index and is keyed by them first, so the same
// answer is a point lookup over three granules.
async function loadLifecycle(pallet: ReferendumPallet, index: number): Promise<LifecycleRow[]> {
  const res = await client.query({
    query: `SELECT event_name, block_height, extrinsic_index, toString(block_timestamp) AS ts, args_json
            FROM price_data.referendum_lifecycle_events FINAL
            WHERE pallet = {pallet:String} AND ref_index = {idx:UInt32}
            ORDER BY block_height, event_index`,
    query_params: { pallet, idx: index },
    format: 'JSONEachRow',
  })
  return res.json<LifecycleRow>()
}

// ---- enactment ----

// The scheduler name pallet_referenda gives an approved referendum's enactment:
// `blake2_256(SCALE((ASSEMBLY_ID, "enactment", index)))`, with ASSEMBLY_ID = *b"assembly".
// SCALE of that tuple is the eight ASSEMBLY_ID bytes verbatim ([u8; 8] is fixed-width, so it
// carries no length prefix), then compact-prefixed "enactment", then the index as a
// little-endian u32.
//
// The hash only runs one way, which is why the enactment cannot be projected out of
// raw_events the way the lifecycle events are: a Scheduler event names its task and nothing
// else, so no materialized view can decide which referendum it belongs to. The page computes
// the name it wants instead and reads scheduler_named_dispatches by it.
export function referendumEnactmentTaskId(index: number): string {
  const tag = stringToU8a('enactment')
  const idx = new Uint8Array(4)
  new DataView(idx.buffer).setUint32(0, index, true)
  return u8aToHex(blake2AsU8a(u8aConcat(stringToU8a('assembly'), compactToU8a(tag.length), tag, idx), 256))
}

export interface EnactmentRow {
  event_name: string
  block_height: number
  event_index: number
  extrinsic_index: number | null
  ts: string
  args_json: string
}

// Which of the three things happened to the scheduled call. Null when the event did not say:
// a Scheduler.Dispatched always carries a `result`, so an absent or unparseable one is a data
// fault to surface as "unknown", never to round down to a failure.
export function enactmentOutcomeFrom(eventName: string, argsJson: string): ReferendumEnactmentOutcome | null {
  if (eventName === 'Scheduler.CallUnavailable') return 'unavailable'
  try {
    const kind = (JSON.parse(argsJson) as { result?: { __kind?: unknown } }).result?.__kind
    return kind === 'Ok' ? 'ok' : typeof kind === 'string' ? 'failed' : null
  } catch { return null }
}

// Every referendum's enactment outcome at once, for the directory: the whole dispatch table
// (a few hundred rows) matched against the task ids of every index up to `maxIndex`. Named
// dispatches that are not enactments simply resolve to no index.
export async function loadEnactmentOutcomes(maxIndex: number): Promise<Map<number, { outcome: ReferendumEnactmentOutcome; row: EnactmentRow }>> {
  const res = await client.query({
    query: `SELECT task_id, event_name, block_height, event_index, extrinsic_index, toString(block_timestamp) AS ts, args_json
            FROM price_data.scheduler_named_dispatches FINAL
            ORDER BY block_height, event_index`,
    format: 'JSONEachRow',
  })
  const dispatches = await res.json<EnactmentRow & { task_id: string }>()
  const indexByTask = new Map<string, number>()
  for (let i = 0; i <= maxIndex; i++) indexByTask.set(referendumEnactmentTaskId(i), i)
  const out = new Map<number, { outcome: ReferendumEnactmentOutcome; row: EnactmentRow }>()
  for (const d of dispatches) {
    const index = indexByTask.get(d.task_id)
    const outcome = index == null ? null : enactmentOutcomeFrom(d.event_name, d.args_json)
    // Later rows win: a CallUnavailable that is retried and dispatched next block
    // should read as its dispatch.
    if (index != null && outcome) out.set(index, { outcome, row: { ...d, block_height: Number(d.block_height), event_index: Number(d.event_index) } })
  }
  return out
}

// ---- a referendum's last activity ----

// What does NOT count as activity on a referendum: returning a deposit is the
// pallet settling up after the referendum is over, often long after — referendum
// 33 was decided at 7,050,930 and refunded at 7,262,897 — and one refund batch
// closes dozens at once, which floated every one of them to the top of a list
// sorted by last activity. Everything else does, the enactment and the scheduled
// executions it sets in motion included (referendumLastActivity).
export const NON_ACTIVITY_EVENTS = ['Referenda.DecisionDepositRefunded', 'Referenda.SubmissionDepositRefunded'] as const
const NON_ACTIVITY_EVENTS_SQL = NON_ACTIVITY_EVENTS.map(e => `'${e}'`).join(',')

export interface ActivityMoment { blockHeight: number; timestamp: string }

/** The latest of the moments given (by block), or null when there are none. */
export function latestMoment(moments: readonly (ActivityMoment | null | undefined)[]): ActivityMoment | null {
  let best: ActivityMoment | null = null
  for (const m of moments) if (m && m.blockHeight > 0 && (!best || m.blockHeight > best.blockHeight)) best = m
  return best
}

// The newest scheduled execution an enactment set in motion that has actually run,
// for every enactment at once. Most enactments file nothing, so their blocks are
// read in one batch and only the few that filed a task are walked (loadEnactmentChain);
// a walk whose tasks have all settled cannot change, so it is kept for the process's
// life, while one still waiting on a task is walked again with the directory.
const settledChainActivity = new Map<string, ActivityMoment | null>()
async function scheduledActivityByReferendum(enactments: Map<number, { row: EnactmentRow }>): Promise<Map<number, ActivityMoment>> {
  const out = new Map<number, ActivityMoment>()
  if (!enactments.size) return out
  const byBlock = new Map<number, SchedulerEventRow[]>()
  for (const row of await loadSchedulerEvents([...new Set([...enactments.values()].map(e => e.row.block_height))])) {
    (byBlock.get(row.block_height) ?? byBlock.set(row.block_height, []).get(row.block_height)!).push(row)
  }
  const filing = [...enactments].filter(([, e]) => tasksFiledBy(byBlock.get(e.row.block_height) ?? [], e.row.event_index).length > 0)
  if (!filing.length) return out
  const head = await indexedHead()
  await Promise.all(filing.map(async ([index, e]) => {
    const key = `${index}:${e.row.block_height}:${e.row.event_index}`
    let moment = settledChainActivity.get(key)
    if (moment === undefined) {
      const chain = await loadEnactmentChain(e.row, head)
      moment = ranMoment(chain.entries)
      if (!chain.entries.some(x => x.scheduled?.state === 'pending')) settledChainActivity.set(key, moment)
    }
    if (moment) out.set(index, moment)
  }))
  return out
}

function ranMoment(entries: ReferendumTimelineEntry[]): ActivityMoment | null {
  return latestMoment(entries.filter(x => x.scheduled?.state === 'ran' && x.timestamp).map(x => ({ blockHeight: x.blockHeight, timestamp: x.timestamp })))
}

// The enactment outcome for one OpenGov referendum. A point lookup on the table's ORDER BY
// prefix, so FINAL collapses this task's rows and nothing else. A name is scheduled once and
// consumed on dispatch, so the first row is the enactment.
async function loadEnactment(index: number): Promise<EnactmentRow | null> {
  const res = await client.query({
    query: `SELECT event_name, block_height, event_index, extrinsic_index, toString(block_timestamp) AS ts, args_json
            FROM price_data.scheduler_named_dispatches FINAL
            WHERE task_id = {task:String}
            ORDER BY block_height, event_index`,
    query_params: { task: referendumEnactmentTaskId(index) },
    format: 'JSONEachRow',
  })
  return (await res.json<EnactmentRow>())[0] ?? null
}

// ---- the executions an enactment sets in motion ----

// An enactment's own dispatch is rarely the whole story. A referendum whose call schedules
// further work — a batch that notes a preimage and files it for the next block, a drip that
// files one task per block for a hundred blocks — dispatches Ok at its enactment block while
// everything it was voted through to do happens later, in blocks the timeline never named.
// Referendum 405 is the plain case: enacted at 14,672,011, where it filed one anonymous task
// for 14,672,012, and that block is where its activity is.
//
// Following the chain needs an attribution rule, because an anonymous task carries no name to
// join on. The scheduler runs each due task to completion inside on_initialize and closes it
// with a terminal event, so every event between one terminal event and the next belongs to the
// task that the later one closes. A `Scheduler.Scheduled {when, index}` inside an enactment's
// window was therefore filed BY the enactment, and the task it names is the `Scheduler.Dispatched`
// at block `when` whose `task` is `[when, index]` — an exact identity, not a heuristic.
//
// The one soft edge is a dispatch with no terminal event before it in its block: its window
// opens at the block's first event, so another pallet emitting Scheduler.Scheduled from its own
// on_initialize ahead of the scheduler would be read as the enactment's. Nothing on this chain
// does that — only the scheduler pallet emits the event, and only from a schedule call.
const SCHEDULER_TERMINAL = new Set([
  'Scheduler.Dispatched', 'Scheduler.CallUnavailable',
  // Not emitted by this runtime today, but they close a task the same way if it starts to be.
  'Scheduler.PeriodicFailed', 'Scheduler.RetryFailed', 'Scheduler.PermanentlyOverweight',
])

// How far to follow. A task that files a task that files a task is legitimate; an unbounded
// walk over adversarial data is not. Both caps sit far above anything governance has done —
// the deepest real chain is two levels and the widest enactment filed 105 tasks — and when one
// bites the response says so rather than quietly showing a short list.
const MAX_CHAIN_DEPTH = 8
const MAX_CHAIN_ROWS = 500

// A task that does not fit its due block's weight is carried into a later block and dispatched
// there, still naming its original agenda slot: referendum 257 filed task [11,052,637, 1] and
// the scheduler ran it at 11,052,638. Reading only the due block would report that task as
// never run — the same off-by-one that hid the enactment's own follow-ons. So an unresolved
// task is chased a bounded way past its due block. Both caps keep the extra read small, and it
// only ever runs for tasks the due block did not already account for (1 of 596 on this chain).
const POSTPONE_WINDOW = 100
const MAX_POSTPONED_CHASED = 50

// The indexed head, for deciding whether a scheduled execution is still ahead or has already
// come and gone. Shares the feed's 1.5s cache window, so a page that reads it pays for it once.
async function indexedHead(): Promise<number> {
  return cached('governance:indexed-head', 1_500, async () => {
    const res = await client.query({ query: 'SELECT max(block_height) AS h FROM price_data.blocks', format: 'JSONEachRow' })
    return Number((await res.json<{ h: number }>())[0]?.h ?? 0)
  })
}

interface SchedulerEventRow {
  block_height: number
  event_index: number
  extrinsic_index: number | null
  event_name: string
  ts: string
  args_json: string
}

/** A task's identity in the scheduler's agenda: the block it is due in and its slot there. */
export interface TaskId { when: number; index: number }
const taskKey = (t: TaskId) => `${t.when}:${t.index}`

function taskIdFromArgs(argsJson: string): TaskId | null {
  try {
    const args = JSON.parse(argsJson) as { when?: unknown; index?: unknown; task?: unknown }
    // Scheduled/Canceled name the agenda slot directly; Dispatched/CallUnavailable carry it
    // as the `task` pair.
    if (typeof args.when === 'number' && typeof args.index === 'number') return { when: args.when, index: args.index }
    const task = args.task
    if (Array.isArray(task) && typeof task[0] === 'number' && typeof task[1] === 'number') return { when: task[0], index: task[1] }
    return null
  } catch { return null }
}

/**
 * The tasks a dispatch filed, from its block's scheduler events. The window opens after the
 * previous terminal event — the scheduler runs one due task to completion before starting the
 * next, so nothing before that boundary is this task's doing — and closes at the dispatch
 * itself. Pure, because this attribution IS the feature: get the window wrong and the timeline
 * credits a referendum with another task's work.
 */
export function tasksFiledBy(
  blockRows: Pick<SchedulerEventRow, 'event_index' | 'event_name' | 'args_json'>[],
  dispatchEventIndex: number,
): TaskId[] {
  const opensAfter = blockRows.reduce(
    (max, r) => (r.event_index < dispatchEventIndex && SCHEDULER_TERMINAL.has(r.event_name) ? Math.max(max, r.event_index) : max),
    -1,
  )
  const filed: TaskId[] = []
  for (const r of blockRows) {
    if (r.event_name !== 'Scheduler.Scheduled') continue
    if (r.event_index <= opensAfter || r.event_index >= dispatchEventIndex) continue
    const task = taskIdFromArgs(r.args_json)
    if (task) filed.push(task)
  }
  return filed
}

/** Every scheduler event in these blocks, in order — one keyed read per wave. */
async function loadSchedulerEvents(blocks: number[]): Promise<SchedulerEventRow[]> {
  if (!blocks.length) return []
  const res = await client.query({
    query: `SELECT block_height, event_index, extrinsic_index, event_name,
                   toString(block_timestamp) AS ts, args_json
            FROM price_data.raw_events
            WHERE block_height IN {blocks:Array(UInt32)} AND event_name LIKE 'Scheduler.%'
            ORDER BY block_height, event_index`,
    query_params: { blocks },
    format: 'JSONEachRow',
  })
  return res.json<SchedulerEventRow>()
}

/**
 * The scheduled executions an enactment set in motion, breadth-first from the enactment's own
 * dispatch. Two keyed reads per level: one for the windows that reveal what was filed, one for
 * the blocks those tasks are due in. `truncated` says a cap stopped the walk.
 *
 * A task is resolved from the block it is due in, which is the only block its dispatch can be
 * in. A cancellation is not so placed — `Scheduler.Canceled` fires whenever the cancelling call
 * ran, which may be thousands of blocks earlier — so chasing it would mean scanning the whole
 * span between. A due block that has passed with nothing indexed for it is reported as
 * `dropped` instead: it did not run, and this read cannot say why.
 */
export async function loadEnactmentChain(
  enactment: Pick<EnactmentRow, 'block_height' | 'event_index'>,
  head: number,
): Promise<{ entries: ReferendumTimelineEntry[]; truncated: boolean }> {
  const entries: ReferendumTimelineEntry[] = []
  const seen = new Set<string>()
  let anchors = [{ blockHeight: enactment.block_height, eventIndex: enactment.event_index }]
  let truncated = false

  for (let depth = 1; depth <= MAX_CHAIN_DEPTH && anchors.length; depth++) {
    // What each anchor filed: the Scheduled events in its window.
    const byBlock = new Map<number, SchedulerEventRow[]>()
    for (const row of await loadSchedulerEvents([...new Set(anchors.map(a => a.blockHeight))])) {
      const list = byBlock.get(row.block_height) ?? []
      list.push(row)
      byBlock.set(row.block_height, list)
    }
    const filed: TaskId[] = []
    for (const anchor of anchors) {
      for (const task of tasksFiledBy(byBlock.get(anchor.blockHeight) ?? [], anchor.eventIndex)) {
        if (!seen.has(taskKey(task))) { seen.add(taskKey(task)); filed.push(task) }
      }
    }
    if (!filed.length) break
    if (entries.length + filed.length > MAX_CHAIN_ROWS) { truncated = true; break }

    // How each filed task turned out, read from the block it is due in.
    const outcomeByTask = new Map<string, SchedulerEventRow>()
    const resolve = async (blocks: number[]) => {
      for (const row of await loadSchedulerEvents(blocks)) {
        if (row.event_name === 'Scheduler.Scheduled') continue
        const task = taskIdFromArgs(row.args_json)
        // Earliest wins: a task is dispatched once, and the due block is the authority.
        if (task && !outcomeByTask.has(taskKey(task))) outcomeByTask.set(taskKey(task), row)
      }
    }
    await resolve([...new Set(filed.map(t => t.when))])

    // Anything the due block did not account for may have been carried forward (POSTPONE_WINDOW).
    const postponed = filed.filter(t => !outcomeByTask.has(taskKey(t)) && t.when <= head).slice(0, MAX_POSTPONED_CHASED)
    if (postponed.length) {
      const blocks = new Set<number>()
      for (const t of postponed) for (let b = t.when + 1; b <= t.when + POSTPONE_WINDOW; b++) blocks.add(b)
      await resolve([...blocks])
    }
    const next: { blockHeight: number; eventIndex: number }[] = []
    for (const task of filed) {
      const row = outcomeByTask.get(taskKey(task))
      if (!row || row.event_name === 'Scheduler.Canceled') {
        const state: ScheduledExecutionState = row ? 'cancelled' : task.when > head ? 'pending' : 'dropped'
        entries.push({
          event: row?.event_name ?? 'Scheduler.Scheduled',
          blockHeight: task.when,
          extrinsicIndex: null,
          timestamp: row?.ts ?? '',
          scheduled: { depth, state },
        })
        continue
      }
      const outcome = enactmentOutcomeFrom(row.event_name, row.args_json)
      entries.push({
        event: row.event_name,
        blockHeight: row.block_height,
        extrinsicIndex: row.extrinsic_index,
        timestamp: row.ts,
        ...(outcome ? { outcome } : {}),
        scheduled: { depth, state: 'ran' },
      })
      next.push({ blockHeight: row.block_height, eventIndex: row.event_index })
    }
    if (depth === MAX_CHAIN_DEPTH && next.length) truncated = true
    anchors = next
  }
  return { entries, truncated }
}

// The lifecycle rows and the enactment as one list in block order.
//
// A merge rather than an append: the enactment sits between a referendum's conclusion and the
// deposit refunds that trail it, which can be far later. Referendum 33 was confirmed at
// 7,050,930, its call was already unavailable at 7,051,030, and its submission deposit only
// came back at 7,262,897 — appending would have dated the enactment after that. The sort is
// stable, so same-block lifecycle rows keep the event_index order the query returned them in.
export function referendumTimelineFrom(
  lifecycle: Pick<LifecycleRow, 'event_name' | 'block_height' | 'extrinsic_index' | 'ts'>[],
  enactment: EnactmentRow | null,
  scheduled: ReferendumTimelineEntry[] = [],
): ReferendumTimelineEntry[] {
  const entries: ReferendumTimelineEntry[] = lifecycle.map(row => ({
    event: row.event_name, blockHeight: row.block_height, extrinsicIndex: row.extrinsic_index, timestamp: row.ts,
  }))
  if (enactment) {
    const outcome = enactmentOutcomeFrom(enactment.event_name, enactment.args_json)
    entries.push({
      event: enactment.event_name,
      blockHeight: enactment.block_height,
      extrinsicIndex: enactment.extrinsic_index,
      timestamp: enactment.ts,
      ...(outcome ? { outcome } : {}),
    })
  }
  entries.push(...scheduled)
  return entries.sort((a, b) => a.blockHeight - b.blockHeight)
}

export function tallyFromArgs(argsJson: string): ReferendumTally | null {
  try {
    const tally = (JSON.parse(argsJson) as { tally?: Record<string, unknown> }).tally
    if (!tally) return null
    const str = (v: unknown) => (typeof v === 'string' && /^\d+$/.test(v) ? v : null)
    const ayes = str(tally.ayes), nays = str(tally.nays)
    if (ayes == null || nays == null) return null
    return { ayes, nays, support: str(tally.support) }
  } catch { return null }
}

// The freshest tally the chain itself published, and whether it is the last word.
//
// Reads backwards to the most recent event that carried a tally, then asks what kind
// of event that was. A concluding event's tally is final; a Referenda.DecisionStarted
// tally is a snapshot of the moment the decision period opened, which every later vote
// moves past. Presenting the snapshot as the tally is what showed OpenGov 370 at
// 19211236354479984589 ayes while thirty indexed votes already stood at
// 789522038578859970114.
export function onChainTallyFrom(rows: Pick<LifecycleRow, 'event_name' | 'block_height' | 'ts' | 'args_json'>[]): OnChainTally | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const tally = tallyFromArgs(rows[i].args_json)
    if (!tally) continue
    return { ...tally, final: isConcludingEvent(rows[i].event_name), blockHeight: rows[i].block_height, timestamp: rows[i].ts }
  }
  return null
}

// Which lifecycle phase a still-running OpenGov referendum is in, plus the
// blocks its phases began on. The phase itself comes from `opengovRunningPhase`
// — the one walk of the running lifecycle, shared with `referendumStatusFrom`
// so the directory word and this page's phase are the same reading. Null once
// any concluding event exists (or before the Submitted row is indexed): a
// concluded referendum has no phase to report.
export function opengovPhase(rows: Pick<LifecycleRow, 'event_name' | 'block_height'>[]): {
  phase: 'preparing' | 'deciding' | 'confirming'
  submittedBlock: number
  decisionStartBlock: number | null
  confirmStartBlock: number | null
  decisionDepositPlaced: boolean
} | null {
  const running = opengovRunningPhase(rows.map(row => row.event_name))
  if (!running) return null
  const submitted = rows.find(row => row.event_name === 'Referenda.Submitted')
  if (!submitted) return null
  return {
    phase: running.phase,
    submittedBlock: submitted.block_height,
    decisionStartBlock: running.decisionStartAt == null ? null : rows[running.decisionStartAt].block_height,
    confirmStartBlock: running.confirmStartAt == null ? null : rows[running.confirmStartAt].block_height,
    decisionDepositPlaced: running.decisionDepositPlaced,
  }
}

// The live tally out of Referenda.ReferendumInfoFor, plus the total issuance its
// support share divides by. This is the ONE figure a running referendum has that
// the indexed events cannot supply (see OnChainTally) — conviction-weighted,
// delegation included, current as of the read.
//
// A single storage read against the pending layer's already-connected node,
// held for the same window as the running-referendum detail cache and requested
// only for referenda with no concluding event — at most the few a track-capped
// chain can have deciding at once, so this stays a bounded point read, not
// request-time RPC fan-out. Null (never a guess) when the pending layer is
// down, the referendum is not Ongoing on chain, or the shape surprises.
async function liveReferendumState(index: number): Promise<LiveReferendumTally | null> {
  return cached(`explorer:referendum:live:${index}`, RUNNING_TTL_MS, async () => {
    const api = pendingNodeApi()
    if (!api) return null
    try {
      const info = (await api.query.referenda.referendumInfoFor(index)).toJSON() as
        { ongoing?: { tally?: { ayes?: unknown; nays?: unknown; support?: unknown } } } | null
      const tally = info?.ongoing?.tally
      if (!tally) return null
      // polkadot.js JSON renders u128s above 2^53 as 0x-hex, smaller ones as numbers.
      const planck = (value: unknown): string | null => {
        if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value)
        if (typeof value === 'string' && /^(0x[0-9a-fA-F]+|\d+)$/.test(value)) return BigInt(value).toString()
        return null
      }
      const ayes = planck(tally.ayes), nays = planck(tally.nays), support = planck(tally.support)
      if (ayes == null || nays == null || support == null) return null
      // The support curve divides by ACTIVE issuance (pallet_conviction_voting
      // tallies against Currency::active_issuance = total − inactive), not total.
      // On this chain the inactive share is ~2.18B of 6.42B HDX, so using total
      // understated every support figure by a third.
      const electorate = await Promise.all([api.query.balances.totalIssuance(), api.query.balances.inactiveIssuance()])
        .then(([total, inactive]) => {
          const t = planck(total.toJSON()), i = planck(inactive.toJSON())
          return t == null ? null : (BigInt(t) - BigInt(i ?? '0')).toString()
        })
        .catch(() => null)
      return { ayes, nays, support, electorate }
    } catch {
      return null
    }
  })
}

// The two Subsquare-style gauges and the phase-boundary blocks, computed from
// the lifecycle, the track constants and the head block. The threshold curves
// take x = the elapsed fraction of the decision period; before deciding starts
// there is no x and the gauges stay null.
export function progressFrom(
  phaseInfo: NonNullable<ReturnType<typeof opengovPhase>>,
  track: TrackDef,
  headBlock: number,
  live: LiveReferendumTally | null,
  direct: Pick<ReferendumDetail['directTally'], 'ayes' | 'nays' | 'support'>,
): ReferendumProgress {
  const { phase, submittedBlock, decisionStartBlock, confirmStartBlock, decisionDepositPlaced } = phaseInfo
  let approval: ReferendumGauge | null = null
  let support: ReferendumGauge | null = null
  if (decisionStartBlock != null && track.decisionPeriod > 0) {
    const x = Math.round(Math.min(Math.max(headBlock - decisionStartBlock, 0), track.decisionPeriod) / track.decisionPeriod * PERBILL)
    const gauge = (curve: TrackDef['minApproval'], current: number | null, source: ReferendumGauge['source']): ReferendumGauge => {
      const thresholdPerbill = curveThresholdPerbill(curve, x)
      return { currentPerbill: current, thresholdPerbill, passing: current == null ? null : current >= thresholdPerbill, source: current == null ? null : source }
    }
    if (live) {
      approval = gauge(track.minApproval, perbillOfRational(big(live.ayes), big(live.ayes) + big(live.nays)), 'chain')
      support = gauge(track.minSupport, live.electorate ? perbillOfRational(big(live.support), big(live.electorate)) : null, 'chain')
    } else {
      // The indexed direct votes: the chain's tally minus delegated power. The
      // support share needs the electorate, which only the live read carries,
      // so without it the support gauge shows the bar it must clear alone.
      approval = gauge(track.minApproval, perbillOfRational(big(direct.ayes), big(direct.ayes) + big(direct.nays)), 'attributed')
      support = gauge(track.minSupport, null, null)
    }
  }
  // The projection: with both currents known, find when the decaying bars meet
  // them. The crossing x is the LATER of the two gauges' crossings; a crossing
  // past the period end (or a gauge below its end-of-period floor) is 'short'.
  let projection: ReferendumProgress['projection'] = null
  if (decisionStartBlock != null && approval?.currentPerbill != null && support?.currentPerbill != null) {
    if (approval.passing && support.passing) {
      projection = { state: 'passing', confirmableAtBlock: null }
    } else {
      const crossA = curveCrossingX(track.minApproval, approval.currentPerbill)
      const crossS = curveCrossingX(track.minSupport, support.currentPerbill)
      if (crossA == null || crossS == null) {
        projection = { state: 'short', confirmableAtBlock: null }
      } else {
        // The block the pallet itself schedules (Referenda::decision_time):
        // since + max(delay(approval), delay(support)).mul_ceil(decision period),
        // with Curve::delay's own rounding — the bisection above only says WHETHER
        // the bars are crossed in time; its x can land a block or two early.
        const delay = Math.max(curveDelayPerbill(track.minApproval, approval.currentPerbill), curveDelayPerbill(track.minSupport, support.currentPerbill))
        const block = decisionStartBlock + mulCeilPerbill(delay, track.decisionPeriod)
        projection = { state: 'on-track', confirmableAtBlock: Math.max(block, headBlock + 1) }
      }
    }
  }
  return {
    phase,
    decisionDepositPlaced,
    submittedBlock,
    decisionStartBlock,
    decisionEndBlock: decisionStartBlock != null ? decisionStartBlock + track.decisionPeriod : null,
    confirmStartBlock,
    confirmEndBlock: confirmStartBlock != null ? confirmStartBlock + track.confirmPeriod : null,
    earliestDecisionBlock: decisionStartBlock == null ? submittedBlock + track.preparePeriod : null,
    timeoutBlock: decisionStartBlock == null && !decisionDepositPlaced ? submittedBlock + undecidingTimeoutBlocks() : null,
    approval,
    support,
    projection,
  }
}

export interface VoteEventRow {
  block_height: number
  event_index: number
  extrinsic_index: number | null
  ts: string
  who: string
  kind: string
  vote_byte: number
  balance: string
  aye: string
  nay: string
  abstain: string
  removed: number
}

interface VoteCallRow {
  block_height: number
  extrinsic_index: number | null
  ts: string
  who: string
  kind: string
  vote_byte: number
  balance: string
  aye: string
  nay: string
  abstain: string
}

// Successful vote CALLS one referendum's own index names, from the referendum-first
// projection `governance_vote_calls`.
//
// The index is a call argument, so resolving it from `raw_calls` means reading
// `args_json` — and that column averages ~11 KB per row across every call on the
// chain. A vote call is scattered through the window rather than clustered, so
// nearly every granule holds one and the read degenerates into the whole window's
// call JSON: 2.5 GiB and 3.66 GiB of peak memory for referendum 204, over the 3.73
// GiB request ceiling, which is why 21, 113 and 204 answered HTTP 500. The
// projection stores the decoded index and payload and is keyed by (pallet,
// ref_index) first, so the same answer is a few KB.
async function loadVoteCalls(pallet: ReferendumPallet, index: number, fromBlock: number, toBlock: number): Promise<VoteCallRow[]> {
  const res = await client.query({
    query: `SELECT block_height, extrinsic_index, toString(block_timestamp) AS ts,
                   who, vote_kind AS kind, vote_byte, balance, aye, nay, abstain
            FROM price_data.governance_vote_calls
            WHERE pallet = {pallet:String} AND ref_index = {idx:UInt32}
              AND call_name = {call:String} AND success = 1
              AND block_height >= {from:UInt32} AND block_height <= {to:UInt32}
              AND extrinsic_index IS NOT NULL
            ORDER BY block_height, extrinsic_index, call_address`,
    query_params: {
      pallet, idx: index, from: fromBlock, to: toBlock,
      call: pallet === 'opengov' ? 'ConvictionVoting.vote' : 'Democracy.vote',
    },
    format: 'JSONEachRow',
  })
  return res.json<VoteCallRow>()
}

export interface ExtrinsicVoteCount { block_height: number; extrinsic_index: number; n: number }

// Vote extrinsics whose ConvictionVoting.Voted events a direct vote call does NOT
// account for — the only ones whose referendum has to be recovered by decoding a
// wrapper payload.
//
// Compared by COUNT per extrinsic rather than by presence, because an extrinsic can
// carry several votes: `Utility.batch` items are indexed as their own call rows, so a
// batch of five votes has five. An extrinsic with as many successful vote calls as
// Voted events is therefore fully explained, whichever referenda those votes name —
// including votes on OTHER referenda, which is what made this set 2,755 extrinsics
// wide for referendum 204 when it was computed as "not one of THIS referendum's own
// calls". Across all history 67,766 Voted events resolve to 66,254 direct calls,
// leaving exactly the 1,512 wrapped votes, and no extrinsic mixes the two.
export function unexplainedVoteKeys(voted: ExtrinsicVoteCount[], calls: ExtrinsicVoteCount[]): Set<string> {
  const explained = new Map<string, number>()
  for (const row of calls) explained.set(`${row.block_height}:${row.extrinsic_index}`, Number(row.n))
  const keys = new Set<string>()
  for (const row of voted) {
    const key = `${row.block_height}:${row.extrinsic_index}`
    if (Number(row.n) > (explained.get(key) ?? 0)) keys.add(key)
  }
  return keys
}

const HIDDEN_ACTS = {
  vote: { events: 'price_data.vote_activity', event: 'ConvictionVoting.Voted', calls: ['ConvictionVoting.vote'] },
  // VoteRemoved lives only in raw_events — vote_activity carries the Voted events, not
  // the removals.
  removal: { events: 'price_data.raw_events', event: 'ConvictionVoting.VoteRemoved', calls: ['ConvictionVoting.remove_vote', 'ConvictionVoting.remove_other_vote', 'ConvictionVoting.force_remove_vote'] },
}
/** The extrinsics of [fromBlock, toBlock] whose votes, or whose removals, a wrapper hides (unexplainedVoteKeys). */
type HiddenActs = (act: keyof typeof HIDDEN_ACTS, fromBlock: number, toBlock: number) => Promise<Set<string>>

// Both counts per extrinsic, where they differ: an extrinsic with as many events as calls
// is explained, whatever window it is asked in.
//
// The null filter reads the SOURCE column through the table alias, not the bare
// name: a SELECT alias outranks the column it shadows for the rest of its own
// statement, so an unqualified `extrinsic_index IS NOT NULL` beside
// `toUInt32(extrinsic_index) AS extrinsic_index` tests the converted value
// instead of the column.
const readHiddenActs: HiddenActs = async (act, fromBlock, toBlock) => {
  const { events, event, calls } = HIDDEN_ACTS[act]
  const side = (table: string, isCall: 0 | 1, predicate: string) => `
              SELECT t.block_height AS block_height, toUInt32(t.extrinsic_index) AS extrinsic_index, ${isCall} AS is_call
              FROM ${table} AS t
              WHERE ${predicate}
                AND t.block_height >= {from:UInt32} AND t.block_height <= {to:UInt32}
                AND t.extrinsic_index IS NOT NULL`
  const res = await client.query({
    query: `SELECT block_height, extrinsic_index, countIf(is_call = 0) AS n, countIf(is_call = 1) AS explained FROM (${side(events, 0, 'event_name = {event:String}')}
              UNION ALL${side('price_data.governance_vote_calls', 1, `pallet = 'opengov' AND call_name IN {calls:Array(String)} AND success = 1`)}
            ) GROUP BY block_height, extrinsic_index HAVING n != explained`,
    query_params: { event, calls, from: fromBlock, to: toBlock }, format: 'JSONEachRow',
  })
  const rows = await res.json<ExtrinsicVoteCount & { explained: number }>()
  return unexplainedVoteKeys(rows, rows.map(row => ({ ...row, n: row.explained })))
}

/**
 * The same answers out of one read of all history per act, for a caller that walks many
 * concluded referenda: their windows overlap, and each alone would count its blocks again.
 * It states the chain as of its first use, so it is made per walk and never kept.
 */
export function hiddenActsOfAllHistory(): HiddenActs {
  const all = new Map<keyof typeof HIDDEN_ACTS, Promise<Set<string>>>()
  return async (act, fromBlock, toBlock) => {
    if (!all.has(act)) all.set(act, readHiddenActs(act, 0, 0xffff_ffff))
    return new Set([...await all.get(act)!].filter(key => {
      const block = Number(key.split(':')[0])
      return block >= fromBlock && block <= toBlock
    }))
  }
}

// Top-level calls whose args can hide a ConvictionVoting call — the only place a wrapped
// vote or removal names its poll, because `raw_calls` keeps no row for the nested call.
const WRAPPER_CALL_NAMES = [
  'MultiTransactionPayment.dispatch_permit', 'Proxy.proxy', 'Proxy.proxy_announced',
  'Utility.batch', 'Utility.batch_all', 'Utility.force_batch', 'Multisig.as_multi',
  'Multisig.as_multi_threshold_1', 'Ethereum.transact',
]

// The (block, extrinsic) pairs that voted on this referendum.
//
// Democracy.Voted names its referendum in the event, so those need no lookup at
// all. ConvictionVoting.Voted does NOT: the index lives on the call. A direct
// ConvictionVoting.vote call row covers 66,254 of 67,766 conviction votes (97.8%);
// the remaining 1,512 are gasless app votes wrapped in
// MultiTransactionPayment.dispatch_permit (1,441) and proxy/EVM wrappers, whose
// index is only recoverable by decoding the payload — hence the second pass, which
// reuses the decoders the activity feed already relies on. Skipping it would drop
// 2.2% of votes with no visible sign, which is exactly the kind of silent
// incompleteness this codebase refuses.
async function convictionVoteExtrinsics(calls: VoteCallRow[], index: number, fromBlock: number, toBlock: number, hiddenActs: HiddenActs): Promise<Set<string>> {
  const keys = new Set<string>()
  for (const row of calls) keys.add(`${row.block_height}:${row.extrinsic_index}`)

  // Resolved in two steps on purpose: asking for args_json across every wrapper call
  // in a long window reads hundreds of MB of JSON and tripped the query memory
  // ceiling on referendum 44, while the unmatched set is tiny and can be addressed
  // by key.
  const candidateKeys = await hiddenActs('vote', fromBlock, toBlock)
  if (!candidateKeys.size) return keys

  const wanted = String(index)
  const blocks = [...new Set([...candidateKeys].map(key => Number(key.split(':')[0])))]
  // Gasless app votes arrive as MultiTransactionPayment.dispatch_permit with the
  // SCALE-encoded vote in the permit payload (1,441 of the 1,512), the rest through
  // proxy/utility/multisig wrappers. Both are decoded by the helpers the activity
  // feed already uses, so a referendum page does not quietly omit 2.2% of its votes.
  const CHUNK = 2_000
  for (let start = 0; start < blocks.length; start += CHUNK) {
    const slice = blocks.slice(start, start + CHUNK)
    const res = await client.query({
      query: `SELECT block_height, extrinsic_index, args_json
              FROM price_data.raw_calls
              WHERE block_height IN {blocks:Array(UInt32)}
                AND extrinsic_index IS NOT NULL
                AND call_name IN {wrappers:Array(String)}`,
      query_params: { blocks: slice, wrappers: WRAPPER_CALL_NAMES }, format: 'JSONEachRow',
    })
    for (const row of await res.json<{ block_height: number; extrinsic_index: number; args_json: string }>()) {
      const key = `${row.block_height}:${row.extrinsic_index}`
      if (keys.has(key) || !candidateKeys.has(key)) continue
      let args: Record<string, unknown>
      try { args = JSON.parse(row.args_json) as Record<string, unknown> } catch { continue }
      const permit = voteFromPermitData((args as { data?: unknown }).data)
      if (permit?.ref === wanted) { keys.add(key); continue }
      if (nestedVoteInfos(args).some(info => info.ref === wanted)) keys.add(key)
    }
  }
  return keys
}

const VOTE_FIELDS = `
  block_height, event_index, extrinsic_index, toString(block_timestamp) AS ts,
  if(JSONHas(args_json, 'who'), JSONExtractString(args_json, 'who'), JSONExtractString(args_json, 'voter')) AS who,
  JSONExtractString(args_json, 'vote', '__kind') AS kind,
  toUInt16(JSONExtractInt(args_json, 'vote', 'vote')) AS vote_byte,
  JSONExtractString(args_json, 'vote', 'balance') AS balance,
  JSONExtractString(args_json, 'vote', 'aye') AS aye,
  JSONExtractString(args_json, 'vote', 'nay') AS nay,
  JSONExtractString(args_json, 'vote', 'abstain') AS abstain`

async function loadDemocracyVotes(index: number): Promise<VoteEventRow[]> {
  const res = await client.query({
    query: `SELECT ${VOTE_FIELDS}, 0 AS removed
            FROM price_data.vote_activity
            WHERE event_name = 'Democracy.Voted' AND toUInt32(JSONExtractInt(args_json, 'refIndex')) = {idx:UInt32}
            ORDER BY block_height, event_index`,
    query_params: { idx: index }, format: 'JSONEachRow',
  })
  return res.json<VoteEventRow>()
}

// A vote CALL as a vote row, for the referenda that have no Voted event to read.
//
// The call carries the same AccountVote payload as the event and the voter is its
// signed origin: across the whole event era all 66,254 successful direct vote calls
// match a Voted event on (who, kind, vote byte, balance) exactly. There is no event
// index, so the extrinsic index doubles as one — an extrinsic holds at most one vote
// per account, which is all `latestVotePerAccount` orders by.
export function voteRowFromCall(row: VoteCallRow): VoteEventRow {
  return {
    block_height: row.block_height,
    event_index: row.extrinsic_index ?? 0,
    extrinsic_index: row.extrinsic_index,
    ts: row.ts,
    who: row.who,
    kind: row.kind,
    vote_byte: row.vote_byte,
    balance: row.balance,
    aye: row.aye,
    nay: row.nay,
    abstain: row.abstain,
    removed: 0,
  }
}

async function loadConvictionVotes(index: number, fromBlock: number, toBlock: number, hiddenActs: HiddenActs = readHiddenActs): Promise<VoteEventRow[]> {
  const calls = await loadVoteCalls('opengov', index, fromBlock, toBlock)
  // ConvictionVoting.Voted did not exist before block 7,175,436, but successful
  // ConvictionVoting.vote calls go back to 6,641,707. OpenGov referenda 0-43 closed
  // before the event existed, and the split is clean — no referendum's vote calls
  // straddle the boundary — so those 44 read their votes from the calls. Reading
  // events alone would show them as having received zero votes, which reads as
  // "nobody voted" rather than "this is not indexed".
  if (toBlock < CONVICTION_VOTED_FIRST_BLOCK) return calls.map(voteRowFromCall)

  const keys = await convictionVoteExtrinsics(calls, index, fromBlock, toBlock, hiddenActs)
  if (!keys.size) return []
  const blocks = [...new Set([...keys].map(key => Number(key.split(':')[0])))]
  const res = await client.query({
    query: `SELECT ${VOTE_FIELDS}, 0 AS removed
            FROM price_data.vote_activity
            WHERE event_name = 'ConvictionVoting.Voted' AND block_height IN {blocks:Array(UInt32)}
            ORDER BY block_height, event_index`,
    query_params: { blocks }, format: 'JSONEachRow',
  })
  const rows = await res.json<VoteEventRow>()
  // A block can hold votes for several referenda at once, so keep only the
  // extrinsics this referendum's own calls named.
  return rows.filter(row => row.extrinsic_index != null && keys.has(`${row.block_height}:${row.extrinsic_index}`))
}

// Where in the chain a vote (or its removal) sits. Block plus extrinsic, because an
// account can remove a vote and cast a new one in the same block: Democracy 206 has
// exactly that, and only the LATER action stands. Within one extrinsic (a batch that
// removes a vote and casts another) the event index orders them, where both actions
// carry one; a removal known only by its call (Democracy, OpenGov before
// ConvictionVoting.VoteRemoved existed) is not after a vote in the same extrinsic, so
// that vote stands.
export interface VotePosition { blockHeight: number; extrinsicIndex: number | null; eventIndex?: number | null }

export function isAfter(a: VotePosition, b: VotePosition): boolean {
  if (a.blockHeight !== b.blockHeight) return a.blockHeight > b.blockHeight
  if ((a.extrinsicIndex ?? -1) !== (b.extrinsicIndex ?? -1)) return (a.extrinsicIndex ?? -1) > (b.extrinsicIndex ?? -1)
  return a.eventIndex != null && b.eventIndex != null && a.eventIndex > b.eventIndex
}

const REMOVAL_CALLS: Record<ReferendumPallet, string[]> = {
  opengov: ['ConvictionVoting.remove_vote', 'ConvictionVoting.remove_other_vote', 'ConvictionVoting.force_remove_vote'],
  democracy: ['Democracy.remove_vote', 'Democracy.remove_other_vote', 'Democracy.force_remove_vote'],
}

// The (block, extrinsic) pairs that removed a vote on this referendum through a WRAPPER.
//
// `raw_calls` keeps only the top-level call of a wrapped extrinsic, so a
// ConvictionVoting.remove_vote inside a Utility batch or a gasless
// MultiTransactionPayment.dispatch_permit has no row of its own and never reaches
// `governance_vote_calls`. Such a withdrawal is invisible and its vote goes on being
// counted: 35 of the chain's 735 ConvictionVoting.VoteRemoved events sit in exactly that
// position (32 through dispatch_permit, 3 through Utility.batch_all, between blocks
// 7,199,364 and 13,162,739), which is why OpenGov 200's attributed support stood 100 HDX
// above the chain's own — an abstain-only vote, withdrawn before the close, still counted.
//
// Found the way wrapped VOTES already are (see convictionVoteExtrinsics): an extrinsic
// with more VoteRemoved events than the projection has removal calls is hiding one, and
// only those few wrappers are decoded. Only the extrinsic is resolved here — the event
// names the account, so loadWithdrawals reads it from there exactly as for a direct
// removal, which also means a wrapper that removes votes on several referenda at once
// cannot lend this one a sibling's account.
//
// A removal the runtime makes itself (Liquidation.submit_liquidation of a GIGAHDX
// borrower) is hidden from both: no call names the poll, so it is read off the account's
// own voting state (pollsDroppedAt). A vote left standing here would put the tally above
// the chain's own support.
async function wrappedRemovalExtrinsics(index: number, fromBlock: number, toBlock: number, hiddenActs: HiddenActs): Promise<{ block_height: number; extrinsic_index: number }[]> {
  const candidateKeys = await hiddenActs('removal', fromBlock, toBlock)
  if (!candidateKeys.size) return []

  const wanted = String(index)
  const blocks = [...new Set([...candidateKeys].map(key => Number(key.split(':')[0])))]
  const found: { block_height: number; extrinsic_index: number }[] = []
  const named = new Set<string>()
  const CHUNK = 2_000
  for (let start = 0; start < blocks.length; start += CHUNK) {
    const res = await client.query({
      query: `SELECT block_height, extrinsic_index, args_json
              FROM price_data.raw_calls
              WHERE block_height IN {blocks:Array(UInt32)}
                AND extrinsic_index IS NOT NULL
                AND call_name IN {wrappers:Array(String)}`,
      query_params: { blocks: blocks.slice(start, start + CHUNK), wrappers: WRAPPER_CALL_NAMES }, format: 'JSONEachRow',
    })
    for (const row of await res.json<{ block_height: number; extrinsic_index: number; args_json: string }>()) {
      if (!candidateKeys.has(`${row.block_height}:${row.extrinsic_index}`)) continue
      let args: Record<string, unknown>
      try { args = JSON.parse(row.args_json) as Record<string, unknown> } catch { continue }
      const refs = [...removalRefsFromPermitData((args as { data?: unknown }).data), ...nestedRemovalRefs(args)]
      if (refs.length) named.add(`${row.block_height}:${row.extrinsic_index}`)
      if (refs.includes(wanted)) found.push({ block_height: Number(row.block_height), extrinsic_index: Number(row.extrinsic_index) })
    }
  }

  const unnamed = [...candidateKeys].filter(key => !named.has(key))
  if (unnamed.length) {
    const res = await client.query({
      query: `SELECT DISTINCT JSONExtractString(args_json, 'who') AS who, block_height, extrinsic_index
              FROM price_data.raw_events
              WHERE event_name = 'ConvictionVoting.VoteRemoved'
                AND (block_height, extrinsic_index) IN (${unnamed.map(key => `(${key.replace(':', ',')})`).join(',')})`,
      format: 'JSONEachRow',
    })
    const rows = await res.json<{ who: string; block_height: number; extrinsic_index: number }>()
    const dropped = await pollsDroppedAt(rows.map(row => ({ who: row.who, block: Number(row.block_height) })))
    for (const row of rows) {
      if (dropped.get(`${row.who.toLowerCase()}:${Number(row.block_height)}`)?.includes(index)) {
        found.push({ block_height: Number(row.block_height), extrinsic_index: Number(row.extrinsic_index) })
      }
    }
  }
  return found
}

// Votes WITHDRAWN, meaning removed while the referendum was still open — the LAST such
// removal per account, so a vote recast afterwards still counts.
//
// The window ends AT the conclusion, not at the last lifecycle event: a removal once
// the vote has closed is just the voter unlocking their balance — treating those as
// withdrawals would silently delete votes that did count. The conclusion BLOCK is
// included, because the close and a removal can share it: the close is almost always
// a block hook (`on_initialize`, before every extrinsic), but `Democracy.Cancelled`
// has landed inside an extrinsic, and a removal at a lower index in that block is a
// real withdrawal. Hence a POSITION bound rather than `conclusionBlock - 1`, which
// excluded the whole block.
//
// Both pallets name the poll only on the CALL, so the referendum-first projection is
// what selects the removals; resolving the index out of `raw_calls.args_json` instead
// read 825 MiB of call JSON for referendum 204's window alone.
//
// OpenGov then confirms each one against ConvictionVoting.VoteRemoved, addressed by
// exact key. That event is not bookkeeping — `pallet_conviction_voting` emits it only
// while the poll is Ongoing, so it is precisely the "was this a withdrawal or a
// post-close unlock?" answer, and only 732 of 55,176 removal calls in all of history
// carry one. One extrinsic often removes votes on several referenda at once (4,019 do),
// but the window bound already drops the ones whose own poll had closed, and every
// remaining extrinsic has exactly as many in-window removal calls for the referendum
// as it has events — so keying the confirmation by extrinsic cannot borrow a sibling
// referendum's event.
//
// Democracy emits no event for a removal at all, so there the call is the only record:
// remove_vote drops the signer's own vote, while remove_other_vote/force_remove_vote
// name their target in the args (the projection's `who` already resolves both). Same for
// OpenGov removals below CONVICTION_VOTED_FIRST_BLOCK — the event did not exist yet
// (the first one is at 7,175,689), so demanding one there kept withdrawn votes in the
// tally and pushed referenda 14, 23, 27 and 32 ABOVE the chain's own figure.
// Every withdrawal, in no particular order (loadWithdrawals keeps each account's last;
// the tally trajectory replays them all).
async function loadRemovals(
  pallet: ReferendumPallet, index: number, fromBlock: number, toBlock: number,
  concludedAt: VotePosition | null, hiddenActs: HiddenActs = readHiddenActs,
): Promise<{ who: string; at: VotePosition }[]> {
  // OpenGov's post-event-era rows need no positional bound at all: their
  // ConvictionVoting.VoteRemoved confirmation below is emitted only while the
  // poll is Ongoing, so it already separates a withdrawal from a post-close
  // unlock. The unconfirmed paths — Democracy, and OpenGov below
  // CONVICTION_VOTED_FIRST_BLOCK — have no such marker and compare positions.
  const beforeClose = (row: { block_height: number; extrinsic_index: number | null }): boolean =>
    concludedAt == null
    || isAfter(concludedAt, { blockHeight: Number(row.block_height), extrinsicIndex: row.extrinsic_index })
  const removalRes = await client.query({
    query: `SELECT who, block_height, extrinsic_index
            FROM price_data.governance_vote_calls
            WHERE pallet = {pallet:String} AND ref_index = {idx:UInt32}
              AND call_name IN {calls:Array(String)} AND success = 1
              AND block_height >= {from:UInt32} AND block_height <= {to:UInt32}`,
    query_params: { pallet, idx: index, calls: REMOVAL_CALLS[pallet], from: fromBlock, to: toBlock },
    format: 'JSONEachRow',
  })
  let removals = await removalRes.json<{ who: string; block_height: number; extrinsic_index: number | null; event_index?: number | null }>()

  if (pallet === 'opengov') {
    // A wrapped removal has no call row at all, so its extrinsic is recovered by decoding
    // the wrapper. It then joins the same VoteRemoved confirmation as every other
    // post-event-era removal, which is where its account comes from.
    const wrapped = await wrappedRemovalExtrinsics(index, fromBlock, toBlock, hiddenActs)
    const confirmable = [
      ...removals.filter(row => row.extrinsic_index != null && Number(row.block_height) >= CONVICTION_VOTED_FIRST_BLOCK),
      ...wrapped,
    ]
    const tuples = [...new Set(confirmable.map(row => `(${Number(row.block_height)},${Number(row.extrinsic_index)})`))].join(',')
    removals = removals.filter(row => Number(row.block_height) < CONVICTION_VOTED_FIRST_BLOCK && beforeClose(row))
    if (tuples) {
      const eventRes = await client.query({
        query: `SELECT JSONExtractString(args_json, 'who') AS who, block_height, extrinsic_index, event_index
                FROM price_data.raw_events
                WHERE event_name = 'ConvictionVoting.VoteRemoved'
                  AND (block_height, extrinsic_index) IN (${tuples})`,
        format: 'JSONEachRow',
      })
      removals = removals.concat(await eventRes.json<{ who: string; block_height: number; extrinsic_index: number | null; event_index?: number | null }>())
    }
  } else {
    removals = removals.filter(beforeClose)
  }

  return removals
    .filter(row => !!row.who)
    .map(row => ({ who: row.who.toLowerCase(), at: { blockHeight: Number(row.block_height), extrinsicIndex: row.extrinsic_index, eventIndex: row.event_index != null ? Number(row.event_index) : null } }))
}

async function loadWithdrawals(
  pallet: ReferendumPallet, index: number, fromBlock: number, toBlock: number,
  concludedAt: VotePosition | null, hiddenActs: HiddenActs,
): Promise<Map<string, VotePosition>> {
  const latest = new Map<string, VotePosition>()
  for (const { who, at } of await loadRemovals(pallet, index, fromBlock, toBlock, concludedAt, hiddenActs)) {
    const held = latest.get(who)
    if (!held || isAfter(at, held)) latest.set(who, at)
  }
  return latest
}

const big = (value: string | null | undefined): bigint => (value && /^\d+$/.test(value) ? BigInt(value) : 0n)

// One row per ACCOUNT, not per event: 26 of 179 accounts changed their vote on
// Democracy 206, and only the last one counts toward the tally.
export function latestVotePerAccount(rows: VoteEventRow[]): VoteEventRow[] {
  const byAccount = new Map<string, VoteEventRow>()
  for (const row of rows) {
    const who = (row.who ?? '').toLowerCase()
    if (!who) continue
    const held = byAccount.get(who)
    if (!held || row.block_height > held.block_height
      || (row.block_height === held.block_height && row.event_index > held.event_index)) {
      byAccount.set(who, row)
    }
  }
  return [...byAccount.values()]
}

// `priceUsd` is the HDX price the vote's capital is valued at; the referendum page
// passes none and values its voters at their own votes' closes (applyVoteTimeUsd).
export function toVoter(row: VoteEventRow, withdrawals: Map<string, VotePosition>, priceUsd: number | null, decimals: number): ReferendumVoter {
  const kind: VoteKind = row.kind === 'Split' || row.kind === 'SplitAbstain' ? row.kind : 'Standard'
  const aye = big(row.aye), nay = big(row.nay), abstain = big(row.abstain)
  const standardBalance = big(row.balance)
  let side: ReferendumVoter['side']
  let convictionIndex: number | null = null
  let weightedAye = 0n, weightedNay = 0n, balance = 0n

  if (kind === 'Standard') {
    const decoded = decodeVoteByte(Number(row.vote_byte))
    side = decoded.side
    convictionIndex = decoded.convictionIndex
    balance = standardBalance
    const weighted = weightedVotePower(standardBalance, decoded.convictionIndex)
    if (decoded.side === 'Aye') weightedAye = weighted
    else weightedNay = weighted
  } else {
    // A Split/SplitAbstain vote carries no conviction, which in both pallets means
    // Conviction::None — the 0.1x class, NOT an unweighted balance. `Tally::add` runs each
    // leg through `Conviction::None.votes(balance)` (capital / 10), so a 1.5M HDX split leg
    // contributes 150k votes. Counting the full balance overstated it tenfold and pushed
    // the attributed nays of OpenGov 39 above the chain's own tally, which is impossible.
    // The abstain leg backs neither side but is still part of the capital.
    side = kind
    balance = aye + nay + abstain
    weightedAye = weightedVotePower(aye, 0)
    weightedNay = weightedVotePower(nay, 0)
  }

  const weighted = weightedAye + weightedNay
  return {
    account: /^0x[0-9a-f]{64}$/i.test(row.who) ? accountRef(row.who.toLowerCase()) : null,
    kind,
    side,
    conviction: convictionIndex == null ? null : convictionName(convictionIndex),
    convictionIndex,
    balance: balance.toString(),
    ayeBalance: aye.toString(),
    nayBalance: nay.toString(),
    abstainBalance: abstain.toString(),
    weightedAye: weightedAye.toString(),
    weightedNay: weightedNay.toString(),
    weighted: weighted.toString(),
    // The capital, not the votes: conviction multiplies voting power, never value.
    valueUsd: priceUsd == null ? null : Number(balance) / 10 ** decimals * priceUsd,
    blockHeight: row.block_height,
    eventIndex: row.event_index,
    extrinsicIndex: row.extrinsic_index,
    timestamp: row.ts,
    // Withdrawn only if the removal came AFTER this vote. An account that removed a vote
    // and then voted again is voting, not withdrawing.
    removed: (() => {
      const at = withdrawals.get((row.who ?? '').toLowerCase())
      return at != null && isAfter(at, { blockHeight: row.block_height, extrinsicIndex: row.extrinsic_index, eventIndex: row.event_index })
    })(),
  }
}

export function tallyVoters(voters: ReferendumVoter[]): ReferendumDetail['directTally'] {
  let ayes = 0n, nays = 0n, rawAyes = 0n, rawNays = 0n, support = 0n
  let ayeVoters = 0, nayVoters = 0, splitVoters = 0
  for (const voter of voters) {
    // A withdrawn vote no longer backs anything, so it is listed but not tallied.
    if (voter.removed) continue
    ayes += big(voter.weightedAye)
    nays += big(voter.weightedNay)
    // Support is pre-conviction CAPITAL, and `Tally::add` moves only the capital that
    // is not a nay into it: aye capital and abstain capital, never nay capital.
    if (voter.kind === 'Standard') {
      if (voter.side === 'Aye') { rawAyes += big(voter.balance); support += big(voter.balance); ayeVoters++ }
      else { rawNays += big(voter.balance); nayVoters++ }
    } else {
      rawAyes += big(voter.ayeBalance)
      rawNays += big(voter.nayBalance)
      support += big(voter.ayeBalance) + big(voter.abstainBalance)
      splitVoters++
    }
  }
  return {
    ayes: ayes.toString(),
    nays: nays.toString(),
    rawAyes: rawAyes.toString(),
    rawNays: rawNays.toString(),
    support: support.toString(),
    ayeVoters,
    nayVoters,
    splitVoters,
    voters: voters.filter(voter => !voter.removed).length,
  }
}

// The chain's tally includes delegated power, which emits no Voted event, so the
// per-account votes can only ever sum to at most the on-chain figure. Report the
// residual instead of hiding it: OpenGov 39 attributes 1371548208681485335833 of the
// chain's 1374035885979727209137 ayes, and the 2487677298241873304 gap is precisely this.
// Where nothing was delegated the two agree to the planck and there is no row to show —
// OpenGov 60 and 368, and 25 of the 207 Democracy referenda, land there.
export function indirectTallyFrom(onChain: OnChainTally | null, direct: ReferendumDetail['directTally']): ReferendumTally | null {
  // Only a FINAL chain tally shares a moment with the direct sum. A decision-start
  // snapshot predates most of the votes, so their difference measures elapsed time,
  // not delegation — on OpenGov 370 it would have reported the whole 770M gap as
  // delegated power. (The LIVE storage tally does share the moment; getReferendum
  // routes it through tallyResidual directly.)
  if (!onChain?.final) return null
  return tallyResidual(onChain, direct)
}

export function tallyResidual(chain: Pick<ReferendumTally, 'ayes' | 'nays'>, direct: Pick<ReferendumDetail['directTally'], 'ayes' | 'nays'>): ReferendumTally | null {
  const diff = (chainValue: string, directValue: string) => {
    const delta = big(chainValue) - big(directValue)
    return delta > 0n ? delta.toString() : '0'
  }
  const ayes = diff(chain.ayes, direct.ayes)
  const nays = diff(chain.nays, direct.nays)
  return ayes === '0' && nays === '0' ? null : { ayes, nays, support: null }
}

// A Democracy referendum's proposal hash, from the block that ENACTED it.
//
// No Democracy event names a proposal: Started is {refIndex, threshold} and Executed is
// {refIndex, result}. But `do_enact_proposal` reads the preimage and dispatches it in one
// block, emitting Democracy.PreimageUsed{proposalHash, provider, deposit} before the
// Democracy.Executed{refIndex} that reports the outcome. So the pair is a single
// enactment, and the pairing is only trusted where it is unambiguous: each of the 49
// enactment blocks in Hydration's history holds exactly one PreimageUsed and exactly one
// Executed, and this returns null rather than a guess for anything else — showing a wrong
// proposal on a referendum page is worse than showing none.
//
// The referenda enacted after the pallet moved its proposals into the Preimage pallet
// emit no PreimageUsed, so they legitimately stay without a proposal.
async function democracyProposalHash(executedBlock: number, index: number): Promise<string | null> {
  const res = await client.query({
    query: `SELECT event_name, event_index, args_json
            FROM price_data.raw_events
            WHERE block_height = {b:UInt32}
              AND event_name IN ('Democracy.PreimageUsed', 'Democracy.Executed')
            ORDER BY event_index`,
    query_params: { b: executedBlock }, format: 'JSONEachRow',
  })
  const rows = await res.json<{ event_name: string; event_index: number; args_json: string }>()
  const used = rows.filter(row => row.event_name === 'Democracy.PreimageUsed')
  const executed = rows.filter(row => row.event_name === 'Democracy.Executed')
  if (used.length !== 1 || executed.length !== 1) return null
  const parse = (json: string) => { try { return JSON.parse(json) as Record<string, unknown> } catch { return {} } }
  if (Number(parse(executed[0].args_json).refIndex) !== index) return null
  const hash = parse(used[0].args_json).proposalHash
  return typeof hash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(hash) ? hash.toLowerCase() : null
}

interface ProposalCallRow {
  pallet: string
  call_name: string
  args_json: string
  encoded: string
  byte_length: number
  decode_error: string
}

async function loadProposalCall(hash: string): Promise<ReferendumDetail['proposalCall']> {
  const res = await client.query({
    query: `SELECT pallet, call_name, args_json, encoded, byte_length, decode_error
            FROM price_data.referendum_proposals FINAL
            WHERE proposal_hash = {hash:String} LIMIT 1`,
    query_params: { hash: hash.toLowerCase() }, format: 'JSONEachRow',
  })
  const row = (await res.json<ProposalCallRow>())[0]
  if (!row) return null
  let args: unknown = {}
  try { args = row.args_json ? JSON.parse(row.args_json) : {} } catch { args = {} }
  return {
    pallet: row.pallet,
    callName: row.call_name,
    args,
    encoded: row.encoded || null,
    byteLength: Number(row.byte_length),
    decodeError: row.decode_error || null,
  }
}

/**
 * Everything one referendum's tally trajectory replays: its lifecycle, every vote row
 * (not only each account's last), every withdrawal, read by the same loaders and
 * bounds the detail page uses — so the trajectory and the page's voter list are one
 * reading of the votes. Cached like the page: a minute once concluded, a block while
 * running.
 */
export interface ReferendumVoteHistory {
  lifecycle: { event_name: string; block_height: number; extrinsic_index: number | null; ts: string; args_json: string }[]
  votes: VoteEventRow[]
  removals: { who: string; at: VotePosition }[]
  concludedAt: VotePosition | null
  headBlock: number | null
}

export async function referendumVoteHistory(pallet: ReferendumPallet, index: number): Promise<ReferendumVoteHistory | null> {
  const lifecycle = await cached(`explorer:referendum:lifecycle:${pallet}:${index}`, RUNNING_TTL_MS, () => loadLifecycle(pallet, index))
  if (!lifecycle.length) return null
  const concluded = lifecycle.some(row => isConcludingEvent(row.event_name))
  return cached(`explorer:referendum:vote-history:${pallet}:${index}`, concluded ? CONCLUDED_TTL_MS : RUNNING_TTL_MS, async () => {
    const concludedRow = [...lifecycle].reverse().find(row => isConcludingEvent(row.event_name)) ?? null
    const concludedAt: VotePosition | null = concludedRow ? { blockHeight: concludedRow.block_height, extrinsicIndex: concludedRow.extrinsic_index } : null
    const headBlock = concludedRow ? null : await indexedHead()
    const toBlock = concludedRow?.block_height ?? headBlock ?? lifecycle[lifecycle.length - 1].block_height
    const votes = pallet === 'democracy' ? await loadDemocracyVotes(index) : await loadConvictionVotes(index, lifecycle[0].block_height, toBlock)
    const removals = await loadRemovals(pallet, index, lifecycle[0].block_height, concludedRow?.block_height ?? 0xffff_ffff, concludedAt)
    return { lifecycle, votes, removals, concludedAt, headBlock }
  })
}

/** Every OpenGov lifecycle row, in (ref, block, event) order — the whole table is a few thousand rows. */
export async function allOpengovLifecycle(): Promise<Map<number, { event_name: string; block_height: number; extrinsic_index: number | null; ts: string; args_json: string }[]>> {
  return cached('explorer:governance:opengov-lifecycle', RUNNING_TTL_MS, async () => {
    const res = await client.query({
      query: `SELECT ref_index, event_name, block_height, extrinsic_index, toString(block_timestamp) AS ts, args_json
              FROM price_data.referendum_lifecycle_events FINAL
              WHERE pallet = 'opengov'
              ORDER BY ref_index, block_height, event_index`,
      format: 'JSONEachRow',
    })
    const out = new Map<number, { event_name: string; block_height: number; extrinsic_index: number | null; ts: string; args_json: string }[]>()
    for (const row of await res.json<LifecycleRow & { ref_index: number }>()) {
      const i = Number(row.ref_index)
      const list = out.get(i) ?? []
      list.push({ event_name: row.event_name, block_height: Number(row.block_height), extrinsic_index: row.extrinsic_index, ts: row.ts, args_json: row.args_json })
      out.set(i, list)
    }
    return out
  })
}

export { liveReferendumState, indexedHead }

// How long a referendum's answer stays true. A concluded referendum can gain no vote
// and change no tally, so it is held for a minute; a running one is what the page polls
// for new votes, so holding it that long would make the poll show the same figures four
// times over. One block is the finest resolution the votes themselves have.
const RUNNING_TTL_MS = 6_000
export const CONCLUDED_TTL_MS = 60_000

// A referendum's standing direct votes, heaviest first, and their tally: the one reading of
// them, shared by the referendum page and the turnout statistics. Null for a referendum
// with neither a lifecycle nor a vote.
async function loadDirectTally(pallet: ReferendumPallet, index: number, lifecycle: LifecycleRow[], hiddenActs: HiddenActs) {
  // Deposit refunds and other housekeeping land long after the vote closes, and
  // votes cannot be cast after it, so vote windows end at the CONCLUSION. Using
  // the last lifecycle event instead widened some windows enough to read
  // hundreds of MB of call JSON.
  const concludedRow = [...lifecycle].reverse().find(row => isConcludingEvent(row.event_name)) ?? null
  const conclusionBlock = concludedRow?.block_height ?? null
  const closePosition: VotePosition | null = concludedRow
    ? { blockHeight: concludedRow.block_height, extrinsicIndex: concludedRow.extrinsic_index }
    : null
  // A running referendum needs the head twice: to close its vote window and to
  // place "now" on its track's decision-period clock. A concluded one needs
  // neither, so the read is skipped.
  const headBlock = conclusionBlock == null && lifecycle.length
    ? await (async () => {
      const headRes = await client.query({ query: 'SELECT max(block_height) AS h FROM price_data.blocks', format: 'JSONEachRow' })
      return Number((await headRes.json<{ h: number }>())[0]?.h ?? lifecycle[lifecycle.length - 1].block_height)
    })()
    : null
  const votes = pallet === 'democracy'
    ? await loadDemocracyVotes(index)
    // Votes can only be cast between submission and conclusion, so the
    // referendum's own lifecycle bounds every vote read. Without lifecycle rows
    // there is nothing to bound and nothing to show.
    : lifecycle.length
      ? await loadConvictionVotes(index, lifecycle[0].block_height, conclusionBlock ?? headBlock ?? lifecycle[lifecycle.length - 1].block_height, hiddenActs)
      : ([] as VoteEventRow[])

  if (!lifecycle.length && !votes.length) return null

  // Withdrawals only count up to the moment the referendum closed (see
  // loadWithdrawals); a still-open referendum has no such ceiling.
  const withdrawals = lifecycle.length
    ? await loadWithdrawals(pallet, index, lifecycle[0].block_height, conclusionBlock ?? 0xffff_ffff, closePosition, hiddenActs)
    : new Map<string, VotePosition>()

  const { decimals } = assetDescriptor(HDX_ASSET_ID)
  const latest = latestVotePerAccount(votes)
  const voters = latest
    .map(row => toVoter(row, withdrawals, null, decimals))
    // Heaviest voice first: the page and its bubble map are about who moved the vote.
    .sort((a, b) => (big(b.weighted) > big(a.weighted) ? 1 : big(b.weighted) < big(a.weighted) ? -1 : 0))
  return { concludedRow, headBlock, voters, directTally: tallyVoters(voters) }
}

// How a referendum ended, its enactment included.
async function loadOutcome(pallet: ReferendumPallet, index: number, lifecycle: LifecycleRow[]) {
  // Only an approved OpenGov referendum has an enactment to look up. Democracy states its
  // own in Democracy.Executed, which the lifecycle projection already carries.
  const approved = pallet === 'opengov'
    && lifecycle.some(row => row.event_name === 'Referenda.Confirmed' || row.event_name === 'Referenda.Approved')
  const enactment = approved ? await loadEnactment(index) : null
  const enactmentOutcome = enactment ? enactmentOutcomeFrom(enactment.event_name, enactment.args_json) : null
  // Same upgrade as the directory: an approved referendum whose call has run
  // reads 'executed' — its true final state (a CallUnavailable is not an
  // execution and stays 'approved', with the fault in `enactment`).
  const status = referendumStatusFrom(pallet, lifecycle.map(row => row.event_name))
  return { enactment, enactmentOutcome, status: status === 'approved' && (enactmentOutcome === 'ok' || enactmentOutcome === 'failed') ? 'executed' : status }
}

// Whether a referendum still runs comes from its lifecycle, so that is read first — under
// its own single-flight cache, so a page polling a running referendum still costs one
// lifecycle query per window rather than one per reader.
const cachedLifecycle = (pallet: ReferendumPallet, index: number): Promise<LifecycleRow[]> =>
  cached(`explorer:referendum:lifecycle:${pallet}:${index}`, RUNNING_TTL_MS, () => loadLifecycle(pallet, index))

/** An OpenGov referendum's status and direct tally as its page states them, without the rest of the page. */
export async function getReferendumTurnout(index: number, hiddenActs: HiddenActs = readHiddenActs): Promise<Pick<ReferendumDetail, 'status' | 'directTally'> | null> {
  const lifecycle = await cachedLifecycle('opengov', index)
  const tally = await loadDirectTally('opengov', index, lifecycle, hiddenActs)
  return tally && { status: (await loadOutcome('opengov', index, lifecycle)).status, directTally: tally.directTally }
}

export async function getReferendum(pallet: ReferendumPallet, index: number, limit = 500): Promise<ReferendumDetail | null> {
  const lifecycle = await cachedLifecycle(pallet, index)
  const ttlMs = lifecycle.some(row => isConcludingEvent(row.event_name)) ? CONCLUDED_TTL_MS : RUNNING_TTL_MS

  const detail = await cached(`explorer:referendum:${pallet}:${index}:${limit}`, ttlMs, async () => {
    const tally = await loadDirectTally(pallet, index, lifecycle, readHiddenActs)
    if (!tally) return null
    const { concludedRow, headBlock, voters, directTally } = tally

    const assetRef = assetDescriptor(HDX_ASSET_ID)
    // A vote is a past event: its capital is valued at the HDX close it was cast under,
    // exactly as the same vote is in the activity feed. Only the voters this read
    // returns are valued.
    const shown = voters.slice(0, limit)
    await applyVoteTimeUsd(shown, v => v.balance)

    const onChainTally = onChainTallyFrom(lifecycle)
    const submitted = lifecycle.find(row => row.event_name === 'Referenda.Submitted' || row.event_name === 'Democracy.Started')
    const submittedArgs = submitted ? (() => { try { return JSON.parse(submitted.args_json) as Record<string, unknown> } catch { return {} } })() : {}
    const proposal = submittedArgs.proposal as { hash?: unknown } | undefined
    // Democracy.Executed is the enactment, not the conclusion (see CONCLUDING_EVENTS), and
    // the enactment is where the proposal hash surfaces.
    const executedBlock = lifecycle.find(row => row.event_name === 'Democracy.Executed')?.block_height
    const proposalHash = typeof proposal?.hash === 'string'
      ? proposal.hash
      : executedBlock != null ? await democracyProposalHash(executedBlock, index) : null
    const proposalCall = proposalHash ? await loadProposalCall(proposalHash) : null

    const { enactment, enactmentOutcome, status } = await loadOutcome(pallet, index, lifecycle)
    // An enactment that only filed further work leaves its referendum's real effects in later
    // blocks; the chain walk names each of them so the timeline points at the block that
    // actually did the thing (see loadEnactmentChain).
    const chain = enactment ? await loadEnactmentChain(enactment, await indexedHead()) : null

    // The proposer: the account the submit extrinsic ran as (submittersOf).
    let proposer: AccountRef | null = null
    if (pallet === 'opengov' && submitted?.extrinsic_index != null) {
      const who = (await submittersOf([[submitted.block_height, submitted.extrinsic_index]])).get(`${submitted.block_height}:${submitted.extrinsic_index}`)
      if (who) proposer = accountRef(who)
    }

    const trackId = typeof submittedArgs.track === 'number' ? submittedArgs.track : null
    const track = pallet === 'opengov' && trackId != null ? trackById(trackId) : null
    const phaseInfo = pallet === 'opengov' ? opengovPhase(lifecycle) : null
    const liveTally = phaseInfo && track ? await liveReferendumState(index) : null

    return {
      pallet,
      index,
      title: null,  // laid over at read time (getReferendum)
      proposer,
      track: trackId,
      proposalHash,
      proposalCall,
      status,
      enactment: enactmentOutcome,
      submittedAt: submitted ? { blockHeight: submitted.block_height, extrinsicIndex: submitted.extrinsic_index, timestamp: submitted.ts } : null,
      // A conclusion is usually a block hook rather than an extrinsic, so its extrinsic
      // index is legitimately null and the UI falls back to a plain timestamp.
      concludedAt: concludedRow ? { blockHeight: concludedRow.block_height, extrinsicIndex: concludedRow.extrinsic_index, timestamp: concludedRow.ts } : null,
      asset: assetRef,
      onChainTally,
      directTally,
      // The residual next to a FINAL tally as before; while running, the live
      // storage tally shares the direct sum's moment just as well, so the same
      // subtraction is delegation there too (± the seconds between the two reads).
      indirectTally: indirectTallyFrom(onChainTally, directTally) ?? (liveTally ? tallyResidual(liveTally, directTally) : null),
      voters: shown,
      votesShown: Math.min(voters.length, limit),
      votesTotal: voters.length,
      timeline: referendumTimelineFrom(lifecycle, enactment, chain?.entries),
      // True only when a cap stopped the walk short, so the page can say the list is partial
      // rather than implying the enactment scheduled nothing more.
      timelineTruncated: chain?.truncated ?? false,
      trackInfo: track ? {
        id: track.id, name: track.name,
        preparePeriod: track.preparePeriod, decisionPeriod: track.decisionPeriod,
        confirmPeriod: track.confirmPeriod, minEnactmentPeriod: track.minEnactmentPeriod,
        decisionDeposit: track.decisionDeposit,
      } : null,
      liveTally,
      progress: phaseInfo && track && headBlock != null
        ? progressFrom(phaseInfo, track, headBlock, liveTally, directTally)
        : null,
    }
  })
  // The title is laid over the cached detail at read time (see getReferenda).
  return detail ? { ...detail, title: referendumTitleFor(pallet, index) } : null
}

export interface ReferendumListRow {
  pallet: ReferendumPallet
  index: number
  title: string | null
  status: string
  // Not counted here. A referendum's voter count is the number of accounts whose LATEST
  // vote in its lifecycle window still stands, and neither half of that is a column: an
  // OpenGov `ConvictionVoting.Voted` event does not carry the poll index (it is recovered
  // from the vote call, gasless votes from a SCALE permit payload), and a withdrawal is a
  // removal call that may be wrapped in a batch/proxy/multisig. Reconstructing it costs
  // what `/explorer/referendum/:pallet/:index` pays per referendum, which is why this
  // states the absence rather than shipping a 0 that reads as "nobody voted".
  voters: number | null
  blockHeight: number
  timestamp: string
  // OpenGov enrichment (null for Democracy): the track off the Submitted event,
  // and the account the submit extrinsic ran as (submittersOf: the proxied or
  // multisig account, else the signer). Democracy proposals were tabled from a
  // queue and name no single submitter.
  track: GovernanceTrackRef | null
  proposer: AccountRef | null
  // How the approved call's enactment went (OpenGov only, null until it runs).
  // 'ok'/'failed' upgrade the status word to 'executed'; the badge colors on this.
  enactment: ReferendumEnactmentOutcome | null
}

export interface GovernanceTrackRef { id: number; name: string }

// Referendum directory: every referendum either pallet has recorded, newest first.
// Grouped on the projection's own key prefix, so the whole directory is the three
// granules `referendum_lifecycle_events` occupies rather than two full passes over
// `raw_events` (see loadLifecycle for why that predicate could not be indexed).
//
// The last event's block is not a unique sort key — 84 of the 580 referenda share one
// with another, because a deposit-refund batch closes many at once (33 in the largest
// such block) — so (pallet, ref_index) breaks the tie. Without it the ordering is only
// partial and LIMIT/OFFSET pages it inconsistently: walking the four pages of the default
// limit back to back returned two referenda twice and silently dropped two others, and
// which two varied from one walk to the next.
export async function getReferenda(limit = 100, offset = 0): Promise<ReferendumListRow[]> {
  // Titles are laid over the cached rows at read time, never baked into the cache, so a
  // hidden description drops its title from every list as soon as the forum snapshot does.
  return (await referendumDirectory()).slice(offset, offset + limit)
    .map(row => ({ ...row, title: referendumTitleFor(row.pallet, row.index) }))
}

/**
 * The account each submit extrinsic ran as, keyed `block:extrinsic`: the on-behalf
 * actor (onBehalfActors.ts — the innermost proxy's real account, else the multisig it
 * executed as), or else its signer (the recovered signer of an EVM-originated one).
 * A signer acting through a proxy or a multisig is never the proposer.
 */
async function submittersOf(pairs: Array<[number, number]>): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (!pairs.length) return out
  const [signerRes, onBehalf] = await Promise.all([
    client.query({
      query: `SELECT block_height, extrinsic_index, ifNull(signer, effective_signer) AS who
              FROM price_data.raw_extrinsics
              WHERE (block_height, extrinsic_index) IN (${pairs.map(([b, i]) => `(${b},${i})`).join(',')})`,
      format: 'JSONEachRow',
    }),
    onBehalfActorsFor(client, pairs),
  ])
  for (const row of await signerRes.json<{ block_height: number; extrinsic_index: number; who: string | null }>()) {
    const key = `${row.block_height}:${row.extrinsic_index}`
    const who = onBehalf.get(key) ?? row.who
    if (who && /^0x[0-9a-f]{64}$/i.test(who)) out.set(key, who.toLowerCase())
  }
  return out
}

// Every referendum's lifecycle and every enactment outcome — what a referendum's
// status and track are decided from — read again only when either table's content
// moved. The mark (row count and an XOR of every row's identity and payload, over
// both small tables) is read BEFORE the summaries, so a change landing during their
// read moves the mark again and the next call re-reads: a held summary is never older
// than the mark it is held under. The directory (60 s) and the head renderer's status
// snapshot share it; a quiet minute costs the one mark read instead of the lifecycle
// aggregate and the dispatch table.
interface LifecycleSummaryRow { pallet: string; ref_index: number; events: string[]; block_height: number; ts: string; track_id: number; submit_block: number; submit_ext: number }
interface ReferendumLifecycleSummaries {
  raw: LifecycleSummaryRow[]
  enactments: Map<number, { outcome: ReferendumEnactmentOutcome; row: EnactmentRow }>
}
let heldLifecycleSummaries: { mark: string; value: ReferendumLifecycleSummaries } | null = null
let lifecycleSummariesFlight: Promise<ReferendumLifecycleSummaries> | null = null

async function referendumInputsMark(): Promise<string> {
  const res = await client.query({
    query: `SELECT
              (SELECT concat(toString(count()), ':', toString(groupBitXor(cityHash64(pallet, ref_index, block_height, event_index, event_name, args_json))))
               FROM price_data.referendum_lifecycle_events) AS lifecycle,
              (SELECT concat(toString(count()), ':', toString(groupBitXor(cityHash64(task_id, block_height, event_index, event_name, args_json))))
               FROM price_data.scheduler_named_dispatches) AS dispatches`,
    format: 'JSONEachRow',
  })
  const row = (await res.json<{ lifecycle: string; dispatches: string }>())[0]
  return `${row?.lifecycle ?? ''}|${row?.dispatches ?? ''}`
}

function referendumLifecycleSummaries(): Promise<ReferendumLifecycleSummaries> {
  lifecycleSummariesFlight ??= (async () => {
    const mark = await referendumInputsMark()
    if (heldLifecycleSummaries?.mark === mark) return heldLifecycleSummaries.value
    const res = await client.query({
      query: `
        SELECT pallet, ref_index, events, last_block AS block_height, ts, track_id, submit_block, submit_ext
        FROM (
          -- The inner aggregate must NOT alias max(block_height) to the column's
          -- own name: the alias shadows the column for the submit_block
          -- aggregate, which ClickHouse rejects as nested aggregation.
          -- The status walk reads the lifecycle in order (a ConfirmStarted the
          -- chain later aborted must not outrank the abort), so the names are
          -- sorted on the event identity rather than left in group order.
          SELECT pallet, ref_index,
                 arrayMap(e -> tupleElement(e, 3), arraySort(groupArray((block_height, event_index, event_name)))) AS events,
                 -- Last ACTIVITY, not last event: a deposit refund is settlement
                 -- (NON_ACTIVITY_EVENTS). The plain max stays the fallback for a
                 -- lifecycle that holds nothing else yet.
                 if(countIf(event_name NOT IN (${NON_ACTIVITY_EVENTS_SQL})) > 0,
                    maxIf(block_height, event_name NOT IN (${NON_ACTIVITY_EVENTS_SQL})), max(block_height)) AS last_block,
                 toString(if(countIf(event_name NOT IN (${NON_ACTIVITY_EVENTS_SQL})) > 0,
                    maxIf(block_timestamp, event_name NOT IN (${NON_ACTIVITY_EVENTS_SQL})), max(block_timestamp))) AS ts,
                 if(countIf(event_name = 'Referenda.Submitted') > 0,
                    anyIf(JSONExtractInt(args_json, 'track'), event_name = 'Referenda.Submitted'), -1) AS track_id,
                 anyIf(block_height, event_name = 'Referenda.Submitted') AS submit_block,
                 anyIf(ifNull(extrinsic_index, -1), event_name = 'Referenda.Submitted') AS submit_ext
          FROM price_data.referendum_lifecycle_events FINAL
          GROUP BY pallet, ref_index
        )
        ORDER BY block_height DESC, pallet ASC, ref_index DESC`,
      format: 'JSONEachRow',
    })
    const raw = await res.json<LifecycleSummaryRow>()
    const maxOpengovIndex = raw.reduce((m, r) => (r.pallet === 'opengov' ? Math.max(m, Number(r.ref_index)) : m), -1)
    const enactments = maxOpengovIndex >= 0 ? await loadEnactmentOutcomes(maxOpengovIndex) : new Map<number, { outcome: ReferendumEnactmentOutcome; row: EnactmentRow }>()
    const value = { raw, enactments }
    heldLifecycleSummaries = { mark, value }
    return value
  })().finally(() => { lifecycleSummariesFlight = null })
  return lifecycleSummariesFlight
}

// A directory row's track: the OpenGov track the submission named, by its definition
// when known, else by number; a Democracy referendum has none.
function directoryTrack(pallet: ReferendumPallet, trackId: number): { id: number; name: string } | null {
  const track = pallet === 'opengov' && trackId >= 0 ? trackById(trackId) : null
  return track ? { id: track.id, name: track.name } : trackId >= 0 ? { id: trackId, name: `track ${trackId}` } : null
}

// A directory row's status: the lifecycle's own, except that an approved referendum
// whose call has run reads 'executed' — its true final state. A CallUnavailable is not
// an execution, so it stays 'approved' with the fault carried in `enactment`.
function directoryStatus(pallet: ReferendumPallet, events: string[], enactment: ReferendumEnactmentOutcome | null): string {
  const status = referendumStatusFrom(pallet, events)
  return status === 'approved' && (enactment === 'ok' || enactment === 'failed') ? 'executed' : status
}

/**
 * Every referendum's status and track, keyed `pallet:index` — the directory's own rule
 * over the same summaries (directoryStatus, directoryTrack), without the activity
 * ordering, submitters and scheduled executions the directory adds. A refresh costs one
 * mark read while no lifecycle event or enactment landed.
 */
export async function referendumStatusSnapshot(): Promise<{ statuses: Map<string, string>; tracks: Map<string, { id: number; name: string }> }> {
  const { raw, enactments } = await referendumLifecycleSummaries()
  const statuses = new Map<string, string>()
  const tracks = new Map<string, { id: number; name: string }>()
  for (const row of raw) {
    const pallet = row.pallet as ReferendumPallet
    const key = `${pallet}:${Number(row.ref_index)}`
    statuses.set(key, directoryStatus(pallet, row.events, pallet === 'opengov' ? enactments.get(Number(row.ref_index))?.outcome ?? null : null))
    const track = directoryTrack(pallet, Number(row.track_id))
    if (track) tracks.set(key, track)
  }
  return { statuses, tracks }
}

// The whole directory (~600 rows), sorted by last activity. Built whole because
// the sort key is not a column: the enactment and the scheduled executions it
// files live in the scheduler's tables, not the referendum's lifecycle.
async function referendumDirectory(): Promise<ReferendumListRow[]> {
  return cached('explorer:referenda:directory', 60_000, async () => {
    const { raw, enactments } = await referendumLifecycleSummaries()
    // Every submit extrinsic's submitter in one primary-key batch (~400 tuples);
    // the directory result is cached, so this is not a per-request read.
    const submitPairs = raw.filter(r => r.pallet === 'opengov' && Number(r.submit_ext) >= 0)
      .map((r): [number, number] => [Number(r.submit_block), Number(r.submit_ext)])
    const scheduled = await scheduledActivityByReferendum(enactments)
    const signerByKey = await submittersOf(submitPairs)
    return raw.map(row => {
      const pallet = row.pallet as ReferendumPallet
      const who = signerByKey.get(`${row.submit_block}:${row.submit_ext}`)
      const enacted = pallet === 'opengov' ? enactments.get(Number(row.ref_index)) ?? null : null
      const enactment = enacted?.outcome ?? null
      // Last activity: the lifecycle's own (refunds excluded, in SQL), the enactment
      // and the scheduled executions it set in motion — the timeline's rows, every
      // one of them, but the two deposit refunds.
      const activity = latestMoment([
        { blockHeight: Number(row.block_height), timestamp: row.ts },
        enacted ? { blockHeight: enacted.row.block_height, timestamp: enacted.row.ts } : null,
        pallet === 'opengov' ? scheduled.get(Number(row.ref_index)) : null,
      ]) ?? { blockHeight: Number(row.block_height), timestamp: row.ts }
      return {
        pallet,
        index: Number(row.ref_index),
        title: null,  // laid over at read time (getReferenda)
        status: directoryStatus(pallet, row.events, enactment),
        enactment,
        voters: null,
        blockHeight: activity.blockHeight,
        timestamp: activity.timestamp,
        track: directoryTrack(pallet, Number(row.track_id)),
        proposer: who ? accountRef(who) : null,
      }
    }).sort((a, b) => b.blockHeight - a.blockHeight || a.pallet.localeCompare(b.pallet) || b.index - a.index)
  })
}

/* ============ the /governance page ============ */

export type GovernanceReferendumRow = ReferendumListRow
export interface GovernanceReferendaPage { total: number; rows: GovernanceReferendumRow[] }

// The whole referendum directory (~600 rows, a few KB) — the single projection
// read getReferenda already caches, held whole and filtered per request, which
// is what gives the page exact totals and free status/track filters.
async function governanceDirectory(): Promise<GovernanceReferendumRow[]> {
  return getReferenda(2000, 0)
}

export async function getGovernanceReferenda(
  pallet: ReferendumPallet, status?: string, track?: number, limit = 25, offset = 0,
): Promise<GovernanceReferendaPage> {
  const rows = (await governanceDirectory()).filter(row =>
    row.pallet === pallet
    && (!status || row.status === status)
    && (track == null || row.track?.id === track))
  return { total: rows.length, rows: rows.slice(offset, offset + limit) }
}

// One RUNNING OpenGov referendum, enriched for the live cards: track, phase
// clocks and the freshest tally — everything the /governance hero shows without
// the voters reconstruction the detail page pays for.
export interface ActiveReferendumCard {
  index: number
  title: string | null
  status: string
  track: GovernanceTrackRef | null
  proposer: AccountRef | null
  submittedAt: { blockHeight: number; extrinsicIndex: number | null; timestamp: string } | null
  progress: ReferendumProgress | null
  // 'live' is the pallet's current storage tally; 'snapshot' the decision-start
  // figure every later vote has moved past (shown, but labeled).
  tally: { ayes: string; nays: string; support: string | null; source: 'live' | 'snapshot' } | null
}

export interface GovernanceOverview {
  active: ActiveReferendumCard[]
  counts: { opengov: number; democracy: number; tcMotions: number; councilMotions: number; tips: number }
}

const ACTIVE_STATUSES = new Set(['submitted', 'deciding', 'confirming'])

export async function getGovernanceOverview(): Promise<GovernanceOverview> {
  return cached('explorer:governance:overview', 6_000, async () => {
    const directory = await governanceDirectory()
    const activeRows = directory.filter(row => row.pallet === 'opengov' && ACTIVE_STATUSES.has(row.status))
    const headRes = activeRows.length
      ? await client.query({ query: 'SELECT max(block_height) AS h FROM price_data.blocks', format: 'JSONEachRow' })
      : null
    const head = headRes ? Number((await headRes.json<{ h: number }>())[0]?.h ?? 0) : 0
    const active = await Promise.all(activeRows.map(async row => {
      const lifecycle = await cached(`explorer:referendum:lifecycle:opengov:${row.index}`, RUNNING_TTL_MS, () => loadLifecycle('opengov', row.index))
      const phaseInfo = opengovPhase(lifecycle)
      const track = row.track ? trackById(row.track.id) : null
      const live = phaseInfo && track ? await liveReferendumState(row.index) : null
      const snapshot = onChainTallyFrom(lifecycle)
      const submitted = lifecycle.find(r => r.event_name === 'Referenda.Submitted')
      return {
        index: row.index,
        title: row.title,
        status: row.status,
        track: row.track,
        proposer: row.proposer,
        submittedAt: submitted ? { blockHeight: submitted.block_height, extrinsicIndex: submitted.extrinsic_index, timestamp: submitted.ts } : null,
        progress: phaseInfo && track && head > 0
          ? progressFrom(phaseInfo, track, head, live, { ayes: '0', nays: '0', support: '0' })
          : null,
        tally: live
          ? { ayes: live.ayes, nays: live.nays, support: live.support, source: 'live' as const }
          : snapshot ? { ayes: snapshot.ayes, nays: snapshot.nays, support: snapshot.support, source: 'snapshot' as const } : null,
      }
    }))
    const [motionsTc, motionsCouncil, tips] = await Promise.all([
      collectiveMotions('TechnicalCommittee'), collectiveMotions('Council'), treasuryTips(),
    ])
    return {
      active,
      counts: {
        opengov: directory.filter(r => r.pallet === 'opengov').length,
        democracy: directory.filter(r => r.pallet === 'democracy').length,
        tcMotions: motionsTc.length,
        councilMotions: motionsCouncil.length,
        tips: tips.length,
      },
    }
  })
}

/* ---- collective motions (Technical Committee + the historical Council) ---- */

export interface CollectiveMotionRow {
  index: number
  hash: string
  proposer: AccountRef | null
  threshold: number
  ayes: number
  nays: number
  // What the motion DOES: the proposed call's name, with a batch summarized by
  // its inner calls ("Utility.batch_all · AssetRegistry.update ×9") — decoded
  // from the propose extrinsic, which raw_calls carries in full.
  call: string | null
  status: 'open' | 'approved' | 'disapproved' | 'executed' | 'failed'
  proposedAt: { blockHeight: number; extrinsicIndex: number | null; timestamp: string }
  closedAt: { blockHeight: number; extrinsicIndex: number | null; timestamp: string } | null
}
export interface CollectiveMotionsPage { total: number; rows: CollectiveMotionRow[] }

// The proposed call, summarized to one line. A batch counts its inner calls per
// name; anything unparseable stays null rather than guessing.
export function motionCallSummary(argsJson: string): string | null {
  try {
    const proposal = (JSON.parse(argsJson) as { proposal?: { __kind?: string; value?: { __kind?: string; calls?: { __kind?: string; value?: { __kind?: string } }[] } } }).proposal
    if (!proposal?.__kind) return null
    const name = `${proposal.__kind}.${proposal.value?.__kind ?? ''}`.replace(/\.$/, '')
    const calls = proposal.value?.calls
    if (!Array.isArray(calls) || !calls.length) return name
    const counts = new Map<string, number>()
    for (const c of calls) {
      const inner = `${c?.__kind ?? '?'}.${c?.value?.__kind ?? '?'}`
      counts.set(inner, (counts.get(inner) ?? 0) + 1)
    }
    const parts = [...counts.entries()].sort((a, b) => b[1] - a[1])
    const shown = parts.slice(0, 2).map(([n, c]) => (c > 1 ? `${n} ×${c}` : n))
    const more = parts.length > 2 ? ` +${parts.length - 2} more` : ''
    return `${name} · ${shown.join(', ')}${more}`
  } catch { return null }
}

const MOTION_EVENTS = ['Proposed', 'Voted', 'Approved', 'Disapproved', 'Closed', 'Executed'] as const
const MOTION_PALLETS = ['TechnicalCommittee', 'Council'] as const
const TIP_EVENTS = ['Tips.NewTip', 'Tips.TipClosing', 'Tips.TipClosed', 'Tips.TipRetracted'] as const

// The motion and tip histories, each a rare raw_events family (~6.7k motion events
// across both bodies, ~490 tip events, all time) held in process by the rare-event
// ledger (rareEventLedger.ts) and extended by block. Read on every overview rebuild,
// raw_events' event-name index still left ~14M rows of args_json to read per family.
interface GovernanceEventRow { block_height: number; event_index: number; extrinsic_index: number | null; ts: string; event_name: string; args_json: string }
const GOVERNANCE_EVENT_COLUMNS = 'block_height, event_index, extrinsic_index, toString(block_timestamp) AS ts, event_name, args_json'
const motionLedger = new RareEventLedger<GovernanceEventRow>({
  eventNames: MOTION_PALLETS.flatMap(pallet => MOTION_EVENTS.map(n => `${pallet}.${n}`)),
  columnsSql: GOVERNANCE_EVENT_COLUMNS,
  head: () => indexedRawHead(),
  client: () => client,
})
const tipLedger = new RareEventLedger<GovernanceEventRow>({
  eventNames: TIP_EVENTS,
  columnsSql: GOVERNANCE_EVENT_COLUMNS,
  head: () => indexedRawHead(),
  client: () => client,
})

// The opening call of a motion or tip, by (block, extrinsic): the shortest-address
// row of `callNames` there (the outermost such call), its args. Every rebuild named
// every motion's and tip's key, and the (block, extrinsic) IN list read several GiB
// of raw_calls each time for answers that never change. A found call is kept; a key
// with no such call is kept as a miss once its block is below the head's reorg
// margin, since a block that recent may still be flushing its calls.
type CallArgsMemo = Map<string, string | null>
async function openingCallArgs(memo: CallArgsMemo, keys: readonly { block: number; extrinsic: number }[], callNames: readonly string[]): Promise<CallArgsMemo> {
  const missing = keys.filter(k => !memo.has(`${k.block}:${k.extrinsic}`))
  if (missing.length) {
    const [head, res] = await Promise.all([
      indexedRawHead(),
      client.query({
        query: `SELECT block_height, extrinsic_index, args_json
                FROM price_data.raw_calls
                WHERE (block_height, extrinsic_index) IN (${missing.map(k => `(${k.block},${k.extrinsic})`).join(',')})
                  AND call_name IN (${callNames.map(n => `'${n}'`).join(',')})
                ORDER BY length(call_address) ASC`,
        format: 'JSONEachRow',
      }),
    ])
    const found = new Map<string, string>()
    for (const row of await res.json<{ block_height: number; extrinsic_index: number; args_json: string }>()) {
      const key = `${row.block_height}:${row.extrinsic_index}`
      if (!found.has(key)) found.set(key, row.args_json)
    }
    for (const k of missing) {
      const key = `${k.block}:${k.extrinsic}`
      const args = found.get(key)
      if (args != null) memo.set(key, args)
      else if (k.block <= head - RARE_EVENT_REORG_MARGIN_BLOCKS) memo.set(key, null)
    }
  }
  return memo
}
// One memo per call-name set: the answer for a key depends on the names asked for.
const motionCallArgs: Record<(typeof MOTION_PALLETS)[number], CallArgsMemo> = { TechnicalCommittee: new Map(), Council: new Map() }
const tipCallArgs: CallArgsMemo = new Map()

async function collectiveMotions(pallet: 'TechnicalCommittee' | 'Council'): Promise<CollectiveMotionRow[]> {
  return cached(`explorer:governance:motions:${pallet}`, 60_000, async () => {
    const events = (await motionLedger.rows()).filter(ev => ev.event_name.startsWith(`${pallet}.`))
    const parse = (json: string) => { try { return JSON.parse(json) as Record<string, unknown> } catch { return {} } }
    const motions: (CollectiveMotionRow & { proposeKey: string })[] = []
    // A hash names a CALL, not a motion — the same call proposed twice is two
    // motions — so hash events attach to the latest open instance of their hash.
    const latestByHash = new Map<string, CollectiveMotionRow & { proposeKey: string }>()
    for (const ev of events) {
      const args = parse(ev.args_json)
      const hash = String(args.proposalHash ?? '')
      const kind = ev.event_name.slice(pallet.length + 1)
      if (kind === 'Proposed') {
        const proposer = typeof args.account === 'string' && /^0x[0-9a-f]{64}$/i.test(args.account) ? accountRef(args.account.toLowerCase()) : null
        const motion: CollectiveMotionRow & { proposeKey: string } = {
          index: Number(args.proposalIndex ?? -1),
          hash,
          proposer,
          threshold: Number(args.threshold ?? 0),
          ayes: 1, nays: 0,   // proposing votes aye implicitly in this pallet's UI sense
          call: null,
          status: 'open',
          proposedAt: { blockHeight: ev.block_height, extrinsicIndex: ev.extrinsic_index, timestamp: ev.ts },
          closedAt: null,
          proposeKey: `${ev.block_height}:${ev.extrinsic_index ?? -1}`,
        }
        motions.push(motion)
        latestByHash.set(hash, motion)
        continue
      }
      const motion = latestByHash.get(hash)
      if (!motion) continue
      const moment = { blockHeight: ev.block_height, extrinsicIndex: ev.extrinsic_index, timestamp: ev.ts }
      if (kind === 'Voted') {
        motion.ayes = Number(args.yes ?? motion.ayes)
        motion.nays = Number(args.no ?? motion.nays)
      } else if (kind === 'Closed') {
        motion.ayes = Number(args.yes ?? motion.ayes)
        motion.nays = Number(args.no ?? motion.nays)
        motion.closedAt = moment
      } else if (kind === 'Approved') {
        motion.status = 'approved'; motion.closedAt = moment
      } else if (kind === 'Disapproved') {
        motion.status = 'disapproved'; motion.closedAt = moment
      } else if (kind === 'Executed') {
        const result = (args.result as { __kind?: string } | undefined)?.__kind
        motion.status = result === 'Ok' ? 'executed' : 'failed'
        motion.closedAt = moment
      }
    }
    // What each motion proposes, off its propose extrinsic (raw_calls carries the
    // full decoded inner call). Keyed by (block, extrinsic) of the Proposed event.
    const keys = motions.filter(m => m.proposedAt.extrinsicIndex != null)
      .map(m => ({ block: m.proposedAt.blockHeight, extrinsic: m.proposedAt.extrinsicIndex! }))
    if (keys.length) {
      const byKey = await openingCallArgs(motionCallArgs[pallet], keys, [`${pallet}.propose`])
      for (const motion of motions) {
        const argsJson = byKey.get(motion.proposeKey)
        if (argsJson) motion.call = motionCallSummary(argsJson)
      }
    }
    motions.reverse()   // newest first
    return motions.map(({ proposeKey: _unused, ...row }) => row)
  })
}

export async function getCollectiveMotions(body: 'tc' | 'council', limit = 25, offset = 0): Promise<CollectiveMotionsPage> {
  const rows = await collectiveMotions(body === 'tc' ? 'TechnicalCommittee' : 'Council')
  return { total: rows.length, rows: rows.slice(offset, offset + limit) }
}

/* ---- treasury tips (historical; the pallet went quiet in 2025-01) ---- */

export interface TreasuryTipRow {
  hash: string
  // The tip's reason — by convention a URL or a short sentence, carried as
  // bytes in the report_awesome/tip_new call.
  reason: string | null
  beneficiary: AccountRef | null
  payout: string | null
  status: 'open' | 'closing' | 'closed' | 'retracted'
  openedAt: { blockHeight: number; extrinsicIndex: number | null; timestamp: string }
  closedAt: { blockHeight: number; extrinsicIndex: number | null; timestamp: string } | null
}
export interface TreasuryTipsPage { total: number; rows: TreasuryTipRow[] }

async function treasuryTips(): Promise<TreasuryTipRow[]> {
  return cached('explorer:governance:tips', 300_000, async () => {
    const events = await tipLedger.rows()
    const parse = (json: string) => { try { return JSON.parse(json) as Record<string, unknown> } catch { return {} } }
    const byHash = new Map<string, TreasuryTipRow>()
    for (const ev of events) {
      const args = parse(ev.args_json)
      const hash = String(args.tipHash ?? '')
      const moment = { blockHeight: ev.block_height, extrinsicIndex: ev.extrinsic_index, timestamp: ev.ts }
      if (ev.event_name === 'Tips.NewTip') {
        byHash.set(hash, { hash, reason: null, beneficiary: null, payout: null, status: 'open', openedAt: moment, closedAt: null })
        continue
      }
      const tip = byHash.get(hash)
      if (!tip) continue
      if (ev.event_name === 'Tips.TipClosing') tip.status = 'closing'
      else if (ev.event_name === 'Tips.TipClosed') {
        tip.status = 'closed'
        tip.closedAt = moment
        tip.payout = typeof args.payout === 'string' || typeof args.payout === 'number' ? String(args.payout) : null
        if (typeof args.who === 'string' && /^0x[0-9a-f]{64}$/i.test(args.who)) tip.beneficiary = accountRef(args.who.toLowerCase())
      } else if (ev.event_name === 'Tips.TipRetracted') { tip.status = 'retracted'; tip.closedAt = moment }
    }
    const tips = [...byHash.values()]
    // Reason + beneficiary from the opening call — the events never carry them.
    const keys = tips.filter(t => t.openedAt.extrinsicIndex != null)
      .map(t => ({ block: t.openedAt.blockHeight, extrinsic: t.openedAt.extrinsicIndex! }))
    if (keys.length) {
      const byKey = await openingCallArgs(tipCallArgs, keys, ['Tips.report_awesome', 'Tips.tip_new'])
      for (const tip of tips) {
        const argsJson = byKey.get(`${tip.openedAt.blockHeight}:${tip.openedAt.extrinsicIndex}`)
        if (!argsJson) continue
        const args = parse(argsJson)
        if (typeof args.reason === 'string' && args.reason.startsWith('0x')) {
          try { tip.reason = Buffer.from(args.reason.slice(2), 'hex').toString('utf8') } catch { /* stays null */ }
        }
        if (!tip.beneficiary && typeof args.who === 'string' && /^0x[0-9a-f]{64}$/i.test(args.who)) {
          tip.beneficiary = accountRef(args.who.toLowerCase())
        }
      }
    }
    tips.reverse()
    return tips
  })
}

export async function getTreasuryTips(limit = 25, offset = 0): Promise<TreasuryTipsPage> {
  const rows = await treasuryTips()
  return { total: rows.length, rows: rows.slice(offset, offset + limit) }
}

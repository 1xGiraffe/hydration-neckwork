import { cached, cachedSwr } from './cache.ts'
import {
  allOpengovLifecycle, isConcludingEvent, liveReferendumState, loadEnactmentOutcomes, onChainTallyFrom,
  opengovPhase, referendumStatusFrom, type ReferendumEnactmentOutcome,
} from './governanceService.ts'
import { trackById } from './referendaTracks.ts'
import { referendumTitleFor } from './referendumTitleService.ts'

// Every OpenGov referendum's CURRENT state in one list — the status word, the block the
// referendum entered that state, its submission, its conclusion and its tally — for a
// consumer that tracks states rather than reading one referendum page (the public API's
// governance routes, which read it over the internal network).
//
// It is the same reading as the directory and the referendum page: the status word is
// referendumStatusFrom over the lifecycle in (block, event) order, upgraded to
// 'executed' once the enactment ran (ok or failed), exactly as both of those do. What
// this adds is WHEN each state began, which neither carries:
//
//   submitted   the Referenda.Submitted block (still preparing, or queued for a slot)
//   deciding    the later of Referenda.DecisionStarted and the last ConfirmAborted —
//               an aborted confirmation returns the referendum to deciding at that block
//   confirming  the last Referenda.ConfirmStarted
//   approved    Referenda.Approved, else Referenda.Confirmed (the pallet emits Confirmed
//               when confirmation completes; an enactment that could not run —
//               Scheduler.CallUnavailable — leaves it here)
//   executed    the enactment's dispatch (Scheduler.Dispatched, ok or failed)
//   rejected / cancelled / killed / timed out   that event
//
// The whole lifecycle table is a few thousand rows and is already held by
// allOpengovLifecycle, so the list is a fold over memory plus the enactment table (a
// few hundred rows) and, for the few running referenda, their live tally (one cached
// node read each, as the governance overview already does).

export interface ReferendumMoment { blockHeight: number; timestamp: string }

export interface ReferendumStateTally {
  ayes: string
  nays: string
  /** Aye plus abstain capital; null when the event that carried the tally did not state it. */
  support: string | null
  /** final: a concluding event's tally. live: the pallet's current storage. snapshot: the decision-start figure. */
  source: 'final' | 'live' | 'snapshot'
}

export interface ReferendumState {
  index: number
  track: { id: number; name: string | null } | null
  title: string | null
  /** The directory's status word (referendumStatusFrom, upgraded to 'executed' once enacted). */
  status: string
  enactment: ReferendumEnactmentOutcome | null
  submitted: ReferendumMoment | null
  /** When the referendum entered `status` (see the table above); null when no event states it. */
  statusAt: ReferendumMoment | null
  concludedAt: ReferendumMoment | null
  tally: ReferendumStateTally | null
}

export interface LifecycleEventRow { event_name: string; block_height: number; ts: string; args_json: string }
interface EnactmentMoment { outcome: ReferendumEnactmentOutcome; blockHeight: number; timestamp: string }

const STATUS_EVENT: Record<string, string[]> = {
  killed: ['Referenda.Killed'],
  cancelled: ['Referenda.Cancelled'],
  'timed out': ['Referenda.TimedOut'],
  rejected: ['Referenda.Rejected'],
  approved: ['Referenda.Approved', 'Referenda.Confirmed'],
}

function momentOf(row: LifecycleEventRow | undefined): ReferendumMoment | null {
  return row ? { blockHeight: row.block_height, timestamp: row.ts } : null
}

function lastOf(rows: readonly LifecycleEventRow[], names: readonly string[]): LifecycleEventRow | undefined {
  for (const name of names) {
    for (let i = rows.length - 1; i >= 0; i--) if (rows[i].event_name === name) return rows[i]
  }
  return undefined
}

/**
 * One referendum's state from its lifecycle rows in (block, event) order — pure, so the
 * status vocabulary and the moment each state began are pinned by tests. The tally is
 * the chain's last published one (final or the decision-start snapshot); a running
 * referendum's live tally is laid over by the caller.
 */
export function foldReferendumState(index: number, rows: LifecycleEventRow[], enactment: EnactmentMoment | null): Omit<ReferendumState, 'title'> {
  const names = rows.map(row => row.event_name)
  const word = referendumStatusFrom('opengov', names)
  const executed = word === 'approved' && (enactment?.outcome === 'ok' || enactment?.outcome === 'failed')
  const status = executed ? 'executed' : word
  const submittedRow = rows.find(row => row.event_name === 'Referenda.Submitted')
  const trackId = (() => {
    if (!submittedRow) return null
    try {
      const track = (JSON.parse(submittedRow.args_json) as { track?: unknown }).track
      return typeof track === 'number' && Number.isInteger(track) && track >= 0 ? track : null
    } catch { return null }
  })()
  const concludedRow = [...rows].reverse().find(row => isConcludingEvent(row.event_name))

  let statusAt: ReferendumMoment | null = null
  if (executed) {
    statusAt = { blockHeight: enactment!.blockHeight, timestamp: enactment!.timestamp }
  } else if (status === 'submitted') {
    statusAt = momentOf(submittedRow)
  } else if (status === 'deciding' || status === 'confirming') {
    const phase = opengovPhase(rows)
    if (phase) {
      // The phase walk names the block each phase began; a deciding referendum that
      // aborted a confirmation re-entered deciding at the abort.
      const block = status === 'confirming'
        ? phase.confirmStartBlock
        : Math.max(phase.decisionStartBlock ?? -1, lastOf(rows, ['Referenda.ConfirmAborted'])?.block_height ?? -1)
      const row = block != null && block >= 0 ? rows.find(r => r.block_height === block && (
        status === 'confirming' ? r.event_name === 'Referenda.ConfirmStarted'
          : r.event_name === 'Referenda.DecisionStarted' || r.event_name === 'Referenda.ConfirmAborted')) : undefined
      statusAt = momentOf(row)
    }
  } else if (Object.hasOwn(STATUS_EVENT, status)) {
    statusAt = momentOf(lastOf(rows, STATUS_EVENT[status]))
  }

  const onChain = onChainTallyFrom(rows)
  return {
    index,
    track: trackId == null ? null : { id: trackId, name: trackById(trackId)?.name ?? null },
    status,
    enactment: enactment?.outcome ?? null,
    submitted: momentOf(submittedRow),
    statusAt,
    concludedAt: momentOf(concludedRow),
    tally: onChain ? { ayes: onChain.ayes, nays: onChain.nays, support: onChain.support, source: onChain.final ? 'final' : 'snapshot' } : null,
  }
}

// Running referenda's tallies and phase changes are what a reader polls for, and the
// lifecycle the list folds is itself held for 6 s, so the list keeps that cadence. It is
// served stale while one rebuild replaces it (a build reads the lifecycle, the enactment
// table and the running referenda's live tallies — up to a second), so no reader waits
// on a rebuild once the list exists; the stale bound only covers failing builds.
const STATES_FRESH_MS = 6_000
const STATES_STALE_MS = 120_000
// The enactment table changes when an approved referendum's call runs; reading it
// (a few hundred rows) and hashing every index's task id is cheap, but not per 6 s.
const ENACTMENTS_TTL_MS = 30_000

async function enactmentMoments(maxIndex: number): Promise<Map<number, EnactmentMoment>> {
  return cached(`explorer:referendum-states:enactments:${maxIndex}`, ENACTMENTS_TTL_MS, async () => {
    const out = new Map<number, EnactmentMoment>()
    for (const [index, { outcome, row }] of await loadEnactmentOutcomes(maxIndex)) {
      out.set(index, { outcome, blockHeight: Number(row.block_height), timestamp: row.ts })
    }
    return out
  })
}

const RUNNING = new Set(['submitted', 'deciding', 'confirming'])

/**
 * Lays each RUNNING referendum's live tally over its chain tally, in place. A running
 * referendum's chain tally is the decision-start snapshot every later vote has moved
 * past, and a preparing one has none though it can already hold votes; the live tally
 * is the pallet's storage, read for the few running. A failed or empty read keeps what
 * the chain published.
 */
export async function withLiveTallies(states: Array<Omit<ReferendumState, 'title'>>, live: (index: number) => Promise<{ ayes: string; nays: string; support: string } | null>): Promise<void> {
  await Promise.all(states.map(async state => {
    if (!RUNNING.has(state.status)) return
    const tally = await live(state.index).catch(() => null)
    if (tally) state.tally = { ayes: tally.ayes, nays: tally.nays, support: tally.support, source: 'live' }
  }))
}

/** Every OpenGov referendum's state, newest index first. */
export async function getReferendumStates(): Promise<ReferendumState[]> {
  const folded = await cachedSwr('explorer:referendum-states', STATES_FRESH_MS, STATES_STALE_MS, async () => {
    const lifecycle = await allOpengovLifecycle()
    const maxIndex = Math.max(-1, ...lifecycle.keys())
    const enactments = maxIndex >= 0 ? await enactmentMoments(maxIndex) : new Map<number, EnactmentMoment>()
    const states = [...lifecycle.entries()].map(([index, rows]) => foldReferendumState(index, rows, enactments.get(index) ?? null))
    await withLiveTallies(states, index => liveReferendumState(index))
    return states.sort((a, b) => b.index - a.index)
  })
  // Titles are laid over at read time, never baked into the cache, as the directory does:
  // a hidden description drops its title as soon as the forum snapshot does.
  return folded.map(state => ({ ...state, title: referendumTitleFor('opengov', state.index) }))
}


import type { ReactNode } from 'react'
import { estimateBlockCountdown } from '../utils/blockCountdown'
import { blockSeconds, fmtDuration } from '../utils/dca'
import { MomentLink } from './ui'
import { Link, paths } from '../router'
import { perbillPct } from './gov/GovUi'
import type { ExplorerStats, ReferendumProgress, ReferendumTimelineEntry, ReferendumTrackRef } from '../types'

// Where a running OpenGov referendum stands on its track — the
// progress view: the three lifecycle phases with their clocks, and the two
// threshold gauges (approval and support against the track's decaying curves).
//
// Every future moment here is a BLOCK the runtime will act on, so it is shown
// the way the DCA page shows its next execution: estimateBlockCountdown against
// the live head, at the chain's measured pace. Durations of whole track periods
// (a 100,800-block decision period) are runtime constants derived from the
// nominal slot time, so those convert through blockSeconds' nominal fallback.

const PERBILL = 1_000_000_000

// "Tue 26 Aug · 14:32 UTC" — F.datetime without the seconds, for moments that
// are estimates to begin with.
function fmtEta(ms: number): string {
  const d = new Date(ms)
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const p = (n: number) => String(n).padStart(2, '0')
  return `${days[d.getUTCDay()]} ${p(d.getUTCDate())} ${mon[d.getUTCMonth()]} · ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`
}

function clampPct(value: number): number {
  return Math.max(0, Math.min(100, value))
}

interface Segment {
  key: string
  label: string
  state: 'done' | 'current' | 'future'
  pct: number
  note: ReactNode
}

function Countdown({ target, stats, now, prefix }: { target: number; stats: ExplorerStats; now: number; prefix: string }) {
  const eta = estimateBlockCountdown(target, stats.headBlock, stats.headTime, now, blockSeconds(stats.avgBlockSec))
  if (!eta) return <>{prefix} soon</>
  return <>{prefix} in ~{fmtDuration(eta.secondsUntil)} <span className="ref-eta-date">· {fmtEta(eta.etaMs)}</span></>
}

export function ReferendumProgressCard({ progress, track, stats, now, gauges = true, bare = false }: {
  progress: ReferendumProgress
  track: ReferendumTrackRef
  stats: ExplorerStats
  now: number
  /** The approval and support gauges under the phases; off where the page shows them elsewhere. */
  gauges?: boolean
  /** Without its card: the phases sit straight on the section (the referendum page's Status). */
  bare?: boolean
}) {
  const head = stats.headBlock
  // Two clocks, deliberately distinct (see ExplorerStats): a track period is a
  // runtime BLOCK-COUNT constant, so its duration converts at the nominal slot
  // time — at today's ~5s measured pace the 7,200-block confirm period would
  // otherwise read 9h49m instead of the 12 hours the runtime means. Countdowns
  // to a specific future block are the opposite case and use the measured pace
  // (inside Countdown, via estimateBlockCountdown).
  const periodLabel = (blocks: number) => fmtDuration(blocks * blockSeconds(stats.nominalBlockSec))

  const segments: Segment[] = []

  // Prepare — from submission until the decision period opens. Shown only while
  // it is the current phase: once deciding, the prepare wait is history the
  // timeline already tells, and a third bar was noise. The track's
  // preparePeriod is only the MINIMUM: deciding also needs the decision deposit
  // and a free slot (maxDeciding per track), so an overdue prepare phase names
  // what it is waiting for instead of showing a stuck countdown.
  if (progress.decisionStartBlock == null) {
    const target = progress.earliestDecisionBlock ?? progress.submittedBlock
    segments.push({
      key: 'prepare', label: 'Prepare', state: 'current',
      pct: clampPct(((head - progress.submittedBlock) / Math.max(target - progress.submittedBlock, 1)) * 100),
      note: !progress.decisionDepositPlaced
        ? <>needs a decision deposit{progress.timeoutBlock != null && <> · <Countdown target={progress.timeoutBlock} stats={stats} now={now} prefix="times out" /></>}</>
        : head < target
          ? <Countdown target={target} stats={stats} now={now} prefix="decision opens" />
          : <>waiting for a free slot on its track</>,
    })
  }

  // Decide — the decision-period clock keeps running while a confirmation is in
  // progress (an aborted confirm falls back into it), so this bar fills on
  // elapsed time whichever phase is current.
  if (progress.decisionStartBlock == null) {
    segments.push({ key: 'decide', label: 'Decide', state: 'future', pct: 0, note: <>{periodLabel(track.decisionPeriod)}</> })
  } else {
    const pct = clampPct(((head - progress.decisionStartBlock) / track.decisionPeriod) * 100)
    segments.push({
      key: 'decide', label: 'Decide',
      state: progress.phase === 'deciding' ? 'current' : 'done',
      pct,
      note: progress.phase === 'deciding'
        ? (progress.decisionEndBlock != null && head < progress.decisionEndBlock
          ? <Countdown target={progress.decisionEndBlock} stats={stats} now={now} prefix="ends" />
          : <>ending…</>)
        : <>in confirmation</>,
    })
  }

  // Confirm — approval and support must hold above their curves for the whole
  // confirm period; a dip aborts it back into deciding.
  if (progress.phase === 'confirming' && progress.confirmStartBlock != null && progress.confirmEndBlock != null) {
    segments.push({
      key: 'confirm', label: 'Confirm', state: 'current',
      pct: clampPct(((head - progress.confirmStartBlock) / Math.max(progress.confirmEndBlock - progress.confirmStartBlock, 1)) * 100),
      note: <Countdown target={progress.confirmEndBlock} stats={stats} now={now} prefix="confirms" />,
    })
  } else {
    // While deciding, the confirm segment says when confirmation could BEGIN:
    // the moment the decaying bars meet today's tally ('on-track'), or that
    // they never will as voted ('short').
    const projection = progress.projection
    segments.push({
      key: 'confirm', label: 'Confirm', state: 'future', pct: 0,
      note: projection?.state === 'on-track' && projection.confirmableAtBlock != null
        ? <Countdown target={projection.confirmableAtBlock} stats={stats} now={now} prefix="can start" />
        : projection?.state === 'short'
          ? <span className="ref-short">needs more votes to reach it</span>
          : <>{periodLabel(track.confirmPeriod)}</>,
    })
  }

  return (
    <div className={`ref-progress${bare ? ' bare' : ' detail-card'}`}>
      <div className="ref-phases">
        {segments.map(seg => (
          <div key={seg.key} className={`ref-phase ${seg.state}`}>
            <div className="ref-phase-head">
              <span className="ref-phase-label">{seg.label}</span>
              <span className="ref-phase-note">{seg.note}</span>
            </div>
            <div className="ref-phase-bar"><div className="ref-phase-fill" style={{ width: `${seg.pct}%` }} /></div>
          </div>
        ))}
      </div>
      {gauges && (progress.approval || progress.support) && (
        <div className="ref-gauges">
          {progress.approval && <Gauge label="Approval" hint="The share of the voting power that said aye" gauge={progress.approval} projection={progress.projection} stats={stats} now={now} />}
          {progress.support && <Gauge label="Support" hint="HDX that voted aye or abstain, as a share of all HDX" gauge={progress.support} projection={progress.projection} stats={stats} now={now} />}
        </div>
      )}
    </div>
  )
}

// One threshold gauge: the referendum's current share against the bar the track
// curve sets at this moment of the decision period. The tick is the threshold;
// it slides toward zero (support) or 50% (approval) as the period elapses.
// The fill is the measure's own colour (approval green, support blue) while it clears
// the bar; under it, amber while the falling bar is projected to meet it, red when not.
function Gauge({ label, hint, gauge, projection, stats, now }: {
  label: string; hint: string; gauge: NonNullable<ReferendumProgress['approval']>
  projection: ReferendumProgress['projection']; stats: ExplorerStats; now: number
}) {
  const current = gauge.currentPerbill
  const below = gauge.passing === false
  const state = gauge.passing == null ? 'unknown' : !below ? 'pass' : projection?.state === 'on-track' ? 'below' : 'fail'
  return (
    <div className={`ref-gauge ${label.toLowerCase()} ${state}`} title={hint}>
      <div className="ref-gauge-head">
        <span className="ref-gauge-label">{label}</span>
        <span className="ref-gauge-nums mono">
          {current != null ? <span className="ref-gauge-current">{perbillPct(current, gauge.thresholdPerbill)}</span> : <span className="muted">not known</span>}
          <span className="muted"> · needs ≥ {perbillPct(gauge.thresholdPerbill, current)}</span>
        </span>
      </div>
      <div className="ref-gauge-bar">
        {current != null && <div className="ref-gauge-fill" style={{ width: `${clampPct(current / (PERBILL / 100))}%` }} />}
        <div className="ref-gauge-tick" style={{ left: `${clampPct(gauge.thresholdPerbill / (PERBILL / 100))}%` }} />
      </div>
      {state === 'below' && projection?.confirmableAtBlock != null && (
        <div className="ref-gauge-note below">below today’s bar · <Countdown target={projection.confirmableAtBlock} stats={stats} now={now} prefix="falling to meet it" /></div>
      )}
      {gauge.source === 'attributed' && (
        <div className="ref-gauge-note">delegated votes not included</div>
      )}
    </div>
  )
}

// ---- timeline ----

// Product names for the lifecycle events. Anything unmapped falls back to its
// event name with the pallet prefix stripped.
const EVENT_LABELS: Record<string, string> = {
  'Referenda.Submitted': 'Submitted',
  'Referenda.DecisionDepositPlaced': 'Decision deposit placed',
  'Referenda.DecisionDepositRefunded': 'Decision deposit refunded',
  'Referenda.SubmissionDepositRefunded': 'Submission deposit refunded',
  'Referenda.DecisionStarted': 'Decision started',
  'Referenda.ConfirmStarted': 'Confirmation started',
  'Referenda.ConfirmAborted': 'Fell below a bar, confirmation stopped',
  'Referenda.Confirmed': 'Confirmed',
  'Referenda.Approved': 'Approved',
  'Referenda.Rejected': 'Rejected',
  'Referenda.Cancelled': 'Cancelled',
  'Referenda.TimedOut': 'Timed out',
  'Referenda.Killed': 'Killed',
  'Referenda.MetadataSet': 'Extra information added',
  'Referenda.MetadataCleared': 'Extra information removed',
  'Democracy.Started': 'Started',
  'Democracy.Passed': 'Passed',
  'Democracy.NotPassed': 'Not passed',
  'Democracy.Cancelled': 'Cancelled',
  'Democracy.Vetoed': 'Vetoed',
  'Democracy.Executed': 'Executed',
}

const GOOD_EVENTS = new Set(['Referenda.Confirmed', 'Referenda.Approved', 'Democracy.Passed', 'Democracy.Executed'])
const BAD_EVENTS = new Set(['Referenda.Rejected', 'Referenda.Cancelled', 'Referenda.TimedOut', 'Referenda.Killed', 'Referenda.ConfirmAborted', 'Democracy.NotPassed', 'Democracy.Cancelled', 'Democracy.Vetoed'])
const PHASE_EVENTS = new Set(['Referenda.Submitted', 'Referenda.DecisionStarted', 'Referenda.ConfirmStarted', 'Democracy.Started'])

// An OpenGov enactment is a Scheduler event, so its name says only that a scheduled task ran
// — the referendum's own events stop at Confirmed. What it MEANS is in the outcome, which is
// why these two read off that and not off the event name: a dispatch that errored and a call
// that was gone by enactment time are both "confirmed but never took effect".
const OUTCOME_LABELS: Record<string, string> = {
  ok: 'Executed',
  failed: 'Execution failed',
  unavailable: 'Not executed: its content was missing',
}

// A scheduled execution's own outcome, said as the follow-on it is. An approved call that only
// files more work leaves nothing at its enactment block to look at, so these rows are what make
// the timeline point at the blocks that did the thing.
const SCHEDULED_LABELS: Record<string, string> = {
  ok: 'Scheduled execution',
  failed: 'Scheduled execution failed',
  unavailable: 'Scheduled execution did not run: its content was missing',
}
const SCHEDULED_STATE_LABELS: Record<string, string> = {
  pending: 'Execution scheduled',
  cancelled: 'Scheduled execution cancelled',
  // Its block came and went with no dispatch indexed — cancelled earlier, or dropped. The row
  // says what is known (it did not run) and not what cannot be read from the due block.
  dropped: 'Scheduled execution never ran',
}

function entryLabel(entry: ReferendumTimelineEntry): string {
  if (entry.scheduled) {
    const label = entry.scheduled.state === 'ran'
      ? (entry.outcome ? SCHEDULED_LABELS[entry.outcome] : null) ?? 'Scheduled execution'
      : SCHEDULED_STATE_LABELS[entry.scheduled.state] ?? 'Scheduled execution'
    // A task filed by a task: say how far down the chain it sits, so a two-step enactment does
    // not read as two independent executions.
    return entry.scheduled.depth > 1 ? `${label} (step ${entry.scheduled.depth})` : label
  }
  if (entry.outcome) return OUTCOME_LABELS[entry.outcome] ?? entry.outcome
  return EVENT_LABELS[entry.event] ?? entry.event.replace(/^[^.]+\./, '')
}

function dotClass(entry: ReferendumTimelineEntry): string {
  if (entry.scheduled && entry.scheduled.state !== 'ran') return entry.scheduled.state === 'pending' ? 'phase' : 'bad'
  if (entry.outcome) return entry.outcome === 'ok' ? 'good' : 'bad'
  if (GOOD_EVENTS.has(entry.event)) return 'good'
  if (BAD_EVENTS.has(entry.event)) return 'bad'
  if (PHASE_EVENTS.has(entry.event)) return 'phase'
  return 'admin'
}

export function ReferendumTimeline({ timeline, truncated, now, upcoming = [] }: {
  timeline: ReferendumTimelineEntry[]; truncated?: boolean; now: number
  /** Moments still ahead (projected at the governance clock's pace), drawn in grey after the past ones. */
  upcoming?: { label: string; block: number; ms: number }[]
}) {
  return (
    <div className="panel ref-timeline">
      {timeline.map((entry, i) => (
        // Scheduled rows are indented under the enactment that filed them, one step per level,
        // so the chain reads as consequences rather than as a flat list of equals.
        <div className={`ref-tl-row${entry.scheduled ? ' sub' : ''}`} key={`${entry.blockHeight}-${entry.event}-${i}`}>
          <span className={`ref-tl-dot ${dotClass(entry)}`} style={entry.scheduled ? { marginLeft: (entry.scheduled.depth - 1) * 12 } : undefined} />
          <span className="ref-tl-label">{entryLabel(entry)}</span>
          <span className="ref-tl-when mono">
            {/* A row that has not run has no moment to link, so the block it is due in carries
                the link instead — the block page counts down to a height the chain has not
                reached yet. */}
            {entry.timestamp
              ? <>
                <MomentLink at={entry} now={now} />
                <span className="ref-tl-block muted"> · #{entry.blockHeight.toLocaleString('en-US')}</span>
              </>
              : <Link to={paths.block(entry.blockHeight)} className="hash">#{entry.blockHeight.toLocaleString('en-US')}</Link>}
          </span>
        </div>
      ))}
      {upcoming.map(m => (
        <div className="ref-tl-row projected" key={`up-${m.label}-${m.block}`}>
          <span className="ref-tl-dot future" />
          <span className="ref-tl-label">{m.label}</span>
          <span className="ref-tl-when mono" title={`Block #${m.block.toLocaleString('en-US')}(estimate)`}>≈ {fmtEta(m.ms)}</span>
        </div>
      ))}
      {truncated && (
        <div className="ref-tl-row">
          <span className="ref-tl-dot admin" />
          <span className="ref-tl-label muted">More scheduled executions follow; they are not listed here.</span>
        </div>
      )}
    </div>
  )
}

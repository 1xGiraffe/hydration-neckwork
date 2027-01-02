import { createHash, createHmac, randomBytes } from 'node:crypto'
import { onSwapsFiled, swapsFiledHead } from '../db/accountSwapQueue.ts'
import { withQueryLogComment, type ClickHouseClient } from '../db/client.ts'
import { looperStates, type LooperState } from '../services/looper.ts'
import { normalizeAddress } from '../services/addressIdentity.ts'
import { assetDescriptor, displayDescriptor, idsDisplayedAs } from '../services/explorerAssets.ts'
import { avgBlockMsSql, clampBlockMs, NOMINAL_PARA_BLOCK_MS } from '../services/blockTime.ts'
import {
  accountRef, activityRowMatchesAction, activityTypeMatchesFamily, assetIdFromMmAddress, blockFloorBound, ensurePrices,
  activityScopesAbove, getAddressActivity, getListTagActivity, getMarketHealthFactor, heldLoopersByAddress, getRecentActivity, getTagActivity, isIntentFillAction,
  mmMarketByKey, mmReserveIdsForAsset, publishIndexedRawHead,
  type AccountRef, type ActivityPageOptions, type ActivityRow,
  type ActivityScope, type SettleBudget,
} from '../services/explorerService.ts'
import { readFeeMultiplier } from '../services/feeMultiplier.ts'
import type { OracleSenderRow } from '../services/oracleSenders.ts'
import { currentOracleWatch, type OracleDeviationRow, type OracleJitterRow, type OracleSilenceRow } from '../services/oracleWatch.ts'
import { CAP_CHANGE_TOPICS, capChangesInWindow, capIsFull, moneyMarketCapStates, tokenAmount, type CapChange, type ReserveCapState } from '../services/moneyMarketCaps.ts'
import { getSecurityDashboard, securityTimelineThrough, TIMELINE_EVENTS, TIMELINE_LOG_TOPICS, type SafetyEvent } from '../services/securityService.ts'
import { isGenericReferendumTitle, referendumTitleFor } from '../services/referendumTitleService.ts'
import { enactmentOutcomeFrom, referendumEnactmentTaskId } from '../services/governanceService.ts'
import { tagMapFor } from '../services/userListService.ts'
import { tagForAccount } from '../services/tagService.ts'
import {
  commitNotifications, prepareNotifications, sendOutbound, type DeliverableNotification,
} from './delivery.ts'
import {
  KIND_LABELS, REFERENDUM_PHASES, TC_MOTION_PHASES,
  type NotificationKind, type RuleParams, type SafetyKind,
} from './notificationRules.ts'
import {
  getWormholeAlertState, getWormholeSnapshotGeneration, type WormholeAlertState,
} from '../services/wormholeNttService.ts'
import {
  activeRulesByKind, allRules, armStateKey, channelsFor, expireRule, getChannel, getNotificationState, hasNotification,
  lastSentStateKey, setNotificationState, setNotificationStates, type NotificationChannel, type NotificationRule,
} from './notificationStore.ts'
import { resolveActivityTarget } from './ruleTargets.ts'
import {
  account as accountPart, amount as amountPart, code as codePart, compactAmount, compactUsd,
  humanDuration, renderList, renderNotification, shortAddress, shortHash, text as textPart, usd as usdPart,
  type RenderAccount, type RenderInput, type RenderPart, type RenderedNotification,
} from './render.ts'
import { bilActionSlug } from '../services/bil.ts'
import { holdsActivity, holdsAny, readBlockContents, type BlockContents } from './blockContents.ts'
import {
  FORUM_KINDS, forumLaneStatus, persistForumLane, renderForumMatch, resetForumLaneForTests, runForumLane,
  type ForumLaneOutcome, type ForumMatchPayload,
} from './forumLane.ts'
import {
  governanceGroupMatches, govAccountKey, govSource, renderGovMatch, resetGovernanceLaneForTests, ruleFloors,
  type GovKind, type GovMatchPayload,
} from './governanceLane.ts'
import { asJob } from '../services/runningJobs.ts'

// The trigger evaluator: one always-on loop that turns each new stretch of the
// chain into notifications.
//
// It is deliberately independent of the SSE-gated live-head service — that one
// stops polling when no browser is watching, and an alert must fire whether or
// not anybody has the explorer open — so this module owns its own interval.
//
// Two lanes:
//   * the ROW lane, every tick, over each kind's own block window
//     `(cursor, head]`: one source read per KIND — or, for the two activity
//     kinds, per watched address/asset — never per rule, with every rule's own
//     filters re-applied to the shared rows by a pure function;
//   * the SNAPSHOT lane, every fifth tick, for the value triggers (price, health
//     factor, money-market cap) that describe a level rather than an event.
//     They are edge-triggered with a persisted armed flag, so a value parked
//     just past its threshold produces one notification, not one every 30
//     seconds.
//
// Between ticks a short HEAD PASS matches each final block as soon as its rows are readable
// (runHeadPass), so what a row lane finds there does not wait for the tick.
//
// All I/O lives in the loop below; every matching decision is a pure function
// over already-fetched rows, which is what the tests exercise.

/* ============ cursor + window ============ */

// The evaluator's high-water mark, anchored on the LIVE pipeline's head:
//
//   SELECT max(last_block) FROM raw_ingestion_state FINAL WHERE pipeline_id = 'raw-live'
//
// The `pipeline_id` filter is the backfill-immunity gate, not a detail. Backfill
// workers run under their own `raw-backfill-*` ids and walk DOWNWARD, so every
// row they insert lands below this cursor and can never fire a notification —
// and neither can a repair INSERT, an MV rebuild, or a re-derivation.
//
// AGENTS.md calls a forward high-water cursor WRONG for read models, precisely
// because it goes blind to blocks backfilled beneath it. That blind spot is the
// required behavior here: a notification is a statement about something that
// just happened, and re-indexing 2024 must not page anybody. Read models keep
// using ingest-time bucket diffs/atomic-replace; this cursor is the one sanctioned
// exception and must stay pinned to the live pipeline.
//
// The cursor is PER KIND (`cursor:<kind>`), because the kinds do not all read a
// source that tracks the head. A SQL-windowed kind queries `(cursor, head]` and
// advances to the head; the safety kind reads a shared 20s/120s cached dashboard
// snapshot, so its newest row is normally BEHIND the head — a head-anchored
// cursor would step over every safety action ever emitted between two ticks. It
// therefore advances only to the newest block the timeline it saw actually
// contained. Both keep the same blind spot below the cursor, which is what makes
// a backfill silent; a lane with no stored cursor seeds from the head (or, for
// safety, its newest timeline row) rather than evaluating.
const LIVE_PIPELINE_ID = 'raw-live'
export const cursorKey = (kind: RowLaneKind): string => `cursor:${kind}`

// How far behind the head a single tick may look. A longer gap (a restart, a
// stalled evaluator, a paused api) is skipped rather than replayed: nobody
// wants an hour of alerts at once, and the inbox is not a backlog queue.
//
// Raisable for a deliberate catch-up after a lane lost a stretch (an incident, a
// long outage): one tick with a wide window replays it, and every match already
// delivered is dropped by its (rule, row) identity, so a replay can only add what
// was missed. Put it back afterwards — a permanently wide window would turn a
// restart into an alert flood.
const MAX_WINDOW_BLOCKS = Math.max(1, Number(process.env.NOTIFICATIONS_MAX_WINDOW_BLOCKS) || 600)

/**
 * The lane alarm: an operator signal that a lane is about to lose rows (it can
 * only observe — it never moves, widens or replays a cursor).
 *
 * A lane is ALARMED when it has failed `LANE_ALARM_FAILURES` ticks in a row, or
 * its cursor stands more than `LANE_ALARM_BEHIND_BLOCKS` behind the head it is
 * anchored on. The block threshold is half the window clamp: a cursor that falls
 * MAX_WINDOW_BLOCKS behind has its oldest blocks written off by `resolveWindow`
 * for good, so the alarm has to sound with half the clamp still in hand (~30
 * minutes at 6 s blocks by default). Five failures is 75 s of 15 s ticks — past a
 * single ClickHouse hiccup or a merge stall, far before the clamp is in reach.
 * It clears with hysteresis (no failure this tick AND back within half the block
 * threshold), so a cursor hovering at the line is one raise and one clear, not a
 * log line per tick.
 */
export const LANE_ALARM_FAILURES = 5
export const LANE_ALARM_BEHIND_BLOCKS = Math.max(1, Math.floor(MAX_WINDOW_BLOCKS / 2))
const LANE_ALARM_CLEAR_BLOCKS = Math.floor(LANE_ALARM_BEHIND_BLOCKS / 2)

/**
 * Blocks BELOW the cursor a page-backed lane re-reads on every tick.
 *
 * The activity feed is a page, not a stream: a row becomes visible on it only
 * once every source it is assembled from has it, and the lane's window is
 * anchored on the raw head. An OTC fill is the case that proved it — it reaches
 * its MAKER's page through the order set the maker's own reserve resolves, so at
 * head time the row can be one tick late, and a forward-only cursor steps past it
 * for good (measured: the maker's fills never notified while the same rule's
 * placements did).
 *
 * Re-reading a short trailing stretch costs nothing — it is the same page the
 * tick already fetched, matched against a slightly wider window — and cannot
 * double-send: a match's identity is `(ruleId, blockHeight-eventIndex)`, which
 * the inbox key and the recent-id set both collapse. What it buys is that a row
 * one tick late is delivered late instead of never.
 */
const TRAILING_RECHECK_BLOCKS = Math.max(0, Number(process.env.NOTIFICATIONS_RECHECK_BLOCKS) || 150)

/** The window a page-backed lane matches: the cursor's, widened backwards by the re-check. */
export function recheckWindow(window: BlockWindow, blocks = TRAILING_RECHECK_BLOCKS): BlockWindow {
  return { from: Math.max(0, window.from - blocks), to: window.to }
}

// The row lanes read only the blocks since their cursor, so a slower tick costs
// latency, not coverage: 15 s is a few blocks per tick, and every read the lanes
// make per tick is paid once per tick rather than once per block.
const DEFAULT_EVAL_MS = 15_000
// The value triggers (price, health factor, a reserve's cap headroom) run every
// second tick — every 30 s at the default tick.
export const SNAPSHOT_EVERY_TICKS = 2
// Rows fetched per activity source per tick. ~600 blocks of head movement
// between ticks is already the clamp, so one page covers a normal tick many
// times over; a page that turns out to be too small is refetched once.
const ACTIVITY_PAGE = 50
const ACTIVITY_PAGE_WIDE = 250
// Activity source fetches one tick may spend PER KIND. Groups beyond it are
// deferred to a later tick by a persistent rotation, and the kind's cursor
// advances only as far as EVERY group has been read (see groupsCoveredTo) — so
// a deferred group loses nothing until the window clamp catches up with it. At
// 25 fetches per 15s tick the rotation covers 100 groups a minute, and the clamp
// is ~600 blocks (~20 minutes), so a deployment stays lossless up to about two
// thousand watched addresses with something to read (a quiet one costs no fetch, see
// quietActivityGroups). The budget is per kind rather than shared because the row
// lane visits the kinds in a fixed order, and a shared budget the first kind can
// exhaust would starve the second one forever.
const SOURCE_FETCH_CAP = 25
// Bound on a raw window query. The window is at most 600 blocks, so this is
// only ever reached by a rule matching a very common pallet.
const RAW_WINDOW_CAP = 5_000
// Matches listed by name in a coalesced message before it says "and N more".
const COALESCE_LIST = 5
// Upper bound on outbound messages per rule per tick (see outboundGroups): a
// catch-up window holds dozens of blocks and must not arrive as a push burst.
export const MAX_OUTBOUND_SENDS = 5
// Inbox rows one rule may write in one tick. The oldest matches keep their own
// detail row and the remainder collapses into a single digest row, so a rule on
// a busy pallet costs a bounded write instead of thousands.
const INBOX_ROWS_PER_RULE = 20
// How often the cursors are persisted while nothing fires. They are
// authoritative in memory; the row exists so a restart does not replay, and a
// tick that delivered something persists at once.
const CURSOR_PERSIST_MS = 60_000
// Re-arm band for the value triggers: the value has to come back 2% past the
// threshold before the rule can fire again, so a level oscillating on the line
// produces one notification rather than a stream.
const HYSTERESIS = 0.02
// How long one outbound message shadows an identical one (see claimOutbound).
// Long enough to cover the lanes drifting apart — two rules matching one event
// can land in different ticks, because each kind carries its own cursor — and
// short enough that a genuinely recurring alert is never swallowed.
const OUTBOUND_DEDUP_MS = 10 * 60_000

export interface BlockWindow { from: number; to: number }

// Clamp the window and report what the clamp skipped. `from` is exclusive,
// `to` inclusive.
export function resolveWindow(cursor: number, head: number): { window: BlockWindow; skipped: number } {
  const to = Math.max(cursor, head)
  const from = to - cursor > MAX_WINDOW_BLOCKS ? to - MAX_WINDOW_BLOCKS : cursor
  return { window: { from, to }, skipped: from - cursor }
}

export const inWindow = (blockHeight: number, w: BlockWindow): boolean => blockHeight > w.from && blockHeight <= w.to

/**
 * How far a FEED-BACKED lane may advance its cursor: only as far as its source
 * has demonstrably reached.
 *
 * The cursor is anchored on the raw ingestion head, but the activity feed is
 * keyed and built on its own head (`indexedRawHead` — all pipelines, a 1.5s
 * cache, plus an SSE-published floor), and ClickHouse gives no ordering between
 * the insert that moves `raw_ingestion_state` and the inserts that carry a
 * block's rows. A window can therefore name blocks the page provably could not
 * have contained, and because the cursor only moves forward, stepping over them
 * loses them for good rather than late.
 *
 * Clamping holds those blocks back for the next window to re-read. It never
 * regresses below `from`: the lane has already accounted for everything at or
 * below its own cursor.
 */
export function windowCoveredTo(window: BlockWindow, sourceHead: number): number {
  return Math.max(window.from, Math.min(window.to, sourceHead))
}

/** The source groups a page-backed lane rotates over, and the ones this tick asked. */
export interface GroupVisit { all: readonly string[]; visited: readonly string[] }

/**
 * Where a lane that rotates over source GROUPS may stand: the oldest block any
 * of its current groups was last read up to.
 *
 * The fetch budget lets one tick ask only SOURCE_FETCH_CAP groups, so with more
 * groups than that every tick leaves some unasked. Holding the whole lane while
 * any group is deferred would not do: past the cap EVERY tick defers one,
 * so the cursor would never move again while the clamp re-reads the same 600
 * blocks each tick, with a 750-block page for every target where a few blocks
 * would do (and a busy target's page saturates over 750 blocks, which IS a loss).
 *
 * Per group instead: a group this tick visited has been read up to `covered`
 * (the window the tick matched, clamped to the source watermark); a group never
 * visited holds the lane at `held`, which a rotation reaches within a few ticks;
 * and the lane stands at the minimum over the groups it has NOW, so a group
 * whose rules were deleted stops holding anything. `seen` is the kind's
 * coverage, updated in place and pruned to the current group set. Never below
 * `held`: a cursor does not regress.
 */
export function groupsCoveredTo(seen: Map<string, number>, groups: GroupVisit, covered: number, held: number): number {
  for (const key of groups.visited) seen.set(key, Math.max(seen.get(key) ?? 0, covered))
  const current = new Set(groups.all)
  for (const key of [...seen.keys()]) if (!current.has(key)) seen.delete(key)
  let floor = covered
  for (const key of groups.all) {
    const at = seen.get(key)
    if (at == null) return held
    floor = Math.min(floor, at)
  }
  return Math.max(held, floor)
}

// Finality gate: the pending-head layer marks its rows `finalized: false` and
// the transaction pool marks its projections `mempool: true`. Neither is a fact
// yet, and a reorg would make a sent notification unretractable.
export const isFinalRow = (row: { finalized?: boolean; mempool?: boolean }): boolean =>
  row.finalized !== false && row.mempool !== true

// A page that starts above the cursor may have older matches behind it. The
// loop reacts by refetching once with a wider page.
export function pageMissedRows(rows: readonly { blockHeight: number }[], w: BlockWindow, limit: number): boolean {
  if (rows.length < limit) return false
  const oldest = rows.reduce((m, r) => Math.min(m, r.blockHeight), Number.POSITIVE_INFINITY)
  return Number.isFinite(oldest) && oldest > w.from
}

/* ============ matches ============ */

export type ReferendumPhase = typeof REFERENDUM_PHASES[number]

export interface ChainEventRow {
  blockHeight: number
  eventIndex: number
  extrinsicIndex: number | null
  name: string
}
export interface ChainExtrinsicRow {
  blockHeight: number
  extrinsicIndex: number
  callName: string
  success: boolean
  signer: AccountRef | null
}
export interface ReferendumEventRow {
  blockHeight: number
  eventIndex: number
  index: number
  phase: ReferendumPhase
  /** Executed phase only: how the enactment went (see enactmentOutcomeFrom). */
  outcome?: 'ok' | 'failed' | 'unavailable' | null
}

export type TcMotionPhase = typeof TC_MOTION_PHASES[number]

// One Technical Committee motion event. The proposal hash is the motion's
// identity in every phase — the committee pallet reports no index after
// `Proposed` — and the per-phase fields are exactly what the event carries.
export interface TcMotionEventRow {
  blockHeight: number
  eventIndex: number
  extrinsicIndex: number | null
  phase: TcMotionPhase
  proposalHash: string
  /** The member who proposed or voted, when the event names one. */
  actor: AccountRef | null
  /** How THIS member voted (voted phase only). */
  aye: boolean | null
  /** The running tally the event reports (voted, closed). */
  yes: number | null
  no: number | null
  /** Ayes needed to pass, on Proposed. */
  threshold: number | null
  /** Whether the dispatched call succeeded, on an executed phase. */
  ok: boolean | null
}

export type MatchPayload =
  | { lane: 'activity'; row: ActivityRow }
  | { lane: 'safety'; event: SafetyEvent }
  | { lane: 'referendum'; row: ReferendumEventRow; title: string | null }
  | { lane: 'tc-motion'; row: TcMotionEventRow }
  | { lane: 'event'; row: ChainEventRow }
  | { lane: 'extrinsic'; row: ChainExtrinsicRow }
  | { lane: 'price'; assetId: number; direction: 'above' | 'below'; threshold: number; value: number }
  | { lane: 'block'; block: number }
  | { lane: 'health-factor'; address: string; account: AccountRef | null; threshold: number; value: number
      /** The isolated market's display label — a health factor means nothing without saying whose. */
      market: string
      /** Set for the loan of a Looper position the account holds; `address` is then the position's contract. */
      looper?: { id: string } }
  | { lane: 'mm-cap'; market: string; side: CapSide
      /** true = the cap was reached, false = the reserve opened up again. */
      full: boolean
      assetId: number | null; symbol: string | null; reserveAddress: string
      /** Whole tokens: what the side holds now, and the cap it is held against. */
      used: number; cap: number }
  | { lane: 'mm-cap-change'; market: string; side: CapSide
      assetId: number | null; symbol: string | null; reserveAddress: string
      /** Whole tokens; null = no cap (Aave's 0 sentinel) on that side of the change. */
      from: number | null; to: number | null
      /** Whole tokens free under the new cap right after the change; null when unknown. */
      free: number | null }
  | { lane: 'dca-start'; row: DcaScheduleRow; hourlyUsd: number; perExecutionUsd: number
      /** Budget of the sold asset in USD; null for an unbounded schedule. */
      totalUsd: number | null
      /** Planned executions — exact for a Sell, USD-estimated for a Buy. */
      executions: number | null
      periodMs: number; runtimeMs: number | null }
  | { lane: 'safety-state'; event: SafetyStateEvent; symbol: string; chainName: string
      /** Deficit only: how much minted supply has no custody behind it. */
      deficitUsd?: number
      /** Queue events only. */
      digest?: string; amount?: number; releasableAt?: string | null
      /** Fuse only: which leg, how spent it is, and what it is spending. */
      direction?: FuseDirection; utilizationPct?: number; limit?: number; durationSec?: number
      /** Egress only: which level crossed, and the HDX the budget has charged (`limit` is its cap). */
      level?: 'warn' | 'full'; used?: number
      /** Fees only: the network fee multiplier. */
      multiplier?: number }
  | { lane: 'oracle-state'; event: 'oracle'; row: OracleDeviationRow }
  | { lane: 'oracle-state'; event: 'jitter'; row: OracleJitterRow; hours: number }
  | { lane: 'oracle-state'; event: 'silent'; row: OracleSilenceRow }
  | { lane: 'oracle-state'; event: 'gas'; row: OracleSenderRow }
  | ForumMatchPayload
  | GovMatchPayload

/** A DCA schedule as it was created: the standing order, not any one execution.
 * Since runtime 443 a DCA intent is one too: `intentId` names it (its u128 id as a
 * decimal string) and `id` is then its short `seq` handle, never a schedule id. */
export interface DcaScheduleRow {
  id: number
  intentId?: string
  blockHeight: number
  who: string
  assetIn: number
  assetOut: number
  /** 'Sell' prices `amountPer` in assetIn, 'Buy' in assetOut — the MV writes whichever leg was fixed. */
  direction: string
  amountPer: string
  /** '0' on chain means unbounded. */
  totalAmount: string
  periodBlocks: number
}

export interface RuleMatch {
  ruleId: string
  accountId: string
  kind: NotificationKind
  /** Dedup identity WITHIN the rule; hashed with the rule id into the id. */
  identity: string
  blockHeight: number
  payload: MatchPayload
}

// Deterministic notification id. The same match evaluated again — a replay, a
// restart, an overlapping window — produces the same id, which the inbox's
// ReplacingMergeTree key and the recent-id set both collapse.
export function notificationIdFor(ruleId: string, identity: string): string {
  return createHash('sha256').update(`${ruleId}:${identity}`).digest('hex')
}

// Two DIFFERENT rules routinely describe one on-chain event: a large-trade
// floor and an account-activity rule on a tag the trader belongs to both match
// the same swap, and the reader's phone buzzes once per rule with the same
// words. What identifies a buzz is its wording AT A BLOCK — rules whose wording
// differs are telling the reader different things and both still arrive, and
// the block keeps a rule's OWN per-block messages apart when a catch-up window
// renders several of them identically ("2 × Chain event" for block after
// block), which the outbound split exists to separate.
export function outboundIdentity(accountId: string, blockHeight: number, message: RenderedNotification): string {
  return createHash('sha256')
    // NUL-joined: a body is free text that may hold any printable separator,
    // so the one byte it cannot hold is what keeps the encoding injective.
    .update([accountId, String(blockHeight), message.path, message.title, message.body].join('\0'))
    .digest('hex')
}

// Activity rows are identified the way the explorer's own activity URLs are
// (`activityId` in ActivityTable.tsx): the `e` marks an event index, so event 3
// and extrinsic 3 of one block are never the same notification.
export function activityIdentity(row: ActivityRow): string | null {
  if (row.eventIndex != null) return `${row.blockHeight}-e${row.eventIndex}`
  if (row.extrinsicIndex != null) return `${row.blockHeight}-${row.extrinsicIndex}`
  return null
}

// A safety action's identity. `detail` is deliberately excluded: it restates the
// previous state ("… (was Frozen)"), which depends on how much history the
// dashboard had loaded, and an id must not move under a notification.
export const safetyIdentity = (e: SafetyEvent): string =>
  `${e.blockHeight}-${e.extrinsicIndex ?? 'b'}:${e.kind}:${e.asset?.assetId ?? ''}:${e.label}`

/* ============ pure row-lane matchers ============ */

// The activity-type aliases the explorer routes accept (`ACTIVITY_TYPE_ALIASES`
// in routes/explorer.ts): rules speak the API's vocabulary, rows the domain's.
const ACTIVITY_TYPE_ALIASES: Record<string, string> = { stake: 'staking' }
export const activityTypeForFeed = (type?: string): string =>
  (!type || type === 'all' ? 'all' : ACTIVITY_TYPE_ALIASES[type] ?? type)

function matchRows<T>(
  rows: readonly T[],
  rule: NotificationRule,
  window: BlockWindow,
  blockOf: (row: T) => number,
  identityOf: (row: T) => string | null,
  accepts: (row: T) => boolean,
  payloadOf: (row: T) => MatchPayload,
): RuleMatch[] {
  const out: RuleMatch[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    if (!inWindow(blockOf(row), window)) continue
    if (!accepts(row)) continue
    const identity = identityOf(row)
    // ReplacingMergeTree sources can hand back the same row twice after a
    // replay; one match per identity keeps a coalesced message honest.
    if (!identity || seen.has(identity)) continue
    seen.add(identity)
    out.push({
      ruleId: rule.ruleId, accountId: rule.accountId, kind: rule.kind,
      identity, blockHeight: blockOf(row), payload: payloadOf(row),
    })
  }
  return out
}

/**
 * How ONE kind decides which of a page's rows are its matches.
 *
 * Every kind's matcher is the same three questions — where does a row sit, what
 * is its dedup identity, and does this rule's params accept it — so each kind
 * answers exactly those and nothing restates the loop. `accepts` is a FACTORY:
 * it is called once per rule, so a params-derived Set (a phase filter, a kind
 * filter) is built once rather than per row.
 */
interface RowMatcher<Row, P> {
  blockOf: (row: Row) => number
  identityOf: (row: Row) => string | null
  accepts: (params: P) => (row: Row) => boolean
  payloadOf: (row: Row) => MatchPayload
}

function matchRules<Row, P>(
  spec: RowMatcher<Row, P>,
  rows: readonly Row[],
  rules: readonly NotificationRule[],
  window: BlockWindow,
): RuleMatch[] {
  return rules.flatMap(rule =>
    matchRows(rows, rule, window, spec.blockOf, spec.identityOf, spec.accepts(rule.params as P), spec.payloadOf))
}

// The three answers every ACTIVITY-fed kind shares; only `accepts` differs.
const activityBlockOf = (row: ActivityRow): number => row.blockHeight
const activityPayloadOf = (row: ActivityRow): MatchPayload => ({ lane: 'activity', row })

// 'dca' is not a row type. The feed categorises DCA executions under the Trade
// chip and keeps a `dca` flag for the badge — `normalizeActivityTypeKey` maps the
// FETCH the same way — so a rule naming 'dca' means "a trade row carrying the
// flag", never a row whose `type` literally reads 'dca'. Comparing the rule's
// word to `row.type` silences every dca rule outright.
// A DCA intent (runtime 443's DCA) is a `dca` row to a rule as well, so one rule
// covers both generations of schedule.
export const activityTypeSelects = (row: ActivityRow, type: string): boolean =>
  type === 'dca'
    ? (row.type === 'trade' && row.dca === true) || (row.type === 'intent' && row.intentKind === 'dca')
    : activityTypeMatchesFamily(row, type)

const ACCOUNT_ACTIVITY_MATCHER: RowMatcher<ActivityRow, RuleParams['account-activity']> = {
  blockOf: activityBlockOf,
  identityOf: activityIdentity,
  accepts: p => {
    const type = activityTypeForFeed(p.type)
    return r => isFinalRow(r)
      && (type === 'all' || activityTypeSelects(r, type))
      && activityRowMatchesAction(r, p.action)
      && (p.minUsd == null || (r.valueUsd != null && r.valueUsd >= p.minUsd))
  },
  payloadOf: activityPayloadOf,
}

export function evaluateAccountActivity(rows: readonly ActivityRow[], rules: readonly NotificationRule[], window: BlockWindow): RuleMatch[] {
  return matchRules(ACCOUNT_ACTIVITY_MATCHER, rows, rules, window)
}

// The value-floor matcher, shared by the two kinds that differ only in which
// activity feed the loop reads for them (`large-trade` over trades,
// `large-transfer` over transfers). Both carry the same params, and neither has
// anything left to check once the feed has been asked the right question: the
// rows are already of the kind's type, so only the USD floor and the optional
// asset scope remain.
//
// Within the Trade family the row's ACTION decides whether it is news at all,
// before the floor is applied (largeTradeRowEligible).
const LARGE_VALUE_MATCHER: RowMatcher<ActivityRow, RuleParams['large-trade']> = {
  blockOf: activityBlockOf,
  identityOf: activityIdentity,
  accepts: p => r => isFinalRow(r) && largeTradeRowEligible(r)
    && r.valueUsd != null && r.valueUsd >= p.minUsd
    && (p.assetId == null || activityReferencesAsset(r, p.assetId)),
  payloadOf: activityPayloadOf,
}

export function evaluateLargeValue(rows: readonly ActivityRow[], rules: readonly NotificationRule[], window: BlockWindow): RuleMatch[] {
  return matchRules(LARGE_VALUE_MATCHER, rows, rules, window)
}

// An order is not a trade until somebody takes it. Placing an OTC order or a
// limit order (swap intent) reserves funds and moves nothing, and a pull, cancel
// or expiry only undoes that, so none of them is a large trade: a 1.2M HDX OTC
// order announces itself as a $15k trade on every re-placement, which is the
// maker repeating themselves rather than size changing hands. A fill realizes the
// value and is judged like a swap. A DCA-intent placement is a standing order and
// is judged by dcaStartMatches on its per-hour notional, not here.
//
// A liquidity row is never size changing hands, whatever feed hands it over: a vault
// compound is worth the fees it realized and a deposit is worth what was parked.
export function largeTradeRowEligible(r: ActivityRow): boolean {
  if (r.type === 'liquidity') return false
  if (r.type === 'otc') return r.otcAction === 'Fill'
  if (r.type === 'intent') return isIntentFillAction(r.intentAction)
  return true
}

// What the protocol itself earned on this extrinsic, LP share excluded.
//
// A row whose revenue is not known yet must NOT read as 0: the field is absent until
// the block's events are queryable, and the lane's cursor only moves forward — deciding
// "no match" now would drop the row for good. Returning false leaves it to the tick
// that sees the revenue, because the cursor is already clamped to the source head.
export function revenueRowMatches(row: ActivityRow, params: RuleParams['protocol-revenue']): boolean {
  return row.revenue != null && row.revenue.protocolUsd >= params.minUsd
}

// A liquidation is money-market activity whose action is the liquidation call itself;
// borrows and supplies against the same market are not liquidations. An unvalued row
// still counts when no floor was set, but never passes a floor the owner chose.
export function liquidationRowMatches(row: ActivityRow, params: RuleParams['liquidation']): boolean {
  if (row.type !== 'mm' || row.mmAction !== 'LiquidationCall') return false
  if (params.minUsd == null) return true
  return row.valueUsd != null && row.valueUsd >= params.minUsd
}

const PROTOCOL_REVENUE_MATCHER: RowMatcher<ActivityRow, RuleParams['protocol-revenue']> = {
  blockOf: activityBlockOf,
  identityOf: activityIdentity,
  accepts: p => r => isFinalRow(r) && revenueRowMatches(r, p),
  payloadOf: activityPayloadOf,
}

const LIQUIDATION_MATCHER: RowMatcher<ActivityRow, RuleParams['liquidation']> = {
  blockOf: activityBlockOf,
  identityOf: activityIdentity,
  accepts: p => r => isFinalRow(r) && liquidationRowMatches(r, p),
  payloadOf: activityPayloadOf,
}

export function evaluateProtocolRevenue(rows: readonly ActivityRow[], rules: readonly NotificationRule[], window: BlockWindow): RuleMatch[] {
  return matchRules(PROTOCOL_REVENUE_MATCHER, rows, rules, window)
}

export function evaluateLiquidations(rows: readonly ActivityRow[], rules: readonly NotificationRule[], window: BlockWindow): RuleMatch[] {
  return matchRules(LIQUIDATION_MATCHER, rows, rules, window)
}

// Every asset a row references, matching the feed's own multi-asset filter
// semantics: nested pool assets and both sides of a pair count, and the rule's
// asset names its display face (idsDisplayedAs) — a rule on GDOT 69, the id the
// alert form's asset picker offers, fires on a trade routed through 2-Pool-GDOT
// 690, which the row labels GDOT.
export function activityReferencesAsset(row: ActivityRow, assetId: number): boolean {
  return idsDisplayedAs(assetId).some(id => row.asset?.assetId === id
    || row.assetIn?.assetId === id
    || row.assetOut?.assetId === id
    || (row.assetRefs?.includes(id) ?? false))
}

/* ============ the security delivery matrix ============ */

// There is ONE security kind, fed by two lanes, and every event has exactly one
// of them as its path. Nothing below is a preference: an event reachable from
// both lanes would be delivered twice to the same subscriber, with two different
// identities, and no amount of deduplication downstream could collapse them.
//
//   event              | ROW lane (indexed Security ledger) | SNAPSHOT lane (bridge state)
//   -------------------+------------------------------------+------------------------------
//   limit              | yes, incl. Wormhole manager limits  | never
//   pause / unpause    | yes — HYDRATION side only, incl.    | ORIGIN side only
//                      |   the local NTT managers            |
//   lockdown, freeze…  | yes                                 | never
//   queued             | HYDRATION-side queue logs (the two  | ORIGIN-side queues, from the
//                      |   TransferQueued topics)            |   monitor's queue set
//   released           | never (no log marks a release)      | yes, on a digest seen held
//   deficit            | never (not an indexed fact at all)  | yes
//   fuse               | never (an origin limiter's level)   | yes
//   egress             | never (a level, not an action)      | yes, from the dashboard's
//                      |                                     |   global withdraw meter
//   fees               | never (a level, not an action)      | yes, from the finalized
//                      |                                     |   head's fee multiplier
//   oracle, jitter,    | never (levels, not actions)         | yes, from the oracle watch
//   silent, gas        |                                     |
//   democracy          | yes (old-governance events)         | never
//
// The two pause halves are what makes this delicate: the snapshot carries BOTH
// flags, and reporting its `pausedLocal` would restate the ledger's own row.
// `safetySnapshotMatches` therefore reads the origin flag only.
//
// One thing must never reach either lane: a GAP-CLOSING MINT. Those are sent to
// the dead address (0x…dEaD), so they raise `Tokens.TotalIssuance` and the
// dead-address balance by the same amount in the same block. The bridge monitor
// subtracts the second from the first before it computes a residual (see
// `classifyBacking`'s `burned` term), so the residual does not move and the
// deficit event stays silent. Anyone changing that subtraction is changing
// whether fixing a gap pages every subscriber about a gap.
export const SAFETY_ROW_LANE_KINDS: readonly SafetyKind[] = [
  'limit', 'pause', 'unpause', 'lockdown', 'lockdown-lifted', 'freeze', 'unfreeze', 'queued', 'democracy',
]
/** The events the bridge snapshot delivers; `queued` and the pause pair are split by SIDE, not by kind. */
export const SAFETY_SNAPSHOT_KINDS = ['deficit', 'queued', 'released', 'fuse', 'pause', 'unpause', 'egress', 'fees', 'oracle', 'jitter', 'silent', 'gas'] as const
export type SafetyStateEvent = Exclude<typeof SAFETY_SNAPSHOT_KINDS[number], typeof ORACLE_EVENTS[number]>
/** Hydration-centric fuse legs: `in` is the entry limiter, `out` the release leg of an exit. */
export type FuseDirection = 'in' | 'out'

const SAFETY_MATCHER: RowMatcher<SafetyEvent, RuleParams['safety']> = {
  blockOf: e => e.blockHeight,
  identityOf: safetyIdentity,
  accepts: p => {
    const kinds = p.kinds?.length ? new Set<string>(p.kinds) : null
    return e => !kinds || kinds.has(e.kind)
  },
  payloadOf: event => ({ lane: 'safety', event }),
}

/** The security actions recent enough to be news: within MAX_WINDOW_BLOCKS of the live head. */
export function liveSafetyEvents(events: readonly SafetyEvent[], head: number): SafetyEvent[] {
  return events.filter(e => e.blockHeight > head - MAX_WINDOW_BLOCKS)
}

export function evaluateSafety(events: readonly SafetyEvent[], rules: readonly NotificationRule[], window: BlockWindow): RuleMatch[] {
  return matchRules(SAFETY_MATCHER, events, rules, window)
}

// A referendum's dedup identity is (index, phase): one Confirmed is one
// notification however often an overlapping window re-evaluates it. Confirmation
// is the exception, because it is the one part of the lifecycle that REPEATS —
// support can fall away mid-period, aborting it back to deciding, and the
// referendum can enter confirmation again later. Keyed on the phase alone the
// second entry would carry the first one's id and the inbox, a ReplacingMergeTree
// on exactly that id, would swallow it. So those two phases key on their block,
// the same answer the `voted` phase needed in the TC lane.
const REPEATABLE_PHASES = new Set<ReferendumPhase>(['confirming', 'confirm-aborted'])
export function referendumIdentity(row: ReferendumEventRow): string {
  return REPEATABLE_PHASES.has(row.phase)
    ? `${row.index}:${row.phase}@${row.blockHeight}`
    : `${row.index}:${row.phase}`
}

// The title is resolved at match time from an in-memory index, so the matcher is
// built per call rather than held as a constant.
const referendumMatcher = (
  titleFor: (index: number) => string | null,
): RowMatcher<ReferendumEventRow, RuleParams['referendum']> => ({
  blockOf: r => r.blockHeight,
  identityOf: referendumIdentity,
  accepts: p => {
    const phases = p.phases?.length ? new Set<string>(p.phases) : null
    return r => !phases || phases.has(r.phase)
  },
  payloadOf: row => ({ lane: 'referendum', row, title: titleFor(row.index) }),
})

export function evaluateReferendum(
  rows: readonly ReferendumEventRow[],
  rules: readonly NotificationRule[],
  window: BlockWindow,
  titleFor: (index: number) => string | null = () => null,
): RuleMatch[] {
  return matchRules(referendumMatcher(titleFor), rows, rules, window)
}

// A motion's dedup identity is (hash, phase): one Approved is one notification
// however often an overlapping window re-evaluates it. VOTED is the exception —
// every member casts their own vote, so the EVENT is the identity there. Keying it
// on the phase alone would have collapsed a five-member motion into a single
// notification and hidden every member but the first.
export function tcMotionIdentity(row: TcMotionEventRow): string {
  return row.phase === 'voted'
    ? `${row.proposalHash}:voted:${row.blockHeight}-e${row.eventIndex}`
    : `${row.proposalHash}:${row.phase}`
}

const TC_MOTION_MATCHER: RowMatcher<TcMotionEventRow, RuleParams['tc-motion']> = {
  blockOf: r => r.blockHeight,
  identityOf: tcMotionIdentity,
  accepts: p => {
    const phases = p.phases?.length ? new Set<string>(p.phases) : null
    return r => !phases || phases.has(r.phase)
  },
  payloadOf: row => ({ lane: 'tc-motion', row }),
}

export function evaluateTcMotion(rows: readonly TcMotionEventRow[], rules: readonly NotificationRule[], window: BlockWindow): RuleMatch[] {
  return matchRules(TC_MOTION_MATCHER, rows, rules, window)
}

// Section/method names are matched case-insensitively — the chain writes
// `Omnipool.SellExecuted` and `Omnipool.sell`, and a rule should not have to
// know which casing a pallet chose.
const nameParts = (name: string): { section: string; method: string } => {
  const dot = name.indexOf('.')
  return dot < 0
    ? { section: name.toLowerCase(), method: '' }
    : { section: name.slice(0, dot).toLowerCase(), method: name.slice(dot + 1).toLowerCase() }
}
export function nameMatches(name: string, section: string, method?: string): boolean {
  const parts = nameParts(name)
  if (parts.section !== section.trim().toLowerCase()) return false
  return !method || parts.method === method.trim().toLowerCase()
}

const EVENT_MATCHER: RowMatcher<ChainEventRow, RuleParams['event']> = {
  blockOf: r => r.blockHeight,
  identityOf: r => `${r.blockHeight}-e${r.eventIndex}`,
  accepts: p => r => nameMatches(r.name, p.section, p.method),
  payloadOf: row => ({ lane: 'event', row }),
}

const EXTRINSIC_MATCHER: RowMatcher<ChainExtrinsicRow, RuleParams['extrinsic']> = {
  blockOf: r => r.blockHeight,
  identityOf: r => `${r.blockHeight}-${r.extrinsicIndex}`,
  accepts: p => {
    const signer = p.signer ? normalizeAddress(p.signer)?.accountId ?? null : null
    return r => nameMatches(r.callName, p.section, p.method)
      && (p.success === undefined || r.success === p.success)
      && (!signer || r.signer?.accountId === signer)
  },
  payloadOf: row => ({ lane: 'extrinsic', row }),
}

export function evaluateEvents(rows: readonly ChainEventRow[], rules: readonly NotificationRule[], window: BlockWindow): RuleMatch[] {
  return matchRules(EVENT_MATCHER, rows, rules, window)
}

export function evaluateExtrinsics(rows: readonly ChainExtrinsicRow[], rules: readonly NotificationRule[], window: BlockWindow): RuleMatch[] {
  return matchRules(EXTRINSIC_MATCHER, rows, rules, window)
}

// The kinds the row lane runs, in the order one tick visits them.
export type RowLaneKind =
  | 'account-activity' | 'large-trade' | 'large-transfer' | 'protocol-revenue' | 'liquidation'
  | 'safety' | 'referendum' | 'tc-motion' | 'event' | 'extrinsic' | 'mm-cap'
  | 'gov-unvoted' | 'gov-unlockable'
/**
 * Block alerts: a rule fires once its height is at or below `reached` — the
 * lower of the live pipeline head (which follows the FINALIZED chain) and the
 * every-block rows watermark, so the block the message links to is already
 * servable. Not a window lane: no row is matched and no cursor moves, so a
 * backfill or repair can never fire one (both write below the live head, and a
 * rule's height is refused at creation unless it is above the indexed head).
 *
 * Every reached rule is EXPIRED, muted or not — the height cannot be reached
 * again, so a rule left behind could only ever sit there. Only an unmuted one
 * is matched. The identity is the height itself, deterministic, so a tick that
 * re-matches a rule whose expiry failed delivers nothing twice.
 */
export function evaluateBlockRules(rules: readonly NotificationRule[], reached: number): { matches: RuleMatch[]; expired: string[] } {
  const matches: RuleMatch[] = []
  const expired: string[] = []
  for (const rule of rules) {
    if (rule.kind !== 'block') continue
    const { block } = rule.params as RuleParams['block']
    if (!(block <= reached)) continue
    expired.push(rule.ruleId)
    if (rule.muted) continue
    matches.push({
      ruleId: rule.ruleId, accountId: rule.accountId, kind: 'block',
      identity: `block:${block}`, blockHeight: block,
      payload: { lane: 'block', block },
    })
  }
  return { matches, expired }
}

export const ROW_LANE_KINDS: RowLaneKind[] = ['account-activity', 'large-trade', 'large-transfer', 'protocol-revenue', 'liquidation', 'safety', 'referendum', 'tc-motion', 'event', 'extrinsic', 'mm-cap', 'gov-unvoted', 'gov-unlockable']

/* ============ pure snapshot-lane core ============ */

export interface ArmState {
  /** Whether a crossing may fire. Cleared by a fire, set by a re-arm. */
  armed: boolean
  /** The value at the last state change — diagnostics, not a matching input. */
  lastValue: number | null
  /** Increments per fire; the crossing's dedup identity. */
  epoch: number
}
export interface ThresholdInput {
  ruleId: string
  direction: 'above' | 'below'
  threshold: number
  /** null = unavailable (no price, no position, unreadable health factor). */
  value: number | null
  /** The threshold is an estimate that moves by itself: only a value better than the
   *  one that fired re-arms, never the threshold stepping back from it. */
  movingThreshold?: boolean
}
export interface ThresholdFire extends ThresholdInput { value: number; epoch: number }

const isPast = (d: 'above' | 'below', v: number, t: number) => (d === 'above' ? v >= t : v <= t)
const isRearmed = (d: 'above' | 'below', v: number, t: number) =>
  (d === 'above' ? v < t * (1 - HYSTERESIS) : v > t * (1 + HYSTERESIS))
const hasImproved = (d: 'above' | 'below', v: number, last: number | null) =>
  last == null || (d === 'above' ? v < last : v > last)

// Edge-triggered threshold evaluation.
//
// `next` holds ONLY the states that changed, so a value drifting inside its band
// costs no write. An unavailable value changes nothing at all — a dead price
// feed or an unreadable position must never read as zero and liquidate-alert
// somebody who is fine.
export function evaluateThreshold(
  inputs: readonly ThresholdInput[],
  prev: ReadonlyMap<string, ArmState>,
): { fired: ThresholdFire[]; next: Map<string, ArmState> } {
  const fired: ThresholdFire[] = []
  const next = new Map<string, ArmState>()
  for (const input of inputs) {
    const v = input.value
    if (v == null || Number.isNaN(v)) continue
    const cur = prev.get(input.ruleId)
    if (!cur) {
      // First sight only arms. A rule created while its value is already past
      // the threshold waits for a genuine crossing instead of firing at once,
      // which also keeps a fresh deployment from paging every subscriber.
      next.set(input.ruleId, { armed: !isPast(input.direction, v, input.threshold), lastValue: v, epoch: 0 })
      continue
    }
    if (cur.armed && isPast(input.direction, v, input.threshold)) {
      const epoch = cur.epoch + 1
      fired.push({ ...input, value: v, epoch })
      next.set(input.ruleId, { armed: false, lastValue: v, epoch })
    } else if (!cur.armed && isRearmed(input.direction, v, input.threshold)
      && (!input.movingThreshold || hasImproved(input.direction, v, cur.lastValue))) {
      next.set(input.ruleId, { armed: true, lastValue: v, epoch: cur.epoch })
    }
  }
  return { fired, next }
}

/** A boolean the lane watches for transitions rather than for a level. */
export interface FlagInput { key: string; value: boolean | null }
export interface FlagFlip { key: string; value: boolean; epoch: number }

/**
 * Edge-triggered evaluation of a boolean state.
 *
 * The persisted shape is the same `ArmState` the threshold lanes keep, so the
 * store's per-rule row and its deletion-with-the-rule work unchanged: here
 * `lastValue` carries the last observed flag as 1 or 0 and `armed` is always
 * true (a flag has no hysteresis band to re-arm through).
 *
 * First sight only records — a rule created while a manager is already paused
 * waits for a genuine flip, the same rule `evaluateThreshold` follows — and an
 * unreadable flag changes nothing at all.
 */
export function evaluateStateFlip(
  inputs: readonly FlagInput[],
  prev: ReadonlyMap<string, ArmState>,
): { fired: FlagFlip[]; next: Map<string, ArmState> } {
  const fired: FlagFlip[] = []
  const next = new Map<string, ArmState>()
  for (const input of inputs) {
    if (input.value == null) continue
    const now = input.value ? 1 : 0
    const cur = prev.get(input.key)
    if (!cur || cur.lastValue == null) {
      next.set(input.key, { armed: true, lastValue: now, epoch: cur?.epoch ?? 0 })
      continue
    }
    if (cur.lastValue === now) continue
    const epoch = cur.epoch + 1
    fired.push({ key: input.key, value: input.value, epoch })
    next.set(input.key, { armed: true, lastValue: now, epoch })
  }
  return { fired, next }
}

// Defined in the store, where deleting a rule also deletes its state row.
export { armStateKey }

export function parseArmState(raw: string | null): ArmState | null {
  if (!raw) return null
  try {
    const o = JSON.parse(raw) as Partial<ArmState>
    if (typeof o?.armed !== 'boolean') return null
    return { armed: o.armed, lastValue: typeof o.lastValue === 'number' ? o.lastValue : null, epoch: Number(o.epoch) || 0 }
  } catch { return null }
}

/* ============ rendering a match ============ */

// The recipient's own list tag for an account, resolved exactly the way AddrPill
// resolves it client-side (`resolveTag` in explorer-ui/src/userTags.ts): the
// viewer's lists in their chosen order, with the system directory occupying a
// slot in that order — so a system tag placed above a personal list still wins.
export type ViewerTag = (accountId: string) => { name: string } | null

// Resolved per RECIPIENT, at render time, from userListService's resident maps —
// no query, and never from the sender's or the chain's point of view. Two people
// notified about the same account see it under their own names for it, which is
// the whole point: an account the reader has tagged "Kraken hot wallet" must
// read as that in the message, exactly as it does on the page.
export function viewerTagResolver(recipient: string): ViewerTag {
  // tagMapFor ships the viewer's visible lists in their user_list_order
  // priority, with the reserved 'system' slot in its chosen position.
  const lists = tagMapFor(recipient).map(list => ({
    listId: list.listId,
    byAccount: new Map(list.tags.flatMap(tag => tag.members.map(m => [m, tag] as const))),
  }))
  const memo = new Map<string, { name: string } | null>()
  return accountId => {
    const hit = memo.get(accountId)
    if (hit !== undefined) return hit
    let resolved: { name: string } | null = null
    for (const list of lists) {
      if (list.listId === 'system') {
        // The system slot, mirroring resolveTag's `if (sys) return sys;
        // continue`: an account that HAS a system tag is resolved by it (it
        // already rides on the AccountRef, and accountNotation reads it next),
        // so no list ranked below may override it — but an account WITHOUT one
        // falls THROUGH the slot to those lower lists. Stopping at the slot
        // outright made every list a viewer had ordered below 'system' — which
        // is every subscribed list by default — invisible to messages.
        if (tagForAccount(accountId)) break
        continue
      }
      const tag = list.byAccount.get(accountId)
      if (tag) { resolved = { name: tag.name }; break }
    }
    memo.set(accountId, resolved)
    return resolved
  }
}

export function renderAccount(ref: AccountRef, viewerTag: ViewerTag): RenderAccount {
  return {
    accountId: ref.accountId, address: ref.address, emoji: ref.emoji,
    userTag: viewerTag(ref.accountId), tag: ref.tag,
    profile: ref.profile, identity: ref.identity, contractName: ref.contractName ?? null,
  }
}

const humanAmount = (raw: string | null, decimals: number): number | null => {
  if (raw == null) return null
  const n = Number(raw) / 10 ** decimals
  return Number.isFinite(n) ? n : null
}

// Canonical explorer path for an activity row — the same slug/id pair the UI
// links to (activitySlug/activityId in ActivityTable.tsx), so a notification
// opens the page the reader would have found themselves.
export function activityPath(row: ActivityRow): string {
  const slug = (() => {
    switch (row.type) {
      case 'trade': return row.dca ? 'dca' : 'swap'
      case 'dca': return 'dca'
      case 'xcm': return 'cross-chain'
      case 'xcswap': return 'cross-chain-swap'
      case 'liquidity': return row.liqAction === 'Remove' ? 'remove-liquidity'
        : row.liqAction === 'Create' ? 'create-pool'
          : row.liqAction === 'Destroy' ? 'destroy-pool'
            : row.liqAction === 'Claim' ? 'claim-rewards'
              : row.liqAction === 'ClaimReferral' ? 'claim-referral-rewards'
                : row.liqAction === 'CollectFees' ? 'collect-fees'
                  : row.liqAction === 'Rebalance' ? 'rebalance'
                    : row.liqAction === 'Compound' ? 'compound' : 'add-liquidity'
      case 'mm': return MM_SLUG[row.mmAction ?? ''] ?? 'lend'
      case 'staking': return 'staking'
      case 'bond': return row.bondAction === 'Redeem' ? 'bond-redeem' : 'bond-issue'
      case 'juicer': return JUICER_SLUG[row.juicerAction ?? ''] ?? 'juicer-deposit'
      case 'bil': return row.bilAction ? bilActionSlug(row.bilAction) : 'bil-deposit'
      case 'intent': return INTENT_SLUG[row.intentAction ?? ''] ?? 'intent-place'
      case 'vote': return 'vote'
      case 'otc': return row.otcAction === 'Pull' ? 'otc-pull' : row.otcAction === 'Fill' ? 'otc-fill' : 'otc-place'
      default: return 'transfer'
    }
  })()
  // A DCA execution's canonical page is its SCHEDULE, matching the UI.
  if ((row.type === 'dca' || row.dca) && row.dcaScheduleId != null) return `/dca/${row.dcaScheduleId}`
  // An intent row's canonical page is its ORDER (every lifecycle event links to it).
  if (row.type === 'intent' && row.intentId) return `/intent/${row.intentId}`
  const id = activityIdentity(row)
  return id ? `/${slug}/${id}` : `/block/${row.blockHeight}`
}
const MM_SLUG: Record<string, string> = {
  Supply: 'lend', Withdraw: 'withdraw', Borrow: 'borrow', Repay: 'repay',
  LiquidationCall: 'liquidate', Liquidate: 'liquidate', ClaimRewards: 'claim-rewards',
}
// The UI's slugs for an intent row (activitySlug), used only when the row lacks its
// order id — the canonical link is the order page.
const INTENT_SLUG: Record<string, string> = {
  Place: 'intent-place', Fill: 'intent-fill', PartialFill: 'intent-fill', DcaTrade: 'intent-dca-trade',
  Cancel: 'intent-cancel', Expire: 'intent-expire',
}
// Product copy: a swap intent is a limit order, a dca intent is the new DCA.
const INTENT_VERB: Record<string, string> = {
  Place: 'placed', Fill: 'filled', PartialFill: 'partially filled', DcaTrade: 'trade', Cancel: 'cancelled', Expire: 'expired',
}

// An OTC order's and a bond's acts read as their lifecycle, as the explorer's badges do.
const OTC_HEADLINE: Record<string, string> = { Place: 'OTC order placed', Pull: 'OTC order pulled', Fill: 'OTC order filled' }
const BOND_HEADLINE: Record<string, string> = { Issue: 'Bond issued', Redeem: 'Bond redeemed' }
// A bond's primary-sale act (bondSale, an OTC row) reads as the bond act it is (the UI's BOND_SALE_LABELS).
const BOND_SALE_HEADLINE: Record<string, Record<string, string>> = {
  sale: { Place: 'Bond sale opened', Pull: 'Bond sale closed', Fill: 'Bond purchase' },
  rollover: { Place: 'Bond rollover opened', Pull: 'Bond rollover closed', Fill: 'Bond rollover' },
}
// A Juicer row reads as the official app names the act (the UI's JUICER_LABELS).
const JUICER_HEADLINE: Record<string, string> = {
  Deposit: 'Juicer deposit', Withdraw: 'Juicer withdrawal requested', Unwind: 'Juicer withdrawal unwinding',
  Settle: 'Juicer withdrawal settled', Claim: 'Juicer withdrawal claimed', ClaimSurplus: 'Juicer surplus claimed',
  Harvest: 'Juicer harvest', Rebalance: 'Juicer rebalance', Delever: 'Juicer debt repaid',
  Lever: 'Juicer loop increased', Unlever: 'Juicer loop reduced',
}
const JUICER_SLUG: Record<string, string> = {
  Deposit: 'juicer-deposit', Withdraw: 'juicer-withdraw', Unwind: 'juicer-unwind', Settle: 'juicer-settle',
  Claim: 'juicer-claim', ClaimSurplus: 'juicer-claim-surplus', Harvest: 'juicer-harvest', Rebalance: 'juicer-rebalance', Delever: 'juicer-delever',
  Lever: 'juicer-lever', Unlever: 'juicer-unlever',
}

// A BIL row reads as the UI labels it (BIL_LABELS).
const BIL_HEADLINE: Record<string, string> = {
  Deposit: 'BIL deposit', Redeem: 'BIL redemption requested', Cancel: 'BIL redemption cancelled', Settle: 'BIL redemption settled',
  Claim: 'BIL redemption claimed', Reinvest: 'BIL reinvested', Interest: 'Decentral interest received', Principal: 'Decentral principal returned',
  Draw: 'Decentral draw', Repay: 'Decentral repayment',
}

const ACTIVITY_LABEL: Record<ActivityRow['type'], string> = {
  transfer: 'Transfer', trade: 'Swap', xcm: 'Cross-chain', liquidity: 'Liquidity',
  mm: 'Money market', dca: 'DCA', staking: 'Staking', vote: 'Vote', otc: 'OTC', bond: 'Bond', intent: 'Intent',
  xcswap: 'Cross-chain swap', juicer: 'Juicer', bil: 'BIL',
}
function activityHeadline(row: ActivityRow): string {
  if (row.type === 'liquidity' && row.liqAction === 'ClaimReferral') return 'Claim referral rewards'
  // The concentrated-liquidity acts read as the UI labels them (LIQ_LABELS).
  if (row.type === 'liquidity' && row.liqAction === 'CollectFees') return 'Collect fees'
  if (row.type === 'liquidity' && row.liqAction === 'Rebalance') return 'Rebalance vault'
  if (row.type === 'liquidity' && row.liqAction === 'Compound') return 'Compound'
  if (row.type === 'liquidity' && row.liqAction) return `${row.liqAction} liquidity`
  if (row.type === 'mm' && row.mmAction) return row.mmAction
  if (row.type === 'otc' && row.otcAction && row.bondSale) return BOND_SALE_HEADLINE[row.bondSale.kind]?.[row.otcAction] ?? 'Bond sale'
  // A bond's LBP purchase or sell back is a trade row that is also the bond act.
  if (row.type === 'trade' && row.bondSale) return row.bondSale.side === 'sell' ? 'Bond sold back' : 'Bond purchase'
  if (row.type === 'otc' && row.otcAction) return OTC_HEADLINE[row.otcAction] ?? 'OTC order'
  if (row.type === 'bond' && row.bondAction) return BOND_HEADLINE[row.bondAction] ?? 'Bond'
  if (row.type === 'juicer' && row.juicerAction) return JUICER_HEADLINE[row.juicerAction] ?? 'Juicer'
  if (row.type === 'bil' && row.bilAction) return BIL_HEADLINE[row.bilAction] ?? 'BIL'
  if (row.type === 'intent' && row.intentAction) {
    const noun = row.intentKind === 'dca' ? 'DCA intent' : row.intentKind === 'swap' ? 'Limit order' : 'Intent'
    return `${noun} ${INTENT_VERB[row.intentAction] ?? row.intentAction.toLowerCase()}`
  }
  if (row.type === 'trade' && row.dca) return 'DCA swap'
  return ACTIVITY_LABEL[row.type]
}

function activityAmountLine(row: ActivityRow, viewerTag: ViewerTag): RenderPart[] {
  const parts: RenderPart[] = []
  const inAmount = humanAmount(row.amountIn, row.assetIn?.decimals ?? 0)
  const outAmount = humanAmount(row.amountOut, row.assetOut?.decimals ?? 0)
  if (row.assetIn && inAmount != null && row.assetOut && outAmount != null) {
    // A two-leg liquidity act (an XYK pair, a pool creation, a concentrated-liquidity
    // position) moves both assets the same way; an arrow would read it as a swap.
    parts.push(amountPart(inAmount, row.assetIn.symbol), textPart(row.type === 'liquidity' ? '+' : '→'), amountPart(outAmount, row.assetOut.symbol))
  } else {
    const one = humanAmount(row.amount, row.asset?.decimals ?? 0)
    if (row.asset && one != null) parts.push(amountPart(one, row.asset.symbol))
  }
  if (row.to) parts.push(textPart('to'), accountPart(renderAccount(row.to, viewerTag)))
  if (row.valueUsd != null) parts.push(textPart('·'), usdPart(row.valueUsd))
  return parts
}

// How a motion phase reads in a headline. 'voted' is deliberately not "voted on":
// the body names the member and their side, and the headline says what happened.
const TC_MOTION_PHASE_LABEL: Record<TcMotionPhase, string> = {
  proposed: 'proposed', voted: 'voted', approved: 'approved',
  disapproved: 'rejected', executed: 'executed', closed: 'closed',
}

const PHASE_LABEL: Record<ReferendumPhase, string> = {
  submitted: 'submitted', deciding: 'entered its decision period',
  // Named for the transition, not the state, so the pair cannot be misread as
  // one another: a referendum that ENTERED confirmation has not been confirmed.
  confirming: 'entered its confirmation period',
  'confirm-aborted': 'fell out of confirmation, back to deciding',
  confirmed: 'confirmed',
  executed: 'executed', rejected: 'rejected', cancelled: 'cancelled', 'timed-out': 'timed out', killed: 'killed',
}

/** A price to five digits: an oracle and the market often part in the fourth. */
const oracleUsd = (v: number): string => `$${v.toLocaleString('en-US', { maximumSignificantDigits: 5 })}`
const signedPct = (v: number): string => `${v < 0 ? '−' : '+'}${Math.abs(v).toFixed(2)}%`

function renderOracleDeviation(row: OracleDeviationRow): RenderInput {
  const off = row.deviationPct
  return {
    title: [textPart(`${row.name} oracle price ${Math.abs(off).toFixed(2)}% ${off < 0 ? 'below' : 'above'} the market`)],
    body: [
      [textPart(`Oracle ${oracleUsd(row.oraclePrice)}, ${row.comparedWith ? `${row.comparedWith.symbol} ` : ''}market ${oracleUsd(row.marketPrice)}.${row.base ? ` ${row.base.symbol}'s own difference is not counted.` : ''}`)],
      [textPart(`Usually ${signedPct(row.usualPct ?? 0)}, give or take ${(row.bandPct ?? 0).toFixed(2)}%.`)],
    ],
    path: '/oracles',
  }
}

function renderOracleJitter(row: OracleJitterRow, hours: number): RenderInput {
  const m = row.episode?.peak ?? row.now
  return {
    title: [textPart(`${row.label} oracle price is jumping back and forth`)],
    body: [
      [textPart(`It moved ${m.pathPct.toFixed(2)}% in ${hours} hours and turned ${m.turns} times, but ended only ${Math.abs(m.netPct).toFixed(2)}% away.`)],
      [textPart('Pools that follow this price can lose value to traders while it lasts.')],
    ],
    path: `/oracle/${row.feedId.split(':').map(encodeURIComponent).join(':')}`,
  }
}

function renderOracleSilence(row: OracleSilenceRow): RenderInput {
  const names = [...new Set(row.usedBy.map(a => a.symbol))]
  const usedBy = names.length > 4 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ')
  const wait = row.longestGapSec == null ? '' : ` Its longest wait in the month before was ${humanDuration(row.longestGapSec * 1000)}.`
  return {
    title: [textPart(`${row.label} oracle has stopped updating`)],
    body: [
      [textPart(`Last update ${row.updatedAt.slice(0, 16).replace('T', ' ')} UTC.${wait}`)],
      [textPart(`Used for ${usedBy}. The last price stays in use until a new one arrives.`)],
    ],
    path: `/oracle/${row.feedId.split(':').map(encodeURIComponent).join(':')}`,
  }
}

function renderOracleGas(row: OracleSenderRow, viewerTag: ViewerTag): RenderInput {
  const symbol = row.asset?.symbol ?? 'gas'
  const hours = Math.round((row.daysLeft ?? 0) * 24), left = row.balance ?? 0
  // Gas money is small change: written out in full, as it reads on the account page.
  const amount = left >= 0.001 ? compactAmount(left) : left >= 1e-6 ? String(Number(left.toFixed(6))) : 'almost no'
  const feeds = row.feeds.length > 4 ? `${row.feeds.slice(0, 3).join(', ')} and ${row.feeds.length - 3} more` : row.feeds.join(', ')
  return {
    title: [textPart('An oracle sender is running out of gas')],
    body: [
      [accountPart(renderAccount(row.account, viewerTag)), textPart(`has ${amount} ${symbol} left, enough for ${hours > 1 ? `about ${hours} hours` : 'an hour at most'}.`)],
      [textPart(`It sends ${feeds}. Without gas these prices stop updating. Anyone can send it ${symbol} on Hydration.`)],
    ],
    path: `/account/${encodeURIComponent(row.account.address)}`,
  }
}

// When a rate-limited transfer can be let out. Anyone may call the release once
// the window has opened, which is the actionable part of the message.
export function wormholeReleaseText(releasableAt: string | null, nowMs = Date.now()): string {
  const at = releasableAt ? Date.parse(releasableAt) : NaN
  if (!Number.isFinite(at)) return 'held until the limiter releases it'
  return at <= nowMs ? 'releasable now' : `releasable in ${humanDuration(at - nowMs)}`
}

// One match → the {title, body, path} the shared renderer turns into all three
// surfaces. Pure: everything it needs is already on the match.
// `rule` is kept in the signature (every caller has one to hand and a lane may
// need it again) but no message is shaped by it.
export function renderMatch(match: RuleMatch, _rule: NotificationRule, viewerTag: ViewerTag): RenderInput {
  const p = match.payload
  switch (p.lane) {
    case 'activity': {
      const row = p.row
      const title: RenderPart[] = [textPart(activityHeadline(row))]
      if (row.who) title.push(textPart('by'), accountPart(renderAccount(row.who, viewerTag)))
      const body: (string | RenderPart[])[] = [activityAmountLine(row, viewerTag)]
      if (row.looper) body.push(`Looper position #${row.looper.id}`)
      // Only the lanes that watch revenue ask the feed to attach it, so the field's
      // presence is the signal that this alert is about revenue — no need to branch on
      // the rule's kind. Absent means nobody computed it (a lane that opted out, or a
      // block whose events are not queryable yet), which is not the same as $0.00.
      if (row.revenue) {
        body.push([textPart('Protocol Revenue'), usdPart(row.revenue.protocolUsd)])
      }
      return { title, body, path: activityPath(row) }
    }
    case 'forum':
      return renderForumMatch(p, ref => accountPart(renderAccount(ref, viewerTag)))
    case 'gov-unvoted':
    case 'gov-unlockable':
      return renderGovMatch(p, ref => accountPart(renderAccount(ref, viewerTag)))
    case 'safety':
      return {
        title: [textPart(p.event.label)],
        body: [p.event.detail],
        path: '/security',
      }
    case 'referendum': {
      // What the proposal IS matters more than which phase boundary it crossed,
      // so the headline carries the title and the state change reads underneath.
      // With no title yet (the submitted phase parks until one exists) the state
      // change is all there is, and becomes the headline.
      // An enactment's message says how it went — a failed call is exactly what
      // a subscriber wants to hear about, and 'executed' would paper over it.
      const phaseText = p.row.phase === 'executed'
        ? p.row.outcome === 'failed' ? 'executed — the call FAILED'
          : p.row.outcome === 'unavailable' ? 'approved, but its call was unavailable at enactment'
            : 'executed'
        : PHASE_LABEL[p.row.phase]
      const change = `Referendum #${p.row.index} ${phaseText}`
      return {
        title: [textPart(p.title || change)],
        body: p.title ? [change] : [],
        path: `/referendum/opengov/${p.row.index}`,
      }
    }
    case 'tc-motion': {
      const row = p.row
      const body: (string | RenderPart[])[] = []
      if (row.actor) {
        const line: RenderPart[] = [
          textPart(row.phase === 'voted' ? 'Voted by' : 'Proposed by'),
          accountPart(renderAccount(row.actor, viewerTag)),
        ]
        if (row.aye != null) line.push(textPart(row.aye ? '· Aye' : '· Nay'))
        body.push(line)
      }
      // The tally the event itself reported, so a reader sees where the motion
      // stands without opening it. Absent on the phases that carry none.
      if (row.yes != null || row.no != null) body.push(`${row.yes ?? 0} aye / ${row.no ?? 0} nay`)
      if (row.threshold != null) body.push(`Threshold ${row.threshold}`)
      if (row.ok != null) body.push(row.ok ? 'Dispatched successfully' : 'Dispatch failed')
      return {
        title: [textPart(`TC motion ${shortHash(row.proposalHash)} ${TC_MOTION_PHASE_LABEL[row.phase]}`)],
        body,
        // A member's vote IS a real activity row (the vote feeds merge the
        // collective votes), so it links to that row's own page. The other phases
        // have no activity of their own and link to the event, the same way the
        // `event` lane does.
        path: row.phase === 'voted'
          ? `/vote/${row.blockHeight}-e${row.eventIndex}`
          : `/event/${row.blockHeight}-${row.eventIndex}`,
      }
    }
    case 'event':
      return {
        title: [textPart('Event'), codePart(p.row.name)],
        body: [],
        path: `/event/${p.row.blockHeight}-${p.row.eventIndex}`,
      }
    case 'extrinsic': {
      const title: RenderPart[] = [textPart(p.row.success ? 'Extrinsic' : 'Failed extrinsic'), codePart(p.row.callName)]
      const body: (string | RenderPart[])[] = []
      if (p.row.signer) body.push([textPart('Signed by'), accountPart(renderAccount(p.row.signer, viewerTag))])
      return { title, body, path: `/extrinsic/${p.row.blockHeight}-${p.row.extrinsicIndex}` }
    }
    case 'block':
      return {
        title: [textPart(`Block #${p.block.toLocaleString('en-US')} reached`)],
        body: [[textPart('The future block you set an alert on is here. This alert has now removed itself.')]],
        path: `/block/${p.block}`,
      }
    case 'price': {
      const symbol = displayDescriptor(p.assetId).symbol
      return {
        title: [textPart(`${symbol} ${p.direction} ${compactUsd(p.threshold)}`)],
        body: [[textPart('Now'), usdPart(p.value)]],
        path: `/asset/${p.assetId}`,
      }
    }
    case 'dca-start': {
      const row = p.row
      const inSym = displayDescriptor(row.assetIn).symbol
      const outSym = displayDescriptor(row.assetOut).symbol
      const title: RenderPart[] = [textPart(`${row.intentId ? 'DCA intent' : 'DCA'} started ${inSym} → ${outSym}`)]
      if (row.who) title.push(textPart('by'), accountPart(renderAccount(accountRef(row.who), viewerTag)))
      // The notification states the PLAN: what each trade moves, how often, and
      // what the first hour adds up to — which is the figure the rule matched on
      // (the hourly rate capped by the budget, so a small bounded schedule never
      // reads as its extrapolated rate).
      const plan: RenderPart[] = [
        usdPart(p.perExecutionUsd), textPart(`per trade every ${humanDuration(p.periodMs)} · first hour ≈`), usdPart(p.hourlyUsd),
      ]
      // The size line: the budget bounds it, or nothing does.
      const size: RenderPart[] = p.totalUsd == null
        ? [textPart('Unbounded schedule')]
        : [
            textPart('Budget ≈'), usdPart(p.totalUsd),
            ...(p.executions != null && p.runtimeMs != null
              ? [textPart(`· ~${compactAmount(p.executions)} executions over ~${humanDuration(p.runtimeMs)}`)]
              : []),
          ]
      // An intent-backed start opens the order page; a schedule its schedule page.
      return { title, body: [plan, size], path: row.intentId ? `/intent/${row.intentId}` : `/dca/${row.id}` }
    }
    case 'oracle-state': return p.event === 'oracle' ? renderOracleDeviation(p.row) : p.event === 'jitter' ? renderOracleJitter(p.row, p.hours)
      : p.event === 'silent' ? renderOracleSilence(p.row) : renderOracleGas(p.row, viewerTag)
    case 'safety-state': {
      if (p.event === 'egress') {
        // The one event here that is not the bridge: Hydration's own chain-wide
        // outflow budget. Like the fuse it warns before the limit binds, so the
        // body says what happens past it.
        const window = humanDuration((p.durationSec ?? 0) * 1000)
        const pct = compactAmount(p.utilizationPct ?? 0)
        return {
          title: [textPart(p.level === 'full' ? `Chain-wide withdraw limit full (${pct}%)` : `Chain-wide withdraw limit at ${pct}%`)],
          body: [[
            amountPart(p.used ?? 0, 'HDX'),
            textPart('of the'),
            amountPart(p.limit ?? 0, 'HDX'),
            textPart(`per ${window} budget is used — a withdrawal or outbound transfer that would reach the limit is refused.`),
          ]],
          path: '/security/cross-chain',
        }
      }
      if (p.event === 'fees') {
        return {
          title: [textPart(`Network fees are rising (×${compactAmount(p.multiplier ?? 0)})`)],
          body: ['The fee multiplier normally rests near ×0.001. While blocks stay this full it keeps climbing, and every transaction costs more.'],
          path: '/extrinsics',
        }
      }
      // Every other one is a statement about the bridge's own state, so they
      // all open the same page; the headline carries which asset and which leg.
      const path = '/security/wormhole'
      if (p.event === 'deficit') {
        return {
          title: [textPart(`${p.symbol} backing deficit`)],
          body: [[usdPart(p.deficitUsd ?? 0), textPart(`of ${p.symbol} supply has no custody behind it on ${p.chainName}.`)]],
          path,
        }
      }
      if (p.event === 'queued' || p.event === 'released') {
        const held = p.event === 'queued'
        const when = wormholeReleaseText(p.releasableAt ?? null)
        return {
          title: [textPart(`${p.symbol} ${held ? 'held by' : 'released by'} ${p.chainName}'s rate limiter`)],
          body: [[
            amountPart(p.amount ?? 0, p.symbol),
            textPart(held ? `· ${when}` : '· the transfer has left custody'),
          ], [codePart(shortHash(p.digest ?? ''))]],
          path,
        }
      }
      if (p.event === 'fuse') {
        // The fuse fires BEFORE the limit binds, so the message has to say what
        // happens past it — the queue is the consequence somebody acts to avoid.
        const leg = p.direction === 'out' ? 'release' : 'entry'
        const window = humanDuration((p.durationSec ?? 0) * 1000)
        return {
          title: [textPart(`${p.symbol} ${leg} fuse nearly spent`)],
          body: [[
            textPart(`The ${p.chainName} ${leg} fuse for ${p.symbol} is at ${compactAmount(p.utilizationPct ?? 0)}% of its`),
            amountPart(p.limit ?? 0, p.symbol),
            textPart(`per ${window} limit — beyond it, transfers are held for ${window}.`),
          ]],
          path,
        }
      }
      // Only the ORIGIN manager's flag reaches this lane; a Hydration-side pause
      // is an indexed log and arrives on the ledger (see the delivery matrix).
      const paused = p.event === 'pause'
      return {
        title: [textPart(`${p.symbol} Wormhole transfers ${paused ? 'paused' : 'resumed'}`)],
        body: [paused
          ? `The ${p.symbol} manager on ${p.chainName} is paused, so no ${p.symbol} can cross the bridge in either direction.`
          : `The ${p.symbol} manager on ${p.chainName} is running again.`],
        path,
      }
    }
    case 'health-factor': {
      const title: RenderPart[] = [textPart(`Health factor ${compactAmount(p.value)}`)]
      if (p.account) title.push(textPart('—'), accountPart(renderAccount(p.account, viewerTag)))
      return {
        title,
        // The headline already names the value and whose position it is, so the
        // body names the market — the markets are isolated, and a borrower in two
        // has two health factors — states the threshold once, and stops.
        body: [[textPart(`${p.looper ? `Looper position #${p.looper.id} · ` : ''}${p.market} · below the ${compactAmount(p.threshold)} you set.`)]],
        path: `/account/${encodeURIComponent(p.looper ? p.address : p.account?.address ?? p.address)}`,
      }
    }
    case 'mm-cap': {
      // A reserve outside the registry still reads, by its address.
      const name = p.symbol ?? (p.assetId != null ? `#${p.assetId}` : shortAddress(p.reserveAddress))
      const borrow = p.side === 'borrow'
      const title = p.full
        ? `${name} ${p.side} cap reached · ${p.market}`
        : `${name} can be ${borrow ? 'borrowed' : 'supplied'} again · ${p.market}`
      // Reached: what is held against what. Open: what is free, which is the
      // figure the reader acts on.
      const body: (string | RenderPart[])[] = [p.full
        ? [textPart(borrow ? 'Borrowed' : 'Supplied'), amountPart(p.used, name), textPart('of the'), amountPart(p.cap, name), textPart('cap.')]
        : [amountPart(Math.max(0, p.cap - p.used), name), textPart(`of the ${compactAmount(p.cap)} cap is free to ${borrow ? 'borrow' : 'supply'}.`)]]
      return { title: [textPart(title)], body, path: p.assetId != null ? `/asset/${p.assetId}` : '/security/money-market' }
    }
    case 'mm-cap-change': {
      const name = p.symbol ?? (p.assetId != null ? `#${p.assetId}` : shortAddress(p.reserveAddress))
      const verb = p.to == null ? 'removed' : p.from == null ? 'set' : p.to > p.from ? 'raised' : 'lowered'
      const title = p.to == null ? `${name} ${p.side} cap removed · ${p.market}` : `${name} ${p.side} cap ${verb} to ${compactAmount(p.to)} · ${p.market}`
      const body: (string | RenderPart[])[] = [p.from == null
        ? [textPart(p.to == null ? 'It had no cap before either.' : 'It had no cap before.')]
        : [textPart(`${verb === 'removed' ? 'It was' : 'From'}`), amountPart(p.from, name), textPart(p.to == null ? 'before.' : '.')]]
      if (p.free != null && p.to != null) {
        body.push(p.free > 0
          ? [amountPart(p.free, name), textPart(`was free to ${p.side === 'borrow' ? 'borrow' : 'supply'} right after.`)]
          : [textPart('Nothing was free under it right after.')])
      }
      return { title: [textPart(title)], body, path: p.assetId != null ? `/asset/${p.assetId}` : '/security/money-market' }
    }
  }
}

/** The asset `amountPer` is denominated in, per direction — `totalAmount` is
 * NOT this asset on a Buy: the budget is always the sold asset (assetIn). */
export const dcaPricedAsset = (row: DcaScheduleRow): number =>
  (row.direction === 'Buy' ? row.assetOut : row.assetIn)

/**
 * Matches DCA *starts* for the large-trade rules that want them. A schedule is a
 * standing order, so it is judged on what an hour of it is worth rather than on
 * any single execution, and it alerts once — identity is the schedule id.
 *
 * `dcaStart: false` opts a rule out. The asset scope matches either leg, the same
 * way `activityReferencesAsset` treats a swap.
 */
export function evaluateDcaStart(
  rows: readonly DcaScheduleRow[],
  rules: readonly NotificationRule[],
  window: BlockWindow,
  valueUsd: (assetId: number, raw: string) => number | null,
  blockMs: number,
): RuleMatch[] {
  return rules.flatMap(rule => {
    const p = rule.params as RuleParams['large-trade']
    if (p.dcaStart === false) return []
    // A seq and a schedule id live in different number spaces, so an intent keeps
    // its own identity prefix rather than colliding with schedule `id`s.
    return matchRows(rows, rule, window, r => r.blockHeight, r => r.intentId ? `intent:${r.intentId}` : `dca:${r.id}`,
      row => {
        if (p.assetId != null && row.assetIn !== p.assetId && row.assetOut !== p.assetId) return false
        return dcaHourly(row, valueUsd, blockMs).hourlyUsd >= p.minUsd
      },
      row => {
        const plan = dcaHourly(row, valueUsd, blockMs)
        return {
          lane: 'dca-start', row,
          hourlyUsd: plan.hourlyUsd, perExecutionUsd: plan.perExecutionUsd, totalUsd: plan.totalUsd,
          executions: plan.executions, periodMs: row.periodBlocks * blockMs,
          runtimeMs: plan.executions == null || plan.executions <= 0
            ? null
            : plan.executions * row.periodBlocks * blockMs,
        }
      })
  })
}

export function dcaHourly(
  row: DcaScheduleRow, valueUsd: (assetId: number, raw: string) => number | null, blockMs: number,
): { hourlyUsd: number; perExecutionUsd: number; totalUsd: number | null; executions: number | null } {
  // The two figures live in DIFFERENT denominations on a Buy: `amountPer` fixes
  // the bought leg (assetOut) while `totalAmount` is always the BUDGET of the
  // sold asset (assetIn) — the pallet reserves the spend currency. Pricing both
  // with one asset made a 192k-HDX ($1.4k) budget read as ~$10^11 of USDT, so
  // the min(rate, budget) cap never bit and a $1.4k schedule alerted as $81.6k/h.
  const perExecutionUsd = valueUsd(dcaPricedAsset(row), row.amountPer) ?? 0
  const totalRaw = toBigIntOrNull(row.totalAmount)
  const totalUsd = totalRaw == null || totalRaw === 0n ? null : valueUsd(row.assetIn, row.totalAmount)
  return {
    hourlyUsd: dcaHourlyValueUsd(perExecutionUsd, totalUsd, row.periodBlocks, blockMs),
    perExecutionUsd,
    totalUsd,
    executions: dcaExecutionsPlanned(row, perExecutionUsd, totalUsd),
  }
}

/**
 * How many executions the schedule plans. Exact for a Sell (both figures share
 * assetIn, so the raw division is unitless); estimated through USD for a Buy
 * (the budget buys a price-dependent number of fixed-size purchases); null for
 * an unbounded schedule or when the estimate has no price to stand on.
 */
export function dcaExecutionsPlanned(
  row: DcaScheduleRow, perExecutionUsd: number, totalUsd: number | null,
): number | null {
  const per = toBigIntOrNull(row.amountPer)
  const total = toBigIntOrNull(row.totalAmount)
  if (per == null || total == null || per === 0n || total === 0n) return null
  if (row.direction !== 'Buy') return Number(total / per)
  return totalUsd != null && perExecutionUsd > 0 ? Math.max(1, Math.floor(totalUsd / perExecutionUsd)) : null
}

const toBigIntOrNull = (raw: string): bigint | null => {
  try { return BigInt(raw) } catch { return null }
}

/**
 * What an hour of a DCA schedule is actually worth, in USD.
 *
 * Its RATE alone overstates a short burst — a three-execution schedule reads as
 * thousands per hour while only ever moving a few hundred — and its TOTAL alone
 * ignores a large slow schedule that pushes real size every hour. The lower of
 * the two is the honest answer. `totalUsd` null means the schedule is unbounded
 * (`total_amount` 0 on chain), where only the rate bounds it.
 */
export function dcaHourlyValueUsd(
  perExecutionUsd: number, totalUsd: number | null, periodBlocks: number, blockMs: number,
): number {
  if (!(perExecutionUsd > 0) || !(periodBlocks > 0) || !(blockMs > 0)) return 0
  const rate = perExecutionUsd * 3_600_000 / (periodBlocks * blockMs)
  return totalUsd == null ? rate : Math.min(rate, totalUsd)
}

/**
 * How a rule's matches for one tick become outbound messages. Matches sharing a
 * block are ONE event and merge; matches in different blocks are different events
 * and must not be — a tick spans several blocks, so collapsing the whole tick
 * turned unrelated swaps into a single digest.
 *
 * Over `maxSends` the OLDEST blocks collapse into one leading digest, because a
 * catch-up window (the 600-block clamp, or a rewound cursor) holds dozens of
 * blocks and one push each would arrive as a burst. Nothing is dropped and chain
 * order is preserved. Input must be sorted oldest-first.
 */
export function outboundGroups<T extends { blockHeight: number }>(matches: readonly T[], maxSends: number): T[][] {
  if (!matches.length) return []
  const byBlock: T[][] = []
  for (const match of matches) {
    const last = byBlock[byBlock.length - 1]
    if (last && last[0].blockHeight === match.blockHeight) last.push(match)
    else byBlock.push([match])
  }
  if (byBlock.length <= maxSends) return byBlock
  const keep = Math.max(1, maxSends - 1)
  return [byBlock.slice(0, byBlock.length - keep).flat(), ...byBlock.slice(byBlock.length - keep)]
}

// One message for several matches of one rule. `total` is how many matches the
// digest stands for, which is not `rendered.length`: only the few matches the
// message lists by name are ever rendered, so a rule that matched thousands of
// rows costs five renders.
export function renderDigest(rule: NotificationRule, entries: readonly RenderInput[], total = entries.length): RenderedNotification {
  // Entries arrive as INPUTS, not rendered text: renderList needs their parts and
  // their own paths to keep each bullet's links (the entry's page, and any account
  // in it). Only the few a digest lists are ever built, so a rule that matched
  // thousands of rows still costs five renders.
  const listed = entries.slice(0, COALESCE_LIST)
  return renderList({
    title: [textPart(`${total} × ${KIND_LABELS[rule.kind]}`)],
    path: '/notifications',
    entries: listed,
    more: total - listed.length,
  })
}

/* ============ the loop ============ */

const counters = {
  ticks: 0, errors: 0, seeded: 0, skippedBlocks: 0, truncatedPages: 0,
  matches: 0, delivered: 0, coalesced: 0, cooldownSuppressed: 0,
  deferredGroups: 0, unfinishedGroups: 0, quietGroups: 0, quietCheckFailures: 0, failedGroups: 0, sourceFetches: 0, digested: 0, outboundDuplicates: 0,
}
export function evaluatorCounters(): Readonly<typeof counters> { return { ...counters } }
// When the last tick STARTED and the live head it read — the stall signals the
// counters alone cannot give: a tick that hangs stops `lastTickAtMs`, a lane
// whose cursor stops moving shows as a growing gap to `lastHead`.
let lastTickAtMs = 0
let lastHead: number | null = null

/* ============ privacy-safe failure logging ============ */

// An exception's MESSAGE is never logged here: a ClickHouse error quotes the
// query, and the evaluator's queries carry rule parameters (watched addresses,
// assets, floors) as values, as does any message a source builds from its input.
// What is logged is the error's class and its machine code(s), which identify the
// failure mode without carrying a value.
const SAFE_CLASS = /^[A-Za-z_$][\w$]{0,63}$/
// ClickHouse's numeric `code`, its UPPER_SNAKE `type`, a Node `code` (ECONNRESET,
// ERR_…). An all-caps token longer than 12 must contain an underscore, which no
// hex identifier does — so a code field that somehow held a key cannot pass.
function safeCode(v: unknown): string | null {
  if (typeof v === 'number') return Number.isInteger(v) && Math.abs(v) < 1e6 ? String(v) : null
  if (typeof v !== 'string') return null
  if (/^\d{1,6}$/.test(v)) return v
  if (/^[A-Z][A-Z0-9_]{0,47}$/.test(v) && (v.length <= 12 || v.includes('_'))) return v
  return null
}

/** `ClassName code=… type=…` for an error — never its message. Exported for tests. */
export function describeError(err: unknown): string {
  if (err == null || typeof err !== 'object') return typeof err
  const name = (err as object).constructor?.name
  const parts = [typeof name === 'string' && SAFE_CLASS.test(name) ? name : 'Object']
  for (const field of ['code', 'type'] as const) {
    const code = safeCode((err as Record<string, unknown>)[field])
    if (code != null) parts.push(`${field}=${code}`)
  }
  return parts.join(' ')
}

/**
 * The key a logged group digest is an HMAC under. A source-group key is a rule
 * parameter (a watched account, an asset), drawn from a small public set, so an
 * UNKEYED hash of it is reversible by hashing every candidate: the digest is keyed.
 * NOTIFICATIONS_LOG_DIGEST_KEY (env, like every other credential) makes digests
 * comparable across restarts; without it each process draws its own random key, so
 * a digest still ties a failure line to the debug line of the same process and
 * means nothing to anyone holding the log alone.
 */
let logDigestKey: Buffer | null = null
function digestKey(): Buffer {
  if (!logDigestKey) {
    const configured = process.env.NOTIFICATIONS_LOG_DIGEST_KEY?.trim()
    logDigestKey = configured ? Buffer.from(configured, 'utf8') : randomBytes(32)
  }
  return logDigestKey
}

/** A short digest of a source-group key, keyed (digestKey) — the key itself is a rule parameter. */
export function groupDigest(kind: string, key: string): string {
  return createHmac('sha256', digestKey()).update(`${kind}:${key}`).digest('hex').slice(0, 12)
}

/* ============ lane alarm state ============ */

interface LaneHealth {
  /** Consecutive ticks this lane failed (threw, a source group failed, or its rows could not be stored). */
  failures: number
  /** Cursor's distance behind the head the lane is anchored on, after the last tick. */
  behind: number | null
  /** When the alarm was raised, null while the lane is healthy. */
  alarmSinceMs: number | null
}
const laneHealth = new Map<RowLaneKind, LaneHealth>()
// Lanes that failed during the tick in flight; read and cleared by observeLaneHealth.
const failedLanesThisTick = new Set<RowLaneKind>()
// The safety lane is anchored on the security timeline's newest action, not the
// head (see safetyLane), so its distance is measured against that.
let lastSafetyNewest: number | null = null

function markLaneFailed(kind: string): void {
  if ((ROW_LANE_KINDS as string[]).includes(kind)) failedLanesThisTick.add(kind as RowLaneKind)
}

/**
 * Folds one tick into each lane's health and raises/clears the alarm, logging
 * exactly once on each transition. `allFailed` is a tick that never reached its
 * lanes (unreadable head, a throw out of the loop): every active lane held its
 * cursor, so every active lane failed. A lane with no active rules is idle — it
 * holds its cursor by design — and is not watched. Observation only: no cursor is
 * read from anywhere but memory/state and none is written.
 */
function observeLaneHealth(allFailed: boolean, nowMs: number): void {
  for (const kind of ROW_LANE_KINDS) {
    const prior = laneHealth.get(kind)
    if (!activeRulesByKind(kind).length) {
      if (prior?.alarmSinceMs != null) {
        console.error(`[notifications] lane alarm cleared: ${cursorKey(kind)} has no active rules (alarmed ${Math.round((nowMs - prior.alarmSinceMs) / 1000)}s)`)
      }
      laneHealth.delete(kind)
      continue
    }
    const failed = allFailed || failedLanesThisTick.has(kind)
    const cursor = cursors.get(kind) ?? null
    const anchor = kind === 'safety' ? lastSafetyNewest : lastHead
    const state: LaneHealth = {
      failures: failed ? (prior?.failures ?? 0) + 1 : 0,
      behind: cursor != null && anchor != null ? Math.max(0, anchor - cursor) : null,
      alarmSinceMs: prior?.alarmSinceMs ?? null,
    }
    const behindText = state.behind == null ? 'unknown' : String(state.behind)
    if (state.alarmSinceMs == null) {
      if (state.failures >= LANE_ALARM_FAILURES || (state.behind != null && state.behind > LANE_ALARM_BEHIND_BLOCKS)) {
        state.alarmSinceMs = nowMs
        console.error(`[notifications] lane alarm raised: ${cursorKey(kind)} consecutiveFailures=${state.failures} behind=${behindText} (thresholds: ${LANE_ALARM_FAILURES} failures, ${LANE_ALARM_BEHIND_BLOCKS} blocks)`)
      }
    } else if (state.failures === 0 && (state.behind == null || state.behind <= LANE_ALARM_CLEAR_BLOCKS)) {
      console.error(`[notifications] lane alarm cleared: ${cursorKey(kind)} consecutiveFailures=0 behind=${behindText} (alarmed ${Math.round((nowMs - state.alarmSinceMs) / 1000)}s)`)
      state.alarmSinceMs = null
    }
    laneHealth.set(kind, state)
  }
  failedLanesThisTick.clear()
}

let client: ClickHouseClient | null = null
let timer: ReturnType<typeof setInterval> | null = null
let inFlight = false
// The head pass that is running (see runHeadPass), whether another was asked for while it
// or a tick ran, and the newest block one has read for each kind.
let headPass: Promise<void> | null = null
let headPassWanted = false
const headPassedTo = new Map<RowLaneKind, number>()
// Whether a tick has run to its end: until one has, the blocks since the last run are the
// ticks' to catch up on, and no pass runs.
let caughtUp = false
let stopHeadWatch: (() => void) | null = null
let tick = 0
// The Wormhole snapshot generation the security half of the snapshot lane last
// ran against. -1 so the first tick always runs it, whatever the monitor has
// already published.
let lastSecurityGeneration = -1
const lastSendAtMs = new Map<string, number>()
// When each recently sent message was last delivered, keyed by outboundIdentity.
const lastOutboundAtMs = new Map<string, number>()

/**
 * Claims the right to send `message` to `accountId`, false when an identical
 * one already went out inside the dedup window.
 *
 * Deliberately NOT part of the inbox path: the inbox stays a complete per-rule
 * ledger — the same split the cooldown already makes, where a muffled rule
 * still records everything it matched — so a reader can always see which of
 * their alerts fired. Only the buzz is collapsed.
 */
function claimOutbound(send: PendingSend, nowMs: number): boolean {
  // Swept here rather than on a timer: the map only grows when something is
  // sent, so the send path is the only place it can need collecting.
  if (lastOutboundAtMs.size > 512) {
    for (const [key, at] of lastOutboundAtMs) {
      if (nowMs - at > OUTBOUND_DEDUP_MS) lastOutboundAtMs.delete(key)
    }
  }
  const key = outboundIdentity(send.accountId, send.blockHeight, send.message)
  const last = lastOutboundAtMs.get(key)
  if (last != null && nowMs - last <= OUTBOUND_DEDUP_MS) return false
  lastOutboundAtMs.set(key, nowMs)
  return true
}
// Per-kind cursors, authoritative in memory and persisted on a timer (see
// flushCursors). `dirtyCursors` is what has moved since the last write.
const cursors = new Map<RowLaneKind, number>()
const dirtyCursors = new Set<RowLaneKind>()
let cursorsPersistedAtMs = 0
// Where the round-robin over activity source groups resumes, per kind.
const rotation = new Map<RowLaneKind, number>()
// How far each activity source group has been read, per kind (see
// groupsCoveredTo). In memory like the rotation it pairs with: after a restart
// every group is unread and the lane holds its persisted cursor until one
// rotation has asked them all, which is a few ticks.
const groupCoverage = new Map<RowLaneKind, Map<string, number>>()

export function initEvaluator(c: ClickHouseClient): void {
  client = c
}

/* ============ per-kind cursor state ============ */

// A kind's cursor: from memory, else from its own state row, else from the
// else unknown — which means the lane seeds instead of evaluating.
function cursorFor(kind: RowLaneKind): number | null {
  const held = cursors.get(kind)
  if (held != null) return held
  const stored = getNotificationState(cursorKey(kind))
  const value = stored == null ? Number.NaN : Number(stored)
  if (!Number.isFinite(value) || value <= 0) return null
  cursors.set(kind, value)
  return value
}

async function seedCursor(kind: RowLaneKind, at: number): Promise<void> {
  counters.seeded++
  cursors.set(kind, at)
  dirtyCursors.delete(kind)
  await setNotificationState(cursorKey(kind), String(at))
  cursorsPersistedAtMs = Date.now()
}

function advanceCursor(kind: RowLaneKind, to: number): void {
  if (cursors.get(kind) === to) return
  cursors.set(kind, to)
  dirtyCursors.add(kind)
}

// Persisting every tick would write ~14k rows a day into user_notification_state
// for a cursor nobody reads between restarts. A tick that delivered something
// persists at once (so a crash cannot re-send it), an idle one at most once a
// minute, and `stopNotificationEvaluator` flushes whatever is left.
//
// The referendum lane's parked submissions ride the same cadence: they are held in
// memory the same way, and a restart that dropped them would replay a parked alert
// at most once — the notification id makes that free.
async function flushCursors(force: boolean): Promise<void> {
  if (!dirtyCursors.size && !parkedDirty) return
  const now = Date.now()
  // A parked submission is written at ONCE rather than on the idle cadence: its
  // row sits below the cursor the moment this tick advances, so a restart that
  // lost the map would lose the alert entirely rather than replay it.
  if (!force && !parkedDirty && now - cursorsPersistedAtMs < CURSOR_PERSIST_MS) return
  const pending = [...dirtyCursors]
  dirtyCursors.clear()
  cursorsPersistedAtMs = now
  // One insert for every cursor that moved, plus the parked map when it changed:
  // a row at a time was one round trip per kind on a tick that delivered.
  const rows = pending
    .map(kind => ({ kind, value: cursors.get(kind) }))
    .filter((r): r is { kind: RowLaneKind; value: number } => r.value != null)
    .map(r => ({ key: cursorKey(r.kind), value: String(r.value) }))
  if (parkedDirty) {
    parkedDirty = false
    rows.push({ key: PARKED_SUBMISSIONS_KEY, value: serializeParkedSubmissions(parkedSubmissions()) })
  }
  await setNotificationStates(rows)
}

/** The cursors as they stand in memory, for tests and diagnostics. */
export function evaluatorCursors(): Record<string, number> {
  return Object.fromEntries(cursors)
}

/** One row lane's state, for the admin status surface. */
export interface EvaluatorLaneStatus {
  kind: RowLaneKind
  /** Active rules the lane evaluates; a lane with none is idle and holds its cursor. */
  rules: number
  cursor: number | null
  /** Blocks between the cursor and the live head the last tick read, null when either is unknown. */
  behind: number | null
}
export interface EvaluatorStatus {
  running: boolean
  inFlight: boolean
  intervalMs: number
  lastTickAt: string | null
  liveHead: number | null
  counters: Readonly<typeof counters>
  lanes: EvaluatorLaneStatus[]
  laneAlarm: EvaluatorLaneAlarmStatus
  /** The forum lane's seq cursor and floor (see forumLane.ts); not a block lane. */
  forum: ReturnType<typeof forumLaneStatus>
}
/** One alarmed lane: its name, failure streak, distance and since-time — nothing else. */
export interface EvaluatorLaneAlarm {
  /** The lane's cursor key, `cursor:<kind>`. */
  lane: string
  consecutiveFailures: number
  /** Blocks behind the lane's anchor (the live head; the newest security action for `safety`). */
  behind: number | null
  since: string
}
export interface EvaluatorLaneAlarmStatus {
  /** True while any lane is alarmed. */
  active: boolean
  failureThreshold: number
  behindThresholdBlocks: number
  lanes: EvaluatorLaneAlarm[]
}

/** The lane alarm alone — the alarmed lanes, with the thresholds that raised them. */
export function laneAlarmStatus(): EvaluatorLaneAlarmStatus {
  const lanes: EvaluatorLaneAlarm[] = []
  for (const [kind, h] of laneHealth) {
    if (h.alarmSinceMs == null) continue
    lanes.push({ lane: cursorKey(kind), consecutiveFailures: h.failures, behind: h.behind, since: new Date(h.alarmSinceMs).toISOString() })
  }
  return { active: lanes.length > 0, failureThreshold: LANE_ALARM_FAILURES, behindThresholdBlocks: LANE_ALARM_BEHIND_BLOCKS, lanes }
}

/**
 * The loop's health: counters, the last tick and head, and every lane's cursor
 * with its gap to that head — so a lane that stopped advancing (a stuck cursor)
 * is visible without reading the state table. Carries rule COUNTS only, never a
 * rule's parameters or a channel.
 */
export function evaluatorStatus(): EvaluatorStatus {
  return {
    running: timer != null,
    inFlight,
    intervalMs: evaluatorIntervalMs(),
    lastTickAt: lastTickAtMs ? new Date(lastTickAtMs).toISOString() : null,
    liveHead: lastHead,
    counters: evaluatorCounters(),
    lanes: ROW_LANE_KINDS.map(kind => {
      const cursor = cursorFor(kind)
      return {
        kind,
        rules: activeRulesByKind(kind).length,
        cursor,
        behind: cursor != null && lastHead != null ? Math.max(0, lastHead - cursor) : null,
      }
    }),
    laneAlarm: laneAlarmStatus(),
    forum: forumLaneStatus(),
  }
}

export function evaluatorIntervalMs(): number {
  const raw = Number(process.env.NOTIFY_EVAL_MS)
  return Number.isFinite(raw) && raw >= 1000 ? Math.floor(raw) : DEFAULT_EVAL_MS
}

export function startNotificationEvaluator(intervalMs = evaluatorIntervalMs()): void {
  if (timer) return
  timer = setInterval(() => { void asJob('notifications:tick', () => withQueryLogComment('notifications:tick', runEvaluatorTick)) }, intervalMs)
  // Never a reason to hold the process open: the loop is a follower, not work
  // anybody is waiting on.
  timer.unref?.()
  stopHeadWatch = onSwapsFiled(wantHeadPass)
}

// Resolves once the cursors the throttle was still holding have been written —
// a shutdown that dropped them would replay the last minute of blocks on the
// next boot. Safe to call without awaiting; the write's failure is swallowed.
export function stopNotificationEvaluator(): Promise<void> {
  if (timer) clearInterval(timer)
  timer = null
  stopHeadWatch?.()
  stopHeadWatch = null
  headPassWanted = false
  return Promise.all([flushCursors(true), persistForumLane(true)]).then(() => {}, () => {})
}

export function resetEvaluatorForTests(): void {
  void stopNotificationEvaluator()
  client = null
  inFlight = false
  headPass = null
  headPassedTo.clear()
  caughtUp = false
  unfinishedTicks.clear()
  tick = 0
  lastSecurityGeneration = -1
  lastSendAtMs.clear()
  lastOutboundAtMs.clear()
  cursors.clear()
  dirtyCursors.clear()
  parked = null
  parkedDirty = false
  rotation.clear()
  groupCoverage.clear()
  cursorsPersistedAtMs = 0
  lastTickAtMs = 0
  lastHead = null
  seenOriginQueued.clear()
  originQueuedMemo.clear()
  laneHealth.clear()
  failedLanesThisTick.clear()
  lastSafetyNewest = null
  resetForumLaneForTests()
  resetGovernanceLaneForTests()
  for (const k of Object.keys(counters) as (keyof typeof counters)[]) counters[k] = 0
}

// The live pipeline's head. Returns null when it cannot be read — an unknown
// head advances nothing, which is the safe direction.
async function queryLiveHead(): Promise<number | null> {
  if (!client) return null
  const res = await client.query({
    query: `SELECT max(last_block) AS head FROM price_data.raw_ingestion_state FINAL WHERE pipeline_id = {pipeline:String}`,
    query_params: { pipeline: LIVE_PIPELINE_ID },
    format: 'JSONEachRow',
  })
  const head = Number((await res.json<{ head: number | string | null }>())[0]?.head ?? 0)
  return Number.isFinite(head) && head > 0 ? head : null
}

// One pass. Never throws: a source that fails is counted and skipped, and the
// kind whose lane failed keeps its cursor, so the next tick evaluates that
// window again. Delivery is at-least-once within the window clamp — a duplicate
// is impossible (the notification id is deterministic and the dedup set survives
// a restart), a silent loss is not acceptable.
export async function runEvaluatorTick(): Promise<void> {
  if (inFlight) return
  inFlight = true
  // One at a time: a head pass that is running is short and starts no other meanwhile.
  if (headPass) await headPass
  // False until the lanes' outcome is settled (cursors advanced, or held because
  // the inbox write failed). A tick that leaves before that — unreadable head, a
  // throw — never let any lane advance, so every active lane counts as failed.
  let lanesSettled = false
  failedLanesThisTick.clear()
  try {
    counters.ticks++
    tick++
    lastTickAtMs = Date.now()
    const head = await queryLiveHead()
    if (head == null) return
    lastHead = head
    // The source watermark, read ONCE and BEFORE any lane touches its source.
    // Read after a lane's query it would prove nothing: a lane spends seconds in
    // its source (account-activity alone makes up to 25 sequential feed fetches),
    // and the blocks that land in the meantime would be counted as covered by a
    // page that provably could not have held them — which a forward-only cursor
    // then steps over for good. Read first, it is a lower bound on what every
    // lane this tick actually saw.
    const sourceHead = await visibleSourceHead()
    const lanes: LaneOutcome[] = []
    for (const kind of ROW_LANE_KINDS) {
      const rules = activeRulesByKind(kind)
      if (!rules.length) continue
      await guard(kind, async () => {
        const outcome = await runKindLane(kind, rules, head, sourceHead)
        if (outcome) lanes.push(outcome)
      })
    }
    // The bridge monitor publishes in steps, so the security half of the
    // snapshot lane follows its generation counter as well as the rhythm — an
    // integer compare, no I/O, on a tick that would otherwise do nothing.
    const generation = getWormholeSnapshotGeneration()
    const onRhythm = tick % SNAPSHOT_EVERY_TICKS === 1
    const security = onRhythm || generation !== lastSecurityGeneration
    if (security) lastSecurityGeneration = generation
    const snapshot = onRhythm || security
      ? await withQueryLogComment('notifications:snapshot', () => runSnapshotLane({ values: onRhythm, security }))
      : { matches: [] as RuleMatch[], commit: async () => {} }
    // Block alerts cost no I/O — a compare against the two heads this tick has
    // already read — so they run every tick rather than on the snapshot rhythm.
    const blocks = sourceHead == null
      ? { matches: [] as RuleMatch[], expired: [] as string[] }
      : evaluateBlockRules(allRules(), Math.min(head, sourceHead))
    // The forum lane reads the forum tables on its own seq cursor, not a block
    // window (forumLane.ts); it commits exactly where the block lanes advance.
    const forum: { outcome: ForumLaneOutcome | null } = { outcome: null }
    const forumRules = FORUM_KINDS.flatMap(kind => activeRulesByKind(kind))
    if (client) {
      const c = client
      await guard('forum', async () => { forum.outcome = await runForumLane(c, forumRules, head) })
    }
    const matches = [...lanes.flatMap(l => l.matches), ...snapshot.matches, ...blocks.matches, ...(forum.outcome?.matches ?? [])]
    // Cursors move, and edge-triggered rules disarm, only once this tick's
    // matches are durably in the inbox: a failed write that had already advanced
    // a cursor or disarmed a crossing would lose them for good.
    if (await dispatch(matches)) {
      for (const lane of lanes) {
        advanceCursor(lane.kind, laneCursor(lane, sourceHead))
        lane.commit?.()
      }
      await snapshot.commit()
      forum.outcome?.commit()
      // One-shot rules leave only once their notification is durably stored.
      for (const ruleId of blocks.expired) await guard('block-expire', () => expireRule(ruleId))
    } else {
      // The rows could not be stored, so every lane that matched holds its cursor.
      for (const lane of lanes) markLaneFailed(lane.kind)
    }
    lanesSettled = true
    caughtUp = true
    await flushCursors(matches.length > 0)
    await persistForumLane(matches.length > 0)
  } catch (err) {
    counters.errors++
    console.error(`[notifications] evaluator tick failed: ${describeError(err)}`)
  } finally {
    try { observeLaneHealth(!lanesSettled, Date.now()) } catch { /* observation never breaks the loop */ }
    inFlight = false
    if (headPassWanted) wantHeadPass()
  }
}

// The row lanes' alerts, as soon as a final block's rows are all readable: a pass over the
// blocks no pass or tick has matched yet, each time the filed head moves. The watched
// accounts come first; the other kinds follow, each over its own new blocks and only when
// those can hold a row of it (passLanes).
//
// It only ever brings an alert forward. It moves no cursor, no rotation, no lane health and
// keeps no lane state: the next tick matches the same blocks again, with the ones before
// them, and what was delivered here is dropped there by the notification's id, as every row
// the ticks' overlapping windows match twice is. So whatever a pass does not reach (more
// groups than one budget, a failed read, a block a page is not whole for, a row that lands
// late) is delivered by the tick.
//
// It never runs beside a tick or another pass, nor before the first tick has run: asked for
// meanwhile, it runs once after. A tick or a newer block that waits for it waits for no more
// than the lane under way.
function wantHeadPass(): void {
  headPassWanted = true
  if (!caughtUp || inFlight || headPass) return
  headPassWanted = false
  headPass = asJob('notifications:head', () => withQueryLogComment('notifications:head', runHeadPass)).finally(() => {
    headPass = null
    if (headPassWanted) wantHeadPass()
  })
}

async function runHeadPass(): Promise<void> {
  const head = swapsFiledHead()
  for (const part of [passAccounts, passLanes]) {
    try {
      if (!passIsWaitedFor()) await part(head)
    } catch (err) {
      counters.errors++
      console.error(`[notifications] head pass failed: ${describeError(err)}`)
    }
  }
}

const passIsWaitedFor = (): boolean => inFlight || headPassWanted

/** A kind's blocks no tick and no pass has matched; null when there are none or, without a cursor, no news yet. */
function passWindow(kind: RowLaneKind, to: number): BlockWindow | null {
  const cursor = cursorFor(kind)
  if (cursor == null) return null
  const { window } = resolveWindow(Math.max(cursor, headPassedTo.get(kind) ?? 0), to)
  return window.to > window.from ? window : null
}

async function passAccounts(head: number): Promise<void> {
  const rules = activeRulesByKind('account-activity')
  const window = rules.length ? passWindow('account-activity', head) : null
  if (!window) return
  // The pages are keyed by the head they know; this one is under the checkpoint.
  publishIndexedRawHead(window.to)
  const groups = accountActivityGroups(rules)
  const above = await activityScopesAbove(activityGroupScopes(groups), window.from)
  const due = new Map([...groups].filter(([key]) => above.has(key)))
  const bounds = due.size ? await windowDayBounds(window) : null
  const settle = { leftMs: SETTLE_BUDGET_MS }
  const { matches } = await passGroups('account-activity', due, async group => (await accountGroupMatches(group, window, bounds, settle)).matches)
  if (await dispatch(matches)) headPassedTo.set('account-activity', window.to)
}

// The kinds a pass matches after the watched accounts. The two governance kinds are the
// tick's alone: they fire on a level or a block known in advance, not on a row.
const PASS_LANES: readonly RowLaneKind[] = [
  'safety', 'tc-motion', 'referendum', 'event', 'extrinsic', 'mm-cap', 'liquidation', 'large-trade', 'large-transfer', 'protocol-revenue',
]

// Whether blocks with these contents can hold a row of the kind. An extrinsic rule on a
// block's own inherents is the one thing this leaves to the tick.
function canHoldRow(kind: RowLaneKind, rules: NotificationRule[], contents: BlockContents): boolean {
  switch (kind) {
    case 'safety': return holdsAny(contents.events, TIMELINE_EVENTS) || holdsAny(contents.topics, TIMELINE_LOG_TOPICS)
    case 'tc-motion': return holdsAny(contents.events, TC_MOTION_EVENT_NAMES)
    case 'referendum': return holdsAny(contents.events, REFERENDUM_EVENT_NAMES)
    case 'event': {
      const sections = new Set(sectionsOf(rules))
      return [...contents.events].some(name => sections.has(name.split('.')[0].toLowerCase()))
    }
    case 'mm-cap': return holdsAny(contents.topics, CAP_CHANGE_TOPICS)
    default: return holdsActivity(contents)
  }
}

async function passLanes(head: number): Promise<void> {
  if (!client) return
  const lanes = PASS_LANES.flatMap(kind => {
    const rules = activeRulesByKind(kind)
    const window = rules.length ? passWindow(kind, head) : null
    return window ? [{ kind, rules, window }] : []
  })
  if (!lanes.length) return
  const contents = await readBlockContents(client, { from: Math.min(...lanes.map(l => l.window.from)), to: head })
  publishIndexedRawHead(contents.to)
  for (const { kind, rules, window } of lanes) {
    if (passIsWaitedFor()) return
    // Nothing is matched above the blocks whose rows are visible.
    const to = Math.min(window.to, contents.to)
    if (to <= window.from) continue
    if (!canHoldRow(kind, rules, contents)) { headPassedTo.set(kind, to); continue }
    // A lane that fails is the tick's to deliver, and holds back no other.
    try {
      const matches = await withQueryLogComment(`notifications:head:${kind}`, () => passMatches(kind, rules, { from: window.from, to }))
      if (await dispatch(matches)) headPassedTo.set(kind, to)
    } catch (err) {
      counters.errors++
      console.error(`[notifications] head pass: ${kind} failed and is left to the tick: ${describeError(err)}`)
    }
  }
}

async function passMatches(kind: RowLaneKind, rules: NotificationRule[], window: BlockWindow): Promise<RuleMatch[]> {
  if (kind === 'safety') return evaluateSafety(liveSafetyEvents(await securityTimelineThrough(window.to), window.to), rules, window)
  // A lane's commit is left alone: the tick resolves the same rows again and keeps the outcome.
  return (await rowLaneMatches(kind, rules, window, window, { left: SOURCE_FETCH_CAP, pass: true })).matches
}

// A pass's own visit of source groups: each once, as many as one budget reaches, without the
// rotation and the coverage the ticks keep. A group that cannot be read is left to the tick.
async function passGroups(
  kind: RowLaneKind, groups: ReadonlyMap<string, NotificationRule[]>, run: (group: NotificationRule[]) => Promise<RuleMatch[]>,
): Promise<{ matches: RuleMatch[]; groups: GroupVisit }> {
  const all = [...groups.keys()].sort()
  const matches: RuleMatch[] = [], visited: string[] = []
  for (const key of all.slice(0, SOURCE_FETCH_CAP)) {
    counters.sourceFetches++
    try {
      matches.push(...await run(groups.get(key)!))
      visited.push(key)
    } catch (err) {
      counters.errors++
      console.error(`[notifications] head pass: a source group failed and is left to the tick (group #${groupDigest(kind, key)}): ${describeError(err)}`)
    }
  }
  return { matches, groups: { all, visited } }
}

// Every read a lane starts — its feed fetches and the cache fills they trigger included —
// is logged as `notifications:<lane>` (system.query_log.log_comment), and the tick's own
// reads as `notifications:tick`: the loop runs outside any request, so nothing else would
// name it.
async function guard(what: string, run: () => Promise<void>): Promise<void> {
  try { await asJob(`notifications:${what}`, () => withQueryLogComment(`notifications:${what}`, run)) } catch (err) {
    counters.errors++
    markLaneFailed(what)
    console.error(`[notifications] ${what} lane failed: ${describeError(err)}`)
  }
}

/* ============ row lane ============ */

/** One kind's matches for this tick, and the window they were matched over. */
interface LaneOutcome {
  kind: RowLaneKind
  matches: RuleMatch[]
  /**
   * The window the lane matched. The CALLER turns it into the next cursor
   * (`laneCursor`); a lane never names its own. That is what makes the
   * source-watermark clamp unskippable: a lane that computed its own cursor
   * could re-type the clamp with the watermark read AFTER its source query,
   * which defeats it silently.
   */
  window: BlockWindow
  /**
   * The source groups a page-backed lane rotates over, and which of them this
   * tick actually asked. The cursor advances only as far as every group has
   * been read (see groupsCoveredTo): a group the budget deferred has not seen
   * this window, and stepping over its rows would lose them for good.
   */
  groups?: GroupVisit
  /**
   * State the lane may only keep once this tick's rows are durably in the inbox —
   * applied exactly where the cursor advances. The referendum lane's parked
   * submissions use it: dropping a released entry before the write landed would
   * lose a notification whose row sits below the window for good.
   */
  commit?: () => void
}

/**
 * Where a lane's cursor may stand once this tick's matches are durably stored.
 *
 * `sourceHead` is the every-block watermark read at the top of the tick (see
 * `visibleSourceHead`). Three cases, and only this function decides them:
 *
 *   * an UNREADABLE watermark holds the lane at `window.from`, the blocks the
 *     clamp already wrote off. "We cannot tell what the source has" must never
 *     mean "advance to the ingestion head";
 *   * otherwise the lane advances only as far as the watermark proves its source
 *     had reached BEFORE the lane read it;
 *   * and a lane that rotates over source GROUPS only as far as every group has
 *     been read (see groupsCoveredTo) — a group the budget deferred never asked
 *     its source this tick, and a group never asked at all holds the lane where
 *     it was.
 */
function laneCursor(lane: LaneOutcome, sourceHead: number | null): number {
  const covered = windowCoveredTo(lane.window, sourceHead ?? lane.window.from)
  if (!lane.groups) return covered
  let seen = groupCoverage.get(lane.kind)
  if (!seen) groupCoverage.set(lane.kind, seen = new Map())
  return groupsCoveredTo(seen, lane.groups, covered, cursors.get(lane.kind) ?? lane.window.from)
}

/** Activity source fetches this kind has left this tick, or in this head pass (`pass`). */
interface FetchBudget { left: number; pass?: true }

// A kind's lane: seed if it has no cursor yet, otherwise window and match.
// Returns null when there is nothing to advance (seeded, or an empty window).
async function runKindLane(kind: RowLaneKind, rules: NotificationRule[], head: number, sourceHead: number | null): Promise<LaneOutcome | null> {
  const cursor = cursorFor(kind)
  if (kind === 'safety') return safetyLane(rules, cursor, head)
  if (cursor == null) {
    // First run seeds at the head and evaluates nothing: everything already
    // indexed is history, and history does not page anybody.
    await seedCursor(kind, head)
    return null
  }
  const { window, skipped } = resolveWindow(cursor, head)
  if (skipped > 0) {
    counters.skippedBlocks += skipped
    console.warn(`[notifications] ${kind} cursor ${cursor} was ${head - cursor} blocks behind the live head; skipping ${skipped} blocks`)
  }
  if (window.to <= window.from) return null
  // Every case returns the WINDOW it matched; the caller clamps it against the
  // watermark it read before any of this ran (see laneCursor). `window.to` is the
  // RAW INGESTION head, which is moved by an insert ClickHouse does not order
  // against the inserts carrying a block's rows — so it can name blocks no source
  // here could have returned, and advancing to it drops them silently.
  switch (kind) {
    case 'account-activity': {
      const { matches, groups } = await accountActivityMatches(rules, recheckWindow(window), { left: SOURCE_FETCH_CAP })
      return { kind, matches, window, groups }
    }
    case 'gov-unvoted':
    case 'gov-unlockable':
      return governanceLane(kind, rules, window, sourceHead)
    default:
      return { kind, ...await rowLaneMatches(kind, rules, window, recheckWindow(window), { left: SOURCE_FETCH_CAP }), window }
  }
}

// What a kind's rows in the window match. `reread` is the window of the lanes whose source
// can show a row late (recheckWindow); a head pass, which leaves those to the tick, hands in
// the window itself.
async function rowLaneMatches(
  kind: RowLaneKind, rules: NotificationRule[], window: BlockWindow, reread: BlockWindow, budget: FetchBudget,
): Promise<Pick<LaneOutcome, 'matches' | 'groups' | 'commit'>> {
  switch (kind) {
    case 'large-trade':
    case 'large-transfer': {
      const feedType = kind === 'large-trade' ? 'trade' : 'transfer'
      const { matches, groups } = await largeValueMatches(kind, feedType, rules, reread, budget)
      // A large-trade rule also watches DCA STARTS: a standing order pushing this
      // much per hour is the same event to a subscriber as one big swap. Only the
      // trade kind has schedules to watch; they are queried over the whole window
      // every tick, so a cursor the groups hold back re-reads them harmlessly
      // rather than stepping over them.
      const dca = kind === 'large-trade' ? await dcaStartMatches(rules, window) : []
      return { matches: [...matches, ...dca], groups }
    }
    case 'protocol-revenue': return protocolRevenueMatches(rules, reread, budget)
    case 'liquidation': return liquidationMatches(rules, reread, budget)
    case 'referendum': return referendumMatches(rules, window)
    case 'tc-motion': return { matches: evaluateTcMotion(await queryWindowTcMotions(window), rules, window) }
    case 'event': return { matches: evaluateEvents(await queryWindowEvents(rules, window), rules, window) }
    case 'mm-cap':
      // The cap CHANGES, as rows. The kind's full/open flips are current state
      // and run on the snapshot rhythm (mmCapMatches); the two never describe the
      // same thing, so nothing arrives twice. Re-read a little below the cursor:
      // the log tables are not ordered against the head watermark, and a row seen
      // twice is dropped by its identity.
      return { matches: await mmCapChangeMatches(rules, reread) }
    default: return { matches: evaluateExtrinsics(await queryWindowExtrinsics(rules, window), rules, window) }
  }
}

// The governance kinds (governanceLane.ts): a reminder that a referendum the watched
// account has not voted on is about to end, and an unlock step of its conviction lock.
// Both run on the ordinary `(cursor, head]` window, the cursor clamped to the
// every-block watermark by laneCursor like every row lane, and fire for nothing above
// that watermark nor at or below each rule's own floor. An unlock step's block is
// exact, so it fires inside the window (re-reading TRAILING_RECHECK_BLOCKS below the
// cursor, because the governance snapshots are cached a block or so on keys without
// the head). A reminder's onset moves with the clock's measured pace, so it fires
// once per "ending within the lead" stretch the head is inside (see governanceLane.ts).
//
// Rules are grouped by watched account and visited GOV_ACCOUNTS_PER_TICK at a time on
// the activity lanes' rotation (visitGroups), so the cursor stands where every account
// has been read. Without the conviction snapshot the lane holds: every account would
// read as "not voted" and "nothing locked".
const GOV_ACCOUNTS_PER_TICK = 100
async function governanceLane(kind: GovKind, rules: NotificationRule[], window: BlockWindow, sourceHead: number | null): Promise<LaneOutcome | null> {
  if (!govSource().ready()) return null
  const floorOf = await ruleFloors(rules, window.to)
  const bounds = { from: recheckWindow(window).from, upper: windowCoveredTo(window, sourceHead ?? window.from), head: window.to }
  const deadlines = kind === 'gov-unvoted' ? await govSource().deadlines() : null
  const { matches, groups } = await visitGroups(kind, groupRules(rules, govAccountKey), { left: GOV_ACCOUNTS_PER_TICK },
    group => governanceGroupMatches(kind, group, bounds, floorOf, deadlines))
  return { kind, matches, window, groups }
}

// The safety lane's source is the shared security dashboard, cached 20s fresh /
// 120s stale on a key that has no head in it — so between two ticks the snapshot
// it returns is usually the SAME one, whose newest row sits at or below the
// cursor. Anchoring this cursor on the live head therefore made the lane
// unable to fire at all: every tick moved the cursor past a timeline it had not
// seen yet. It instead advances only to the newest block the timeline actually
// contained, which keeps the blind spot below the cursor (a backfilled safety
// action stays silent) while guaranteeing every action the dashboard eventually
// reveals is above the cursor exactly once.
//
// The MAX_WINDOW_BLOCKS clamp applies here like it does to every other lane: a
// tick after a long outage reports the newest 600 blocks of the security
// timeline and counts the rest as skipped, rather than delivering days of alerts
// at once (see MAX_WINDOW_BLOCKS — the inbox is not a backlog queue).
async function safetyLane(rules: NotificationRule[], cursor: number | null, head: number): Promise<LaneOutcome | null> {
  const timeline = (await getSecurityDashboard()).timeline
  const newest = timeline.reduce((max, e) => Math.max(max, e.blockHeight), 0)
  lastSafetyNewest = newest > 0 ? newest : null
  if (cursor == null) {
    // Seed at the newest action the timeline knows about, not at the head: the
    // head is normally far above it and everything in between is history.
    await seedCursor('safety', newest > 0 ? newest : head)
    return null
  }
  // Anchored on the timeline's own newest row rather than on `head`, which is
  // the whole point of this lane's cursor.
  const { window, skipped } = resolveWindow(cursor, Math.max(cursor, newest))
  if (skipped > 0) {
    counters.skippedBlocks += skipped
    console.warn(`[notifications] safety cursor ${cursor} was ${newest - cursor} blocks behind the newest security action; skipping ${skipped} blocks`)
  }
  if (window.to <= window.from) return null
  // Only actions within the live horizon are news. The window follows the
  // timeline's newest row, so an event FAMILY added to the ledger (Democracy,
  // whose newest rows were days old when it joined) would otherwise hand its last
  // window of history to every subscriber as if it had just happened — the same
  // backfill-as-news the head-anchored lanes rule out. MAX_WINDOW_BLOCKS is the
  // horizon every other lane's window already has.
  return { kind: 'safety', matches: evaluateSafety(liveSafetyEvents(timeline, head), rules, window), window }
}

// One source fetch per WATCHED TARGET, not per rule variant: the pure matcher
// re-applies each rule's own type/action/USD filter, so the group asks the feed
// the widest question ('all', no floor) and the narrow rules read the same page.
// Grouping on the filters instead made the number of queries per tick a function
// of how many DIFFERENT alerts people had written for one target.
//
// A TAG target is one group however many accounts it holds — the scoped feeds
// (getTagActivity/getListTagActivity) classify and scope to the tag's CURRENT
// members in one query, which is what makes a tag subscription cost the same as
// an address one and pick up a new member with no work at all.
//
// Returns null for a rule whose target no longer resolves — a deleted tag, or a
// list its owner may no longer read. Such a rule joins no group, so it fetches
// nothing and matches nothing, silently.
function activitySourceKey(rule: NotificationRule): string | null {
  const target = (rule.params as RuleParams['account-activity']).target
  if (target.kind === 'address') return `address:${target.address}`
  if (target.kind === 'tag') return `tag:${target.tagId}`
  // Every rule left in a list-tag group can read the list, so they all see the
  // same member set and can share one fetch across owners.
  return resolveActivityTarget(rule.accountId, target) ? `list-tag:${target.listId}:${target.tagId}` : null
}

// The scoped feed behind one group's target. The visibility check is repeated
// HERE rather than trusted from creation time: a list unshared between two ticks
// must stop contributing rows immediately, without the rule being touched.
//
// `since` opens the read at the window's first day (windowDayBounds): the scoped
// feeds' time filter is day-granular, where the global lanes floor theirs at the
// window's first block (windowBlockFloor). Undated, every tick asked the target's
// whole history for its newest page, and a target whose rows are mostly suppressed — a
// pool tag, whose transfer legs are all plumbing, or a value floor few rows
// clear — walked all of it to fill the page: 2 GB a read, every ~20 s. The
// window's rows are the same either way: the page is the scope's newest rows and
// the window ends at the head. It is a lower bound ONLY, never a `to`: a window
// with no end is never closed (datedWindowIsClosed), so the scoped feed keys it
// on the scope's own activity watermark exactly as it keys the undated read
// (getScopedAccountActivity), where a `to` naming yesterday would earn a
// head-less key a few seconds after midnight while that day's last blocks are
// still landing. A null `since` (boundary block not indexed yet) reads undated.
async function fetchTargetActivity(
  target: RuleParams['account-activity']['target'], viewer: string,
  limit: number, filters: { min?: number; unit?: 'usd' }, type = 'all',
  opts: Pick<ActivityPageOptions, 'revenue' | 'settle' | 'onUnfinished' | 'ownedPositions'> = { revenue: false },
  since?: string,
): Promise<ActivityRow[] | null> {
  // Unless asked otherwise the accounts' own acts (ActivityPageOptions.ownedPositions), as
  // activityScopesAbove looks for them.
  const own = { ownedPositions: false, ...opts }
  switch (target.kind) {
    case 'address': return getAddressActivity(target.address, type, limit, 0, undefined, filters, since, undefined, own)
    case 'tag': return getTagActivity(target.tagId, type, limit, 0, undefined, filters, since, undefined, own)
    default: {
      const resolved = resolveActivityTarget(viewer, target)
      if (!resolved) return []
      return getListTagActivity(target.listId, target.tagId, resolved.members, type, limit, 0, undefined, filters, since, undefined, own)
    }
  }
}

// Both new lanes read the activity feed the large-value lanes already read, so
// neither adds a source. Revenue is opt-in per page (it costs a read of its own), and
// these are the only lanes that ask for it: a liquidation message reports the revenue
// the liquidation produced, which is most of the point of watching one.
async function protocolRevenueMatches(
  rules: NotificationRule[], window: BlockWindow, budget: FetchBudget,
): Promise<{ matches: RuleMatch[]; groups: GroupVisit }> {
  // No server-side revenue filter exists, so every rule reads the SAME page whatever
  // its floor — one group, one fetch, floors applied per rule in the evaluator.
  const groups = groupRules(rules, () => 'all')
  const floor = await windowBlockFloor(window, budget)
  return visitGroups('protocol-revenue', groups, budget, async group => {
    const rows = await fetchActivityPage(
      limit => getRecentActivity(limit, floor, undefined, 0, 'all', {}, undefined, FORWARD_ONLY_REVENUE_PAGE),
      window)
    return evaluateProtocolRevenue(rows, group, window)
  })
}

async function liquidationMatches(
  rules: NotificationRule[], window: BlockWindow, budget: FetchBudget,
): Promise<{ matches: RuleMatch[]; groups: GroupVisit }> {
  // The fetch differs only by target, so rules sharing one target share a page. An
  // untargeted rule watches the whole chain and reads the plain mm feed.
  const groups = groupRules(rules, rule => {
    const target = (rule.params as RuleParams['liquidation']).target
    if (!target) return 'chain'
    return activitySourceKey({ ...rule, params: { ...rule.params as object, target } } as NotificationRule) ?? 'unreadable'
  })
  // A targeted group reads its scoped feed, which takes a day (see
  // fetchTargetActivity); the chain-wide group reads the global feed from the
  // window's floor block. Each is looked up once, and only when a group needs it.
  let dayBounds: Promise<{ from: string; to: string } | null> | null = null
  let blockFloor: Promise<string | undefined> | null = null
  return visitGroups('liquidation', groups, budget, async group => {
    const target = (group[0].params as RuleParams['liquidation']).target
    const bounds = target ? await (dayBounds ??= windowDayBounds(window)) : null
    const floor = target ? undefined : await (blockFloor ??= windowBlockFloor(window, budget))
    // A Looper position is its owner's loan, so its liquidation is one of the target's.
    const rows = await fetchActivityPage(limit => target
      ? fetchTargetActivity(target, group[0].accountId, limit, {}, 'mm', { revenue: true, ownedPositions: true }, bounds?.from)
      : getRecentActivity(limit, floor, undefined, 0, 'mm', {}, undefined, FORWARD_ONLY_REVENUE_PAGE),
      window)
    return evaluateLiquidations(rows, group, window)
  })
}

function accountActivityGroups(rules: readonly NotificationRule[]): Map<string, NotificationRule[]> {
  const groups = new Map<string, NotificationRule[]>()
  for (const rule of rules) {
    const key = activitySourceKey(rule)
    if (key == null) continue
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(rule)
  }
  return groups
}

async function accountActivityMatches(rules: NotificationRule[], window: BlockWindow, budget: FetchBudget): Promise<{ matches: RuleMatch[]; groups: GroupVisit }> {
  const bounds = await windowDayBounds(window)
  const groups = accountActivityGroups(rules)
  const quiet = await quietActivityGroups(groups, window)
  for (const key of unfinishedTicks.keys()) if (!groups.has(key) || quiet.has(key)) unfinishedTicks.delete(key)
  const unfinished = new Set<string>()
  const settle = { leftMs: SETTLE_BUDGET_MS }
  const { matches, groups: visit } = await visitGroups('account-activity', groups, budget, async group => {
    const key = activitySourceKey(group[0])!
    const waited = unfinishedTicks.get(key) ?? []
    const waitedOut = waited.length < UNFINISHED_TICKS ? 0 : waited[0]
    const read = await accountGroupMatches(group, window, bounds, settle, waitedOut)
    if (read.unfinished) unfinishedTicks.set(key, [...waited, window.to].slice(-UNFINISHED_TICKS))
    else unfinishedTicks.delete(key)
    // A target that stays unfinished holds the cursor no longer than its first blocks wait;
    // the later ones are matched from the stretch every tick re-reads below the cursor.
    if (read.unfinished && !waitedOut) unfinished.add(key)
    return read.matches
  }, quiet)
  counters.unfinishedGroups += unfinished.size
  return { matches, groups: { all: visit.all, visited: visit.visited.filter(key => !unfinished.has(key)) } }
}

// How many ticks a block may wait for a target's page to be whole for it. Past that it is
// matched as the page has it: an alert that reads wrong is better than none while the
// filing stands still. Per target, the head of each of its last unfinished ticks: a block
// at or below the oldest of a full list has waited that long.
const UNFINISHED_TICKS = 2
const unfinishedTicks = new Map<string, number[]>()

// What all the page reads of one tick, or of one head pass, may together wait for snapshots
// to be read again. They run one after another, with every other kind's alerts behind them.
const SETTLE_BUDGET_MS = 5_000

/**
 * One watched target's page, matched against every rule on it.
 *
 * In a block the page is not whole for (ActivityPageOptions.settle) a row can still change
 * its kind, and with it its identity: a swap reads as the transfers it made until it is
 * filed, and would be told twice. So those above `waitedOut` are left out and reported:
 * the tick keeps the target unvisited, which holds its cursor, and the pass that follows
 * the filing or the next tick matches them.
 */
async function accountGroupMatches(
  group: NotificationRule[], window: BlockWindow, bounds: { from: string } | null, settle: SettleBudget, waitedOut = 0,
): Promise<{ matches: RuleMatch[]; unfinished: boolean }> {
  const params = group.map(r => r.params as RuleParams['account-activity'])
  // The type and the action cannot be merged — two rules can name different
  // families — but a USD floor can: when EVERY rule in the group has one, the
  // page is fetched at the lowest of them, which cannot hide a match and keeps
  // a busy target from saturating the page with rows nobody subscribed to.
  const floors = params.map(p => p.minUsd)
  const min = floors.every(f => f != null) ? Math.min(...floors as number[]) : null
  const filters = min == null ? {} : { min, unit: 'usd' as const }
  let wholeTo = Infinity
  const opts = { revenue: false, settle, onUnfinished: (block: number) => { wholeTo = Math.min(wholeTo, block) } }
  const rows = await fetchActivityPage(limit => fetchTargetActivity(params[0].target, group[0].accountId, limit, filters, 'all', opts, bounds?.from), window)
  const unfinished = wholeTo < window.to
  const matches = evaluateAccountActivity(rows, group, { from: window.from, to: Math.max(window.from, Math.min(window.to, Math.max(wholeTo, waitedOut))) })
  // NOTIFICATIONS_DEBUG=1 prints what a group's page actually contained for the
  // window it was matched against — the one thing no unit test can show, because
  // the page is only as fresh as the moment the lane asked for it. The watched
  // target is a rule parameter, so only its kind and the group's digest (the
  // same one a failure line carries) are printed — and COUNTS only: a block height
  // of the watched account's activity (the window's, a row's) narrows the account
  // down to a handful of candidates, so no height is logged.
  if (process.env.NOTIFICATIONS_DEBUG === '1') {
    const inWin = rows.filter(r => r.blockHeight > window.from && r.blockHeight <= window.to)
    const groupKey = activitySourceKey(group[0])
    const inWindowTypes: Record<string, number> = {}
    for (const r of inWin) {
      const t = `${r.type}${(r as { otcAction?: string }).otcAction ? ':' + (r as { otcAction?: string }).otcAction : ''}`
      inWindowTypes[t] = (inWindowTypes[t] ?? 0) + 1
    }
    console.log('[notifications:debug] account-activity group', JSON.stringify({
      target: params[0].target.kind,
      group: groupKey == null ? null : groupDigest('account-activity', groupKey),
      windowBlocks: window.to - window.from,
      rows: rows.length,
      aboveWindow: rows.filter(r => r.blockHeight > window.to).length,
      belowWindow: rows.filter(r => r.blockHeight <= window.from).length,
      inWindow: inWin.length,
      inWindowTypes,
      matches: matches.length,
    }))
  }
  return { matches, unfinished }
}

// The groups whose target certainly has no row inside the window: one batched read of
// every target's newest activity (activityScopesAbove) in place of a page per target that
// did nothing, so the fetch budget is spent on the targets that did something and each of
// those is read on every tick. `window` is the re-check window: a group is quiet only
// when nothing sits above the lowest block its page would be matched from, so a row that
// lands late (after this read, at a block the tick already covers) is still inside the
// next tick's window, exactly as a row landing after its page was built is.
//
// Quiet has to be PROVEN. A target that does not resolve, one the check cannot vouch for
// and every group when the check fails are read as if there were no check.
async function quietActivityGroups(groups: ReadonlyMap<string, NotificationRule[]>, window: BlockWindow): Promise<ReadonlySet<string>> {
  try {
    const above = await activityScopesAbove(activityGroupScopes(groups), window.from)
    return new Set([...groups.keys()].filter(key => !above.has(key)))
  } catch (err) {
    // Not a lane failure: the lane reads every group's page instead. The error's class
    // and code only — its message can quote the query, which carries the targets.
    counters.quietCheckFailures++
    console.error(`[notifications] activity check failed; every group is read: ${describeError(err)}`)
    return new Set()
  }
}

/** The account set behind each group, as the batched check asks for it. */
function activityGroupScopes(groups: ReadonlyMap<string, NotificationRule[]>): Map<string, ActivityScope> {
  const scopes = new Map<string, ActivityScope>()
  for (const [key, group] of groups) {
    const { target } = group[0].params as RuleParams['account-activity']
    scopes.set(key, target.kind === 'address' ? { kind: 'address', address: target.address }
      : target.kind === 'tag' ? { kind: 'tag', tagId: target.tagId }
        : { kind: 'members', members: resolveActivityTarget(group[0].accountId, target)?.members ?? [] })
  }
  return scopes
}

// One fetch per ASSET, at the lowest floor any of that asset's rules asked for —
// a higher floor is re-applied by the matcher. The rules that name no asset are
// their own chain-wide group, likewise at their lowest floor.
//
// Trades take one step more: with several groups, one chain-wide page at the lowest floor
// of all of them is asked first. When it reaches back past the window it holds every
// trade any group could match, and the matcher applies each rule's own asset and floor to
// it exactly as to a page of its own. A page too full to reach that far, or one that
// cannot be read, answers for nobody: each group then fetches as described above.
//
// The two value-floor kinds read the same feed under different `type`s, and each
// gets its OWN groups, rotation and fetch budget: a large-trade rule on HDX and
// a large-transfer rule on HDX ask the feed two different questions, so they
// cannot share a fetch, and the per-kind budget is what keeps either from
// starving the other (see SOURCE_FETCH_CAP).
const largeValueKey = (p: RuleParams['large-trade']): string => (p.assetId == null ? '' : String(p.assetId))

// How every lane that reads the GLOBAL feed must ask for its page.
//
// `forwardOnly` is the load-bearing half: these lanes bound their fetch (a
// sparse floor walks all history otherwise), and a bounded read is served the
// shared classified window — stale-while-revalidate, on a key that carries no
// head. Their cursor tracks the live head every tick, so a row that landed while
// that window was fresh sits below the cursor by the time it appears, and is
// never seen again. Declaring the reader forward-only puts the page on the
// head-keyed window: one build per block, complete when it is read.
//
// `revenue` stays per lane — only the two revenue-reading lanes pay for it.
const FORWARD_ONLY_PAGE = { revenue: false, forwardOnly: true } as const
const FORWARD_ONLY_REVENUE_PAGE = { revenue: true, forwardOnly: true } as const

async function largeValueMatches(
  kind: 'large-trade' | 'large-transfer', feedType: 'trade' | 'transfer',
  rules: NotificationRule[], window: BlockWindow, budget: FetchBudget,
): Promise<{ matches: RuleMatch[]; groups: GroupVisit }> {
  const groups = groupRules(rules, rule => largeValueKey(rule.params as RuleParams['large-trade']))
  // The feed walks HISTORY until `limit` rows clear the value floor — and a rule
  // whose floor matches almost nothing (a $10k floor on one token) walks past
  // the read guard and throws too-broad on every tick, wedging the whole lane
  // behind one rule. Flooring the fetch at the window's first block caps the
  // walk absolutely; the rows are block-filtered to the exact window by
  // evaluateLargeValue either way. A missing floor (block not in the blocks
  // table yet) falls back to the unbounded fetch rather than skipping the tick.
  const floor = await windowBlockFloor(window, budget)
  const lowestMin = (of: readonly NotificationRule[]): number => Math.min(...of.map(r => (r.params as RuleParams['large-trade']).minUsd))
  if (kind === 'large-trade' && groups.size > 1 && budget.left > 0) {
    const min = lowestMin(rules)
    // Finalized rows only: without a floor the feed leads with pool trades, whose block is
    // 0, and one of those would make a full page look as if it reached past the window.
    const rows = await wholeActivityPage(limit => getRecentActivity(limit, floor, undefined, 0, feedType, { min, unit: 'usd' }, undefined, { ...FORWARD_ONLY_PAGE, finalizedOnly: true }), window)
    if (rows) {
      budget.left--
      counters.sourceFetches++
      const keys = [...groups.keys()].sort()
      return { matches: keys.flatMap(key => evaluateLargeValue(rows, groups.get(key)!, window)), groups: { all: keys, visited: keys } }
    }
  }
  return visitGroups(kind, groups, budget, async group => {
    const min = lowestMin(group)
    const assetId = (group[0].params as RuleParams['large-trade']).assetId
    const filters = { min, unit: 'usd' as const, ...(assetId == null ? {} : { token: String(assetId) }) }
    // No large-value rule reads revenue, so this lane must not pay for attaching it.
    const rows = await fetchActivityPage(limit => getRecentActivity(limit, floor, undefined, 0, feedType, filters, undefined, FORWARD_ONLY_PAGE), window)
    return evaluateLargeValue(rows, group, window)
  })
}

// The global feed's lower bound for a window: a BLOCK FLOOR (blockFloorBound) at the
// window's `from` block, so a tick reads the blocks it matches over and no more.
// The window is `(from, to]`; the floor includes `from` itself, one block of slack
// the matcher drops. It bounds whole blocks, never rows, so every classifier still
// sees each row's whole extrinsic; and the page is the feed's newest rows under any
// lower bound at or below the window, so the rows inside the window are the same
// as under a day bound or none. undefined (an unbounded read) when the block has
// no row yet: a tick reads on, a head pass leaves the window to it.
async function windowBlockFloor(window: BlockWindow, budget: FetchBudget): Promise<string | undefined> {
  const floor = await blockFloorAt(window.from)
  if (floor == null && budget.pass) throw new Error('no floor for the window yet')
  return floor
}
async function blockFloorAt(height: number): Promise<string | undefined> {
  if (!client) return undefined
  try {
    const res = await client.query({
      query: `SELECT toString(block_timestamp) AS ts FROM price_data.blocks WHERE block_height = {h:UInt32} LIMIT 1`,
      query_params: { h: height },
      format: 'JSONEachRow',
    })
    const ts = (await res.json<{ ts: string }>())[0]?.ts
    return ts ? blockFloorBound({ height, timestamp: ts.slice(0, 19) }) ?? undefined : undefined
  } catch { return undefined }
}

// The window's block range as feed day bounds, for the SCOPED feeds (an account,
// a tag), whose time filter is day-granular: a windowed fetch scans at most two
// days instead of walking all history for a rare match. null when either boundary
// block has no row yet.
async function windowDayBounds(window: BlockWindow): Promise<{ from: string; to: string } | null> {
  if (!client) return null
  try {
    const res = await client.query({
      query: `SELECT toString(toDate(min(block_timestamp))) AS f, toString(toDate(max(block_timestamp))) AS t, count() AS n
              FROM price_data.blocks WHERE block_height IN ({from:UInt32}, {to:UInt32})`,
      query_params: { from: Math.max(window.from, 1), to: window.to },
      format: 'JSONEachRow',
    })
    const row = (await res.json<{ f: string; t: string; n: string }>())[0]
    if (!row || Number(row.n) < 1 || !/^\d{4}-\d{2}-\d{2}$/.test(row.f)) return null
    return { from: row.f, to: /^\d{4}-\d{2}-\d{2}$/.test(row.t) ? row.t : row.f }
  } catch { return null }
}

function groupRules(rules: readonly NotificationRule[], keyOf: (rule: NotificationRule) => string): Map<string, NotificationRule[]> {
  const groups = new Map<string, NotificationRule[]>()
  for (const rule of rules) {
    const key = keyOf(rule)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(rule)
  }
  return groups
}

// Visit at most `budget.left` groups, resuming where the last tick stopped so no
// group is starved: the rotation index is kept per kind for the life of the
// process. A `quiet` group — one proven to hold no row in the window — is reported as
// visited without spending a fetch: its page would have matched nothing. Groups the
// budget does not reach are counted as deferred; which groups exist
// and which were asked is reported back, so the kind's cursor can stand at the
// oldest block any group has been read up to (see groupsCoveredTo).
async function visitGroups(
  kind: RowLaneKind,
  groups: Map<string, NotificationRule[]>,
  budget: FetchBudget,
  run: (group: NotificationRule[]) => Promise<RuleMatch[]>,
  quiet: ReadonlySet<string> = new Set(),
): Promise<{ matches: RuleMatch[]; groups: GroupVisit }> {
  if (budget.pass) return passGroups(kind, groups, run)
  const keys = [...groups.keys()].sort()
  if (!keys.length) return { matches: [], groups: { all: [], visited: [] } }
  // The rotation walks the whole key list and passes over the quiet groups, so which
  // groups happen to be quiet never changes whose turn is next.
  const start = (rotation.get(kind) ?? 0) % keys.length
  const due = keys.map((_, i) => (start + i) % keys.length).filter(i => !quiet.has(keys[i]))
  const take = Math.min(due.length, Math.max(budget.left, 0))
  const matches: RuleMatch[] = []
  const visited: string[] = keys.filter(key => quiet.has(key))
  let failed = 0
  let firstError: unknown = null
  let firstFailedKey = ''
  for (let i = 0; i < take; i++) {
    const key = keys[due[i]]
    budget.left--
    counters.sourceFetches++
    // One group's source failing must not abort the tick for every other group.
    // A failed group is left out of `visited`, so — exactly like a deferred one —
    // it holds the kind's cursor at its last successful read (the window clamp
    // bounds how long) while the groups that did read deliver now.
    try {
      matches.push(...await run(groups.get(key)!))
      visited.push(key)
    } catch (err) {
      failed++
      if (firstError == null) { firstError = err; firstFailedKey = key }
    }
  }
  if (failed) {
    counters.failedGroups += failed
    counters.errors += failed
    markLaneFailed(kind)
    // The group key is a watched target — rule parameters are private — so only
    // a short digest of it is logged, and of the error only its class and code:
    // its message can quote the query, and the query carries the target.
    console.error(`[notifications] ${kind}: ${failed} of ${take} source groups failed this tick and stay unvisited (first group #${groupDigest(kind, firstFailedKey)}): ${describeError(firstError)}`)
  }
  if (take) rotation.set(kind, (due[take - 1] + 1) % keys.length)
  counters.deferredGroups += due.length - take
  counters.quietGroups += quiet.size
  return { matches, groups: { all: keys, visited } }
}

// The page when it certainly holds every row of the window, otherwise null.
async function wholeActivityPage(fetch: (limit: number) => Promise<ActivityRow[]>, window: BlockWindow): Promise<ActivityRow[] | null> {
  try {
    for (const limit of [ACTIVITY_PAGE, ACTIVITY_PAGE_WIDE]) {
      const rows = await fetch(limit)
      if (!pageMissedRows(rows, window, limit)) return rows
    }
  } catch { /* each group asks for itself, and a failure there is counted */ }
  return null
}

// One page, widened once if it turns out to start above the cursor. A page that
// is STILL saturated after the wide fetch delivers what it has and counts the
// truncation rather than paging deeper: the feed is not a backlog queue, and an
// unbounded catch-up is exactly what the window clamp exists to prevent.
async function fetchActivityPage(
  fetch: (limit: number) => Promise<ActivityRow[] | null>,
  window: BlockWindow,
): Promise<ActivityRow[]> {
  let rows = (await fetch(ACTIVITY_PAGE)) ?? []
  if (pageMissedRows(rows, window, ACTIVITY_PAGE)) {
    rows = (await fetch(ACTIVITY_PAGE_WIDE)) ?? []
    if (pageMissedRows(rows, window, ACTIVITY_PAGE_WIDE)) counters.truncatedPages++
  }
  return rows
}

export const REFERENDUM_PHASE_BY_EVENT: Record<string, ReferendumPhase> = {
  'Referenda.Submitted': 'submitted',
  'Referenda.DecisionStarted': 'deciding',
  'Referenda.ConfirmStarted': 'confirming',
  'Referenda.ConfirmAborted': 'confirm-aborted',
  'Referenda.Confirmed': 'confirmed',
  'Referenda.Rejected': 'rejected',
  'Referenda.Cancelled': 'cancelled',
  'Referenda.TimedOut': 'timed-out',
  'Referenda.Killed': 'killed',
}

// The events the referendum lane's two sources are filled from.
const REFERENDUM_EVENT_NAMES = [...Object.keys(REFERENDUM_PHASE_BY_EVENT), 'Scheduler.Dispatched', 'Scheduler.CallUnavailable']

// OpenGov lifecycle events in the window, from the referendum-first projection
// `referendum_lifecycle_events` (the same source the referendum pages read).
// It holds only lifecycle rows — a few per referendum — so a block-window scan
// over it is a few thousand rows rather than the raw_events table.
async function queryWindowReferenda(window: BlockWindow): Promise<ReferendumEventRow[]> {
  if (!client) return []
  const res = await client.query({
    query: `SELECT ref_index, block_height, event_index, event_name
            FROM price_data.referendum_lifecycle_events
            WHERE pallet = 'opengov' AND block_height > {from:UInt32} AND block_height <= {to:UInt32}
            ORDER BY block_height, event_index`,
    query_params: { from: window.from, to: window.to },
    format: 'JSONEachRow',
  })
  const out: ReferendumEventRow[] = []
  for (const r of await res.json<{ ref_index: number; block_height: number; event_index: number; event_name: string }>()) {
    const phase = REFERENDUM_PHASE_BY_EVENT[r.event_name]
    if (!phase) continue
    out.push({
      blockHeight: Number(r.block_height), eventIndex: Number(r.event_index),
      index: Number(r.ref_index), phase,
    })
  }
  return out
}

// Enactments are Scheduler events that name their TASK, never their referendum
// — the task id is a one-way hash — so the lane runs the hash the other way:
// every known referendum index's enactment task id, grown as the chain mints
// new indexes, matched against the window's named dispatches. ~400 blake2
// hashes once, then a Map hit per dispatch.
const enactmentTaskIndex = new Map<string, number>()
let enactmentTasksBuiltTo = -1
function enactmentIndexFor(taskId: string, maxIndex: number): number | undefined {
  for (let i = enactmentTasksBuiltTo + 1; i <= maxIndex; i++) enactmentTaskIndex.set(referendumEnactmentTaskId(i), i)
  enactmentTasksBuiltTo = Math.max(enactmentTasksBuiltTo, maxIndex)
  return enactmentTaskIndex.get(taskId)
}

// The window's enactments as 'executed' phase rows. The dispatches table is
// small (one row per named scheduler dispatch), and most windows have none.
async function queryWindowEnactments(window: BlockWindow): Promise<ReferendumEventRow[]> {
  if (!client) return []
  const res = await client.query({
    query: `SELECT task_id, block_height, event_index, event_name, args_json
            FROM price_data.scheduler_named_dispatches
            WHERE block_height > {from:UInt32} AND block_height <= {to:UInt32}
            ORDER BY block_height, event_index`,
    query_params: { from: window.from, to: window.to },
    format: 'JSONEachRow',
  })
  const dispatches = await res.json<{ task_id: string; block_height: number; event_index: number; event_name: string; args_json: string }>()
  if (!dispatches.length) return []
  const maxRes = await client.query({
    query: `SELECT max(ref_index) AS ref_index FROM price_data.referendum_lifecycle_events WHERE pallet = 'opengov'`,
    format: 'JSONEachRow',
  })
  const maxIndex = (await maxRes.json<{ ref_index: number }>()).reduce((m, r) => Math.max(m, Number(r.ref_index)), -1)
  const out: ReferendumEventRow[] = []
  for (const d of dispatches) {
    const index = enactmentIndexFor(d.task_id, maxIndex)
    // Named dispatches that are not referendum enactments (other scheduled
    // tasks) simply do not resolve to an index.
    if (index == null) continue
    out.push({
      blockHeight: Number(d.block_height), eventIndex: Number(d.event_index),
      index, phase: 'executed',
      outcome: enactmentOutcomeFrom(d.event_name, d.args_json),
    })
  }
  return out
}

async function referendumMatches(rules: NotificationRule[], window: BlockWindow): Promise<{ matches: RuleMatch[]; commit?: () => void }> {
  // Two independent reads of the same window, so they go out together.
  const [lifecycle, enactments] = await Promise.all([queryWindowReferenda(window), queryWindowEnactments(window)])
  const rows = [...lifecycle, ...enactments]
  // Titles are off-chain (SubSquare) and already in memory; a referendum the
  // refresher has not seen yet simply renders without one — except at SUBMITTED,
  // where the title is the whole message (see resolveSubmittedMatches).
  const titleFor = (index: number) => referendumTitleFor('opengov', index)
  const matches = rows.length ? evaluateReferendum(rows, rules, window, titleFor) : []
  const resolved = resolveSubmittedMatches(parkedSubmissions(), matches, rows, rules, titleFor, Date.now())
  if (!resolved.changed) return { matches: resolved.matches }
  return {
    matches: resolved.matches,
    commit: () => {
      parked = resolved.pending
      parkedDirty = true
    },
  }
}

/* ============ parked submitted-phase notifications ============ */

// One submission held back for want of a title. Keyed by referendum index, so a
// second Submitted for the same index (there is none) could not duplicate it.
export interface ParkedSubmission {
  blockHeight: number
  eventIndex: number
  /** Wall clock at parking, for the expiry below. */
  parkedAt: number
}
// One state row holds the whole map: it is a handful of entries at most (Hydration
// submits a referendum every few days) and it is read and rewritten as a unit.
const PARKED_SUBMISSIONS_KEY = 'referendum:pending-submitted'
// How long a submission waits for a title. Past it the alert is dropped rather
// than delivered: two weeks after the fact, "a referendum was submitted" is not
// news, and a referendum still without a SubSquare post by then has none coming.
const PARKED_SUBMISSION_TTL_MS = 14 * 24 * 60 * 60 * 1000

let parked: Map<number, ParkedSubmission> | null = null
let parkedDirty = false

export function parseParkedSubmissions(raw: string | null): Map<number, ParkedSubmission> {
  const out = new Map<number, ParkedSubmission>()
  if (!raw) return out
  try {
    const parsedRaw: unknown = JSON.parse(raw)
    const parsed = parsedRaw && typeof parsedRaw === 'object' ? parsedRaw as Record<string, Partial<ParkedSubmission>> : {}
    for (const [key, value] of Object.entries(parsed)) {
      const index = Number(key)
      if (!Number.isInteger(index) || !value) continue
      const blockHeight = Number(value.blockHeight)
      const eventIndex = Number(value.eventIndex)
      const parkedAt = Number(value.parkedAt)
      if (!Number.isFinite(blockHeight) || !Number.isFinite(eventIndex) || !Number.isFinite(parkedAt)) continue
      out.set(index, { blockHeight, eventIndex, parkedAt })
    }
  } catch { /* an unreadable row parks nothing rather than throwing the lane */ }
  return out
}

export function serializeParkedSubmissions(map: ReadonlyMap<number, ParkedSubmission>): string {
  return JSON.stringify(Object.fromEntries([...map].map(([index, entry]) => [String(index), entry])))
}

// Loaded lazily from the state row, so a restart resumes whatever was held.
function parkedSubmissions(): Map<number, ParkedSubmission> {
  if (!parked) parked = parseParkedSubmissions(getNotificationState(PARKED_SUBMISSIONS_KEY))
  return parked
}

/** What is currently held back, for tests and diagnostics. */
export function evaluatorParkedSubmissions(): Record<number, ParkedSubmission> {
  return Object.fromEntries(parkedSubmissions())
}

// The submitted-phase gate.
//
// "Referendum #412 submitted" with no title says nothing the headline did not
// already say, and a submission is the one phase where that is the WHOLE message —
// the later phases at least report an outcome. So a submitted match whose title is
// still the platform's placeholder is HELD rather than delivered, and re-checked
// every tick. It leaves the map when:
//   * a real title arrives — the notification is built and delivered then, under
//     the same `${index}:submitted` dedup identity it would have had, so a rule
//     that somehow already received it is not told twice;
//   * the referendum's DecisionStarted enters the window — the phase a rule is
//     actually watching wins, and a rule subscribed to BOTH is told once;
//   * it has waited 14 days, after which it is dropped silently.
//
// Rules are re-matched at RESOLUTION time, not at parking time: the map holds the
// event, not a list of recipients, so a rule written while a submission was parked
// is served by it and a deleted one simply no longer matches.
export function resolveSubmittedMatches(
  pending: ReadonlyMap<number, ParkedSubmission>,
  matches: readonly RuleMatch[],
  windowRows: readonly ReferendumEventRow[],
  rules: readonly NotificationRule[],
  titleFor: (index: number) => string | null,
  nowMs: number,
): { matches: RuleMatch[]; pending: Map<number, ParkedSubmission>; changed: boolean } {
  const next = new Map(pending)
  let changed = false
  const kept: RuleMatch[] = []
  for (const match of matches) {
    const row = submittedRowOf(match)
    if (!row || !isGenericReferendumTitle(titleOf(match))) { kept.push(match); continue }
    if (next.has(row.index)) continue
    next.set(row.index, { blockHeight: row.blockHeight, eventIndex: row.eventIndex, parkedAt: nowMs })
    changed = true
  }
  // A referendum entering its decision period is the deadline: the submission is
  // now old news, so whatever title exists is the one it goes out with.
  const decided = new Set(windowRows.filter(r => r.phase === 'deciding').map(r => r.index))
  const decidingDelivered = new Set(kept
    .filter(m => m.payload.lane === 'referendum' && m.payload.row.phase === 'deciding')
    .map(m => `${m.ruleId}:${(m.payload as { row: ReferendumEventRow }).row.index}`))
  for (const [index, entry] of next) {
    const title = titleFor(index)
    const forced = decided.has(index)
    if (isGenericReferendumTitle(title) && !forced) {
      if (nowMs - entry.parkedAt >= PARKED_SUBMISSION_TTL_MS) { next.delete(index); changed = true }
      continue
    }
    const row: ReferendumEventRow = {
      blockHeight: entry.blockHeight, eventIndex: entry.eventIndex, index, phase: 'submitted',
    }
    // Its own one-block window: the row sits below the lane's current window by
    // construction, and the matcher's job here is the rule's filters, not recency.
    const released = evaluateReferendum([row], rules, { from: row.blockHeight - 1, to: row.blockHeight }, () => title)
    for (const match of released) {
      if (forced && decidingDelivered.has(`${match.ruleId}:${index}`)) continue
      kept.push(match)
    }
    next.delete(index)
    changed = true
  }
  return { matches: kept, pending: next, changed }
}

const titleOf = (match: RuleMatch): string | null =>
  (match.payload.lane === 'referendum' ? match.payload.title : null)

const submittedRowOf = (match: RuleMatch): ReferendumEventRow | null =>
  match.payload.lane === 'referendum' && match.payload.row.phase === 'submitted' ? match.payload.row : null

const TC_MOTION_PHASE_BY_EVENT: Record<string, TcMotionPhase> = {
  'TechnicalCommittee.Proposed': 'proposed',
  'TechnicalCommittee.Voted': 'voted',
  'TechnicalCommittee.Approved': 'approved',
  'TechnicalCommittee.Disapproved': 'disapproved',
  // One act, two events: the collective dispatches an approved motion, and a
  // single member dispatches one that needed only their own vote.
  'TechnicalCommittee.Executed': 'executed',
  'TechnicalCommittee.MemberExecuted': 'executed',
  'TechnicalCommittee.Closed': 'closed',
}
const TC_MOTION_EVENT_NAMES = Object.keys(TC_MOTION_PHASE_BY_EVENT)

const argsOf = (argsJson: string): Record<string, unknown> => {
  try {
    const parsed = JSON.parse(argsJson || '{}') as unknown
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
  } catch { return {} }
}
const argNumber = (args: Record<string, unknown>, key: string): number | null => {
  const value = args[key]
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
  return Number.isFinite(n) ? n : null
}

// The DCA-start half of the large-trade lane: value each new schedule at
// event-time prices and hand it to the pure matcher. Prices come from the shared
// map the rest of the loop already uses; a schedule whose asset has no price
// values at 0 and simply does not clear any floor.
async function dcaStartMatches(rules: NotificationRule[], window: BlockWindow): Promise<RuleMatch[]> {
  const enabled = rules.filter(r => (r.params as RuleParams['large-trade']).dcaStart !== false)
  if (!enabled.length) return []
  // Two sources, one shape: the old pallet's schedules and runtime 443's DCA
  // intents. Both are standing orders and both are judged on the same hourly notional.
  const [schedules, intents] = await Promise.all([queryWindowDcaSchedules(window), queryWindowDcaIntents(window)])
  const rows = [...schedules, ...intents]
  if (!rows.length) return []
  const prices = await ensurePrices()
  const valueUsd = (assetId: number, raw: string): number | null => {
    const price = prices.get(assetId)?.price
    if (price == null) return null
    const human = humanAmount(raw, assetDescriptor(assetId).decimals)
    return human == null ? null : human * price
  }
  return evaluateDcaStart(rows, enabled, window, valueUsd, await paraBlockMsForEvaluator())
}

// The measured parachain slot, so a schedule's rate is not computed against a
// nominal 6s while the chain runs at its measured ~2s pace. Cached for a minute:
// it moves with runtime upgrades, not between ticks.
let blockMsCache: { ms: number; at: number } | null = null
async function paraBlockMsForEvaluator(): Promise<number> {
  if (blockMsCache && Date.now() - blockMsCache.at < 60_000) return blockMsCache.ms
  let ms = NOMINAL_PARA_BLOCK_MS
  try {
    if (client) {
      const res = await client.query({ query: avgBlockMsSql(), format: 'JSONEachRow' })
      const row = (await res.json<{ ms: number | string | null }>())[0]
      ms = clampBlockMs(Number(row?.ms))
    }
  } catch { ms = NOMINAL_PARA_BLOCK_MS }
  blockMsCache = { ms, at: Date.now() }
  return ms
}

// The newest block whose ROWS are actually visible, as opposed to the newest the
// ingestion state claims. Every block produces events and the activity views are
// filled by the same insert that fills raw_events, so this is a completeness
// watermark for every feed-backed lane — and unlike a source-specific max (the
// newest block that happened to hold a swap) it advances on every block, so a
// quiet stretch never strands the cursor behind the 600-block clamp.
async function visibleSourceHead(): Promise<number | null> {
  if (!client) return null
  try {
    const res = await client.query({
      query: 'SELECT max(block_height) AS head FROM price_data.raw_events',
      format: 'JSONEachRow',
    })
    const head = Number((await res.json<{ head: number | string | null }>())[0]?.head ?? 0)
    return Number.isFinite(head) && head > 0 ? head : null
  } catch { return null }
}

// DCA schedules created in the window, from the schedule-first projection (a few
// rows per schedule, so a block-window scan is cheap). `total_amount` '0' is an
// unbounded schedule and is carried through verbatim for the matcher to read.
async function queryWindowDcaSchedules(window: BlockWindow): Promise<DcaScheduleRow[]> {
  if (!client) return []
  const res = await client.query({
    query: `SELECT id, block_height, who, asset_in, asset_out, direction, amount_per, total_amount, period
            FROM price_data.dca_schedules
            WHERE block_height > {from:UInt32} AND block_height <= {to:UInt32}
            ORDER BY block_height DESC
            LIMIT {cap:UInt32}`,
    query_params: { from: window.from, to: window.to, cap: RAW_WINDOW_CAP },
    format: 'JSONEachRow',
  })
  const rows = await res.json<{
    id: number | string; block_height: number; who: string; asset_in: number; asset_out: number
    direction: string; amount_per: string; total_amount: string; period: number
  }>()
  if (rows.length >= RAW_WINDOW_CAP) counters.truncatedPages++
  return rows.map(r => ({
    id: Number(r.id), blockHeight: r.block_height, who: r.who,
    assetIn: r.asset_in, assetOut: r.asset_out, direction: r.direction,
    amountPer: String(r.amount_per), totalAmount: String(r.total_amount), periodBlocks: r.period,
  }))
}

// A DCA intent placed in the window, in the schedule shape the matcher and the
// renderer already read. The intent fixes what each trade SELLS (`amountIn`) and
// budgets in that same asset, which is exactly the old Sell schedule's shape; a
// rolling intent (no budget) is '0' as an unbounded schedule is on chain. `id` is the
// short seq handle for display; `intentId` is the identity and the link.
export type RawDcaIntentOrderRow = {
  intent_id: string; seq: string | number; owner: string; asset_in: number; asset_out: number
  amount_in: string; budget: string; period: number; block_height: number
}
export function dcaIntentScheduleRow(r: RawDcaIntentOrderRow): DcaScheduleRow {
  return {
    id: Number(r.seq), intentId: String(r.intent_id), blockHeight: Number(r.block_height), who: r.owner,
    assetIn: Number(r.asset_in), assetOut: Number(r.asset_out), direction: 'Sell',
    amountPer: String(r.amount_in), totalAmount: /^\d+$/.test(r.budget ?? '') ? r.budget : '0', periodBlocks: Number(r.period),
  }
}

// DCA intents placed in the window. intent_orders is keyed by id, so this walks
// the table — one row per order ever placed, replay-deduplicated by FINAL; small
// today, a watch item as intents replace the old schedules.
async function queryWindowDcaIntents(window: BlockWindow): Promise<DcaScheduleRow[]> {
  if (!client) return []
  const res = await client.query({
    query: `SELECT toString(intent_id) AS intent_id, seq, owner, asset_in, asset_out, amount_in, budget, period, block_height
            FROM price_data.intent_orders FINAL
            WHERE kind = 'dca' AND block_height > {from:UInt32} AND block_height <= {to:UInt32}
            ORDER BY block_height DESC
            LIMIT {cap:UInt32}`,
    query_params: { from: window.from, to: window.to, cap: RAW_WINDOW_CAP },
    format: 'JSONEachRow',
  })
  const rows = await res.json<RawDcaIntentOrderRow>()
  if (rows.length >= RAW_WINDOW_CAP) counters.truncatedPages++
  return rows.map(dcaIntentScheduleRow)
}

// Technical Committee motion events in the window, straight off raw_events. The
// committee has emitted a few thousand events in the chain's whole history, and
// the event-name set index makes a 600-block window a near-empty scan — so this
// needs no projection of its own, unlike the referendum lane's.
async function queryWindowTcMotions(window: BlockWindow): Promise<TcMotionEventRow[]> {
  if (!client) return []
  const res = await client.query({
    query: `SELECT block_height, event_index, extrinsic_index, event_name, args_json
            FROM price_data.raw_events
            WHERE block_height > {from:UInt32} AND block_height <= {to:UInt32}
              AND event_name IN {names:Array(String)}
            ORDER BY block_height DESC, event_index DESC
            LIMIT {cap:UInt32}`,
    query_params: { from: window.from, to: window.to, names: TC_MOTION_EVENT_NAMES, cap: RAW_WINDOW_CAP },
    format: 'JSONEachRow',
  })
  const rows = await res.json<{ block_height: number; event_index: number; extrinsic_index: number | null; event_name: string; args_json: string }>()
  if (rows.length >= RAW_WINDOW_CAP) counters.truncatedPages++
  const out: TcMotionEventRow[] = []
  for (const r of rows) {
    const phase = TC_MOTION_PHASE_BY_EVENT[r.event_name]
    if (!phase) continue
    const args = argsOf(r.args_json)
    const account = typeof args.account === 'string' ? args.account : null
    const hash = typeof args.proposalHash === 'string' ? args.proposalHash : ''
    if (!hash) continue
    const result = args.result as { __kind?: unknown } | undefined
    out.push({
      blockHeight: Number(r.block_height), eventIndex: Number(r.event_index),
      extrinsicIndex: r.extrinsic_index == null ? null : Number(r.extrinsic_index),
      phase, proposalHash: hash,
      actor: account ? accountRef(account) : null,
      aye: phase === 'voted' && typeof args.voted === 'boolean' ? args.voted : null,
      yes: argNumber(args, 'yes'), no: argNumber(args, 'no'),
      threshold: phase === 'proposed' ? argNumber(args, 'threshold') : null,
      ok: result && typeof result.__kind === 'string' ? result.__kind === 'Ok' : null,
    })
  }
  return out.sort(byBlockThen(r => r.eventIndex))
}

const sectionsOf = (rules: NotificationRule[]): string[] =>
  [...new Set(rules.map(r => (r.params as RuleParams['event']).section.trim().toLowerCase()))]

// Both raw window queries are range scans over the tables' own primary key
// (`block_height` first), narrowed to the rules' pallets in SQL so only the
// candidate rows are decompressed. The window is at most 600 blocks.
//
// They read NEWEST first and are re-sorted into chain order in memory: the cap
// has to truncate the oldest end of an over-full window, because the newest rows
// are the ones somebody is waiting to be told about — an ascending LIMIT would
// have delivered the start of the window and dropped the present.
const byBlockThen = <T extends { blockHeight: number }>(indexOf: (row: T) => number) =>
  (a: T, b: T) => a.blockHeight - b.blockHeight || indexOf(a) - indexOf(b)

async function queryWindowEvents(rules: NotificationRule[], window: BlockWindow): Promise<ChainEventRow[]> {
  if (!client) return []
  const res = await client.query({
    query: `SELECT block_height, event_index, extrinsic_index, event_name
            FROM price_data.raw_events
            WHERE block_height > {from:UInt32} AND block_height <= {to:UInt32}
              AND lower(splitByChar('.', event_name)[1]) IN {sections:Array(String)}
            ORDER BY block_height DESC, event_index DESC
            LIMIT {cap:UInt32}`,
    query_params: { from: window.from, to: window.to, sections: sectionsOf(rules), cap: RAW_WINDOW_CAP },
    format: 'JSONEachRow',
  })
  const rows = await res.json<{ block_height: number; event_index: number; extrinsic_index: number | null; event_name: string }>()
  if (rows.length >= RAW_WINDOW_CAP) counters.truncatedPages++
  return rows.map(r => ({
    blockHeight: Number(r.block_height), eventIndex: Number(r.event_index),
    extrinsicIndex: r.extrinsic_index == null ? null : Number(r.extrinsic_index), name: r.event_name,
  })).sort(byBlockThen(r => r.eventIndex))
}

async function queryWindowExtrinsics(rules: NotificationRule[], window: BlockWindow): Promise<ChainExtrinsicRow[]> {
  if (!client) return []
  const res = await client.query({
    query: `SELECT block_height, extrinsic_index, call_name, success, coalesce(signer, effective_signer) AS signer
            FROM price_data.raw_extrinsics
            WHERE block_height > {from:UInt32} AND block_height <= {to:UInt32}
              AND lower(splitByChar('.', call_name)[1]) IN {sections:Array(String)}
            ORDER BY block_height DESC, extrinsic_index DESC
            LIMIT {cap:UInt32}`,
    query_params: { from: window.from, to: window.to, sections: sectionsOf(rules), cap: RAW_WINDOW_CAP },
    format: 'JSONEachRow',
  })
  const rows = await res.json<{ block_height: number; extrinsic_index: number; call_name: string; success: number; signer: string | null }>()
  if (rows.length >= RAW_WINDOW_CAP) counters.truncatedPages++
  return rows.map(r => ({
    blockHeight: Number(r.block_height), extrinsicIndex: Number(r.extrinsic_index),
    callName: r.call_name, success: Number(r.success) === 1,
    signer: r.signer ? accountRef(r.signer) : null,
  })).sort(byBlockThen(r => r.extrinsicIndex))
}

/* ============ snapshot lane ============ */

/**
 * Which halves of the snapshot lane this tick runs.
 *
 * The value triggers keep the fixed rhythm: a price and a health factor move
 * continuously, so there is no event to react to and every 30 s
 * (SNAPSHOT_EVERY_TICKS) is the resolution they were sized for.
 *
 * The security half is different — its source publishes in steps, and the step
 * is observable for free (an in-memory counter on the Wormhole monitor). So it
 * also runs on ANY tick where the monitor published a new snapshot, which takes
 * a confirmed backing shortfall from "up to 30s behind its snapshot" to "one
 * tick behind it". The rhythm stays as the floor for everything a generation
 * bump does not cover.
 */
// An edge-triggered kind fires on a CROSSING of a value as it stands now, so it
// holds no cursor and has no window to re-read: once a rule is disarmed, the
// crossing is gone. Writing that disarm before the inbox write therefore loses
// the alert for good if the write fails, where a row lane simply retries its
// window. So these writes are buffered and applied through the tick's commit
// hook, after dispatch has durably stored the matches — the same ordering
// `LaneOutcome.commit` gives the row lanes.
//
// A kind that throws has its own buffered writes dropped, so a half-evaluated
// rule cannot disarm against a reading it never finished acting on.
let pendingArmWrites: { key: string; value: string }[] = []
// In-memory state under the same rule as the arm writes: a lane's memory of what
// it has already announced is a disarm too, so keeping it before the inbox write
// lands loses the alert exactly the same way (the Wormhole queue memo).
let pendingStateCommits: (() => void)[] = []

function armWrite(key: string, value: string): void {
  pendingArmWrites.push({ key, value })
}

/** In-memory state to apply on the same commit the arm writes ride. */
function commitAfterDispatch(apply: () => void): void {
  pendingStateCommits.push(apply)
}

async function runSnapshotLane(run: { values: boolean; security: boolean }): Promise<{ matches: RuleMatch[]; commit: () => Promise<void> }> {
  const matches: RuleMatch[] = []
  pendingArmWrites = []
  pendingStateCommits = []
  const kindGuard = (what: string, fn: () => Promise<RuleMatch[]>) => guard(what, async () => {
    const writesBefore = pendingArmWrites.length
    const commitsBefore = pendingStateCommits.length
    try { matches.push(...await fn()) } catch (err) {
      pendingArmWrites.length = writesBefore
      pendingStateCommits.length = commitsBefore
      throw err
    }
  })
  if (run.values) {
    await kindGuard('price', priceMatches)
    await kindGuard('health-factor', healthFactorMatches)
    await kindGuard('mm-cap', mmCapMatches)
  }
  if (run.security) {
    await kindGuard('safety-state', safetySnapshotMatches)
  }
  const writes = pendingArmWrites
  const applies = pendingStateCommits
  pendingArmWrites = []
  pendingStateCommits = []
  return {
    matches,
    // One insert for the whole tick's arm state: a rule per row cost a round
    // trip each, on every tick.
    commit: async () => {
      await setNotificationStates(writes)
      for (const apply of applies) apply()
    },
  }
}

function loadArmStates(rules: readonly NotificationRule[]): Map<string, ArmState> {
  const prev = new Map<string, ArmState>()
  for (const rule of rules) {
    const state = parseArmState(getNotificationState(armStateKey(rule.ruleId)))
    if (state) prev.set(rule.ruleId, state)
  }
  return prev
}

function persistArmStates(next: ReadonlyMap<string, ArmState>): void {
  for (const [ruleId, state] of next) armWrite(armStateKey(ruleId), JSON.stringify(state))
}

async function priceMatches(): Promise<RuleMatch[]> {
  const rules = activeRulesByKind('price')
  if (!rules.length) return []
  const prices = await ensurePrices()
  const inputs = rules.map(rule => {
    const p = rule.params as RuleParams['price']
    const price = prices.get(p.assetId)?.price
    return { ruleId: rule.ruleId, direction: p.direction, threshold: p.price, value: price != null && price > 0 ? price : null }
  })
  const { fired, next } = evaluateThreshold(inputs, loadArmStates(rules))
  persistArmStates(next)
  const byId = new Map(rules.map(r => [r.ruleId, r]))
  return fired.map(f => {
    const rule = byId.get(f.ruleId)!
    const p = rule.params as RuleParams['price']
    return {
      ruleId: rule.ruleId, accountId: rule.accountId, kind: rule.kind,
      identity: `crossing:${f.direction}:${f.epoch}`, blockHeight: 0,
      payload: { lane: 'price', assetId: p.assetId, direction: f.direction, threshold: f.threshold, value: f.value } as MatchPayload,
    }
  })
}

// Health-factor reads one tick may have in flight at once. The tick is shared
// with every other kind, so this is deliberately small: enough to hide the round
// trips, not enough to turn a tag rule into a fan-out.
const HEALTH_FACTOR_CONCURRENCY = 8

/** `Promise.all` under a ceiling on how many run at once. Results keep input order. */
async function mapBounded<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++
      out[i] = await run(items[i])
    }
  }
  const workers = Math.max(1, Math.min(limit, items.length))
  await Promise.all(Array.from({ length: workers }, worker))
  return out
}

async function healthFactorMatches(): Promise<RuleMatch[]> {
  const rules = activeRulesByKind('health-factor')
  if (!rules.length) return []

  // Each rule's watched addresses: its one address, or the target tag's current
  // members (resolved live, so the membership follows the tag). A tag is capped:
  // every member costs a health-factor read per tick, and a rule on a 1,000
  // account tag would spend the whole tick budget on one subscriber. The cap
  // takes the tag's own member order. Every address is read in the rule's own
  // market — the markets are isolated, and a rule watches exactly one of them.
  const MAX_TAG_MEMBERS = 50
  const named = new Map<string, string[]>(rules.map(rule => {
    const p = rule.params as RuleParams['health-factor']
    return [rule.ruleId, p.target.kind === 'address'
      ? [p.target.address]
      : (resolveActivityTarget(rule.accountId, p.target)?.members ?? []).slice(0, MAX_TAG_MEMBERS)]
  }))
  // Beside each address, the Looper positions it holds: every one is a loan of its own, read
  // at its contract and told of by its number. Capped like the members, and past the cap a
  // rule watches the ones opened last.
  const MAX_LOOPERS = 200
  const held = await heldLoopersByAddress([...named.values()].flat()).catch((): Awaited<ReturnType<typeof heldLoopersByAddress>> => new Map())
  const looperOf = new Map<string, { id: string; owner: string }>()
  const watched = new Map<string, { market: string; addresses: string[] }>()
  for (const rule of rules) {
    const own = named.get(rule.ruleId)!
    const loopers = own.flatMap(owner => (held.get(owner) ?? []).map(h => ({ ...h, owner }))).sort((a, b) => b.from - a.from).slice(0, MAX_LOOPERS)
    for (const h of loopers) looperOf.set(h.contract, { id: h.id, owner: h.owner })
    watched.set(rule.ruleId, {
      market: (rule.params as RuleParams['health-factor']).market,
      addresses: [...new Set([...own, ...loopers.map(h => h.contract)])],
    })
  }
  // While a position builds up, its health factor falls to the level its owner chose. That is
  // the opening, not a warning: it is watched from the first level it settles at.
  const building = new Set(client && looperOf.size
    ? [...await looperStates(client, [...looperOf.keys()]).catch(() => new Map<string, LooperState>())].filter(([, state]) => state.status === 'building').map(([contract]) => contract)
    : [])

  // One lookup per (market, address): several rules on one position (a warning
  // threshold and a panic threshold), or one address in several watched tags,
  // still read the same number once.
  const positionKey = (market: string, address: string) => `${market}:${address}`
  const positions: { key: string; market: string; address: string }[] = []
  const seenPosition = new Set<string>()
  for (const { market, addresses } of watched.values()) {
    for (const address of addresses) {
      const key = positionKey(market, address)
      if (seenPosition.has(key)) continue
      seenPosition.add(key)
      positions.push({ key, market, address })
    }
  }
  // The de-duplication above already proves the reads are independent, so they
  // run a few at a time rather than one after another: a single tag rule is
  // capped at MAX_TAG_MEMBERS, and 50 sequential round trips do not fit a tick.
  // Unreadable is NOT zero: an address with no position in this market, or a
  // position whose health factor cannot be read, must never look like an
  // imminent liquidation.
  const readings = await mapBounded(positions, HEALTH_FACTOR_CONCURRENCY,
    async p => (building.has(p.address) ? null : getMarketHealthFactor(p.address, p.market).catch(() => null)))
  const byPosition = new Map<string, number | null>(positions.map((p, i) => [p.key, readings[i]]))

  // Arm state is PER (rule, member) — one member crossing must not disarm the
  // rule for the others — but persisted as one row per rule (the same
  // armStateKey the store deletes with the rule): an address rule keeps the
  // legacy plain ArmState shape while its own loan is the only one with a state, and any
  // other bundles `{ members: { addr: state } }`.
  const MEMBER_KEY_SEP = '\n'
  const prev = new Map<string, ArmState>()
  for (const rule of rules) {
    const raw = getNotificationState(armStateKey(rule.ruleId))
    const single = parseArmState(raw)
    const own = named.get(rule.ruleId) ?? []
    if (single && own.length === 1) { prev.set(`${rule.ruleId}${MEMBER_KEY_SEP}${own[0]}`, single); continue }
    const bundled = parseMemberArmStates(raw)
    if (bundled) for (const [addr, state] of bundled) prev.set(`${rule.ruleId}${MEMBER_KEY_SEP}${addr}`, state)
  }

  const inputs: ThresholdInput[] = rules.flatMap(rule => {
    const { threshold } = rule.params as RuleParams['health-factor']
    const { market, addresses } = watched.get(rule.ruleId)!
    return addresses.map(address => ({
      ruleId: `${rule.ruleId}${MEMBER_KEY_SEP}${address}`,
      direction: 'below' as const, threshold,
      value: byPosition.get(positionKey(market, address)) ?? null,
    }))
  })
  const { fired, next } = evaluateThreshold(inputs, prev)

  // Group the changed member states back into their rule's one row. The row is
  // rewritten whole, so unchanged members must ride along or they would reset.
  const changedRules = new Set([...next.keys()].map(key => key.split(MEMBER_KEY_SEP)[0]))
  for (const ruleId of changedRules) {
    const addresses = watched.get(ruleId)?.addresses ?? []
    const states = new Map<string, ArmState>()
    for (const address of addresses) {
      const key = `${ruleId}${MEMBER_KEY_SEP}${address}`
      const state = next.get(key) ?? prev.get(key)
      if (state) states.set(address, state)
    }
    const rule = rules.find(r => r.ruleId === ruleId)
    const isSingleAddress = rule && (rule.params as RuleParams['health-factor']).target.kind === 'address'
    const ownState = states.get(addresses[0])
    const value = isSingleAddress && states.size === 1 && ownState
      ? JSON.stringify(ownState)
      : JSON.stringify({ members: Object.fromEntries(states) })
    armWrite(armStateKey(ruleId), value)
  }

  const byId = new Map(rules.map(r => [r.ruleId, r]))
  return fired.map(f => {
    const sep = f.ruleId.indexOf(MEMBER_KEY_SEP)
    const ruleId = f.ruleId.slice(0, sep)
    const address = f.ruleId.slice(sep + 1)
    const rule = byId.get(ruleId)!
    const market = (rule.params as RuleParams['health-factor']).market
    const looper = looperOf.get(address)
    const norm = normalizeAddress(looper?.owner ?? address)
    return {
      ruleId, accountId: rule.accountId, kind: rule.kind,
      // The member is part of the identity: two members of one tag crossing in
      // the same tick are two alerts, not one deduplicated away.
      identity: `below:${address}:${f.epoch}`, blockHeight: 0,
      payload: {
        lane: 'health-factor', address,
        account: norm ? accountRef(norm.accountId) : null,
        threshold: f.threshold, value: f.value,
        market: mmMarketByKey(market)?.label ?? market,
        ...(looper ? { looper: { id: looper.id } } : {}),
      } as MatchPayload,
    }
  })
}

/* ============ money-market caps ============ */

const CAP_SIDES = ['borrow', 'supply'] as const
export type CapSide = typeof CAP_SIDES[number]

// What one side of a reserve holds, against the cap it is held against — and
// whether a cap of exactly 0 is Aave's "no cap" sentinel (a configurator cap)
// or a frozen HOLLAR facilitator bucket.
// A facilitator's borrow side is held against its bucket LEVEL, never its debt
// (see moneyMarketCaps): debt carries interest the bucket never counts, and read
// against it GIGAHDX's HOLLAR stayed "full" through every opening a capacity raise
// made. A side whose level is unknown is not judged (cap null).
export const capSideOf = (reserve: ReserveCapState, side: CapSide): { used: bigint; cap: bigint | null; zeroIsNoCap: boolean } =>
  (side === 'borrow'
    ? { used: reserve.borrowUsed ?? 0n, cap: reserve.borrowUsed == null ? null : reserve.borrowCap, zeroIsNoCap: reserve.borrowCapSource !== 'facilitator' }
    : { used: reserve.supplied, cap: reserve.supplyCap, zeroIsNoCap: true })

/**
 * The cap kind: per rule, every capped side of every reserve in its market (or
 * of its one token), read through `capIsFull`'s hysteresis and flipped by
 * `evaluateStateFlip`. A reserve is CURRENT STATE like a price — the sanctioned
 * exception to window anchoring — and its flips are edge-triggered against a
 * per-rule bundled arm row keyed `${side}\n${reserve}`, so a cap parked over
 * the line pages once, not every 30 seconds.
 *
 * A rule's market is matched to reserves by POOL ADDRESS, the same identity
 * explorerService keys markets on: the indexer's reserve map carries its own
 * market-key strings, and the two env-extended lists agree only by convention.
 *
 * The state is read ONCE per tick for every rule (the shared reader is cached),
 * and an empty model is not "every cap is open": a reserve view with no anchor
 * must neither fire nor record anything.
 */
async function mmCapMatches(): Promise<RuleMatch[]> {
  const rules = activeRulesByKind('mm-cap')
  if (!rules.length || !client) return []
  const reserves = await moneyMarketCapStates(client, assetIdFromMmAddress)
  if (!reserves.length) return []

  const matches: RuleMatch[] = []
  for (const rule of rules) {
    const p = rule.params as RuleParams['mm-cap']
    const market = mmMarketByKey(p.market)
    if (!market) continue
    // A token narrows to its reserve, through every alias the money market
    // files rows under (an aToken to its underlying, GDOT to 2-Pool-GDOT).
    const wanted = p.assetId == null ? null : new Set(mmReserveIdsForAsset(p.assetId))
    const scope = reserves.filter(r => r.poolAddress.toLowerCase() === market.poolProxy
      && (wanted == null || (r.assetId != null && wanted.has(r.assetId))))
    const sides = new Map(scope.flatMap(reserve => CAP_SIDES.map(side => {
      const key = `${side}${STATE_KEY_SEP}${reserve.reserveAddress}`
      return [key, { reserve, side, key, ...capSideOf(reserve, side) }] as const
    })))
    const prev = parseMemberArmStates(getNotificationState(armStateKey(rule.ruleId))) ?? new Map<string, ArmState>()
    const inputs: FlagInput[] = [...sides.values()].map(s => {
      const last = prev.get(s.key)?.lastValue
      return { key: s.key, value: capIsFull(last == null ? null : last === 1, s.used, s.cap, s.zeroIsNoCap) }
    })
    const { fired, next } = evaluateStateFlip(inputs, prev)
    for (const flip of fired) {
      const s = sides.get(flip.key)
      if (!s || s.cap == null) continue
      matches.push(stateMatch(rule, `${s.side}:${s.reserve.reserveAddress}:${flip.value ? 'reached' : 'open'}:${flip.epoch}`, {
        lane: 'mm-cap', market: market.label, side: s.side, full: flip.value,
        assetId: s.reserve.assetId, symbol: s.reserve.symbol, reserveAddress: s.reserve.reserveAddress,
        used: tokenAmount(s.used, s.reserve.decimals), cap: tokenAmount(s.cap, s.reserve.decimals),
      }))
    }
    // The row is rebuilt from the sides that HAVE a state this tick (the same
    // pruning healthFactorMatches does from its watched set): a side whose cap
    // was removed or whose reserve was delisted takes its reading with it, so
    // its return is a first sight — recorded, never fired against a stale value.
    const kept = new Map<string, ArmState>()
    for (const input of inputs) {
      if (input.value == null) continue
      const state = next.get(input.key) ?? prev.get(input.key)
      if (state) kept.set(input.key, state)
    }
    if (next.size || kept.size !== prev.size) {
      armWrite(armStateKey(rule.ruleId), JSON.stringify({ members: Object.fromEntries(kept) }))
    }
  }

  return matches
}

/** The market (by its pool proxy) and token scope one cap rule watches. */
export function capRuleScope(p: RuleParams['mm-cap']): { poolProxy: string; label: string; wanted: Set<number> | null } | null {
  const market = mmMarketByKey(p.market)
  if (!market) return null
  return { poolProxy: market.poolProxy, label: market.label, wanted: p.assetId == null ? null : new Set(mmReserveIdsForAsset(p.assetId)) }
}

/**
 * Cap CHANGES as rows: every change in the window on a reserve of the rule's
 * market (and token), identified by the event that made it — so a replay, an
 * overlapping re-read or a restart delivers nothing twice, and a backfill below
 * the cursor delivers nothing at all.
 */
export function evaluateCapChanges(
  changes: readonly CapChange[], reserves: readonly ReserveCapState[], rules: readonly NotificationRule[], window: BlockWindow,
): RuleMatch[] {
  const byKey = new Map(reserves.map(r => [`${r.poolAddress}:${r.reserveAddress}`, r]))
  const matches: RuleMatch[] = []
  for (const rule of rules) {
    if (rule.muted) continue
    const scope = capRuleScope(rule.params as RuleParams['mm-cap'])
    if (!scope) continue
    for (const change of changes) {
      if (!inWindow(change.blockHeight, window) || change.poolAddress.toLowerCase() !== scope.poolProxy) continue
      const reserve = byKey.get(`${change.poolAddress}:${change.reserveAddress}`)
      if (!reserve) continue
      if (scope.wanted && (reserve.assetId == null || !scope.wanted.has(reserve.assetId))) continue
      const whole = (raw: bigint | null) => (raw == null ? null : tokenAmount(raw, reserve.decimals))
      const free = change.to != null && change.usedAfter != null ? whole(change.to > change.usedAfter ? change.to - change.usedAfter : 0n) : null
      matches.push({
        ruleId: rule.ruleId, accountId: rule.accountId, kind: 'mm-cap',
        identity: `cap-change:${change.blockHeight}-e${change.eventIndex}:${change.side}`,
        blockHeight: change.blockHeight,
        payload: {
          lane: 'mm-cap-change', market: scope.label, side: change.side,
          assetId: reserve.assetId, symbol: reserve.symbol, reserveAddress: reserve.reserveAddress,
          from: whole(change.from), to: whole(change.to), free,
        },
      })
    }
  }
  return matches
}

async function mmCapChangeMatches(rules: NotificationRule[], window: BlockWindow): Promise<RuleMatch[]> {
  if (!client) return []
  const reserves = await moneyMarketCapStates(client, assetIdFromMmAddress)
  if (!reserves.length) return []
  return evaluateCapChanges(await capChangesInWindow(client, window, reserves), reserves, rules, window)
}

/* ============ safety snapshot lane ============ */

// Digests seen queued at some point in THIS process. A release is only reported
// for a digest that was observed held first: the monitor's queue set is a
// snapshot of what is held right now, so a digest simply being absent proves
// nothing about whether it was ever there. Restarting therefore drops the
// pending release rather than inventing one.
const seenOriginQueued = new Set<string>()

// Arm-state keys inside one rule's bundled row. The separator cannot appear in
// an asset id, a side or a direction, so a key round-trips.
const STATE_KEY_SEP = '\n'
const wantsSafetyEvent = (params: RuleParams['safety'], event: SafetyKind): boolean =>
  !params.kinds?.length || params.kinds.includes(event)
const ORACLE_EVENTS = ['oracle', 'jitter', 'silent', 'gas'] as const

/**
 * The current-state half of the security kind. The bridge's part reads the
 * Wormhole monitor's in-memory snapshot — never the chain, never the activity
 * feed — and states exactly the verdict `/security/wormhole` shows; the network
 * fee multiplier is one small read of the finalized head, and the oracle events
 * are the oracle watch's (services/oracleWatch.ts).
 *
 * Nothing here is anchored on a block window: a backing deficit, an origin
 * rate-limiter queue, an origin manager's pause flag, a fuse's utilization, the fee
 * multiplier and an oracle price's distance from the market are all CURRENT STATE,
 * which is the sanctioned exception to window anchoring.
 * Persisted arm state per rule bounds how often each can refire, and the queue
 * events carry a deterministic identity that the inbox-seeded recent-id set
 * collapses across restarts.
 *
 * It delivers only what no indexed row carries — see the delivery matrix above
 * `evaluateSafety`. Concretely: the ORIGIN pause flag only (a Hydration-side
 * pause is a manager log on the ledger) and the ORIGIN queue set only (a
 * Hydration-side queue would emit its own TransferQueued log).
 */
async function safetySnapshotMatches(): Promise<RuleMatch[]> {
  const rules = activeRulesByKind('safety')
  if (!rules.length) return []
  const state = await getWormholeAlertState()
  // No snapshot yet is not "nothing is wrong": a monitor that has measured
  // nothing must not report a clean bridge, and it must not arm anything either.
  // The egress budget is read only when a rule watches it, and an unconfigured
  // or unreadable one is null — never 0%, which would re-arm every rule.
  const egress = rules.some(r => wantsSafetyEvent(r.params as RuleParams['safety'], 'egress')) ? await egressReading() : null
  // Likewise the fee multiplier: an unanswered read is null, never the floor.
  const multiplier = rules.some(r => wantsSafetyEvent(r.params as RuleParams['safety'], 'fees')) ? await readFeeMultiplier() : null
  // The oracle watch keeps its own episodes, minute by minute; null until it has replayed its history.
  const oracles = rules.some(r => ORACLE_EVENTS.some(e => wantsSafetyEvent(r.params as RuleParams['safety'], e))) ? await currentOracleWatch() : null
  if (!state && !egress && multiplier == null && !oracles) return []

  const matches: RuleMatch[] = []
  // What the snapshot holds right now, read once: every rule judges the same set.
  const held = new Set(state?.queued.map(q => q.digest) ?? [])
  for (const rule of rules) {
    const params = rule.params as RuleParams['safety']
    const prev = parseMemberArmStates(getNotificationState(armStateKey(rule.ruleId))) ?? new Map<string, ArmState>()
    const next = new Map(prev)
    let changed = false

    if (egress && wantsSafetyEvent(params, 'egress')) {
      const { fired, next: armed } = evaluateThreshold(
        EGRESS_LEVELS.map(level => ({
          ruleId: `egress${STATE_KEY_SEP}${level}`,
          direction: 'above' as const,
          threshold: level === 'full' ? EGRESS_FULL_PCT : params.egressPct,
          value: egress.usagePct,
        })),
        prev,
      )
      for (const [key, arm] of armed) { next.set(key, arm); changed = true }
      // One jump can cross both levels at once; the warning is then old news,
      // so only the full reading is sent (the warning still disarms above).
      const levels = new Set(fired.map(f => f.ruleId.slice(f.ruleId.indexOf(STATE_KEY_SEP) + 1)))
      for (const fire of fired) {
        const level = fire.ruleId.slice(fire.ruleId.indexOf(STATE_KEY_SEP) + 1) as EgressLevel
        if (level === 'warn' && levels.has('full')) continue
        matches.push(stateMatch(rule, `egress:${level}:${fire.epoch}`, {
          lane: 'safety-state', event: 'egress', symbol: 'HDX', chainName: 'Hydration', level,
          utilizationPct: fire.value, used: egress.used, limit: egress.limit, durationSec: egress.windowMs / 1000,
        }))
      }
    }

    // Only the climb is told: falling back below the threshold re-arms the rule
    // without a word.
    if (multiplier != null && wantsSafetyEvent(params, 'fees')) {
      const { fired, next: armed } = evaluateThreshold(
        [{ ruleId: 'fees', direction: 'above', threshold: params.feeMultiplier, value: multiplier }], prev,
      )
      for (const [key, arm] of armed) { next.set(key, arm); changed = true }
      for (const fire of fired) {
        matches.push(stateMatch(rule, `fees:${fire.epoch}`, {
          lane: 'safety-state', event: 'fees', symbol: 'HDX', chainName: 'Hydration', multiplier: fire.value,
        }))
      }
    }

    if (oracles && wantsSafetyEvent(params, 'oracle')) {
      // An open episode reads as the furthest it got and a closed one as 0, so each
      // crossing is one alert however the price moves before it calms down. The two
      // sides are watched apart: a swing from one to the other is a second crossing.
      const { fired, next: armed } = evaluateThreshold(
        oracles.deviations.flatMap(row => (row.usualPct == null ? [] : (['above', 'below'] as const).map(side => ({
          ruleId: ['oracle', side, row.id].join(STATE_KEY_SEP), direction: 'above' as const, threshold: params.oraclePct,
          value: row.episode?.side === side ? row.episode.peakDistancePct : 0,
        })))),
        prev,
      )
      for (const [key, arm] of armed) { next.set(key, arm); changed = true }
      for (const fire of fired) {
        const [, side, id] = fire.ruleId.split(STATE_KEY_SEP)
        const row = oracles.deviations.find(r => r.id === id)
        if (row) matches.push(stateMatch(rule, `oracle:${side}:${id}:${fire.epoch}`, { lane: 'oracle-state', event: 'oracle', row }))
      }
    }
    if (oracles && wantsSafetyEvent(params, 'jitter')) {
      const { fired, next: armed } = evaluateThreshold(
        oracles.jitter.map(row => ({
          ruleId: ['jitter', row.feedId].join(STATE_KEY_SEP), direction: 'above' as const, threshold: params.jitterPct, value: row.episode?.peakPct ?? 0,
        })),
        prev,
      )
      for (const [key, arm] of armed) { next.set(key, arm); changed = true }
      for (const fire of fired) {
        const feedId = fire.ruleId.slice(fire.ruleId.indexOf(STATE_KEY_SEP) + 1)
        const row = oracles.jitter.find(r => r.feedId === feedId)
        if (row) matches.push(stateMatch(rule, `jitter:${feedId}:${fire.epoch}`, { lane: 'oracle-state', event: 'jitter', row, hours: oracles.rules.jitterHours }))
      }
    }
    if (oracles && wantsSafetyEvent(params, 'silent')) {
      const { fired, next: armed } = evaluateThreshold(
        oracles.silence.map(row => ({ ruleId: ['silence', row.feedId].join(STATE_KEY_SEP), direction: 'above' as const, threshold: 1, value: row.silent ? 1 : 0 })),
        prev,
      )
      for (const [key, arm] of armed) { next.set(key, arm); changed = true }
      for (const fire of fired) {
        const feedId = fire.ruleId.slice(fire.ruleId.indexOf(STATE_KEY_SEP) + 1)
        const row = oracles.silence.find(r => r.feedId === feedId)
        if (row) matches.push(stateMatch(rule, `silent:${feedId}:${fire.epoch}`, { lane: 'oracle-state', event: 'silent', row }))
      }
    }

    if (oracles && wantsSafetyEvent(params, 'gas')) {
      // The balance is watched against what the next days cost. That cost is an estimate
      // and changes daily, so only a top-up ends a low balance: one alert until then.
      const { fired, next: armed } = evaluateThreshold(
        oracles.senders.flatMap(row => (row.asset == null || row.dailySpend == null ? [] : [{
          ruleId: ['gas', row.account.accountId, row.asset.assetId].join(STATE_KEY_SEP), direction: 'below' as const,
          threshold: oracles.rules.gasDays * row.dailySpend, value: row.balance, movingThreshold: true,
        }])),
        prev,
      )
      for (const [key, arm] of armed) { next.set(key, arm); changed = true }
      for (const fire of fired) {
        const [, accountId, assetId] = fire.ruleId.split(STATE_KEY_SEP)
        const row = oracles.senders.find(r => r.account.accountId === accountId)
        if (row) matches.push(stateMatch(rule, `gas:${accountId}:${assetId}:${fire.epoch}`, { lane: 'oracle-state', event: 'gas', row }))
      }
    }

    // Everything below is the Wormhole bridge, which has nothing to say until
    // its monitor has measured something.
    if (state) {
      if (wantsSafetyEvent(params, 'deficit')) {
        const { fired, next: armed } = evaluateThreshold(
          state.assets.map(a => ({
            ruleId: `deficit${STATE_KEY_SEP}${a.assetId}`,
            direction: 'above' as const,
            threshold: params.deficitUsd,
            // A shortfall is a NEGATIVE residual, so the watched value is its
            // magnitude — but only once the classifier has graded it. A negative
            // residual with any other status is either an unconfirmed first
            // reading (the sampling skew the confirmation pass exists to refute)
            // or an unverifiable gap on a deployment that is not checking
            // in-flight transfers, where every routine transfer opens one; paging
            // on either would contradict the page the alert links to. A readable
            // clean reading is 0 so the threshold can re-arm; an unread residual
            // is null and changes nothing — an unreadable custody balance must
            // never read as a total deficit.
            value: a.residualUsd == null ? null
              : a.status === 'deficit' || a.status === 'attention' ? Math.max(0, -a.residualUsd)
                : 0,
          })),
          prev,
        )
        for (const [key, arm] of armed) { next.set(key, arm); changed = true }
        for (const fire of fired) {
          const assetId = Number(fire.ruleId.slice(fire.ruleId.indexOf(STATE_KEY_SEP) + 1))
          const asset = state.assets.find(a => a.assetId === assetId)
          if (!asset) continue
          matches.push(stateMatch(rule, `deficit:${assetId}:${fire.epoch}`, {
            lane: 'safety-state', event: 'deficit', symbol: asset.symbol, chainName: asset.originChainName, deficitUsd: fire.value,
          }))
        }
      }

      // A fuse warns BEFORE the limit binds: past it the origin limiter holds the
      // transfer for a whole refill window, which is what the 'queued' event
      // reports. Only the ORIGIN legs are evaluated — Hydration's own are uncapped
      // at the u64 trimmed ceiling, so their utilization is meaninglessly ~0; were
      // that ever to change, the origin table would still be the operative one,
      // because a transfer has to clear both.
      if (wantsSafetyEvent(params, 'fuse')) {
        const legs = state.assets.flatMap(a => FUSE_DIRECTIONS.map(dir => ({ asset: a, dir, fuse: a.fuses[dir] })))
        const { fired, next: armed } = evaluateThreshold(
          legs.map(leg => ({
            ruleId: `fuse${STATE_KEY_SEP}${leg.asset.assetId}:${leg.dir}`,
            direction: 'above' as const,
            threshold: params.fusePct,
            // An unread origin limiter is null, not 0%: a chain that failed to
            // answer must neither fire nor re-arm anything.
            value: leg.fuse?.utilizationPct ?? null,
          })),
          prev,
        )
        for (const [key, arm] of armed) { next.set(key, arm); changed = true }
        for (const fire of fired) {
          const key = fire.ruleId.slice(fire.ruleId.indexOf(STATE_KEY_SEP) + 1)
          const leg = legs.find(l => `${l.asset.assetId}:${l.dir}` === key)
          if (!leg?.fuse) continue
          matches.push(stateMatch(rule, `fuse:${leg.asset.assetId}:${leg.dir}:${fire.epoch}`, {
            lane: 'safety-state', event: 'fuse', symbol: leg.asset.symbol, chainName: leg.asset.originChainName,
            direction: leg.dir, utilizationPct: fire.value, limit: leg.fuse.limit, durationSec: leg.fuse.durationSec,
          }))
        }
      }

      // Both directions come out of ONE flip evaluation, so a rule narrowed to
      // 'pause' still tracks the unpause that has to happen before it can fire
      // again; the unwanted side is dropped at the match, not at the state.
      if (wantsSafetyEvent(params, 'pause') || wantsSafetyEvent(params, 'unpause')) {
        const inputs: FlagInput[] = state.assets.map(a => ({
          key: `pause${STATE_KEY_SEP}${a.assetId}:origin`, value: a.pausedOrigin,
        }))
        const { fired, next: flipped } = evaluateStateFlip(inputs, prev)
        for (const [key, arm] of flipped) { next.set(key, arm); changed = true }
        for (const flip of fired) {
          const event: SafetyStateEvent = flip.value ? 'pause' : 'unpause'
          if (!wantsSafetyEvent(params, event)) continue
          const [assetIdText] = flip.key.slice(flip.key.indexOf(STATE_KEY_SEP) + 1).split(':')
          const asset = state.assets.find(a => a.assetId === Number(assetIdText))
          if (!asset) continue
          matches.push(stateMatch(rule, `${event}:${assetIdText}:origin:${flip.epoch}`, {
            lane: 'safety-state', event, symbol: asset.symbol, chainName: asset.originChainName,
          }))
        }
      }

      if (wantsSafetyEvent(params, 'queued')) {
        for (const entry of state.queued) {
          // Announced on the pass that first sees it, not on every pass: the
          // monitor keeps probing a digest for as long as the limiter holds it —
          // weeks, past the inbox dedup set's TTL — and re-emitting it each tick
          // would page subscribers again whenever it outlives that window. After
          // a restart the set is empty, so a still-held digest re-emits once and
          // the inbox dedup collapses it unless it has already outlived the TTL.
          if (seenOriginQueued.has(entry.digest)) continue
          matches.push(stateMatch(rule, `queued:${entry.digest}`, {
            lane: 'safety-state', event: 'queued', symbol: entry.symbol, chainName: entry.chainName,
            digest: entry.digest, amount: entry.amount, releasableAt: entry.releasableAt,
          }))
        }
      }
      if (wantsSafetyEvent(params, 'released')) {
        for (const digest of seenOriginQueued) {
          if (held.has(digest)) continue
          const remembered = originQueuedMemo.get(digest)
          if (!remembered) continue
          matches.push(stateMatch(rule, `released:${digest}`, {
            lane: 'safety-state', event: 'released', symbol: remembered.symbol, chainName: remembered.chainName,
            digest, amount: remembered.amount, releasableAt: remembered.releasableAt,
          }))
        }
      }
    }

    if (changed) armWrite(armStateKey(rule.ruleId), JSON.stringify({ members: Object.fromEntries(next) }))
  }

  // Remembered AFTER the rules ran, so a digest that appeared and vanished
  // between two ticks cannot fire its release in the same pass that first saw it —
  // and only once the matches above are durably in the inbox. This memo is what
  // stops a digest being announced twice, so writing it before the inbox write
  // lands means a failed write drops the alert for good: the next tick skips a
  // digest nobody was ever told about (and the mirror case loses the release).
  if (state) commitAfterDispatch(() => {
    for (const entry of state.queued) {
      seenOriginQueued.add(entry.digest)
      originQueuedMemo.set(entry.digest, entry)
    }
    for (const digest of [...seenOriginQueued]) {
      if (!held.has(digest)) { seenOriginQueued.delete(digest); originQueuedMemo.delete(digest) }
    }
  })
  return matches
}

const FUSE_DIRECTIONS: readonly FuseDirection[] = ['in', 'out']

// The global withdraw limit's two alert levels. `warn` is the rule's own
// `egressPct`; `full` is fixed, because the pallet refuses any charge that would
// take the accumulator TO the limit (`new_current < limit`), so the meter never
// reads 100% — at 99% the next ~1% of the budget is all that is left.
const EGRESS_LEVELS = ['warn', 'full'] as const
type EgressLevel = typeof EGRESS_LEVELS[number]
export const EGRESS_FULL_PCT = 99

/** The chain-wide egress budget as `/security` shows it, or null when there is nothing to judge. */
async function egressReading(): Promise<{ usagePct: number; used: number; limit: number; windowMs: number } | null> {
  const w = (await getSecurityDashboard()).withdraw
  if (!w?.configured || w.usagePct == null || w.used == null || w.limit == null || w.windowMs == null) return null
  return { usagePct: w.usagePct, used: w.used, limit: w.limit, windowMs: w.windowMs }
}

// What a queued transfer looked like while it was held, so its release can be
// described after it has left the snapshot.
const originQueuedMemo = new Map<string, WormholeAlertState['queued'][number]>()

const stateMatch = (rule: NotificationRule, identity: string, payload: MatchPayload): RuleMatch => ({
  ruleId: rule.ruleId,
  accountId: rule.accountId,
  kind: rule.kind,
  identity,
  // A bridge state has no block of its own; the identity is what dedupes it.
  blockHeight: 0,
  payload,
})

// The bundled per-member arm-state row a tag-target health-factor rule keeps
// (see healthFactorMatches). null for the legacy plain shape or garbage.
export function parseMemberArmStates(raw: string | null): Map<string, ArmState> | null {
  if (!raw) return null
  try {
    const o = JSON.parse(raw) as { members?: Record<string, unknown> }
    if (!o?.members || typeof o.members !== 'object') return null
    const out = new Map<string, ArmState>()
    for (const [addr, value] of Object.entries(o.members)) {
      const state = parseArmState(JSON.stringify(value))
      if (state) out.set(addr, state)
    }
    return out
  } catch { return null }
}

/* ============ dispatch ============ */

// A rule's channels: the ones it names, or every channel the account has when
// it names none. A named channel that has since been deleted (or belongs to
// somebody else) is dropped rather than widening the rule.
export function channelsForRule(rule: NotificationRule): NotificationChannel[] {
  if (!rule.channels.length) return channelsFor(rule.accountId)
  return rule.channels
    .map(id => getChannel(id))
    .filter((c): c is NotificationChannel => c != null && c.accountId === rule.accountId)
}

/** One outbound message, held back until the inbox rows for the tick have landed. */
interface PendingSend {
  ruleId: string
  accountId: string
  message: RenderedNotification
  /** Newest block the message covers; part of its outbound identity. */
  blockHeight: number
  tag: string
  channels: NotificationChannel[]
}

// The whole tick's matches: rendered per rule, written to the inbox in ONE
// insert, then sent. Returns false when the write failed, which is the caller's
// signal to leave every cursor where it was.
async function dispatch(matches: RuleMatch[]): Promise<boolean> {
  if (!matches.length) return true
  counters.matches += matches.length
  const byRule = new Map<string, RuleMatch[]>()
  for (const m of matches) {
    if (!byRule.has(m.ruleId)) byRule.set(m.ruleId, [])
    byRule.get(m.ruleId)!.push(m)
  }
  const viewerTags = new Map<string, ViewerTag>()
  const notifications: DeliverableNotification[] = []
  const sends: PendingSend[] = []
  for (const [ruleId, list] of byRule) {
    await guard('dispatch', async () => {
      const rule = ruleOf(list[0])
      if (!rule) return
      if (!viewerTags.has(rule.accountId)) viewerTags.set(rule.accountId, viewerTagResolver(rule.accountId))
      const viewerTag = viewerTags.get(rule.accountId)!
      // Oldest first, so a coalesced message reads in chain order and the
      // leading match (the one that carries the outbound message) is stable.
      list.sort((a, b) => a.blockHeight - b.blockHeight || a.identity.localeCompare(b.identity))
      // Only what has not been delivered yet. A window can be read again (the lanes
      // overlap ticks, a restart re-reads up to its cursor), and splitting the WHOLE
      // match list into detail rows and a digest re-keyed the digest on every read:
      // one block's claims landed in four digests beside their own rows.
      const fresh = list.filter(m => !hasNotification(notificationIdFor(ruleId, m.identity)))
      if (!fresh.length) return

      // A rule on a busy pallet can match the whole window. The oldest matches
      // keep their own detail row; the rest collapse into one digest row, so the
      // inbox stays a readable ledger and the write stays bounded.
      const detailed = fresh.slice(0, INBOX_ROWS_PER_RULE)
      const overflow = fresh.slice(INBOX_ROWS_PER_RULE)
      const inputFor = (match: RuleMatch) => renderMatch(match, rule, viewerTag)
      const render = (match: RuleMatch) => renderNotification(inputFor(match))
      const rendered = detailed.map(render)
      for (const [i, match] of detailed.entries()) {
        notifications.push({
          notificationId: notificationIdFor(ruleId, match.identity),
          accountId: rule.accountId, ruleId, kind: rule.kind,
          rendered: rendered[i], blockHeight: match.blockHeight,
        })
      }
      if (overflow.length) {
        counters.digested++
        // Deterministic identity, so the same truncated window collapses on a
        // replay exactly like a detail row does.
        const identity = `digest:${overflow[0].identity}:${overflow[overflow.length - 1].identity}`
        notifications.push({
          notificationId: notificationIdFor(ruleId, identity),
          accountId: rule.accountId, ruleId, kind: rule.kind,
          rendered: renderDigest(rule, overflow.slice(0, COALESCE_LIST).map(inputFor), overflow.length),
          blockHeight: overflow[overflow.length - 1].blockHeight,
          covers: overflow.map(m => notificationIdFor(ruleId, m.identity)),
        })
      }

      // Cooldown suppresses the OUTBOUND message only; the inbox stays complete,
      // so a quiet rule is quiet, never lossy.
      const now = Date.now()
      const last = lastSendAt(ruleId)
      const muffled = rule.cooldownS > 0 && now - last < rule.cooldownS * 1000
      if (muffled) counters.cooldownSuppressed++
      const channels = muffled ? [] : channelsForRule(rule)
      if (!channels.length) return
      // One message per BLOCK rather than per tick. The push `tag` must carry the
      // block too: a repeated tag REPLACES the previous notification on the
      // device, which would silently re-collapse exactly what this split exists
      // to separate. Only the entries a digest actually lists get rendered, so a
      // huge collapsed group stays cheap.
      const renderedFor = new Map(detailed.map((match, i) => [match, rendered[i]] as const))
      // A rule with a cooldown sends at most ONE message per period, so a tick that
      // opens the period sends one digest of everything it matched rather than one
      // message per block — "at most daily" arrived as up to five pushes at once.
      const groups = rule.cooldownS > 0 ? [fresh] : outboundGroups(fresh, MAX_OUTBOUND_SENDS)
      for (const group of groups) {
        if (group.length > 1) counters.coalesced++
        const shown = group.slice(0, COALESCE_LIST)
        const message = group.length === 1
          ? (renderedFor.get(shown[0]) ?? render(shown[0]))
          : renderDigest(rule, shown.map(inputFor), group.length)
        const blockHeight = group[group.length - 1].blockHeight
        sends.push({
          ruleId, accountId: rule.accountId, message, channels, blockHeight,
          tag: `${ruleId}:${blockHeight}`,
        })
      }
    })
  }

  const prepared = prepareNotifications(notifications)
  try {
    await commitNotifications(prepared)
  } catch (err) {
    counters.errors++
    // Class and code only: a failed insert's message can quote the rows — inbox
    // messages and their recipients.
    console.error(`[notifications] inbox write failed; cursors held for the next tick: ${describeError(err)}`)
    return false
  }
  counters.delivered += prepared.rows.length
  // A rule whose every match was already delivered sends nothing: an
  // overlapping window is a replay, not news, and it must not restart the
  // cooldown clock either.
  const fresh = new Set(prepared.rows.map(r => r.ruleId))
  const sentAt = Date.now()
  const sentStates = new Map<string, number>()
  for (const send of sends) {
    if (!fresh.has(send.ruleId)) continue
    // A second rule describing the same event in the same words adds nothing,
    // and — like a replayed match — it must not restart the cooldown clock
    // either: nothing was sent, so nothing should be counted as sent.
    if (!claimOutbound(send, sentAt)) {
      counters.outboundDuplicates++
      continue
    }
    const at = Date.now()
    lastSendAtMs.set(send.ruleId, at)
    sentStates.set(send.ruleId, at)
    sendOutbound(send.accountId, send.message, send.tag, send.channels)
  }
  // The cooldown clock outlives the process (lastSentStateKey). Only rules with a
  // cooldown read it back; a failed write costs at most one early message.
  const persisted = [...sentStates]
    .filter(([ruleId]) => (ruleOfId(ruleId)?.cooldownS ?? 0) > 0)
    .map(([ruleId, at]) => ({ key: lastSentStateKey(ruleId), value: String(at) }))
  if (persisted.length) {
    await setNotificationStates(persisted).catch(err => {
      counters.errors++
      console.error(`[notifications] cooldown state write failed: ${describeError(err)}`)
    })
  }
  return true
}

// When a rule last sent, from memory or — after a restart — the persisted state.
function lastSendAt(ruleId: string): number {
  const held = lastSendAtMs.get(ruleId)
  if (held != null) return held
  const stored = Number(getNotificationState(lastSentStateKey(ruleId)))
  const at = Number.isFinite(stored) && stored > 0 ? stored : 0
  lastSendAtMs.set(ruleId, at)
  return at
}

function ruleOfId(ruleId: string): NotificationRule | null {
  return allRules().find(r => r.ruleId === ruleId) ?? null
}

function ruleOf(match: RuleMatch): NotificationRule | null {
  return activeRulesByKind(match.kind).find(r => r.ruleId === match.ruleId) ?? null
}

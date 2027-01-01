import { z } from 'zod'
import { DEVIATION_RULES, JITTER_RULES } from '../services/oracleBands.ts'
import { compactUsd } from './render.ts'

// The notification rule registry: one zod schema and one human summary per
// rule kind. Deliberately dependency-free — the evaluator, the routes, the
// renderer and (mirrored) the explorer UI all describe a rule from the same
// definition, so a kind's parameter set exists in exactly one place. `oracleBands.ts`
// (whose own floors the oracle parameters start from) and `render.ts` are the only
// imports: both are pure leaves, and a
// threshold in a summary has to round exactly the way the message and the page
// round it, so the rough scale is never restated here (a local rounder summarised a $1,500 floor as "$2k",
// telling an owner a threshold they never set).

export const NOTIFICATION_KINDS = [
  'account-activity', 'large-trade', 'large-transfer', 'price', 'health-factor',
  'referendum', 'tc-motion', 'safety', 'extrinsic', 'event',
  'protocol-revenue', 'liquidation', 'mm-cap', 'block',
  'forum-reply', 'forum-mention', 'forum-thread', 'forum-all',
  'gov-unvoted', 'gov-unlockable',
] as const
export type NotificationKind = typeof NOTIFICATION_KINDS[number]

// Mirrors the activity-type union the explorer feed routes accept
// (`activityTypes` in routes/explorer.ts, pinned by a parity test): a rule
// naming a type the feed cannot filter would silently never match.
export const ACTIVITY_TYPES = ['all', 'transfer', 'trade', 'dca', 'liquidity', 'mm', 'xcm', 'stake', 'vote', 'otc', 'bond', 'intent', 'xcswap', 'juicer', 'bil'] as const
// Referenda lifecycle phases the row lane watches. `confirming` and `confirmed`
// are two different moments and both are news: the chain announces entry into
// the confirmation period (ConfirmStarted) long before the period ends and the
// referendum passes (Confirmed). `confirm-aborted` is the mirror the pair needs
// — support fell away mid-confirmation and the referendum dropped back to
// deciding — because a subscriber told a referendum entered confirmation and
// never told it left has been handed a claim the chain has since falsified.
export const REFERENDUM_PHASES = ['submitted', 'deciding', 'confirming', 'confirm-aborted', 'confirmed', 'executed', 'rejected', 'cancelled', 'timed-out', 'killed'] as const
// Technical Committee motion phases the row lane watches. STRICTLY separate from
// the referendum kind: a TC motion is a committee's own procedural business, and
// most people subscribing to "referenda" are asking about public votes — folding
// the two would deliver committee traffic to everybody who wanted the latter.
// `MemberExecuted` folds into 'executed' (the same act, dispatched by one member
// rather than by the collective); `Closed` keeps its own phase because a motion
// can close without ever being approved or disapproved.
export const TC_MOTION_PHASES = ['proposed', 'voted', 'approved', 'disapproved', 'executed', 'closed'] as const
// Everything one security subscription can report, and the only vocabulary a
// safety rule narrows on. It spans two sources on purpose — there is exactly ONE
// security kind, so a subscriber cannot end up half-covered:
//
//   * indexed Hydration actions on the Security ledger (circuit-breaker limits,
//     transaction pauses, withdraw lockdowns, asset freezes, and the Wormhole
//     NTT managers' own governance and queue logs);
//   * states of the Wormhole bridge nothing on Hydration indexes — a backing
//     deficit, an origin-chain rate-limiter queue, an origin manager's pause
//     flag, and a rate-limit fuse running out;
//   * the level of Hydration's chain-wide global withdraw limit (`egress`),
//     read off the security dashboard — a level, so no indexed row carries it;
//   * the network fee multiplier (`fees`) climbing off its floor, a level too;
//   * an oracle price leaving its usual distance from the market (`oracle`), a
//     feed that is meant to be calm moving back and forth (`jitter`), and a feed in
//     use that has stopped updating (`silent`);
//   * an account that sends oracle prices in use running out of gas (`gas`);
//   * old governance (`democracy`): every step of a pre-OpenGov Democracy
//     proposal or referendum, the path an exploit through governance would take.
//
// Which source delivers which event is fixed by the delivery matrix in
// evaluator.ts (SAFETY_ROW_LANE_KINDS / SAFETY_SNAPSHOT_KINDS), so no event can
// arrive twice. A rule may narrow to any subset.
export const SAFETY_KINDS = [
  'limit', 'pause', 'unpause', 'lockdown', 'lockdown-lifted', 'freeze', 'unfreeze',
  'deficit', 'queued', 'released', 'fuse', 'egress', 'fees', 'oracle', 'jitter', 'silent', 'gas', 'democracy',
] as const
export type SafetyKind = typeof SAFETY_KINDS[number]

// Kinds whose rule is ONE-SHOT: it fires once and then deletes itself, because
// the moment it describes cannot happen twice. A block height is reached exactly
// once, so a block alert that stayed behind would only clutter the list.
export const SELF_DELETING_KINDS: readonly NotificationKind[] = ['block']
export const isSelfDeletingKind = (kind: NotificationKind): boolean => SELF_DELETING_KINDS.includes(kind)

export function isNotificationKind(value: unknown): value is NotificationKind {
  return typeof value === 'string' && (NOTIFICATION_KINDS as readonly string[]).includes(value)
}

// Address shape only — SS58 (base58, no 0/O/I/l) or an H160. Canonicalization
// to an accountId is the route's job (normalizeAddress); keeping this module
// free of the crypto stack is what lets the UI mirror it verbatim.
const SS58_RE = /^[1-9A-HJ-NP-Za-km-z]{46,50}$/
const H160_RE = /^0x[0-9a-fA-F]{40}$/
const address = z.string().trim().refine(a => SS58_RE.test(a) || H160_RE.test(a), 'Expected an SS58 or 0x address')
// Pallet/call/event names are matched case-insensitively by the evaluator, so
// only the shape is constrained here.
const palletName = z.string().trim().min(1).max(64).regex(/^[A-Za-z][A-Za-z0-9_]*$/, 'Expected a pallet or call name')
const assetId = z.number().int().min(0).max(4_294_967_295)
// A tag identifier: a system tag id is a short hand-picked slug
// ('money-market'), a list id or list-tag id a uuid minted by userListService.
// Both id spaces are checked for real existence at creation time — this only
// keeps a shape that could never name either out of the store.
const tagIdent = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'Expected a tag id')
// An isolated money market, by the key the explorer configures it under ('core',
// 'gigahdx', 'bil', …). The markets are isolated pools with their own health
// factors and their own caps, so a rule about either names one. Only the shape is
// checked here — the configured set lives in explorerService, and existence is
// checked at creation time (ruleTargets.ts), the way tag ids are.
const marketKey = z.string().trim().min(1).max(32).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, 'Expected a money market key')
// The primary market's key. A health-factor rule written before markets existed
// watched the primary market, so an absent `market` re-parses into exactly that.
export const PRIMARY_MARKET_KEY = 'core'

// What an account-activity rule watches. An address watches one account; a tag
// watches whatever the tag holds AT EVALUATION TIME, which is the point of the
// two tag forms — a member added to the tag tomorrow is matched with no change
// to the rule, and the rule still counts as one rule against the per-account cap.
export const accountActivityTarget = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('address'), address }).strict(),
  z.object({ kind: z.literal('tag'), tagId: tagIdent }).strict(),
  z.object({ kind: z.literal('list-tag'), listId: tagIdent, tagId: tagIdent }).strict(),
])
export type AccountActivityTarget = z.infer<typeof accountActivityTarget>

const accountActivityShape = z.object({
  target: accountActivityTarget,
  type: z.enum(ACTIVITY_TYPES).optional(),
  action: z.string().trim().min(1).max(32).optional(),
  minUsd: z.number().min(0).optional(),
}).strict()

// The pre-target spelling — `{ address, … }` — is still accepted and rewritten
// into the address target, for every kind that takes a target (account-activity,
// liquidation, health-factor). Rules persisted before targets existed are
// re-parsed on every load (loadNotifications), so they normalize in place and
// need no migration; a client that still posts the old shape keeps working.
export function normalizeAddressTargetParams(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const o = { ...(value as Record<string, unknown>) }
  if (o.target === undefined && typeof o.address === 'string') o.target = { kind: 'address', address: o.address }
  // `address` is not part of the current shape, so a request carrying BOTH
  // spellings keeps the explicit target rather than being rejected as strict.
  delete o.address
  return o
}

export const accountActivityParams = z.preprocess(normalizeAddressTargetParams, accountActivityShape)

// The two value-floor kinds — large trades and large transfers — take the same
// pair of parameters over two different activity feeds, so they share one
// schema. A floor below $100 would turn "large trade" into "every trade" — the
// row lane shares one window query per kind, so an unbounded rule is a fan-out
// problem for every subscriber, not just its owner.
const valueFloorParams = z.object({
  assetId: assetId.optional(),
  minUsd: z.number().min(100),
}).strict()
export const largeTransferParams = valueFloorParams
// A DCA schedule is a standing order over the same feed, so a large-trade rule
// also answers "did somebody just start pushing this much per hour?". Opt-OUT:
// a rule stored before this shipped carries no flag and must behave as enabled.
// `.default(true)` rather than `.optional()` keeps the parsed params explicit —
// rule creation is idempotent on the canonical params, and an implied default
// would give one rule two canonical keys. large-transfer has no DCA to start, so
// it keeps the bare schema and rejects the flag.
export const largeTradeParams = valueFloorParams.extend({
  dcaStart: z.boolean().default(true),
})

// What the protocol itself earned on one extrinsic, LP share excluded. A floor is
// mandatory for the same reason large-trade has one: a routed swap earns the protocol
// fractions of a cent, so an unbounded rule fires on essentially every extrinsic, and
// the row lane shares one window query per kind — an unbounded rule is a fan-out
// problem for every subscriber, not just its owner.
export const protocolRevenueParams = z.object({
  minUsd: z.number().min(1),
}).strict()

// Liquidations are rare (single digits per thousands of blocks), so unlike the
// large-value kinds this one needs no floor to stay bounded — `minUsd` is offered for
// owners who only care about big ones. An optional target narrows it to one account or
// tag; without one the rule watches the whole chain.
const liquidationShape = z.object({
  minUsd: z.number().min(0).optional(),
  target: accountActivityTarget.optional(),
}).strict()
export const liquidationParams = z.preprocess(normalizeAddressTargetParams, liquidationShape)

export const priceParams = z.object({
  assetId,
  direction: z.enum(['above', 'below']),
  price: z.number().positive(),
}).strict()

const healthFactorShape = z.object({
  // Whose position(s): one address, or a tag whose members are all watched —
  // the same target union as account-activity, resolved live per tick, so an
  // account added to the tag later is watched from the next tick.
  target: accountActivityTarget,
  threshold: z.number().min(0.5).max(10).default(1.1),
  // Which isolated market's position. A borrower in two markets has two health
  // factors, and a rule watches exactly one of them — never a blend. The default
  // is explicit rather than optional so one subscription has one canonical
  // parameter set (the `dcaStart` precedent).
  market: marketKey.default(PRIMARY_MARKET_KEY),
}).strict()

export const healthFactorParams = z.preprocess(normalizeAddressTargetParams, healthFactorShape)

// One market's borrow and supply caps: every capped reserve of the market, or
// one token's. A reserve reads as "reached" when its headroom under the cap is
// gone and "open again" when headroom is back, whichever side moved — borrowing
// or repaying, supplying or withdrawing, or governance lowering or raising the
// cap itself. Deliberately one rule per market rather than per reserve and side:
// the question is "can I borrow HOLLAR on GIGAHDX again", not a matrix.
export const mmCapParams = z.object({
  market: marketKey,
  assetId: assetId.optional(),
}).strict()

// Every OpenGov referendum, narrowed only by phase. There is no per-track
// subscription: a stored rule that still carries a `track` no longer parses, so
// the store skips it at load (loadNotifications) and it is never evaluated.
export const referendumParams = z.object({
  phases: z.array(z.enum(REFERENDUM_PHASES)).min(1).optional(),
}).strict()

export const tcMotionParams = z.object({
  phases: z.array(z.enum(TC_MOTION_PHASES)).min(1).optional(),
}).strict()

// An absent `kinds` means every event: the point of the kind is "tell me when
// something is wrong with the protocol", and narrowing is the exception.
//
// The six floors belong to the six LEVEL events. All defaults are explicit
// rather than optional (the large-trade `dcaStart` precedent) so one rule has
// one canonical parameter set: a bell posting `params: {}` and a stored rule
// carrying the defaults have to be the same subscription, or pressing the bell
// again would mint a second rule beside the one it already owns.
export const safetyParams = z.object({
  kinds: z.array(z.enum(SAFETY_KINDS)).min(1).optional(),
  /** USD floor a backing deficit must pass before it is worth reporting. */
  deficitUsd: z.number().min(0).default(100),
  /** Origin rate-limit utilization, in percent, at which the fuse event fires. */
  fusePct: z.number().min(0).max(100).default(90),
  /** Global withdraw limit utilization, in percent, at which the egress warning fires; a full budget (99%) always alerts too. */
  egressPct: z.number().min(0).max(100).default(90),
  /**
   * Network fee multiplier at which the fee alert fires. The multiplier rests at 0.001 and
   * quiet hours lift it to a few thousandths; every climb past 0.01 over half a year ran on
   * to the runtime's cap of 320. At 0.1 a swap costs about half as much again as usual.
   */
  feeMultiplier: z.number().min(0.01).max(320).default(0.1),
  /**
   * How far, in percentage points, an oracle price must be from its usual distance to the
   * market. Each asset has its own range, which it has to leave in any case
   * (services/oracleBands.ts), so this only raises the bar for the narrow ones.
   */
  oraclePct: z.number().min(DEVIATION_RULES.minBandPct).max(100).default(DEVIATION_RULES.minBandPct),
  /** Back-and-forth movement of a calm feed, in percent, within JITTER_RULES' window. */
  jitterPct: z.number().min(JITTER_RULES.minPct).max(100).default(JITTER_RULES.minPct),
}).strict()

export const extrinsicParams = z.object({
  section: palletName,
  method: palletName.optional(),
  success: z.boolean().optional(),
  signer: address.optional(),
}).strict()

export const eventParams = z.object({
  section: palletName,
  method: palletName.optional(),
}).strict()

// A future block height: the rule fires once the block is indexed on the live head,
// then deletes itself (SELF_DELETING_KINDS). "Future" is checked at creation
// against the indexed head (blockRuleError in ruleTargets.ts) — the schema only
// knows the shape, and a height already reached could never fire.
export const blockParams = z.object({
  block: z.number().int().min(1).max(4_294_967_295),
}).strict()

// The forum kinds (the forum lane, forumLane.ts). The whole forum is one rule with
// nothing to narrow. Replies and mentions are about
// the rule's OWNER — the session account that created it — so they carry no
// parameters at all; one of each per account (creation is idempotent on the
// canonical params). A followed thread names its thread key, the forum id shape
// the read routes accept ('s248', '42', 'opengov:450', 'external:0x…@6429878').
export const forumReplyParams = z.object({}).strict()
export const forumMentionParams = z.object({}).strict()
export const forumAllParams = z.object({}).strict()
export const forumThreadParams = z.object({
  threadKey: z.string().trim().min(1).max(160).regex(/^[A-Za-z0-9_:@.#-]+$/, 'Expected a forum thread id'),
}).strict()

// The governance kinds (governanceLane.ts). Both watch ONE account, by address —
// never a tag: "you have not voted" and "you can unlock" are about one voter's own
// state, and a tag's members would turn one rule into a fan-out over every member.
//
// `gov-unvoted` fires when a live referendum the account has no vote on comes within
// `leadHours` of its decision or confirmation end. The lead is bounded to a week
// (the longest decision period a reminder is useful for) and at least an hour (the
// deadline is projected from the governance clock, which is not minute-exact). The
// default is explicit rather than optional so one subscription has one canonical
// parameter set (the `dcaStart` precedent).
export const GOV_UNVOTED_LEAD_HOURS = { min: 1, max: 168, default: 24 } as const
export const govUnvotedParams = z.object({
  address,
  leadHours: z.number().int().min(GOV_UNVOTED_LEAD_HOURS.min).max(GOV_UNVOTED_LEAD_HOURS.max).default(GOV_UNVOTED_LEAD_HOURS.default),
}).strict()
// `gov-unlockable` fires when one of the account's conviction-voting locks reaches
// the block from which more of it becomes unlockable.
export const govUnlockableParams = z.object({ address }).strict()

export const ruleParamSchemas = {
  'account-activity': accountActivityParams,
  'large-trade': largeTradeParams,
  'large-transfer': largeTransferParams,
  price: priceParams,
  'health-factor': healthFactorParams,
  referendum: referendumParams,
  'tc-motion': tcMotionParams,
  safety: safetyParams,
  extrinsic: extrinsicParams,
  event: eventParams,
  'protocol-revenue': protocolRevenueParams,
  liquidation: liquidationParams,
  'mm-cap': mmCapParams,
  block: blockParams,
  'forum-reply': forumReplyParams,
  'forum-mention': forumMentionParams,
  'forum-thread': forumThreadParams,
  'forum-all': forumAllParams,
  'gov-unvoted': govUnvotedParams,
  'gov-unlockable': govUnlockableParams,
} as const satisfies Record<NotificationKind, z.ZodType>

export type RuleParams = {
  'account-activity': z.infer<typeof accountActivityParams>
  'large-trade': z.infer<typeof largeTradeParams>
  'large-transfer': z.infer<typeof largeTransferParams>
  price: z.infer<typeof priceParams>
  'health-factor': z.infer<typeof healthFactorParams>
  referendum: z.infer<typeof referendumParams>
  'tc-motion': z.infer<typeof tcMotionParams>
  safety: z.infer<typeof safetyParams>
  extrinsic: z.infer<typeof extrinsicParams>
  event: z.infer<typeof eventParams>
  'protocol-revenue': z.infer<typeof protocolRevenueParams>
  liquidation: z.infer<typeof liquidationParams>
  'mm-cap': z.infer<typeof mmCapParams>
  block: z.infer<typeof blockParams>
  'forum-reply': z.infer<typeof forumReplyParams>
  'forum-mention': z.infer<typeof forumMentionParams>
  'forum-thread': z.infer<typeof forumThreadParams>
  'forum-all': z.infer<typeof forumAllParams>
  'gov-unvoted': z.infer<typeof govUnvotedParams>
  'gov-unlockable': z.infer<typeof govUnlockableParams>
}

// Parse without throwing: the route turns a failure into a 422 carrying the
// message, and the store re-parses persisted params on load so a row written
// by an older kind definition is dropped rather than fed to the evaluator.
export function parseRuleParams<K extends NotificationKind>(kind: K, params: unknown):
  { ok: true; params: RuleParams[K] } | { ok: false; error: string } {
  const schema: z.ZodType = ruleParamSchemas[kind]
  const result = schema.safeParse(params ?? {}) as { success: true; data: RuleParams[K] } | { success: false; error: z.ZodError }
  if (result.success) return { ok: true, params: result.data }
  const first = result.error.issues[0]
  const path = first?.path.join('.')
  return { ok: false, error: path ? `${path}: ${first?.message}` : (first?.message ?? 'Invalid parameters') }
}

const shortAddr = (a: string) => (a.length > 14 ? `${a.slice(0, a.startsWith('0x') ? 6 : 4)}…${a.slice(-5)}` : a)

/**
 * Asset id → ticker. Passed in rather than imported: this module stays
 * dependency-free so the UI can mirror it, and the registry lives in
 * explorerAssets. Without one, a summary names the bare id.
 */
export type AssetSymbolLookup = (assetId: number) => string
const assetLabel = (assetId: number, symbolOf?: AssetSymbolLookup): string =>
  symbolOf?.(assetId) ?? `asset ${assetId}`

/**
 * Tag target → its display name (and, for a list tag, the list it lives on).
 * Passed in for the same reason as the symbol lookup: resolving a tag needs the
 * system tag index and the recipient's own lists, and this module stays
 * dependency-free. Without one, a tag rule describes itself generically rather
 * than naming a tag the reader may no longer be able to see.
 */
export type TargetLabelLookup = (target: AccountActivityTarget) => { name: string; listName?: string } | null

/**
 * Money market key → its display label ('gigahdx' → "GIGAHDX"). Passed in like
 * the other two lookups: the configured markets live in explorerService. Without
 * one the key itself stands in, which still says which market.
 */
export type MarketLabelLookup = (key: string) => string | null

/**
 * Forum thread key → the thread's title as readers see it. Passed in like the
 * other lookups: the forum store lives in services/forumStore.ts. Without one a
 * followed thread is named by its key's own shape ("referendum #450").
 */
export type ThreadLabelLookup = (threadKey: string) => string | null

/** A forum thread key read on its own: what kind of thread it is and which one. */
export function threadKeyLabel(threadKey: string): string {
  const m = /^([a-z_]+):(.+)$/.exec(threadKey)
  if (!m) return 'a discussion'
  if (m[1] === 'opengov') return `referendum #${m[2]}`
  if (m[1] === 'democracy') return `democracy referendum #${m[2]}`
  const labels: Record<string, string> = {
    council: 'council motion', tc: 'technical committee motion', tip: 'treasury tip', treasury: 'treasury proposal',
    spend: 'treasury spend', democracy_proposal: 'democracy proposal', external: 'external proposal',
  }
  const label = labels[m[1]] ?? 'post'
  return /^0x/.test(m[2]) ? `${label} ${m[2].slice(0, 8)}…` : `${label} #${m[2]}`
}
// How a rule's own codes read in its sentence, in the words of the form that makes it
// (explorer-ui/src/notificationKinds.ts). An unlisted code reads as itself.
const PHASE_WORDS: Record<string, string> = {
  'confirm-aborted': 'back to deciding', 'timed-out': 'timed out', disapproved: 'rejected',
}
const SAFETY_WORDS: Record<string, string> = {
  limit: 'limit changed or withdrawals locked', pause: 'paused', unpause: 'resumed',
  lockdown: 'deposits locked', 'lockdown-lifted': 'deposits reopened', freeze: 'token frozen', unfreeze: 'token unfrozen',
  deficit: 'bridge backing missing', queued: 'bridge transfer held', released: 'held transfer released',
  fuse: 'bridge limit almost used', egress: 'withdraw limit almost used', fees: 'network fees rising',
  oracle: 'oracle price off the market', jitter: 'oracle price jumping back and forth', silent: 'oracle stopped updating', gas: 'oracle sender low on gas', democracy: 'old governance',
}
const phaseWords = (phases: readonly string[] | undefined): string => phases?.length ? phases.map(p => PHASE_WORDS[p] ?? p).join(', ') : 'any step'
const marketLabel = (key: string, labelOf?: MarketLabelLookup): string => labelOf?.(key) ?? key

// One line describing what a rule watches, used by the rules list, the inbox
// and the human-facing parts of a message. Falls back to the bare kind for
// params that no longer parse, so an unreadable rule still renders.
export function describeRule(
  kind: NotificationKind, params: unknown,
  symbolOf?: AssetSymbolLookup, targetLabelOf?: TargetLabelLookup, marketLabelOf?: MarketLabelLookup,
  threadLabelOf?: ThreadLabelLookup,
): string {
  const parsed = parseRuleParams(kind, params)
  if (!parsed.ok) return KIND_LABELS[kind]
  switch (kind) {
    case 'account-activity': {
      const p = parsed.params as RuleParams['account-activity']
      const filtered = p.action ? `${p.action} activity` : p.type && p.type !== 'all' ? `${p.type} activity` : null
      const floor = p.minUsd ? ` over ${compactUsd(p.minUsd)}` : ''
      // An address target names no group, and every surface that shows this
      // sentence shows the account beside it as a pill — so the sentence says
      // WHAT is watched and the pill says whose. Repeating a truncated address
      // here is what made a rule read "Activity of 1C1rAh…kR3nv" twice over.
      if (p.target.kind === 'address') return `${filtered ?? 'any activity'}${floor}`
      // A tag target names a group rather than an account, so an unfiltered rule
      // reads "Any activity by …" instead of the address form's bare "activity".
      const what = `${filtered ?? 'Any activity'}${floor}`
      const label = targetLabelOf?.(p.target) ?? null
      if (p.target.kind === 'tag') return `${what} by ${label ? `tag "${label.name}"` : 'a tag'}`
      return `${what} by ${label ? `"${label.name}" (${label.listName ?? 'a list'})` : 'a list tag'}`
    }
    case 'large-trade': {
      const p = parsed.params as RuleParams['large-trade']
      return `trades over ${compactUsd(p.minUsd)}${p.assetId === undefined ? '' : ` on ${assetLabel(p.assetId, symbolOf)}`}`
    }
    case 'large-transfer': {
      const p = parsed.params as RuleParams['large-transfer']
      return `transfers over ${compactUsd(p.minUsd)}${p.assetId === undefined ? '' : ` of ${assetLabel(p.assetId, symbolOf)}`}`
    }
    case 'price': {
      const p = parsed.params as RuleParams['price']
      return `${assetLabel(p.assetId, symbolOf)} price ${p.direction} $${p.price}`
    }
    case 'health-factor': {
      const p = parsed.params as RuleParams['health-factor']
      // The primary market is what "health factor" has always meant here, so it
      // goes unnamed; any other market is the news and leads the sentence.
      const what = `${p.market === PRIMARY_MARKET_KEY ? '' : `${marketLabel(p.market, marketLabelOf)} `}health factor below ${p.threshold}`
      if (p.target.kind === 'address') return what
      const label = targetLabelOf?.(p.target) ?? null
      if (p.target.kind === 'tag') return `${what} in tag "${label?.name ?? 'a tag'}"`
      return `${what} in ${label ? `"${label.name}" (${label.listName ?? 'a list'})` : 'a list tag'}`
    }
    case 'mm-cap': {
      const p = parsed.params as RuleParams['mm-cap']
      const scope = p.assetId === undefined ? 'reserve caps' : `${assetLabel(p.assetId, symbolOf)} cap`
      return `${scope} on ${marketLabel(p.market, marketLabelOf)}`
    }
    case 'referendum': {
      const p = parsed.params as RuleParams['referendum']
      return `referenda: ${phaseWords(p.phases)}`
    }
    case 'tc-motion': {
      const p = parsed.params as RuleParams['tc-motion']
      return `technical committee motions: ${phaseWords(p.phases)}`
    }
    case 'safety': {
      const p = parsed.params as RuleParams['safety']
      // A floor is stated only for an event the rule NAMES. An unnarrowed rule
      // watches everything and reads as such; spelling out both defaults it
      // never chose would bury what it actually watches.
      const floors: Record<string, string> = {
        deficit: ` (${compactUsd(p.deficitUsd)} or more)`, fuse: ` (${p.fusePct}% or more)`, egress: ` (${p.egressPct}% or more)`,
        fees: ` (×${p.feeMultiplier} or more)`, oracle: ` (${p.oraclePct}% or more from its usual distance)`, jitter: ` (${p.jitterPct}% or more)`,
      }
      return `Security: ${p.kinds?.length ? p.kinds.map(k => `${SAFETY_WORDS[k] ?? k}${floors[k] ?? ''}`).join(', ') : 'everything'}`
    }
    case 'extrinsic': {
      const p = parsed.params as RuleParams['extrinsic']
      const call = `${p.section}.${p.method ?? '*'}`
      const outcome = p.success === undefined ? '' : p.success ? ' (successful)' : ' (failed)'
      return `extrinsic ${call}${outcome}${p.signer ? ` from ${shortAddr(p.signer)}` : ''}`
    }
    case 'event': {
      const p = parsed.params as RuleParams['event']
      return `event ${p.section}.${p.method ?? '*'}`
    }
    case 'protocol-revenue': {
      const p = parsed.params as RuleParams['protocol-revenue']
      return `extrinsics earning the protocol over ${compactUsd(p.minUsd)}`
    }
    case 'block': {
      const p = parsed.params as RuleParams['block']
      return `block #${p.block.toLocaleString('en-US')} being reached`
    }
    case 'forum-reply':
      return 'replies to your forum posts and comments'
    case 'forum-mention':
      return 'mentions of you in the forum'
    case 'forum-all':
      return 'every new discussion and comment in the forum'
    case 'forum-thread': {
      const p = parsed.params as RuleParams['forum-thread']
      const title = threadLabelOf?.(p.threadKey)
      return `new comments on ${title ? `"${title}"` : threadKeyLabel(p.threadKey)}`
    }
    // The account is shown beside the sentence as a pill (the address-target
    // convention above), so the sentence says only what is watched.
    case 'gov-unvoted': {
      const p = parsed.params as RuleParams['gov-unvoted']
      return `referenda without a vote, ${p.leadHours}h before they end`
    }
    case 'gov-unlockable':
      return 'conviction-locked HDX becoming unlockable'
    case 'liquidation': {
      const p = parsed.params as RuleParams['liquidation']
      const floor = p.minUsd ? ` over ${compactUsd(p.minUsd)}` : ''
      if (!p.target) return `liquidations${floor}`
      if (p.target.kind === 'address') return `liquidations${floor}`
      const label = targetLabelOf?.(p.target) ?? null
      if (p.target.kind === 'tag') return `liquidations${floor} of ${label ? `tag "${label.name}"` : 'a tag'}`
      return `liquidations${floor} of ${label ? `"${label.name}" (${label.listName ?? 'a list'})` : 'a list tag'}`
    }
  }
}

// Display names for the kind itself (rule pickers, inbox grouping).
export const KIND_LABELS: Record<NotificationKind, string> = {
  'account-activity': 'Account activity',
  'large-trade': 'Large trade',
  'large-transfer': 'Large transfer',
  price: 'Price alert',
  'health-factor': 'Health factor',
  referendum: 'Referendum',
  'tc-motion': 'Technical committee motion',
  safety: 'Security',
  extrinsic: 'Extrinsic',
  event: 'Chain event',
  'protocol-revenue': 'Protocol Revenue',
  liquidation: 'Liquidation',
  'mm-cap': 'Supply or borrow cap',
  block: 'Future block',
  'forum-reply': 'Forum replies',
  'forum-mention': 'Forum mentions',
  'forum-thread': 'Followed thread',
  'forum-all': 'All forum posts',
  'gov-unvoted': 'Vote reminder',
  'gov-unlockable': 'Unlockable HDX',
}

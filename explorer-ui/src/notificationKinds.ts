import type { NotificationKind, NotificationRule, NotificationTarget } from './types'

// The UI's copy of the notification rule registry
// (api/src/notifications/notificationRules.ts). The server owns validation —
// every create/update is re-parsed there and a bad parameter comes back as a
// 422 carrying the field name — so this side mirrors only what a FORM needs:
// which kinds exist, what each is called, which enumerations a picker offers,
// and the two floors a user would otherwise only discover by being rejected.
// Keep the lists below in step with that module; a value here the server does
// not know is a rule that can never match.

export const NOTIFICATION_KINDS: readonly NotificationKind[] = [
  'account-activity', 'large-trade', 'large-transfer', 'price', 'health-factor',
  'referendum', 'tc-motion', 'safety', 'extrinsic', 'event',
  'protocol-revenue', 'liquidation', 'mm-cap', 'block',
  'forum-reply', 'forum-mention', 'forum-thread', 'forum-all',
  'gov-unvoted', 'gov-unlockable',
]

// Display names for the kind itself (rule picker, rules list, inbox grouping).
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
  'protocol-revenue': 'Protocol revenue',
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

// One line of "what this kind watches", shown under the kind in the picker.
export const KIND_HINTS: Record<NotificationKind, string> = {
  'account-activity': 'Anything one account or tag does. You can narrow it by type or value.',
  'large-trade': 'Trades above a value you set, in any token or just one.',
  'large-transfer': 'Transfers above a value you set, of any token or just one.',
  price: 'A token rising above or falling below a price.',
  'health-factor': 'A loan getting close to liquidation, Looper positions included. Below 1 it can be liquidated.',
  referendum: 'Referenda reaching the stages you pick.',
  'tc-motion': 'Proposals, votes and results of the technical committee.',
  safety: 'Pauses, freezes, safety limits, network fee spikes, Wormhole bridge problems and proposals in the old governance system.',
  extrinsic: 'Any extrinsic that makes the call you name, e.g. Omnipool.sell.',
  event: 'Any event with the name you pick, e.g. Referenda.Submitted.',
  'protocol-revenue': 'One extrinsic earning the protocol more than you set. Fees earned by liquidity providers do not count.',
  liquidation: 'A loan being liquidated: anyone’s, or only the account or tag you pick, with its Looper positions.',
  'mm-cap': 'The most that can be supplied or borrowed is changed, reached, or has room again.',
  block: 'The chain reaching a block. You get one message, then the alert is deleted.',
  'forum-reply': 'Someone replies to your post or comment in the forum.',
  'forum-mention': 'Someone mentions your account (@address) in the forum.',
  'forum-thread': 'A new comment in a forum thread.',
  'forum-all': 'Every new discussion and every new comment, also those under referenda.',
  'gov-unvoted': 'A referendum is about to end and this account has not voted or delegated its vote.',
  'gov-unlockable': 'HDX locked by this account’s votes can be unlocked.',
}

// The vote reminder's lead time, in hours: the server's bounds and default,
// restated so the form opens on the default and refuses what the server would. The
// chips are the leads people pick — a working day, a day, two, three.
export const GOV_UNVOTED_LEAD_HOURS = { min: 1, max: 168, default: 24 } as const
export const GOV_UNVOTED_LEAD_PRESETS: readonly { value: number; label: string }[] = [
  { value: 6, label: '6h' },
  { value: 24, label: '1 day' },
  { value: 48, label: '2 days' },
  { value: 72, label: '3 days' },
]
// The governance kinds watch ONE account by a bare `address` (never a tag).
export const GOV_KINDS: readonly NotificationKind[] = ['gov-unvoted', 'gov-unlockable']
export const isGovKind = (kind: NotificationKind): boolean => GOV_KINDS.includes(kind)

// The forum kinds read the forum, not the chain: no block window, and no finality
// to wait for — a reply is news the moment it is written.
export const FORUM_KINDS: readonly NotificationKind[] = ['forum-reply', 'forum-mention', 'forum-thread', 'forum-all']
export const isForumKind = (kind: NotificationKind): boolean => FORUM_KINDS.includes(kind)

// A followed thread's id, as the forum read routes accept it ('s248', '42',
// 'opengov:450', 'external:0x…@6429878').
export function isForumThreadKey(value: string): boolean {
  const v = value.trim()
  return v.length > 0 && v.length <= 160 && /^[A-Za-z0-9_:@.#-]+$/.test(v)
}

// Kinds whose alert fires once and then deletes itself (SELF_DELETING_KINDS on
// the server): a block height is only ever reached once.
export const SELF_DELETING_KINDS: readonly NotificationKind[] = ['block']

// The market a health-factor rule watches when none is named: the server's own
// default, restated so the form opens on it and a stored rule compares equal to
// a bare button. Every deployment's primary market carries this key.
export const HEALTH_FACTOR_DEFAULT_MARKET = 'core'

// The activity-type union the explorer feed routes accept. A rule naming a type
// the feed cannot filter would silently never match.
export const ACTIVITY_TYPES = ['all', 'transfer', 'trade', 'dca', 'liquidity', 'mm', 'xcm', 'stake', 'vote', 'otc', 'bond', 'intent', 'xcswap', 'juicer', 'bil'] as const
// The activity filters' own words for the categories they offer, and the badge's for the rest.
export const ACTIVITY_TYPE_LABELS: Record<typeof ACTIVITY_TYPES[number], string> = {
  all: 'Everything', transfer: 'Transfer', trade: 'Trade', dca: 'DCA', liquidity: 'Liquidity', mm: 'Borrow', xcm: 'Cross-chain',
  stake: 'Stake', vote: 'Vote', otc: 'OTC', bond: 'Bond', intent: 'Limit orders and other intents', xcswap: 'Cross-chain swap',
  juicer: 'Juicer', bil: 'BIL',
}

// Referenda lifecycle phases the evaluator watches. `confirming` (entering the
// confirmation period) and `confirmed` (surviving it) are two different moments,
// and `confirm-aborted` is the fall back out of the former.
export const REFERENDUM_PHASES = ['submitted', 'deciding', 'confirming', 'confirm-aborted', 'confirmed', 'executed', 'rejected', 'cancelled', 'timed-out', 'killed'] as const

// How each phase reads on its chip.
export const REFERENDUM_PHASE_LABELS: Record<typeof REFERENDUM_PHASES[number], string> = {
  submitted: 'Submitted', deciding: 'Deciding', confirming: 'Confirming', 'confirm-aborted': 'Back to deciding', confirmed: 'Confirmed',
  executed: 'Executed', rejected: 'Rejected', cancelled: 'Cancelled', 'timed-out': 'Timed out', killed: 'Killed',
}

// Technical Committee motion phases the evaluator watches. Its own kind, never a
// phase of `referendum`: committee business is not what somebody subscribing to
// public referenda asked for, so nobody receives it without choosing it here.
export const TC_MOTION_PHASES = ['proposed', 'voted', 'approved', 'disapproved', 'executed', 'closed'] as const
export const TC_MOTION_PHASE_LABELS: Record<typeof TC_MOTION_PHASES[number], string> = {
  proposed: 'Proposed', voted: 'Voted', approved: 'Approved', disapproved: 'Rejected', executed: 'Executed', closed: 'Closed',
}

// Everything the one security kind can alert on: the safety-timeline actions
// the security service emits from indexed rows, and the Wormhole bridge states
// the backing snapshot watches. One kind, so no event is ever delivered twice —
// `pause`/`unpause` cover a manager on either chain, `queued`/`released` a
// transfer a rate limiter took hold of and let go, `deficit` bridged supply
// that lost its custody backing, `fuse` a rate limit close to spent, and
// `egress` Hydration's chain-wide withdraw limit filling up, `fees` the network
// fee multiplier climbing off its floor, `oracle` an oracle price leaving its usual
// distance from the market, `jitter` a feed moving back and forth, `silent` one that has stopped, `gas` an account
// sending oracle prices that can pay for about two more days, and `democracy`
// every step of an old-governance (Democracy pallet) proposal or referendum.
export const SAFETY_KINDS = [
  'limit', 'pause', 'unpause', 'lockdown', 'lockdown-lifted', 'freeze', 'unfreeze',
  'deficit', 'queued', 'released', 'fuse', 'egress', 'fees', 'oracle', 'jitter', 'silent', 'gas', 'democracy',
] as const
// How each reads on its chip. `limit` also carries the chain-wide withdraw lockdown,
// so its label names both.
export const SAFETY_KIND_LABELS: Record<typeof SAFETY_KINDS[number], string> = {
  limit: 'Limit changed or withdrawals locked', pause: 'Paused', unpause: 'Resumed',
  lockdown: 'Deposits locked', 'lockdown-lifted': 'Deposits reopened', freeze: 'Token frozen', unfreeze: 'Token unfrozen',
  deficit: 'Bridge backing missing', queued: 'Bridge transfer held', released: 'Held transfer released',
  fuse: 'Bridge limit almost used', egress: 'Withdraw limit almost used', fees: 'Network fees rising',
  oracle: 'Oracle price off the market', jitter: 'Oracle price jumping back and forth', silent: 'Oracle stopped updating', gas: 'Oracle sender low on gas', democracy: 'Old governance',
}
// The six numeric floors, restated from the server's own schema defaults so the
// form shows the values an omitted parameter would get: how much bridged supply
// may go unbacked before `deficit` fires, how spent a rate limit has to be
// before `fuse` does, and how full the chain-wide withdraw limit before `egress`
// warns (a full one, at 99%, always alerts as well), the fee multiplier at
// which `fees` does, how far an oracle price may be from its usual distance to the
// market, and how much back and forth a feed may show in three hours.
export const SAFETY_DEFICIT_DEFAULT_USD = 100
export const SAFETY_FUSE_DEFAULT_PCT = 90
export const SAFETY_EGRESS_DEFAULT_PCT = 90
export const SAFETY_FEE_DEFAULT_MULTIPLIER = 0.1
export const SAFETY_FEE_MIN_MULTIPLIER = 0.01
export const SAFETY_FEE_MAX_MULTIPLIER = 320
/** Each asset's own usual range applies as well, so these are also the smallest values. */
export const SAFETY_ORACLE_DEFAULT_PCT = 0.3
export const SAFETY_JITTER_DEFAULT_PCT = 0.5

// The floor the two value-floor kinds (large trade, large transfer) share. Below
// $100 a "large trade" is every trade: the row lane shares one window query per
// kind, so an unbounded rule is a fan-out problem for every subscriber, not just
// its owner.
export const LARGE_VALUE_MIN_USD = 100
// The value floor the asset page's trade and transfer alerts open on. A round
// number a reader recognises as "large" for either feed, and one of the
// USD_FLOOR_PRESETS chips, so the prefill reads as pressed rather than as a
// value the chips disagree with.
export const ASSET_ALERT_MIN_USD = 10_000
// zod's own default, restated so the form opens on the value it would get.
export const HEALTH_FACTOR_DEFAULT = 1.1
export const HEALTH_FACTOR_MIN = 0.5
export const HEALTH_FACTOR_MAX = 10
// One-click thresholds, taken from the app's OWN health-factor bands
// (healthFactorDisplay in components/ui.tsx: < 1.1 reads hf-bad, < 1.6 hf-warn):
// 1.1 is the edge the explorer already paints red, 1.6 the edge of the warning
// band, and 1.3 the middle of it. Anything else is still typeable.
export const HEALTH_FACTOR_PRESETS: readonly number[] = [1.1, 1.3, 1.6]

// One-click USD floors for every "only above" field. The steps are the ones
// people actually name out loud, and every one of them clears the $100 registry
// floor, so a chip can never produce a rule the server refuses.
export const USD_FLOOR_PRESETS: readonly { value: number; label: string }[] = [
  { value: 1_000, label: '$1k' },
  { value: 10_000, label: '$10k' },
  { value: 100_000, label: '$100k' },
  { value: 1_000_000, label: '$1M' },
]

// Quick-adjust steps for a price threshold, as percentages of what the token
// costs NOW. A price alert is almost always "tell me if it moves this far", and
// that is a percentage of the current price rather than an absolute number
// anybody wants to compute. Every step is measured from the live price, so
// tapping two of them in a row does not compound.
export const PRICE_STEP_PCTS: readonly number[] = [-10, -5, 5, 10]

// How a step reads on its chip. A real minus sign, so −5% and +5% are the same
// width and the pair reads as one scale.
export function priceStepLabel(pct: number): string {
  return `${pct < 0 ? '−' : '+'}${Math.abs(pct)}%`
}

// The threshold a step means against a given price. Exact, not rounded: what a
// chip fills in is what the rule watches, the same way "Use current" posts the
// price the page holds rather than the one it displays.
export function priceAtStep(current: number, pct: number): number {
  return current * (1 + pct / 100)
}

// Which way a price alert should watch, given the threshold somebody typed and
// what the token costs now: a threshold ABOVE the current price can only be
// reached by rising, one below it only by falling. A suggestion — the form leaves
// the select in the reader's hands the moment they touch it.
export function suggestPriceDirection(threshold: number, current: number): 'above' | 'below' {
  return threshold >= current ? 'above' : 'below'
}

// Address SHAPE only — SS58 (base58, no 0/O/I/l) or an H160. Canonicalization
// is the server's job; this is what lets a form say "that isn't an address"
// before spending a round trip.
const SS58_RE = /^[1-9A-HJ-NP-Za-km-z]{46,50}$/
const H160_RE = /^0x[0-9a-fA-F]{40}$/
export function isAddressLike(value: string): boolean {
  const a = value.trim()
  return SS58_RE.test(a) || H160_RE.test(a)
}

// Pallet/call/event names are matched case-insensitively by the evaluator, so
// only the shape is constrained.
const PALLET_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/
export function isPalletNameLike(value: string): boolean {
  return PALLET_RE.test(value.trim())
}

export function isNotificationKind(value: unknown): value is NotificationKind {
  return typeof value === 'string' && (NOTIFICATION_KINDS as readonly string[]).includes(value)
}

// Cooldown choices offered by the new-alert form. 0 = every match fires.
export const COOLDOWN_CHOICES: { value: number; label: string }[] = [
  { value: 0, label: 'Every time' },
  { value: 300, label: 'At most every 5 min' },
  { value: 3600, label: 'At most hourly' },
  { value: 86_400, label: 'At most daily' },
]

/* ── account-activity targets ─────────────────────────────────────────────
 *
 * An account-activity rule watches a `target`: one address, a system tag, or
 * one of the viewer's own list tags. The server still accepts (and older rules
 * still carry) the flat `{ address }` shape, so reading a target has to cope
 * with both — every UI comparison and every form goes through these two
 * functions rather than poking at `params.address` directly.
 */

export function readTarget(params: Record<string, unknown>): NotificationTarget | null {
  const raw = params.target
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const t = raw as Record<string, unknown>
    if (t.kind === 'address' && typeof t.address === 'string' && t.address.trim()) {
      return { kind: 'address', address: t.address.trim() }
    }
    if (t.kind === 'tag' && typeof t.tagId === 'string' && t.tagId) return { kind: 'tag', tagId: t.tagId }
    if (t.kind === 'list-tag' && typeof t.listId === 'string' && t.listId && typeof t.tagId === 'string' && t.tagId) {
      return { kind: 'list-tag', listId: t.listId, tagId: t.tagId }
    }
    return null
  }
  // Legacy flat form, written before targets existed.
  const address = params.address
  return typeof address === 'string' && address.trim() ? { kind: 'address', address: address.trim() } : null
}

// The wire form a form/button submits: always the union, never the legacy key.
export function targetParams(target: NotificationTarget): { target: NotificationTarget } {
  return { target }
}

/* ── parameter equivalence ────────────────────────────────────────────────
 *
 * "Is this exact alert already subscribed?" is asked by every subscribe
 * affordance on every surface, against rules the server wrote — which may spell
 * the same subscription differently from the button: a legacy `{ address }`
 * against a `{ target }`, a stored `threshold` against an omitted default, an
 * asset id as a number against a string, phases in a different order. Canonicalizing per kind — and comparing the canonical form,
 * never the raw object — is what makes the subscribed state survive a reload.
 */

// An address is compared case-sensitively as SS58 (base58 is case-significant)
// and case-insensitively as an H160 (hex is not).
function normalizeAddress(value: string): string {
  const a = value.trim()
  return /^0x[0-9a-fA-F]{40}$/.test(a) ? a.toLowerCase() : a
}

// Empty is absent: '', null, undefined and [] all mean "not set" in a rule's
// params, whichever the writer chose. 0 and false are real values and stay.
function isEmpty(value: unknown): boolean {
  return value == null || value === '' || (Array.isArray(value) && value.length === 0)
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue).sort((a, b) => String(a).localeCompare(String(b)))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key]
      if (isEmpty(v)) continue
      out[key] = canonicalValue(v)
    }
    return out
  }
  // A number that travelled as a string ('0' for an asset)
  // is the same parameter as the number itself.
  if (typeof value === 'string') {
    const t = value.trim()
    return /^-?\d+(?:\.\d+)?$/.test(t) ? Number(t) : t
  }
  return value
}

// Per-kind normalization, applied before the generic canonicalizer: the parts
// where two spellings of one subscription differ by more than key order.
function normalizeParams(kind: NotificationKind, params: Record<string, unknown>): Record<string, unknown> {
  const p = { ...params }
  switch (kind) {
    case 'account-activity': {
      const target = readTarget(p)
      const minUsd = Number(p.minUsd ?? 0)
      return {
        target: target && target.kind === 'address' ? { kind: 'address', address: normalizeAddress(target.address) } : target,
        // 'all' is what omitting the category means.
        type: p.type === 'all' ? undefined : p.type,
        action: typeof p.action === 'string' ? p.action.trim() : p.action,
        minUsd: Number.isFinite(minUsd) && minUsd > 0 ? minUsd : undefined,
      }
    }
    case 'health-factor': {
      // Same target union (and the same legacy `{ address }` acceptance) as
      // account-activity, so a stored rule and a fresh button compare equal.
      // The market has a server default too, applied here for the same reason.
      const target = readTarget(p)
      return {
        target: target && target.kind === 'address' ? { kind: 'address', address: normalizeAddress(target.address) } : target,
        threshold: Number(p.threshold ?? HEALTH_FACTOR_DEFAULT),
        market: typeof p.market === 'string' && p.market ? p.market : HEALTH_FACTOR_DEFAULT_MARKET,
      }
    }
    case 'extrinsic':
      return {
        section: String(p.section ?? '').trim().toLowerCase(),
        method: typeof p.method === 'string' ? p.method.trim().toLowerCase() : undefined,
        success: p.success,
        signer: typeof p.signer === 'string' ? normalizeAddress(p.signer) : p.signer,
      }
    case 'event':
      return {
        section: String(p.section ?? '').trim().toLowerCase(),
        method: typeof p.method === 'string' ? p.method.trim().toLowerCase() : undefined,
      }
    // The server fills `dcaStart` in from its schema default, so a stored rule is
    // never byte-identical to what a Notify button asked for. Without the default
    // applied on both sides the button reads "not subscribed" forever — it stays off
    // after a successful create, and clicking again makes a duplicate. Only
    // large-trade has DCA schedules to watch; large-transfer's schema rejects the
    // flag, so nothing is invented for it.
    case 'large-trade':
      return { ...p, dcaStart: p.dcaStart === false ? false : true }
    // The account is an address either way it was spelled; the lead has a server
    // default a bell need not send.
    case 'gov-unvoted':
      return {
        address: typeof p.address === 'string' ? normalizeAddress(p.address) : p.address,
        leadHours: Number(p.leadHours ?? GOV_UNVOTED_LEAD_HOURS.default),
      }
    case 'gov-unlockable':
      return { address: typeof p.address === 'string' ? normalizeAddress(p.address) : p.address }
    // Same reason as above: every security floor has a schema default, so a
    // stored rule carries numbers the "Get notified" button never sent. Without
    // the defaults applied on both sides that button would read "not subscribed"
    // forever. An empty event set is "every event", which is what omitting the
    // key means — the generic canonicalizer already drops it.
    case 'safety':
      return {
        ...p,
        deficitUsd: Number(p.deficitUsd ?? SAFETY_DEFICIT_DEFAULT_USD),
        fusePct: Number(p.fusePct ?? SAFETY_FUSE_DEFAULT_PCT),
        egressPct: Number(p.egressPct ?? SAFETY_EGRESS_DEFAULT_PCT),
        feeMultiplier: Number(p.feeMultiplier ?? SAFETY_FEE_DEFAULT_MULTIPLIER),
        oraclePct: Number(p.oraclePct ?? SAFETY_ORACLE_DEFAULT_PCT),
        jitterPct: Number(p.jitterPct ?? SAFETY_JITTER_DEFAULT_PCT),
      }
    default:
      return p
  }
}

// The comparable form of one rule's parameters: a stable string, so equality is
// a string compare and a fixture can key a map on it.
export function canonicalRuleParams(kind: NotificationKind, params: Record<string, unknown>): string {
  return JSON.stringify(canonicalValue(normalizeParams(kind, params ?? {})))
}

export function sameRuleParams(kind: NotificationKind, a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return canonicalRuleParams(kind, a) === canonicalRuleParams(kind, b)
}

// The rule a subscribe button is really asking about, or undefined. Only the
// kind and its parameters count — a rule's name, channels, cooldown and mute
// state are how the OWNER manages it, not what it subscribes to.
export function findEquivalentRule<R extends { kind: NotificationKind; params: Record<string, unknown> }>(
  rules: readonly R[],
  want: { kind: NotificationKind; params: Record<string, unknown> },
): R | undefined {
  const key = canonicalRuleParams(want.kind, want.params)
  return rules.find(r => r.kind === want.kind && canonicalRuleParams(r.kind, r.params) === key)
}

// How many alerts of one kind the viewer already has ON one token — whatever
// their threshold or direction. Deliberately NOT findEquivalentRule: a second
// price alert at another level, or a lower trade floor, is an ordinary thing to
// want, so the asset page counts subscriptions instead of toggling one exact
// rule. A rule of the same kind with no `assetId` watches every token and is
// not about this asset, so it is not counted — and `assetId` absent must never
// read as asset 0, which is HDX.
export function assetRuleCount<R extends { kind: NotificationKind; params: Record<string, unknown> }>(
  rules: readonly R[],
  kind: NotificationKind,
  assetId: number,
): number {
  return rules.filter(r => {
    if (r.kind !== kind) return false
    const raw = r.params?.assetId
    return raw != null && raw !== '' && Number(raw) === assetId
  }).length
}

// Whether a rule carries a tag target the rules table should draw as a pill.
export function ruleTagTarget(rule: Pick<NotificationRule, 'kind' | 'params'>): NotificationTarget | null {
  if (rule.kind !== 'account-activity' && rule.kind !== 'health-factor') return null
  const target = readTarget(rule.params)
  return target && target.kind !== 'address' ? target : null
}

/* ── removing a rule ──────────────────────────────────────────────────────
 *
 * Deleting an alert cannot be undone and stops delivery immediately, so every
 * surface that offers it — the rules table's Delete, and every "Alerting ✓"
 * toggle on every page — asks first, with the SAME words naming the SAME rule.
 */

// How a rule is named where it is about to be removed: the name its owner gave
// it, else the server's summary — the same two strings, in the same order, the
// rules table leads with.
// A rule's headline reads as a title wherever it is shown, but it comes from two
// places: a name the owner typed, or the server's summary, which is written lowercase
// so it can also sit mid-sentence ("Alerting on trades over $10k"). Capitalising at
// the display site is what makes the list consistent without breaking those uses.
export function ruleHeadline(rule: { name?: string; summary?: string }): string {
  const text = (rule.name || rule.summary || '').trim()
  return text ? text[0].toUpperCase() + text.slice(1) : ''
}

export function ruleSubject(rule: { name?: string; summary?: string }): string {
  return (rule.name || rule.summary || '').trim() || 'this alert'
}

export function deleteRuleConfirmBody(rule: { name?: string; summary?: string }): string {
  return `Delete "${ruleSubject(rule)}"? It stops alerting immediately.`
}

// "Clear inbox" empties the WHOLE history, not the page on screen, so the confirm
// names the stored total — asking to clear 50 and removing 300 is a confirm that
// misled the person who read it. When the two differ it also says how many of them
// the table is actually showing.
export function clearInboxConfirmBody(total: number, shown: number): string {
  const scope = total > shown ? ` (the newest ${shown.toLocaleString('en-US')} are shown)` : ''
  return `Clear all ${total.toLocaleString('en-US')} notification${total === 1 ? '' : 's'}${scope}? Your alerts stay on. The cleared messages cannot be restored.`
}

// How a rule's cooldown reads in the rules list.
export function cooldownLabel(cooldownS: number): string {
  if (!cooldownS) return 'every time'
  if (cooldownS % 86_400 === 0) return `at most every ${cooldownS / 86_400}d`
  if (cooldownS % 3600 === 0) return `at most every ${cooldownS / 3600}h`
  if (cooldownS % 60 === 0) return `at most every ${cooldownS / 60}m`
  return `at most every ${cooldownS}s`
}

// The subscribed state keeps the button's subject — two quick-add buttons both
// reading a bare "Alerting ✓" are indistinguishable. Only the generic labels,
// where the surrounding page IS the subject, collapse to the plain form.
export function subscribedLabel(label: string): string {
  const watching = label.replace(/^Watch\b/, 'Watching')
  if (watching !== label) return `${watching} ✓`
  if (label === 'Get notified' || label === 'Notify') return 'Alerting ✓'
  return `${label} ✓`
}

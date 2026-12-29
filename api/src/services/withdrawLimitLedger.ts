// The global withdraw limit's accumulator, taken apart: which blocks — and inside
// them which cross-chain transactions, bridge calls and fee payments — make up the
// value it holds now. Pure arithmetic and classification; the chain and ClickHouse
// reads that feed it live in withdrawLimitBreakdown.ts.
//
// THE PALLET (pallet-circuit-breaker, `WithdrawLimitAccumulator = (Balance, Moment)`)
// keeps one HDX figure and the timestamp of its last write. Every touch first decays
// it — `try_to_decay_withdraw_limit_accumulator`: decay = Perbill::from_rational(
// min(now − last, window), window).mul_floor(current), both roundings DOWN, at most
// once per block (a second touch in the block sees dt = 0) and not at all while a
// lockdown is armed (`now < WithdrawLockdownUntil`) — then adds an egress
// (`note_egress`) or subtracts an arrival, saturating at zero (`note_deposit`).
// `reset_withdraw_lockdown` writes (0, now). Every write stamps `now`, so the stored
// tuple names the block of its own last change, and the history can be walked
// backwards one change at a time.
//
// THE LEDGER. For each block that changed the value, the block's NET contribution
// is exact: new value − the previous value decayed by the block's step. Carried
// forward, a contribution shrinks by every later step's factor (1 − parts/1e9), so
// what it still accounts for now is net × Π(later factors). A block that leaves the
// value at zero has absorbed everything before it, so the ledger starts after the
// last such block; with no zero in reach, it starts where the older remainder has
// decayed below RETENTION_FACTOR, and that remainder is carried as one explicit
// "opening balance" line rather than dropped. The integer floors of the carry are
// collected in one rounding line, so the lines sum to the chain's figure exactly.
//
// ATTRIBUTION. The chain emits nothing per contribution, so a block's net is split
// over the operations its events show the runtime's hooks counting
// (runtime/hydradx/src/circuit_breaker.rs and the XCM netting in xcm.rs): withdrawals
// of an accounted asset and transfers into an egress account add, deposits of an
// External asset (a Local one only into an egress account) and transfers of a Local
// asset out of an egress account subtract, and an inbound XCM message nets its own
// withdrawals against its deposits. One candidate in a block takes the whole net —
// exact. Several split it by their HDX value at the hour's close (the runtime prices
// through the ten-minute oracle, which nothing indexes; the hourly close is its
// indexed stand-in), so the split is approximate and says so; what the candidates
// cannot explain stays an explicit unexplained line.

export const PERBILL = 1_000_000_000n
// A contribution whose remaining factor has fallen below this is folded into the
// opening balance: 1e-4 of the limit is 2,500 HDX at today's 25M, and nothing older
// than that changes the picture a reader is looking at.
export const RETENTION_FACTOR_PPB = 100_000n // 1e-4 of PERBILL
// Fixed-point scale of the carried factors.
export const FACTOR_SCALE = 10n ** 27n

export const TREASURY_ACCOUNT = '0x6d6f646c70792f74727372790000000000000000000000000000000000000000'
// Module (`modl`), sibling (`sibl`) and child (`para`) accounts: never an inbound
// message's beneficiary (the XCM credit walk's own rule).
const RESERVED_ACCOUNT_RE = /^0x(6d6f646c|7369626c|70617261)/

// ── the pallet's arithmetic ───────────────────────────────────────────────────

/** `Perbill::from_rational(p, q)`: parts = floor(p × 1e9 / q), p ≤ q. */
export function perbillFromRational(p: bigint, q: bigint): bigint {
  if (q <= 0n) return 0n
  if (p >= q) return PERBILL
  if (p <= 0n) return 0n
  return (p * PERBILL) / q
}

/** The decay step's parts for a touch `dtMs` after the last write, or 0 when none applies. */
export function decayParts(dtMs: number, windowMs: number, lockedDown: boolean): bigint {
  if (lockedDown || windowMs < 1 || !(dtMs > 0)) return 0n
  return perbillFromRational(BigInt(Math.min(dtMs, windowMs)), BigInt(windowMs))
}

/** `current − Perbill(parts).mul_floor(current)`. */
export function applyDecay(valueRaw: bigint, parts: bigint): bigint {
  if (parts <= 0n || valueRaw <= 0n) return valueRaw
  const decay = (valueRaw * parts) / PERBILL
  return valueRaw > decay ? valueRaw - decay : 0n
}

/** The stored accumulator as the pallet would see it at `nowMs`, before any new charge. */
export function decayedAccumulatorAt(valueRaw: bigint, lastUpdateMs: number, nowMs: number, windowMs: number, lockedDown: boolean): bigint {
  return applyDecay(valueRaw, decayParts(nowMs - lastUpdateMs, windowMs, lockedDown))
}

// ── the ledger ────────────────────────────────────────────────────────────────

/** One block whose end-of-block accumulator differs from its parent's. */
export interface LedgerStep {
  block: number
  /** The stored stamp: the `now` of the block's last touch. */
  timestampMs: number
  valueRaw: bigint
  prevValueRaw: bigint
  prevTimestampMs: number
  /**
   * The block's own and its parent's timestamps. pallet-timestamp sets `now` in the
   * block's first extrinsic, so a touch in `on_initialize` (an inbound XCM message) is
   * stamped with the parent's time, and a block touched both there and later decays
   * twice: once to the parent's time, again to its own.
   */
  blockTimestampMs: number
  parentTimestampMs: number
  /** The block touched the accumulator in its `Initialization` phase. */
  initTouch: boolean
  /** The window in force (GlobalWithdrawLimitConfig at the parent block). */
  windowMs: number
  /** A lockdown armed at the parent block that still held at this block's timestamp. */
  lockedDown: boolean
}

export interface StepNet {
  /** The decay steps this block applied to the previous value, in order (none, one or two). */
  parts: bigint[]
  /** The previous value after those steps. */
  decayedPrevRaw: bigint
  /** Exact: what the block's own operations moved the value by (an early part net of the block's own later step). */
  netRaw: bigint
  /** The value ended at zero: everything before it is absorbed. */
  wipe: boolean
}

export function stepDecayParts(s: LedgerStep): bigint[] {
  if (s.timestampMs <= s.prevTimestampMs) return []
  const twoTouches = s.initTouch && s.timestampMs === s.blockTimestampMs
    && s.parentTimestampMs > s.prevTimestampMs && s.parentTimestampMs < s.blockTimestampMs
  if (!twoTouches) return [decayParts(s.timestampMs - s.prevTimestampMs, s.windowMs, s.lockedDown)]
  return [
    decayParts(s.parentTimestampMs - s.prevTimestampMs, s.windowMs, s.lockedDown),
    decayParts(s.blockTimestampMs - s.parentTimestampMs, s.windowMs, s.lockedDown),
  ]
}

export function stepNet(s: LedgerStep): StepNet {
  const parts = stepDecayParts(s)
  let decayedPrevRaw = s.prevValueRaw
  for (const p of parts) decayedPrevRaw = applyDecay(decayedPrevRaw, p)
  return { parts, decayedPrevRaw, netRaw: s.valueRaw - decayedPrevRaw, wipe: s.valueRaw === 0n }
}

/**
 * The factor every contribution made before `steps[i]` keeps through steps[i..] and
 * the final step to now: suffix[i] = Π_{j ≥ i} Π_k (1 − parts_jk / 1e9) × (1 − nowParts/1e9),
 * scaled by FACTOR_SCALE; suffix[steps.length] is the now-step alone.
 */
export function suffixFactors(parts: readonly (readonly bigint[])[], nowParts: bigint): bigint[] {
  const out = new Array<bigint>(parts.length + 1)
  let f = (FACTOR_SCALE * (PERBILL - nowParts)) / PERBILL
  out[parts.length] = f
  for (let i = parts.length - 1; i >= 0; i--) {
    for (const p of parts[i]) f = (f * (PERBILL - p)) / PERBILL
    out[i] = f
  }
  return out
}

export const carry = (raw: bigint, factor: bigint): bigint => (raw * factor) / FACTOR_SCALE

/**
 * Where the retained ledger may start: after the last step that ended at zero, and no
 * earlier than the first step whose contributions still keep RETENTION_FACTOR of their
 * size. Returns the index of the first step to keep.
 */
export function retainFrom(steps: readonly LedgerStep[], nets: readonly StepNet[], nowParts: bigint): number {
  let from = 0
  for (let i = steps.length - 1; i >= 0; i--) if (nets[i].wipe) { from = i + 1; break }
  const suffix = suffixFactors(nets.map(n => n.parts), nowParts)
  const minFactor = (FACTOR_SCALE * RETENTION_FACTOR_PPB) / PERBILL
  // A step's own net is carried by suffix[i + 1]; once that is below the floor so is
  // every older step's, because the factors only shrink going back.
  while (from < steps.length && suffix[from + 1] < minFactor) from++
  return from
}

// ── chain decoding ────────────────────────────────────────────────────────────

// `AssetDetails { name: Option<BoundedVec<u8>>, asset_type: AssetType, … }`: the type
// is the byte after the optional name.
export function decodeAssetType(hex: string): number | null {
  const b = Uint8Array.from(Buffer.from(hex.replace(/^0x/, ''), 'hex'))
  if (!b.length) return null
  let off = 1
  if (b[0] === 1) {
    const mode = b[1] & 3
    let len: number
    if (mode === 0) { len = b[1] >> 2; off = 2 } else if (mode === 1) { len = (b[1] | (b[2] << 8)) >> 2; off = 3 } else if (mode === 2) { len = ((b[1] | (b[2] << 8) | (b[3] << 16) | (b[4] << 24)) >>> 2); off = 5 } else return null
    off += len
  } else if (b[0] !== 0) return null
  return off < b.length ? b[off] : null
}
// ── attribution ───────────────────────────────────────────────────────────────

export type GlobalCategory = 'local' | 'external'

export interface LedgerEvent {
  eventIndex: number
  extrinsicIndex: number | null
  phase: string
  name: string
  args: Record<string, unknown>
}

export interface AttributionContext {
  /** `global_asset_category`: the override, else External for registry External/Erc20 assets, else not accounted. */
  category(assetId: number): GlobalCategory | null
  /** A registry `Erc20` asset: its balance lives in a contract, and its orml-tokens rows are reserve receipts. */
  boundErc20(assetId: number): boolean
  isEgress(accountId: string): boolean
  /** The accounts governance has transaction fees paid to in the block, beside the treasury (feeReceivers.ts). */
  feeReceivers?: ReadonlySet<string>
  /** HDX planck an `amount` of `assetId` was worth in the hour starting `hourSec`, or null when unpriced. */
  valueHdx(assetId: number, amount: bigint, hourSec: number): bigint | null
}

export type ContributionKind = 'xcm-in' | 'xcm-out' | 'evm' | 'extrinsic' | 'hook' | 'fee' | 'unexplained'

export interface OpRef {
  eventIndex: number
  assetId: number
  amount: bigint
  /** +1 adds to the accumulator (egress), −1 subtracts (arrival). */
  sign: 1 | -1
  /** The account the operation is about: who withdrew or sent, who received. */
  party: string
  counterparty: string | null
  op: 'withdraw' | 'deposit' | 'transfer'
  estHdx: bigint | null
}

export interface Candidate {
  kind: Exclude<ContributionKind, 'unexplained'>
  /** The phase it executed in: an `Initialization` touch is stamped with the parent block's time. */
  phase: string
  extrinsicIndex: number | null
  /** The event the contribution is addressed by: an inbound message's beneficiary credit, else its principal operation. */
  eventIndex: number | null
  /** An inbound message's beneficiary credit as the activity feed's walk finds it (its row's event), if any. */
  creditEventIndex: number | null
  barrierEventIndex: number | null
  /** An inbound message's origin (MessageQueue.Processed `origin`). */
  origin: { kind: string; paraId: number | null } | null
  account: string | null
  /** The account the value moved to or came from across the boundary, when an egress sink names it. */
  sink: string | null
  principal: OpRef | null
  ops: OpRef[]
  /** Σ of the ops' signed HDX estimates; null when any op is unpriced. */
  estHdx: bigint | null
  /** The EVM contracts that logged in its execution context (lowercase H160), to name a bridge by. */
  contracts: string[]
}

const XCM_BARRIERS = new Set(['MessageQueue.Processed'])
const XCM_SEND_MARKERS = new Set(['XcmpQueue.XcmpMessageSent', 'PolkadotXcm.Sent', 'PolkadotXcm.Attempted', 'XTokens.TransferredAssets', 'XTokens.TransferredMultiAssets', 'ParachainSystem.UpwardMessageSent'])
// The inbound credit walk's vocabulary (xcmWalkEvents.ts): what a message credits and
// what the executor emits between those credits and the barrier.
const XCM_IN_WALK = new Set(['Currencies.Deposited', 'Tokens.Deposited', 'Balances.Deposit', 'Balances.Issued', 'Balances.Endowed', 'Tokens.Endowed', 'Balances.Minted', 'System.NewAccount'])
const XCM_IN_CREDIT = new Set(['Currencies.Deposited', 'Tokens.Deposited', 'Balances.Deposit'])

/** Every event name the attribution reads; anything else is irrelevant to it. */
export const ATTRIBUTION_EVENT_NAMES = [
  'Tokens.Deposited', 'Tokens.Withdrawn', 'Tokens.Transfer',
  'Currencies.Deposited', 'Currencies.Withdrawn', 'Currencies.Transferred',
  'Balances.Deposit', 'Balances.Withdraw', 'Balances.Transfer', 'Balances.Minted', 'Balances.Burned',
  'Balances.Issued', 'Balances.Endowed', 'Tokens.Endowed', 'System.NewAccount',
  'TransactionPayment.TransactionFeePaid', 'Ethereum.Executed',
  'MessageQueue.Processed', ...XCM_SEND_MARKERS,
  // Crossed by the inbound credit walk; read so the walk here stops where the feed's does.
  'PolkadotXcm.AssetsTrapped', 'PolkadotXcm.AssetsClaimed', 'PolkadotXcm.FeesPaid', 'EVM.Log',
]
const WALK_CROSSABLE = new Set(['PolkadotXcm.AssetsTrapped', 'PolkadotXcm.AssetsClaimed', 'PolkadotXcm.FeesPaid', 'EVM.Log'])

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v.toLowerCase() : null)
function big(v: unknown): bigint | null {
  if (typeof v === 'string' && /^\d+$/.test(v)) return BigInt(v)
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return BigInt(v)
  return null
}
function assetOf(args: Record<string, unknown>): number | null {
  const v = args.currencyId ?? args.currency_id
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null
}

interface RawOp {
  eventIndex: number
  op: 'withdraw' | 'deposit' | 'transfer'
  assetId: number
  amount: bigint
  who: string | null
  from: string | null
  to: string | null
  /** Did this move go through pallet-currencies (whose hooks the limit lives in)? */
  hooked: boolean
  underlying: 'tokens' | 'balances' | 'currencies'
}

// The balance moves of one execution context, one per operation: pallet-currencies'
// MultiCurrency path emits the underlying pallet's event and then its own
// `Currencies.*` twin; its fungibles path (and the EVM fee adapter) only the
// underlying one; an ERC-20-bound asset only `Currencies.*` (its orml-tokens rows are
// the currency reserve's receipts, moved directly, which no hook sees). orml-tokens is
// otherwise reached through pallet-currencies everywhere in the runtime, so a Tokens
// event is a hooked move. Native HDX is also moved by pallets holding `Balances`
// directly, which no hook sees: a plain Balances.Deposit/Withdraw/Transfer counts only
// with its Currencies twin, while Balances.Minted/Burned are the fungibles path's.
function balanceOps(events: readonly LedgerEvent[], ctx: Pick<AttributionContext, 'boundErc20'>): RawOp[] {
  const ops: RawOp[] = []
  for (const e of events) {
    const a = e.args
    const amount = big(a.amount)
    if (amount == null || amount === 0n) continue
    switch (e.name) {
      case 'Tokens.Deposited': case 'Tokens.Withdrawn': {
        const assetId = assetOf(a); if (assetId == null || ctx.boundErc20(assetId)) break
        ops.push({ eventIndex: e.eventIndex, op: e.name === 'Tokens.Deposited' ? 'deposit' : 'withdraw', assetId, amount, who: str(a.who), from: null, to: null, hooked: true, underlying: 'tokens' })
        break
      }
      case 'Tokens.Transfer': {
        const assetId = assetOf(a); if (assetId == null || ctx.boundErc20(assetId)) break
        ops.push({ eventIndex: e.eventIndex, op: 'transfer', assetId, amount, who: null, from: str(a.from), to: str(a.to), hooked: true, underlying: 'tokens' })
        break
      }
      case 'Balances.Minted': case 'Balances.Burned':
        ops.push({ eventIndex: e.eventIndex, op: e.name === 'Balances.Minted' ? 'deposit' : 'withdraw', assetId: 0, amount, who: str(a.who), from: null, to: null, hooked: true, underlying: 'balances' })
        break
      case 'Balances.Deposit': case 'Balances.Withdraw':
        ops.push({ eventIndex: e.eventIndex, op: e.name === 'Balances.Deposit' ? 'deposit' : 'withdraw', assetId: 0, amount, who: str(a.who), from: null, to: null, hooked: false, underlying: 'balances' })
        break
      case 'Balances.Transfer':
        ops.push({ eventIndex: e.eventIndex, op: 'transfer', assetId: 0, amount, who: null, from: str(a.from), to: str(a.to), hooked: false, underlying: 'balances' })
        break
      case 'Currencies.Deposited': case 'Currencies.Withdrawn': case 'Currencies.Transferred': {
        const assetId = assetOf(a); if (assetId == null) break
        const op = e.name === 'Currencies.Deposited' ? 'deposit' : e.name === 'Currencies.Withdrawn' ? 'withdraw' : 'transfer'
        const who = str(a.who), from = str(a.from), to = str(a.to)
        // The twin is the nearest unclaimed underlying event before it naming the same move.
        let twin: RawOp | undefined
        for (let i = ops.length - 1; i >= 0; i--) {
          const o = ops[i]
          if (o.underlying === 'currencies' || o.op !== op || o.assetId !== assetId || o.amount !== amount) continue
          if (op === 'transfer' ? (o.from === from && o.to === to) : o.who === who) { twin = o; break }
        }
        if (twin) { twin.hooked = true; twin.underlying = 'currencies' }
        else ops.push({ eventIndex: e.eventIndex, op, assetId, amount, who, from, to, hooked: true, underlying: 'currencies' })
        break
      }
    }
  }
  return ops.filter(o => o.hooked)
}

interface Context { key: string; extrinsicIndex: number | null; events: LedgerEvent[]; barrier: LedgerEvent | null }

// Execution contexts in event order: each extrinsic, each inbound message (the hook
// events up to and including its barrier) and the hook events around them.
export function executionContexts(events: readonly LedgerEvent[]): Context[] {
  const sorted = [...events].sort((a, b) => a.eventIndex - b.eventIndex)
  const out: Context[] = []
  let hook: Context | null = null
  const byExtrinsic = new Map<number, Context>()
  for (const e of sorted) {
    if (e.extrinsicIndex != null) {
      let c = byExtrinsic.get(e.extrinsicIndex)
      if (!c) { c = { key: `x${e.extrinsicIndex}`, extrinsicIndex: e.extrinsicIndex, events: [], barrier: null }; byExtrinsic.set(e.extrinsicIndex, c); out.push(c) }
      c.events.push(e)
      continue
    }
    if (!hook || hook.barrier || hook.key.split(':')[1] !== e.phase) {
      hook = { key: `h:${e.phase}:${e.eventIndex}`, extrinsicIndex: null, events: [], barrier: null }
      out.push(hook)
    }
    hook.events.push(e)
    if (XCM_BARRIERS.has(e.name)) { hook.barrier = e; hook.key = `m:${e.eventIndex}` }
  }
  return out
}

// The beneficiary credit of an inbound message, as the feed's walk finds it: back from
// the barrier over the deposit family and the executor's own events, the first
// recipient that is not a module or sovereign account.
function inboundCreditEvent(ctx: Context): LedgerEvent | null {
  if (!ctx.barrier) return null
  const byIndex = new Map(ctx.events.map(e => [e.eventIndex, e]))
  for (let idx = ctx.barrier.eventIndex - 1; idx >= 0; idx--) {
    const e = byIndex.get(idx)
    if (!e) break
    if (XCM_IN_WALK.has(e.name)) {
      const who = str(e.args.who)
      if (XCM_IN_CREDIT.has(e.name) && who && !RESERVED_ACCOUNT_RE.test(who)) return e
      continue
    }
    if (WALK_CROSSABLE.has(e.name)) continue
    break
  }
  return null
}

// Whose operation it is. A bridge contract burns what its caller just transferred to
// it (a Wormhole NTT send: the user's transfer into the manager, then the manager's
// burn) and mints to itself what it then passes on, so a burn or mint that exactly
// passes through such a transfer in the same context belongs to the account on the
// other side of it.
function partyOf(o: RawOp, sign: 1 | -1, ops: readonly RawOp[]): string {
  if (o.op === 'transfer') return (sign > 0 ? o.from : o.to) ?? ''
  if (!o.who) return ''
  const through = sign > 0
    ? ops.filter(t => t.op === 'transfer' && t.eventIndex < o.eventIndex && t.to === o.who && t.assetId === o.assetId && t.amount === o.amount).at(-1)?.from
    : ops.find(t => t.op === 'transfer' && t.eventIndex > o.eventIndex && t.from === o.who && t.assetId === o.assetId && t.amount === o.amount)?.to
  return through ?? o.who
}

function opRef(o: RawOp, sign: 1 | -1, ctx: AttributionContext, hourSec: number, ops: readonly RawOp[]): OpRef {
  const party = partyOf(o, sign, ops)
  const counterparty = o.op === 'transfer' ? (sign > 0 ? o.to : o.from) : null
  const v = ctx.valueHdx(o.assetId, o.amount, hourSec)
  return { eventIndex: o.eventIndex, assetId: o.assetId, amount: o.amount, sign, party, counterparty, op: o.op, estHdx: v == null ? null : BigInt(sign) * v }
}

// The fees a signed call pays in a non-native asset. MultiTransactionPayment and the
// EVM fee adapter both withdraw the fee with the limit switched off
// (`IgnoreWithdrawLimit`), then hand back the unused part to the payer and the rest
// to the treasury through the ordinary hooked deposit path — so the deposits count
// and the withdrawal does not. A fee is recognised by its arithmetic, which makes
// nested calls (a permit dispatching several EVM calls, each charged on its own)
// unambiguous: a withdrawal (asset, payer, x) followed by a treasury deposit of x,
// or by a refund r to the payer and then a treasury deposit t with r + t = x; a set
// fee receiver's deposit reads as the treasury's. Each treasury deposit is paired with the nearest unpaired withdrawal before it.
export function feeLegs(ops: readonly { eventIndex: number; op: string; assetId: number; amount: bigint; who: string | null }[], receivers?: ReadonlySet<string>): { withdrawals: Set<number>; deposits: Set<number>; payerOf: Map<number, string> } {
  const withdrawals = new Set<number>(), deposits = new Set<number>(), payerOf = new Map<number, string>()
  for (const t of ops) {
    if (t.op !== 'deposit' || !t.who || (t.who !== TREASURY_ACCOUNT && !receivers?.has(t.who)) || deposits.has(t.eventIndex)) continue
    const before = ops.filter(w => w.op === 'withdraw' && w.who && w.assetId === t.assetId && w.eventIndex < t.eventIndex && !withdrawals.has(w.eventIndex))
    for (let i = before.length - 1; i >= 0; i--) {
      const w = before[i]
      if (w.amount === t.amount) {
        withdrawals.add(w.eventIndex); deposits.add(t.eventIndex); payerOf.set(t.eventIndex, w.who!)
        break
      }
      const refunds = ops.filter(r => r.op === 'deposit' && r.who === w.who && r.assetId === t.assetId && r.eventIndex > w.eventIndex && r.eventIndex < t.eventIndex && !deposits.has(r.eventIndex))
      const r = refunds[refunds.length - 1]
      if (r && r.amount + t.amount === w.amount) {
        withdrawals.add(w.eventIndex); deposits.add(t.eventIndex); deposits.add(r.eventIndex)
        payerOf.set(t.eventIndex, w.who!); payerOf.set(r.eventIndex, w.who!)
        break
      }
    }
  }
  return { withdrawals, deposits, payerOf }
}

/** The candidates the runtime's hooks would have counted in one block, in event order. */
export function blockCandidates(events: readonly LedgerEvent[], ctx: AttributionContext, hourSec: number): Candidate[] {
  const out: Candidate[] = []
  for (const c of executionContexts(events)) {
    const inMessage = c.barrier != null
    const ops = balanceOps(c.events, ctx)
    if (!ops.length) continue
    const names = new Set(c.events.map(e => e.name))
    const counted: { ref: OpRef; fee: boolean }[] = []
    const fees = inMessage ? null : feeLegs(ops, ctx.feeReceivers)
    let feePayer: string | null = null
    for (const o of ops) {
      if (fees?.withdrawals.has(o.eventIndex)) continue
      const cat = ctx.category(o.assetId)
      if (cat == null) continue
      if (o.op === 'withdraw') {
        counted.push({ ref: opRef(o, 1, ctx, hourSec, ops), fee: false })
      } else if (o.op === 'deposit') {
        const toEgress = !!o.who && ctx.isEgress(o.who)
        // Inside a message every deposit of an accounted asset is buffered against its
        // withdrawals, except one into an egress account (real egress, not compensated).
        const countsIn = inMessage ? !toEgress : (cat === 'external' || toEgress)
        if (!countsIn) continue
        const fee = !!fees?.deposits.has(o.eventIndex)
        if (fee) feePayer ??= fees!.payerOf.get(o.eventIndex) ?? null
        counted.push({ ref: opRef(o, -1, ctx, hourSec, ops), fee })
      } else {
        const fromEgress = !!o.from && ctx.isEgress(o.from)
        const toEgress = !!o.to && ctx.isEgress(o.to)
        if (fromEgress && toEgress) continue
        if (toEgress) counted.push({ ref: opRef(o, 1, ctx, hourSec, ops), fee: false })
        else if (fromEgress && cat === 'local') counted.push({ ref: opRef(o, -1, ctx, hourSec, ops), fee: false })
      }
    }
    if (!counted.length) continue
    const kind: Candidate['kind'] = inMessage ? 'xcm-in'
      : c.extrinsicIndex == null ? 'hook'
        : [...XCM_SEND_MARKERS].some(n => names.has(n)) ? 'xcm-out'
          : names.has('Ethereum.Executed') ? 'evm' : 'extrinsic'
    const origin = c.barrier ? originOf(c.barrier) : null
    const credit = inboundCreditEvent(c)
    const phase = c.events[0].phase
    const contracts = [...new Set(c.events.filter(e => e.name === 'EVM.Log').map(e => str(e.args.address)).filter((a): a is string => !!a))]
    const main = counted.filter(x => !x.fee).map(x => x.ref)
    const fee = counted.filter(x => x.fee).map(x => x.ref)
    if (main.length) {
      const principal = largest(main)
      const account = kind === 'xcm-in' ? (str(credit?.args.who) ?? principal.party) : principal.party
      out.push({
        kind, phase, extrinsicIndex: c.extrinsicIndex, eventIndex: credit?.eventIndex ?? principal.eventIndex,
        creditEventIndex: credit?.eventIndex ?? null, barrierEventIndex: c.barrier?.eventIndex ?? null, origin, account: account || null,
        sink: main.find(r => r.counterparty && ctx.isEgress(r.counterparty))?.counterparty ?? null,
        principal, ops: main, estHdx: sumEst(main), contracts,
      })
    }
    if (fee.length) {
      const principal = largest(fee)
      out.push({
        kind: 'fee', phase, extrinsicIndex: c.extrinsicIndex, eventIndex: principal.eventIndex, creditEventIndex: null, barrierEventIndex: null, origin: null,
        account: feePayer ?? principal.party, sink: null, principal, ops: fee, estHdx: sumEst(fee), contracts: [],
      })
    }
  }
  return out
}

function originOf(barrier: LedgerEvent): { kind: string; paraId: number | null } {
  const o = barrier.args.origin as { __kind?: unknown; value?: unknown } | undefined
  const kind = typeof o?.__kind === 'string' ? o.__kind : 'Unknown'
  const paraId = typeof o?.value === 'number' ? o.value : null
  return { kind, paraId }
}

const absBig = (v: bigint): bigint => (v < 0n ? -v : v)
function largest(refs: OpRef[]): OpRef {
  // By estimated value; an unpriced op ranks by nothing and loses to any priced one.
  return refs.reduce((best, r) => {
    const a = best.estHdx == null ? -1n : absBig(best.estHdx)
    const b = r.estHdx == null ? -1n : absBig(r.estHdx)
    return b > a ? r : best
  })
}
function sumEst(refs: OpRef[]): bigint | null {
  let s = 0n
  for (const r of refs) { if (r.estHdx == null) return null; s += r.estHdx }
  return s
}

export interface Allocation {
  candidate: Candidate | null
  /** The candidate's share of the block's exact net (HDX planck, signed). */
  shareRaw: bigint
  /** Exact when this one candidate explains the whole block. */
  exact: boolean
}

// How far the candidates' estimates may sit from the exact net and still have the
// difference spread over them rather than stated as unexplained: a quarter of the
// larger side plus 1 HDX (fees and rounding up per operation make small gaps routine).
const TOLERANCE_NUM = 1n, TOLERANCE_DEN = 4n
const TOLERANCE_FLOOR = 10n ** 12n

function withinTolerance(gap: bigint, scale: bigint): boolean {
  return absBig(gap) * TOLERANCE_DEN <= scale * TOLERANCE_NUM + TOLERANCE_FLOOR * TOLERANCE_DEN
}

/**
 * Splits a block's exact net over its candidates. The shares always sum to the net:
 * whatever the candidates cannot explain is returned as a candidate-less line.
 */
export function allocateNet(netRaw: bigint, candidates: readonly Candidate[]): Allocation[] {
  if (!candidates.length) return netRaw === 0n ? [] : [{ candidate: null, shareRaw: netRaw, exact: false }]
  if (candidates.length === 1) {
    const c = candidates[0]
    // One candidate takes the block — unless its own value says it cannot be all of it
    // (an operation the events do not show moved the rest).
    if (c.estHdx == null || withinTolerance(netRaw - c.estHdx, absBig(netRaw) > absBig(c.estHdx) ? absBig(netRaw) : absBig(c.estHdx))) {
      return [{ candidate: c, shareRaw: netRaw, exact: true }]
    }
    return [{ candidate: c, shareRaw: c.estHdx, exact: false }, { candidate: null, shareRaw: netRaw - c.estHdx, exact: false }]
  }
  const priced = candidates.filter(c => c.estHdx != null)
  const unpriced = candidates.filter(c => c.estHdx == null)
  let pricedSum = 0n, pricedAbs = 0n
  for (const c of priced) { pricedSum += c.estHdx!; pricedAbs += absBig(c.estHdx!) }
  if (unpriced.length === 1) {
    // The one candidate without a price takes what the priced ones leave.
    return [...priced.map(c => ({ candidate: c, shareRaw: c.estHdx!, exact: false })), { candidate: unpriced[0], shareRaw: netRaw - pricedSum, exact: false }]
  }
  const gap = netRaw - pricedSum
  const out: Allocation[] = []
  if (unpriced.length === 0 && pricedAbs > 0n && withinTolerance(gap, absBig(netRaw) > pricedAbs ? absBig(netRaw) : pricedAbs)) {
    // Spread the gap over the candidates by the size of each; the last takes the
    // integer remainder so the shares sum to the net exactly.
    let given = 0n
    priced.forEach((c, i) => {
      const share = i === priced.length - 1 ? netRaw - given : c.estHdx! + (gap * absBig(c.estHdx!)) / pricedAbs
      given += share
      out.push({ candidate: c, shareRaw: share, exact: false })
    })
    return out
  }
  for (const c of priced) out.push({ candidate: c, shareRaw: c.estHdx!, exact: false })
  for (const c of unpriced) out.push({ candidate: c, shareRaw: 0n, exact: false })
  if (gap !== 0n) out.push({ candidate: null, shareRaw: gap, exact: false })
  return out
}

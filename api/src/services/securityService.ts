import { chDateTime } from './clickhouseTime.ts'
import type { ClickHouseClient } from '../db/client.ts'
import { u8aToHex, hexToU8a } from '@polkadot/util'
import { storagePrefix, twox64Concat, u32At, u32Le, u64At, u128At } from './chainPrimitives.ts'
// The Omnipool hub asset (H2O) is exempt from every per-block limit and cannot
// have one; its id comes from the module that owns the Omnipool's own math.
import { HUB_ASSET_ID } from './lpMath.ts'
import { nodeFetch } from './nodeGate.ts'
import { substrateStorageBatch, substrateAllKeys, SUBSTRATE_RPC_URL } from './substrateRpc.ts'
import { loadPinnedBlock } from './pinnedBlock.ts'
import { cacheRefresh, cachedSwr } from './cache.ts'
import { RareEventLedger, type RareEventRow } from './rareEventLedger.ts'
import { MS_PER_DAY, nominalBlockMsMismatch, resolveParaBlockTime, type BlockTimeSource, type ResolvedBlockTime } from './blockTime.ts'
import { runtimeCircuitBreakerDefaults } from './runtimeConstants.ts'
import { accountRef, ensurePrices, mmMarkets, parachainName, type AccountRef, type AssetRef, type PriceInfo } from './explorerService.ts'
import { usdOfRaw } from './assetValue.ts'
import { assetIdFromMmAddress, displayDescriptor } from './explorerAssets.ts'
import { compactAmount, shortAddress } from '../notifications/render.ts'
import { loadCurrentPools, tradableFlags } from './poolService.ts'
import { resolveModuleError } from './runtimeErrorNames.ts'
import { getWormholeManagers, getWormholeSummary, type WormholeManagerRef, type WormholeSummary } from './wormholeNttService.ts'
import { parseNttLimitUpdate, parseNttPauseEvent, parseNttQueuedTransfer, TOPIC, wormholeChainName } from './wormholeNtt.ts'
import { decayedAccumulatorAt } from './withdrawLimitLedger.ts'

// The Security dashboard: Hydration's circuit breakers, freezes and the origins
// that can lift them.
//
// The chain's safety machinery is four independent subsystems plus the pause
// filter, and each needs a different source:
//
//   1. Global withdraw limit (egress) — a chain-wide HDX cap over a decaying
//      6h window. Only readable from chain state, so it comes from the RPC
//      snapshot below.
//   2. Per-asset deposit fuses — every orml-tokens mint is measured against the
//      asset's registry `xcm_rate_limit` over a one-day period, which the
//      runtime expresses as a block count derived from its slot time (43 200
//      blocks at 2s; see fusePeriodFromBlockTime). The limit is reconstructed
//      from indexed AssetRegistry events; the baseline and the lockdown state
//      are chain state.
//   3. Omnipool per-block trade/liquidity limits — a fraction of the asset's
//      reserve at the block's first guarded touch. The fractions are chain state
//      (the runtime's metadata defaults when unset); the reserves come from the
//      block snapshot.
//   4. Paused calls — TransactionPause emits an event on every state change, so
//      the ledger of pauses is exactly reconstructible from raw. Chain state is
//      still read as the authority, and the two are expected to agree.
//
// Everything historical (lockdowns, limit changes, tradability flips, breaker
// trips) is indexed and read from ClickHouse. The three intra-block accumulators
// the pallet keeps (`Allowed*PerAsset`) are cleared in `on_finalize`, so they are
// never visible at a block boundary and are deliberately not read.

let client: ClickHouseClient
export function initSecurityService(c: ClickHouseClient): void { client = c }

// ────────────────────────────────────────────────────────────────────────────
// The deposit fuse's period
//
// `pallet_circuit_breaker::Config::Period = DAYS` (runtime/hydradx/src/assets.rs),
// and `DAYS` is `86 400 000 / MILLISECS_PER_BLOCK`: one nominal day of blocks,
// 14 400 on the 6s runtime and 43 200 since the 2s one (spec 440, block
// 13,762,621 — the same upgrade restated treasury.spendPeriod 14 400 → 43 200).
// The pallet publishes no `Period` constant — verified on specs 435 and 443,
// `api.consts.circuitBreaker` holds only the three default limit rationals —
// so the period is DERIVED from the runtime's nominal block time, which
// runtimeConstants.ts reads out of two metadata constants that do track it
// (system.blockHashCount, gigaHdx.cooldownPeriod) and blockTime.ts infers
// from the indexed pace when the node is unreachable. A runtime upgrade is
// followed within one resolution cache window (5 min) with no operator action.
//
// This replaced an env pin (SECURITY_FUSE_PERIOD_BLOCKS = 14 400) that nobody
// moved at the upgrade: for ~1.27M blocks every fuse whose period had started
// more than 14 400 blocks earlier read `expired` while it was still active,
// with its used/headroom figures shown as a fresh period.
// ────────────────────────────────────────────────────────────────────────────
export interface FusePeriod {
  blocks: number
  source: BlockTimeSource
}
export function fusePeriodFromBlockTime(resolved: ResolvedBlockTime): FusePeriod {
  return { blocks: Math.round(MS_PER_DAY / resolved.nominalMs), source: resolved.source }
}

// What an operator should hear about the period, or null while it rests on an
// established block time. A HELD resolution is the one case that deserves a
// line: the verdicts are being served on a value nothing could confirm.
//   measuredMs null   neither metadata nor a usable measurement — the period
//                     is UNVERIFIED, which is not the same as "matches";
//   measuredMs set    the sample was out of band (a stall, a burst), so the
//                     resolution refused to move; the sample is worth seeing.
export function fusePeriodWarning(resolved: ResolvedBlockTime): string | null {
  if (resolved.source !== 'held') return null
  const { blocks } = fusePeriodFromBlockTime(resolved)
  if (resolved.measuredMs == null) {
    return `[security] FUSE PERIOD UNVERIFIED: runtime metadata is unavailable and the chain could not be measured, `
      + `so the deposit-fuse period is held at ${blocks} blocks (${resolved.nominalMs}ms/block) unconfirmed. Retrying on the next refresh.`
  }
  const anomaly = nominalBlockMsMismatch(resolved.measuredMs)
  return anomaly ? `[security] fuse period held at ${blocks} blocks (${resolved.nominalMs}ms/block), but ${anomaly}` : null
}

// Standing conditions (a held block time, unreadable metadata) are re-checked
// every 60s refresh and stay true until something outside this process changes,
// so each is logged at most once an hour.
const STANDING_WARNING_LOG_INTERVAL_MS = 3_600_000
export function shouldLogStandingWarning(nowMs: number, lastLoggedAt: number): boolean {
  return lastLoggedAt === 0 || nowMs - lastLoggedAt >= STANDING_WARNING_LOG_INTERVAL_MS
}
let lastFusePeriodLogAt = 0

// Runs on every security-state refresh. Best effort: it must never be able to
// fail the refresh it rides on, and a fuse verdict is still served either way.
async function checkFusePeriod(): Promise<void> {
  try {
    const warning = fusePeriodWarning(await resolveParaBlockTime(client))
    if (!warning) return
    const now = Date.now()
    if (!shouldLogStandingWarning(now, lastFusePeriodLogAt)) return
    lastFusePeriodLogAt = now
    console.warn(warning)
  } catch (err) {
    console.warn('[security] fuse period check failed', err)
  }
}

// The Omnipool per-block limits an asset runs when governance has set none, as
// fractions of its reserve. They ARE metadata constants
// (runtimeConstants.runtimeCircuitBreakerDefaults), read at every snapshot; the
// 2s runtime cut all three to a third — (5000, 10000) → (1670, 10000) net
// trade, (500, 10000) → (167, 10000) each liquidity direction — so the 6s-era
// pin this replaced overstated every allowance 3×. The pinned values below are
// the FALLBACK for a snapshot taken while the node's metadata cannot be
// consulted, and are the spec-440 ones.
export interface BreakerDefaults { trade: Rational; add: Rational | null; remove: Rational | null }
const FALLBACK_BREAKER_DEFAULTS: BreakerDefaults = { trade: [1_670, 10_000], add: [167, 10_000], remove: [167, 10_000] }
let lastDefaultsLogAt = 0
function breakerDefaults(): BreakerDefaults {
  const fromRuntime = runtimeCircuitBreakerDefaults()
  if (fromRuntime) return fromRuntime
  const now = Date.now()
  if (shouldLogStandingWarning(now, lastDefaultsLogAt)) {
    lastDefaultsLogAt = now
    console.warn('[security] circuit-breaker default limits could not be read from runtime metadata; using the pinned spec-440 fallback (16.7% trade, 1.67% add/remove)')
  }
  return FALLBACK_BREAKER_DEFAULTS
}

// Hydration's reference currency for the global withdraw limit is HDX.
const HDX_DECIMALS = 12
const HDX_ASSET_ID = 0
const CIRCUIT_BREAKER_PALLET_INDEX = 65

export type Rational = [number, number]

const CB = (item: string) => storagePrefix('CircuitBreaker', item)

// pure decoders (unit-tested)

// `GlobalWithdrawLimitParameters { limit: Balance, window: Moment }` — u128 then
// u64 milliseconds.
export function decodeWithdrawConfig(hex: string): { limitRaw: bigint; windowMs: number } | null {
  const b = hexToU8a(hex)
  if (b.length < 24) return null
  return { limitRaw: u128At(b, 0), windowMs: Number(u64At(b, 16)) }
}

// `WithdrawLimitAccumulator = (Balance, Moment)`.
export function decodeWithdrawAccumulator(hex: string): { valueRaw: bigint; lastUpdateMs: number } | null {
  const b = hexToU8a(hex)
  if (b.length < 24) return null
  return { valueRaw: u128At(b, 0), lastUpdateMs: Number(u64At(b, 16)) }
}

// The pallet's linear decay, replayed at `nowMs`: the accumulator drains to zero
// over one window, and the drain is skipped entirely while a lockdown is armed
// (`try_to_decay_withdraw_limit_accumulator`). The fraction is the pallet's own
// Perbill, rounded down twice (withdrawLimitLedger.ts), so the figure is the one
// the chain would compute at that instant. Idempotent at a fixed `nowMs`.
export function decayedAccumulator(valueRaw: bigint, lastUpdateMs: number, nowMs: number, windowMs: number, lockedDown: boolean): bigint {
  return decayedAccumulatorAt(valueRaw, lastUpdateMs, nowMs, windowMs, lockedDown)
}

export type LockdownState =
  | { kind: 'locked'; untilBlock: number }
  | { kind: 'unlocked'; periodStartBlock: number; baselineRaw: bigint }

// `LockdownStatus<BlockNumber, Balance>`: variant 0 `Locked(BlockNumber)`,
// variant 1 `Unlocked((BlockNumber, Balance))`.
export function decodeLockdownState(hex: string): LockdownState | null {
  const b = hexToU8a(hex)
  if (b.length < 5) return null
  if (b[0] === 0) return { kind: 'locked', untilBlock: u32At(b, 1) }
  if (b[0] === 1 && b.length >= 21) return { kind: 'unlocked', periodStartBlock: u32At(b, 1), baselineRaw: u128At(b, 5) }
  return null
}

// `(u32, u32)` — the limit rational. Both parts are capped at MAX_LIMIT_VALUE
// (10 000) and must be non-zero, so a zero denominator means a bad read.
export function decodeRational(hex: string): Rational | null {
  const b = hexToU8a(hex)
  if (b.length < 8) return null
  const den = u32At(b, 4)
  return den > 0 ? [u32At(b, 0), den] : null
}

// `Option<(u32, u32)>` under ValueQuery: a stored `None` means the limit is
// DISABLED for that asset, which is different from no entry at all (the default
// applies). Returns `undefined` for a malformed read so the caller can fall back.
export function decodeOptionalRational(hex: string): Rational | null | undefined {
  const b = hexToU8a(hex)
  if (!b.length) return undefined
  if (b[0] === 0) return null
  return b.length >= 9 ? decodeRational(u8aToHex(b.slice(1))) ?? undefined : undefined
}

// `PausedTransactions` key: twox64(SCALE (BoundedVec<u8>, BoundedVec<u8>)) ++ the
// same SCALE bytes. Both names are compact-prefixed ASCII.
export function decodePausedKey(storageKey: string): { pallet: string; call: string } | null {
  const b = hexToU8a(storageKey)
  // 32B pallet+item twox128 prefix, then 8B twox64 of the concatenated key.
  if (b.length < 42) return null
  let off = 40
  const readName = (): string | null => {
    if (off >= b.length) return null
    // SCALE compact: the low two bits pick the width. Single-byte covers 0..63,
    // two-byte 64..16383. TransactionPause's MAX_STR_LENGTH is 64 from runtime
    // 440 (was 40), so a maximum-length name is exactly the two-byte case —
    // reading it as one byte yields length 0 and silently drops the entry. The
    // BoundedVec cannot reach the four-byte form, so those modes are refused.
    const mode = b[off] & 0b11
    let len: number
    if (mode === 0b00) { len = b[off] >> 2; off += 1 }
    else if (mode === 0b01) {
      if (off + 1 >= b.length) return null
      len = ((b[off] | (b[off + 1] << 8)) >>> 2); off += 2
    } else return null
    if (off + len > b.length) return null
    const s = Buffer.from(b.slice(off, off + len)).toString('utf8')
    off += len
    return s
  }
  const pallet = readName()
  const call = readName()
  return pallet && call ? { pallet, call } : null
}

// Blake2_128Concat single-map key tail → the u32 it hashed.
export function assetIdFromBlakeKey(storageKey: string): number | null {
  const b = hexToU8a(storageKey)
  return b.length >= 52 ? u32At(b, 48) : null
}

// One asset's fuse verdict, exactly as the pallet's `classify_state` would read
// it at `headBlock`. `usedRaw` is the issuance minted since the period baseline
// plus `nonIssuanceRaw`, the period's deposits that brought in existing supply
// without raising issuance (`NonIssuanceDepositAmount`). The pallet saturates a
// net burn to zero before adding the second part, so headroom is never more than
// the limit (a bug the reference dashboard has).
export interface FuseVerdict {
  status: 'locked' | 'frozen' | 'expired' | 'active' | 'unarmed'
  usedRaw: bigint
  headroomRaw: bigint
  usagePct: number
  untilBlock: number | null
  periodEndBlock: number | null
}
export function classifyFuse(limitRaw: bigint, state: LockdownState | undefined, issuanceRaw: bigint | undefined, headBlock: number, periodBlocks: number, nonIssuanceRaw = 0n): FuseVerdict {
  if (state?.kind === 'locked' && state.untilBlock > headBlock) {
    return { status: 'locked', usedRaw: limitRaw, headroomRaw: 0n, usagePct: 100, untilBlock: state.untilBlock, periodEndBlock: null }
  }
  // A limit of exactly zero is an armed fuse with no headroom, not an absent one:
  // `IssuanceIncreaseFuse` reserves the whole of the first deposit and locks the
  // asset down, in every period state. So there is nothing for a window to say.
  if (limitRaw === 0n) {
    return { status: 'frozen', usedRaw: 0n, headroomRaw: 0n, usagePct: 100, untilBlock: null, periodEndBlock: null }
  }
  // A `Locked` row whose block has passed, or no row at all: the first
  // under-limit mint re-baselines the period, so the full limit is available.
  if (!state || state.kind === 'locked') {
    return { status: state ? 'expired' : 'unarmed', usedRaw: 0n, headroomRaw: limitRaw, usagePct: 0, untilBlock: null, periodEndBlock: null }
  }
  const periodEndBlock = state.periodStartBlock + periodBlocks
  if (periodEndBlock <= headBlock) {
    return { status: 'expired', usedRaw: 0n, headroomRaw: limitRaw, usagePct: 0, untilBlock: null, periodEndBlock }
  }
  if (issuanceRaw == null) {
    return { status: 'active', usedRaw: 0n, headroomRaw: limitRaw, usagePct: 0, untilBlock: null, periodEndBlock }
  }
  const used = (issuanceRaw > state.baselineRaw ? issuanceRaw - state.baselineRaw : 0n) + nonIssuanceRaw
  const capped = used > limitRaw ? limitRaw : used
  return {
    status: 'active',
    usedRaw: used,
    headroomRaw: limitRaw - capped,
    usagePct: limitRaw > 0n ? Number((capped * 1_000_000_000n) / limitRaw) / 10_000_000 : 0,
    untilBlock: null,
    periodEndBlock,
  }
}

// `calculate_limit(liquidity, (num, den)) = liquidity * num / den`, floored, in
// raw units — the same integer arithmetic the pallet uses.
export function allowanceFor(reserveRaw: bigint, limit: Rational | null): bigint | null {
  if (!limit) return null
  return (reserveRaw * BigInt(limit[0])) / BigInt(limit[1])
}
export const rationalPct = (limit: Rational): number => (limit[0] / limit[1]) * 100

// chain snapshot

interface ChainSnapshot {
  headBlock: number
  /** The pinned block's hash, so a reader of this snapshot can name the same chain state. */
  headHash: string
  nowMs: number
  // The per-asset deposit limits this snapshot was taken against, so the response
  // never re-reads them and can never pair a limit with a mismatched baseline.
  limits: Map<number, bigint>
  withdraw: { limitRaw: bigint; windowMs: number; accumulatorRaw: bigint; lastUpdateMs: number; lockdownUntilMs: number | null } | null
  lockdowns: Map<number, LockdownState>
  issuance: Map<number, bigint>
  /** Deposits of the current period that raised no issuance; an asset without any has no entry. */
  nonIssuance: Map<number, bigint>
  tradeLimits: Map<number, Rational>
  addLimits: Map<number, Rational | null>
  removeLimits: Map<number, Rational | null>
  // The runtime defaults the per-asset maps fall back to, read from metadata
  // at the same instant, so a limit is never paired with another runtime's
  // default.
  defaults: BreakerDefaults
  egressAccounts: string[]
  /** `GlobalAssetOverrides`, whole: the category governance set per asset. */
  categoryOverrides: Map<number, 'local' | 'external'>
  localCategoryAssets: number[]
  externalCategoryCount: number
  paused: { pallet: string; call: string }[]
  hubTradability: number
  nearNonEmode: Map<string, { count: number; debtUsd: number }>
  takenAt: number
}

let snapshot: ChainSnapshot | null = null
let refreshInFlight: Promise<void> | null = null
// Advanced by every successful refresh. Passed to the response cache as its
// generation so a new snapshot supersedes the cached payload immediately while
// the previous one keeps being served until the rebuild lands.
let snapshotGeneration = 0

/**
 * What the withdraw-limit breakdown needs from the latest snapshot: its block, the
 * accumulator and configuration read there, and the egress and category sets. The
 * breakdown walks to exactly this block, so its total is the dashboard's figure.
 */
export interface WithdrawLimitChainState {
  block: number
  blockHash: string
  nowMs: number
  withdraw: NonNullable<ChainSnapshot['withdraw']> | null
  egressAccounts: readonly string[]
  categoryOverrides: ReadonlyMap<number, 'local' | 'external'>
}
export function withdrawLimitChainState(): WithdrawLimitChainState | null {
  const s = snapshot
  if (!s) return null
  return { block: s.headBlock, blockHash: s.headHash, nowMs: s.nowMs, withdraw: s.withdraw, egressAccounts: s.egressAccounts, categoryOverrides: s.categoryOverrides }
}

// The two raw_events families this service reads WHOLE — every asset-registry
// event that could carry a deposit-fuse limit, and every whitelist action — held
// in process and extended by block (see rareEventLedger.ts). Both are small
// (1,644 and 199 rows) and both were read on every 20 s dashboard rebuild, the
// registry one on the 60 s chain-state refresh as well; on raw_events the
// event-name index still left 6.3M rows / 700 MiB and 3.9M / 190 MiB per read.
export interface RegistryEventRow extends RegistryLimitRow { event_index: number }
const REGISTRY_LIMIT_EVENTS = ['AssetRegistry.Registered', 'AssetRegistry.Updated']
const registryLimitLedger = new RareEventLedger<RegistryEventRow>({
  eventNames: REGISTRY_LIMIT_EVENTS,
  columnsSql: `block_height, block_timestamp, extrinsic_index, event_index,
               JSONExtractInt(args_json, 'assetId') AS asset_id,
               JSONExtractString(args_json, 'xcmRateLimit') AS xcm_rate_limit`,
  head: async () => (await queryHead()).block_height,
  client: () => client,
})
// Old governance: the pre-OpenGov Democracy pallet. Its Council is gone, but public
// proposals still table into referenda (proposal #9 → referendum #207, Oct 2026) and
// pass on a vote alone — the governance path an exploit would take, so every step
// of it is a security action. Votes, delegations and metadata are left out: tens of
// thousands of rows that are participation, not action. Read from the chain's own
// events only; nothing here asks Subsquare or waits on a title.
export const DEMOCRACY_EVENTS = [
  'Democracy.Proposed', 'Democracy.Seconded', 'Democracy.Tabled', 'Democracy.ExternalTabled',
  'Democracy.Started', 'Democracy.Passed', 'Democracy.NotPassed', 'Democracy.Cancelled',
  'Democracy.Vetoed', 'Democracy.Blacklisted', 'Democracy.ProposalCanceled', 'Democracy.Executed',
] as const
export interface DemocracyEventRow { block_height: number; block_timestamp: string; event_index: number; extrinsic_index: number | null; event_name: string; args_json: string }
const democracyLedger = new RareEventLedger<DemocracyEventRow>({
  eventNames: DEMOCRACY_EVENTS,
  columnsSql: 'block_height, block_timestamp, event_index, extrinsic_index, event_name, args_json',
  head: async () => (await queryHead()).block_height,
  client: () => client,
})
export interface WhitelistEventRow { block_height: number; block_timestamp: string; event_index: number; event_name: string; call_hash: string }
const whitelistLedger = new RareEventLedger<WhitelistEventRow>({
  eventNames: ['Whitelist.CallWhitelisted', 'Whitelist.WhitelistedCallDispatched'],
  columnsSql: `block_height, block_timestamp, event_index, event_name, JSONExtractString(args_json, 'callHash') AS call_hash`,
  head: async () => (await queryHead()).block_height,
  client: () => client,
})

// The rest of the dashboard's whole-history families, on the same ledger and for
// the same reason: every one of them named only an event_name, so raw_events
// could not prune by key, and all of them ran on the 20 s rebuild. Each family is
// a few hundred rows across four years of chain.
interface LimitLedgerRow extends LimitEventRow { event_index: number }
interface PauseLedgerRow extends PauseEventRow { event_index: number }
const LIMIT_LEDGER_COLUMNS = 'block_height, block_timestamp, event_name, args_json, extrinsic_index, event_index'
const ledger = <T extends RareEventRow>(eventNames: string[], columnsSql = LIMIT_LEDGER_COLUMNS) =>
  new RareEventLedger<T>({ eventNames, columnsSql, head: async () => (await queryHead()).block_height, client: () => client })

const LOCKDOWN_EVENTS = ['CircuitBreaker.AssetLockdown', 'CircuitBreaker.AssetLockdownRemoved']
const lockdownLedger = ledger<LimitLedgerRow>(LOCKDOWN_EVENTS)
const depositReleaseLedger = ledger<RareEventRow>(['CircuitBreaker.DepositReleased'], 'block_height, event_index')
const LIMIT_EVENTS = [
  'CircuitBreaker.TradeVolumeLimitChanged', 'CircuitBreaker.AddLiquidityLimitChanged',
  'CircuitBreaker.RemoveLiquidityLimitChanged', 'CircuitBreaker.WithdrawLimitConfigUpdated',
  'CircuitBreaker.WithdrawLockdownTriggered', 'CircuitBreaker.WithdrawLockdownLifted',
  'CircuitBreaker.WithdrawLockdownReset', 'CircuitBreaker.EgressAccountsAdded',
  'CircuitBreaker.EgressAccountsRemoved', 'CircuitBreaker.AssetCategoryUpdated',
]
const limitEventLedger = ledger<LimitLedgerRow>(LIMIT_EVENTS)
const PAUSE_EVENTS = ['TransactionPause.TransactionPaused', 'TransactionPause.TransactionUnpaused']
const pauseLedger = ledger<PauseLedgerRow>(
  PAUSE_EVENTS,
  `${LIMIT_LEDGER_COLUMNS},
   JSONExtractString(args_json, 'palletNameBytes') AS pallet_hex,
   JSONExtractString(args_json, 'functionNameBytes') AS call_hex`,
)
// ONE ledger for both tradability surfaces: the stableswap set is a subset of
// this family, so reading it twice read the same rows twice.
const TRADABILITY_EVENTS = ['Omnipool.TradableStateUpdated', 'Stableswap.TradableStateUpdated']
const tradabilityLedger = ledger<LimitLedgerRow>(TRADABILITY_EVENTS)

/** The chain events a row of the security timeline is made from. */
export const TIMELINE_EVENTS: ReadonlySet<string> = new Set<string>([
  ...REGISTRY_LIMIT_EVENTS, ...LOCKDOWN_EVENTS, ...LIMIT_EVENTS, ...PAUSE_EVENTS, ...TRADABILITY_EVENTS, ...DEMOCRACY_EVENTS,
])
/** And the bridge managers' logs (queryWormholeManagerEvents), by first topic. */
export const TIMELINE_LOG_TOPICS: ReadonlySet<string> = new Set<string>([
  TOPIC.paused, TOPIC.notPaused, TOPIC.outboundLimitUpdated, TOPIC.inboundLimitUpdated,
  TOPIC.outboundTransferQueued, TOPIC.inboundTransferQueued,
])

// Every asset that currently declares an `xcm_rate_limit`, reconstructed from the
// registry's own events: `Registered`/`Updated` both carry the asset's full state,
// so the newest event per asset IS the current registry entry. Verified against
// live chain state for all 59 limited assets.
//
// A declared zero is kept. `XcmRateLimitsInRegistry` returns `Option<Balance>`, so
// only an unset limit disarms the fuse; `Some(0)` arms it with no headroom, which
// is the strictest setting there is and has to be visible.
async function loadRegistryLimits(): Promise<Map<number, bigint>> {
  return registryLimitsFromEvents(await registryLimitLedger.rows())
}

export function registryLimitsFromEvents(rows: readonly RegistryEventRow[]): Map<number, bigint> {
  const newest = new Map<number, RegistryEventRow>()
  for (const r of rows) {
    const assetId = Number(r.asset_id)
    const prev = newest.get(assetId)
    if (!prev || r.block_height > prev.block_height || (r.block_height === prev.block_height && r.event_index > prev.event_index)) newest.set(assetId, r)
  }
  const out = new Map<number, bigint>()
  for (const [assetId, r] of newest) {
    if (r.xcm_rate_limit === '' || r.xcm_rate_limit === 'null') continue
    try {
      const limit = BigInt(r.xcm_rate_limit)
      if (limit >= 0n) out.set(assetId, limit)
    } catch { /* non-numeric payload — the asset simply has no readable limit */ }
  }
  return out
}

interface NearRow { pool: string; user_address: string; debt_usd: number }
async function loadNearNonEmode(at: EthBlockAt): Promise<Map<string, { count: number; debtUsd: number }>> {
  const debt = `tupleElement(pos, 'total_debt_base')`
  const hf = `tupleElement(pos, 'health_factor')`
  const res = await client.query({
    query: `
      WITH p AS (
        SELECT user_address, lower(pool_address) AS pool, argMaxMerge(position_state) AS pos
        FROM price_data.money_market_latest_positions
        GROUP BY user_address, pool
      )
      SELECT pool, user_address, toFloat64(${debt}) / ${MM_BASE} AS debt_usd
      FROM p
      WHERE ${debt} > 0 AND ${hf} BETWEEN ${HF_ONE} AND ${HF_NEAR}`,
    format: 'JSONEachRow',
  })
  const rows = await res.json<NearRow>()
  const byPool = new Map<string, NearRow[]>()
  for (const r of rows) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(r.user_address)) continue
    const list = byPool.get(r.pool) ?? []
    list.push(r)
    byPool.set(r.pool, list)
  }
  const out = new Map<string, { count: number; debtUsd: number }>()
  // Only the band itself is checked — a few dozen calls, not every borrower.
  for (const [pool, list] of byPool) {
    const users = list.map(r => r.user_address)
    const [emode, userConfig, isolationReserve] = await Promise.all([
      ethCallPerUser(pool, USER_EMODE_SELECTOR, users, word => (word === 0n ? null : true), at),
      ethCallPerUser(pool, USER_CONFIG_SELECTOR, users, word => word, at),
      readIsolationReserves(pool, at),
    ])
    const directional = list.filter(r => {
      const key = r.user_address.toLowerCase()
      if (emode.has(key)) return false
      const bitmap = userConfig.get(key)
      return bitmap == null || !isolationModeCollateral(bitmap, isolationReserve)
    })
    out.set(pool, { count: directional.length, debtUsd: directional.reduce((sum, r) => sum + r.debt_usd, 0) })
  }
  // A market with nobody in the band still gets an entry, so "0" is distinguishable
  // from "not measured".
  for (const m of mmMarkets()) if (!out.has(m.poolProxy)) out.set(m.poolProxy, { count: 0, debtUsd: 0 })
  return out
}

// Enumerate a small map and decode each (key, value) pair. Every map read here is
// tens of entries (the largest, AssetLockdownState, is ~54), so a full
// enumeration per refresh is a handful of RPC calls.
// One batched eth_call per chunk, same shape as the ERC-20 balance refresher.
// `decode` turns a raw word into a value, or null to skip the entry.
// Every eth_call names the cycle's pinned block by its Ethereum hash (EIP-1898).
type EthBlockAt = { blockHash: string }
async function ethCallPerUser<T>(pool: string, selector: string, users: string[], decode: (word: bigint) => T | null, at: EthBlockAt): Promise<Map<string, T>> {
  const out = new Map<string, T>()
  for (let start = 0; start < users.length; start += EMODE_BATCH) {
    const chunk = users.slice(start, start + EMODE_BATCH)
    const body = chunk.map((user, id) => ({
      jsonrpc: '2.0', id, method: 'eth_call',
      params: [{ to: pool, data: `${selector}${'0'.repeat(24)}${user.slice(2).toLowerCase()}` }, at],
    }))
    const res = await nodeFetch(SUBSTRATE_RPC_URL, { body: JSON.stringify(body) })
    if (!res.ok) throw new Error(`eth_call ${selector} failed: ${res.status}`)
    for (const item of await res.json() as { id?: number; result?: unknown }[]) {
      if (!Number.isInteger(item?.id) || typeof item.result !== 'string') continue
      const value = decode(BigInt(item.result))
      if (value !== null) out.set(chunk[item.id as number].toLowerCase(), value)
    }
  }
  return out
}

// Which reserves of this pool carry a debt ceiling, by their index in the reserve
// list — the index the user configuration bitmap is keyed on.
async function readIsolationReserves(pool: string, at: EthBlockAt): Promise<boolean[]> {
  const call = async (data: string) => {
    const res = await nodeFetch(SUBSTRATE_RPC_URL, { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: pool, data }, at] }) })
    const json = await res.json() as { result?: unknown }
    if (typeof json.result !== 'string') throw new Error(`eth_call ${data.slice(0, 10)} returned no result`)
    return json.result
  }
  const listRaw = await call(RESERVES_LIST_SELECTOR)
  const count = Number(BigInt('0x' + listRaw.slice(66, 130)))
  const reserves = Array.from({ length: count }, (_, i) => '0x' + listRaw.slice(130 + i * 64 + 24, 130 + (i + 1) * 64))
  return Promise.all(reserves.map(async reserve => {
    const config = BigInt(await call(`${RESERVE_CONFIG_SELECTOR}${'0'.repeat(24)}${reserve.slice(2)}`))
    return ((config >> DEBT_CEILING_SHIFT) & ((1n << DEBT_CEILING_BITS) - 1n)) > 0n
  }))
}

// A position whose only collateral is a debt-ceilinged reserve is in isolation mode.
export function isolationModeCollateral(bitmap: bigint, isolationReserve: boolean[]): boolean {
  let only: number | null = null
  for (let i = 0; i < isolationReserve.length; i++) {
    if (((bitmap >> BigInt(i * 2 + 1)) & 1n) === 0n) continue
    if (only !== null) return false
    only = i
  }
  return only !== null && isolationReserve[only]
}

async function readAssetMap<T>(prefixHex: string, decode: (hex: string) => T | null | undefined, at: string): Promise<Map<number, T>> {
  const keys = await substrateAllKeys(prefixHex, undefined, undefined, at)
  const out = new Map<number, T>()
  if (!keys.length) return out
  const values = await substrateStorageBatch(keys, at)
  for (let i = 0; i < keys.length; i++) {
    const assetId = assetIdFromBlakeKey(keys[i])
    const raw = values[i]
    if (assetId == null || !raw) continue
    const decoded = decode(raw)
    if (decoded !== undefined) out.set(assetId, decoded as T)
  }
  return out
}

// Refreshes the in-memory chain snapshot. Runs on the coordinated background
// refresher alongside the other node-full readers; a failure leaves the previous
// snapshot in place and the response marks it with its own timestamp.
// Every storage read and eth_call of a cycle names ONE block (pinnedBlock.ts:
// min(indexed head, finalized head)) — the fuses, issuances and accumulators are
// compared against each other, so they must describe one chain state — and the
// snapshot's headBlock is that block (System.Number read at it, checked).
export async function refreshSecurityChainState(): Promise<void> {
  if (refreshInFlight) return refreshInFlight
  refreshInFlight = (async () => {
    const pin = await loadPinnedBlock(client, undefined, 'security:state-pin')
    const at = pin.blockHash
    const [limits, nearNonEmode] = await Promise.all([loadRegistryLimits(), loadNearNonEmode({ blockHash: pin.ethBlockHash })])
    const limitedAssets = [...limits.keys()].sort((a, b) => a - b)

    const plainKeys = [
      storagePrefix('System', 'Number'),
      storagePrefix('Timestamp', 'Now'),
      CB('GlobalWithdrawLimitConfig'),
      CB('WithdrawLimitAccumulator'),
      CB('WithdrawLockdownUntil'),
      storagePrefix('Omnipool', 'HubAssetTradability'),
      storagePrefix('Balances', 'TotalIssuance'),
    ]
    // orml-tokens keys its currency maps with Twox64Concat.
    const issuancePrefix = storagePrefix('Tokens', 'TotalIssuance')
    const issuanceKeys = limitedAssets
      .filter(id => id !== 0)
      .map(id => issuancePrefix + u8aToHex(twox64Concat(u32Le(id))).slice(2))

    const [plain, issuanceRaw, lockdowns, nonIssuance, tradeLimits, addLimits, removeLimits, egressKeys, categories, pausedKeys] = await Promise.all([
      substrateStorageBatch(plainKeys, at),
      substrateStorageBatch(issuanceKeys, at),
      readAssetMap(CB('AssetLockdownState'), decodeLockdownState, at),
      readAssetMap(CB('NonIssuanceDepositAmount'), hex => u128At(hexToU8a(hex), 0), at),
      readAssetMap(CB('TradeVolumeLimitPerAsset'), decodeRational, at),
      readAssetMap<Rational | null>(CB('LiquidityAddLimitPerAsset'), decodeOptionalRational, at),
      readAssetMap<Rational | null>(CB('LiquidityRemoveLimitPerAsset'), decodeOptionalRational, at),
      substrateAllKeys(CB('EgressAccounts'), undefined, undefined, at),
      readAssetMap(CB('GlobalAssetOverrides'), hex => { const b = hexToU8a(hex); return b.length ? (b[0] === 1 ? 'local' : 'external') : null }, at),
      substrateAllKeys(storagePrefix('TransactionPause', 'PausedTransactions'), undefined, undefined, at),
    ])

    const headBlock = plain[0] ? u32At(hexToU8a(plain[0]), 0) : 0
    if (!headBlock) throw new Error('security snapshot: System.Number unreadable')
    if (headBlock !== pin.block) throw new Error(`security snapshot: System.Number ${headBlock} at the pinned hash is not block ${pin.block}`)
    const nowMs = plain[1] ? Number(u64At(hexToU8a(plain[1]), 0)) : Date.now()
    const config = plain[2] ? decodeWithdrawConfig(plain[2]) : null
    const accumulator = plain[3] ? decodeWithdrawAccumulator(plain[3]) : { valueRaw: 0n, lastUpdateMs: 0 }
    const lockdownUntilMs = plain[4] ? Number(u64At(hexToU8a(plain[4]), 0)) : null

    const issuance = new Map<number, bigint>()
    const nonNative = limitedAssets.filter(id => id !== 0)
    for (let i = 0; i < nonNative.length; i++) {
      const raw = issuanceRaw[i]
      if (raw) issuance.set(nonNative[i], u128At(hexToU8a(raw), 0))
    }
    if (limits.has(0) && plain[6]) issuance.set(0, u128At(hexToU8a(plain[6]), 0))

    const paused: { pallet: string; call: string }[] = []
    for (const key of pausedKeys) {
      const decoded = decodePausedKey(key)
      if (decoded) paused.push(decoded)
    }
    paused.sort((a, b) => a.pallet.localeCompare(b.pallet) || a.call.localeCompare(b.call))

    snapshot = {
      headBlock,
      headHash: at,
      nowMs,
      limits,
      withdraw: config ? { ...config, accumulatorRaw: accumulator?.valueRaw ?? 0n, lastUpdateMs: accumulator?.lastUpdateMs ?? 0, lockdownUntilMs } : null,
      lockdowns,
      issuance,
      nonIssuance,
      tradeLimits,
      addLimits,
      removeLimits,
      defaults: breakerDefaults(),
      egressAccounts: egressKeys.map(k => '0x' + k.slice(-64)),
      categoryOverrides: new Map([...categories].filter((e): e is [number, 'local' | 'external'] => e[1] != null)),
      localCategoryAssets: [...categories.entries()].filter(([, c]) => c === 'local').map(([id]) => id).sort((a, b) => a - b),
      externalCategoryCount: [...categories.values()].filter(c => c === 'external').length,
      paused,
      hubTradability: plain[5] ? hexToU8a(plain[5])[0] : 0,
      nearNonEmode,
      takenAt: Date.now(),
    }
    // Cached responses are built from the snapshot, so a new snapshot must be
    // publishable immediately rather than after the response TTL.
    snapshotGeneration += 1
    // Re-check the block time the deposit-fuse period is derived from. It rides
    // this refresh rather than a task of its own: the check is a cached read
    // plus arithmetic, and the thing it guards is exactly what this snapshot
    // feeds. A boot-only check would never notice a runtime upgrade on a
    // process that has been up for weeks.
    await checkFusePeriod()
  })().finally(() => { refreshInFlight = null })
  return refreshInFlight
}

// response shape

// A sink the global withdraw limit accounts transfers into. Every one live today
// is a sibling parachain's sovereign account (`sibl` ++ the para id, little-endian),
// so the chain it belongs to is decoded from the account id itself.
export interface EgressSink { account: AccountRef; chain: string | null }
const SIBLING_PREFIX = '0x7369626c'
export function egressSinkChain(accountId: string): string | null {
  if (!accountId.startsWith(SIBLING_PREFIX)) return null
  const tail = accountId.slice(SIBLING_PREFIX.length)
  const paraId = u32At(hexToU8a('0x' + tail.slice(0, 8)), 0)
  return paraId > 0 ? parachainName(paraId) : null
}

export interface WithdrawLimitView {
  configured: boolean
  limit: number | null
  used: number | null
  // The limit and the decayed accumulator at HDX's current USD price: the budget is
  // denominated in HDX, so its dollar size moves with HDX. Null without an HDX price.
  limitUsd: number | null
  usedUsd: number | null
  usagePct: number | null
  windowMs: number | null
  lastCreditedMs: number | null
  lockdownUntilMs: number | null
  armedAt: { blockHeight: number; blockTimestamp: string } | null
  everTripped: boolean
  egressAccounts: EgressSink[]
  // Both sides of `GlobalAssetOverrides`, which is the only way an asset becomes
  // Local and the only way a plain Token joins the accounted set. It is NOT the
  // whole accounted set: the runtime also takes every registry `External` and
  // `Erc20` asset without an override (`global_asset_category`), which is an
  // order of magnitude more assets and cannot be counted from a storage prefix.
  localAssets: AssetRef[]
  externalAssetCount: number
}

export interface FuseRow {
  asset: AssetRef
  status: FuseVerdict['status']
  limit: string
  used: string
  // Today's dollar meaning of the allowance and of what this period minted —
  // the token amounts alone hide that a WETH fuse and a PINK fuse differ by
  // six orders of magnitude. Null when the asset has no price.
  limitUsd: number | null
  usedUsd: number | null
  headroom: string
  usagePct: number
  untilBlock: number | null
  periodEndBlock: number | null
  category: 'local' | 'external' | null
  lockdownCount: number
}

export interface LockdownEvent {
  asset: AssetRef
  blockHeight: number
  blockTimestamp: string
  untilBlock: number
  liftedAtBlock: number | null
  liftedAtTimestamp: string | null
  liftedEarly: boolean | null
  extrinsicIndex: number | null
  /** The early lift's extrinsic; null for a lockdown whose window elapsed (no call cleared it). */
  liftedExtrinsicIndex: number | null
}

export interface PerBlockRow {
  asset: AssetRef
  reserve: string
  reserveUsd: number | null
  tradeLimitPct: number
  tradeAllowance: string
  tradeAllowanceUsd: number | null
  addLimitPct: number | null
  addAllowance: string | null
  removeLimitPct: number | null
  removeAllowance: string | null
  overridden: boolean
  peakBlockNet: string | null
  peakBlockHeight: number | null
  peakPressurePct: number | null
  tradable: string[]
}

export interface TripRow {
  blockHeight: number
  blockTimestamp: string
  extrinsicId: string
  callName: string
  errorName: string
  account: AccountRef | null
}

export interface PausedCall {
  pallet: string
  call: string
  pausedAtBlock: number | null
  pausedAtTimestamp: string | null
  extrinsicIndex: number | null
  orphaned: boolean
}

export interface TradabilityRow { asset: AssetRef; poolId: number | null; bits: number; flags: string[] }

export interface SafetyEvent {
  kind: string
  label: string
  detail: string
  blockHeight: number
  blockTimestamp: string
  extrinsicIndex: number | null
  asset: AssetRef | null
}

// Solvency of one lending market. The two markets are isolated, so their health
// factors and debts are never blended — each row stands alone.
export interface MarketSolvency {
  key: string
  label: string
  role: 'primary' | 'supplemental'
  borrowers: number
  debtUsd: number
  collateralUsd: number
  // Under water: the collateral no longer covers the debt at the market's
  // liquidation threshold, so anyone may close the position for a fee. Transient
  // by design — a profitable one is normally taken within blocks.
  underwaterCount: number
  underwaterDebtUsd: number
  underwaterCollateralUsd: number
  // Bad debt: the part no liquidation can recover, Σ max(0, debt − collateral).
  // A position can only reach it by being under water (health factor ≥ 1 implies
  // collateral ≥ debt, since the liquidation threshold is at most 1), so this is a
  // strict subset measured over every borrower rather than a second filter.
  badDebtCount: number
  badDebtUsd: number
  // Under water AND still fully covered: a liquidator profits, so it should clear.
  liquidatableCount: number
  liquidatableDebtUsd: number
  // Positions within 5% of their liquidation threshold, excluding those whose
  // proximity is structural: e-mode (correlated collateral and debt) and isolation
  // mode (a single capped asset backing an approved stablecoin borrow). Both are
  // run near the threshold on purpose. Needs the pool contract, so it is null when
  // chain state is unavailable rather than silently reported un-excluded.
  nearLiquidationCount: number | null
  nearLiquidationDebtUsd: number | null
}

export interface LiquidationRow {
  blockHeight: number
  blockTimestamp: string
  extrinsicIndex: number | null
  borrower: AccountRef
  collateral: AssetRef
  debt: AssetRef
}

// A single liquidity event, measured against the asset's per-block allowance —
// the number the circuit breaker would have checked it against.
export interface LiquidityMove {
  asset: AssetRef
  kind: 'add' | 'remove'
  amount: string
  blockHeight: number
  blockTimestamp: string
  extrinsicIndex: number | null
  allowance: string | null
  shareOfAllowancePct: number | null
}

export interface SecurityDashboard {
  head: { blockHeight: number; blockTimestamp: string }
  chainAsOf: string | null
  chainBlock: number | null
  withdraw: WithdrawLimitView
  fuses: {
    periodBlocks: number
    // Where the block time behind `periodBlocks` came from (blockTime.ts):
    // 'metadata' and 'measured' are established answers; 'held' means neither
    // was available and the previous (or starting) value is being kept, so
    // every verdict below rests on an unverified period until the next refresh.
    periodSource: BlockTimeSource
    rows: FuseRow[]
    lockedCount: number
    frozenCount: number
    lockdownTotal: number
    releaseTotal: number
    lockdowns: LockdownEvent[]
  }
  perBlock: {
    defaultTradePct: number
    // Null when the runtime's default DISABLES that direction's limit.
    defaultAddPct: number | null
    defaultRemovePct: number | null
    rows: PerBlockRow[]
    peakWindowDays: number
  }
  trips: {
    total: number
    enforcementTotal: number
    directTotal: number
    nestedTotal: number
    byError: { name: string; count: number; enforcement: boolean }[]
    byYear: { year: number; count: number }[]
    recent: TripRow[]
  }
  freezes: {
    paused: PausedCall[]
    hubTradability: string[]
    omnipool: TradabilityRow[]
    omnipoolAssetCount: number
    delisted: TradabilityRow[]
    stableswap: TradabilityRow[]
  }
  risk: {
    windowDays: number
    markets: MarketSolvency[]
    liquidations: { day: number; week: number; month: number; total: number; lastTimestamp: string | null; recent: LiquidationRow[] }
    largestMoves: LiquidityMove[]
  }
  runtime: { specVersion: number; upgrades: number; lastUpgrade: { blockHeight: number; blockTimestamp: string } | null }
  timeline: SafetyEvent[]
  guardians: {
    techCommittee: { members: AccountRef[]; size: number; majority: number; superMajority: number }
    memberSetAtBlock: number | null
    outstandingWhitelisted: { callHash: string; blockHeight: number; blockTimestamp: string }[]
  }
  // Wormhole NTT backing, rolled up from its own snapshot (see
  // wormholeNttService). Null until that snapshot has run once, so a deployment
  // without origin-chain access simply carries no block rather than a made-up
  // verdict; the detail lives at /explorer/security/wormhole.
  wormhole: WormholeSummary | null
}

// The explorer's display name (displayDescriptor): a Hydrated pool share reads as
// the wrapper it IS — its fuse, its liquidation collateral and its timeline rows say
// GDOT like every other explorer surface, while `name` keeps 2-Pool-GDOT.
const asset = (id: number): AssetRef => displayDescriptor(id)
const toHuman = (raw: bigint, decimals: number): number => Number(raw) / 10 ** decimals
const extrinsicId = (block: number, index: number | null): string | null => (index == null ? null : `${block}-${index}`)
// Safety actions arrive both as extrinsics and inside block hooks (an XCM message
// minting into a locked asset has no extrinsic), so surfaces carry the index and
// let the UI link to the extrinsic when there is one and the block otherwise.
const extrinsicIndexOf = (index: number | null | undefined): number | null => (index == null ? null : Number(index))

const PEAK_WINDOW_DAYS = 30

interface HeadRow { block_height: number; block_timestamp: string }
interface LimitEventRow { block_height: number; block_timestamp: string; event_name: string; args_json: string; extrinsic_index: number | null }
interface PauseEventRow extends LimitEventRow { pallet_hex: string; call_hex: string }
interface TripSourceRow { block_height: number; block_timestamp: string; extrinsic_index: number | null; call_name: string; signer: string | null; spec_version: number; error_index: number; source: string }
interface PeakRow { asset_id: number; peak_net: string; peak_block: number }
interface TradabilityEventRow { asset_id: number; pool_id: number | null; bits: number }
interface WhitelistRow { call_hash: string; block_height: number; block_timestamp: string }
export interface MemberRow { block_height: number; args_json: string }

const hexToUtf8 = (hex: string): string => Buffer.from(hex.replace(/^0x/, ''), 'hex').toString('utf8')

export async function getSecurityDashboard(): Promise<SecurityDashboard> {
  return cachedSwr(DASHBOARD_KEY, DASHBOARD_FRESH_MS, DASHBOARD_STALE_MS, buildSecurityDashboard, snapshotGeneration)
}
const DASHBOARD_KEY = 'explorer:security'
const DASHBOARD_FRESH_MS = 20_000
const DASHBOARD_STALE_MS = 120_000

/**
 * The timeline as it stands once every row up to `block` is in it: the dashboard is rebuilt,
 * for its readers too. A rebuild that was already running may have read its rows before the
 * block landed; one that did is followed by another.
 */
export async function securityTimelineThrough(block: number): Promise<SafetyEvent[]> {
  const rebuild = () => cacheRefresh(DASHBOARD_KEY, DASHBOARD_FRESH_MS, DASHBOARD_STALE_MS, buildSecurityDashboard, snapshotGeneration)
  let dashboard = await rebuild()
  if ((rowsReadThrough.get(dashboard) ?? 0) < block) dashboard = await rebuild()
  return dashboard.timeline
}
// The newest block whose rows were all visible before each built dashboard read any.
const rowsReadThrough = new WeakMap<SecurityDashboard, number>()

// The Technical Committee alone, for pages that show its members without the rest of
// the dashboard (the governance hub's committee tab): the same member set and
// thresholds as the dashboard's `guardians.techCommittee`, from the same three small
// reads, without building the fuses, freezes and risk sections around it.
export interface TechCommitteeView {
  techCommittee: SecurityDashboard['guardians']['techCommittee']
  memberSetAtBlock: number | null
}

export async function getTechCommittee(): Promise<TechCommitteeView> {
  return cachedSwr('explorer:security:tc', 20_000, 120_000, async () => {
    const row = await queryTechCommittee()
    return { techCommittee: buildTechCommittee(row), memberSetAtBlock: row?.block_height ?? null }
  })
}

async function buildSecurityDashboard(): Promise<SecurityDashboard> {
  const snap = snapshot
  // Read BEFORE the ledgers, so every raw_events row at or below it is visible
  // to them: a lockdown window that elapsed at or below it is stated together
  // with every security row beneath it, never ahead of one the ledgers missed.
  const eventsHead = await queryEventsHead()
  const [head, pools, lockdownRows, releaseTotal, limitEvents, registryLimitRows, pauseEvents, tripRows, peaks, omniTradabilityHistory, stableTradability, whitelisted, memberSet, solvency, liquidations, liquidityMoves, runtime, wormhole, wormholeManagerEvents, democracyRows] = await Promise.all([
    queryHead(),
    loadCurrentPools(),
    queryLockdownEvents(),
    queryDepositReleases(),
    queryLimitEvents(),
    queryRegistryLimitEvents(),
    queryPauseEvents(),
    queryTrips(),
    queryPeakBlockVolume(),
    queryOmnipoolTradabilityHistory(),
    queryStableswapTradability(),
    queryOutstandingWhitelistedCalls(),
    queryTechCommittee(),
    queryMarketSolvency(),
    queryLiquidations(),
    queryLargestLiquidityMoves(),
    queryRuntime(),
    getWormholeSummary(),
    queryWormholeManagerEvents(),
    democracyLedger.rows(),
  ])

  const headBlock = snap?.headBlock ?? head.block_height
  // With no snapshot there is no issuance to measure against either, so the fuse
  // section renders its assets with no usage rather than a guessed one.
  const registryLimits = snap?.limits ?? await loadRegistryLimits()
  const prices = await ensurePrices()
  // Cached 5 min in blockTime.ts and a property read on the node's metadata
  // underneath — nothing here touches the chain per request.
  const fusePeriod = fusePeriodFromBlockTime(await resolveParaBlockTime(client))

  // A lockdown says when it lifts as a block height, which reads as nothing. Turn
  // the ones the chain has already passed into their real timestamps — one bounded
  // point read per height, and lockdowns are rare — and leave the rest to be
  // projected from the head at the chain's measured pace.
  // A lockdown row above `eventsHead` proves the chain reached its own block too.
  const reachedHeight = lockdownRows.reduce((max, r) => Math.max(max, r.block_height), eventsHead)
  const lockTimes = await resolveLockTimes(lockdownRows, { height: head.block_height, timestamp: head.block_timestamp }, reachedHeight)
  const lockdowns = pairLockdowns(lockdownRows, { height: reachedHeight, timestamps: lockTimes.actual })

  const dashboard: SecurityDashboard = {
    head: { blockHeight: head.block_height, blockTimestamp: head.block_timestamp },
    chainAsOf: snap ? new Date(snap.takenAt).toISOString() : null,
    chainBlock: snap?.headBlock ?? null,
    withdraw: buildWithdrawView(snap, limitEvents, prices),
    fuses: buildFuses(snap, registryLimits, lockdowns, releaseTotal, headBlock, prices, fusePeriod),
    perBlock: buildPerBlock(snap, pools, prices, peaks),
    trips: buildTrips(tripRows),
    freezes: buildFreezes(snap, pools, pauseEvents, stableTradability, omniTradabilityHistory),
    risk: {
      windowDays: PEAK_WINDOW_DAYS,
      markets: buildSolvency(solvency, snap),
      liquidations: buildLiquidations(liquidations),
      largestMoves: buildLiquidityMoves(liquidityMoves, snap, pools),
    },
    runtime: {
      specVersion: runtime?.spec_version ?? 0,
      upgrades: Number(runtime?.upgrades ?? 0),
      lastUpgrade: runtime ? { blockHeight: runtime.block_height, blockTimestamp: runtime.block_timestamp } : null,
    },
    timeline: buildTimeline(limitEvents, pauseEvents, lockdowns, omniTradabilityHistory, registryLimitRows, wormholeManagerEvents, lockTimes, democracyRows),
    guardians: {
      techCommittee: buildTechCommittee(memberSet),
      memberSetAtBlock: memberSet?.block_height ?? null,
      outstandingWhitelisted: whitelisted.map(w => ({ callHash: w.call_hash, blockHeight: w.block_height, blockTimestamp: w.block_timestamp })),
    },
    wormhole,
  }
  rowsReadThrough.set(dashboard, eventsHead)
  return dashboard
}

// queries

async function queryHead(): Promise<HeadRow> {
  const res = await client.query({
    query: `SELECT max(block_height) AS block_height, max(block_timestamp) AS block_timestamp FROM price_data.raw_blocks`,
    format: 'JSONEachRow',
  })
  const rows = await res.json<HeadRow>()
  return rows[0] ?? { block_height: 0, block_timestamp: new Date(0).toISOString() }
}

// The newest block whose raw_events rows are visible. Every block carries events,
// so it advances on every block, unlike a family's own newest row.
async function queryEventsHead(): Promise<number> {
  const res = await client.query({ query: 'SELECT max(block_height) AS head FROM price_data.raw_events', format: 'JSONEachRow' })
  const head = Number((await res.json<{ head: number | string | null }>())[0]?.head ?? 0)
  return Number.isFinite(head) && head > 0 ? head : 0
}

const queryLockdownEvents = (): Promise<LimitEventRow[]> => lockdownLedger.rows()

const queryDepositReleases = async (): Promise<number> => (await depositReleaseLedger.rows()).length

// Every circuit-breaker configuration change ever made. `AssetCategoryUpdated`
// fired 58 times in one governance batch, so it is folded into a single entry by
// the timeline builder rather than filling the list.
const queryLimitEvents = (): Promise<LimitEventRow[]> => limitEventLedger.rows()

// Every registry event that could carry a deposit-fuse limit, grouped so the
// ledger can diff each asset's own history. `Updated` restates the whole entry,
// so the rows that leave the limit alone are dropped by registryLimitChanges
// rather than here — the diff needs to see them to know nothing moved.
async function queryRegistryLimitEvents(): Promise<RegistryLimitRow[]> {
  return registryLimitEventsByAsset(await registryLimitLedger.rows())
}

// Grouped by asset and ordered by block within each — the order registryLimitChanges
// diffs in.
export function registryLimitEventsByAsset(rows: readonly RegistryEventRow[]): RegistryEventRow[] {
  return [...rows].sort((a, b) => Number(a.asset_id) - Number(b.asset_id) || a.block_height - b.block_height || a.event_index - b.event_index)
}

export interface WormholeManagerEventRow {
  block_height: number
  block_timestamp: string
  extrinsic_index: number | null
  event_index: number
  contract: string
  topics: string[]
  data: string
}

// Actions on Hydration's own Wormhole NTT managers: the pause pair, the two
// rate-limit configuration events, and the two queue events a local limiter
// would emit. The manager set comes from the backing monitor's
// `EVMAccounts.NttMinterSet` discovery, so a newly bridged asset is covered with
// no change here — and the two decoy managers that discovery already excludes (a
// test deployment and a superseded duplicate) can never reach the ledger.
//
// These are the HYDRATION side. Their origin-chain counterparts have no indexed
// row anywhere and reach a subscriber through the safety SNAPSHOT lane instead;
// the delivery matrix in notifications/evaluator.ts is what keeps the two from
// reporting the same event twice.
async function queryWormholeManagerEvents(): Promise<WormholeManagerEventRow[]> {
  const managers = getWormholeManagers()
  if (!managers.length) return []
  const quoted = (values: readonly string[]) => values.map(v => `'${v.replace(/'/g, '')}'`).join(',')
  const res = await client.query({
    query: `SELECT block_height, block_timestamp, extrinsic_index, event_index,
                   lower(contract_address) AS contract, topics, data
            FROM price_data.raw_evm_logs
            WHERE lower(contract_address) IN (${quoted(managers.map(m => m.manager))})
              AND topic0 IN (${quoted([...TIMELINE_LOG_TOPICS])})
            ORDER BY block_height, event_index
            LIMIT 1 BY block_height, event_index`,
    format: 'JSONEachRow',
  })
  return res.json<WormholeManagerEventRow>()
}

// A hash shortened the way the explorer shortens one (`F.shortHash`), so a
// digest on the ledger reads as it does on the page.
const shortDigest = (hash: string): string => (hash.length > 18 ? `${hash.slice(0, 8)}…${hash.slice(-6)}` : hash)

// The whole tokens a limit at the limiter's u64 ceiling comes to at its 8 trimmed
// decimals; at or above it (6-decimal managers reach 18,446,744,073,710) nothing is limited.
const NTT_NO_LIMIT_TOKENS = 184_467_440_737n

// The ledger entries those logs become. A limit is emitted already untrimmed to
// the manager's token decimals, so it reads at the asset's own precision.
//
// The labels carry the direction and the new value (or the queue slot) because a
// safety event's identity is (block, extrinsic, kind, asset, label): two limit
// updates on one manager inside a single governance batch would otherwise
// collapse into one notification.
export function buildWormholeSafetyEvents(
  rows: readonly WormholeManagerEventRow[],
  managers: readonly WormholeManagerRef[],
): SafetyEvent[] {
  const byManager = new Map(managers.map(m => [m.manager, m]))
  const out: SafetyEvent[] = []
  for (const row of rows) {
    const manager = byManager.get(row.contract.toLowerCase())
    if (!manager) continue
    const descriptor = asset(manager.assetId)
    const base = {
      blockHeight: row.block_height,
      blockTimestamp: row.block_timestamp,
      extrinsicIndex: extrinsicIndexOf(row.extrinsic_index),
      asset: descriptor,
    }
    const paused = parseNttPauseEvent(row.topics)
    if (paused != null) {
      out.push({
        ...base,
        kind: paused ? 'pause' : 'unpause',
        label: `Wormhole ${manager.symbol} manager ${paused ? 'paused' : 'unpaused'}`,
        detail: paused
          ? `Transfers of ${manager.symbol} over Wormhole are halted in both directions until the manager is unpaused.`
          : `Transfers of ${manager.symbol} over Wormhole have resumed.`,
      })
      continue
    }
    const queued = parseNttQueuedTransfer(row.topics, row.data)
    if (queued) {
      // The event names the queue slot, never the amount, so the label carries
      // the slot instead: the safety identity is (block, extrinsic, kind, asset,
      // label), and a batch that queued two transfers of one asset in one
      // extrinsic would otherwise collapse into a single notification.
      const which = queued.direction === 'outbound'
        ? `#${queued.sequence}`
        : shortDigest(queued.digest ?? '')
      // Neither queue event names the other chain, and a manager can have several peers.
      const where = queued.direction === 'outbound' ? 'leaving Hydration' : 'arriving on Hydration'
      out.push({
        ...base,
        kind: 'queued',
        label: `Wormhole ${manager.symbol} ${queued.direction} transfer queued ${which}`,
        detail: `A ${manager.symbol} transfer ${where} exceeded Hydration's rate limit and is held by the limiter until its window refills.`,
      })
      continue
    }
    const update = parseNttLimitUpdate(row.topics, row.data)
    if (!update) continue
    const unlimited = (raw: bigint) => raw >= NTT_NO_LIMIT_TOKENS * 10n ** BigInt(manager.decimals)
    const amount = (raw: bigint) => (unlimited(raw) ? 'no limit' : `${fuseAmount(raw, manager.decimals)} ${manager.symbol}`)
    // The outbound limit is one budget for every destination; the inbound one is per peer
    // chain, which the event names (never the asset's origin: HDX's origin is Hydration).
    const where = update.peerChainId == null ? 'leaving Hydration' : `arriving from ${wormholeChainName(update.peerChainId)}`
    // The previous value is only worth stating when it reads differently: the
    // managers were configured by repeating the same uncapped limit, and "no limit
    // (was no limit)" reads as an error.
    const was = amount(update.oldLimit) === amount(update.newLimit) ? '' : ` (was ${amount(update.oldLimit)})`
    out.push({
      ...base,
      kind: 'limit',
      label: `Wormhole ${manager.symbol} ${update.direction} limit set to ${amount(update.newLimit)}`,
      detail: unlimited(update.newLimit)
        ? `Transfers of ${manager.symbol} ${where} over Wormhole have no limit${was}.`
        : `Transfers of ${manager.symbol} ${where} over Wormhole are limited to ${amount(update.newLimit)} in a rolling window${was}.`,
    })
  }
  return out
}

// TransactionPause emits only on a real state change, so pause/unpause events are
// a complete ledger and the currently-paused set is exactly derivable from them.
const queryPauseEvents = (): Promise<PauseEventRow[]> => pauseLedger.rows()

// Circuit-breaker rejections from all four places a Module error surfaces. The
// error index is the first byte of the 4-byte LE error field; the name depends on
// the runtime that raised it, so the block's spec_version travels with the row.
//
// None of the four arms has an index to prune with — the pallet index and the
// error byte both live inside JSON — so an unbounded read scans raw_extrinsics
// and raw_events end to end for what is, across four years of chain, 253 rows.
// On the dashboard's 20-second rebuild that came to 24 billion rows an hour,
// three quarters of everything this deployment read.
//
// A block bound is what the arms CAN prune on, so the read is made incremental:
// everything below a settled floor is read once and kept, and each rebuild asks
// only about the blocks above it. That keeps the answer identical rather than
// merely close — chain history below the floor cannot change, and the floor
// trails the head by the same reorg margin the other memos in this codebase use,
// so a reorg can only touch blocks that are re-read every time anyway.
const TRIP_REORG_MARGIN_BLOCKS = 600
let tripCache: { upTo: number; rows: TripSourceRow[] } | null = null

type TripRowWithoutSpec = Omit<TripSourceRow, 'spec_version'>

// The block's spec_version is attached in a second, primary-key read over just the
// blocks the trips sit in, never by joining raw_blocks inside the scan. Joined in
// place, each arm hashed the whole of raw_blocks as its right side (the predicates
// live in the left side's JSON, so nothing narrows it on a full-history read): three
// hash tables of the whole of raw_blocks, which overrun the per-query memory cap. The
// trips are a few hundred rows; their blocks are a key lookup.
async function queryTripsAbove(fromBlock: number): Promise<TripSourceRow[]> {
  const moduleIndex = `JSONExtractUInt(error_json, 'value', 'index')`
  const errorByte = (col: string) => `reinterpretAsUInt8(substring(unhex(substring(JSONExtractString(${col}, 'value', 'error'), 3)), 1, 1))`
  const res = await client.query({
    query: `
      SELECT block_height, block_timestamp, extrinsic_index, call_name, signer, error_index, source FROM (
        SELECT block_height, block_timestamp, extrinsic_index, call_name,
               coalesce(signer, effective_signer) AS signer, ${errorByte('error_json')} AS error_index, 'extrinsic' AS source
        FROM price_data.raw_extrinsics
        WHERE block_height > ${fromBlock}
          AND success = 0 AND JSONExtractString(error_json, '__kind') = 'Module'
          AND ${moduleIndex} = ${CIRCUIT_BREAKER_PALLET_INDEX}
        UNION ALL
        SELECT block_height, block_timestamp, extrinsic_index, event_name, NULL,
               reinterpretAsUInt8(substring(unhex(substring(JSONExtractString(args_json, 'error', 'value', 'error'), 3)), 1, 1)),
               event_name
        FROM price_data.raw_events
        WHERE block_height > ${fromBlock}
          AND event_name IN ('Utility.BatchInterrupted', 'Utility.ItemFailed')
          AND JSONExtractUInt(args_json, 'error', 'value', 'index') = ${CIRCUIT_BREAKER_PALLET_INDEX}
        UNION ALL
        SELECT block_height, block_timestamp, extrinsic_index, event_name, NULL,
               reinterpretAsUInt8(substring(unhex(substring(JSONExtractString(args_json, 'result', 'value', 'value', 'error'), 3)), 1, 1)),
               event_name
        FROM price_data.raw_events
        WHERE block_height > ${fromBlock}
          AND event_name = 'Multisig.MultisigExecuted'
          AND JSONExtractUInt(args_json, 'result', 'value', 'value', 'index') = ${CIRCUIT_BREAKER_PALLET_INDEX}
      )
      ORDER BY block_height DESC`,
    format: 'JSONEachRow',
  })
  const trips = await res.json<TripRowWithoutSpec>()
  if (trips.length === 0) return []
  const heights = [...new Set(trips.map(t => Number(t.block_height)))]
  const specRes = await client.query({
    query: `SELECT block_height, any(spec_version) AS spec_version FROM price_data.raw_blocks
            WHERE block_height IN {heights:Array(UInt32)} GROUP BY block_height`,
    query_params: { heights },
    format: 'JSONEachRow',
  })
  return attachTripSpecVersions(trips, await specRes.json<{ block_height: number; spec_version: number }>())
}

/**
 * Puts each trip's block spec_version on it. A trip whose block has no raw_blocks
 * row is dropped, as the inner join it replaces dropped it: the error name depends
 * on the runtime, and a row whose runtime is unknown cannot be named. The floor
 * trails the head by the reorg margin, so a block whose header lands after its
 * events is re-read before it is kept.
 */
export function attachTripSpecVersions(
  trips: readonly TripRowWithoutSpec[],
  blocks: readonly { block_height: number | string; spec_version: number | string }[],
): TripSourceRow[] {
  const spec = new Map(blocks.map(b => [Number(b.block_height), Number(b.spec_version)]))
  const out: TripSourceRow[] = []
  for (const t of trips) {
    const v = spec.get(Number(t.block_height))
    if (v !== undefined) out.push({ ...t, spec_version: v })
  }
  return out
}

/**
 * One incremental step: what the whole history is now, and what may be kept.
 *
 * The floor never moves backwards. A head that reads lower than the last one —
 * a restarted ingester, a lagging replica — would otherwise drop rows out of the
 * cache while the next read only asks about blocks above the OLD floor, and the
 * window between the two would be in neither.
 */
export function mergeTripWindow(
  cached: { upTo: number; rows: TripSourceRow[] } | null,
  fresh: readonly TripSourceRow[],
  headBlock: number,
  margin = TRIP_REORG_MARGIN_BLOCKS,
): { next: { upTo: number; rows: TripSourceRow[] }; all: TripSourceRow[] } {
  const all = [...fresh, ...(cached?.rows ?? [])].sort((a, b) => b.block_height - a.block_height)
  const floor = Math.max(cached?.upTo ?? -1, headBlock - margin)
  return { next: { upTo: floor, rows: all.filter(r => r.block_height <= floor) }, all }
}

async function queryTrips(): Promise<TripSourceRow[]> {
  const from = tripCache?.upTo ?? -1
  const [head, fresh] = await Promise.all([queryHead(), queryTripsAbove(from)])
  // Newest first, as the single read returned them — `buildTrips` takes the
  // newest 25 enforcement rows straight off the front.
  const { next, all } = mergeTripWindow(tripCache, fresh, head.block_height)
  tripCache = next
  return all
}

// The largest single-block |net| Omnipool volume per asset over the peak window.
// Net is the pallet's own quantity (`volume_in - volume_out` for the asset), and
// both legs of every Omnipool sell/buy contribute — router aggregates are excluded
// so a routed trade is counted once, at the pool level the breaker guards.
//
// Held five minutes and revalidated in the background: the answer is a maximum
// over a month, which one more block moves only when it sets a new record, and
// the read walks both legs of 30 days of Omnipool swaps (~3.4M rows) — on the
// dashboard's 20 s rebuild that was 4,250 walks a day for a figure that changed
// a handful of times.
async function queryPeakBlockVolume(): Promise<Map<number, PeakRow>> {
  return cachedSwr('explorer:security:peak-block-volume', 5 * 60_000, 15 * 60_000, queryPeakBlockVolumeUncached)
}

async function queryPeakBlockVolumeUncached(): Promise<Map<number, PeakRow>> {
  const res = await client.query({
    query: `
      WITH legs AS (
        SELECT block_height, asset_in AS asset_id, toInt256(amount_in) AS delta
        FROM price_data.swap_activity
        WHERE event_name IN ('Omnipool.SellExecuted', 'Omnipool.BuyExecuted')
          AND block_timestamp > now() - INTERVAL ${PEAK_WINDOW_DAYS} DAY
        UNION ALL
        SELECT block_height, asset_out AS asset_id, -toInt256(amount_out) AS delta
        FROM price_data.swap_activity
        WHERE event_name IN ('Omnipool.SellExecuted', 'Omnipool.BuyExecuted')
          AND block_timestamp > now() - INTERVAL ${PEAK_WINDOW_DAYS} DAY
      ), per_block AS (
        SELECT asset_id, block_height, abs(sum(delta)) AS net FROM legs GROUP BY asset_id, block_height
      )
      SELECT asset_id, toString(max(net)) AS peak_net, argMax(block_height, net) AS peak_block
      FROM per_block
      WHERE asset_id != ${HUB_ASSET_ID}
      GROUP BY asset_id`,
    format: 'JSONEachRow',
  })
  const rows = await res.json<PeakRow>()
  return new Map(rows.map(r => [Number(r.asset_id), r]))
}

// The newest tradability state each Omnipool asset was ever set to. Assets still
// in the pool read their live bits from the block snapshot; this covers the
// delisted ones, whose last event is the only record left.
const queryOmnipoolTradabilityHistory = (): Promise<LimitEventRow[]> => tradabilityLedger.rows()

// Stableswap stores only NON-default tradability (the setter deletes the row when
// the state returns to fully-tradable), so the newest event per (pool, asset) with
// non-default bits is the current restriction set.
const queryStableswapTradability = async (): Promise<TradabilityEventRow[]> =>
  stableswapTradabilityFromEvents(await tradabilityLedger.rows())

export function stableswapTradabilityFromEvents(
  rows: readonly { event_name: string; args_json: string; block_height: number; event_index: number }[],
): TradabilityEventRow[] {
  const newest = new Map<string, { row: TradabilityEventRow; block_height: number; event_index: number }>()
  for (const r of rows) {
    if (r.event_name !== 'Stableswap.TradableStateUpdated') continue
    const args = safeJson(r.args_json)
    const pool_id = Number(args.poolId)
    const asset_id = Number(args.assetId)
    const bits = Number((args.state as { bits?: unknown } | undefined)?.bits)
    if (!Number.isFinite(pool_id) || !Number.isFinite(asset_id) || !Number.isFinite(bits)) continue
    const key = `${pool_id}:${asset_id}`
    const held = newest.get(key)
    if (held && (held.block_height > r.block_height
      || (held.block_height === r.block_height && held.event_index >= r.event_index))) continue
    newest.set(key, { row: { asset_id, pool_id, bits }, block_height: r.block_height, event_index: r.event_index })
  }
  return [...newest.values()].filter(e => e.row.bits !== 15).map(e => e.row)
}

// Call hashes the technical committee whitelisted that no referendum has
// dispatched yet — each remains dispatchable on the fast whitelisted-caller track.
async function queryOutstandingWhitelistedCalls(): Promise<WhitelistRow[]> {
  return outstandingWhitelistedCalls(await whitelistLedger.rows())
}

// Newest whitelisting first; a hash whitelisted more than once reports its newest,
// and a hash that was EVER dispatched is settled whatever came before or after.
export function outstandingWhitelistedCalls(rows: readonly WhitelistEventRow[]): WhitelistRow[] {
  const whitelisted = new Map<string, WhitelistRow>()
  const dispatched = new Set<string>()
  for (const r of rows) {
    if (r.event_name === 'Whitelist.WhitelistedCallDispatched') { dispatched.add(r.call_hash); continue }
    const prev = whitelisted.get(r.call_hash)
    if (!prev || r.block_height > prev.block_height) {
      whitelisted.set(r.call_hash, { call_hash: r.call_hash, block_height: r.block_height, block_timestamp: r.block_timestamp })
    }
  }
  return [...whitelisted.values()].filter(w => !dispatched.has(w.call_hash)).sort((a, b) => b.block_height - a.block_height)
}

// Solvency per configured market: how much is borrowed, and how much of that sits
// on a position the market can no longer cover. `*_base` is Aave's base currency at
// 8 decimals, i.e. already USD. Health factor is 1e18-scaled.
const MM_BASE = 1e8
const HF_ONE = '1000000000000000000'
// Within 5% of the threshold. Tighter than 10% because a lending market's normal
// operating band sits well above 1 — at 10% the figure is dominated by positions
// that are managed there deliberately rather than ones approaching trouble.
const HF_NEAR = '1050000000000000000'
// `getUserEMode(address)`. A position in an e-mode category borrows correlated
// assets against each other and is configured to sit close to its threshold, so
// counting it as "approaching liquidation" says nothing. The category is only
// readable from the pool contract: matching the position's liquidation threshold
// against the categories' own thresholds misclassifies 186 of 659 borrowers,
// because e-mode category 4/5 share 8500 with ordinary reserves.
const USER_EMODE_SELECTOR = '0xeddf1b79'
// `getReservesList()`, `getConfiguration(address)`, `getUserConfiguration(address)`.
// Aave puts a reserve's debt ceiling in bits 212-251 of its configuration word, and
// a user is in isolation mode when exactly one reserve is flagged as their
// collateral and that reserve carries a ceiling — the rule in
// UserConfiguration.getIsolationModeState. An isolated position can only borrow
// approved stablecoins against a single capped asset, so it is run deliberately
// close to its threshold and says nothing about directional risk.
const RESERVES_LIST_SELECTOR = '0xd1946dbc'
const RESERVE_CONFIG_SELECTOR = '0xc44b11f7'
const USER_CONFIG_SELECTOR = '0x4417a583'
const DEBT_CEILING_SHIFT = 212n
const DEBT_CEILING_BITS = 40n
const EMODE_BATCH = 80
interface SolvencyRow {
  pool: string; borrowers: number; debt_usd: number; collateral_usd: number
  underwater: number; uw_debt_usd: number; uw_collateral_usd: number
  bad_debt_n: number; bad_debt_usd: number
  liquidatable_n: number; liquidatable_usd: number
}
async function queryMarketSolvency(): Promise<Map<string, SolvencyRow>> {
  const debt = `tupleElement(pos, 'total_debt_base')`
  const coll = `tupleElement(pos, 'total_collateral_base')`
  const hf = `tupleElement(pos, 'health_factor')`
  const borrowing = `${debt} > 0`
  const underwater = `${borrowing} AND ${hf} < ${HF_ONE}`
  // Float subtraction, not UInt256: `debt - coll` would wrap on a covered position
  // even though sumIf discards it, and the result is divided into a float anyway.
  const shortfall = `toFloat64(${debt}) - toFloat64(${coll})`
  const uncovered = `${borrowing} AND ${coll} < ${debt}`
  const res = await client.query({
    query: `
      WITH p AS (
        SELECT lower(pool_address) AS pool, argMaxMerge(position_state) AS pos
        FROM price_data.money_market_latest_positions
        GROUP BY user_address, pool
      )
      SELECT pool,
             countIf(${borrowing}) AS borrowers,
             toFloat64(sum(${debt})) / ${MM_BASE} AS debt_usd,
             toFloat64(sumIf(${coll}, ${borrowing})) / ${MM_BASE} AS collateral_usd,
             countIf(${underwater}) AS underwater,
             toFloat64(sumIf(${debt}, ${underwater})) / ${MM_BASE} AS uw_debt_usd,
             toFloat64(sumIf(${coll}, ${underwater})) / ${MM_BASE} AS uw_collateral_usd,
             countIf(${uncovered}) AS bad_debt_n,
             sumIf(${shortfall}, ${uncovered}) / ${MM_BASE} AS bad_debt_usd,
             countIf(${underwater} AND ${coll} >= ${debt}) AS liquidatable_n,
             toFloat64(sumIf(${debt}, ${underwater} AND ${coll} >= ${debt})) / ${MM_BASE} AS liquidatable_usd
      FROM p GROUP BY pool`,
    format: 'JSONEachRow',
  })
  const rows = await res.json<SolvencyRow>()
  return new Map(rows.map(r => [r.pool, r]))
}

interface LiquidationCountRow { day: string; week: string; month: string; total: string; last: string | null }
export interface LiquidationEventRow { block_height: number; block_timestamp: string; extrinsic_index: number | null; user: string; collateral: string; debt: string }

// Every market's own LiquidationCall, from its projection. `Liquidation.Liquidated` is only
// the pallet's liquidator on the main market: a GIGAHDX liquidation emits
// `GigaHdxLiquidated`, and a third party liquidating through the EVM emits neither (1,274
// of 13,129 liquidations). The projection holds a few MB, so the whole table is counted
// each time; `FINAL` drops replayed rows.
async function queryLiquidations(): Promise<{ counts: LiquidationCountRow; recent: LiquidationEventRow[] }> {
  const [countRes, recentRes] = await Promise.all([
    client.query({
      query: `SELECT countIf(block_timestamp > now() - INTERVAL 1 DAY) AS day,
                     countIf(block_timestamp > now() - INTERVAL 7 DAY) AS week,
                     countIf(block_timestamp > now() - INTERVAL 30 DAY) AS month,
                     count() AS total,
                     if(count() = 0, NULL, toString(max(block_timestamp))) AS last
              FROM price_data.money_market_liquidation_calls FINAL`,
      format: 'JSONEachRow',
    }),
    client.query({
      query: `WITH latest AS (
                SELECT block_height, event_index FROM price_data.money_market_liquidation_calls FINAL
                ORDER BY block_height DESC, event_index DESC LIMIT 12
              )
              SELECT c.block_height AS block_height, toString(c.block_timestamp) AS block_timestamp, l.extrinsic_index AS extrinsic_index,
                     lower(JSONExtractString(c.decoded_args_json, 'user')) AS user,
                     lower(JSONExtractString(c.decoded_args_json, 'collateralAsset')) AS collateral,
                     lower(JSONExtractString(c.decoded_args_json, 'debtAsset')) AS debt
              FROM (
                SELECT block_height, event_index, block_timestamp, decoded_args_json FROM price_data.raw_money_market_events
                WHERE block_height IN (SELECT block_height FROM latest) AND event_name = 'LiquidationCall'
                  AND (block_height, event_index) IN (SELECT block_height, event_index FROM latest)
                LIMIT 1 BY block_height, event_index
              ) AS c
              LEFT ANY JOIN (
                SELECT block_height, event_index, extrinsic_index FROM price_data.raw_evm_logs
                WHERE block_height IN (SELECT block_height FROM latest)
              ) AS l ON l.block_height = c.block_height AND l.event_index = c.event_index
              ORDER BY c.block_height DESC, c.event_index DESC`,
      format: 'JSONEachRow',
    }),
  ])
  return {
    counts: (await countRes.json<LiquidationCountRow>())[0] ?? { day: '0', week: '0', month: '0', total: '0', last: null },
    recent: await recentRes.json<LiquidationEventRow>(),
  }
}

// The biggest single Omnipool liquidity events in the window. Ranked by raw amount
// within each asset — the cross-asset comparison the page makes is the share of the
// asset's own per-block allowance, not a USD value, so no valuation is needed.
interface LiquidityMoveRow { event_name: string; asset_id: number; amount: string; block_height: number; ts: string; extrinsic_index: number | null }
async function queryLargestLiquidityMoves(): Promise<LiquidityMoveRow[]> {
  const res = await client.query({
    query: `SELECT event_name, asset_id, amount, block_height, toString(block_timestamp) AS ts, extrinsic_index
            FROM price_data.liquidity_activity
            WHERE block_timestamp > now() - INTERVAL ${PEAK_WINDOW_DAYS} DAY
              AND event_name IN ('Omnipool.LiquidityAdded', 'Omnipool.LiquidityRemoved')
            ORDER BY asset_id, toUInt256OrZero(amount) DESC
            LIMIT 1 BY asset_id, event_name`,
    format: 'JSONEachRow',
  })
  return res.json<LiquidityMoveRow>()
}

interface RuntimeRow { spec_version: number; upgrades: string; block_height: number; block_timestamp: string }
async function queryRuntime(): Promise<RuntimeRow | null> {
  const res = await client.query({
    query: `SELECT spec_version, block_height, toString(detected_at) AS block_timestamp,
                   (SELECT toString(count()) FROM price_data.runtime_upgrades) AS upgrades
            FROM price_data.runtime_upgrades ORDER BY block_height DESC LIMIT 1`,
    format: 'JSONEachRow',
  })
  return (await res.json<RuntimeRow>())[0] ?? null
}

// pallet_collective emits no membership event, so the committee's roster is only
// recorded in the referendum preimage that set it. `referendum_proposals` holds
// EVERY hash a `Referenda.Submitted` named, regardless of outcome, and
// submitting a referendum is permissionless — so the newest `set_members` row is
// not the live roster, it is the newest one anybody PROPOSED. The roster is only
// the newest whose referendum actually reached `Referenda.Confirmed`; with none
// resolved the dashboard carries no roster rather than a proposed one.
export function newestEnactedRoster(
  proposals: (MemberRow & { proposal_hash: string })[],
  submitted: { proposal_hash: string; ref_index: number }[],
  confirmed: { ref_index: number; block_height: number }[],
): MemberRow | null {
  const enactedAt = new Map<number, number>()
  for (const c of confirmed) enactedAt.set(c.ref_index, Math.max(enactedAt.get(c.ref_index) ?? 0, c.block_height))
  const byHash = new Map<string, number>()
  for (const s of submitted) {
    const at = enactedAt.get(s.ref_index)
    if (at == null) continue
    byHash.set(s.proposal_hash, Math.max(byHash.get(s.proposal_hash) ?? 0, at))
  }
  let best: MemberRow | null = null
  let bestAt = -1
  for (const p of proposals) {
    const at = byHash.get(p.proposal_hash)
    if (at == null || at <= bestAt) continue
    best = { block_height: p.block_height, args_json: p.args_json }
    bestAt = at
  }
  return best
}

async function queryTechCommittee(): Promise<MemberRow | null> {
  // Three small reads, all over tables in the low thousands of rows: every
  // `set_members` preimage ever noted, and the submission/confirmation lifecycle
  // rows that say which of them a referendum actually enacted.
  const [propRes, subRes, confRes] = await Promise.all([
    client.query({
      query: `SELECT proposal_hash, noted_block AS block_height, args_json
              FROM price_data.referendum_proposals FINAL
              WHERE pallet = 'TechnicalCommittee' AND call_name = 'set_members'`,
      format: 'JSONEachRow',
    }),
    client.query({
      query: `SELECT DISTINCT JSONExtractString(args_json, 'proposal', 'hash') AS proposal_hash, ref_index
              FROM price_data.referendum_lifecycle_events
              WHERE pallet = 'opengov' AND event_name = 'Referenda.Submitted'
                AND JSONExtractString(args_json, 'proposal', 'hash') != ''`,
      format: 'JSONEachRow',
    }),
    client.query({
      query: `SELECT ref_index, max(block_height) AS block_height
              FROM price_data.referendum_lifecycle_events
              WHERE pallet = 'opengov' AND event_name IN ('Referenda.Confirmed', 'Referenda.Approved')
              GROUP BY ref_index`,
      format: 'JSONEachRow',
    }),
  ])
  return newestEnactedRoster(
    await propRes.json<MemberRow & { proposal_hash: string }>(),
    await subRes.json<{ proposal_hash: string; ref_index: number }>(),
    await confRes.json<{ ref_index: number; block_height: number }>(),
  )
}

// builders

function safeJson(s: string | null | undefined): Record<string, unknown> {
  if (!s) return {}
  try {
    const v = JSON.parse(s)
    return v && typeof v === 'object' ? v as Record<string, unknown> : {}
  } catch { return {} }
}

function buildWithdrawView(snap: ChainSnapshot | null, limitEvents: LimitEventRow[], prices: Map<number, PriceInfo>): WithdrawLimitView {
  const armed = limitEvents.find(e => e.event_name === 'CircuitBreaker.WithdrawLimitConfigUpdated')
  const everTripped = limitEvents.some(e => e.event_name === 'CircuitBreaker.WithdrawLockdownTriggered')
  const w = snap?.withdraw
  if (!w) {
    return {
      configured: false, limit: null, used: null, limitUsd: null, usedUsd: null, usagePct: null, windowMs: null, lastCreditedMs: null,
      lockdownUntilMs: null,
      armedAt: armed ? { blockHeight: armed.block_height, blockTimestamp: armed.block_timestamp } : null,
      everTripped, egressAccounts: [], localAssets: [], externalAssetCount: 0,
    }
  }
  const lockedDown = w.lockdownUntilMs != null && snap!.nowMs < w.lockdownUntilMs
  const used = decayedAccumulator(w.accumulatorRaw, w.lastUpdateMs, snap!.nowMs, w.windowMs, lockedDown)
  return {
    configured: true,
    limit: toHuman(w.limitRaw, HDX_DECIMALS),
    used: toHuman(used, HDX_DECIMALS),
    limitUsd: usdOfRaw(prices, HDX_ASSET_ID, w.limitRaw, HDX_DECIMALS),
    usedUsd: usdOfRaw(prices, HDX_ASSET_ID, used, HDX_DECIMALS),
    usagePct: w.limitRaw > 0n ? Number((used * 1_000_000n) / w.limitRaw) / 10_000 : null,
    windowMs: w.windowMs,
    lastCreditedMs: w.lastUpdateMs || null,
    lockdownUntilMs: lockedDown ? w.lockdownUntilMs : null,
    armedAt: armed ? { blockHeight: armed.block_height, blockTimestamp: armed.block_timestamp } : null,
    everTripped,
    egressAccounts: snap!.egressAccounts.map(a => ({ account: accountRef(a), chain: egressSinkChain(a) })),
    localAssets: snap!.localCategoryAssets.map(asset),
    externalAssetCount: snap!.externalCategoryCount,
  }
}

function buildFuses(
  snap: ChainSnapshot | null,
  registryLimits: Map<number, bigint>,
  lockdowns: LockdownEvent[],
  releaseTotal: number,
  headBlock: number,
  prices: Map<number, PriceInfo>,
  period: FusePeriod,
): SecurityDashboard['fuses'] {
  const perAssetLockdowns = new Map<number, number>()
  for (const l of lockdowns) perAssetLockdowns.set(l.asset.assetId, (perAssetLockdowns.get(l.asset.assetId) ?? 0) + 1)

  const rows: FuseRow[] = []
  for (const [assetId, limitRaw] of registryLimits) {
    const descriptor = asset(assetId)
    const verdict = snap
      ? classifyFuse(limitRaw, snap.lockdowns.get(assetId), snap.issuance.get(assetId), headBlock, period.blocks, snap.nonIssuance.get(assetId))
      : null
    rows.push({
      asset: descriptor,
      // The limit is indexed, so a frozen fuse still reads as frozen with no
      // chain snapshot; only the period state needs one.
      status: verdict?.status ?? (limitRaw === 0n ? 'frozen' : 'unarmed'),
      limit: limitRaw.toString(),
      used: (verdict?.usedRaw ?? 0n).toString(),
      limitUsd: usdOfRaw(prices, assetId, limitRaw, descriptor.decimals),
      usedUsd: usdOfRaw(prices, assetId, verdict?.usedRaw ?? 0n, descriptor.decimals),
      headroom: (verdict?.headroomRaw ?? limitRaw).toString(),
      usagePct: verdict?.usagePct ?? 0,
      untilBlock: verdict?.untilBlock ?? null,
      periodEndBlock: verdict?.periodEndBlock ?? null,
      category: snap ? (snap.localCategoryAssets.includes(assetId) ? 'local' : 'external') : null,
      lockdownCount: perAssetLockdowns.get(assetId) ?? 0,
    })
  }
  // Loaded fuses first, then the ones that have ever tripped, then by symbol —
  // so the grid reads worst-first and stays stable between polls.
  rows.sort((a, b) => b.usagePct - a.usagePct || b.lockdownCount - a.lockdownCount || a.asset.symbol.localeCompare(b.asset.symbol))

  return {
    periodBlocks: period.blocks,
    periodSource: period.source,
    rows,
    lockedCount: rows.filter(r => r.status === 'locked').length,
    frozenCount: rows.filter(r => r.status === 'frozen').length,
    lockdownTotal: lockdowns.length,
    releaseTotal,
    lockdowns: lockdowns.slice().reverse(),
  }
}

export interface RegistryLimitRow {
  block_height: number
  block_timestamp: string
  extrinsic_index: number | null
  asset_id: number
  xcm_rate_limit: string
}

// A deposit fuse's limit IS the registry's `xcm_rate_limit`, so moving one is a
// safety action even though it arrives as an asset-registry event rather than a
// circuit-breaker one. `Registered` and `Updated` restate the asset's entire entry
// and most updates leave the limit alone, so only a row that actually moves it
// earns a ledger entry. An absent or empty value means the asset carries no limit;
// a declared zero is a limit of zero, which freezes deposits — the same reading
// loadRegistryLimits applies to the newest event per asset. Rows must arrive
// grouped by asset and ordered by block within each.
export function registryLimitChanges(rows: RegistryLimitRow[]): SafetyEvent[] {
  const out: SafetyEvent[] = []
  const previous = new Map<number, bigint | null>()
  for (const r of rows) {
    const assetId = Number(r.asset_id)
    if (!Number.isInteger(assetId) || assetId < 0) continue
    const next = parseRegistryLimit(r.xcm_rate_limit)
    const seen = previous.has(assetId)
    const prev = previous.get(assetId) ?? null
    previous.set(assetId, next)
    if (prev === next) continue
    // Registration without a fuse is not an action, so only a limit that exists
    // on one side of the change is worth a line.
    if (!seen && next === null) continue
    const descriptor = asset(assetId)
    // Zero is the one move that changes what KIND of action this is: closing the
    // fuse to nothing is a freeze, and reopening it is a release.
    const froze = next === 0n
    const thawed = prev === 0n
    const label = froze
      ? 'Deposits frozen'
      : thawed ? 'Deposits unfrozen'
        : next === null ? 'Deposit limit removed'
          : prev === null ? 'Deposit limit set' : 'Deposit limit changed'
    const next_ = froze ? '0 — every deposit is held in reserve' : next === null ? 'no limit' : fuseAmount(next, descriptor.decimals)
    const was = prev === null || next === null ? '' : ` (was ${thawed ? '0' : fuseAmount(prev, descriptor.decimals)})`
    out.push({
      kind: froze ? 'freeze' : thawed ? 'unfreeze' : 'limit',
      label,
      detail: `${descriptor.symbol} → ${next_}${was}`,
      blockHeight: r.block_height,
      blockTimestamp: r.block_timestamp,
      extrinsicIndex: extrinsicIndexOf(r.extrinsic_index),
      asset: descriptor,
    })
  }
  return out
}

// `null` means the registry declares no limit at all. Zero is a value, not an
// absence — see loadRegistryLimits.
function parseRegistryLimit(raw: string | null | undefined): bigint | null {
  if (!raw || raw === 'null') return null
  try {
    const limit = BigInt(raw)
    return limit >= 0n ? limit : null
  } catch { return null }
}

// Fuse limits run from half a WBTC to millions of vASTR, so the precision follows
// the magnitude rather than a fixed number of decimals.
function fuseAmount(raw: bigint, decimals: number): string {
  const value = toHuman(raw, decimals)
  return value.toLocaleString('en-US', { maximumFractionDigits: value >= 1000 ? 0 : value >= 1 ? 2 : 6 })
}

/**
 * How far the chain is known to have reached, for deciding which lockdown
 * windows have elapsed: `height` is a block every raw_events row at or below
 * which the lockdown ledger's read could see, and `timestamps` the real time of
 * each `until` height at or below it.
 */
export interface LockdownReach { height: number; timestamps: ReadonlyMap<number, string> }

// Pair each AssetLockdown with the moment it stopped holding deposits.
//
// A lockdown ENDS at its own `until` block: the pallet treats `Locked(until)` as
// active only while `until > current_block` (`classify_state`, and
// `release_deposit`'s guard), so from block `until` on a deposit under the limit
// mints. Nothing is emitted then. `AssetLockdownRemoved` comes only with the
// next deposit of that asset — hours or days later, whenever someone happens to
// mint — and an over-limit deposit after expiry re-locks the asset with a fresh
// AssetLockdown and no removal at all. Dated by the removal row, the clear would
// arrive with the next use of the limit; so an elapsed window is dated by `until`
// once the chain has reached it, and the late removal is bookkeeping.
// A removal BEFORE `until` is a governance lift (`force_lift_lockdown`) and is
// dated by its own row.
export function pairLockdowns(rows: LimitEventRow[], reach: LockdownReach = { height: 0, timestamps: new Map() }): LockdownEvent[] {
  const open = new Map<number, LockdownEvent>()
  const out: LockdownEvent[] = []
  // Closes an open lockdown at its `until`, true when the chain has reached it.
  const elapse = (event: LockdownEvent): boolean => {
    const at = reach.timestamps.get(event.untilBlock)
    if (event.untilBlock <= 0 || event.untilBlock > reach.height || at == null) return false
    event.liftedAtBlock = event.untilBlock
    event.liftedAtTimestamp = at
    event.liftedEarly = false
    event.liftedExtrinsicIndex = null
    return true
  }
  for (const r of rows) {
    const args = safeJson(r.args_json)
    const assetId = Number(args.assetId ?? -1)
    if (!Number.isInteger(assetId) || assetId < 0) continue
    if (r.event_name === 'CircuitBreaker.AssetLockdown') {
      // An expired lockdown re-tripped by an over-limit deposit: no removal
      // between the two, but the first one still ended at its `until`.
      const previous = open.get(assetId)
      if (previous) elapse(previous)
      const event: LockdownEvent = {
        asset: asset(assetId),
        blockHeight: r.block_height,
        blockTimestamp: r.block_timestamp,
        untilBlock: Number(args.until ?? 0),
        liftedAtBlock: null,
        liftedAtTimestamp: null,
        liftedEarly: null,
        extrinsicIndex: extrinsicIndexOf(r.extrinsic_index),
        liftedExtrinsicIndex: null,
      }
      open.set(assetId, event)
      out.push(event)
    } else {
      const event = open.get(assetId)
      if (!event) continue
      open.delete(assetId)
      if (event.untilBlock > 0 && r.block_height >= event.untilBlock) {
        // The window had already elapsed; this removal is the next deposit's
        // bookkeeping. `until` sits at or below this row, so it is reached
        // unless its block's timestamp is missing from raw, which leaves the
        // clear unstated rather than dated by the deposit.
        elapse(event)
        continue
      }
      event.liftedAtBlock = r.block_height
      event.liftedAtTimestamp = r.block_timestamp
      event.liftedEarly = event.untilBlock > 0
      event.liftedExtrinsicIndex = extrinsicIndexOf(r.extrinsic_index)
    }
  }
  for (const event of open.values()) elapse(event)
  return out
}

function buildPerBlock(
  snap: ChainSnapshot | null,
  pools: Awaited<ReturnType<typeof loadCurrentPools>>,
  prices: Map<number, PriceInfo>,
  peaks: Map<number, PeakRow>,
): SecurityDashboard['perBlock'] {
  const rows: PerBlockRow[] = []
  const defaults = snap?.defaults ?? breakerDefaults()
  for (const [assetId, state] of pools.omnipool) {
    if (assetId === HUB_ASSET_ID) continue
    const descriptor = asset(assetId)
    const tradeLimit = snap?.tradeLimits.get(assetId) ?? defaults.trade
    const addLimit = snap?.addLimits.has(assetId) ? snap.addLimits.get(assetId)! : defaults.add
    const removeLimit = snap?.removeLimits.has(assetId) ? snap.removeLimits.get(assetId)! : defaults.remove
    const tradeAllowance = allowanceFor(state.reserve, tradeLimit) ?? 0n
    const peak = peaks.get(assetId)
    const peakNet = peak ? BigInt(peak.peak_net) : null
    rows.push({
      asset: descriptor,
      reserve: state.reserve.toString(),
      reserveUsd: usdOfRaw(prices, assetId, state.reserve, descriptor.decimals),
      tradeLimitPct: rationalPct(tradeLimit),
      tradeAllowance: tradeAllowance.toString(),
      tradeAllowanceUsd: usdOfRaw(prices, assetId, tradeAllowance, descriptor.decimals),
      addLimitPct: addLimit ? rationalPct(addLimit) : null,
      addAllowance: allowanceFor(state.reserve, addLimit)?.toString() ?? null,
      removeLimitPct: removeLimit ? rationalPct(removeLimit) : null,
      removeAllowance: allowanceFor(state.reserve, removeLimit)?.toString() ?? null,
      overridden: Boolean(snap?.tradeLimits.has(assetId) || snap?.addLimits.has(assetId) || snap?.removeLimits.has(assetId)),
      peakBlockNet: peakNet?.toString() ?? null,
      peakBlockHeight: peak?.peak_block ?? null,
      peakPressurePct: peakNet != null && tradeAllowance > 0n ? Number((peakNet * 10_000n) / tradeAllowance) / 100 : null,
      tradable: tradableFlags(state.tradable),
    })
  }
  rows.sort((a, b) => (b.reserveUsd ?? -1) - (a.reserveUsd ?? -1))
  return {
    defaultTradePct: rationalPct(defaults.trade),
    defaultAddPct: defaults.add ? rationalPct(defaults.add) : null,
    defaultRemovePct: defaults.remove ? rationalPct(defaults.remove) : null,
    rows,
    peakWindowDays: PEAK_WINDOW_DAYS,
  }
}

// A tradability state as the ledger words it. The reader's question is "what is
// switched off", so the shorter side of the mask speaks: naming the surviving
// permissions instead made six rows read "Sell · Buy · Remove liquidity" when
// the one fact that changed was Add liquidity turning off. When more is off
// than on, the allowed remainder is the shorter, clearer statement.
export function tradabilityStateName(bits: number): string {
  if (bits === 15) return 'fully tradable'
  if (bits === 0) return 'frozen — nothing allowed'
  const allowed = tradableFlags(bits)
  const blocked = tradableFlags(~bits & 15)
  return blocked.length <= allowed.length
    ? `${blocked.join(' · ')} off`
    : `only ${allowed.join(' · ')} allowed`
}

// The circuit-breaker errors that mean a limit actually stopped something. The
// pallet's other errors are administrative — a malformed limit, a release against
// an asset that is not locked — and counting them as trips would overstate how
// often the breakers bite.
const ENFORCEMENT_ERRORS = new Set([
  'MaxLiquidityLimitPerBlockReached',
  'TokenOutflowLimitReached',
  'TokenInfluxLimitReached',
  'AssetInLockdown',
  'WithdrawLockdownActive',
  'GlobalWithdrawLimitExceeded',
  'DepositLimitExceededForWhitelistedAccount',
])

function buildTrips(rows: TripSourceRow[]): SecurityDashboard['trips'] {
  const byError = new Map<string, number>()
  const byYear = new Map<number, number>()
  const recent: TripRow[] = []
  let directTotal = 0
  let nestedTotal = 0
  let enforcementTotal = 0
  for (const r of rows) {
    const resolved = resolveModuleError(r.spec_version, CIRCUIT_BREAKER_PALLET_INDEX, r.error_index)
    const name = resolved?.name ?? `Error #${r.error_index}`
    const enforcement = ENFORCEMENT_ERRORS.has(name)
    byError.set(name, (byError.get(name) ?? 0) + 1)
    if (!enforcement) {
      if (r.source === 'extrinsic') directTotal += 1
      else nestedTotal += 1
      continue
    }
    enforcementTotal += 1
    const year = new Date(r.block_timestamp + 'Z').getUTCFullYear()
    byYear.set(year, (byYear.get(year) ?? 0) + 1)
    if (r.source === 'extrinsic') {
      directTotal += 1
      if (recent.length < 25) {
        recent.push({
          blockHeight: r.block_height,
          blockTimestamp: r.block_timestamp,
          extrinsicId: extrinsicId(r.block_height, r.extrinsic_index) ?? String(r.block_height),
          callName: r.call_name,
          errorName: name,
          account: r.signer ? accountRef(r.signer) : null,
        })
      }
    } else {
      nestedTotal += 1
    }
  }
  return {
    total: rows.length,
    enforcementTotal,
    directTotal,
    nestedTotal,
    byError: [...byError.entries()].map(([name, count]) => ({ name, count, enforcement: ENFORCEMENT_ERRORS.has(name) })).sort((a, b) => b.count - a.count),
    byYear: [...byYear.entries()].map(([year, count]) => ({ year, count })).sort((a, b) => a.year - b.year),
    recent,
  }
}

// The currently-paused set, replayed from the pause ledger. Chain state is the
// authority when the snapshot is available and is expected to agree; the replay is
// what supplies each entry's "paused since".
export function replayPauses(rows: PauseEventRow[]): Map<string, PauseEventRow> {
  const live = new Map<string, PauseEventRow>()
  for (const r of rows) {
    const key = `${hexToUtf8(r.pallet_hex)}.${hexToUtf8(r.call_hex)}`
    if (r.event_name === 'TransactionPause.TransactionPaused') live.set(key, r)
    else live.delete(key)
  }
  return live
}

// Pallets that no longer exist in the runtime. A pause row outlives its pallet's
// removal, so the entry stands while gating nothing.
const RETIRED_PALLETS = new Set(['Elections', 'Council', 'Tips', 'Sudo'])

function buildFreezes(
  snap: ChainSnapshot | null,
  pools: Awaited<ReturnType<typeof loadCurrentPools>>,
  pauseEvents: PauseEventRow[],
  stableswap: TradabilityEventRow[],
  tradabilityHistory: LimitEventRow[],
): SecurityDashboard['freezes'] {
  const replayed = replayPauses(pauseEvents)
  // Chain state decides which entries exist; the replay supplies their history.
  const liveKeys = snap ? snap.paused.map(p => `${p.pallet}.${p.call}`) : [...replayed.keys()]
  const paused: PausedCall[] = liveKeys.map(key => {
    const [pallet, ...rest] = key.split('.')
    const call = rest.join('.')
    const event = replayed.get(key)
    return {
      pallet,
      call,
      pausedAtBlock: event?.block_height ?? null,
      pausedAtTimestamp: event?.block_timestamp ?? null,
      extrinsicIndex: event ? extrinsicIndexOf(event.extrinsic_index) : null,
      orphaned: RETIRED_PALLETS.has(pallet),
    }
  }).sort((a, b) => (b.pausedAtBlock ?? 0) - (a.pausedAtBlock ?? 0))

  // Omnipool assets still in the pool carry live bits in the block snapshot;
  // anything short of all four flags is a restriction worth naming.
  const omnipool: TradabilityRow[] = []
  for (const [assetId, state] of pools.omnipool) {
    if (state.tradable === 15) continue
    omnipool.push({ asset: asset(assetId), poolId: null, bits: state.tradable, flags: tradableFlags(state.tradable) })
  }
  // Assets whose last tradability state restricted them and that have since left
  // the pool. Freezing an asset IS how it is wound down, so these are completed
  // offboardings rather than live restrictions and are listed separately.
  const delistedBits = new Map<number, number>()
  for (const r of tradabilityHistory) {
    if (r.event_name !== 'Omnipool.TradableStateUpdated') continue
    const args = safeJson(r.args_json)
    const assetId = Number(args.assetId ?? -1)
    const bits = Number((args.state as { bits?: number } | undefined)?.bits ?? 0)
    if (Number.isInteger(assetId) && assetId >= 0 && !pools.omnipool.has(assetId)) delistedBits.set(assetId, bits)
  }
  const delisted: TradabilityRow[] = [...delistedBits.entries()]
    .filter(([, bits]) => bits !== 15)
    .map(([assetId, bits]) => ({ asset: asset(assetId), poolId: null, bits, flags: tradableFlags(bits) }))
    .sort((a, b) => a.bits - b.bits || a.asset.assetId - b.asset.assetId)

  return {
    paused,
    hubTradability: tradableFlags(snap?.hubTradability ?? 0),
    omnipool,
    omnipoolAssetCount: [...pools.omnipool.keys()].filter(id => id !== HUB_ASSET_ID).length,
    delisted,
    stableswap: stableswap.map(r => ({ asset: asset(r.asset_id), poolId: r.pool_id, bits: r.bits, flags: tradableFlags(r.bits) })),
  }
}

function buildSolvency(rows: Map<string, SolvencyRow>, snap: ChainSnapshot | null): MarketSolvency[] {
  return mmMarkets().map(m => {
    const r = rows.get(m.poolProxy)
    const near = snap?.nearNonEmode.get(m.poolProxy)
    return {
      key: m.key, label: m.label, role: m.role,
      borrowers: r?.borrowers ?? 0,
      debtUsd: r?.debt_usd ?? 0,
      collateralUsd: r?.collateral_usd ?? 0,
      underwaterCount: r?.underwater ?? 0,
      underwaterDebtUsd: r?.uw_debt_usd ?? 0,
      underwaterCollateralUsd: r?.uw_collateral_usd ?? 0,
      badDebtCount: r?.bad_debt_n ?? 0,
      badDebtUsd: r?.bad_debt_usd ?? 0,
      liquidatableCount: r?.liquidatable_n ?? 0,
      liquidatableDebtUsd: r?.liquidatable_usd ?? 0,
      nearLiquidationCount: near?.count ?? null,
      nearLiquidationDebtUsd: near?.debtUsd ?? null,
    }
  })
}

export function buildLiquidations(input: { counts: LiquidationCountRow; recent: LiquidationEventRow[] }): SecurityDashboard['risk']['liquidations'] {
  const recent: LiquidationRow[] = []
  for (const r of input.recent) {
    const collateral = assetIdFromMmAddress(r.collateral), debt = assetIdFromMmAddress(r.debt)
    if (!r.user || collateral == null || debt == null) continue
    recent.push({
      blockHeight: r.block_height,
      blockTimestamp: r.block_timestamp,
      extrinsicIndex: extrinsicIndexOf(r.extrinsic_index),
      borrower: accountRef(r.user),
      collateral: asset(collateral),
      debt: asset(debt),
    })
  }
  return {
    day: Number(input.counts.day), week: Number(input.counts.week),
    month: Number(input.counts.month), total: Number(input.counts.total),
    lastTimestamp: input.counts.last || null,
    recent,
  }
}

// Each move is put next to the allowance the circuit breaker measures it against,
// so one number says how close a real liquidity event came to the per-block cap.
// Assets no longer in the pool have no current reserve, so they carry no share.
function buildLiquidityMoves(
  rows: LiquidityMoveRow[],
  snap: ChainSnapshot | null,
  pools: Awaited<ReturnType<typeof loadCurrentPools>>,
): LiquidityMove[] {
  const out: LiquidityMove[] = []
  const defaults = snap?.defaults ?? breakerDefaults()
  for (const r of rows) {
    const assetId = Number(r.asset_id)
    if (assetId === HUB_ASSET_ID) continue
    let amount: bigint
    try { amount = BigInt(r.amount) } catch { continue }
    if (amount <= 0n) continue
    const kind: LiquidityMove['kind'] = r.event_name === 'Omnipool.LiquidityRemoved' ? 'remove' : 'add'
    const state = pools.omnipool.get(assetId)
    const overrides = kind === 'add' ? snap?.addLimits : snap?.removeLimits
    const limit = overrides?.has(assetId) ? overrides.get(assetId)! : defaults[kind]
    const allowance = state ? allowanceFor(state.reserve, limit) : null
    out.push({
      asset: asset(assetId), kind,
      amount: amount.toString(),
      blockHeight: r.block_height,
      blockTimestamp: r.ts,
      extrinsicIndex: extrinsicIndexOf(r.extrinsic_index),
      allowance: allowance?.toString() ?? null,
      shareOfAllowancePct: allowance != null && allowance > 0n ? Number((amount * 1_000_000n) / allowance) / 10_000 : null,
    })
  }
  // Closest to its own cap first — the ranking the breaker cares about.
  return out.sort((a, b) => (b.shareOfAllowancePct ?? -1) - (a.shareOfAllowancePct ?? -1)).slice(0, 12)
}

const LIMIT_EVENT_LABEL: Record<string, string> = {
  'CircuitBreaker.TradeVolumeLimitChanged': 'Trade volume limit changed',
  'CircuitBreaker.AddLiquidityLimitChanged': 'Add-liquidity limit changed',
  'CircuitBreaker.RemoveLiquidityLimitChanged': 'Remove-liquidity limit changed',
  'CircuitBreaker.WithdrawLimitConfigUpdated': 'Global withdraw limit set',
  'CircuitBreaker.WithdrawLockdownTriggered': 'Withdrawals locked',
  'CircuitBreaker.WithdrawLockdownLifted': 'Global withdraw lockdown lifted',
  'CircuitBreaker.WithdrawLockdownReset': 'Global withdraw lockdown reset',
  'CircuitBreaker.EgressAccountsAdded': 'Exit accounts added',
  'CircuitBreaker.EgressAccountsRemoved': 'Exit accounts removed',
}

// The global withdraw budget as the ledger states it: an HDX allowance per window.
export function withdrawConfigText(args: Record<string, unknown>): string {
  const limit = toHuman(BigInt(String(args.limit ?? '0')), HDX_DECIMALS)
  return `${limit.toLocaleString('en-US', { maximumFractionDigits: 0 })} HDX per ${Math.round(Number(args.window ?? 0) / 3_600_000)}h`
}

// One chronological ledger of every governance action against a safety control,
// newest first. Configuration events, pauses, lockdowns and tradability flips read
// as one story, which is how they were actually applied — several of them arrived
// in the same committee batch.
/**
 * The real timestamps of every `until` height the chain has already reached —
 * read from raw_events, the table `reachedHeight` was measured on, so a height
 * counted as reached always has its timestamp (every block carries events).
 */
async function resolveLockTimes(
  lockdownRows: LimitEventRow[],
  head: { height: number; timestamp: string },
  reachedHeight: number,
): Promise<{ actual: ReadonlyMap<number, string>; head: { height: number; timestamp: string }; paceMs: number }> {
  const wanted = new Set<number>()
  const reached = Math.max(head.height, reachedHeight)
  for (const e of lockdownRows) {
    if (e.event_name !== 'CircuitBreaker.AssetLockdown') continue
    const until = Number(safeJson(e.args_json).until ?? 0)
    if (until > 0 && until <= reached) wanted.add(until)
  }
  const actual = new Map<number, string>()
  if (wanted.size) {
    const res = await client.query({
      query: `SELECT block_height, any(block_timestamp) AS block_timestamp FROM price_data.raw_events
              WHERE block_height IN ({hs:Array(UInt32)}) GROUP BY block_height`,
      query_params: { hs: [...wanted] },
      format: 'JSONEachRow',
    })
    for (const r of await res.json<{ block_height: number; block_timestamp: string }>()) {
      actual.set(Number(r.block_height), r.block_timestamp)
    }
  }
  return { actual, head, paceMs: (await resolveParaBlockTime(client)).nominalMs }
}

/**
 * When a lock lifts, stated as a time a reader can act on.
 *
 * "until block 14,871,261" is the chain's own answer and an unreadable one: no
 * reader knows whether that is tomorrow or in March. The height stays — it is
 * the fact the chain recorded, and the only thing another tool can be pointed
 * at — but it moves behind the time it means.
 *
 * A height the chain has ALREADY reached carries a real timestamp, and is stated
 * as fact. One it has not is projected from the indexed head at the chain's own
 * pace and marked `~`, because it moves when the pace does — and the pace has
 * moved: ~12s blocks until Q3 2025, ~6s until runtime 440, ~2s since. Projecting
 * a PAST height backwards would cross those eras and quietly lie, which is why
 * the real timestamp is read instead of estimated.
 */
export function lockUntilLabel(
  until: number,
  actualTimestamps: ReadonlyMap<number, string>,
  head: { height: number; timestamp: string } | null,
  paceMs: number,
): string {
  const height = `block ${until.toLocaleString('en-US')}`
  const known = actualTimestamps.get(until)
  if (known) return `${utcMinute(known)} (${height})`
  const headMs = head ? Date.parse(`${head.timestamp.replace(' ', 'T')}Z`) : NaN
  if (!head || !Number.isFinite(headMs) || until <= head.height || paceMs <= 0) return height
  const eta = new Date(headMs + (until - head.height) * paceMs)
  return `~${utcMinute(chDateTime(eta))} (${height})`
}

/** An indexer timestamp ("YYYY-MM-DD HH:MM:SS") to the minute, named as UTC. */
function utcMinute(timestamp: string): string {
  return `${timestamp.slice(0, 16).replace('T', ' ')} UTC`
}

/**
 * The ledger entries of the deposit fuses: each trip, and each clear at the block
 * it actually happened — `until` for a window that elapsed, the lift's own row for
 * a governance lift (see pairLockdowns). A clear is a block-dated fact the
 * notification lane delivers as such, so it must never wait for the next deposit.
 */
export function lockdownTimelineEvents(
  lockdowns: readonly LockdownEvent[],
  lockTimes: { actual: ReadonlyMap<number, string>; head: { height: number; timestamp: string } | null; paceMs: number },
): SafetyEvent[] {
  const out: SafetyEvent[] = []
  for (const l of lockdowns) {
    const symbol = displayDescriptor(l.asset.assetId).symbol
    out.push({
      kind: 'lockdown',
      label: 'Deposits locked',
      detail: `${symbol} locked until ${lockUntilLabel(l.untilBlock, lockTimes.actual, lockTimes.head, lockTimes.paceMs)}`,
      blockHeight: l.blockHeight,
      blockTimestamp: l.blockTimestamp,
      extrinsicIndex: l.extrinsicIndex,
      asset: l.asset,
    })
    if (l.liftedAtBlock == null || l.liftedAtTimestamp == null) continue
    out.push({
      kind: 'lockdown-lifted',
      label: 'Deposit lockdown cleared',
      detail: l.liftedEarly ? `${symbol} minting resumed, lifted early` : `${symbol} minting resumed, lockdown window elapsed`,
      blockHeight: l.liftedAtBlock,
      blockTimestamp: l.liftedAtTimestamp,
      extrinsicIndex: l.liftedExtrinsicIndex,
      asset: l.asset,
    })
  }
  return out
}

function buildTimeline(
  limitEvents: LimitEventRow[],
  pauseEvents: PauseEventRow[],
  lockdowns: readonly LockdownEvent[],
  tradabilityHistory: LimitEventRow[],
  registryLimitRows: RegistryLimitRow[],
  wormholeManagerEvents: readonly WormholeManagerEventRow[] = [],
  // What a lockdown's `until` height means as a time: the real timestamps of the
  // heights the chain has reached, and the head/pace to project the rest from.
  lockTimes: { actual: ReadonlyMap<number, string>; head: { height: number; timestamp: string } | null; paceMs: number }
    = { actual: new Map(), head: null, paceMs: 0 },
  democracyRows: readonly DemocracyEventRow[] = [],
): SafetyEvent[] {
  const out: SafetyEvent[] = [
    ...registryLimitChanges(registryLimitRows),
    ...buildWormholeSafetyEvents(wormholeManagerEvents, getWormholeManagers()),
    ...buildDemocracyEvents(democracyRows),
  ]
  const rationalText = (v: unknown): string => {
    if (Array.isArray(v) && v.length === 2) return `${(Number(v[0]) / Number(v[1]) * 100).toFixed(2)}%`
    return 'disabled'
  }
  // AssetCategoryUpdated fired 58 times in one batch; one entry per block keeps
  // the ledger readable without hiding that it happened.
  const categoryByBlock = new Map<number, { count: number; row: LimitEventRow }>()
  let previousWithdrawConfig: string | null = null

  for (const e of limitEvents) {
    const args = safeJson(e.args_json)
    if (e.event_name === 'CircuitBreaker.AssetCategoryUpdated') {
      const prev = categoryByBlock.get(e.block_height)
      categoryByBlock.set(e.block_height, { count: (prev?.count ?? 0) + 1, row: e })
      continue
    }
    let detail = ''
    if (e.event_name.endsWith('LimitChanged')) detail = `${displayDescriptor(Number(args.assetId ?? 0)).symbol} → ${rationalText(args.tradeVolumeLimit ?? args.liquidityLimit)}`
    else if (e.event_name === 'CircuitBreaker.WithdrawLimitConfigUpdated') {
      // The event restates the whole config, so carrying the previous one keeps a
      // tightening readable as the change it was rather than a bare new number.
      const config = withdrawConfigText(args)
      detail = previousWithdrawConfig && previousWithdrawConfig !== config ? `${config} (was ${previousWithdrawConfig})` : config
      previousWithdrawConfig = config
    } else if (e.event_name.startsWith('CircuitBreaker.EgressAccounts')) detail = `${args.count ?? 0} accounts`
    else if (e.event_name === 'CircuitBreaker.WithdrawLockdownTriggered') detail = `until ${new Date(Number(args.until ?? 0)).toISOString().slice(0, 16).replace('T', ' ')} UTC`
    out.push({
      kind: 'limit',
      label: LIMIT_EVENT_LABEL[e.event_name] ?? e.event_name,
      detail,
      blockHeight: e.block_height,
      blockTimestamp: e.block_timestamp,
      extrinsicIndex: extrinsicIndexOf(e.extrinsic_index),
      asset: args.assetId != null ? asset(Number(args.assetId)) : null,
    })
  }
  for (const [, entry] of categoryByBlock) {
    out.push({
      kind: 'limit',
      label: 'Egress asset categories set',
      detail: `${entry.count} assets`,
      blockHeight: entry.row.block_height,
      blockTimestamp: entry.row.block_timestamp,
      extrinsicIndex: extrinsicIndexOf(entry.row.extrinsic_index),
      asset: null,
    })
  }
  for (const e of pauseEvents) {
    const paused = e.event_name === 'TransactionPause.TransactionPaused'
    out.push({
      kind: paused ? 'pause' : 'unpause',
      label: paused ? 'Call paused' : 'Call unpaused',
      detail: `${hexToUtf8(e.pallet_hex)}.${hexToUtf8(e.call_hex)}`,
      blockHeight: e.block_height,
      blockTimestamp: e.block_timestamp,
      extrinsicIndex: extrinsicIndexOf(e.extrinsic_index),
      asset: null,
    })
  }
  out.push(...lockdownTimelineEvents(lockdowns, lockTimes))
  // Events arrive block-ascending, so each (family, pool, asset)'s previous
  // state is at hand: the ledger states the new rules AND what they replaced,
  // like every limit row does — an asset's first event has no on-record
  // predecessor and states only the new rules. A change that only ADDS
  // permissions reads green even when it stops short of fully tradable.
  const tradabilityPrev = new Map<string, number>()
  for (const e of tradabilityHistory) {
    const args = safeJson(e.args_json)
    const bits = Number((args.state as { bits?: number } | undefined)?.bits ?? 0)
    const assetId = Number(args.assetId ?? 0)
    const poolId = args.poolId != null ? Number(args.poolId) : null
    const where = poolId != null ? `pool ${poolId} · ` : ''
    const prevKey = `${e.event_name}:${poolId ?? ''}:${assetId}`
    const prev = tradabilityPrev.get(prevKey)
    tradabilityPrev.set(prevKey, bits)
    const relaxed = bits === 15 || (prev != null && prev !== bits && (bits & prev) === prev)
    out.push({
      kind: relaxed ? 'unfreeze' : 'freeze',
      label: e.event_name.startsWith('Stableswap') ? 'Stablepool tradability set' : 'Omnipool tradability set',
      detail: `${where}${displayDescriptor(assetId).symbol} → ${tradabilityStateName(bits)}`
        + (prev != null && prev !== bits ? ` (was ${tradabilityStateName(prev)})` : ''),
      blockHeight: e.block_height,
      blockTimestamp: e.block_timestamp,
      extrinsicIndex: extrinsicIndexOf(e.extrinsic_index),
      asset: asset(assetId),
    })
  }
  return out.sort((a, b) => b.blockHeight - a.blockHeight)
}

const DEMOCRACY_THRESHOLD: Record<string, string> = {
  SuperMajorityApprove: 'super-majority to approve',
  SuperMajorityAgainst: 'super-majority to reject',
  SimpleMajority: 'simple majority',
}
const hdxDeposit = (raw: unknown): string => {
  try { return `${compactAmount(Number(BigInt(String(raw)) / 10n ** BigInt(HDX_DECIMALS - 2)) / 100)} HDX deposit` } catch { return 'deposit unknown' }
}
const accountText = (hex: unknown): string => {
  if (typeof hex !== 'string' || !hex) return 'unknown account'
  try { return shortAddress(accountRef(hex).address) } catch { return shortAddress(hex) }
}

// One ledger entry per old-governance step, worded from the event alone.
export function buildDemocracyEvents(rows: readonly DemocracyEventRow[]): SafetyEvent[] {
  const out: SafetyEvent[] = []
  for (const e of rows) {
    const a = safeJson(e.args_json)
    const ref = `referendum #${a.refIndex ?? '?'}`
    const prop = `proposal #${a.proposalIndex ?? a.propIndex ?? '?'}`
    let label: string
    let detail: string
    switch (e.event_name) {
      case 'Democracy.Proposed': label = 'Democracy proposal made'; detail = `${prop} · ${hdxDeposit(a.deposit)}`; break
      case 'Democracy.Seconded': label = 'Democracy proposal seconded'; detail = `${prop} by ${accountText(a.seconder)}`; break
      case 'Democracy.Tabled': label = 'Democracy proposal tabled'; detail = `${prop} goes to a public referendum`; break
      case 'Democracy.ExternalTabled': label = 'External proposal tabled'; detail = 'goes to a public referendum'; break
      case 'Democracy.Started': {
        const kind = (a.threshold as { __kind?: string } | undefined)?.__kind ?? ''
        label = 'Democracy referendum started'; detail = `${ref} · passes on a ${DEMOCRACY_THRESHOLD[kind] ?? (kind || 'unknown threshold')}`; break
      }
      case 'Democracy.Passed': label = 'Democracy referendum passed'; detail = `${ref} · enacted after its delay`; break
      case 'Democracy.NotPassed': label = 'Democracy referendum failed'; detail = ref; break
      case 'Democracy.Cancelled': label = 'Democracy referendum cancelled'; detail = ref; break
      case 'Democracy.Executed': {
        const ok = (a.result as { __kind?: string } | undefined)?.__kind === 'Ok'
        label = 'Democracy referendum enacted'; detail = `${ref} · ${ok ? 'call succeeded' : 'call failed'}`; break
      }
      case 'Democracy.Vetoed': label = 'External proposal vetoed'; detail = `${shortAddress(String(a.proposalHash ?? ''))} by ${accountText(a.who)} until block ${a.until ?? '?'}`; break
      case 'Democracy.Blacklisted': label = 'Proposal blacklisted'; detail = shortAddress(String(a.proposalHash ?? '')); break
      case 'Democracy.ProposalCanceled': label = 'Democracy proposal cancelled'; detail = prop; break
      default: continue
    }
    out.push({
      kind: 'democracy',
      label,
      detail,
      blockHeight: e.block_height,
      blockTimestamp: e.block_timestamp,
      extrinsicIndex: extrinsicIndexOf(e.extrinsic_index),
      asset: null,
    })
  }
  return out
}

// `TechnicalCommittee.set_members(newMembers, prime, oldCount)` from the enacted
// preimage. Majority is `ayes * 2 >= size` and super-majority `ayes * 3 >= 2 * size`,
// matching EnsureProportionAtLeast<1,2> and <2,3>.
export function committeeThresholds(size: number): { majority: number; superMajority: number } {
  return { majority: Math.ceil(size / 2), superMajority: Math.ceil((2 * size) / 3) }
}

function buildTechCommittee(row: MemberRow | null): SecurityDashboard['guardians']['techCommittee'] {
  const args = safeJson(row?.args_json)
  const raw = args.newMembers ?? args.new_members
  const members = Array.isArray(raw) ? raw.filter((m): m is string => typeof m === 'string') : []
  return { members: members.map(m => accountRef(m)), size: members.length, ...committeeThresholds(members.length) }
}

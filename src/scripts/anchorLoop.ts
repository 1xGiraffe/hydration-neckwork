// One cycle of the anchors loop (snapshot-atoken-anchors.ts --loop, the
// `atoken-anchor` service), kept free of any connection so its decisions can be
// exercised with fakes. A collateral seed, two B0 anchors and the repairs share it,
// each keeping its own gate:
//
//   collateral seed (money_market_collateral_anchor): every cycle, no gate. Each
//     candidate (user, pool) with no anchor row at or above B0 is read at one pinned
//     block (collateralAnchor.ts); the raw indexer keeps a pair current from its
//     first read on (moneyMarketTriggerPhase.ts). An empty table makes it the full
//     enumeration; a dry run reads every candidate.
//   aToken scaled-balance anchor (atoken_scaled_anchor): the reserve map is
//     refreshed every cycle; once raw ingestion has completed every block from
//     MM_LOGS_FROM to B0, the anchor is captured whole when its table is empty (or
//     every cycle under --force) and TOPPED UP every other cycle: each candidate
//     the sources name that has no row yet, and has not already been answered with
//     zero in this process, is read at B0 (atokenAnchor.ts, anchorKeysToRead). The candidates come from the money market's own logs and
//     the models fed by them, whose coverage before B0 is partial, plus the
//     collateral anchor and the Substrate legs of the registry assets over the
//     aTokens, which fill in over time — so a holder no source named at the first
//     capture is anchored by the cycle after a source names it, rather than never.
//     The coverage gate holds under --force too.
//   money-market incentive anchor (mm_incentive_anchor): the same shape on its own
//     gate — once raw ingestion has completed every block from CONTROLLER_LOGS_FROM
//     to B0, captured whole when its table is empty (or every cycle under
//     --force-incentive) and TOPPED UP every other cycle: each candidate user the
//     sources name that has no row yet is read at B0, short of the keys already
//     answered with zero in this process (mmIncentiveAnchor.ts, incentiveKeysToRead). Its candidates come from the controller's and the
//     programme aTokens' logs, the aToken anchor and the Substrate legs of the
//     registry assets over the programme aTokens, which fill in over time. The
//     coverage gate holds under --force-incentive too.
//   liquidity-mining entry reconcile (raw_lm_farm_entries): every cycle. The raw
//     indexer captures entries in-block and leaves a raw_parser_warnings row for a
//     deposit it could not read; a failure that is deterministic for that block
//     (pruned state on the indexer's node, a DepositData layout the decoder
//     refuses) would never heal by itself. This port re-captures every block with
//     an OPEN warning, plus every block the full check finds without its rows
//     (reconcileLmEntries, lmEntryCapture.ts), against the service's archive node.
//
//   account-state reconcile (raw_account_state_observations): every cycle, when the
//     port is given. The raw indexer reads the locks, vesting, conviction votes and
//     proxies of the accounts a block names and leaves a raw_parser_warnings row
//     for a (kind, account) it could not read; this re-reads every open one at its
//     block (reconcileAccountState, accountStateCapture.ts).
//
// The collateral seed runs first and the aToken anchor second: the aToken anchor's
// candidates include the users with a collateral bit set, and the incentive
// candidate set includes the aToken anchor's holders, so on a fresh database a
// cycle that establishes them all reads the fuller sets. A failure in one never
// skips another — they are independent, and each retries next cycle.

import type { LmReconcileResult } from './lmEntryCapture.js'
import type { AccountStateReconcileResult } from './accountStateCapture.js'
import type { AnchorMode } from './atokenAnchor.js'

type AnchorSkip = { capture: false; reason: string; detail?: Record<string, unknown> }
/** A B0 anchor's cycle: a full capture, a top-up, or a skip with its reason. */
export type B0AnchorDecision = { capture: true; mode: AnchorMode } | AnchorSkip

type RawGap = { fromBlock: number; toBlock: number }

export interface AtokenAnchorPort {
  /** Refresh atoken_reserve_map (every cycle; picks up newly added reserves). */
  refreshReserveMap(): Promise<void>
  anchorRowCount(): Promise<number>
  /** The gaps in completed raw ingestion over MM_LOGS_FROM..B0. */
  logGaps(): Promise<RawGap[]>
  /** 'full': every candidate; 'top-up': only the candidates without a row or a remembered zero. */
  capture(mode: AnchorMode): Promise<void>
}

export interface CollateralAnchorPort {
  /** 'full': every candidate; 'top-up': only the candidates with no row at or above B0. */
  capture(mode: AnchorMode): Promise<void>
}

export interface IncentiveAnchorPort {
  anchorRowCount(): Promise<number>
  /** The gaps in completed raw ingestion over CONTROLLER_LOGS_FROM..B0. */
  controllerLogGaps(): Promise<RawGap[]>
  /** 'full': every key of every candidate; 'top-up': only the keys without a row or a remembered zero. */
  capture(mode: AnchorMode): Promise<void>
}

export interface LmEntryReconcilePort {
  reconcile(): Promise<LmReconcileResult>
}

export interface AccountStateReconcilePort {
  reconcile(): Promise<AccountStateReconcileResult>
}

// The gate is decided before the table is counted, so a gap skips a top-up too;
// past it, --force is a full capture, an empty table a full capture, a non-empty
// one a top-up.
async function b0AnchorDecision(gaps: RawGap[], rowCount: () => Promise<number>, force: boolean, source: string, logsFrom: number, anchorBlock: number): Promise<B0AnchorDecision> {
  if (gaps.length) {
    return { capture: false, reason: `raw ingestion has not completed ${logsFrom}..${anchorBlock} (${source})`, detail: { gaps: gaps.length, first_gaps: gaps.slice(0, 5) } }
  }
  if (force) return { capture: true, mode: 'full' }
  const existing = await rowCount()
  return { capture: true, mode: existing > 0 ? 'top-up' : 'full' }
}

export async function atokenAnchorDecision(port: Pick<AtokenAnchorPort, 'anchorRowCount' | 'logGaps'>, force: boolean, logsFrom: number, anchorBlock: number): Promise<B0AnchorDecision> {
  return b0AnchorDecision(await port.logGaps(), () => port.anchorRowCount(), force, "the money market's logs", logsFrom, anchorBlock)
}

export async function incentiveAnchorDecision(port: Pick<IncentiveAnchorPort, 'anchorRowCount' | 'controllerLogGaps'>, force: boolean, logsFrom: number, anchorBlock: number): Promise<B0AnchorDecision> {
  return b0AnchorDecision(await port.controllerLogGaps(), () => port.anchorRowCount(), force, "the controller's logs", logsFrom, anchorBlock)
}

/** captured: a full capture. topped-up: the candidates without a row were read. */
export type AnchorOutcome = 'captured' | 'topped-up' | 'skipped' | 'failed'

/**
 * clean: nothing was open or missing. repaired: every gap found was closed.
 * open: a gap remains (a block failed, a set was truncated, an entry event has no
 * readable deposit id, or a dry run). failed: the pass itself threw.
 */
export type ReconcileOutcome = 'clean' | 'repaired' | 'open' | 'failed'

export interface AnchorCycleResult {
  collateral: AnchorOutcome
  atoken: AnchorOutcome
  incentive: AnchorOutcome
  lmEntries: ReconcileOutcome
  /** Present when the account-state port was given. */
  accountState?: ReconcileOutcome
}

export function accountStateReconcileOutcome(r: AccountStateReconcileResult): ReconcileOutcome {
  if (!r.blocks && !r.truncated) return 'clean'
  return !r.failed.length && !r.truncated && r.openAfter === 0 ? 'repaired' : 'open'
}

export function reconcileOutcome(r: LmReconcileResult): ReconcileOutcome {
  if (r.unparsedDepositIds > 0) return 'open'
  if (!r.blocks && !r.truncated) return 'clean'
  return !r.failed.length && !r.truncated && r.openAfter === 0 ? 'repaired' : 'open'
}

export async function runAnchorCycle(
  ports: { collateral: CollateralAnchorPort; atoken: AtokenAnchorPort; incentive: IncentiveAnchorPort; lmEntries: LmEntryReconcilePort; accountState?: AccountStateReconcilePort },
  opts: { forceCollateral: boolean; forceAtoken: boolean; forceIncentive: boolean; atokenLogsFrom: number; incentiveLogsFrom: number; anchorBlock: number },
  log: (record: Record<string, unknown>) => void,
): Promise<AnchorCycleResult> {
  const result: AnchorCycleResult = { collateral: 'failed', atoken: 'failed', incentive: 'failed', lmEntries: 'failed' }

  try {
    const mode: AnchorMode = opts.forceCollateral ? 'full' : 'top-up'
    await ports.collateral.capture(mode)
    result.collateral = mode === 'full' ? 'captured' : 'topped-up'
  } catch (error) {
    log({ type: 'mm_collateral_anchor_error', reason: error instanceof Error ? error.message : String(error) })
  }

  try {
    await ports.atoken.refreshReserveMap()
    const decision = await atokenAnchorDecision(ports.atoken, opts.forceAtoken, opts.atokenLogsFrom, opts.anchorBlock)
    if (decision.capture) {
      await ports.atoken.capture(decision.mode)
      result.atoken = decision.mode === 'full' ? 'captured' : 'topped-up'
    } else {
      log({ type: 'atoken_anchor_done', skipped_anchor: true, reason: decision.reason, ...decision.detail })
      result.atoken = 'skipped'
    }
  } catch (error) {
    log({ type: 'atoken_anchor_error', reason: error instanceof Error ? error.message : String(error) })
  }

  try {
    const decision = await incentiveAnchorDecision(ports.incentive, opts.forceIncentive, opts.incentiveLogsFrom, opts.anchorBlock)
    if (decision.capture) {
      await ports.incentive.capture(decision.mode)
      result.incentive = decision.mode === 'full' ? 'captured' : 'topped-up'
    } else {
      log({ type: 'mm_incentive_anchor_done', skipped: true, reason: decision.reason, ...decision.detail })
      result.incentive = 'skipped'
    }
  } catch (error) {
    log({ type: 'mm_incentive_anchor_error', reason: error instanceof Error ? error.message : String(error) })
  }

  try {
    const r = await ports.lmEntries.reconcile()
    result.lmEntries = reconcileOutcome(r)
    // The monitoring record: open_before/open_after are the open warning set (the
    // anti-join) either side of the repair.
    log({
      type: 'lm_entries_reconcile', outcome: result.lmEntries,
      open_before: r.openBefore, uncaptured_blocks: r.uncapturedBlocks, unparsed_deposit_ids: r.unparsedDepositIds, first_unparsed: r.firstUnparsed, truncated: r.truncated,
      blocks: r.blocks, rows: r.rows, gone: r.gone, failed_blocks: r.failed.length, first_failures: r.failed.slice(0, 5), open_after: r.openAfter,
    })
  } catch (error) {
    log({ type: 'lm_entries_reconcile_error', reason: error instanceof Error ? error.message : String(error) })
  }

  if (ports.accountState != null) {
    result.accountState = 'failed'
    try {
      const r = await ports.accountState.reconcile()
      result.accountState = accountStateReconcileOutcome(r)
      log({
        type: 'account_state_reconcile', outcome: result.accountState,
        open_before: r.openBefore, truncated: r.truncated, blocks: r.blocks, rows: r.rows,
        failed_blocks: r.failed.length, first_failures: r.failed.slice(0, 5), open_after: r.openAfter,
      })
    } catch (error) {
      log({ type: 'account_state_reconcile_error', reason: error instanceof Error ? error.message : String(error) })
    }
  }

  return result
}

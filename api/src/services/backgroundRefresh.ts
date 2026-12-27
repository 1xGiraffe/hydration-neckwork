import { refreshHdxHistory, refreshHdxSnapshot } from './hdxService.ts'
import { refreshProxyMultisig } from './proxyMultisigService.ts'
import { refreshErc20Wallets } from './erc20WalletService.ts'
import { discoverContracts, refreshContractCode } from './contractRegistryService.ts'
import { refreshSecurityChainState } from './securityService.ts'
import { refreshWithdrawLimitLedger } from './withdrawLimitBreakdown.ts'
import { refreshWormholeBacking } from './wormholeNttService.ts'
import { refreshXcswapSettlements } from './xcswapSettlements.ts'
import { refreshLmRewards } from './lmRewardService.ts'
import { refreshMmIncentives } from './mmIncentiveService.ts'
import { refreshMmOraclePrices } from './mmOraclePrices.ts'
import { refreshOracleState } from './oracleService.ts'
import { refreshJuicerState } from './juicerState.ts'
import { refreshBilState } from './bilState.ts'
import { refreshBondState } from './bondState.ts'
import { refreshPreimageDeposits } from './governanceDeposits.ts'
import { refreshTreasurySpends } from './governanceTreasury.ts'
import { asJob } from './runningJobs.ts'

// Coordinated scheduler for the background refreshers that read node-full
// (chain-state enumeration and EVM eth_call). On independent timers their phases
// could align and stack concurrent RPC bursts on the one archive node, so they share a single
// timer and run SEQUENTIALLY, so node-full only ever sees one refresh lane. The
// HDX lock breakdown (an unstake, a claimed vesting tranche, a vote lock removed)
// is re-read every five minutes: each pass re-reads every account's locks (~45k
// storage reads), and the breakdown it feeds — the HDX dashboard and an account's
// lock components — is a five-minute-old view at worst.
//
// Measured per-cycle cost against node-full (same-host RPC):
//   hdx-locks      ~2.2s enumeration + ~0.8s ClickHouse write   → every 5th tick (300s)
//   proxy-multisig ~15ms enumeration + ~30ms reconstruction     → every tick (60s)
//   erc20-wallets  ClickHouse only: one delta-watermark read (~60ms), the
//                    FINAL delta sums (~0.3s) only for a contract whose
//                    watermark moved, two anchor reads; plus an HOURLY audit
//                    of ~1s eth_call (every holder, 80/batch)   → every 3rd tick (180s)
//   security-state ~90ms (≈140 storage reads, 2 batches)         → every tick (60s)
//   wormhole-backing ~2.7s node-full (≈23 throttled eth_call, one batched
//                    array of 4 fuse reads per manager, 1 pinned storage
//                    batch) + 3 ClickHouse reads                   → every tick (60s)
//   lm-rewards     ~0.8s node-full (≈38 HTTP round trips carrying ~2k
//                    JSON-RPC calls: the finalized head, ~8 key pages, the
//                    values of the ~1.9k LM deposits and ~60 farms in batches
//                    of 80, one ValidationData read, and one DryRunApi claim
//                    per active yield farm behind the snapshot block — 8 today,
//                    at most 3 probes each — plus one CurrenciesApi.free_balance
//                    per owner of a below-ED entry, ~120, 8 in flight, ~60ms)
//                    + 3 ClickHouse reads and one ~2.3k-row
//                    generation write                           → every 2nd tick (120s)
//   mm-incentives  ~12–24s node-full (measured 2026-09-25: one getAllUserRewards
//                    eth_call per candidate holder — 4,487, over the 7
//                    incentivized aTokens — in batches of 50, ≈90 round trips,
//                    plus 7 getAssetDecimals, 12 getAssetIndex and one
//                    AssetRegistry read; the spread is the node's load) + ~0.3s
//                    of ClickHouse (the scaled fold of the 7 aTokens and the
//                    incentive log sums) and one ~11k-row generation write
//                                                              → every 5th tick (300s)
//   mm-oracle-prices ~50ms node-full (3 batched eth_call round trips: pool +
//                    provider plumbing, getAssetPrice + getSourceOfAsset per
//                    primary reserve, latestRoundData per source) → every 5th tick (300s)
//   juicer-state   ~0.1s node-full (5 batched eth_call round trips at one pin,
//                    ~60 calls) + one small ClickHouse read  → every tick (60s)
//   bil-state      ~0.1s node-full (2 batched eth_call round trips at one pin,
//                    ~20 calls + one per open redemption request) + two small
//                    ClickHouse reads                         → every tick (60s)
//   bond-state     ClickHouse only: a change-mark read every tick; on a change (or
//                    every 5th tick) ~6 small reads (bond_activity, the bond OTC
//                    orders and their events, the bonds' and the pot's balances)
//                                                              → every tick (60s)
//   preimage-deposits ~0.1s node-full (one pinned enumeration of
//                    Preimage.RequestStatusFor and the old StatusFor, a few
//                    hundred keys, and their batched values) → every 5th tick (300s)
//   treasury-spends ~20ms node-full (one pinned enumeration of
//                    Treasury.Spends, a handful of keys)     → every 5th tick (300s)
//   oracle-state   ~0.5s node-full (one pinned block: every market's oracle
//                    plumbing and reserve prices, then 12 probes per source —
//                    rounds, answer, description, decimals, owner and the
//                    adapters' input getters — for the ~70 sources and their
//                    inputs, ≈20 batches of 50, plus eth_getCode for the few
//                    sources with no rounds; codes are kept an hour)
//                                                              → every 5th tick (300s)
// Worst case (every thirtieth minute — the cadences' common multiple — all of
// them run back to back) ≈ 20–32s of node-full time in that 60s window, ≈ 5s in
// the other windows — a low duty cycle, comfortably below the one backfill
// worker the node sustains before live ingestion lags.
// The Wormhole cycle also reaches OFF-chain endpoints (origin RPCs,
// Wormholescan); those are bounded by their own timeouts and never block a
// request path, since every response is served from the snapshot it leaves.
// Its origin pass also probes the managers' inbound rate-limiter queues: one
// batched eth_call array per EVM origin over the digests still unresolved, and
// one inbox enumeration per Solana manager. A released queue entry is cached
// settled for the life of the process, so only a cold boot pays for the whole
// lookback window — steady state is a handful of calls. The same batches carry
// each manager's two rate-limiter legs and, for the outbound digests still
// unresolved, its own `isMessageExecuted` answer — so custody and redemption
// are read together rather than from two sources that can disagree.
//
// Every Hydration-side read in the cycle is pinned to the INDEXED head, not the
// chain's: issuance at that block's hash and the log window bounded by it, so
// the supply side and the redemption side describe one block.
//
// The Wormhole cycle runs at the BASE cadence because a backing shortfall is the
// one thing on this scheduler somebody has to act on inside minutes rather than
// inside an hour. Off-chain call volume doubles with it: ~43,200 cycles a month,
// and each origin endpoint (plus Wormholescan) takes one or two batched requests
// per cycle — under ~86k a month apiece, well inside every public tier involved.
// node-full sees one more ~2.7s lane per 60s window, which the duty-cycle figure
// above already accounts for. A first-sight shortfall additionally costs ONE
// narrow confirmation pass ~15s later, scoped to the flagged assets alone (see
// wormholeNttService); it is rare by construction, since a clean bridge never
// schedules one.
//
// Every chain read of a cycle names ONE block (pinnedBlock.ts: min(indexed head,
// finalized head), Substrate storage by its hash, eth_call by its confirmed
// Ethereum hash) and the cycle's output is stamped with it: hdx-locks,
// proxy-multisig, contract-code, security-state, erc20-wallets (its delta sums and
// audit) and mm-oracle-prices, as mm-incentives already did (lm-rewards pins the
// finalized head; oracle-state and wormhole-backing pin a block of their own —
// the node's head and the indexed head). Resolving it costs each cycle two small ClickHouse reads and three
// to five RPC round trips.
//
// ClickHouse-only refreshers (money-market / Omnipool value snapshots, the
// account-directory prewarm, tag syncs, asset/identity caches) are intentionally
// NOT routed through here: they never touch node-full, are already well spaced,
// and share no scarce resource — coordinating them would add coupling with no
// contention to resolve.

export interface RefreshTask {
  name: string
  // Run every Nth base tick: 1 = every 60s, 3 = every 180s.
  everyTicks: number
  run: () => Promise<void>
}

const BASE_TICK_MS = 60_000

const TASKS: RefreshTask[] = [
  { name: 'hdx-locks', everyTicks: 5, run: refreshHdxSnapshot },
  // The /hdx history's weekly closes (hdxWeeklyCloses.ts): ClickHouse only, two small
  // reads a tick, and a ~5 CPU-s rebuild on the long-op client when a week has closed
  // or a week before the generation's cut took an insert.
  { name: 'hdx-history', everyTicks: 1, run: refreshHdxHistory },
  { name: 'proxy-multisig', everyTicks: 1, run: refreshProxyMultisig },
  { name: 'erc20-wallets', everyTicks: 3, run: refreshErc20Wallets },
  // EVM.AccountCodes enumeration (~1k keys, one or two paged reads). Every tick
  // it only discovers: code and slots of addresses the snapshot does not hold, so
  // a new contract reads as one within about a minute; the ~1.4k ERC-1967 slot
  // reads and the destruction tombstones stay on the slow full pass.
  { name: 'contract-discovery', everyTicks: 1, run: discoverContracts },
  { name: 'contract-code', everyTicks: 15, run: refreshContractCode },
  // Circuit-breaker state: a handful of small map enumerations plus the total
  // issuance of the ~60 rate-limited assets (~140 reads, 2 batches). The deposit
  // fuses move with every mint, so this wants the base cadence.
  { name: 'security-state', everyTicks: 1, run: refreshSecurityChainState },
  // What makes up the global withdraw limit's accumulator (withdrawLimitBreakdown.ts),
  // at the block security-state just read, so it breaks down the dashboard's own
  // figure. Steady state: one batched storage read per accumulator change since the
  // last cycle (a few a minute) plus three primary-key ClickHouse reads for their
  // blocks. The first cycle walks the history back to the accumulator's last zero —
  // a day or two, ~2–5k changes, ~10 s of archive reads once per process.
  { name: 'withdraw-ledger', everyTicks: 1, run: refreshWithdrawLimitLedger },
  // Wormhole NTT backing: manager facts + per-asset issuance from node-full,
  // origin-chain custody and Wormholescan off-chain. A shortfall in the bridge's
  // backing is the one finding here that is worth minutes rather than an hour, so
  // it takes the base cadence.
  { name: 'wormhole-backing', everyTicks: 1, run: refreshWormholeBacking },
  // Cross-chain swap destinations, from the 1Click API. Only orders still in
  // flight are ever re-read (a settled one can no longer change), so this is
  // proportional to open orders rather than to orders ever placed — and an
  // order settles in minutes, so it wants the base cadence.
  { name: 'xcswap-settlements', everyTicks: 1, run: refreshXcswapSettlements },
  // The Juicer vaults' current state (juicerState.ts) at one pinned block: request
  // lifecycles, wallet balances and Main's/the loop's positions from ClickHouse, and
  // eth_call only for what no event states (totals, rates, stops, config, the funded
  // earnings of current holders) — a few batched round trips. It checks every tick but
  // re-reads only when juicer_logs or jETH's deltas moved, else every fifth tick;
  // listed ahead of the heavy lanes so a restart states the vault within seconds.
  { name: 'juicer-state', everyTicks: 1, run: refreshJuicerState },
  // The BIL vault's current state (bilState.ts) at one pinned block: the redemption
  // queue's lifecycle, the Decentral positions and uBIL's wallet balances from
  // ClickHouse, and eth_call only for what no event states (the exchange rate and the
  // totals behind it, the APY, cap and stops, the Decentral terms, the open requests'
  // escrow). It checks every tick but re-reads only when bil_logs or uBIL's deltas
  // moved, else every fifth tick — the rate accrues by the second.
  { name: 'bil-state', everyTicks: 1, run: refreshBilState },
  // Every bond's state (bondState.ts) at one indexed block: issues, redemptions, the
  // primary-sale offers and their fills, every bond holder's balance and the Bonds pot —
  // ClickHouse only, no chain read. It checks every tick but re-reads only when
  // bond_activity, the OTC events or the bonds' balances moved, else every fifth tick
  // (a bond's status turns on the clock at maturity).
  { name: 'bond-state', everyTicks: 1, run: refreshBondState },
  // Unclaimed liquidity-mining rewards: every LM deposit and farm read at one
  // finalized block, active farms projected to THAT block (not the head) by a
  // DryRunApi claim. Active farms accrue every relay block, so the published
  // claimable trails the chain by up to one cadence plus finality — stated as
  // its block.
  { name: 'lm-rewards', everyTicks: 2, run: refreshLmRewards },
  // Claimable money-market incentives: the RewardsController's getAllUserRewards
  // and the rewards distributor's owed amounts (mmRewardsProgram.ts)
  // per candidate holder at the indexed head, with the log arithmetic reconciled
  // beside it. The heaviest node-full lane here (~12–24s), so it runs every fifth
  // tick: 300s keeps the published figure three cycles inside the 15-minute
  // staleness gate the snapshot readers apply.
  { name: 'mm-incentives', everyTicks: 5, run: refreshMmIncentives },
  // The primary money market's oracle price per reserve, the fallback current
  // price of a reserve no venue prices (WBTC): three batched eth_call round trips
  // (~60 calls). The feeds step every ~1.4% or heartbeat, so 300s is plenty.
  { name: 'mm-oracle-prices', everyTicks: 5, run: refreshMmOraclePrices },
  // The /oracles page's live read: every market's oracle price and source and
  // every source's own answer and inputs, at one pinned block. The feeds it
  // describes step on deviation or a 24H heartbeat, so 300s is enough.
  { name: 'oracle-state', everyTicks: 5, run: refreshOracleState },
  // Preimage deposits (governanceDeposits.ts): who holds which preimage deposit, at one
  // pinned block. Notes and unnotes are rare, and the page states the block it read.
  { name: 'preimage-deposits', everyTicks: 5, run: refreshPreimageDeposits },
  // The treasury's spends as storage holds them (governanceTreasury.ts): a payout
  // re-dates a spend's expiry with no event saying so.
  { name: 'treasury-spends', everyTicks: 5, run: refreshTreasurySpends },
]

// Tasks due on a given 1-based tick number (exported for testing the cadence).
export function dueTasks(tickNumber: number, tasks: RefreshTask[] = TASKS): RefreshTask[] {
  return tasks.filter(t => tickNumber % t.everyTicks === 0)
}

let timer: ReturnType<typeof setInterval> | null = null
let tickInFlight = false
let tick = 0

// Run the given tasks one after another (never concurrently), each isolated so
// one failure or slow RPC cannot abort the batch, holding `tickInFlight` for the
// whole batch so no other batch (including a tick overlapping the cold initial
// pass) can start alongside it. Per-service single-flight guards make each run
// idempotent even so.
function runGuardedBatch(tasks: RefreshTask[]): Promise<void> {
  tickInFlight = true
  return (async () => {
    for (const task of tasks) {
      try {
        await asJob(task.name, task.run)
      } catch (err) {
        console.error(`[refresh] ${task.name} failed`, err)
      }
    }
  })().finally(() => { tickInFlight = false })
}

// The initial pass's order. The Wormhole peers go first: the activity feeds name the far
// token of a bridge row from them and have no older copy to show meanwhile.
export function initialPass(tasks: RefreshTask[] = TASKS): RefreshTask[] {
  return [...tasks.filter(t => t.name === 'wormhole-backing'), ...tasks.filter(t => t.name !== 'wormhole-backing')]
}

export function startBackgroundRefresh(): void {
  if (timer) return
  // Initial pass: every task once at startup, sequentially, off the boot path.
  void runGuardedBatch(initialPass())
  timer = setInterval(() => {
    // Skip this tick entirely if a batch is still running (a stalled RPC must
    // not let ticks pile up); the counter only advances when a batch starts, so
    // "every Nth tick" counts run-ticks and the cadence just slips, never stacks.
    if (tickInFlight) return
    tick += 1
    const due = dueTasks(tick)
    if (due.length) void runGuardedBatch(due)
  }, BASE_TICK_MS)
  timer.unref?.()
}

export function stopBackgroundRefresh(): void {
  if (!timer) return
  clearInterval(timer)
  timer = null
  tick = 0
  tickInFlight = false
}

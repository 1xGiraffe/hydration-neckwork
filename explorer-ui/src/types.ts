export interface AssetOrigin {
  ecosystem: string
  chainId: string
  assetId: string | null
}

export interface AssetRef {
  assetId: number
  iconAssetId?: number
  // A pool SHARE token's member assets. Present only on pool shares, and what lets
  // a multi-asset pool (2-Pool is USDT+USDC) be drawn as what is in it rather than
  // borrowing one member's icon or falling to the letter placeholder.
  iconAssetIds?: number[]
  symbol: string
  name: string | null
  decimals: number
  parachainId: number | null
  origin?: AssetOrigin | null
}

export interface TagRef { id: string; name: string; color: string; icon: string; memberCount?: number }

export interface AccountIdentity {
  display: string
  verified: boolean
  email: string
  web: string
  twitter: string
}

// A wallet-login profile: the display name and avatar the account owner set
// themselves. `avatarVersion` busts the avatar image URL's cache on change —
// absent/null means no profile has been set up for the account.
export interface ProfileRef { name: string; avatarVersion: number }

export interface AccountRef {
  accountId: string
  address: string        // Polkadot SS58 or EVM 0x (never Hydration SS58)
  emoji: string          // Omniwatch/snakewatch identity emoji
  emojiName?: string     // human-readable name for the custom emoji/icon (e.g. Discord emoji name)
  emojiUrl?: string      // custom image icon (e.g. a Discord avatar) — render in place of the emoji char
  tag: TagRef | null
  identity?: AccountIdentity | null   // on-chain Identity.IdentityOf display + judgement status
  profile?: ProfileRef | null         // self-authored wallet-login profile, if the account has one
  isContract?: boolean                // deployed EVM smart contract — pills wear the </> glyph
  contractName?: string               // the contract's display label (verified name, or "X (proxy)" / "X (implementation)") — the pill's label, like an identity display; the verified name itself is contract.verification.name
  displayName?: string                // a system account's own name inside a generic tag (the Bonds pot in Pallet Pot)
  foreign?: { chain: string; url: string }   // a tag member on another chain (Solana, Sui, NEAR, Zcash): `address` is that chain's own, with its explorer
}

export interface ExplorerStats {
  headBlock: number
  finalizedBlock: number
  headTime: string
  // The chain's MEASURED pace — elastic scaling runs it a little ahead of the
  // slot time. Use it for a live block delta (a countdown to a future block).
  avgBlockSec: number
  // The runtime's NOMINAL slot time (2 since runtime 440, 6 before). Runtime
  // block-count constants — a fuse period, a lock duration — are DERIVED from
  // it, so a pallet's 43 200-block day is stated at this rate, never at the
  // measured one.
  nominalBlockSec: number
  transfers24h: number
  extrinsics24h: number
  activeAccounts24h: number
  hdxPrice: number | null
}

// Registry entries that are one asset (GET /explorer/asset-families): their one page
// and what each entry is in it. assetFamilies.ts decides what the page shows.
export interface AssetFamily {
  path: string
  title: string
  /** The dashboard the page opens on (`hdx`, `bonds`…); null for a family without one. */
  product: string | null
  /** The member the page itself stands for; null where the page is a product, not an asset. */
  leadId: number | null
  /** The stableswap pool in the family, by its share id. */
  poolId: number | null
  members: { asset: AssetRef; label: string }[]
  /** Pages about the same asset that are families of their own. */
  related: { title: string; path: string }[]
}

export type ExplorerAssetType = 'Native' | 'Derivative' | 'Token' | 'Cross-chain'
export interface AssetListItem extends AssetRef {
  price: number | null
  change24h: number | null
  change7d?: number | null
  type: ExplorerAssetType
  amountUsd: number | null
  holderCount?: number
  sparkline?: number[]
  /** Asset volume over the last 24 published hours (its own legs, its aToken folded in); null on a cross-chain destination. */
  volume24hUsd?: number | null
  // Present ONLY on a cross-chain destination — an asset a swap delivers on
  // another chain, which Hydration never holds. Route and key on this, never on
  // `assetId`, which is a negative sentinel for these rows.
  xcDestination?: XcDestination
}

// `/explorer/assets?fields=filter` — the same ordered directory projected down to
// what a token filter shows and searches on, plus the current price so a
// price-alert form can say what the token costs without a second request.
// `AssetListItem` widens to this, so surfaces that only build filter options
// accept either shape.
export type AssetFilterItem = Pick<AssetRef, 'assetId' | 'symbol' | 'name'> & { price?: number | null }

export interface TopAccountRow {
  account: AccountRef | null
  // `userTagId`/`listId` are additive: set only when this group row folded under
  // the REQUESTING viewer's own tag (served from /user/accounts) rather than a
  // system one. `tagId` is the tag's real id either way, so TagGroupPill's link
  // (paths.tag(tagId)) already routes a user tag to its aggregate page — see
  // userTags.ts's looksLikeUserTagId — with no change needed to read it.
  tag: { tagId: string; name: string; color: string; icon: string; memberCount: number; userTagId?: string; listId?: string } | null
  portfolioUsd: number
  lastBlock: number
  // Money-market enrichment (null when the account has no MM position).
  suppliedUsd: number | null
  borrowedUsd: number | null
  // Optional enrichments (design parity — populated where available).
  healthFactor?: string | null
  identity?: string | null
  // Account holding the group's worst-HF position (DefiSim link target for tags).
  simAccount?: string | null
  // Supplemental markets never replace the primary Money Market columns above.
  // This compact summary only makes the less-used credit line discoverable.
  supplementalMarket?: {
    marketKey: string
    market: string
    borrowedUsd: number
    healthFactor?: string | null
  } | null
  // 1Y weekly value sparkline (fixed length, zero-padded → same range for all rows).
  sparkline?: number[]
  // The account's own activity feed total, the same number its detail page reports.
  // Absent for an account the background ranking has not counted.
  activityCount?: number
  // False when that total is a floor the feed could only be counted to in part.
  activityCountComplete?: boolean
  tradingVolumeUsd?: number
  liquidationVolumeUsd?: number
  // Protocol revenue earned from this account/group.
  revenueUsd?: number
  // User Revenue the account/group earned, net, all time. null = not yet
  // published (never a 0 standing in); 0 and negative values are real.
  userRevenueUsd?: number | null
  // The User Revenue holder class of the row's accounts: 'protocol' /
  // 'unattributed' rows (Treasury, pots, pools, money-market contracts,
  // sovereigns) are not users, so their 0 is no user's zero. Absent = unknown.
  holderClass?: 'user' | 'protocol' | 'unattributed'
  // Up to 4 largest holdings (> $10, highest USD first) → icon cluster after value.
  topAssets?: { asset: AssetRef; valueUsd: number }[]
  // Further holdings over $10 the four icons leave out.
  otherAssets?: number
  // Values the server has not stated exactly yet (a cold page served at once): the
  // sparkline is absent or an earlier build's, the icons an earlier or approximate set.
  pending?: ('sparkline' | 'topAssets')[]
}

export type AccountSort = 'value' | 'supplied' | 'borrowed' | 'health' | 'identity' | 'activity' | 'volume' | 'liquidation' | 'revenue' | 'user-revenue'
export interface AccountsPage {
  rows: TopAccountRow[]
  total: number
  // Sort=activity only: how many leading rows the activity ordering is provably
  // established for (the leaderboard's counted prefix); the pager notes where it ends.
  rankedDepth?: number
  // A partial page: some row is `pending` and the server rebuilds the page shortly.
  pending?: boolean
}

// A registry contract, as the /contracts directory and AddressDetail.contract
// carry it. Creation is evidence-labelled: `create` came from a top-level
// Ethereum.transact, `factory` either from the creating extrinsic itself
// (`new-account`: the factory whose call frame stored the code, and the caller who
// signed it) or from first-log attribution (`first-log`: "first seen", never
// "created"), `unknown` states honest incompleteness. `verified` is the compact
// directory chip; `verification` the full card, with an explicit `unverified`
// status rather than a null when no verification exists.
export interface ContractCreation {
  method: 'create' | 'factory' | 'unknown'
  deployer?: AccountRef | null
  deployerWhitelisted?: boolean       // advisory ContractDeployer whitelist (provenance only)
  factory?: AccountRef
  caller?: AccountRef | null          // who called the factory (`new-account` only)
  attribution?: 'new-account' | 'first-log'
  blockHeight?: number
  extrinsicIndex?: number
  timestamp?: string
  txHash?: string
}
export interface ContractVerification {
  status: string           // 'verified' | 'unverified'
  name?: string
  compilerVersion?: string
  matchType?: string       // 'exact_match' | 'match' | ''
  source?: string          // 'verified' | 'import:blockscout' | 'manual'
  verifiedAt?: string
  abiPresent?: boolean
  sourceFileCount?: number
  supersededBytecode?: boolean   // code at the address changed after verification (CREATE2 redeploy)
  // Verified without a source of its own: a minimal proxy (EIP-1167) of a verified
  // contract, or a deployment of exactly the same code as one.
  inheritedFrom?: { kind: 'clone' | 'same-code'; account: AccountRef }
}
export interface ContractInfo {
  address: string
  account: AccountRef
  // Proxy facts (additive: absent from an api that predates them). A proxy is the
  // address to call; its implementation is a link, never its own code. `kind`:
  // ERC-1967 (upgradeable, slots) or an EIP-1167 clone (fixed by its code).
  proxy?: {
    kind?: 'erc1967' | 'eip1167'
    implementation: AccountRef | null
    implementationName: string | null
    beacon: AccountRef | null
    history: { kind: 'implementation' | 'beacon'; target: AccountRef; blockHeight: number; timestamp: string }[]
  } | null
  implementationOf?: { current: AccountRef[]; former: AccountRef[]; currentCount?: number; formerCount?: number }
  verified: { status: string; name: string; matchType: string } | null
  verification: ContractVerification | null
  creation: ContractCreation
  codeHash: string
  codeSize: number
  destroyed: boolean
  txCount: number
  logCount: number
  firstActivity: string | null
  lastActivity: string | null
  // What the contract holds and does as an ACCOUNT, on the same models the
  // accounts directory reads. Absent means "not established" — no number is
  // shown rather than a zero standing in for one (see ContractMetrics, api).
  portfolioUsd?: number
  topAssets?: { asset: AssetRef; valueUsd: number }[]
  // Further holdings over $10 the four icons leave out.
  otherAssets?: number
  sparkline?: number[]
  tradingVolumeUsd?: number
  activityCount?: number
  activityCountComplete?: boolean
}
export type ContractSort = 'created' | 'active' | 'txs' | 'logs' | 'value' | 'volume' | 'activity' | 'name'
export interface ContractsPage {
  contracts: ContractInfo[]
  total: number
}
// Lazy verified-contract artifacts (extrinsic-bytes pattern): fetched only when
// the Code/Read sub-tabs actually need them.
export interface ContractAbiPayload {
  address: string
  abi: unknown[]
  source: string
  contractName: string
}
export interface ContractSourcesPayload {
  address: string
  files: { path: string; content: string }[]
  compiler: {
    version: string
    evmVersion: string
    optimizerEnabled: boolean
    optimizerRuns: number
    constructorArguments: string
    settings: unknown
  }
}
// Request-time verified-ABI decoding on detail surfaces (§9). `hashed` marks an
// indexed dynamic event param whose preimage only exists on chain as its hash.
export interface EvmDecodedParam {
  name: string
  type: string
  value: unknown
  indexed?: boolean
  hashed?: boolean
}
export interface EvmLogDecode {
  decoded: true
  name: string
  signature: string
  params: EvmDecodedParam[]
  decodedBy: 'verified-abi'
}
export type EvmCallDecode =
  | { decoded: true; name: string; signature: string; selector: string; params: EvmDecodedParam[] }
  | { decoded: false; selector: string | null }
export interface DecodedEvmCall {
  target: string
  contractName: string | null
  call: EvmCallDecode
}
// Contract-tab activity views, scoped to one contract.
export interface ContractTxMethod { selector: string | null; name: string | null; signature: string | null }
export interface ContractTxRow {
  blockHeight: number
  extrinsicIndex: number | null
  timestamp: string
  txHash: string
  from: AccountRef | null
  success: boolean
  method: ContractTxMethod
}
export interface ContractTransactionsPage { transactions: ContractTxRow[]; total: number }
export interface ContractEventRow {
  blockHeight: number
  eventIndex: number
  extrinsicIndex: number | null
  timestamp: string
  name: string | null
  topics: string[]
  data: string
  evmDecoded?: EvmLogDecode
  args?: Record<string, unknown>
  decodedBy?: 'verified-abi' | 'ingest'
}
export interface ContractEventsPage { events: ContractEventRow[]; total: number }
// Sourcify V2 verification job, as the poll endpoint reports it.
export interface VerificationJob {
  isJobCompleted: boolean
  verificationId: string
  contract: { match: string | null; runtimeMatch: string | null; creationMatch: string | null }
  error?: { customCode: string; message: string; errorId: string }
}

// trade detail
export interface TradeHop {
  pool: string
  poolId: number | null
  // A concentrated-liquidity hop: its fee tier and the pool contract the badge links to.
  feeTier?: number
  poolAddress?: string
  assetIn: AssetRef
  assetOut: AssetRef
  amountIn: string | null
  amountOut: string | null
  fee: { amount: string; asset: AssetRef } | null
}
export interface TradeDetail {
  blockHeight: number
  timestamp: string
  extrinsicIndex: number | null
  eventIndex: number | null
  hash: string | null
  success: boolean
  who: AccountRef | null
  venue: string
  direction: 'Sell' | 'Buy'
  assetIn: AssetRef
  assetOut: AssetRef
  amountIn: string
  amountOut: string
  valueUsd: number | null
  executionPrice: number | null
  limit: { kind: 'minReceived' | 'maxPaid'; amount: string; asset: AssetRef; marginPct: number | null } | null
  extrinsicFee: string | null
  extrinsicTip: string | null
  // Set when the fee did not settle in HDX; shown instead of `extrinsicFee` and
  // `extrinsicTip`, whose tip slot it carries as `tipAmount`.
  feePayment?: FeePayment
  route: TradeHop[]
  dca: boolean
  revenue?: ActivityRevenue
  // false = served from the pending (unfinalized) layer: the trade is real but
  // its block can still reorganize, the fee has not settled, and the route
  // carries no per-hop amounts. Absent = finalized.
  finalized?: boolean
  // The ICE pot's trade inside an ICE.submit_solution: the intents (limit orders,
  // DCA intents) this settlement leg filled, with their owners.
  iceIntents?: { intentId: string; intentSeq: number; intentKind: 'swap' | 'dca' | null; intentAction: string; owner: AccountRef | null }[]
  // A concentrated-liquidity swap's pool contract (links the venue to its page).
  poolAddress?: string
  /** Set when the trade was a bond's LBP purchase or sell back. */
  bondSale?: ActivityRow['bondSale']
}

export interface DailyPoint { date: string; value: number }

export interface BlockSummary {
  // false = unfinalized (pending-head layer; may reorg away). Absent = finalized.
  finalized?: boolean
  height: number
  timestamp: string
  hash: string
  author: AccountRef | null
  specVersion: number
  extrinsicCount: number
  eventCount: number
}

export interface FailureReason { label: string; docs: string | null }

export function failureReasonText(r: FailureReason | null | undefined): string | undefined {
  if (!r) return undefined
  return r.docs ? `${r.label} — ${r.docs}` : r.label
}

export interface ExtrinsicOrigin {
  kind: 'proxy' | 'multisig'
  state?: 'pending' | 'executed' | 'cancelled'
  threshold?: number
  signatories?: number
  approvals?: number
  callHash?: string
  // The operation's initiator — the signatory who proposed/sent it (not
  // necessarily the executing signer shown on 'executed' rows).
  initiator?: AccountRef
  // Chronological approval history: who did what, and when. `extrinsicId` is
  // the "block-extrinsic" of that timeline event, for linking to it directly.
  timeline?: { account: AccountRef; action: 'initiated' | 'approved' | 'executed' | 'cancelled'; timestamp: string; extrinsicId: string }[]
}

export interface ExtrinsicSummary {
  // false = unfinalized (pending-head layer; may reorg away). Absent = finalized.
  finalized?: boolean
  // true = still in the transaction pool: no block yet (blockHeight/index are 0
  // placeholders, address it by hash) and the outcome is a dry-run PROJECTION.
  mempool?: boolean
  // What the dry run established, on mempool rows only. 'unknown' means the
  // projection was unavailable — the transaction is listed, unjudged.
  projected?: 'ok' | 'fail' | 'unknown'
  // Whether the runtime can include this pool transaction at all — a separate
  // claim from `projected` (what its call would do). 'rejected' is a genuine
  // failing transaction (it cannot pay its fee, its nonce is stale, …), shown and
  // badged for what it is; `unincludableReason` names the cause. 'queued' waits on
  // an earlier nonce. A doomed followup behind a rejected transaction is dropped
  // entirely, so it never reaches the client.
  includability?: 'includable' | 'queued' | 'rejected' | 'unknown'
  unincludableReason?: string | null
  // The transaction that reused this one's nonce and replaced it.
  replacedBy?: string
  blockHeight: number
  index: number
  hash: string
  timestamp: string
  signer: AccountRef | null
  success: boolean
  callName: string
  fee: string | null
  origin?: ExtrinsicOrigin
  // Optional here (list rows omit it on success); ExtrinsicDetail narrows this to
  // `FailureReason | null` always-present, hence the `| null` so the override
  // stays assignable to the base property type.
  errorReason?: FailureReason | null
}

export interface BlockEvent { eventIndex: number; extrinsicIndex: number | null; name: string; args: unknown; evmDecoded?: EvmLogDecode }
export interface BlockDetail extends BlockSummary {
  parentHash: string
  stateRoot: string | null
  extrinsicsRoot: string | null
  extrinsics: ExtrinsicSummary[]
  events: BlockEvent[]
  // How many of the block's events `events` carries — below eventCount on busy
  // blocks, where the list is a prefix.
  eventsShown?: number
}

// What the Ethereum.Executed event states about the transaction an
// `Ethereum.transact` extrinsic submitted: the hash it is known by off-chain
// (never the substrate extrinsic hash — both are real and name different things),
// how the EVM exited, and the data it returned (the revert selector on a failure).
export interface EvmTransactionFacts {
  txHash: string
  exitKind: string
  exitDetail: string | null
  extraData: string | null
}
// Gas accounting for one EVM transaction, fetched lazily per viewed extrinsic and
// deliberately NOT part of ExtrinsicDetail — it comes from an RPC receipt, which
// would otherwise sit on the critical path of every EVM extrinsic view. Exact
// integers as decimal strings; `effectiveGasPrice` absent when the node omits it.
export interface EvmReceipt { gasUsed: string; effectiveGasPrice: string | null }

export interface ExtrinsicEvent { eventIndex: number; name: string; args: unknown; decoded?: boolean; evmDecoded?: EvmLogDecode }
// What the fee actually cost, when the signer's fee currency is not HDX (or when
// there is no HDX figure at all — an EVM transaction). `fee`/`tip` still carry
// the HDX-equivalent the chain computed; a surface holding this shows it INSTEAD.
export interface FeePayment {
  asset: AssetRef
  amount: string
  tipAmount: string | null
  // EVM gas charged BESIDE the substrate fee — a Dispatcher.dispatch_evm_call, a
  // batch of EVM calls — in its own asset. Absent when the gas is the whole
  // charge (an Ethereum.transact), where `amount` already is it.
  gas?: { asset: AssetRef; amount: string }
}

export interface ExtrinsicDetail extends ExtrinsicSummary {
  version: number
  tip: string | null
  feePayment?: FeePayment
  callArgs: unknown
  error: unknown
  errorReason: FailureReason | null
  // The extrinsic succeeded but a call a wrapper inside it dispatched (a multisig
  // execution, a proxy call, a batch) failed: what failed.
  innerErrorReason?: FailureReason
  events: ExtrinsicEvent[]
  // Verified-ABI decodes of the extrinsic's EVM calls (top-level and nested in
  // wrapper call trees); absent when no target has a verified ABI.
  evmCalls?: DecodedEvmCall[]
  // Present only on `Ethereum.transact`.
  evmTx?: EvmTransactionFacts
  // Present only on `ICE.submit_solution`: what the solver's batch did.
  iceSolution?: IceSolutionPanel
}

// ICE intents (runtime 443). A swap intent is the product's limit order, a dca intent
// its DCA. Amounts are raw units of the order's assets; `intentId` is the u128 as a
// decimal string (it starts past u64, so it is never a number) and `seq` its low 64
// bits, the short "#n" handle.
export type IntentOrderStatus = 'open' | 'partially-filled' | 'filled' | 'completed' | 'cancelled' | 'expired'
export interface IntentOrder { intentId: string; seq: number; owner: string; kind: 'swap' | 'dca'; assetIn: number; assetOut: number; amountIn: string; amountOut: string; partial: boolean; partialMin: string | null; slippagePpm: number; budget: string | null; period: number; deadlineMs: number | null; forwardContract: string | null; matchUntilMs?: number | null; blockHeight: number; extrinsicIndex: number | null; timestamp: string }
// A leveraged position of the Looper contracts, by its number and the contract it runs in.
export interface LooperRef { id: string; contract: AccountRef }
/** Why a paused position stopped (its contract's own reasons). */
export type LooperStall = 'aaveRefused' | 'intentRejected' | 'intentTooSmall' | 'insufficientHeadroom' | 'tailUnfunded' | 'returned' | 'cancelled' | 'feeBudgetLow'
export type LooperWork = 'building' | 'withdrawing' | 'closing'
export interface LooperState {
  status: LooperWork | 'active' | 'paused' | 'closed'
  /** Of a paused position: what it was doing, and why it stopped. */
  work?: LooperWork; reason?: LooperStall
  /** Unix seconds by which the step under way must fill; past it only the owner can go on. */
  stepBy?: number
}
/** A position as its card states it; each part is absent where the chain's records do not say. */
export interface LooperPositionInfo {
  /** `side`: long or short the asset of the two that is no dollar. */
  pair?: { collateral: AssetRef; debt: AssetRef; side?: 'long' | 'short' }
  targetLeverage?: number
  state?: LooperState
}
export interface LooperPositionRef extends LooperRef, LooperPositionInfo {}
export interface IntentOrderDetail {
  order: IntentOrder; owner: AccountRef | null; assetIn: AssetRef; assetOut: AssetRef; status: IntentOrderStatus
  /** Set when a looper position placed the order; `owner` is then the position's owner. */
  looper?: LooperRef
  filledIn: string; filledOut: string; fills: ActivityRow[]; fillsTotal: number
  achievedUsd?: AchievedUsd | null
  dca: { remainingBudget: string | null; lastExecutionBlock: number | null; nextEligibleBlock: number | null } | null
  callbacks: { queueId: string; queuedAt: { block: number; extrinsicIndex: number | null; timestamp: string }; fees: string | null; executed: { block: number; result: 'ok' | 'error'; error: string | null } | null }[]
  migratedFrom: number | null
  // The order's price limit, both ways round, on both kinds — a DCA intent's
  // covers one period's trade. `limitPriceInPerOut` is the cap on what it buys.
  limitPriceOutPerIn: string | null
  limitPriceInPerOut: string | null
  // The limit over the market rate; 1.0 sits on market. Null for an unpriced pair.
  limitMarketRatio: number | null
  links: { submission: { block: number; extrinsicIndex: number | null }; solutions: { block: number; extrinsicIndex: number | null }[] }
}
// One pair's chart candles (quote per base; `t` is the bucket's open, unix seconds).
// `baseSeries`/`quoteSeries` name the series each leg was read from (aUSDC reads USDC).
export interface PairChart {
  baseSeries: number; quoteSeries: number; interval: string
  // `priceSource` is 'route' where the pair's on-chain trade route priced the candle.
  candles: { t: number; o: number; h: number; l: number; c: number; priceSource?: string }[]
  // The median fee the pair's recent trades paid over the price before fees; null when too few.
  tradeFee?: { fee: number; trades: number } | null
}
// One `ICE.submit_solution` extrinsic's outcome: the fills it settled, the pot's own
// trades that routed the unmatched remainder, and the fee it swept.
export interface IceSolutionPanel { intentsExecuted: number; tradesExecuted: number; score: string; builtAt: number; fills: ActivityRow[]; potTrades: ActivityRow[]; feeSwept: { asset: AssetRef; amount: string; valueUsd: number | null }[]; matchedInUsd: number | null; routedInUsd: number | null }

export interface TransferRow {
  blockHeight: number
  timestamp: string
  eventIndex: number
  extrinsicIndex: number | null
  from: AccountRef
  to: AccountRef
  amount: string
  asset: AssetRef
  valueUsd: number | null
}

export interface HolderRow {
  rank: number
  account: AccountRef | null
  // `userTagId`/`listId`: same additive convention as TopAccountRow — set only
  // when this group folded under the viewer's own tag (served from
  // /user/holders). `memberCount` counts members holding this asset.
  tag: { tagId: string; name: string; color: string; icon: string; memberCount: number; userTagId?: string; listId?: string } | null
  balance: string
  lastBlock: number
  valueUsd?: number | null
  share?: number
}
// `total` is the number of ROWS (a tag's members fold into one row) and sizes
// the pager; `holderCount` is the accounts holding the asset — the asset
// page's figure.
export interface HoldersResponse { asset: AssetRef; holders: HolderRow[]; total: number; totalUsd: number; holderCount?: number }

// A lock decomposed by WHEN it can release: already releasable (an unlock or
// claim call away), scheduled for an estimated time, or open-ended while votes,
// delegations or staking stay active. Tranche amounts sum to the lock amount.
export interface BalanceLockTranche { state: 'releasable' | 'scheduled' | 'active'; amount: string; until?: string; linear?: boolean }
// One lock/reserve/hold/deposit component of an asset balance. Locks OVERLAP
// (the largest one is the binding amount); reserve-side kinds add up to the
// reserved figure.
export interface BalanceLockComponent { kind: 'lock' | 'reserve' | 'hold' | 'deposit'; source: string; amount: string; claimable?: string; tranches?: BalanceLockTranche[] }
// The binding unlock timeline across ALL of the account's locks: when how much
// of the frozen balance actually becomes transferable, and which lock causes it
// ('cause'; ties join with '+'). Act-now semantics: `conditional` marks slices
// that only free if the owner acts now (GIGAHDX staked → 28d after unstaking).
// Slice amounts sum to `frozen`.
export interface BalanceUnlockSlice { state: 'releasable' | 'scheduled' | 'active'; cause: string; amount: string; until?: string; linear?: boolean; conditional?: boolean }
// `frozen` is the non-transferable part of `free` (per-account max lock, summed
// across the account set for tags).
// `uncounted`: the part of `total` the API values at nothing on purpose — the
// Omnipool's own H2O reserve, priced off the pooled assets the value already
// counts — so `valueUsd` (and Value, the chart, the directory) covers only the
// rest while the row keeps the whole amount. Whole-row uncounted values 0, not
// null: priced, and left out.
export interface AddressBalance { asset: AssetRef; total: string; free: string; reserved: string; frozen?: string; breakdown?: BalanceLockComponent[]; timeline?: BalanceUnlockSlice[]; lastBlock: number; valueUsd: number | null; uncounted?: UncountedBalance }
export interface UncountedBalance { amount: string; reason: 'pool-hub-reserve' | 'strategy-custody' }
// Why a balance is shown and counted in no value, as the Balances tab and the
// Value hint both phrase it: the Omnipool's own hub reserve, and what a strategy's
// custody account (the Juicer vault, its loop, its yield fund; the BIL vault and the
// Decentral pool it invests in; the Bonds pallet pot) holds for its share or bond holders,
// and what the currency reserve holds for the owners of reserved tokens (their receipts).
export const UNCOUNTED_REASON: Record<UncountedBalance['reason'], string> = {
  'pool-hub-reserve': 'the pool\'s internal token, backed by pool assets that are already counted',
  'strategy-custody': 'held for others and counted in their accounts instead',
}
export interface MmReserve {
  assetId: number
  iconAssetId?: number
  // Set when the reserve IS a pool share (a3-Pool over 3-Pool), so it draws as
  // the pool rather than borrowing one member's icon.
  iconAssetIds?: number[]
  symbol: string
  decimals: number
  parachainId?: number | null
  origin?: AssetRef['origin']
  supplied: string
  debt: string
  suppliedUsd: number | null
  debtUsd: number | null
  collateral: boolean
}
// A concentrated-liquidity position (venue 'Uniswap v3' / 'Gamma vault') holds two tokens:
// `asset`/`amount` are token0, `assetB`/`amountB` token1; it links to its pool page.
// `owner`: the member holding an NFT-held Omnipool position (fungible share rows carry none).
export interface LpPosition { positionId: string; asset: AssetRef; amount: string; hubAmount?: string; shares: string; valueUsd: number | null; venue: string; assetB?: AssetRef; amountB?: string; poolAddress?: string; tokenId?: string; owner?: AccountRef; unclaimedRewards?: LpUnclaimedReward[]; wrapper?: LpShareWrapper }
// A Stablepool row whose share is a money-market reserve (a "Hydrated" pool:
// HUSDT over 2-Pool-HUSDT): the aToken minted over the share and its market. The
// pool's headline rate is what that aToken earns (yields.moneyMarket[marketKey]
// [asset.assetId].supply), as the Hydration app states it; the row's shares are
// UNWRAPPED and earn the pool's fee and legs only. `named`: the pool goes by the
// wrapper's name, as the balances already show it.
export interface LpShareWrapper { asset: AssetRef; marketKey: string; named: boolean }

// Unclaimed liquidity-mining rewards as the account API ships them
// (`farmRewards` on the account/tag detail, `unclaimedRewards` on farmed LP rows).
// The API already counts the priced total INSIDE portfolioUsd (and so in Value
// and the chart), but never inside a position's valueUsd — so the UI adds them
// to nothing: it only says how much of the value they are.
// `payable: false` — below the reward asset's existential deposit while the owner
// holds less than it: a claim now pays the treasury, so its value is 0 and it is
// counted nowhere (the amount stays visible).
export interface LpUnclaimedReward { depositId: string; globalFarmId: number; yieldFarmId: number; asset: AssetRef; amount: string; valueUsd: number | null; projected: boolean; belowExistentialDeposit?: boolean; payable?: boolean }
export interface FarmRewardsSummary {
  asOfBlock: number
  totalUsd: number
  // Per entry, as far as the summary needs it: an unpriced non-zero reward is
  // still a reward, so it is counted aloud rather than silently left out.
  items?: ({ claimable: string; claimableUsd: number | null; payable?: boolean } & Partial<FarmRewardEntry>)[]
}

// Claimable money-market (lending) incentives as the account API ships them
// (`moneyMarketRewards` on the account/tag detail, `unclaimedRewards` per market):
// the chain's own getAllUserRewards. Like farm rewards, already INSIDE
// portfolioUsd and never inside a market's collateral — the UI states the share.
// `source: 'distributor'` is the main market's off-chain PRIME programme, paid by its
// rewards distributor (its accepted root's amount less what it has paid); absent or
// 'controller' is the RewardsController.
export interface MoneyMarketRewardUi { marketKey: string; asset: AssetRef; claimable: string; claimableUsd: number | null; belowExistentialDeposit?: boolean; source?: 'controller' | 'distributor' }

// The off-chain PRIME programme as an account's EVM holders meet it (GET /explorer/address
// `rewardsProgram`): eligibility in its newest hourly snapshot and what is earned but not
// claimable yet — under a root in the distributor's timelock, under the closed epoch's root,
// and the open epoch's estimate. In no value. Absent from older APIs.
export type RewardsProgramStage = 'pending' | 'closed' | 'accruing'
export interface AccountRewardsProgram extends RewardsProgramMeta {
  accounts: Array<{
    holder: string
    status: 'earning' | 'not-earning' | 'not-listed'
    reason: string | null
    hollarDebtUsd: string | null
    stages: Array<{ stage: RewardsProgramStage; amount: string; amountUsd: number | null; claimableAt: string | null }>
  }>
}
export interface MoneyMarketRewardsSummary { asOfBlock: number; totalUsd: number; items?: MoneyMarketRewardUi[] }
// A DCA order's price limit per trade, on one axis whatever its kind or
// direction: `price` is the most it will pay for a unit of what it buys (assetIn
// per assetOut), and `amount`/`asset` restate the bound the order placed — a
// Sell's floor on assetOut, a Buy's cap on assetIn.
export interface ActiveDcaLimit { price: string; amount: string; asset: 'in' | 'out'; marketRatio: number | null }
// The wallet balance a set of open-ended DCA orders draws on together.
export interface DcaFundingPool {
  balance: string
  orders: number
  perDay: string | null
  perDayUsd: number | null
  // When the balance is spent at the orders' combined rate — every member's end.
  runsOutSeconds: number | null
  siblings: { id: number; intentId?: string; assetOut: AssetRef }[]
}
export interface ActiveDca {
  // A schedule id, or a DCA intent's short "#n" handle. The two id spaces
  // overlap, so this is a display handle — `intentId` decides which order a row
  // is and where it links.
  id: number
  // Set exactly when the order is an ICE DCA intent rather than a pallet-DCA
  // schedule: the u128 id as a decimal string, and its page (`/intent/<id>`).
  intentId?: string
  assetIn: AssetRef; assetOut: AssetRef; direction: string
  amountPerTrade: string; totalAmount: string; filledAmount: string; remainingAmount: string | null
  executionsDone: number; period: number; nextExecutionBlock: number | null
  // Seconds actually observed between this order's trades. `period` is a block
  // count and block time is not a constant (12s, ~6s, 2s ahead), so a duration
  // has to come from measurement, not multiplication. Null before two trades.
  periodSeconds: number | null
  // valueUsd is one trade at current prices, budgetUsd the whole remaining plan.
  valueUsd: number | null; budgetUsd: number | null
  // Owner's spendable balance of the sold asset, on open-ended orders only —
  // the only thing that can date an order with no budget to run out of.
  fundingBalance: string | null
  // That balance at current prices — the open-ended stand-in for budgetUsd.
  fundingUsd?: number | null
  // The open-ended orders selling one asset from one wallet share that balance:
  // this order's projected slice of it (what it still has to spend) and the pool.
  // Null on budgeted orders; the share alone is null when the split is unknowable.
  fundingShare?: string | null
  fundingShareUsd?: number | null
  fundingPool?: DcaFundingPool | null
  // Null when the order set no absolute bound (it rides on slippage against the
  // oracle alone) or its placement could not be read.
  limit: ActiveDcaLimit | null
  scheduleBlock: number; scheduleIndex: number | null
  // The schedule's owner — redundant on an account's own page, but the asset
  // page lists schedules across owners, so each row names whose order it is.
  who?: AccountRef
}

// The asset page's DCAs tab: ongoing orders buying the asset vs selling it.
export interface AssetDcas { buys: ActiveDca[]; sells: ActiveDca[] }

// A resting limit order — an unfilled swap intent. Its `assetIn` sits under a
// named reserve until a solution fills it, so it is money committed at a price.
export interface OpenLimitOrder {
  intentId: string
  // Low 64 bits of the u128 id — the short "#n" handle, display only.
  seq: number
  who: AccountRef
  assetIn: AssetRef; assetOut: AssetRef
  // As placed, what partial fills have taken, and what is still resting.
  amountIn: string; amountOut: string
  filledIn: string; filledOut: string
  remainingIn: string; remainingOut: string
  fills: number
  // Whether the order accepts partial fills; a non-partial one is all-or-nothing.
  partial: boolean
  // assetOut units per one assetIn unit, on the amounts as placed.
  limitPrice: number | null
  // What is still resting, at the sold asset's current price.
  valueUsd: number | null
  placedBlock: number; placedIndex: number | null; timestamp: string
  deadline: string | null
}

// One side of an asset's book. `price` restates the order from this asset's point
// of view — counter-asset units per one unit of it — and `priceUsd` is that at the
// counter asset's current price, which is what lets orders quoted in different
// assets share one ladder.
export interface AssetBookEntry extends OpenLimitOrder {
  counter: AssetRef
  price: number | null; priceUsd: number | null
  size: string; sizeUsd: number | null
  total: string
}
export interface AssetLimitOrderBook { bids: AssetBookEntry[]; asks: AssetBookEntry[] }
export interface AccountMoneyMarket { account: AccountRef; markets: MoneyMarketPosition[] }
export interface MoneyMarketPosition {
  marketKey: string
  market: string                 // display label, e.g. 'Money Market' or 'GIGAHDX'
  role: 'primary' | 'supplemental'
  defiSimSupported: boolean      // DefiSim can simulate this market (core, GIGAHDX, BIL; not env-configured ones)
  stakingBacked?: boolean        // collateral backed by locked-in-wallet HDX (display-only in net worth)
  looper?: LooperPositionRef     // held through this Looper position: its own isolated market, at the position's contract
  custody?: boolean              // a strategy custody account's position: shown, in no value, its debt netted nowhere
  blockHeight: number
  timestamp: string
  totalCollateralBase: string
  totalSuppliedBase?: string
  totalDebtBase: string
  availableBorrowsBase: string
  liquidationThreshold: string
  ltv: string
  healthFactor: string
  // Present for aggregate/tag positions: a real member whose position can be
  // opened in DefiSim (never the tag id or an unrelated first member). Also set
  // on a per-account row so it links to that account — so it does NOT mean
  // "aggregate"; `memberCount` does.
  simAccount?: string
  // How many members this row sums. Absent on a single account's own position,
  // and 1 on a tag whose market has exactly one holder — in both cases the
  // health factor is that account's, not the lowest of several.
  memberCount?: number
  reserves?: MmReserve[]
  // Reserves whose collateral the explorer cannot state per reserve (an aToken
  // that reached the holder Substrate-side, or one without a price); Supplied and
  // the Value then take the market's own collateral figure.
  unstatedCollateral?: AssetRef[]
  // Claimable incentives accruing on this market's aTokens (display only: the
  // value counts them once, through the detail's `moneyMarketRewards`).
  unclaimedRewards?: MoneyMarketRewardUi[]
}
export interface AddressAlias {
  accountId: string | null
  evmAddress: string | null
  primaryProfile: string
  relationship: string
  confidence: number
}
// Proxy & multisig relations (accounts resolved to displayable refs).
export interface ProxyRelation { account: AccountRef; proxyType: string; delay: number }
export interface AccountProxyInfo {
  isPure: { creator: AccountRef; proxyType: string; blockHeight: number; extrinsicIndex: number | null; timestamp: string } | null
  delegates: ProxyRelation[]    // accounts that can act for this one
  delegatorOf: ProxyRelation[]  // accounts this one can act for
}
export interface PendingMultisigOp { callHash: string; depositor: AccountRef; approvals: AccountRef[]; sinceBlock: number }
export interface MultisigInfo { threshold: number; signatories: AccountRef[]; pending: PendingMultisigOp[] }
export interface MultisigMembership { account: AccountRef; threshold: number; signatories: number }

export interface AddressDetail {
  input: string
  kind: string
  accountId: string
  emoji: string
  emojiName?: string
  emojiUrl?: string
  evmAddress: string | null
  ss58: string
  ss58Polkadot: string
  tag: TagRef | null
  identity: AccountIdentity | null
  profile?: ProfileRef | null
  /** Set when the account is a looper position's contract: the position and its owner now. */
  looper?: { id: string; owner: AccountRef } & LooperPositionInfo
  relatedAccountIds: string[]
  aliases: AddressAlias[]
  balances: AddressBalance[]
  // Up to 4 largest holdings (> $10 and ≥ 10% of held value) — shared by the
  // accounts list icons and the hover card.
  topAssets: { asset: AssetRef; valueUsd: number }[]
  portfolioUsd: number
  // `portfolioUsd` with HDX and HDX LP taken out. Present only for holders whose
  // own token dominates the balance sheet (the Treasury), so the ex-HDX tile and
  // chart line exist exactly where the API ships the figure.
  portfolioExHdxUsd?: number
  tradingVolumeUsd?: number
  liquidationVolumeUsd?: number
  revenueUsd?: number
  // User Revenue (net, all time); null = not yet published. Absent from an
  // older API build — read as not published.
  userRevenueUsd?: number | null
  moneyMarket: MoneyMarketPosition[]
  liquidityPositions?: LpPosition[]
  activeDcas?: ActiveDca[]
  openLimitOrders?: OpenLimitOrder[]
  proxy?: AccountProxyInfo | null
  multisig?: MultisigInfo | null
  multisigMemberships?: MultisigMembership[]
  contract?: ContractInfo | null      // deployed EVM contract at this address
  portfolioSeries?: number[]
  portfolioSeriesExHdx?: number[]
  portfolioDates?: string[]
  balanceHistory?: AssetBalanceHistory[]
  // Unclaimed rewards, already inside `portfolioUsd`; absent when their snapshot is stale.
  farmRewards?: FarmRewardsSummary
  moneyMarketRewards?: MoneyMarketRewardsSummary
  rewardsProgram?: AccountRewardsProgram
  // The newest block holding a row of the account's activity (the watermark its
  // activity pages are keyed by): the page refreshes its open list when it moves.
  // Absent on the hover summary, from an older api, or when it could not be read.
  activityMark?: number
}

export interface AssetBalancePoint { ts: string; blockHeight: number; balance: number }
export interface AssetBalanceHistory { asset: AssetRef; current: number; points: AssetBalancePoint[]; availableFrom?: string }
export interface AccountHistoryResponse { portfolioSeries: number[]; portfolioSeriesExHdx?: number[]; portfolioDates: string[]; portfolioBlocks?: number[]; balanceHistory: AssetBalanceHistory[] }
// Chart-zoom refinement: the asset's closes over a window at a server-picked interval.
export interface AssetPriceWindow { interval: string; priceSeries: number[]; priceDates: string[] }

// One of the account/tag's largest value-changing events (big transfers in/out,
// swaps, liquidity moves, cross-chain flows, liquidations) — the value chart's
// clickable markers. A 'dca' marker stands for a whole schedule (its executions
// summed), not one swap; a 'price' marker annotates a big value-line jump no
// discrete event explains (its valueUsd is the SIGNED delta, asset is null).
export interface ValueEvent {
  blockHeight: number
  eventIndex: number
  extrinsicIndex: number | null
  timestamp: string
  kind: 'transfer-in' | 'transfer-out' | 'swap' | 'liquidity' | 'liquidation' | 'dca' | 'cross-chain' | 'price' | 'other'
  valueUsd: number
  asset: AssetRef | null
  counterparty: AccountRef | null
  // A cross-chain marker's other end: the chain, the account there, the bridge.
  remote?: { chain: string | null; address: string | null; url: string | null; bridge: string | null }
  // Cross-chain flow direction (inbound credit vs outbound send).
  direction?: 'in' | 'out'
  // false when a cross-chain marker has no resolvable detail row → render unlinked.
  linkable?: boolean
  // A 'dca' marker summarizes a whole schedule: id links to /dca/:id, trades is
  // the execution count behind valueUsd; block/event point at the peak execution.
  dcaScheduleId?: number
  dcaTrades?: number
  // Traded pair for swap/DCA markers; `asset` stays the value-bearing leg.
  assetIn?: AssetRef | null
  assetOut?: AssetRef | null
  // Raw token amount in `asset` decimals — only on single-event markers.
  amount?: string
  // A liquidation marker's two legs with the price of ONE unit of each at the hourly
  // close when it happened (null when unpriced).
  liquidation?: { collateral: { asset: AssetRef; amount: string; priceUsd: number | null }; debt: { asset: AssetRef; amount: string; priceUsd: number | null } }
}

export type CloseAccountReason =
  | { type: 'direct_transfers'; count: number; days: number; valueUsd: number | null; bidirectional: boolean }
  | { type: 'near_signing'; days: number }
  | { type: 'shared_cex'; name: string }

export interface CloseAccountMatch {
  account: AccountRef
  score: number
  confidence: 'strong' | 'moderate'
  lastSeen: string
  reasons: CloseAccountReason[]
}

export interface CloseAccountsResponse {
  accounts: CloseAccountMatch[]
  lookbackDays: number | null   // null: unlimited — the full indexed history
  disclaimer: string
}

export interface SearchResult {
  type: 'block' | 'extrinsic' | 'address' | 'asset' | 'tag' | 'referendum' | 'pool' | 'xcDestination' | 'intent' | 'discussion' | 'spend' | 'crosschain'
  value: string
  label?: string
  desc?: string   // asset-type: the descriptive name (e.g. DOT → "Polkadot")
  asset?: AssetRef
  // Address-type results carry the account's emoji + on-chain identity so the
  // dropdown can render the account pill directly.
  emoji?: string
  emojiName?: string
  emojiUrl?: string
  identity?: AccountIdentity | null
  // Tag-type results carry the tag's icon (URL/emoji glyph) and color so the
  // dropdown can render the tag's icon in front of the entry.
  icon?: string
  color?: string
  // Referendum-type results carry pallet+index (its real identity — Democracy and
  // OpenGov both index from 0) and its lifecycle status, so the dropdown links
  // straight to `/referendum/:pallet/:index` with no follow-up fetch.
  pallet?: 'opengov' | 'democracy'
  index?: number
  status?: string
  // Pool-type results: the venue and current TVL for the caption; `value` is
  // the pool id ('omnipool' for the Omnipool itself), `asset` the icon.
  poolKind?: 'omnipool' | 'stableswap' | 'xyk' | 'uniswapv3'
  tvlUsd?: number | null
  // How good a hit is across all kinds, lower is better (api searchNames.ts); hits arrive in this order.
  rank?: number
}

// Directory row for /explorer/tags. Members themselves come from the tag detail
// endpoint; the list only ever shows how many there are.
export interface Tag {
  tagId: string
  name: string
  color: string
  note: string
  icon: string
  memberCount: number
}
export interface EventRow {
  // false = unfinalized (pending-head layer; may reorg away). Absent = finalized.
  finalized?: boolean
  // true = a dry-run PROJECTION of what a pool transaction would emit;
  // blockHeight/extrinsicIndex are placeholders and `hash` names the transaction.
  mempool?: boolean
  hash?: string
  blockHeight: number
  eventIndex: number
  extrinsicIndex: number | null
  timestamp: string
  name: string
  args: unknown
  decoded: boolean
  evmDecoded?: EvmLogDecode
}

export interface EventDetail {
  blockHeight: number
  eventIndex: number
  extrinsicIndex: number | null
  timestamp: string
  name: string
  args: unknown
  decoded: boolean
  evmDecoded?: EvmLogDecode
  phase: string
  extrinsic: ExtrinsicSummary | null
}

export interface TradeRow {
  blockHeight: number
  timestamp: string
  eventIndex: number
  extrinsicIndex: number | null
  who: AccountRef | null
  assetIn: AssetRef
  assetOut: AssetRef
  amountIn: string
  amountOut: string
  valueUsd: number | null
  venue: string
  dca?: boolean
  linkBlock?: number | null
  linkIndex?: number | null
}

/**
 * Protocol revenue the activity's EXTRINSIC generated. ABSENT means the revenue
 * model has not booked that block yet (it trails the head by ~1000 blocks), NOT
 * that the action earned nothing — a zero is spelled out with the field present.
 */
export interface ActivityRevenue {
  protocolUsd: number
  lpUsd: number
  streams: { stream: string; usd: number }[]
}

// What an outbound cross-chain send cost besides its payload: the delivery fee that
// left with the message, or a relayer paid so the transfer is claimed at the
// destination. `purchase` is the same-extrinsic swap that bought the fee asset — the
// feed folds that swap behind the send, and this is where it is shown instead. `gateway`
// is what the contract a send went through kept of the amount it was handed.
export interface XcmFeeLeg {
  kind: 'delivery' | 'relayer' | 'gateway'
  asset: AssetRef
  amount: string
  valueUsd: number | null
  // 'destination': deducted from the bridged amount on arrival (an MRL arbiter fee).
  settlement?: 'source' | 'destination'
  purchase?: { asset: AssetRef; amount: string; valueUsd: number | null } | null
}

// A cross-chain transfer as our own readers of both chains saw it, end to end.
// `sent` — seen on its origin chain; `signing` / `signed` — Wormhole guardians attesting
// it; `forwarded` — seen on a chain between the ends; `unconfirmed` — nothing more was
// seen in the time the route takes, or its destination is a chain nobody reads.
export type JourneyStatus = 'sent' | 'signing' | 'signed' | 'forwarded' | 'delivered' | 'failed' | 'unconfirmed' | 'dropped'
export interface JourneySummary {
  id: string                 // the message id as one URL segment (a VAA id with dashes for slashes)
  status: JourneyStatus
  sentAt: string | null
  receivedAt: string | null
  guardians?: { signed: number; quorum: number; total: number }   // Wormhole only
}
// A send a contract made for the person who called it: that contract, and where the person
// asked the money to go after the delivery we see. `status` is a swap's payout there (null
// while open); without one nothing follows that last part.
export interface OnwardLeg { contract: AccountRef; chain: string | null; account: ActivityRow['destAccount'] | null; status?: ActivityRow['xcswapStatus'] }
export interface JourneyEnd { chain: string; parachainId: number | null; account: ActivityRow['destAccount'] | null; local: AccountRef | null }
export interface JourneyStep {
  kind: 'sent' | 'hop' | 'received'
  chain: string
  at: string
  blockHeight: number | null
  txHash: string | null
  txUrl: string | null
  ok: boolean
  finalized: boolean
}
export interface JourneyDetail extends JourneySummary {
  bridge: string | null
  direction: 'in' | 'out'
  from: JourneyEnd
  to: JourneyEnd
  onward?: OnwardLeg
  senderPending?: true       // a contract sent it, and for whom is not indexed yet
  assets: { asset: AssetRef | null; id: string; amount: string; valueUsd: number | null }[]
  steps: JourneyStep[]
  signing: { signedAt: string | null; url: string; signers: { index: number | null; name: string; address: string; at: string | null }[] } | null
  related: { role: 'settledBy' | 'settles'; id: string } | null
  activity: { blockHeight: number; eventIndex: number } | null   // null until our index holds it
}
// A cross-chain transfer found by any of its ids; `journey` is null for one no reader saw.
export interface CrosschainMatch { journey: JourneyDetail | null; activity: JourneyDetail['activity'] }

export interface ActivityRow {
  type: 'transfer' | 'trade' | 'xcm' | 'liquidity' | 'mm' | 'dca' | 'staking' | 'vote' | 'otc' | 'bond' | 'intent' | 'xcswap' | 'juicer' | 'bil'
  revenue?: ActivityRevenue
  // false = unfinalized (pending-head layer; may reorg away). Absent = finalized.
  finalized?: boolean
  // true = still in the transaction pool, values are a dry-run PROJECTION.
  mempool?: boolean
  // The pool transaction's hash (mempool rows only) — their identity while no
  // block coordinates exist yet.
  hash?: string
  blockHeight: number
  timestamp: string
  eventIndex?: number | null
  extrinsicIndex: number | null
  who: AccountRef | null
  to: AccountRef | null
  asset: AssetRef | null
  assetIn: AssetRef | null
  assetOut: AssetRef | null
  amount: string | null
  amountIn: string | null
  amountOut: string | null
  valueUsd: number | null
  dcaScheduleId?: number
  destChain?: string
  destParachainId?: number | null
  // Destination account of a cross-chain transfer. `address` is always the
  // Polkadot-format SS58 (one identity per pubkey across chains); emoji fields,
  // tag, and identity are derived server-side exactly like local accounts'.
  destAccount?: {
    // The same canonical id local accountRefs carry — for a bound-EVM
    // AccountKey20 this differs from `raw` (the bare H160), so viewer-side
    // lookups (user tags, avatar URLs) must key on this, not on `raw`/`address`.
    // Optional only for old cached responses/fixtures that predate this field.
    kind: 'AccountId32' | 'AccountKey20'; accountId?: string; address: string; raw: string; subscanUrl: string | null
    emoji?: string; emojiName?: string; emojiUrl?: string
    tag?: TagRef | null
    /** On Solana, Sui, NEAR and Zcash: the id a user tag holds this address under. */
    tagKey?: string
    /** A far end with no single address, in words (a shielded Zcash sender). */
    label?: string
    identity?: { display: string; verified: boolean } | null
    profile?: ProfileRef | null
    isContract?: boolean
    contractName?: string
  }
  onward?: OnwardLeg         // xcm outbound through a contract; destChain/destAccount stay the delivery's
  xcmDir?: 'in' | 'out'      // xcm: transfer direction relative to Hydration
  /** An inbound message that failed here: nothing credited, every asset in Hydration's asset trap. */
  xcmTrapped?: {
    assets: { asset: AssetRef | null; amount: string; valueUsd: number | null }[]
    feeAsset: AssetRef | null
    feeAssetAccepted: boolean | null
  }
  xcmFees?: XcmFeeLeg[]      // xcm outbound: the send's costs beyond its payload
  fromChain?: string         // xcm inbound: origin chain name
  fromParachainId?: number | null
  // A Wormhole NTT transfer: the token on the far chain — where an arrival
  // came from or a send is going — as that chain's own contract.
  remoteToken?: WormholeRemoteToken | null
  // Source account of an inbound transfer (resolved server-side by
  // its message id; absent when no journey is known).
  fromAccount?: ActivityRow['destAccount']
  messageId?: string | null
  // Set when our own readers saw the transfer on its way. A row with `blockHeight` 0 and
  // a journey is one Hydration has not received yet: its identity is `journey.id`.
  journey?: JourneySummary
  fromTxUrl?: string | null   // xcm inbound: origin-chain extrinsic on its explorer  // xcm inbound: message topic id
  // Destination-chain transaction, once the journey lands there — the far end's
  // counterpart to fromTxUrl.
  destTxUrl?: string | null
  // How the transfer crossed, when a bridge rather than only XCM carried it
  // ('Snowbridge', 'Wormhole', 'Basejump'). Resolved alongside fromChain, and not
  // versioned on purpose: Snowbridge v1 and v2 differ in the hops they take, not in
  // being Snowbridge, and the version is not always determinable.
  bridge?: string | null
  // A Wormhole Relay fast transfer is two rows: the DELIVERY (the relay's pool pays the
  // user as soon as the fast message lands) and the SETTLEMENT (the NTT mint of the
  // gross amount into the pool — usually after the delivery, but it can land first).
  // Each points at the other; `pair` is null until the other half is indexed, and
  // always null on a delivery with no `messageId` (a Moonbeam-era fill), which names
  // no NTT transfer to pair with. Only the pool's own page and the settlement's block
  // list the second row.
  fastRelay?: {
    role: 'delivery' | 'settlement'
    pool: AccountRef | null
    pair: { blockHeight: number; eventIndex: number } | null
    pairMessageId: string | null
    // Settlement only: the account the pool's fast delivery paid — where the transfer went.
    recipient?: AccountRef | null
  }
  mmAction?: string
  mmMarketKey?: string
  mmMarket?: string
  // A liquidation's other leg (`asset`/`amount` are the collateral seized): the debt
  // asset, the raw amount repaid, its value at the time, and the liquidator (absent on a
  // GIGAHDX liquidation, which the protocol always executes).
  mmDebtAsset?: AssetRef | null
  mmDebtAmount?: string | null
  mmDebtValueUsd?: number | null
  mmLiquidator?: AccountRef | null
  // A GIGAHDX liquidation's seized stake, unwrapped into HDX (raw HDX).
  mmHdxSeized?: string | null
  stakingAction?: string
  // Bonds pallet: Issue mints bond tokens against the underlying parked in the pot,
  // Redeem burns them for the underlying 1:1 after maturity. `asset`/`amount` are
  // the BOND token; `bondFee` is the issuance fee in the underlying's raw units.
  bondAction?: 'Issue' | 'Redeem'
  bondFee?: string | null
  bondUnderlying?: AssetRef | null
  // Juicer strategy vaults. `who` is the user for Deposit / Withdraw (the request) /
  // Unwind / Settle / Claim / ClaimSurplus, the vault for a keeper's Harvest / Rebalance
  // (the PRIME loop for a Delever). `asset`/`amount` is the collateral moved (a
  // Withdraw: the shares escrowed; a ClaimSurplus: HOLLAR; a Rebalance: the HOLLAR it
  // put into the loop, when it did).
  juicerAction?: JuicerAction
  juicerVault?: AccountRef
  juicerShareAsset?: AssetRef
  juicerShares?: string | null
  juicerRequestId?: number | null
  juicerEligibleAt?: string | null
  juicerLtvBefore?: number | null
  juicerLtvAfter?: number | null
  juicerFee?: string | null
  // Lever / Unlever: the loop's ICE intent — its nonce, the asset it buys and the least it accepts.
  juicerIntentNonce?: number | null
  juicerMinOut?: string | null
  juicerOutAsset?: AssetRef
  // Brazilian Invoice Loans. `who` is the depositor (Deposit), the request's owner
  // (Redeem), its controller (Cancel / Settle / Claim; a claim's receiver in `to`), the
  // vault for its Reinvest and the Decentral pool's Interest / Principal paid to it, the
  // Decentral borrower for a Draw / Repay (the pool in `to`). `asset`/`amount` is the
  // HOLLAR moved, or for a Redeem / Cancel the uBIL into or out of the queue;
  // `bilShares` the uBIL a deposit minted (in `bilShareAsset`: BIL for a zapped deposit),
  // a settlement settled or a claim burned.
  bilAction?: BilAction
  bilShareAsset?: AssetRef
  bilShares?: string | null
  bilRequestId?: number | null
  bilPartial?: boolean | null
  /** The Decentral position NFT the log names (a split reinvestment's last). */
  bilTokenId?: string | null
  /** Every Decentral position NFT the act opened or paid: a split reinvestment's pieces. */
  bilTokenIds?: string[] | null
  votePallet?: string
  voteRefPallet?: 'opengov' | 'democracy' | null
  voteRefTitle?: string | null
  voteAction?: string
  voteRef?: string | null
  voteSide?: string
  voteConviction?: string | null
  liqAction?: 'Add' | 'Remove' | 'Create' | 'Claim' | 'ClaimReferral' | 'Destroy' | 'CollectFees' | 'Rebalance' | 'Compound'   // Create = pool creation; Destroy = pool closure; Claim = LM rewards; ClaimReferral = referral rewards; CollectFees / Rebalance / Compound = concentrated-liquidity position fees / vault re-ranging / vault fees collected and reinvested
  // Concentrated-liquidity (Uniswap v3) rows: the pool contract, the position NFT, the Gamma vault.
  poolAddress?: string
  poolName?: string
  poolAssets?: AssetRef[]
  v3TokenId?: string
  v3Vault?: string
  dca?: boolean
  // 'failed' = an execution that did not trade; 'scheduled' = the schedule itself,
  // on the extrinsic that created it.
  dcaStatus?: 'failed' | 'scheduled'
  dcaError?: string
  // Scheduled rows only: blocks between executions, and the whole budget (raw, in
  // the sold asset) — null for an unbounded schedule.
  dcaPeriodBlocks?: number
  dcaTotalAmount?: string | null
  linkBlock?: number | null
  linkIndex?: number | null
  otcAction?: 'Place' | 'Pull' | 'Fill'
  otcOrderId?: number
  otcPartial?: boolean            // fill came from OTC.PartiallyFilled
  otcPartiallyFillable?: boolean  // Placed order property
  otcFee?: string                 // fills; denominated in assetOut
  // A bond's primary-sale act (bonds.ts): this venue row (an OTC place, pull or fill) is
  // also a `bond` row — a purchase (`sale`) or rollover — of round `round` on the bond
  // family page `family`.
  /**
   * A bond's primary-sale act: an OTC row of the issuer's offer, or a trade that was an
   * LBP purchase or sell back (`side`). `price` is face units per bond (at the fill's
   * own prices for an LBP paid in another asset), `paymentPrice` the price in the
   * payment asset itself.
   */
  bondSale?: { venue: 'otc' | 'lbp'; kind: 'sale' | 'rollover'; side?: 'buy' | 'sell'; bondId: number; family: string | null; round: number | null; maturityAt: string | null; price?: number | null; returnPct?: number | null; aprPct?: number | null; paymentPrice?: number | null; paymentAsset?: AssetRef; faceAsset?: AssetRef }
  // ICE intents (runtime 443). A `swap` intent is the product's limit order, a `dca`
  // intent its DCA. `intentId` is the u128 as a decimal string — it starts past u64,
  // so it is never a number; `intentSeq` is its low 64 bits, the short "#n" handle.
  // A Place row's legs are the limit (amountIn sold for at least amountOut); a fill's
  // legs are what moved. Filed under the Trade feed, like OTC.
  intentId?: string
  intentSeq?: number
  intentKind?: 'swap' | 'dca'
  intentAction?: 'Place' | 'Fill' | 'PartialFill' | 'DcaTrade' | 'Cancel' | 'Expire'
  intentPartial?: boolean                 // Place: partial fills allowed
  intentDeadline?: string | null          // Place: when the order stops standing (ISO)
  intentRemainingBudget?: string | null   // DcaTrade: budget left after this trade, raw units of assetIn
  intentMigratedFrom?: number | null      // Place: the DCA schedule this intent replaced
  intentForward?: string | null
  // Done by a looper position: `who` is the position's owner, this the position.
  looper?: LooperRef
  // A cross-chain swap out through NEAR Intents. `assetIn`/`amountIn` are the
  // Hydration side — all the chain records. Everything below is resolved from the
  // 1Click quote by the deposit address and is absent until it is; the destination
  // is not a registry asset, so it travels as its own fields, never as `assetOut`.
  xcswapDepositAddress?: string
  xcswapSequence?: number
  xcswapEthOut?: string
  xcswapMaxRelayFee?: string
  xcswapStatus?: 'KNOWN_DEPOSIT_TX' | 'PENDING_DEPOSIT' | 'INCOMPLETE_DEPOSIT' | 'PROCESSING' | 'SUCCESS' | 'REFUNDED' | 'FAILED' | null
  xcswapDestAsset?: string | null
  xcswapDestSymbol?: string | null
  /** Recipient account and settling transaction on the destination chain's own
   *  explorer; null until the off-chain half resolves. */
  xcswapDestChainName?: string | null
  xcswapRecipientUrl?: string | null
  xcswapDestTxUrl?: string | null
  xcswapDestChain?: string | null
  // Where the destination's artwork lives; it renders through the ordinary AssetIcon.
  xcswapDestOrigin?: AssetOrigin | null
  xcswapDestDecimals?: number | null
  xcswapDestAmount?: string | null
  xcswapDestAmountUsd?: number | null
  xcswapRecipient?: string | null
  xcswapRecipientTagKey?: string | null   // the id a user tag holds that recipient under
  xcswapDestTxHash?: string | null
  xcswapRefundReason?: string | null
  // The one payout that delivered this order together with others of its trade.
  xcswapPayout?: { amount: string; orders: number } | null
  // An order an ICE intent placed: its trade (every order of a DCA intent names the same
  // one) and what its own on-chain terms ask for.
  xcswapTrade?: string
  xcswapTerms?: { destinationAsset: string; recipient: string; deadline: string; refundTo: string }
}

export interface VoteRow {
  weighted?: string | null
  voteRefPallet?: 'opengov' | 'democracy' | null
  voteRefTitle?: string | null
  blockHeight: number
  timestamp: string
  eventIndex: number
  extrinsicIndex: number | null
  account: AccountRef | null
  pallet: string
  action: string
  referendum: string | null
  side: string
  conviction: string | null
  amount: string | null
  asset: AssetRef
  valueUsd: number | null
}

// One referendum's combined vote across a tag's members (the votes tab's
// grouped mode): each member's latest vote summed as integers. The average
// conviction is derived client-side from weighted/amount (avgConvictionLabel).
export interface VoteGroupRow {
  pallet: string
  referendum: string | null
  voteRefPallet?: 'opengov' | 'democracy' | null
  voteRefTitle?: string | null
  side: string
  voters: number
  weighted: string | null
  amount: string | null
  blockHeight: number
  timestamp: string
  eventIndex: number
  extrinsicIndex: number | null
  asset: AssetRef
  valueUsd: number | null
}
// `complete: false` = the members' vote history ran past the aggregation's scan
// ceiling, so rows cover only the newest part of it.
export interface VotesByReferendumPage { rows: VoteGroupRow[]; total: number; complete: boolean }


// One day of collateral seized from borrowers in the primary money market:
// `amount` is the raw token amount, `valueUsd` its value at the time it happened.
export interface AssetLiquidationDay { date: string; valueUsd: number; amount: string; count: number }
export interface AssetLiquidationTotal { valueUsd: number; amount: string; count: number }
export interface AssetLiquidations {
  // The basis every `amount` here is expressed in — not necessarily the page
  // asset's own, since the reserve can be a pool-share token with different
  // decimals (2-Pool-PRIME 18 vs PRIME 6). Format amounts with THIS.
  decimals: number
  days: AssetLiquidationDay[]
  total: AssetLiquidationTotal
}

// A cross-chain swap's destination: an asset that lives on another chain and is
// reachable from Hydration only by selling into it. Not a registry asset — its
// `assetId` in the asset list is a negative sentinel, never an id to route on.
export interface XcDestination {
  platform: string
  oneClickId: string
  symbol: string
  name: string
  decimals: number
  chain: string
  // The chain as people write it; `chain` is the registry key ('zec' for Zcash).
  chainName: string
  // Where its artwork lives in the shared asset-metadata CDN — the same origin
  // shape every foreign asset carries, so AssetIcon renders it unchanged.
  origin: AssetOrigin
}
export interface XcDestinationDetail {
  destination: XcDestination
  // A REFERENCE price from a venue that lists the asset — never what a swap got.
  referencePrice: number | null
  referenceSource: string
  swapCount: number
  settledCount: number
  // Null rather than 0 when nothing has settled: "no swaps yet" and "swaps worth
  // nothing" are different statements.
  soldUsd: number | null
  deliveredUsd: number | null
  recipientCount: number
  firstAt: string | null
  lastAt: string | null
  soldAssets: { asset: AssetRef; swaps: number; amount: string; valueUsd: number | null }[]
  recent: ActivityRow[]
}

export interface AssetDetail {
  asset: AssetListItem
  holderCount: number
  // Ongoing DCA orders — schedules and DCA intents — buying or selling this
  // asset (the DCAs tab badge).
  dcaCount: number
  // Resting limit orders on either side of this asset (the Limit orders badge).
  limitOrderCount?: number
  totalUsd: number
  priceSeries: number[]
  priceDates?: string[]
  // Absent/null unless the asset is or has been a primary money-market reserve.
  liquidations?: AssetLiquidations | null
  // Number of pools currently holding this asset (the Liquidity tab badge).
  liquiditySourceCount?: number
  // A Wormhole NTT asset's chains, from the backing monitor's last snapshot:
  // every peer, which of them hold custody, and the token on each. Absent for
  // an asset that does not cross Wormhole.
  bridge?: WormholeAssetBridge | null
  // A bond: what it redeems for and when, its family page and what one bond is worth now in the underlying.
  bond?: { underlying: AssetRef; maturityAt: string; matured: boolean; family: string | null; round: number | null; valueFactor: number | null; salePrice: number | null; saleOpen: boolean }
}

// The token an NTT asset is on one of its peer chains.
export interface WormholeRemoteToken {
  chainId: number
  chainName: string
  address: string
  name: string | null
  symbol: string | null
  decimals: number | null
  role: 'lockbox' | 'spoke' | null
  explorerUrl: string | null
  layer: WormholeChainLayer | null
  riskNote: string | null
  primary: boolean
}

// A peer chain on the asset page: listed as soon as it is registered, with the
// token (address, name, symbol, link) null until it has been read.
export type WormholeBridgePeer = Omit<WormholeRemoteToken, 'address'> & { address: string | null }

export interface WormholeAssetBridge {
  assetId: number
  // Hydration's own side: `lockbox` when its manager locks the token, `spoke` when it mints.
  hydrationRole: 'lockbox' | 'spoke' | null
  primaryChainId: number
  primaryChainName: string
  manager: string
  peers: WormholeBridgePeer[]
}

// liquidity pools (asset Liquidity tab, pool detail, Omnipool page)

export type PoolKind = 'omnipool' | 'stableswap' | 'xyk' | 'uniswapv3'
export interface PoolCompositionEntry {
  asset: AssetRef
  amount: string
  usd: number | null
  sharePct: number | null
  /** On a /liquidity leg that is another listed pool's share (or the aToken over it): a total over both counts `usd` of it once, in that pool. */
  nested?: { poolId: number; usd: number }
}
// Every pool on the chain, largest first (the /liquidity index). A pool is a
// mixture, so each entry carries its own composition and the page draws it.
export interface PoolListEntry {
  kind: PoolKind
  poolId: number | null
  address?: string                 // a concentrated-liquidity pool's contract (kind 'uniswapv3')
  name: string
  tvlUsd: number | null
  sharePct: number | null
  composition: PoolCompositionEntry[]
  hasPegs: boolean
  /** Venue volume (every fill once in this pool) over the last 24 published hours and 7 days; null where no model keys the pool. */
  volume24hUsd?: number | null
  volume7dUsd?: number | null
  /** 24h volume ÷ current TVL. */
  volumeTvl24h?: number | null
}
export interface PoolsIndexResponse {
  /** Every listed pool summed, each pool's liquidity once (the `nested` legs out). */
  totalTvlUsd: number | null
  /** What the total leaves out as pool liquidity another listed pool holds. */
  nestedTvlUsd?: number | null
  pools: PoolListEntry[]
  /** The hour the volume figures run to (the read models' cut). */
  volumeAsOf?: string | null
}

export interface AssetLiquiditySource {
  kind: PoolKind
  poolId: number | null            // share/LP asset id; null for the Omnipool
  address?: string                 // a concentrated-liquidity pool's contract
  name: string
  tvlUsd: number | null
  assetAmount: string              // raw units of the page's asset in this pool
  assetUsd: number | null
  assetSharePct: number | null     // the asset's share of the pool's TVL
  // Full per-asset breakdown for the card grid; compact rows below the card
  // limit arrive with an empty composition (the pool page has the full one).
  composition: PoolCompositionEntry[]
  hasPegs: boolean
}
export interface FormerLiquiditySource {
  kind: PoolKind
  poolId: number | null
  name: string
  lastActiveBlock: number | null   // null: pool predates sampled pool history
  lastActiveAt: string | null
}
export interface AssetLiquiditySeries { key: string; label: string; amounts: (number | null)[]; usd: (number | null)[] }
export interface AssetLiquidity {
  asset: AssetRef
  totalAmount: string
  totalUsd: number | null
  sources: AssetLiquiditySource[]  // ordered by the asset's value, largest first
  former: FormerLiquiditySource[]
  history: { buckets: string[]; series: AssetLiquiditySeries[] }
}

export interface PegSourceInfo { kind: 'value' | 'oracle' | 'mmOracle'; source?: string; period?: string; oracleAsset?: AssetRef; address?: string }
export interface PoolDetailAsset {
  asset: AssetRef
  amount: string
  usd: number | null
  sharePct: number | null
  peg: { num: string; den: string; price: number } | null
  pegSource: PegSourceInfo | null
}
export interface PoolParamEvent {
  blockHeight: number
  timestamp: string
  kind: 'created' | 'amplification' | 'fee' | 'peg-source' | 'max-peg-update' | 'destroyed'
  summary: string
}
export interface PoolDetail {
  kind: 'stableswap' | 'xyk'
  poolId: number
  name: string
  account: AccountRef
  shareToken: AssetRef
  createdBlock: number | null
  createdAt: string | null
  destroyed: boolean
  tvlUsd: number | null
  totalIssuance: string
  feePermill: number | null
  amplification: { current: number; initial: number; final: number; initialBlock: number; finalBlock: number } | null
  maxPegUpdatePerbill: number | null
  assets: PoolDetailAsset[]
  paramEvents: PoolParamEvent[]
  history: {
    buckets: string[]
    tvlUsd: (number | null)[]
    composition: { asset: AssetRef; amounts: (number | null)[]; usd: (number | null)[] }[]
    pegs: { asset: AssetRef; prices: (number | null)[] }[] | null
    issuance: (number | null)[] | null
  }
}

// A concentrated-liquidity (Uniswap v3) pool, addressed by its contract: what its
// own logs imply about balances, price and in-range liquidity, the positions in
// it, and the Gamma vault that manages positions for depositors.
export interface UniswapV3PositionRow {
  manager: string
  tokenId: string
  owner: AccountRef | null
  tickLower: number
  tickUpper: number
  priceLower: number
  priceUpper: number
  inRange: boolean
  liquidity: string
  amount0: string
  amount1: string
  usd: number | null
  openedBlock: number
  openedAt: string
  lastBlock: number
}
export interface UniswapV3VaultInfo {
  address: string
  account: AccountRef
  createdBlock: number
  createdAt: string
  shares: string
  depositors: number
  deposits: number
  withdrawals: number
  rebalances: number
  total0: string
  total1: string
  tvlUsd: number | null
  fees0: string
  fees1: string
  feesUsd: number | null
  feeDivisor: number | null
  feeSharePct: number | null
  lastRebalanceBlock: number | null
  lastRebalanceAt: string | null
  lastRebalanceTick: number | null
  // Additive on the wire: absent from an api that predates them.
  compounds?: number
  lastCompoundBlock?: number | null
  lastCompoundAt?: string | null
  ranges: { tickLower: number; tickUpper: number; priceLower: number; priceUpper: number; liquidity: string; inRange: boolean }[]
}
export interface UniswapV3PoolLpRow {
  rank: number
  account: AccountRef
  /** Vault shares, or positions opened through the manager. */
  via: 'vault' | 'position'
  amount0: string
  amount1: string
  shares: string
  valueUsd: number | null
  sharePct: number | null
}
export interface UniswapV3PoolLpsResponse { token0: AssetRef; token1: AssetRef; total: number; totalUsd: number | null; lps: UniswapV3PoolLpRow[] }
export interface UniswapV3PoolDetail {
  kind: 'uniswapv3'
  address: string
  account: AccountRef
  name: string
  factory: string
  fee: number
  feeTier: string
  tickSpacing: number
  createdBlock: number
  createdAt: string
  createdExtrinsic: number | null
  token0: AssetRef
  token1: AssetRef
  assets: PoolCompositionEntry[]
  tvlUsd: number | null
  price: { token1PerToken0: number | null; token0PerToken1: number | null; tick: number | null; sqrtPriceX96: string | null }
  liquidity: string | null
  protocolFee: { feeProtocol0: number; feeProtocol1: number; sharePct: number | null }
  swaps: number
  volume: { all0: string; all1: string; allUsd: number | null; day0: string; day1: string; dayUsd: number | null; feesAllUsd: number | null; feesDayUsd: number | null }
  feesCollected: { amount0: string; amount1: string; usd: number | null }
  firstSwapAt: string | null
  lastSwapAt: string | null
  lastSwapBlock: number | null
  positions: UniswapV3PositionRow[]
  vault: UniswapV3VaultInfo | null
  priceHistory: { ts: string; blockHeight: number; price: number }[]
}

// A concentrated-liquidity pool's time series: price OHLC (token1 per token0),
// volume, gross swap fees, active liquidity and event-implied holdings per bucket —
// the whole life at a ladder grain, or a zoomed window down to single swaps.
export interface UniswapV3HistoryPoint {
  bucket: string
  t: number
  open: number | null
  high: number | null
  low: number | null
  close: number | null
  swaps: number
  volume0: string
  volume1: string
  volumeUsd: number | null
  fees0: string
  fees1: string
  feesUsd: number | null
  liquidity: string | null
  balance0: string
  balance1: string
  tvlUsd: number | null
  blockHeight: number | null
}
export interface UniswapV3PoolHistory {
  pool: string
  grain: { kind: 'ladder'; stepSec: number } | { kind: 'swap' }
  fromSec: number
  toSec: number
  points: UniswapV3HistoryPoint[]
  token0: AssetRef
  token1: AssetRef
  fee: number
  vaultRanges: { priceLower: number; priceUpper: number; liquidity: string }[]
}

// Where a concentrated-liquidity pool's liquidity sits now: the initialised ticks the
// open ranges imply, the liquidity between consecutive ticks (with the tokens each
// segment holds at the current price) and the open ranges by owner.
export interface UniswapV3PoolLiquidity {
  pool: string
  token0: AssetRef
  token1: AssetRef
  fee: number
  tickSpacing: number
  blockHeight: number | null
  tick: number | null
  sqrtPriceX96: string | null
  price: number | null
  liquidity: string | null
  ticks: { tick: number; price: number; liquidityNet: string; liquidityGross: string }[]
  segments: { tickLower: number; tickUpper: number; priceLower: number; priceUpper: number; liquidity: string; amount0: string; amount1: string }[]
  ranges: { owner: string; ownerKind: 'vault' | 'manager' | 'direct'; tickLower: number; tickUpper: number; priceLower: number; priceUpper: number; liquidity: string; amount0: string; amount1: string; positions: number; inRange: boolean }[]
}

// A stableswap/XYK pool's liquidity providers: holders of its share token,
// largest first, with XYK farm-deposited principal attributed to its owners.
export interface PoolLpRow {
  rank: number
  account: AccountRef
  shares: string
  farmedShares: string | null   // included in `shares`
  sharePct: number | null
  valueUsd: number | null
}
export interface PoolLpsResponse {
  poolId: number
  shareToken: AssetRef
  totalShares: string
  tvlUsd: number | null
  total: number
  lps: PoolLpRow[]
}

// One omnipool asset's LP ranking. `account` is null exactly once — the
// protocol's own shares, which have no position NFT.
export interface OmnipoolLpRow {
  rank: number
  account: AccountRef | null
  protocol?: boolean
  positions: number
  farmedPositions: number
  shares: string
  sharePct: number | null
  amount: string     // current withdrawable asset leg
  hubAmount: string  // current withdrawable H2O leg
  valueUsd: number | null
}
export interface OmnipoolAssetLpsResponse {
  asset: AssetRef
  totalShares: string
  protocolShares: string
  lpCount: number
  positionCount: number
  total: number
  lps: OmnipoolLpRow[]
}

export interface OmnipoolAssetRow {
  asset: AssetRef
  reserve: string
  reserveUsd: number | null
  hubReserve: string
  weightPct: number | null
  capPct: number | null
  tradable: string[]
}
export interface OmnipoolDetail {
  account: AccountRef
  tvlUsd: number | null
  assetCount: number
  hubReserveTotal: string
  lrnaPrice: number | null
  assets: OmnipoolAssetRow[]      // ordered by reserve value, largest first
  history: { buckets: string[]; tvlUsd: (number | null)[]; composition: { asset: AssetRef; usd: (number | null)[] }[] }
}

export interface HdxCohort { key: string; label: string; minPct: number; minHdx: number; accounts: number; totalHdx: number }
export interface HdxLockType { key: string; label: string; accounts: number; totalHdx: number }
export interface HdxUnlockBucket { label: string; fromTs: string; toTs: string; gigahdx: number; vesting: number; vote: number; other: number }
export interface HdxDailyFlow { date: string; buyHdx: number; sellHdx: number; buyers: number; sellers: number }
export interface HdxMover { account: AccountRef; balanceHdx: number; boughtHdx: number; soldHdx: number; netHdx: number }

// ── /revenue ────────────────────────────────────────────────────────────────
export type RevenueStream =
  | 'omnipool_asset_fee' | 'omnipool_protocol_fee' | 'liquidation_penalty'
  | 'pepl_liquidation_profit' | 'asset_reserve' | 'hollar_borrow'
  | 'hsm_revenue' | 'ice_matched_fee' | 'uniswap_v3_fee' | 'juicer_protocol_fee' | 'network_fee' | 'xcm_execution_fee'
export type RevenueRange = '30d' | '1y' | 'all'

export interface RevenuePoint { t: number; usd: number }
export type StakerPot = 'staking' | 'gigahdx' | 'gigarwd'
export interface StakerPoint { t: number; hdx: number; usd: number }
export interface StakerDistributions {
  range: RevenueRange
  bucketSeconds: number
  series: { pot: StakerPot; points: StakerPoint[] }[]
  totals: { hdx: number; usd: number }
  allTime: { hdx: number; usd: number }
}
export interface RevenueDashboard {
  totals: { day: number; week: number; month: number; allTime: number }
  history: {
    range: RevenueRange
    bucketSeconds: number
    series: { stream: RevenueStream; points: RevenuePoint[] }[]
  }
  breakdown: { stream: RevenueStream; usd: number; share: number }[]
  topAccounts: { account: AccountRef; usd: number }[]
  asOf: string
}

export interface RevenueFlowItem {
  stream: RevenueStream
  block: number
  t: number
  eventIndex: number
  legIndex: number
  account: AccountRef | null
  assetId: number
  usd: number
}
export interface RevenueFlowResponse {
  items: RevenueFlowItem[]
  drips: { key: string; label: string; stream: RevenueStream; usdPerBlock: number }[]
  cursor: string
  head: number
  blockSeconds: number
}

// ---- User Revenue (what users earn; api services/userRevenueRead.ts) ----
// Every figure is booked per CLOSED chain hour: "through" publishedThrough, the
// end of the newest folded hour. A window that is not fully folded is null —
// never a plausible 0. Not additive with Protocol Revenue.
export interface UserRevenueUnmeasured { id: string; label: string; reason: string }
export interface UserRevenueSummary {
  totals: { day: number | null; week: number | null; month: number | null; allTime: number | null }
  publishedThrough: string | null
  firstHour: string | null
  complete: boolean
  unpricedCells: number
  unmeasured: UserRevenueUnmeasured[]
}
export interface UserRevenueStreamSummary {
  stream: string
  label: string
  sign: 'earned' | 'paid' | 'both'
  revisable: boolean
  toggle: boolean
  coverage: string
  earned: number
  paid: number
  net: number
  unpriced: number
}
/** A history bucket: net, and the earned (Σ positive) and paid (Σ negative, ≤ 0) account-day facts it nets. */
export interface UserRevenuePoint { t: number; usd: number; earned: number; paid: number }
export interface UserRevenueDashboard extends UserRevenueSummary {
  range: RevenueRange
  bucketSeconds: number
  /** The account fold's cut: history, breakdown, not-user and rankings are through it; the headline through publishedThrough. */
  accountPublishedThrough: string | null
  /** The account fold's completeness — the sections stand on it; `complete` is the headline's (hourly fold). */
  accountComplete?: boolean
  fromDay: string | null
  history: { series: { stream: string; points: UserRevenuePoint[] }[] }
  breakdown: UserRevenueStreamSummary[]
  /** The breakdown's totals, summed exactly server-side over every user stream and snapped once (absent from an older api). */
  breakdownTotal?: { earned: number; paid: number; net: number }
  notUser: { holderClass: 'protocol' | 'unattributed'; net: number; causes: { via: string; net: number }[] }[]
  topEarners: { account: AccountRef; usd: number }[]
  topPayers: { account: AccountRef; usd: number }[]
}
/** One live earning event in the user river: its USER part only (the pot's user share of the holder-side amount). */
export interface UserRevenueFlowItem {
  stream: string
  /** "<stream label> · <asset>". */
  label: string
  block: number
  t: number
  eventIndex: number
  legIndex: number
  /** The earner the event names (a referral claim's referrer), else null. */
  account: AccountRef | null
  assetId: number
  usd: number
}
export interface UserRevenueFlowResponse {
  /** The newest folded hour: the mean drips' window ends with it. */
  hour: string | null
  /** Revisable streams stream their mean over this many folded hours ending with `hour`. */
  revisableMeanHours?: number
  publishedThrough: string | null
  blockSeconds: number
  head: number
  /** Earnings only: every drip is positive. `live`: accrues every block (lending); `mean`: a revisable stream or legacy staking at its trailing mean. */
  drips: { key: string; stream: string; label: string; assetId: number; usdPerBlock: number; mode?: 'live' | 'mean' }[]
  /** Live earning events after the cursor passed, oldest first (absent from an older api). */
  items?: UserRevenueFlowItem[]
  /** The cursor for the next pull: opaque, passed back as is. */
  cursor?: string
  /** The event streams that stream live as items. */
  liveStreams?: string[]
}
export interface UserRevenueItem { pot: string; potLabel: string; via: string; asset: AssetRef; earned: number; paid: number; net: number; unpriced: number }
export interface UserRevenueStreamRow {
  stream: string
  label: string
  revisable: boolean
  toggle: boolean
  earned: number
  paid: number
  net: number
  unpriced: number
  items: UserRevenueItem[]
  otherCount: number
  otherNet: number
}
export interface UserRevenueChartPoint { t: number; earned: number; paid: number; net: number; streams: { stream: string; net: number }[] }
export interface UserRevenueBreakdown {
  range: RevenueRange
  grain: 'day' | 'week' | 'month'
  fromDay: string | null
  complete: boolean
  asOf: string | null
  totals: { earned: number; paid: number; net: number; unpriced: number }
  streams: UserRevenueStreamRow[]
  points: UserRevenueChartPoint[]
  otherClasses: { holderClass: 'user' | 'protocol' | 'unattributed'; net: number }[]
}

// Full-era weekly holder-structure series (see api hdxService.HdxStructure).
// Treasury, protocol plumbing and Kraken custody are carved out of the user
// class; tranches and HODL bands describe user accounts only.
export interface HdxStructure {
  weeks: string[]
  ownership: {
    treasury: number[]; protocol: number[]; kraken: number[]
    top10: number[]; top11to100: number[]; top101to1000: number[]; rest: number[]
  }
  effectiveHolders: number[]
  hodl: { under3m: number[]; m3to12: number[]; y1to2: number[]; over2y: number[] }
  backfilledAllocationHdx: number
  // Monthly full-era trend series (null before a series starts). See api
  // hdxService.HdxStructure for semantics.
  trends: {
    months: string[]
    stakedClassic: (number | null)[]
    stakedGiga: (number | null)[]
    liquidFloat: (number | null)[]
    realizedPrice: (number | null)[]
    marketPrice: (number | null)[]
    top100Share: (number | null)[]
    krakenHdx: (number | null)[]
    buybackHdx: (number | null)[]
    traders: (number | null)[]
    gov: { quarters: string[]; capital: number[]; voters: number[] }
  }
}

export interface HdxDashboard {
  price: number | null
  change24h: number | null
  // totalHdx: every account's HDX (free + reserved) summed. issuanceHdx: the chain's
  // Balances.TotalIssuance counter at issuanceBlock, which runs below that sum by the
  // native dust paid to the Treasury since runtime 205. Absent from an older api.
  supply: {
    totalHdx: number; protocolHdx: number; userHdx: number; holders: number
    totalRaw?: string; issuanceHdx?: number | null; issuanceRaw?: string | null; issuanceBlock?: number | null
  }
  cohorts: HdxCohort[]   // Whale, Dolphin, Fish, Shrimp (in that order)
  // Vesting figures count only HDX still on schedule; vestedUnclaimedHdx is
  // the already-vested remainder that sits under a stale ormlvest lock.
  locks: { types: HdxLockType[]; totalLockedHdx: number; lockedPctOfUser: number; vestedUnclaimedHdx: number; snapshotAt: string | null }
  unlocks: {
    buckets: HdxUnlockBucket[]                     // 8 weekly then monthly buckets
    laterHdx: { gigahdx: number; vesting: number; vote: number; other: number }
    unlockableNowHdx: number
    nowHdx: { gigahdx: number; vesting: number; vote: number; other: number } // leading "now" column
    activeVoteHdx: number
    stakingAnytimeHdx: number
    gigaPending: {
      count: number; totalHdx: number; nextUnlockTs: string | null
      maturedCount: number; maturedHdx: number
    }
  }
  flows: { daily: HdxDailyFlow[]; dca: { buy: { orders: number; hdxPerDay: number }; sell: { orders: number; hdxPerDay: number } } }
  /** Null while the api is still reading the history (`historyPending`). */
  churn: { weekly: { weekStart: string; newHolders: number; exitedHolders: number }[] } | null
  structure: HdxStructure | null
  historyPending?: boolean
  topMovers: { accumulators: HdxMover[]; distributors: HdxMover[] }
  gigaMarket: GigaMarketReserveStat[] | null
  gigaLiquidations: GigaLiquidations | null
  /** When the api built this payload (it is served from cache): shown as the page's "as of". */
  generatedAt?: string
}

export interface GigaMarketReserveStat { asset: AssetRef; supplied: number; suppliedUsd: number | null; debt: number; debtUsd: number | null; suppliers: number; borrowers: number }
// `currentPrice` is the money market's own valuation of HDX — the price that
// decides liquidation — and `spotPrice` is Omnipool's. They agree in a quiet
// market and separate on a sharp move, because the oracle is smoothed.
export interface GigaLiquidations { currentPrice: number; spotPrice: number; points: { price: number; stHdx: number }[] }

export interface HollarPegPoint { ts: string; close: number }
export interface HollarCollateral {
  asset: AssetRef
  poolId: number
  holdings: string
  holdingsUsd: number | null
  purchaseFeePct: number
  buyBackFeePct: number
  maxBuyPrice: number
  buybackRatePct: number
  maxInHolding: string | null
  lastArbTs: string | null
  lastArbDirection: 'in' | 'out' | null
}
// One collateral's balance in the HSM, daily since launch — null on days the
// aToken reconstruction cannot reach (before its anchor snapshot).
export interface HollarReserveSeries { asset: AssetRef; values: (number | null)[] }
export interface HollarArbDay { date: string; hollarIn: number; hollarOut: number }
export interface HollarTradeDay { date: string; bought: number; sold: number }
export interface HollarPool {
  poolId: number
  tvlUsd: number | null
  hollar: { amount: number; usd: number | null }
  // One entry per non-HOLLAR asset in the pool — most pools have exactly one
  // partner, but N-asset pools exist (e.g. pool 105 = HOLLAR/USDC/USDT).
  partners: { asset: AssetRef; amount: number; usd: number | null }[]
  hollarSharePct: number | null
}
// Full-era HOLLAR trend series (see api hollarService.HollarTrends).
export interface HollarTrends {
  weeks: string[]
  composition: { stableswap: number[]; omnipool: number[]; protocol: number[]; bridged: number[]; wallets: number[] }
  holders: (number | null)[]
  peg: { close: (number | null)[]; low: (number | null)[]; high: (number | null)[] }
  debt: (number | null)[]
  borrowers: (number | null)[]
  // Total supply by minter: money-market facilitators (borrowed principal still
  // outstanding) and every other facilitator, itself split into the HSM, the
  // Treasury and the rest. Borrowed + other sums to supply. Optional: absent from
  // a dashboard cached before it existed.
  supplyByMinter?: {
    borrowed: (number | null)[]; other: (number | null)[]
    hsm?: (number | null)[]; treasury?: (number | null)[]; rest?: (number | null)[]
  }
  revenueCumUsd: (number | null)[]
  depth: { stableswap: (number | null)[]; omnipool: (number | null)[] }
  months: string[]
  stableSharePct: (number | null)[]
  pegStats: { uptime50Pct: number; uptime25Pct: number; maxAbsDevBps: number } | null
  rates: { label: string; pct: number; prevPct: number | null; since: string }[]
}

// One chart-zoom window of a dashboard trend chart (api chartWindow.ts):
// the window's buckets on the ladder grain it resolved to, every series on them.
export interface ChartWindowPayload {
  stepSec: number
  buckets: string[]
  series: Record<string, (number | null)[]>
}
export type HdxWindowChart =
  | 'ownership' | 'loyalty' | 'staked' | 'float' | 'priceCost' | 'buyback' | 'top100' | 'kraken' | 'flows' | 'churn'
export type HollarWindowChart =
  | 'peg' | 'supply' | 'holders' | 'hsmReserves' | 'supplyByMinter' | 'borrowers' | 'revenue' | 'share' | 'depth' | 'hsmArbitrage' | 'hsmTrades'

export interface HollarDashboard {
  price: number | null
  change24h: number | null
  pegDeviationBps: number | null
  peg: { hourly: HollarPegPoint[]; within25bpsPct: number | null; maxDevBps: number | null; min30d: number | null; max30d: number | null }
  supply: { total: number; holders: number; inStablepools: number; inOmnipool: number; other: number }
  hsm: {
    totalHoldingsUsd: number
    collaterals: HollarCollateral[]
    reserveHistory: { days: string[]; series: HollarReserveSeries[] }
    arbitrageDaily: HollarArbDay[]
    tradesDaily: HollarTradeDay[]
    lastArb: { ts: string; direction: 'in' | 'out'; asset: AssetRef; hollarAmount: number } | null
  }
  pools: HollarPool[]
  /** The pools' TVL as one total, a leg that is another listed pool's share subtracted (the Liquidity page's nesting rule). */
  stablepoolTvlUsd?: number
  trends: HollarTrends
  /** When the api built this payload (it is served from cache): shown as the page's "as of". */
  generatedAt?: string
}

// The ICE intent venue (runtime 443), served at /intents: status, open orders,
// fills, execution quality, the matched-volume fee and the DCA→intent migration
// (api iceService).
// One `ICE.SolverRouting` override: a venue governance included in or excluded from
// the solver's routing. `assets` holds one tuple per target (a pair for a wrap or an
// XYK pool, a single asset for an Omnipool asset or a stableswap pool's share).
export interface IceRoutingEntry { kind: string; assets: AssetRef[][]; contracts: string[]; state: 'Included' | 'Excluded'; block: number }
export interface IceBp { p10: number | null; p50: number | null; p90: number | null }
export interface IceOpenOrders { total: number; limit: number; dca: number; byAsset: { asset: AssetRef; reserved: string; reservedUsd: number | null; orders: number }[] }
export interface IceDashboard {
  status: { solverMode: 'V4' | 'Passthrough' | 'Disabled'; protocolFeePpm: number; dcaMigrationEnabled: boolean; dcaRetiredAtBlock?: number | null; uniswapV3: { factory: string; swapRouter: string; quoter: string } | null; asOfBlock: number; routing: IceRoutingEntry[] }
  allTime: { intents: number; limit: number; dca: number; owners: number }
  openOrders: IceOpenOrders
  fillsPerDay: { day: string; fills: number; solutions: number; usd: number; matchedUsd: number; routedUsd: number }[]
  // Owners with a fill in the window, and the fills left out of every USD figure.
  traders: number
  unpricedFills: number
  topTraders: { account: AccountRef; fills: number; usd: number }[]
  // Price vs limit over every limit-order fill, then split: market-style fills (within
  // two blocks of placement — the app's swaps, whose limit is the quote less its
  // slippage allowance) and fills of orders that rested.
  quality: {
    medianTimeToFillSec: number | null; medianBlocksToFill: number | null; partialShare: number | null; cancelRate: number | null; expiryRate: number | null
    priceVsLimitBp: IceBp
    priceVsLimitBpImmediate: IceBp & { fills: number }
    priceVsLimitBpResting: IceBp & { fills: number }
  }
  feeRevenue: { perDay: { day: string; usd: number }[]; potHoldings: { asset: AssetRef; amount: string; valueUsd: number | null }[] }
  migration: { migrated: number; cancelled: number; byReason: { reason: string; count: number }[]; remainingSchedules: number; perDay: { day: string; migrated: number; cancelled: number }[] }
  topPairs: { assetIn: AssetRef; assetOut: AssetRef; fills: number; usd: number }[]
  generatedAt: string
}
// The open book, live (/explorer/intents/open): the per-asset reserves beside every
// resting limit order and running DCA intent, each list cut to its first 200 by value.
export interface IceOpenIntents {
  summary: IceOpenOrders
  limitOrders: OpenLimitOrder[]; limitOrdersTotal: number
  dcaIntents: ActiveDca[]; dcaIntentsTotal: number
  generatedAt: string
}

export interface TagDetail {
  // As AddressDetail.activityMark, over the tag's members (system tags only).
  activityMark?: number
  tagId: string
  name: string
  color: string
  note: string
  icon: string
  members: AccountRef[]
  // A list tag's addresses on other chains: listed, never part of a figure.
  foreignMembers?: AccountRef[]
  balances: AddressBalance[]
  // Up to 4 largest combined holdings (see AddressDetail.topAssets).
  topAssets: { asset: AssetRef; valueUsd: number }[]
  portfolioUsd: number
  // See AddressDetail.portfolioExHdxUsd — the tag-wide twin over its member set.
  portfolioExHdxUsd?: number
  tradingVolumeUsd?: number
  liquidationVolumeUsd?: number
  revenueUsd?: number
  userRevenueUsd?: number | null
  moneyMarket: MoneyMarketPosition[]
  // The same positions unaggregated, one entry per member holding one: the header
  // summarises the tag, the Positions tab lists the accounts.
  moneyMarketByAccount?: AccountMoneyMarket[]
  liquidityPositions?: LpPosition[]
  activeDcas?: ActiveDca[]
  openLimitOrders?: OpenLimitOrder[]
  portfolioSeries: number[]
  portfolioSeriesExHdx?: number[]
  portfolioDates?: string[]
  portfolioBlocks?: number[]
  balanceHistory: AssetBalanceHistory[]
  // See AddressDetail.farmRewards / moneyMarketRewards — summed over the member set.
  farmRewards?: FarmRewardsSummary
  moneyMarketRewards?: MoneyMarketRewardsSummary
}

// One leg of a DCA schedule's route. Only Stableswap names a specific pool; the
// other venues are a single pool each.
export interface DcaRouteHop { pool: string; poolId: number | null; feeTier?: number; poolAddress?: string; assetIn: AssetRef; assetOut: AssetRef }

// A DCA's average price in dollars (api achievedUsdPrice.ts): every trade valued at the
// hourly close when it happened. perOutUsd is dollars spent per 1 asset_out received,
// perInUsd dollars received per 1 asset_in sold, both over the hours where both legs
// have a price; pricedShare is how much of the traded asset_in those hours hold.
export interface AchievedUsd { perOutUsd: number | null; perInUsd: number | null; spentUsd: number; receivedUsd: number; pricedShare: number }
export interface DcaScheduleDetail {
  scheduleId: number
  who: AccountRef | null
  createdAt: { blockHeight: number; timestamp: string; extrinsicIndex: number | null }
  assetIn: AssetRef
  assetOut: AssetRef
  // 'Sell' | 'Buy' ('' for pre-router schedules). amountPer follows it: the
  // sold (in) amount for Sell orders, the bought (out) amount for Buy orders.
  direction: string
  amountPer: string
  totalAmount: string
  // What one trade and the whole budget are worth — at today's price while the
  // schedule is live, at the price of the day it stopped once it has finished
  // (the era its own executions traded in).
  amountPerUsd: number | null
  budgetUsd: number | null
  usdBasis: 'current' | 'ended'
  period: number
  // Seconds actually observed between this schedule's trades (median of its most
  // recent gaps), null before it has run twice. See ActiveDca.periodSeconds.
  periodSeconds: number | null
  // Null means the schedule set none (the runtime default applies) or that it was
  // submitted through an EVM permit whose inner call is not indexed — neither is a
  // real zero, so both render as unknown rather than "0 retries".
  maxRetries: number | null
  // Per-execution slippage tolerance against the oracle price, as a Permill
  // (30000 = 3%). Same Option caveat as maxRetries.
  slippagePermill: number | null
  // The order's own absolute price bound, fixed for its whole life: a Sell floors
  // what each trade receives, a Buy caps what each trade pays. Only the one the
  // direction defines is ever set.
  minAmountOut: string | null
  maxAmountIn: string | null
  // The path each execution trades through. An EMPTY array is a real answer: the
  // order named no path, so the router picks one per execution. Null = unknown.
  route: DcaRouteHop[] | null
  // Highest block the pallet has planned an execution for — the anchor for the
  // next-execution countdown and the budget's remaining runway.
  nextExecutionBlock: number | null
  // Owner's spendable balance of the sold asset, on live open-ended schedules
  // only: what dates an order that has no budget to exhaust.
  fundingBalance: string | null
  // This order's slice of it and the pool it shares (the Orders tab's own row).
  fundingShare?: string | null
  fundingPool?: DcaFundingPool | null
  status: 'active' | 'completed' | 'terminated' | 'cancelled' | 'migrated' | 'migration-cancelled'
  statusAt: string | null
  // Named termination reason for error terminations (e.g. "token frozen").
  statusReason: string | null
  // Runtime 443 moved live schedules onto ICE intents. A migrated schedule names the
  // intent that took its place; one the runtime could not migrate names why, and what
  // it refunded (raw units of the sold asset).
  migratedToIntentId?: string | null
  migrationReason?: string | null
  migrationRefunded?: string | null
  executions: { count: number; failed: number; attempts: number; totalIn: string; totalOut: string }
  rows: ActivityRow[]
  achievedUsd?: AchievedUsd | null
}

// A single DCA execution attempt (one row on the schedule page), addressed by
// its execution event. Executed attempts carry both legs and a price; failed
// attempts carry only the schedule's fixed per-trade leg (the sold amount for
// Sell orders, the bought amount for Buy orders) and a decoded failure reason.
export interface DcaExecutionDetail {
  scheduleId: number
  status: 'executed' | 'failed'
  who: AccountRef | null
  blockHeight: number
  timestamp: string
  eventIndex: number
  extrinsicIndex: number | null
  assetIn: AssetRef
  assetOut: AssetRef
  amountIn: string | null
  amountOut: string | null
  valueUsd: number | null
  executionPrice: number | null
  period: number
  failureReason: FailureReason | null
  revenue?: ActivityRevenue
}

export interface ReferendumVoter {
  account: AccountRef | null
  kind: 'Standard' | 'Split' | 'SplitAbstain'
  side: 'Aye' | 'Nay' | 'Split' | 'SplitAbstain'
  conviction: string | null
  convictionIndex: number | null
  balance: string
  ayeBalance: string
  nayBalance: string
  abstainBalance: string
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

// The chain's own tally with the provenance that says whether it still holds. `final`
// marks a concluding event's tally — the referendum's last word. A running referendum
// only ever published a Referenda.DecisionStarted snapshot, taken as the decision
// period opened and left behind by every vote since; the live tally sits in chain
// storage, which is not indexed. See selectTally.
export interface OnChainTally extends ReferendumTally {
  final: boolean
  blockHeight: number
  timestamp: string
}

export interface ReferendumDetail {
  pallet: 'opengov' | 'democracy'
  index: number
  title: string | null
  proposer: AccountRef | null
  track: number | null
  proposalHash: string | null
  proposalCall: { pallet: string; callName: string; args: unknown; encoded: string | null; byteLength: number; decodeError: string | null } | null
  status: string
  // How the approved call's enactment went (OpenGov only, null until it runs).
  enactment: 'ok' | 'failed' | 'unavailable' | null
  submittedAt: { blockHeight: number; extrinsicIndex: number | null; timestamp: string } | null
  concludedAt: { blockHeight: number; extrinsicIndex: number | null; timestamp: string } | null
  asset: AssetRef
  onChainTally: OnChainTally | null
  directTally: {
    ayes: string; nays: string; rawAyes: string; rawNays: string; support: string
    ayeVoters: number; nayVoters: number; splitVoters: number; voters: number
  }
  indirectTally: ReferendumTally | null
  voters: ReferendumVoter[]
  votesShown: number
  votesTotal: number
  timeline: ReferendumTimelineEntry[]
  /** The scheduled-execution rows stop short of the full chain — the page says so. */
  timelineTruncated?: boolean
  trackInfo: ReferendumTrackRef | null
  liveTally: LiveReferendumTally | null
  progress: ReferendumProgress | null
  /** The forum record (description post and thread); null until the forum store has loaded. */
  forum?: import('./governanceTypes').SubjectForumRef | null
  /** Its submission and decision deposits (OpenGov; absent from older api versions). */
  deposits?: import('./governanceTypes').ReferendumDeposits | null
}

export interface ReferendumTimelineEntry {
  event: string
  blockHeight: number
  extrinsicIndex: number | null
  timestamp: string
  // Enactment entries only, and only when the event said which it was. Absent on an
  // enactment whose result could not be read, which reads as neither success nor failure.
  outcome?: 'ok' | 'failed' | 'unavailable'
  // Only on the executions the enactment SCHEDULED rather than performed. An approved call
  // often just files more work — referendum 405 enacted at 14,672,011 by filing one task for
  // 14,672,012, which is where its activity is — so each filed task gets its own row at the
  // block that ran it. `depth` is 1 for a task the enactment filed itself, 2 for one that task
  // filed, and so on. A row that has not run carries the block it is DUE in and no timestamp.
  scheduled?: { depth: number; state: 'ran' | 'pending' | 'cancelled' | 'dropped' }
}

export interface ReferendumTrackRef {
  id: number
  name: string
  // Parachain block counts from the runtime constant; turn into durations with
  // the nominal slot time (blockSeconds), never a hardcoded pace.
  preparePeriod: number
  decisionPeriod: number
  confirmPeriod: number
  minEnactmentPeriod: number
  decisionDeposit: string
}

// The pallet's CURRENT tally from chain storage — the running-referendum figure
// the lifecycle events cannot carry. Conviction-weighted, delegation included.
export interface LiveReferendumTally {
  ayes: string
  nays: string
  support: string
  electorate: string | null
}

export interface ReferendumGauge {
  currentPerbill: number | null
  thresholdPerbill: number
  passing: boolean | null
  source: 'chain' | 'attributed' | null
}

export interface ReferendumProgress {
  phase: 'preparing' | 'deciding' | 'confirming'
  decisionDepositPlaced: boolean
  submittedBlock: number
  decisionStartBlock: number | null
  decisionEndBlock: number | null
  confirmStartBlock: number | null
  confirmEndBlock: number | null
  earliestDecisionBlock: number | null
  timeoutBlock: number | null
  approval: ReferendumGauge | null
  support: ReferendumGauge | null
  // OpenGov's bars decay, so trailing them today is normal: 'on-track' clears
  // them by confirmableAtBlock if the tally holds; 'short' cannot clear them by
  // the period end without new votes.
  projection: { state: 'passing' | 'on-track' | 'short'; confirmableAtBlock: number | null } | null
}

// A user-authored tag list: a named, ownable collection of tags an account
// created to organize other accounts (mirrors the built-in Tag directory, but
// user-owned and optionally shared). `isPersonal` marks the one list every
// account gets automatically and cannot delete or leave.
export interface ListSummaryRef {
  listId: string
  name: string
  note: string
  visibility: 'private' | 'public'
  isPersonal: boolean
  owner: AccountRef
  tagCount: number
  accountCount: number
  subscriberCount: number
}

export interface ListTagDetail {
  tagId: string
  name: string
  color: string
  // The RAW stored icon — '' when unset. This is what an edit form must seed
  // from and resubmit; `checkIcon` server-side rejects anything URL-shaped,
  // so seeding an edit from `displayIcon` (which can be a profile-avatar URL
  // once the first-member fallback engages) would 422 a plain rename.
  icon: string
  // The DISPLAY icon — `icon` if set, else derived from the first member
  // (see tagDisplayIcon server-side). Every display surface (this page's own
  // header/pill, tag-map pills elsewhere) uses this, never `icon` directly.
  displayIcon: string
  note: string
  members: AccountRef[]
}

export interface ListDetailResponse extends ListSummaryRef {
  tags: ListTagDetail[]
  // Present only when the viewer is authenticated and not the owner — whether
  // they already subscribe to this (public) list.
  subscribed?: boolean
  // Owner-only (Subscribers tab): every account with a live invite or an
  // active subscription. Absent for every other viewer, including the
  // anonymous public detail — never an empty array standing in for "no
  // access", so the tab can tell "no subscribers yet" apart from "not yours
  // to see".
  shares?: { account: AccountRef; status: 'invited' | 'active' }[]
}

// The viewer's tag-map projection: every list's tags reduced to member
// addresses, for local pill resolution without a round trip per tag. The
// 'system' entry stands for the built-in Tag directory (no list owns it).
export interface TagMapList {
  listId: string
  name: string
  tags: { tagId: string; name: string; color: string; icon: string; members: string[] }[]
}
export interface TagMapResponse { lists: TagMapList[] }

export interface MeResponse {
  account: AccountRef
  // Cosmetic client-side guard for the Data-API admin surface (shows the menu
  // entry / page); the server 404s non-admins on every admin route regardless.
  // Optional so a response from an older API build still parses.
  apiAdmin?: boolean
  profile: ProfileRef | null
  lists: ListSummaryRef[]
  subscriptions: ListSummaryRef[]
  invites: ListSummaryRef[]
  order: string[]
}

// ── Data API tokens (hydration-data host; control plane on the explorer api) ──
export interface ApiTokenInfo {
  id: string           // the token hash — the revocation handle, never the secret
  label: string
  tokenPrefix: string  // first 12 chars of the raw token, for recognition
  createdAt: string    // 'YYYY-MM-DD HH:MM:SS' (UTC)
  lastUsedAt: string | null
}
// The raw `hdd_…` secret rides ONLY on the create response and is shown once.
export interface CreatedApiToken extends ApiTokenInfo { token: string }
export interface ApiTokensResponse { tokens: ApiTokenInfo[]; maxTokens: number; docsUrl: string }

export interface ApiLimits { perMinute: number; perDay: number; override: boolean; note: string }
export interface ApiUserUsage {
  requests24h: number
  rejected24h: number
  requests7d: number
  requests30d: number
  lastActiveHour: string | null
}
export interface ApiUserRow {
  account: AccountRef
  tokenCount: number
  labels: string[]
  lastUsedAt: string | null
  limits: ApiLimits
  usage: ApiUserUsage
}
export interface ApiUsersResponse { defaults: { perMinute: number; perDay: number }; users: ApiUserRow[] }

export interface LoginChallengeResponse { nonce: string; message: string }
export interface LoginResponse { token: string; me: MeResponse }

// QR device-link handoff: `code` goes into the QR only, `linkId` is the handle
// the issuing device polls with (never the code itself).
export interface DeviceLinkResponse { code: string; linkId: string; expiresAt: string }
export type DeviceLinkStatus = 'pending' | 'claimed' | 'expired'
// One live session on the devices list; `id` is the server-side token hash —
// the handle revocation takes — never a usable token.
export interface DeviceSession { id: string; label: string; createdVia: string; createdAt: string; lastSeen: string; current: boolean }

// Notifications. The kind union mirrors NOTIFICATION_KINDS in
// api/src/notifications/notificationRules.ts; the constants and per-kind
// parameter shapes live in src/notificationKinds.ts, which is the UI's copy of
// that registry (a rule's parameter set exists in exactly one place per side).
export type NotificationKind =
  | 'account-activity' | 'large-trade' | 'large-transfer' | 'price' | 'health-factor'
  | 'referendum' | 'tc-motion' | 'safety' | 'extrinsic' | 'event'
  | 'protocol-revenue' | 'liquidation' | 'mm-cap' | 'block'
  | 'forum-reply' | 'forum-mention' | 'forum-thread' | 'forum-all'
  | 'gov-unvoted' | 'gov-unlockable'
// One isolated money market a health-factor or cap rule can name, as the
// deployment configures it. The overview ships the list; the forms offer it.
export interface NotificationMarket { key: string; label: string; role: 'primary' | 'supplemental' }
// A channel is described by what is safe to show: a web-push channel by its
// endpoint's HOST (never the endpoint or its keys), a Telegram channel by its
// @username (never the chat id). The server never sends the credential itself.
export interface NotificationChannel {
  id: string
  kind: 'webpush' | 'telegram'
  label: string
  verified: boolean
  endpointHost?: string
  username?: string
}
// What an account-activity rule watches: one address, a system tag, or one of
// the viewer's own list tags. A tag target follows its membership, so the rule
// stores the tag's identity rather than the addresses it held when it was made.
// The legacy `{ address }` parameter shape is still accepted by the server and
// still readable here (see readTarget in notificationKinds.ts).
export type NotificationTarget =
  | { kind: 'address'; address: string }
  | { kind: 'tag'; tagId: string }
  | { kind: 'list-tag'; listId: string; tagId: string }

// `channels: []` means every channel — the same "empty is all" rule the store
// uses, so a rule keeps working when a new channel is linked later.
export interface NotificationRule {
  id: string
  kind: NotificationKind
  kindLabel: string
  name: string
  summary: string
  params: Record<string, unknown>
  channels: string[]
  muted: boolean
  cooldownS: number
  // Display-only echo of a tag target, resolved server-side: the rules table
  // renders a tag pill from these rather than re-resolving a tag id the viewer
  // may not even have loaded. Absent for an address target.
  targetLabel?: string
  targetMemberCount?: number
  targetIcon?: string
  targetColor?: string
  // An address target has no tag to name, so the server resolves the account
  // itself — the same ref every other surface draws an account from.
  targetAccount?: AccountRef | null
  // Set by POST /rules when an equivalent rule already existed: the create is
  // idempotent, so a double click (or a second surface subscribing to the same
  // thing) gets the rule back instead of a duplicate.
  existing?: boolean
}
export interface NotificationInboxRow {
  id: string
  ruleId: string
  kind: string
  kindLabel: string
  title: string
  body: string
  url: string
  blockHeight: number
  read: boolean
  createdAt: string
}
// `vapidPublicKey`/`telegramBot` are '' when that channel is unconfigured on
// this deployment — the page says so rather than offering a dead button.
export interface NotificationsOverview {
  channels: NotificationChannel[]
  rules: NotificationRule[]
  unread: number
  vapidPublicKey: string
  telegramBot: string
  // Absent on a server that predates market-scoped rules.
  markets?: NotificationMarket[]
}
export interface NotificationInboxPage { rows: NotificationInboxRow[]; unread: number; total: number }
// `/explorer/filter-names` — the pallet.call and pallet.Event names present in the
// indexed data, so a name field can offer them instead of asking to be told one.
// Suggestions only: a name not in the list is still a valid filter and a valid
// alert (the server matches names case-insensitively and partially).
export interface FilterNames { calls: string[]; events: string[] }
// The Telegram link handoff: `url` is the bot deep link carrying `code`; the
// panel polls by `linkId`, so the code never travels in a request URL.
export interface NotificationTelegramLink { code: string; linkId: string; url: string; expiresAt: string }
export type NotificationLinkStatus = 'pending' | 'claimed' | 'expired'
// What a create/update request carries. `params` is the kind's own object (see
// notificationKinds.ts); the server re-validates it and answers 422 by name.
export interface NotificationRuleInput {
  kind: NotificationKind
  params: Record<string, unknown>
  name?: string
  channels?: string[]
  cooldownS?: number
}
export interface NotificationRulePatch {
  muted?: boolean
  name?: string
  params?: Record<string, unknown>
  channels?: string[]
  cooldownS?: number
}
export interface WebPushSubscriptionInput { endpoint: string; keys: { p256dh: string; auth: string } }

// Security page — circuit breakers, freezes and the origins that can lift them.
// Raw integer amounts stay strings (asset decimals live on the AssetRef); the
// global withdraw limit arrives pre-scaled to HDX because its reference currency
// is fixed by the runtime.
// Every sink live today is a sibling parachain's sovereign account, so `chain`
// names the chain the funds are leaving for.
export interface SecurityEgressSink { account: AccountRef; chain: string | null }
export interface SecurityWithdrawLimit {
  configured: boolean
  limit: number | null
  used: number | null
  /** The limit and the used part at HDX's current USD price; null without one. */
  limitUsd?: number | null
  usedUsd?: number | null
  usagePct: number | null
  windowMs: number | null
  lastCreditedMs: number | null
  lockdownUntilMs: number | null
  armedAt: { blockHeight: number; blockTimestamp: string } | null
  everTripped: boolean
  egressAccounts: SecurityEgressSink[]
  // The asset-category overrides only. Every registry external/ERC-20 asset is
  // accounted too, without an override, so `externalAssetCount` is what
  // governance has added rather than the size of the accounted set.
  localAssets: AssetRef[]
  externalAssetCount: number
}

// `unarmed` = no lockdown row yet (the asset's first mint sets the baseline);
// `expired` = the 24h window elapsed and the next mint re-baselines it.
export type SecurityFuseStatus = 'locked' | 'frozen' | 'expired' | 'active' | 'unarmed'
export interface SecurityFuse {
  asset: AssetRef
  status: SecurityFuseStatus
  limit: string
  used: string
  headroom: string
  usagePct: number
  untilBlock: number | null
  periodEndBlock: number | null
  category: 'local' | 'external' | null
  lockdownCount: number
  // Today's dollar meaning of the allowance and of what this period minted —
  // the token amounts alone hide that a WETH fuse and a PINK fuse differ by
  // six orders of magnitude. Null when the asset has no price.
  limitUsd: number | null
  usedUsd: number | null
}

export interface SecurityLockdown {
  asset: AssetRef
  blockHeight: number
  blockTimestamp: string
  untilBlock: number
  liftedAtBlock: number | null
  liftedAtTimestamp: string | null
  liftedEarly: boolean | null
  extrinsicIndex: number | null
}

export interface SecurityPerBlockRow {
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

export interface SecurityTrip {
  blockHeight: number
  blockTimestamp: string
  extrinsicId: string
  callName: string
  errorName: string
  account: AccountRef | null
}

export interface SecurityPausedCall {
  pallet: string
  call: string
  pausedAtBlock: number | null
  pausedAtTimestamp: string | null
  extrinsicIndex: number | null
  orphaned: boolean
}

export interface SecurityTradability { asset: AssetRef; poolId: number | null; bits: number; flags: string[] }

export interface SecuritySafetyEvent {
  kind: string
  label: string
  detail: string
  blockHeight: number
  blockTimestamp: string
  extrinsicIndex: number | null
  asset: AssetRef | null
}

// Solvency of one lending market. The primary and supplemental markets are
// isolated, so their debts and health factors are never blended.
export interface SecurityMarketSolvency {
  key: string
  label: string
  role: 'primary' | 'supplemental'
  borrowers: number
  debtUsd: number
  collateralUsd: number
  // Under water: collateral no longer covers the debt at the liquidation
  // threshold, so anyone may close the position for a fee — transient by design.
  underwaterCount: number
  underwaterDebtUsd: number
  underwaterCollateralUsd: number
  // Bad debt: the part no liquidation can recover, Σ max(0, debt − collateral).
  badDebtCount: number
  badDebtUsd: number
  // Under water but still fully covered — a liquidator profits, so it should clear.
  liquidatableCount: number
  liquidatableDebtUsd: number
  // Within 5% of the liquidation threshold, excluding positions whose proximity is
  // structural: e-mode loops and isolation-mode collateral. Null when chain state
  // is unavailable, since both flags are only readable from the pool contract.
  nearLiquidationCount: number | null
  nearLiquidationDebtUsd: number | null
}

export interface SecurityLiquidation {
  blockHeight: number
  blockTimestamp: string
  extrinsicIndex: number | null
  borrower: AccountRef
  collateral: AssetRef
  debt: AssetRef
}

// A real liquidity event beside the per-block allowance the circuit breaker
// measures it against. The share can exceed 100%: the allowance is computed from
// today's reserve, not the reserve at that block.
export interface SecurityLiquidityMove {
  asset: AssetRef
  kind: 'add' | 'remove'
  amount: string
  blockHeight: number
  blockTimestamp: string
  extrinsicIndex: number | null
  allowance: string | null
  shareOfAllowancePct: number | null
}

/** `/explorer/security/committee`: the Technical Committee without the rest of the dashboard. */
export interface TechCommitteeView {
  techCommittee: { members: AccountRef[]; size: number; majority: number; superMajority: number }
  memberSetAtBlock: number | null
}

export interface SecurityDashboard {
  head: { blockHeight: number; blockTimestamp: string }
  chainAsOf: string | null
  chainBlock: number | null
  withdraw: SecurityWithdrawLimit
  fuses: {
    periodBlocks: number
    rows: SecurityFuse[]
    lockedCount: number
    frozenCount: number
    lockdownTotal: number
    releaseTotal: number
    lockdowns: SecurityLockdown[]
  }
  perBlock: {
    defaultTradePct: number
    // Null when the runtime's default disables that direction's limit.
    defaultAddPct: number | null
    defaultRemovePct: number | null
    rows: SecurityPerBlockRow[]
    peakWindowDays: number
  }
  trips: {
    total: number
    enforcementTotal: number
    directTotal: number
    nestedTotal: number
    byError: { name: string; count: number; enforcement: boolean }[]
    byYear: { year: number; count: number }[]
    recent: SecurityTrip[]
  }
  freezes: {
    paused: SecurityPausedCall[]
    hubTradability: string[]
    omnipool: SecurityTradability[]
    omnipoolAssetCount: number
    delisted: SecurityTradability[]
    stableswap: SecurityTradability[]
  }
  risk: {
    windowDays: number
    markets: SecurityMarketSolvency[]
    liquidations: { day: number; week: number; month: number; total: number; lastTimestamp: string | null; recent: SecurityLiquidation[] }
    largestMoves: SecurityLiquidityMove[]
  }
  runtime: { specVersion: number; upgrades: number; lastUpgrade: { blockHeight: number; blockTimestamp: string } | null }
  timeline: SecuritySafetyEvent[]
  guardians: {
    techCommittee: TechCommitteeView['techCommittee']
    memberSetAtBlock: number | null
    outstandingWhitelisted: { callHash: string; blockHeight: number; blockTimestamp: string }[]
  }
  // Null until the backing snapshot has run once; the overview card renders the
  // slot either way rather than disappearing.
  wormhole: WormholeSummary | null
}

// ---- Wormhole NTT backing (Security → Wormhole) ----
//
// Every Wormhole asset is locked in custody on its origin chain and minted on
// Hydration. The two must agree once every transfer that has not landed is
// counted — those still in flight, and those the origin chain's rate limiter is
// holding in its release queue:
//   locked = issuance + inflightIn + inflightOut + queued + residual
// A positive residual is custody the chain does not owe — benign, and the state
// the seeded migration left behind. A negative residual means supply exceeds
// its backing, which is what this surface exists to catch.
//
// Raw integer amounts stay strings at the row's own `decimals`. A null is a
// value that could not be read, never a zero.
export type WormholeStatus = 'ok' | 'surplus' | 'attention' | 'deficit' | 'unverified' | 'unconfigured'

export interface WormholeSummary {
  assets: number
  lockedUsd: number | null
  issuanceUsd: number | null
  // Null when Wormholescan is not configured, so in-flight is unchecked rather
  // than known to be empty.
  inflightCount: number | null
  inflightUsd: number | null
  // Transfers the origin chain's own inbound rate limiter is holding back:
  // burned here, redeemed there, not yet released from custody.
  queuedCount: number | null
  queuedUsd: number | null
  worstStatus: WormholeStatus
  // Total absolute USD of the negative residuals, 0 when every asset is covered.
  deficitUsd: number | null
  surplusUsd: number | null
  asOf: string | null
  // The snapshot's indexed head was over a minute behind wall clock, so any
  // shortfall row is held at 'unverified' until indexing catches up. Optional
  // only so an API from before the field reads as "not behind".
  indexBehind?: boolean
  // Custodies across every asset (Hydration's own included) and how many of
  // them read `attention` on their payout check. Optional for older APIs.
  lockboxCount?: number
  lockboxAttention?: number
}

export interface WormholeAssetRow {
  assetId: string
  symbol: string
  decimals: number
  originChainId: number
  originChainName: string
  // Canonical display form for the origin chain: 0x… on EVM and Sui, base58 on Solana.
  originToken: string | null
  manager: string
  mode: 'burning' | 'locking' | null
  pausedLocal: boolean | null
  pausedOrigin: boolean | null
  peer: string | null
  issuance: string | null
  // Gap-closing mints parked at 0x…dEaD: counted by issuance but permanently
  // out of circulation, so they need no custody and leave the equation.
  burned: string | null
  locked: string | null
  inflightIn: string | null
  inflightOut: string | null
  inflightCount: number | null
  // Held at the origin rate limiter. Null when custody could not be read, or
  // when the origin chain's family has no queue reader (Sui) — those keep
  // degrading to visible surplus, never to a hidden shortfall.
  queued: string | null
  queuedCount: number | null
  residual: string | null
  // The four NTT rate limiters this asset passes through, or null when the
  // origin chain is unconfigured/unread. Every leg is the same instrument: a
  // bucket that refills linearly over `durationSec`, and a transfer larger than
  // what is left is not rejected — it is held for one whole window.
  limits: WormholeLimits | null
  // All-time NTT flows, and the part of supply they do not explain — the legacy
  // pre-NTT remainder, which should hold constant per asset.
  flows: { mintedIn: string; burnedOut: string; nonNtt: string | null }
  issuanceUsd: number | null
  lockedUsd: number | null
  residualUsd: number | null
  status: WormholeStatus
  statusDetail: string
  transfers14d: { out: number; in: number }
  // ── multi-peer model ──
  // `origin*`/`peer`/`limits` above are the PRIMARY origin (the registry's
  // `wh` location, or derived from the peers). `locked` is the SUM over every
  // lockbox and `issuance` the SUM over every spoke; each chain is one entry of
  // `peers`. Optional so an API from before the model renders as one origin.
  hydrationRole?: 'lockbox' | 'spoke' | null
  hydrationLocked?: string | null
  hydrationToken?: string | null
  peers?: WormholePeerRow[]
  lockboxCount?: number
}

export type WormholeChainLayer = 'l1' | 'l2' | 'other'

export interface WormholeTokenRef {
  address: string
  name: string | null
  symbol: string | null
  decimals: number | null
}

// The four limiter legs between Hydration and ONE peer chain: the peer
// manager's own two, and Hydration's inbound leg for that chain plus its
// outbound leg (one limit for every destination).
export interface WormholePeerLimits {
  peerOut: WormholeFuse | null
  peerIn: WormholeFuse | null
  hydrationIn: WormholeFuse | null
  hydrationOut: WormholeFuse | null
}

export type WormholeChangeOrigin =
  | { kind: 'technical-committee'; proposalHash: string; motionIndex: number | null }
  | { kind: 'account'; account: string }
  | { kind: 'scheduled' }
  | { kind: 'unknown' }

// One chain an asset's Hydration manager has a peer on. A `lockbox` holds the
// real token in custody; a `spoke` mints a representation of it. Amounts are
// raw integers at the ASSET's decimals.
export interface WormholePeerRow {
  chainId: number
  chainName: string
  family: 'evm' | 'solana' | 'sui'
  layer: WormholeChainLayer | null
  riskNote: string | null
  primary: boolean
  manager: string
  mode: 'locking' | 'burning' | null
  role: 'lockbox' | 'spoke' | null
  token: WormholeTokenRef | null
  balance: string | null
  balanceUsd: number | null
  burned: string | null
  paused: boolean | null
  configured: boolean
  fresh: boolean
  asOf: string | null
  limits: WormholePeerLimits | null
  inflightIn: string | null
  inflightOut: string | null
  inflightCount: number | null
  queued: string | null
  queuedHydration: string | null
  flows: { received: string | null; sent: string; net: string | null; transfersIn: number; transfersOut: number }
  payout: { capacity: string | null; potential: string | null; coversPotential: boolean | null; baseline: string | null } | null
  status: 'ok' | 'attention' | 'unverified' | 'unconfigured'
  statusDetail: string
  evidence: 'confirmed' | 'index-only' | 'live-only' | 'mismatch' | null
  since: { blockHeight: number; timestamp: string; extrinsicIndex: number | null; origin: WormholeChangeOrigin } | null
  changes: number
  transceiverPeer: string | null
  alsoPeers: number[]
}

export interface WormholeLockboxRow {
  assetId: string
  symbol: string
  decimals: number
  chainId: number
  chainName: string
  layer: WormholeChainLayer | null
  token: WormholeTokenRef | null
  balance: string | null
  balanceUsd: number | null
  capacity: string | null
  status: 'ok' | 'attention' | 'unverified' | 'unconfigured'
  statusDetail: string
}

// One NTT rate limiter, read live. Raw amounts are integers at the ASSET's own
// decimals, whatever units the chain holding the limiter counts in.
export interface WormholeFuse {
  limit: string
  // What the bucket holds right now, after refilling since the last transfer.
  capacity: string
  // (limit − capacity) / limit × 100, clamped to 0..100.
  utilizationPct: number
  // The refill window, read from the manager rather than assumed — 86 400s on
  // every leg today.
  durationSec: number
  lastConsumedAt: string | null
}

// Direction names are Hydration-centric: `in` is the origin chain's outbound
// leg (a transfer entering Hydration), `out` its inbound leg (the release of a
// transfer leaving Hydration — the leg that holds a queued release). The two
// local legs are read for honesty: they are set so high in practice that the
// origin side carries every real limit.
export interface WormholeLimits {
  in: WormholeFuse | null
  out: WormholeFuse | null
  localOut: WormholeFuse | null
  localIn: WormholeFuse | null
}

export interface WormholeInflightOp {
  id: string
  direction: 'in' | 'out'
  assetId: string | null
  symbol: string | null
  amount: string | null
  amountUsd: number | null
  fromChainId: number
  toChainId: number
  sequence: string
  sentAt: string | null
  sourceTx: string | null
}

// A transfer that arrived at its origin chain and was refused release by that
// chain's inbound rate limiter. It is neither in flight nor settled: the tokens
// are burned on Hydration and still sitting in origin custody. Once
// `releasableAt` passes, anyone can call completeInboundQueuedTransfer to let
// it out — a queued release is a delay, not a loss.
export interface WormholeQueuedRelease {
  // The NTT message digest. It is not a transaction, so it links nowhere; the
  // surface shows it short and copyable instead.
  digest: string
  assetId: string
  symbol: string
  amount: string
  amountUsd: number | null
  // The origin chain holding the release.
  chainId: number
  recipient: string | null
  queuedAt: string | null
  releasableAt: string | null
  releasable: boolean
  // `out`: a Hydration exit held by the peer's limiter (`chainId` is the peer).
  // `in`: an arrival held by Hydration's own limiter (`chainId` is Hydration,
  // `fromChainId` the source). Optional for older APIs, which only held exits.
  direction?: 'in' | 'out'
  fromChainId?: number
}

export interface WormholeTransferRow {
  direction: 'in' | 'out'
  assetId: string
  symbol: string
  amount: string
  // Event-time valuation; null when the asset had no price at that block.
  amountUsd: number | null
  account: string | null
  // Full account descriptor for the pill; `account` stays the raw id for links.
  accountRef: AccountRef | null
  counterpartyChainId: number
  blockHeight: number
  eventIndex: number
  extrinsicIndex: number | null
  timestamp: string
  sequence: string | null
  // The token on the counterparty chain (Robinhood's own WETH, say).
  counterpartyToken?: WormholeTokenRef | null
}

// One origin chain's custody reader. `configured` is whether the deployment has
// an endpoint for it at all; `ok` is whether the last poll answered.
export interface WormholeChainState {
  chainId: number
  name: string
  family: 'evm' | 'solana' | 'sui'
  configured: boolean
  ok: boolean
  asOf: string | null
  layer?: WormholeChainLayer | null
}

// What makes up the global withdraw limit's accumulator now (/explorer/security/withdraw-limit):
// every block that changed it since it last stood at zero, each block's exact net
// split over the transfers that caused it, carried forward through every decay step.
export type WithdrawContributionKind = 'xcm-in' | 'xcm-out' | 'evm' | 'extrinsic' | 'hook' | 'fee' | 'unexplained'
export type WithdrawBreakdownLink =
  | { kind: 'activity'; slug: 'cross-chain'; id: string }
  | { kind: 'extrinsic'; id: string }
  | { kind: 'event'; id: string }
  | { kind: 'block'; height: number }
export interface WithdrawBreakdownRow {
  blockHeight: number
  timestamp: string
  kind: WithdrawContributionKind
  direction: 'out' | 'in'
  account: AccountRef | null
  asset: AssetRef | null
  amount: string | null
  operations: number
  counterparty: string | null
  bridge: string | null
  call: string | null
  extrinsicIndex: number | null
  eventIndex: number | null
  link: WithdrawBreakdownLink
  valueHdx: number
  valueUsd: number | null
  remainingHdx: number
  remainingUsd: number | null
  exact: boolean
}
export interface WithdrawBreakdownAccount {
  account: AccountRef
  remainingHdx: number
  remainingUsd: number | null
  sharePct: number
  contributions: number
}
export type WithdrawStartKind = 'zero' | 'decayed' | 'horizon' | 'genesis'
export interface WithdrawBreakdownReady {
  status: 'ready'
  generation: number
  asOfBlock: number
  asOfTimestamp: string
  valueHdx: number
  valueRaw: string
  storedHdx: number
  lastCreditedMs: number | null
  limitHdx: number
  windowMs: number
  usagePct: number | null
  lockedDown: boolean
  span: { fromBlock: number; fromTimestampMs: number | null; startKind: WithdrawStartKind; changes: number; openingHdx: number; openingFactorPct: number }
  totals: { outflowHdx: number; inflowHdx: number; feesHdx: number; unexplainedHdx: number; roundingHdx: number; exactPct: number }
  hdxUsd: number | null
  accounts: { outflow: WithdrawBreakdownAccount[]; inflow: WithdrawBreakdownAccount[] }
  rows: WithdrawBreakdownRow[]
  total: number
  offset: number
  limit: number
}
export type WithdrawBreakdown = WithdrawBreakdownReady | { status: 'building' | 'unconfigured'; generation: number; error: string | null }
export interface WithdrawBreakdownQuery { dir: 'all' | 'out' | 'in'; kind: 'transfers' | 'fees' | 'all'; sort: 'remaining' | 'time'; offset: number; limit: number }

export interface WormholeBridgeDetail {
  assets: WormholeAssetRow[]
  inflight: WormholeInflightOp[]
  // Newest first.
  queued: WormholeQueuedRelease[]
  recent: WormholeTransferRow[]
  totals: {
    lockedUsd: number | null
    issuanceUsd: number | null
    inflightUsd: number | null
    deficitUsd: number | null
    surplusUsd: number | null
  }
  chains: WormholeChainState[]
  // Every custody across every asset, Hydration's own included.
  lockboxes?: WormholeLockboxRow[]
  scan: { configured: boolean; ok: boolean; asOf: string | null }
  hydrationChainId: number
  asOf: string | null
  indexedThrough: { block: number; at: string } | null
  // How far that head trailed wall clock when the snapshot pinned supply to it.
  indexLagSec?: number | null
  indexBehind?: boolean
}

// ---- protocol revenue breakdown (the Protocol Revenue detail tab) ----

export interface RevenueBreakdownAsset { asset: AssetRef; usd: number }
export interface RevenueBreakdownStream {
  stream: string
  usd: number
  assets: RevenueBreakdownAsset[]
  // The folded tail past the top assets, so a stream row still adds up
  // without hundreds of dust lines.
  otherUsd: number
  otherCount: number
}
export interface RevenueBreakdown {
  totalUsd: number
  streams: RevenueBreakdownStream[]
}

// ---- /governance ----

export interface GovernanceTrackRef { id: number; name: string }

export interface GovernanceReferendumRow {
  pallet: 'opengov' | 'democracy'
  index: number
  title: string | null
  status: string
  voters: number | null
  blockHeight: number
  timestamp: string
  track: GovernanceTrackRef | null
  // The submit extrinsic's signer (OpenGov only; Democracy proposals were
  // tabled from a queue and name no single submitter).
  proposer: AccountRef | null
  // How the approved call's enactment went (OpenGov only, null until it runs).
  enactment: 'ok' | 'failed' | 'unavailable' | null
  // Forum counts for the referendum's thread; null until the forum store has loaded.
  commentsCount?: number | null
}
export interface GovernanceReferendaPage { total: number; rows: GovernanceReferendumRow[] }

export interface ActiveReferendumCard {
  index: number
  title: string | null
  status: string
  track: GovernanceTrackRef | null
  proposer: AccountRef | null
  submittedAt: { blockHeight: number; extrinsicIndex: number | null; timestamp: string } | null
  progress: ReferendumProgress | null
  tally: { ayes: string; nays: string; support: string | null; source: 'live' | 'snapshot' } | null
}
export interface GovernanceOverview {
  active: ActiveReferendumCard[]
  counts: { opengov: number; democracy: number; tcMotions: number; councilMotions: number; tips: number }
  /** The latest discussions by activity; null until the forum store has loaded. */
  discussions?: import('./governanceTypes').DiscussionRow[] | null
  /** The live referenda by their next deadline. */
  endingSoon?: import('./governanceTypes').NeedsVoteReferendum[]
}

export interface CollectiveMotionRow {
  index: number
  hash: string
  proposer: AccountRef | null
  threshold: number
  ayes: number
  nays: number
  call: string | null
  status: 'open' | 'approved' | 'disapproved' | 'executed' | 'failed'
  proposedAt: { blockHeight: number; extrinsicIndex: number | null; timestamp: string }
  closedAt: { blockHeight: number; extrinsicIndex: number | null; timestamp: string } | null
}
export interface CollectiveMotionsPage { total: number; rows: CollectiveMotionRow[] }

export interface TreasuryTipRow {
  hash: string
  reason: string | null
  beneficiary: AccountRef | null
  payout: string | null
  status: 'open' | 'closing' | 'closed' | 'retracted'
  openedAt: { blockHeight: number; extrinsicIndex: number | null; timestamp: string }
  closedAt: { blockHeight: number; extrinsicIndex: number | null; timestamp: string } | null
}
export interface TreasuryTipsPage { total: number; rows: TreasuryTipRow[] }

// ─── Orders · Liquidity · Borrow tabs ─────────────────────────────────────────
// The three account/tag tabs that replaced "Positions". Which holder a read is
// about: one account, a system tag, or a list tag (owner/subscriber or public).
export type PositionScope =
  | { kind: 'account'; address: string }
  | { kind: 'tag'; tagId: string }
  | { kind: 'list-tag'; listId: string; tagId: string }

// GET /explorer/yields — current APR composition per pool and APYs per money-
// market reserve. Percent units (12.3 = 12.3%); null = an input is missing,
// never zero.
export type YieldComponentKind = 'omnipool-fee' | 'stablepool-fee' | 'xyk-fee' | 'v3-fee' | 'mm-supply' | 'mm-incentive' | 'token-yield' | 'farm'
// Where a token-yield rate comes from: the Hydration UI's external sources (DeFiLlama,
// Kamino), else the token's on-chain redemption-rate growth over 180 days; stHDX's
// is its staking exchange rate's growth, the base APR /v1/staking/gigahdx/apr publishes ('gigahdx-rate').
export type TokenYieldSource = 'defillama' | 'kamino' | 'on-chain' | 'gigahdx-rate'
// `incentiveSource: 'distributor'` marks an 'mm-incentive' paid by the main market's
// off-chain rewards programme — its rate for an ELIGIBLE supplier (ExplorerYields.rewardsProgram).
export interface YieldComponent { kind: YieldComponentKind; aprPct: number | null; asset?: AssetRef; weightPct?: number; source?: TokenYieldSource; incentiveSource?: 'distributor' }
// A farm's state: `active` inside its planned schedule (the pallet's rate);
// `past-end` past it, still paying from its pot (the rate it paid over 30 days);
// `ended` its pot is empty, 0 % until a top-up. Absent from older APIs.
export type FarmRateState = 'active' | 'past-end' | 'ended'
export interface FarmYield { globalFarmId: number; yieldFarmId: number; rewardAsset: AssetRef; aprPct: number | null; state?: FarmRateState }
export interface PoolYield { totalAprPct: number | null; components: YieldComponent[]; farms: FarmYield[] }
export interface ReserveIncentiveYield { rewardAsset: AssetRef; aprPct: number | null; source?: 'distributor' }
export interface ReserveYield {
  supplyApyPct: number | null
  borrowApyPct: number | null
  supplyIncentives: ReserveIncentiveYield[]
  borrowIncentives: ReserveIncentiveYield[]
  /** Everything supplying earns: the reserve's rate and incentives plus the underlying's own accrual (a share's fee and legs, a yield-bearing token's rate). */
  supply?: PoolYield
}
export interface ExplorerYields {
  asOf: string
  feeWindow: string
  omnipool: Record<string, PoolYield>
  stableswap: Record<string, PoolYield>
  xyk: Record<string, PoolYield>
  uniswapV3: Record<string, PoolYield>
  moneyMarket: Record<string, Record<string, ReserveYield>>
  /** Stableswap share id → the aToken minted over it (GDOT over 2-Pool-GDOT): a pool surface rates such a pool as that aToken's supply yield. Absent from older APIs. */
  shareWrappers?: Record<string, LpShareWrapper>
  /** The off-chain rewards programme behind every distributor incentive; absent without a fresh snapshot or from older APIs. */
  rewardsProgram?: RewardsProgramMeta
}
export interface RewardsProgramMeta {
  name: string
  marketKey: string
  distributor: string
  rewardAsset: AssetRef
  /** The programme's assets by its own names (HUSDC, HUSDT, HUSDC.wh, HUSDT.wh); absent from older APIs. */
  assets?: string[]
  /** An account whose HOLLAR debt is above this (USD) earns nothing. */
  maxHollarDebtUsd: string
  endsAt: string | null
  asOf: string
}

// GET …/order-history — finished DCA schedules, DCA intents and limit orders.
export type OrderHistoryKind = 'all' | 'dca' | 'limit'
export type FinishedOrderStatus = 'completed' | 'terminated' | 'cancelled' | 'migrated' | 'migration-cancelled' | 'filled' | 'expired'
export interface OrderHistoryRow {
  kind: 'dca' | 'dca-intent' | 'limit'
  id: string
  seq?: number
  /** Null when the owner is not resolved. */
  who: AccountRef | null
  assetIn: AssetRef
  assetOut: AssetRef
  direction: 'Sell' | 'Buy' | null
  status: FinishedOrderStatus
  statusReason: string | null
  migratedToIntentId: string | null
  budgetAmount: string | null
  soldAmount: string
  receivedAmount: string
  soldUsd: number | null
  trades: number
  failedTrades: number
  openedBlock: number
  openedIndex: number | null
  openedAt: string
  endedBlock: number
  endedEventIndex: number
  endedAt: string
}
export interface OrderHistoryPage { total: number; offset: number; limit: number; rows: OrderHistoryRow[] }

// GET …/positions-presence — whether a holder with nothing open now has history
// that makes a tab worth showing.
// `mmActivityMarkets`: the market keys the holder's money-market activity feed has
// rows in, in display order (absent from an older API).
export interface PositionsPresence { orderHistory: number; liquidityHistory: boolean; moneyMarketHistory: boolean; mmActivityMarkets?: string[] }

// GET /explorer/mm-markets — one configured isolated money market.
export interface MmMarketOption { key: string; label: string; role: 'primary' | 'supplemental' }

// GET …/liquidity-rewards — liquidity-mining rewards claimed over the whole history.
export interface LiquidityRewardClaimRow {
  pallet: 'omnipool' | 'xyk'
  /** Null when the farm's creation is not indexed. */
  poolAsset: AssetRef | null
  /** XYK rows: the pair behind the share token (a share token has no symbol of its own). */
  poolPair?: [AssetRef, AssetRef]
  rewardAsset: AssetRef
  amount: string
  valueUsd: number | null
  unpricedClaims: number
  claims: number
  firstAt: string
  lastAt: string
}
export interface LiquidityRewardsClaimed { rows: LiquidityRewardClaimRow[]; totalClaimedUsd: number; unpricedClaims: number }

// The full per-entry farm reward the account/tag detail ships in
// `farmRewards.items` (FarmRewardsSummary types only what the header needs).
export interface FarmRewardEntry {
  depositId: string
  positionId: string | null
  globalFarmId: number
  yieldFarmId: number
  venue: 'Omnipool Farm' | 'XYK Farm'
  farmState: 'active' | 'stopped' | 'terminated'
  asset: AssetRef
  claimable: string
  claimableUsd: number | null
  forfeitIfWithdrawnNow: string
  projected: boolean
  belowExistentialDeposit: boolean
  payable: boolean
  loyaltyPct: number
  lastSyncPeriod: number
}

// GET /explorer/{address|tag|list-tag}/…/liquidity-history
export type LpHistoryVenue = 'omnipool' | 'stableswap' | 'xyk' | 'uniswapv3' | 'gamma'
export interface LiquidityHistoryLeg { asset: AssetRef; amount: string; valueUsd: number | null }
export interface LiquidityHistoryReward { depositId: string; globalFarmId: number; yieldFarmId: number; asset: AssetRef; amount: string; valueUsd: number | null }
export interface LiquidityHistoryPosition {
  venue: LpHistoryVenue
  farmed: boolean
  positionId: string | null
  poolKey: string
  shareAsset: AssetRef | null
  spans: { fromBlock: number; fromTime: string | null; toBlock: number | null; toTime: string | null; kind: 'direct' | 'farmed' }[]
  points: { i: number; shares: string; legs: LiquidityHistoryLeg[]; valueUsd: number | null; unclaimedRewards: LiquidityHistoryReward[] }[]
}
export interface LiquidityHistory {
  stepSec: number
  priceGrain: '1h' | '1d'
  dates: string[]
  blocks: number[]
  valueUsd: number[]
  unpriced: number[]
  unclaimedRewardsUsd: number[]
  rewardsIncomplete: number[]
  positions: LiquidityHistoryPosition[]
  positionsOmitted: number
}

// GET /explorer/address/:a/volume-history, /explorer/tag/:id/volume-history and the
// list-tag twins (/user/list-tag/:l/:t/volume-history, /explorer/list-tag/:t/volume-history):
// the header's "Trading" figure (netted per-trade volume) per bucket of the value
// chart's grid, with an optional fromBlock/toBlock window. A tag sums its members.
export interface VolumeHistoryBucket {
  /** Bucket start; the bar covers (ts, endTs]. */
  ts: string
  /** Bucket end, dated like the value chart's points. */
  endTs: string
  /** The last block the bucket covers. */
  blockHeight: number
  volumeUsd: number
  trades: number
}
export interface VolumeHistory {
  stepSec: number
  buckets: VolumeHistoryBucket[]
  /** USD: the last 24 h, 7, 30 and 365 days before the newest indexed block, and all time (= the header figure). */
  totals: { d1: number; d7: number; d30: number; d365: number; all: number }
  /** Newest block the trade-volume model holds a trade for; it trails the head by up to one derivations cycle. */
  asOfBlock: number | null
}
export type VolumeScope = PositionScope

// GET /explorer/address/:a/money-market-history (per account; markets isolated).
export interface MoneyMarketHistoryObservation {
  observedAtBlock: number
  timestamp: string | null
  healthFactor: string
  totalCollateralBase: string
  totalDebtBase: string
  availableBorrowsBase: string
  ltv: string
  liquidationThreshold: string
  /** The lowest health factor in force during the bucket (1e18 fixed point), and the block that observed it. */
  lowestHealthFactor: string
  lowestAtBlock: number
}
export interface MoneyMarketHistoryReservePoint {
  i: number
  supplied: string
  borrowed: string
  suppliedUsd: number | null
  borrowedUsd: number | null
  collateral: boolean | null
  interestEarned: string
  interestPaid: string
  interestEarnedUsd: number | null
  interestPaidUsd: number | null
  /** Some bucket's accrual could not be stated: raw figures are a lower bound and USD is null from there. */
  interestIncomplete: boolean
}
// Cumulative interest at the grid's last bucket (a closed reserve has no later point).
export interface MoneyMarketReserveInterest { interestEarned: string; interestPaid: string; interestEarnedUsd: number | null; interestPaidUsd: number | null; interestIncomplete: boolean }
export interface MoneyMarketHistoryReserve { asset: AssetRef; aToken: AssetRef | null; reserveAddress: string; points: MoneyMarketHistoryReservePoint[]; interest: MoneyMarketReserveInterest }
export interface MoneyMarketClaimedIncentive { asset: AssetRef; amount: string; valueUsd: number | null; claims: number; unpricedClaims: number }
// One LiquidationCall against the account: collateral seized, debt repaid, each at
// the hourly candle closed by its block. `i`: the first served bucket ending at or
// after it (null outside the served buckets).
export interface MoneyMarketLiquidation {
  blockHeight: number
  eventIndex: number
  timestamp: string
  i: number | null
  // priceUsd: one unit at the liquidation's hourly close, from the exact value (valueUsd is rounded to the cent).
  collateral: { asset: AssetRef | null; amount: string; valueUsd: number | null; priceUsd?: number | null }
  debt: { asset: AssetRef | null; amount: string | null; valueUsd: number | null; priceUsd?: number | null }
}
export interface MoneyMarketHistoryMarket {
  marketKey: string
  market: string
  poolAddress: string
  role: 'primary' | 'supplemental'
  stakingBacked: boolean
  points: {
    i: number
    suppliedUsd: number | null
    borrowedUsd: number | null
    netUsd: number | null
    unpriced: number
    observation: MoneyMarketHistoryObservation | null
    eModeCategoryId: number | null
    unclaimedRewards: { asset: AssetRef; amount: string; valueUsd: number | null; settledAtBlock: number | null }[]
    interestEarnedUsd: number | null
    interestPaidUsd: number | null
    /** Reserves whose accrual is unpriced and so left out of the two USD figures. */
    interestUnpriced: number
  }[]
  reserves: MoneyMarketHistoryReserve[]
  claimedIncentives?: MoneyMarketClaimedIncentive[]
  /** The account's liquidations in this market (as the liquidated user), newest first. */
  liquidations?: MoneyMarketLiquidation[]
  /** Cumulative market totals at the grid's last bucket. */
  interestEarnedUsd: number | null
  interestPaidUsd: number | null
  interestUnpriced: number
}
export interface MoneyMarketHistory {
  stepSec: number
  priceGrain: '1h' | '1d'
  dates: string[]
  blocks: number[]
  reserveHistoryFrom: { blockHeight: number; time: string | null } | null
  suppliedUsd: (number | null)[]
  borrowedUsd: (number | null)[]
  unpriced: number[]
  unclaimedRewardsUsd: (number | null)[]
  rewardsIncomplete: number[]
  markets: MoneyMarketHistoryMarket[]
  /** The Looper positions the account holds, closed ones included; each one's history is read at its contract. */
  loopers?: LooperPositionRef[]
}

// /explorer/address/:a/money-market-earned: the Borrow card's Earned and Interest
// paid per market — a per-market slice of the User Revenue facts (the tab's and
// the header stat's), all time from the money market's coverage start (B0).
export type MoneyMarketEarnedCategory = 'lending' | 'token' | 'poolFees' | 'other' | 'paid'
export interface MoneyMarketEarnedItem {
  category: MoneyMarketEarnedCategory
  stream: string
  label: string
  asset: AssetRef
  /** The supplied aToken it reached the account through; null for a direct fact on the reserve itself. */
  via: AssetRef | null
  usd: number
  unpriced: number
}
export interface MoneyMarketEarnedMarket {
  marketKey: string
  earnedUsd: number
  lendingUsd: number
  tokenYieldUsd: number
  poolFeesUsd: number
  otherUsd: number
  /** Borrow interest, as a positive cost. */
  paidUsd: number
  /** earnedUsd − paidUsd, the card's "Net earned" (may be negative); absent from an older api — derive it then. */
  netEarnedUsd?: number
  unpriced: number
  reserves: { reserveAssetId: number; aTokenAssetId: number | null; earnedUsd: number; paidUsd: number }[]
  items: MoneyMarketEarnedItem[]
}
export interface MoneyMarketEarned {
  complete: boolean
  asOf: string | null
  fromBlock: number
  holderClass: 'user' | 'protocol' | 'unattributed'
  markets: MoneyMarketEarnedMarket[]
}

// /explorer/accounts/activity-counts: totals for rows the swept ranking has not
// counted. A key maps to its total, or null when it cannot be counted; `pending`
// keys are still counting and are asked for again.
export interface DirectoryActivityCounts {
  counts: Record<string, { total: number | null; complete: boolean } | null>
  pending: string[]
  /** Keys whose count failed recently (an error, unlike a null "cannot be counted"). */
  failed?: string[]
  /** Client-side: the table stopped polling with these keys still uncounted. */
  unavailable?: string[]
}

// --- Juicer (/explorer/juicer, /explorer/address/:a/juicer) ---
export type JuicerAction = 'Deposit' | 'Withdraw' | 'Unwind' | 'Settle' | 'Claim' | 'ClaimSurplus' | 'Harvest' | 'Rebalance' | 'Delever' | 'Lever' | 'Unlever'
export type JuicerRequestStatus = 'cooldown' | 'queued' | 'settling' | 'claimable' | 'claimed'
export interface JuicerWithdrawal {
  requestId: number
  owner: AccountRef
  shares: string
  status: JuicerRequestStatus
  requestedAt: string
  eligibleAt: string | null
  collateralOwed: string | null
  collateralSettled: string
  claimed: string
  assets: string | null
  valueUsd: number | null
}
export interface JuicerPosition {
  account: AccountRef
  /** Held plus on its way out, in shares, and what that converts to now. */
  totalShares: string
  totalAssets: string | null
  totalUsd: number | null
  shares: string
  assets: string | null
  valueUsd: number | null
  share: number | null
  inWithdrawal: string
  inWithdrawalAssets: string | null
  inWithdrawalUsd: number | null
}
export interface JuicerVault {
  vault: AccountRef
  name: string
  shareAsset: AssetRef
  collateral: AssetRef
  baseAsset: AssetRef
  status: 'open' | 'full' | 'paused' | 'deploying' | 'unavailable'
  paused: boolean | null
  depositsPaused: boolean | null
  deficitStop: boolean | null
  deleverPending: boolean | null
  deploying: boolean | null
  tvl: string | null
  tvlUsd: number | null
  cap: string | null
  /** Room under the cap as deposit() checks it. */
  remaining: string | null
  /** The cap's basis, tvl less requested and unwinding exits; null before the vault's implementation counts it. */
  staying?: string | null
  /** tvl − staying, outside the cap; null with `staying`. */
  leaving?: string | null
  sharesOutstanding: string | null
  exchangeRate: string | null
  /** The official estimate, at the loop's target leverage. */
  apyPct: number | null
  /** What holders accrue now, at the loop's live leverage. */
  runRateApyPct: number | null
  deployedFraction: number | null
  maxLtvBps: number | null
  targetLtvBps: number | null
  releverLtvBps: number | null
  deleverLtvBps: number | null
  liquidationThresholdBps: number | null
  exitHeadroom: { enabled: boolean; gapBps: number } | null
  main: { collateralUsd: number | null; syntheticUsd: number | null; debtUsd: number | null; healthFactor: number | null; ltv: number | null } | null
  protocolFeeBps: number | null
  mainDiscountBps: number | null
  withdrawalDelaySec: number | null
  holders: number | null
  withdrawals: JuicerWithdrawal[]
  positions: JuicerPosition[]
}
export interface JuicerLoop {
  account: AccountRef
  collateralUsd: number | null
  debtUsd: number | null
  healthFactor: number | null
  targetHf: number | null
  leverage: number | null
  targetLeverage: number | null
  borrowRatePct: number | null
  loopDiscountBps: number | null
  primeSupplyApyPct: number | null
  primeLtBps: number | null
  emergencyPaused: boolean | null
}
export interface JuicerDay {
  day: string
  deposits: number
  depositsUsd: number
  withdrawals: number
  withdrawShares: string
  claims: number
  claimsUsd: number
  harvestsUsd: number
  rebalances: number
}
export interface JuicerDashboard {
  generatedAt: string
  asOfBlock: number | null
  launchBlock: number | null
  vaults: JuicerVault[]
  loop: JuicerLoop | null
  totals: {
    tvlUsd: number | null
    depositors: number
    deposits: number
    depositsUsd: number
    withdrawals: number
    claims: number
    claimsUsd: number
    harvests: number
    harvestsUsd: number
    rebalances: number
    unpricedRows: number
  }
  perDay: JuicerDay[]
  contracts: Array<{ role: string; account: AccountRef }>
}
export interface AccountJuicerPosition extends Omit<JuicerPosition, 'account'> {
  vault: AccountRef
  name: string
  shareAsset: AssetRef
  collateral: AssetRef
  apyPct: number | null
  runRateApyPct: number | null
  withdrawals: JuicerWithdrawal[]
}
export interface AccountJuicer {
  asOfBlock: number | null
  positions: AccountJuicerPosition[]
}

// --- Brazilian Invoice Loans (/explorer/bil, /explorer/address/:a/bil) ---
export type BilAction = 'Deposit' | 'Redeem' | 'Cancel' | 'Settle' | 'Claim' | 'Reinvest' | 'Interest' | 'Principal' | 'Draw' | 'Repay'
export type BilRequestStatus = 'queued' | 'partly-settled' | 'claimable' | 'claimed' | 'cancelled'
/** When a queued redemption is paid: the maturity that covers it and the window its HOLLAR arrives in (maturity + measured processing); `matured` once that maturity has passed. */
export interface BilWait { maturesAt: string; from: string; to: string; matured: boolean }
export interface BilRequest {
  requestId: number
  owner: AccountRef
  controller: AccountRef
  shares: string
  status: BilRequestStatus
  requestedAt: string
  settledShares: string
  hollarOwed: string
  cancelledShares: string
  /** Still queued (accruing at NAV). */
  pendingShares: string
  /** Settled and not yet claimed: fixed HOLLAR. */
  claimableHollar: string | null
  worthHollar: string | null
  worthUsd: number | null
  wait: BilWait | null
  paidFromIdle: boolean
  lastSettledAt: string | null
}
export interface BilPosition {
  account: AccountRef
  bil: string
  ubil: string
  /** uBIL still queued for redemption (accruing at NAV). */
  queuedShares: string
  /** Settled redemptions awaiting a claim: fixed HOLLAR. */
  claimableHollar: string
  totalHollar: string | null
  totalUsd: number | null
  /** Share of the accruing uBIL; null when nothing accrues. */
  share: number | null
}
export interface BilLadderBucket { day: string; positions: number; principal: string; payout: string; cumulative: string }
export interface BilDay {
  day: string
  deposits: number
  depositsUsd: number
  depositsHollar: string
  redeems: number
  settledHollar: string
  claimedHollar: string
  interestHollar: string
  principalHollar: string
  drawsHollar: string
  repaysHollar: string
}
export interface BilDashboard {
  generatedAt: string
  asOfBlock: number | null
  launchBlock: number | null
  vault: AccountRef
  bilAsset: AssetRef
  ubilAsset: AssetRef
  hollarAsset: AssetRef
  status: 'open' | 'full' | 'paused' | 'unavailable'
  exchangeRate: string | null
  navUsd: number | null
  tvl: string | null
  tvlUsd: number | null
  cap: string | null
  remaining: string | null
  remainingBinding: 'vault' | 'pool' | null
  sharesOutstanding: string | null
  bilSupply: string | null
  idleHollar: string | null
  investedPrincipal: string | null
  pendingInterest: string | null
  reservedHollar: string | null
  minRedeem: string | null
  apyPct: number | null
  termDays: number | null
  withdrawalDelaySec: number | null
  realized: { sinceLaunchPct: number | null; launchDays: number | null; d30Pct: number | null; d30Days: number | null; d7Pct: number | null; d7Days: number | null }
  rateHistory: Array<{ day: string; rate: number; source: 'deposit' | 'settlement' | 'live' }>
  ladder: { positions: number; principal: string; payout: string; next: { at: string; payout: string } | null; buckets: BilLadderBucket[] } | null
  queue: {
    requests: BilRequest[]
    pendingShares: string
    claimableHollar: string | null
    quoteHollar: string
    quoteWait: BilWait | null
    quoteFromIdle: boolean
    quoteCovered: boolean
    maxWaitSec: number | null
    processing: { samples: number; medianHours: number; p90Hours: number; maxHours: number } | null
  } | null
  borrowing: {
    borrowedHollar: string | null
    bucketUsed: string | null
    bucketCap: string | null
    utilization: number | null
    maxLtvPct: number | null
    liquidationThresholdPct: number | null
    borrowApyPct: number | null
    maxLeverage: number | null
    maxNetApyPct: number | null
  } | null
  rollover: { drawnHollar: string; repaidHollar: string; paidToVaultHollar: string; investedByVaultHollar: string | null }
  holders: number | null
  depositors: number
  positions: BilPosition[]
  pool: {
    poolId: number
    account: AccountRef
    bilReserve: string
    hollarReserve: string
    feePct: number
    amplification: number
    mid: number | null
    peg: number | null
    premiumVsNavPct: number | null
    sellQuote: { bil: string; hollar: string; price: number; vsNavPct: number | null } | null
    history: Array<{ day: string; mid: number | null; peg: number | null; premiumVsPegPct: number | null; nav: number | null; premiumVsNavPct: number | null }>
  } | null
  totals: {
    deposits: number; depositsUsd: number; depositsHollar: string
    redeems: number; cancels: number; settlements: number; settledHollar: string
    claims: number; claimedHollar: string
    reinvests: number; reinvestedHollar: string; interestHollar: string; principalHollar: string
    drawsHollar: string; repaysHollar: string
    unpricedRows: number
  }
  perDay: BilDay[]
  contracts: Array<{ role: string; account: AccountRef }>
}
export interface AccountBil {
  asOfBlock: number | null
  /** False when the vault's open requests could not be read: a queued or claimable part may be missing. */
  complete: boolean
  position: (Omit<BilPosition, 'account'> & {
    bilAsset: AssetRef
    ubilAsset: AssetRef
    hollarAsset: AssetRef
    exchangeRate: string
    /** Null when nothing of the position accrues. */
    apyPct: number | null
    termDays: number
    requests: BilRequest[]
  }) | null
}

// ── Bonds (the Bonds pallet; /<family>-bonds) ──────────────────────────────────────
export type BondStatus = 'selling' | 'active' | 'matured' | 'redeemed'
/** One primary-sale source of a bond: an OTC offer (an LBP pool for the HDX bonds). */
export interface BondSale {
  venue: 'otc' | 'lbp'
  id: string
  kind: 'sale' | 'rollover'
  paymentAsset: AssetRef
  fromRound: number | null
  issuerAccounts: AccountRef[]
  openedAt: string
  openedBlock: number
  endedAt: string | null
  state: 'open' | 'filled' | 'closed'
  offered: string | null
  sold: string
  paid: string
  net: string
  remaining: string
  unsold: string
  fills: number
  buyers: number
  price: number | null
  discountPct: number | null
  fixedYieldPct: number | null
  aprAtOpenPct: number | null
  /** What buyers paid per bond received, volume-weighted: in the payment asset, and in face units (at each fill's event-time prices when the payment is not face units). */
  avgPrice: number | null
  avgFacePrice: number | null
  /** The bonds-weighted APR purchases locked in. */
  avgAprPct: number | null
  /** The payment is not face units: every price, discount and yield is in face units at each fill's own time. */
  facedAtEventTime: boolean
  lbp: BondLbpSale | null
}
/** An LBP sale (the HDX bonds): the pool's terms, seed and return, and the sale as it ran. */
export interface BondLbpSale {
  pool: AccountRef
  feePct: number
  /** The payment asset's weight (%) at the start and the end; the bond's is the rest. */
  paymentWeightStart: number
  paymentWeightEnd: number
  startAt: string | null
  endAt: string | null
  seed: { payment: string; bonds: string }
  returned: { at: string; block: number; payment: string; bonds: string } | null
  fees: string
  sellBacks: number
  soldBack: string
  /** The replayed reserves land on what was returned: every fill is accounted for. The curve is empty when false. */
  reconciled: boolean | null
  /** Spot per bond just before and after every fill, and at the start and end: in the payment asset and in face units then; `t` is Unix ms. */
  curve: Array<{ t: number; pay: number | null; face: number | null }>
  /** Every fill: when, which way, the bonds (whole units) and the price per bond in the payment asset and in face units. */
  fills: Array<{ t: number; side: 'buy' | 'sell'; bonds: number; pay: number | null; face: number | null }>
}
export interface BondBuyerStats {
  buyers: number
  sellers: number
  purchases: number
  medianPurchase: string | null
  largestPurchase: string | null
  top10SharePct: number | null
  top: Array<{ account: AccountRef; fills: number; bonds: string; paid: Array<{ asset: AssetRef; raw: string }>; facePrice: number | null; returnPct: number | null; aprPct: number | null }>
}
export interface BondRound {
  round: number
  bondId: number
  asset: AssetRef
  status: BondStatus
  issuer: AccountRef
  createdAt: string
  createdBlock: number
  maturityAt: string
  issued: string
  issueFee: string
  sales: BondSale[]
  offered: string
  soldForMoney: string
  rolledOver: string
  proceeds: Array<{ asset: AssetRef; raw: string }>
  fixedYieldPct: number | null
  aprAtOpenPct: number | null
  salePrice: number | null
  saleOpen: boolean
  redeemed: string
  redemptions: number
  firstRedemptionAt: string | null
  lastRedemptionAt: string | null
  outstanding: string
  issuerHeld: string | null
  publicOutstanding: string | null
  valueFactor: number | null
  publicUsd: number | null
  issuerUsd: number | null
  holders: { list: HolderRow[]; total: number; holderCount: number; totalUsd: number } | null
  buyers: number
  /** The money sale's discount to face at its price; the bonds-weighted APR purchases locked in. */
  discountPct: number | null
  avgAprPct: number | null
  buyerStats: BondBuyerStats
}
export interface BondFillDay { day: string; bondId: number; kind: 'sale' | 'rollover'; fills: number; bonds: string; paid: string; returnPct: number | null; aprPct: number | null }
export interface BondDay { day: string; sold: Record<string, string>; redeemed: Record<string, string> }
export interface BondDashboard {
  generatedAt: string
  asOfBlock: number | null
  family: { key: string; title: string; appUrl: string | null }
  underlying: AssetRef
  rounds: BondRound[]
  fillDays: BondFillDay[]
  days: BondDay[]
  totals: {
    issued: string; soldForMoney: string; rolledOver: string; redeemed: string; outstanding: string
    publicOutstanding: string | null; publicUsd: number | null
    holders: number | null; buyers: number; fills: number
  }
  pot: { account: AccountRef; balance: string | null; outstanding: string; reconciled: boolean | null }
  accounts: Array<{ role: string; account: AccountRef }>
}
export interface AccountBondPosition {
  family: string
  familyTitle: string
  round: number
  bondId: number
  asset: AssetRef
  underlying: AssetRef
  balance: string
  maturityAt: string
  status: BondStatus
  redeemable: boolean
  valueUsd: number | null
  faceUsd: number | null
  valueFactor: number | null
  bought: { bonds: string; paid: Array<{ asset: AssetRef; raw: string }>; returnPct: number | null; aprPct: number | null; fills: number } | null
}
export interface AccountBonds { asOfBlock: number | null; positions: AccountBondPosition[] }

/**
 * Wire shapes of the explorer api, as this MCP server consumes them.
 *
 * These are HAND-WRITTEN mirrors of `api/src/services/explorerService.ts` and
 * `explorer-ui/src/types.ts` — nothing generates them, and nothing imports the
 * explorer's own declarations (the `src/mcp/` tree is a pure HTTP client, so it
 * may not reach into the service layer). The contract they encode is the set of
 * recorded live responses the design was derived from: when a field here and a
 * sample disagree, the sample wins and this file is wrong.
 *
 * Two rules keep the drift honest:
 *  - anything a sample showed as sometimes-absent is optional here;
 *  - anything large or unverified is `unknown` with a note, never a guessed
 *    field name. A wrong name reads as data and silently renders nothing.
 *
 * Units, uniformly (catalogue § 0):
 *  - token amounts are RAW integer decimal strings, scaled by the row's own
 *    `AssetRef.decimals` — never by a global assumption;
 *  - `*Usd` fields are JS numbers, `null` when unpriced;
 *  - timestamps are ClickHouse UTC strings `"YYYY-MM-DD HH:MM:SS"` with no zone
 *    marker, except where a field is documented as unix seconds;
 *  - money-market `*Base` figures are 1e8-scaled decimal strings, and `'inf'`
 *    is a real value there (it means "no debt").
 */

/* ============ assets and accounts ============ */

/** Where a foreign asset's metadata and artwork live. */
export interface AssetOrigin {
  ecosystem: string
  chainId: string
  assetId: string | null
}

/**
 * The asset every amount is denominated in. A CROSS-CHAIN DESTINATION carries a
 * NEGATIVE sentinel `assetId` (-1, -2, …): it is not a registry asset and that
 * number is not routable. Route such a row by its `xcDestination.platform`.
 */
export interface AssetRef {
  assetId: number
  iconAssetId?: number
  /** Member assets of a pool SHARE token. Present only on pool shares. */
  iconAssetIds?: number[]
  symbol: string
  name?: string | null
  decimals: number
  parachainId?: number | null
  origin?: AssetOrigin | null
}

export interface TagRef {
  id: string
  name: string
  color: string
  icon: string
  memberCount?: number
}

/** On-chain `Identity.IdentityOf` plus whether a registrar judged it. */
export interface AccountIdentity {
  display: string
  verified: boolean
  email?: string
  web?: string
  twitter?: string
}

/** A wallet-login profile the account owner set themselves. */
export interface ProfileRef { name: string; avatarVersion?: number }

/**
 * An account as every feed carries it. `address` is the POLKADOT-format SS58 or
 * the EVM H160 — not the Hydration (prefix 63) SS58, which only
 * `AddressDetail.ss58` carries. `accountId` is the raw AccountId32 public key
 * and is the key to dedupe on, never a label (AGENTS.md § Explorer semantics:
 * display canonical SS58 or H160, never raw public-key hex).
 */
/** A leveraged position the account holds; what follows the contract is absent where the chain's records do not say. */
export interface LooperPositionRef {
  id: string
  contract: AccountRef
  pair?: { collateral: AssetRef; debt: AssetRef; side?: 'long' | 'short' }
  targetLeverage?: number
  state?: { status: string; work?: string; reason?: string; stepBy?: number }
}
export interface AccountRef {
  accountId: string
  address: string
  emoji?: string
  emojiName?: string
  emojiUrl?: string
  tag?: TagRef | null
  identity?: AccountIdentity | null
  profile?: ProfileRef | null
  isContract?: boolean
  /** Display label: the verified name, marked "(proxy)" / "(implementation)" for ERC-1967 pairs. */
  contractName?: string
  /** A system account's own name inside a generic tag (the Bonds pot). */
  displayName?: string
  /** Set on a cross-chain counterparty: its page on the destination's explorer. */
  subscanUrl?: string | null
}

/**
 * A cross-chain transfer's far end. `accountId` is the canonical id to key on —
 * for an AccountKey20 destination `raw`/`address` may be a bare H160.
 */
export interface XcmAccountRef extends AccountRef {
  kind?: 'AccountId32' | 'AccountKey20'
  raw?: string
}

/* ============ chain head and lists ============ */

export interface ExplorerStats {
  headBlock: number
  finalizedBlock: number
  headTime: string
  /** The MEASURED pace; it moves with elastic scaling. */
  avgBlockSec: number
  /** The runtime's NOMINAL slot time — the rate every block-count constant is stated at. */
  nominalBlockSec: number
  transfers24h: number
  extrinsics24h: number
  activeAccounts24h: number
  hdxPrice: number | null
}

export interface ExplorerCounts {
  blocks: number
  extrinsics: number
  events: number
  transfers: number
  contracts: number
  /** How deep the SQL-paged lists can be walked; past it the route 400s. */
  maxOffset: number
}

export interface BlockSummary {
  /** false = served from the pending-head layer (may reorg, `author` is null). Absent = finalized. */
  finalized?: boolean
  height: number
  timestamp: string
  hash: string
  author: AccountRef | null
  specVersion: number
  extrinsicCount: number
  eventCount: number
}

export interface BlockEventRow {
  eventIndex: number
  extrinsicIndex: number | null
  name: string
  /** Decoded event arguments. Shape is per-event; the tools render it as JSON. */
  args?: unknown
  /** Verified-ABI decode of an EVM log. Shape not mirrored here. */
  evmDecoded?: unknown
}

export interface BlockDetail extends BlockSummary {
  parentHash: string
  stateRoot: string | null
  extrinsicsRoot: string | null
  extrinsics: ExtrinsicSummary[]
  /** Capped at 400 per block; compare `eventsShown` with `eventCount`. */
  events: BlockEventRow[]
  eventsShown?: number
}

export interface FailureReason { label: string; docs: string | null }

export interface ExtrinsicOrigin {
  kind: 'proxy' | 'multisig'
  state?: 'pending' | 'executed' | 'cancelled'
  threshold?: number
  signatories?: number
  approvals?: number
  callHash?: string
  initiator?: AccountRef
  timeline?: {
    account: AccountRef
    action: 'initiated' | 'approved' | 'executed' | 'cancelled'
    timestamp: string
    extrinsicId: string
  }[]
}

export interface ExtrinsicSummary {
  /** false = unfinalized (pending-head layer). Absent = finalized. */
  finalized?: boolean
  /** true = still in the transaction pool: `blockHeight`/`index` are 0 placeholders and the outcome is a dry-run PROJECTION. */
  mempool?: boolean
  projected?: 'ok' | 'fail' | 'unknown'
  includability?: 'includable' | 'queued' | 'rejected' | 'unknown'
  unincludableReason?: string | null
  replacedBy?: string
  blockHeight: number
  index: number
  hash: string
  timestamp: string
  signer: AccountRef | null
  success: boolean
  callName: string
  /** Raw HDX planck, or null when the chain charged nothing. */
  fee: string | null
  origin?: ExtrinsicOrigin
  errorReason?: FailureReason | null
}

/**
 * The fee as actually paid, when the signer's fee currency is not HDX — or when
 * EVM gas was charged beside the substrate fee (`gas`, in its own asset).
 */
export interface FeePayment {
  asset: AssetRef
  amount: string
  tipAmount: string | null
  gas?: { asset: AssetRef; amount: string }
}

export interface ExtrinsicEventRow {
  eventIndex: number
  name: string
  args?: unknown
  decoded?: boolean
  evmDecoded?: unknown
}

export interface ExtrinsicDetail extends ExtrinsicSummary {
  version: number
  tip: string | null
  feePayment?: FeePayment
  /** Decoded call arguments; per-call shape, rendered as JSON. */
  callArgs?: unknown
  error?: unknown
  errorReason: FailureReason | null
  events: ExtrinsicEventRow[]
  /** Verified-ABI decodes of the extrinsic's EVM calls. Shape not mirrored. */
  evmCalls?: unknown[]
  /** Present only on `Ethereum.transact`. */
  evmTx?: { txHash: string; exitKind: string; exitDetail: string | null; extraData: string | null }
  /** Present only on `ICE.submit_solution`; large, and rendered by the tool that asks for it. */
  iceSolution?: unknown
}

export interface EventRow {
  finalized?: boolean
  /** true = a dry-run PROJECTION of what a pool transaction would emit. */
  mempool?: boolean
  hash?: string
  blockHeight: number
  eventIndex: number
  extrinsicIndex: number | null
  timestamp: string
  name: string
  args?: unknown
  decoded?: boolean
  evmDecoded?: unknown
}

export interface EventDetail extends EventRow {
  /** `ApplyExtrinsic(n)` or `Finalization`. */
  phase: string
  extrinsic: ExtrinsicSummary | null
}

/* ============ activity ============ */

/** Protocol revenue the activity's EXTRINSIC generated. */
export interface ActivityRevenue {
  protocolUsd: number
  lpUsd: number
  streams: { stream: string; usd: number }[]
}

/** What an outbound cross-chain send cost besides its payload. */
export interface XcmFeeLeg {
  kind: 'delivery' | 'relayer' | 'gateway'
  asset: AssetRef
  amount: string
  valueUsd: number | null
  settlement?: 'source' | 'destination'
  purchase?: { asset: AssetRef; amount: string; valueUsd: number | null } | null
}

/** The value a row's own `type` field can take (13 values — `dca` rows arrive typed `trade`). */
export type ActivityRowType =
  | 'transfer' | 'trade' | 'xcm' | 'liquidity' | 'mm' | 'dca'
  | 'staking' | 'vote' | 'otc' | 'bond' | 'intent' | 'xcswap' | 'juicer' | 'bil'

/**
 * One classified economic action — the explorer's highest-level reading of what
 * a user did, with the plumbing legs suppressed. Every per-family extra below is
 * optional because a row only carries its own family's fields.
 */
export interface ActivityRow {
  type: ActivityRowType
  /** Absent when the revenue model has not booked the block yet — NOT "earned nothing". */
  revenue?: ActivityRevenue
  /** false = unfinalized (may reorg away). Absent = finalized. */
  finalized?: boolean
  /** true = still in the transaction pool; `blockHeight`/indices are 0 placeholders. */
  mempool?: boolean
  /** A mempool row's identity while it has no block coordinates. */
  hash?: string
  blockHeight: number
  timestamp: string
  eventIndex?: number | null
  extrinsicIndex: number | null
  who: AccountRef | null
  to: AccountRef | null
  /** Single-asset families (transfer, liquidity, mm, staking, vote, bond). */
  asset: AssetRef | null
  /** Two-leg families (trade, otc, intent, xcswap). */
  assetIn: AssetRef | null
  assetOut: AssetRef | null
  amount: string | null
  amountIn: string | null
  amountOut: string | null
  valueUsd: number | null
  /** Every asset the source event touched — what a `token` filter matches against. */
  assetRefs?: number[]

  /** Where the row's own detail page lives. Null → the row links to its block. */
  linkBlock?: number | null
  linkIndex?: number | null

  // trade / DCA
  dca?: boolean
  dcaScheduleId?: number
  /** `'failed'`, `'scheduled'` (the schedule itself, on the extrinsic that created
   * it) or absent; some feeds send an explicit `null` for "not failed". */
  dcaStatus?: 'failed' | 'scheduled' | null
  dcaError?: string

  // xcm
  xcmDir?: 'in' | 'out'
  xcmFees?: XcmFeeLeg[]
  /** An inbound message that failed on Hydration: nothing credited, every asset in the asset trap. */
  xcmTrapped?: {
    assets: { asset: AssetRef | null; amount: string; valueUsd: number | null }[]
    feeAsset: AssetRef | null
    feeAssetAccepted: boolean | null
  }
  xcmExecuted?: boolean
  xcmLegIndex?: number
  destChain?: string
  destParachainId?: number | null
  destAccount?: XcmAccountRef
  /** `who` sent it through `contract`, to go on from `destAccount` to `account` on `chain`; that last part is observed only where `status` is given. */
  onward?: { contract: AccountRef; chain: string | null; account: XcmAccountRef | null; status?: string | null }
  fromChain?: string
  fromParachainId?: number | null
  fromAccount?: XcmAccountRef
  messageId?: string | null
  fromTxUrl?: string | null
  destTxUrl?: string | null
  /** 'Snowbridge' | 'Wormhole' | 'Basejump' — how it crossed, when not plain XCM. */
  bridge?: string | null
  /**
   * A Wormhole Relay fast transfer is two rows: the relay pool's `delivery` (pays the
   * user out of its inventory) and the NTT `settlement` (mints into the pool). Feeds
   * carry the delivery; the settlement is on the pool's own page and its block.
   * `recipient` (settlement only) is the account the delivery paid — where it went.
   */
  fastRelay?: { role: 'delivery' | 'settlement'; recipient?: AccountRef | null }

  // money market
  mmAction?: string
  mmMarketKey?: string
  mmMarket?: string

  // staking
  stakingAction?: string

  // bonds — `asset`/`amount` are the BOND token, `bondFee` is in the underlying
  bondAction?: 'Issue' | 'Redeem'
  bondFee?: string | null
  bondUnderlying?: AssetRef | null

  // Juicer strategy vaults — `asset`/`amount` are the collateral moved (a withdrawal
  // request: the shares escrowed; a surplus claim: HOLLAR; a rebalance: the HOLLAR it
  // put into the PRIME loop), `juicerShares` the shares minted or escrowed
  juicerAction?: 'Deposit' | 'Withdraw' | 'Unwind' | 'Settle' | 'Claim' | 'ClaimSurplus' | 'Harvest' | 'Rebalance' | 'Delever' | 'Lever' | 'Unlever'
  juicerVault?: AccountRef
  juicerShareAsset?: AssetRef
  juicerShares?: string | null
  juicerRequestId?: number | null
  juicerEligibleAt?: string | null
  juicerLtvBefore?: number | null
  juicerLtvAfter?: number | null
  juicerFee?: string | null
  // Lever / Unlever: the PRIME loop's ICE intent — its nonce and the least it accepts back
  juicerIntentNonce?: number | null
  juicerMinOut?: string | null
  juicerOutAsset?: AssetRef

  // Brazilian Invoice Loans — `asset`/`amount` are the HOLLAR moved (a redemption
  // request or a cancellation: the uBIL into or out of the queue), `bilShares` the uBIL
  // a deposit minted (in `bilShareAsset`: BIL for a zapped deposit), a settlement settled
  // or a claim burned
  bilAction?: 'Deposit' | 'Redeem' | 'Cancel' | 'Settle' | 'Claim' | 'Reinvest' | 'Interest' | 'Principal' | 'Draw' | 'Repay'
  bilShareAsset?: AssetRef
  bilShares?: string | null
  bilRequestId?: number | null
  bilPartial?: boolean | null
  bilTokenId?: string | null
  bilTokenIds?: string[] | null

  // governance votes
  votePallet?: string
  voteRefPallet?: 'opengov' | 'democracy' | null
  voteRefTitle?: string | null
  voteAction?: string
  voteRef?: string | null
  voteSide?: string
  voteConviction?: string | null

  // liquidity
  liqAction?: 'Add' | 'Remove' | 'Create' | 'Claim' | 'ClaimReferral' | 'Destroy' | 'CollectFees' | 'Rebalance' | 'Compound'
  poolAddress?: string
  /** The v3 pool's display name (pair and fee tier), when the registry knows it. */
  poolName?: string
  v3TokenId?: string
  v3Vault?: string

  // OTC — cancellation is called Pull in product copy
  otcAction?: 'Place' | 'Pull' | 'Fill'
  /** A bond's primary-sale act (this OTC or LBP-trade row is also a `bond` row): a purchase (`sale`), rollover or sell back (`side: 'sell'`), and the bond's page and round. */
  bondSale?: { venue: string; kind: 'sale' | 'rollover'; side?: 'buy' | 'sell'; bondId: number; family: string | null; round: number | null; maturityAt: string | null; price?: number | null; returnPct?: number | null; aprPct?: number | null; paymentPrice?: number | null }
  otcOrderId?: number
  otcPartial?: boolean
  otcPartiallyFillable?: boolean
  otcFee?: string

  // ICE intents — `intentId` is a u128 decimal string, `intentSeq` its low 64 bits
  intentId?: string
  intentSeq?: number
  intentKind?: 'swap' | 'dca'
  intentAction?: 'Place' | 'Fill' | 'PartialFill' | 'DcaTrade' | 'Cancel' | 'Expire'
  intentPartial?: boolean
  intentDeadline?: string | null
  intentRemainingBudget?: string | null
  intentMigratedFrom?: number | null
  intentForward?: string | null
  /** Done by a Looper position: `who` is its owner, this its number and contract. */
  looper?: LooperPositionRef

  // cross-chain swap out through NEAR Intents — the destination is not a
  // registry asset, so it travels as its own fields, never as `assetOut`
  xcswapDepositAddress?: string
  xcswapSequence?: number
  xcswapEthOut?: string
  xcswapMaxRelayFee?: string
  xcswapStatus?: 'KNOWN_DEPOSIT_TX' | 'PENDING_DEPOSIT' | 'INCOMPLETE_DEPOSIT' | 'PROCESSING' | 'SUCCESS' | 'REFUNDED' | 'FAILED' | null
  xcswapDestAsset?: string | null
  xcswapDestSymbol?: string | null
  xcswapDestChain?: string | null
  xcswapDestOrigin?: AssetOrigin | null
  xcswapDestDecimals?: number | null
  xcswapDestAmount?: string | null
  xcswapDestAmountUsd?: number | null
  /** In the DESTINATION chain's own address format (a NEAR account name, a Zcash address). */
  xcswapRecipient?: string | null
  xcswapDestTxHash?: string | null
  xcswapRefundReason?: string | null
  /** One payout that delivered this order together with others of its trade. */
  xcswapPayout?: { amount: string; orders: number } | null
  /** Where a cross-chain transfer stands, as readers of both chains saw it. */
  journey?: { id: string; status: string; sentAt: string | null; receivedAt: string | null; guardians?: { signed: number; quorum: number; total: number } }
}

/* ============ search ============ */

export interface SearchResult {
  type: 'block' | 'extrinsic' | 'address' | 'asset' | 'tag' | 'referendum' | 'pool' | 'xcDestination' | 'intent' | 'discussion'
  /**
   * The identifier the hit resolves to — a height, a hash, an accountId, an
   * asset id, a tagId, a pool id or an xc-destination platform slug. For a
   * `referendum` hit it is the title key `"<pallet>:<index>"` and NOT a URL
   * segment: build that route from `pallet` + `index`. For a `discussion` hit
   * it is the forum post id ('42' native, 's248' imported), the segment of
   * /discussions/:id, and `label` (its title) and `desc` are USER-AUTHORED.
   */
  value: string
  label?: string
  desc?: string
  asset?: AssetRef
  emoji?: string
  emojiName?: string
  emojiUrl?: string
  identity?: AccountIdentity | null
  icon?: string
  color?: string
  pallet?: 'opengov' | 'democracy'
  index?: number
  status?: string
  poolKind?: 'omnipool' | 'stableswap' | 'xyk' | 'uniswapv3'
  tvlUsd?: number | null
}

/* ============ accounts ============ */

export interface BalanceLockTranche {
  state: 'releasable' | 'scheduled' | 'active'
  amount: string
  until?: string
  linear?: boolean
}
export interface BalanceLockComponent {
  kind: 'lock' | 'reserve' | 'hold' | 'deposit'
  source: string
  amount: string
  claimable?: string
  tranches?: BalanceLockTranche[]
}
export interface BalanceUnlockSlice {
  state: 'releasable' | 'scheduled' | 'active'
  cause: string
  amount: string
  until?: string
  linear?: boolean
  conditional?: boolean
}

/**
 * One asset's balance. `frozen`, `breakdown` and `timeline` come from the
 * background lock snapshot and are omitted under `summary=1`. `uncounted` is
 * the part of `total` the explorer deliberately values at nothing — the
 * Omnipool's own H2O reserve, priced off the pooled assets the value already
 * counts — so `valueUsd` covers only the rest.
 */
export interface AddressBalance {
  asset: AssetRef
  total: string
  free: string
  reserved: string
  frozen?: string
  breakdown?: BalanceLockComponent[]
  timeline?: BalanceUnlockSlice[]
  lastBlock: number
  valueUsd: number | null
  uncounted?: { amount: string; reason: 'pool-hub-reserve' }
}

/** One reserve of a money-market position. Amounts are raw units of that reserve. */
export interface MmReserve {
  assetId: number
  iconAssetId?: number
  iconAssetIds?: number[]
  symbol: string
  decimals: number
  parachainId?: number | null
  origin?: AssetOrigin | null
  supplied: string
  debt: string
  suppliedUsd: number | null
  debtUsd: number | null
  collateral: boolean
  marketKey?: string
}

/**
 * One ISOLATED market's position. The markets never blend — a health factor
 * belongs to exactly one of them, and the set of them (`core`, `gigahdx` and
 * `bil` today) grows, so the rule is per market rather than a list. Every
 * `*Base` figure is a 1e8-scaled decimal string, and `healthFactor` is `'inf'`
 * when there is no debt. Risk math uses `totalCollateralBase`, not
 * `totalSuppliedBase`.
 */
export interface MoneyMarketPosition {
  marketKey: string
  market: string
  role: 'primary' | 'supplemental'
  defiSimSupported: boolean
  /** Held through this Looper position, at the position's own contract: collateralised and liquidated apart from the account's own markets. */
  looper?: LooperPositionRef
  stakingBacked?: boolean
  blockHeight: number
  timestamp: string
  totalCollateralBase: string
  totalSuppliedBase?: string
  totalDebtBase: string
  availableBorrowsBase: string
  liquidationThreshold: string
  ltv: string
  healthFactor: string
  simAccount?: string
  reserves?: MmReserve[]
  /** Reserves the explorer cannot state per reserve (reached the holder Substrate-side, or unpriced); supplied and the value take the market's own collateral figure for them. */
  unstatedCollateral?: AssetRef[]
  /** Claimable incentives accruing on this market's aTokens (display; counted once, via AddressDetail.moneyMarketRewards). */
  unclaimedRewards?: MoneyMarketRewardItem[]
}

/** One (holder, reward asset, payer) claimable money-market incentive: the chain's own getAllUserRewards, or the rewards distributor's owed amount. */
export interface MoneyMarketRewardItem {
  /** Who pays it: the RewardsController (claimAllRewards), or the main market's rewards distributor (the off-chain PRIME programme, a merkle claim). */
  source?: 'controller' | 'distributor'
  marketKey: string
  holder: string
  asset: AssetRef
  /** Raw integer in the reward asset's decimals: what one claim would pay now. */
  claimable: string
  claimableUsd: number | null
  /** Whether the indexed log arithmetic reproduces the chain's amount (false: a gap; the history cannot state it). */
  reconciled: boolean
  /** 0 < claimable < the reward asset's existential deposit: claimAllRewards including it reverts until the account holds that deposit. Owed, not forfeited. */
  belowExistentialDeposit: boolean
  legs: Array<{ aToken: AssetRef | null; aTokenAddress: string; pending: string }>
}

/**
 * The account's claimable money-market incentives. `totalUsd` (priced items only)
 * IS inside `portfolioUsd`; absent when nothing is claimable or no fresh snapshot.
 */
export interface MoneyMarketRewards { asOfBlock: number; items: MoneyMarketRewardItem[]; totalUsd: number }

/** The main market's off-chain PRIME programme as the account's EVM holders meet it: eligibility and the not-yet-claimable stages (in no value). */
export interface AccountRewardsProgram {
  name: string
  marketKey: string
  distributor: string
  rewardAsset: AssetRef
  /** The programme's assets by its own names (HUSDC, HUSDT, HUSDC.wh, HUSDT.wh); absent from older upstreams. */
  assets?: string[]
  maxHollarDebtUsd: string
  endsAt: string | null
  asOf: string
  accounts: Array<{
    holder: string
    status: 'earning' | 'not-earning' | 'not-listed'
    reason: string | null
    hollarDebtUsd: string | null
    stages: Array<{ stage: 'pending' | 'closed' | 'accruing'; amount: string; amountUsd: number | null; claimableAt: string | null }>
  }>
}

/** A concentrated-liquidity position holds two tokens: `asset`/`amount` is token0. */
export interface LpPosition {
  positionId: string
  asset: AssetRef
  amount: string
  hubAmount?: string
  shares: string
  valueUsd: number | null
  venue: string
  assetB?: AssetRef
  amountB?: string
  poolAddress?: string
  tokenId?: string
  /**
   * Farmed rows only: the claimable-now rewards of the farm entries behind the
   * position. Beside `valueUsd`, never in it — though the account's
   * `portfolioUsd` does count them (see AddressDetail.farmRewards).
   */
  unclaimedRewards?: LpUnclaimedReward[]
}

export interface LpUnclaimedReward {
  depositId: string
  globalFarmId: number
  yieldFarmId: number
  asset: AssetRef
  amount: string
  valueUsd: number | null
  projected: boolean
  belowExistentialDeposit?: boolean
  /** false: below the existential deposit with the owner holding less — a claim pays nothing, so `valueUsd` is 0. */
  payable?: boolean
}

/** One farm entry (deposit, yield farm) of the account's liquidity-mining deposits. */
export interface FarmRewardItem {
  depositId: string
  positionId: string | null
  globalFarmId: number
  yieldFarmId: number
  venue: 'Omnipool Farm' | 'XYK Farm'
  farmState: 'active' | 'stopped' | 'terminated'
  asset: AssetRef
  /** Raw integer in the reward asset's decimals: what one claim would pay now. */
  claimable: string
  claimableUsd: number | null
  forfeitIfWithdrawnNow: string
  /** false: an active farm whose runtime projection failed; the amount is as of its last sync (a lower bound). */
  projected: boolean
  belowExistentialDeposit: boolean
  /** false: below the existential deposit with the owner holding less — a claim pays nothing, so `claimableUsd` is 0 and it is not counted. */
  payable?: boolean
  loyaltyPct: number
  lastSyncPeriod: number
}

/**
 * The account's unclaimed liquidity-mining rewards. `totalUsd` (priced entries
 * only) IS inside `portfolioUsd`; absent when there is no farm entry or no fresh
 * snapshot (and then no reward is in the value either).
 */
export interface FarmRewards { asOfBlock: number; items: FarmRewardItem[]; totalUsd: number }

export interface ActiveDca {
  /** A schedule id, or a DCA intent's short "#n" handle — `intentId` decides which. */
  id: number
  intentId?: string
  assetIn: AssetRef
  assetOut: AssetRef
  direction: string
  amountPerTrade: string
  totalAmount: string
  filledAmount: string
  remainingAmount: string | null
  executionsDone: number
  /** A BLOCK count. Turn it into a duration with `nominalBlockSec`, or prefer `periodSeconds`. */
  period: number
  /** Seconds actually observed between trades; null before the second trade. */
  periodSeconds: number | null
  nextExecutionBlock: number | null
  valueUsd: number | null
  budgetUsd: number | null
  fundingBalance: string | null
  fundingUsd?: number | null
  /** An open-ended order's projected slice of the wallet it shares with the owner's other open-ended orders selling the same asset. */
  fundingShare?: string | null
  fundingShareUsd?: number | null
  fundingPool?: DcaFundingPool | null
  scheduleBlock?: number
  scheduleIndex?: number | null
  who?: AccountRef
}

/** The wallet balance a set of open-ended DCA orders spends together; they run dry together, at `runsOutSeconds`. */
export interface DcaFundingPool {
  balance: string
  orders: number
  perDay: string | null
  perDayUsd: number | null
  runsOutSeconds: number | null
  siblings: { id: number; intentId?: string; assetOut: AssetRef }[]
}

export interface OpenLimitOrder {
  intentId: string
  seq: number
  who: AccountRef
  assetIn: AssetRef
  assetOut: AssetRef
  amountIn: string
  amountOut: string
  filledIn: string
  filledOut: string
  remainingIn: string
  remainingOut: string
  fills: number
  partial: boolean
  /** assetOut units per one assetIn unit, on the amounts as placed. */
  limitPrice: number | null
  valueUsd: number | null
  placedBlock: number
  placedIndex: number | null
  timestamp: string
  deadline: string | null
}

export interface AddressAlias {
  accountId: string | null
  evmAddress: string | null
  primaryProfile: string
  relationship: string
  confidence: number
}

export interface ProxyRelation { account: AccountRef; proxyType: string; delay: number }
export interface AccountProxyInfo {
  isPure: { creator: AccountRef; proxyType: string; blockHeight: number; extrinsicIndex: number | null; timestamp: string } | null
  delegates: ProxyRelation[]
  delegatorOf: ProxyRelation[]
}
export interface PendingMultisigOp { callHash: string; depositor: AccountRef; approvals: AccountRef[]; sinceBlock: number }
export interface MultisigInfo { threshold: number; signatories: AccountRef[]; pending: PendingMultisigOp[] }
export interface MultisigMembership { account: AccountRef; threshold: number; signatories: number }

/**
 * One account's whole interpreted record. Every section below is scoped to the
 * account's RELATED SET (`relatedAccountIds`), not to the queried id alone.
 * Under `summary=1` the key shape is identical: the omitted sections come back
 * empty or null rather than missing.
 */
export interface AddressDetail {
  input: string
  kind: string
  accountId: string
  emoji?: string
  emojiName?: string
  emojiUrl?: string
  evmAddress: string | null
  /** Hydration SS58 (prefix 63). */
  ss58: string
  ss58Polkadot: string
  tag: TagRef | null
  identity: AccountIdentity | null
  profile?: ProfileRef | null
  relatedAccountIds: string[]
  aliases: AddressAlias[]
  balances: AddressBalance[]
  topAssets: { asset: AssetRef; valueUsd: number }[]
  portfolioUsd: number
  /** Present only for holders whose own token dominates the balance sheet. */
  portfolioExHdxUsd?: number
  tradingVolumeUsd?: number
  liquidationVolumeUsd?: number
  /** Protocol revenue the account GENERATED (fees it paid, penalties, interest) — not its income. */
  revenueUsd?: number
  /** User Revenue: what the account EARNED, net (borrow interest and fees paid subtracted), all time. null = not yet published, never 0; may be 0 or negative once published. */
  userRevenueUsd?: number | null
  /** The User Revenue holder class (user | protocol | unattributed); a non-user page carries no figure. */
  holderClass?: string
  moneyMarket: MoneyMarketPosition[]
  liquidityPositions?: LpPosition[]
  farmRewards?: FarmRewards
  moneyMarketRewards?: MoneyMarketRewards
  rewardsProgram?: AccountRewardsProgram
  activeDcas?: ActiveDca[]
  openLimitOrders?: OpenLimitOrder[]
  /** null under `summary=1` — these are live node reads. */
  proxy?: AccountProxyInfo | null
  multisig?: MultisigInfo | null
  multisigMemberships?: MultisigMembership[]
  /** Present only for a deployed EVM contract. Large; not mirrored field by field. */
  contract?: unknown
  portfolioSeries?: number[]
  portfolioSeriesExHdx?: number[]
  portfolioDates?: string[]
  balanceHistory?: unknown[]
}

export interface TopAccountRow {
  account: AccountRef | null
  /** Set instead of `account` on a group row folding many accounts under a system tag. */
  tag: { tagId: string; name: string; color: string; icon: string; memberCount: number } | null
  portfolioUsd: number
  lastBlock: number
  suppliedUsd: number | null
  borrowedUsd: number | null
  healthFactor?: string | null
  identity?: string | null
  simAccount?: string | null
  supplementalMarket?: { marketKey: string; market: string; borrowedUsd: number; healthFactor?: string | null } | null
  sparkline?: number[]
  /** ABSENT means "not established", never 0. */
  activityCount?: number
  activityCountComplete?: boolean
  tradingVolumeUsd?: number
  liquidationVolumeUsd?: number
  revenueUsd?: number
  topAssets?: { asset: AssetRef; valueUsd: number }[]
  otherAssets?: number
}

export interface AccountsPage {
  rows: TopAccountRow[]
  total: number
  /** How many leading rows are provably ordered; absent = the whole ordering is. */
  rankedDepth?: number
}

export interface TabCounts {
  extrinsics: number
  extrinsicsOnBehalf: number
  events: number
  votes: number
}

export interface AccountHistory {
  portfolioSeries: number[]
  portfolioSeriesExHdx?: number[]
  portfolioDates: string[]
  portfolioBlocks?: number[]
  /** Per-asset reconstructions; large, and rendered by the tool that asks for it. */
  balanceHistory: unknown[]
}

/**
 * `/explorer/address/:a/liquidity-history`: every LP position the account's
 * related set held, per bucket of the value chart's grid, stated as the legs a
 * redemption would have returned at the pool state sampled at or before the
 * bucket end and valued at the candle fully closed by then. USD is null (never
 * zero) where a leg has no price.
 */
export interface LiquidityHistoryLeg { asset: AssetRef; amount: string; valueUsd: number | null }
export interface LiquidityHistorySpan { fromBlock: number; fromTime: string | null; toBlock: number | null; toTime: string | null; kind: 'direct' | 'farmed' }
export interface LiquidityHistoryPosition {
  venue: 'omnipool' | 'stableswap' | 'xyk' | 'uniswapv3' | 'gamma'
  /** How the position was held at its last held bucket; `spans` carry every flip. */
  farmed: boolean
  positionId: string | null
  poolKey: string
  shareAsset: AssetRef | null
  spans: LiquidityHistorySpan[]
  /** `i` indexes the shared dates/blocks arrays; only the buckets where the position was held. */
  points: Array<{ i: number; shares: string; legs: LiquidityHistoryLeg[]; valueUsd: number | null; unclaimedRewards?: Array<{ asset: AssetRef; amount: string; valueUsd: number | null }> }>
}
export interface LiquidityHistory {
  stepSec: number
  priceGrain: '1h' | '1d'
  dates: string[]
  blocks: number[]
  /** Sum of every priced position per bucket. */
  valueUsd: number[]
  /** Positions held at the bucket end that are left out of valueUsd for want of a price or a pool state. */
  unpriced: number[]
  /** Priced unclaimed farm rewards of every entry held at the bucket end (settled); NOT in valueUsd. */
  unclaimedRewardsUsd?: number[]
  /** Farm entries held at the bucket end left out of unclaimedRewardsUsd (not stated, or unpriced). */
  rewardsIncomplete?: number[]
  /** Largest last-held value first, unpriced last; capped upstream. */
  positions: LiquidityHistoryPosition[]
  positionsOmitted: number
}

/**
 * `/explorer/address/:address/money-market-history` — per isolated market, the
 * account's reserves at each bucket end (balanceOf at that block, valued at the
 * closed candle; null before `reserveHistoryFrom`, never zero) beside the chain's own
 * getUserAccountData observation as of its block at or before the end.
 */
export interface MoneyMarketHistoryObservation {
  observedAtBlock: number
  timestamp: string | null
  healthFactor: string
  totalCollateralBase: string
  totalDebtBase: string
  availableBorrowsBase: string
  ltv: string
  liquidationThreshold: string
}
export interface MoneyMarketHistoryReserve {
  asset: AssetRef
  aToken: AssetRef | null
  reserveAddress: string
  points: Array<{ i: number; supplied: string; borrowed: string; suppliedUsd: number | null; borrowedUsd: number | null; collateral: boolean | null }>
}
export interface MoneyMarketHistoryMarket {
  marketKey: string
  market: string
  poolAddress: string
  role: 'primary' | 'supplemental'
  stakingBacked: boolean
  points: Array<{
    i: number
    suppliedUsd: number | null
    borrowedUsd: number | null
    netUsd: number | null
    unpriced: number
    observation: MoneyMarketHistoryObservation | null
    eModeCategoryId: number | null
    /** Settled unclaimed incentives under this market at the bucket end; never in the USD above. Absent from an older upstream. */
    unclaimedRewards?: Array<{ asset: AssetRef; amount: string; valueUsd: number | null; settledAtBlock: number | null }>
  }>
  reserves: MoneyMarketHistoryReserve[]
}
export interface MoneyMarketHistory {
  stepSec: number
  priceGrain: '1h' | '1d'
  dates: string[]
  blocks: number[]
  reserveHistoryFrom: { blockHeight: number; time: string | null } | null
  suppliedUsd: Array<number | null>
  borrowedUsd: Array<number | null>
  unpriced: number[]
  /** Priced settled incentives across markets; null before reserveHistoryFrom. Absent from an older upstream. */
  unclaimedRewardsUsd?: Array<number | null>
  rewardsIncomplete?: number[]
  markets: MoneyMarketHistoryMarket[]
  /** The Looper positions the account holds, closed ones included; each one's history is read at its contract's address. */
  loopers?: LooperPositionRef[]
}

export interface ValueEvent {
  blockHeight: number
  eventIndex: number
  extrinsicIndex: number | null
  timestamp: string
  kind: 'transfer-in' | 'transfer-out' | 'swap' | 'liquidity' | 'liquidation' | 'dca' | 'cross-chain' | 'price' | 'other'
  /** SIGNED for a 'price' marker, which annotates a value-line jump no event explains. */
  valueUsd: number
  asset: AssetRef | null
  counterparty: AccountRef | null
  direction?: 'in' | 'out'
  linkable?: boolean
  dcaScheduleId?: number
  dcaTrades?: number
  assetIn?: AssetRef | null
  assetOut?: AssetRef | null
  amount?: string
}

export interface RevenueBreakdown {
  totalUsd: number
  streams: {
    stream: string
    usd: number
    assets: { asset: AssetRef; usd: number }[]
    otherUsd?: number
    otherCount?: number
  }[]
}

/* ============ tags ============ */

/**
 * A tag's aggregate. `/explorer/tag/treasury` is the largest payload on the
 * whole surface (1.5 MB); `summary=1` cuts it to 56 KB by dropping the history,
 * LP and DCA sections.
 */
export interface TagDetail {
  tagId: string
  name: string
  color: string
  note: string
  icon: string
  members: AccountRef[]
  balances: AddressBalance[]
  topAssets: { asset: AssetRef; valueUsd: number }[]
  portfolioUsd: number
  portfolioExHdxUsd?: number
  tradingVolumeUsd?: number
  liquidationVolumeUsd?: number
  /** Protocol revenue the account GENERATED (fees it paid, penalties, interest) — not its income. */
  revenueUsd?: number
  /** User Revenue: what the account EARNED, net (borrow interest and fees paid subtracted), all time. null = not yet published, never 0; may be 0 or negative once published. */
  userRevenueUsd?: number | null
  /** The User Revenue holder class (user | protocol | unattributed); a non-user page carries no figure. */
  holderClass?: string
  moneyMarket: MoneyMarketPosition[]
  liquidityPositions?: LpPosition[]
  activeDcas?: ActiveDca[]
  openLimitOrders?: OpenLimitOrder[]
  portfolioSeries?: number[]
  portfolioSeriesExHdx?: number[]
  portfolioDates?: string[]
  portfolioBlocks?: number[]
  balanceHistory?: unknown[]
}

/* ============ assets, holders, cross-chain ============ */

export type ExplorerAssetType = 'Native' | 'Derivative' | 'Token' | 'Cross-chain'

/** A cross-chain destination — an asset reachable only by selling into it. */
export interface XcDestination {
  platform: string
  oneClickId: string
  symbol: string
  name: string
  decimals: number
  /** The registry key ('zec'); `chainName` is how people write it ('Zcash'). */
  chain: string
  chainName: string
  origin: AssetOrigin
}

export interface AssetListItem extends AssetRef {
  price: number | null
  /** A FRACTION (0.064 = +6.4%), not a percentage. */
  change24h: number | null
  change7d?: number | null
  type?: ExplorerAssetType
  amountUsd: number | null
  holderCount?: number
  sparkline?: number[]
  /** Present ONLY on a cross-chain destination, whose `assetId` is a negative sentinel. */
  xcDestination?: XcDestination
}

/**
 * `/explorer/asset/:id` does NOT 404 on an unknown-but-valid id — it answers a
 * shell of nulls. A tool must say so rather than render the shell as fact.
 */
export interface AssetDetail {
  asset: AssetListItem
  holderCount: number
  dcaCount: number
  limitOrderCount?: number
  totalUsd: number
  priceSeries: number[]
  priceDates?: string[]
  /** Only for an asset that is or was a primary money-market reserve. */
  liquidations?: unknown | null
  liquiditySourceCount?: number
}

export interface HolderRow {
  rank: number
  account: AccountRef | null
  tag: { tagId: string; name: string; color: string; icon: string; memberCount: number } | null
  balance: string
  lastBlock: number
  valueUsd?: number | null
  /** Fraction of the asset's supply. */
  share?: number
}

export interface HoldersPage {
  asset: AssetRef
  holders: HolderRow[]
  /** Rows in the list — a system tag's members fold into one row. */
  total: number
  totalUsd: number
  /** Accounts holding the asset (`get_asset`'s Holders figure). */
  holderCount?: number
}

export interface XcDestinationDetail {
  destination: XcDestination
  /** A REFERENCE price from a venue that lists the asset — never what a swap got. */
  referencePrice: number | null
  referenceSource: string
  swapCount: number
  settledCount: number
  /** Null rather than 0 when nothing has settled. */
  soldUsd: number | null
  deliveredUsd: number | null
  recipientCount: number
  firstAt: string | null
  lastAt: string | null
  soldAssets: { asset: AssetRef; swaps: number; amount: string; valueUsd: number | null }[]
  recent: ActivityRow[]
}

/* ============ pools ============ */

export type PoolKind = 'omnipool' | 'stableswap' | 'xyk' | 'uniswapv3'

export interface PoolCompositionEntry {
  asset: AssetRef
  amount: string
  usd: number | null
  sharePct: number | null
  /** On a pools-index leg that is another listed pool's share (or the aToken over it): the total counts `usd` of it once, in that pool. */
  nested?: { poolId: number; usd: number }
}

export interface PoolListEntry {
  kind: PoolKind
  /** The share/LP asset id; null for the Omnipool and for a v3 pool. */
  poolId: number | null
  /** A concentrated-liquidity pool's contract (kind 'uniswapv3'). */
  address?: string
  name: string
  tvlUsd: number | null
  sharePct: number | null
  composition: PoolCompositionEntry[]
  hasPegs: boolean
  /** Pool (venue) volume over the last 24 h / 7 d before the volume models' cut; null where no model keys the row. */
  volume24hUsd?: number | null
  volume7dUsd?: number | null
  /** 24 h volume over the row's CURRENT TVL, as a ratio (0.96 = 96%); never annualised. */
  volumeTvl24h?: number | null
}

export interface PoolsIndex {
  /** Every listed pool summed, each pool's liquidity once (the `nested` legs out). */
  totalTvlUsd: number | null
  /** What the total leaves out as pool liquidity another listed pool holds. */
  nestedTvlUsd?: number | null
  pools: PoolListEntry[]
  /** The volume models' cut (first unpublished hour, ISO) the rows' volumes end at; null when unavailable. */
  volumeAsOf?: string | null
}

export interface PoolDetailAsset {
  asset: AssetRef
  amount: string
  usd: number | null
  sharePct: number | null
  peg: { num: string; den: string; price: number } | null
  pegSource: { kind: 'value' | 'oracle' | 'mmOracle'; source?: string; period?: string; oracleAsset?: AssetRef; address?: string } | null
}

export interface PoolParamEvent {
  blockHeight: number
  timestamp: string
  kind: 'created' | 'amplification' | 'fee' | 'peg-source' | 'max-peg-update' | 'destroyed'
  summary: string
}

/** `/explorer/pool/:poolId` — a stableswap or XYK pool. A v3 pool has its own route and shape. */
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
  /** Bucketed series; large, and rendered only when a tool asks for history. */
  history?: unknown
}

/* ============ pool state snapshots ============ */

export type PoolSnapshotResolution = 'grid' | 'hour' | 'day' | 'block'

export interface PoolSnapshotPeg { num: string; den: string; price: number }

/** One observation of `/explorer/pool/:poolId/snapshots`: chain storage at exactly `block`. */
export interface PoolSnapshotPoint {
  block: number
  hash: string | null
  /** `YYYY-MM-DD HH:MM:SS` UTC. */
  time: string
  t: number
  /** `hour`/`day` resolution only: the calendar bucket this observation stands for. */
  bucket?: string
  /** Raw integers in the response's `assets` order; null where the observation lacks that asset. */
  reserves: (string | null)[]
  pegs: (PoolSnapshotPeg | null)[] | null
  issuance: string | null
  amplification: number | null
  amplificationRamp: { initial: number; final: number; initialBlock: number; finalBlock: number } | null
  /** Substrate Permill: parts per MILLION. */
  feePermill: number | null
  specVersion: number | null
}

export interface PoolSnapshotCoverage {
  firstObservedBlock: number | null
  lastObservedBlock: number | null
  expected: number
  returned: number
  missingCount: number
  missing: (number | string)[]
  remaining: number
  truncated: boolean
  nextFromBlock: number | null
}

/**
 * `/explorer/pool/:poolId/snapshots` — a stableswap or XYK pool's state as exact
 * observations over a bounded window. The response states its own sampling
 * semantics and coverage; a tool repeats them rather than restating them.
 */
export interface PoolSnapshots {
  kind: 'stableswap' | 'xyk'
  poolId: number
  name: string
  shareToken: AssetRef
  account: AccountRef
  assets: AssetRef[]
  window: { fromBlock: number; toBlock: number }
  resolution: { kind: PoolSnapshotResolution; stepBlocks: number | null; stepSec: number | null; gridBlocks: number }
  semantics: { points: string; reserves: string; missing: string; issuance: string; fee: string }
  coverage: PoolSnapshotCoverage
  points: PoolSnapshotPoint[]
}

/** One requested asset at one `/explorer/omnipool/snapshots` point; raw integers throughout. */
export interface OmnipoolSnapshotAsset {
  reserve: string
  /** Raw H2O, 12 decimals. */
  hubReserve: string
  shares: string
  protocolShares: string
  /** FixedU128-scaled, 1e18 = 100% of the pool's hub reserve. */
  cap: string
  tradable: number
  tradableFlags: string[]
  /** The asset fee its newest qualifying sale out of the pool charged, parts per MILLION, and that sale. */
  assetFee: { permill: number; block: number; eventIndex: number } | null
}

export interface OmnipoolSnapshotPoint {
  block: number
  hash: string | null
  time: string
  t: number
  bucket?: string
  specVersion: number | null
  hub: { reserveTotal: string; assetCount: number }
  /** In the response's `assets` order; null where the asset is not in the pool at this block. */
  assets: (OmnipoolSnapshotAsset | null)[]
}

/**
 * `/explorer/omnipool/snapshots?asset=…` — the Omnipool's state per listed asset
 * as observations over a bounded window, with the listing history that ends a
 * delisted asset. Same window/resolution/coverage contract as PoolSnapshots.
 */
export interface OmnipoolSnapshots {
  kind: 'omnipool'
  name: string
  account: AccountRef
  hubAsset: AssetRef
  assets: AssetRef[]
  listings: { assetId: number; status: 'listed' | 'delisted'; intervals: { listedAt: number | null; removedAt: number | null }[]; firstObservedBlock: number | null; lastObservedBlock: number | null }[]
  window: { fromBlock: number; toBlock: number }
  resolution: { kind: PoolSnapshotResolution; stepBlocks: number | null; stepSec: number | null; gridBlocks: number }
  semantics: { points: string; reserves: string; hub: string; fees: string; listing: string; missing: string }
  coverage: PoolSnapshotCoverage & { assetGaps: { assetId: number; count: number }[] }
  points: OmnipoolSnapshotPoint[]
}

/* ============ money market ============ */

export interface MoneyMarketAccountRow {
  account: AccountRef
  supplyUsd: number
  debtUsd: number
  netWorthUsd: number
  /**
   * The SAME 1e18 scaling as `MoneyMarketPosition.healthFactor`, with the same
   * `'inf'` sentinel — verified live (`"81451985257"` on a position holding
   * $1.2e-6 of collateral against $12.52 of debt, i.e. 8.1e-8). Only `supplyUsd`
   * and `debtUsd` beside it are pre-divided out of their 1e8 base units, so read
   * this one through `formatHealthFactor` like every other health factor.
   */
  healthFactor: string
  blockHeight: number
}

/**
 * `/explorer/money-market`. NOTE: this route carries protocol totals and the
 * riskiest ACCOUNTS — it does not carry per-reserve supply/borrow/caps. Those
 * live on `MoneyMarketPosition.reserves` inside an address or tag detail.
 */
export interface MoneyMarketDashboard {
  totalSupplyUsd: number
  totalDebtUsd: number
  positions: MoneyMarketAccountRow[]
}

/* ============ governance ============ */

export interface GovernanceTrackRef { id: number; name: string }

export interface ReferendumListRow {
  pallet: 'opengov' | 'democracy'
  index: number
  title: string | null
  status: string
  voters: number | null
  blockHeight: number
  timestamp: string
  track: GovernanceTrackRef | null
  /** OpenGov only — a Democracy proposal was tabled from a queue and names no submitter. */
  proposer: AccountRef | null
  enactment: 'ok' | 'failed' | 'unavailable' | null
}

export interface ReferendaPage { total: number; rows: ReferendumListRow[] }

export interface ReferendumTally { ayes: string; nays: string; support: string | null }

/** The chain's own tally, with the provenance that says whether it still holds. */
export interface OnChainTally extends ReferendumTally {
  final: boolean
  blockHeight: number
  timestamp: string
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

export interface ReferendumTimelineEntry {
  event: string
  blockHeight: number
  extrinsicIndex: number | null
  timestamp: string
  outcome?: 'ok' | 'failed' | 'unavailable'
  scheduled?: { depth: number; state: 'ran' | 'pending' | 'cancelled' | 'dropped' }
}

export interface ReferendumTrackRef {
  id: number
  name: string
  /** Parachain BLOCK counts — turn them into durations with `nominalBlockSec`. */
  preparePeriod: number
  decisionPeriod: number
  confirmPeriod: number
  minEnactmentPeriod: number
  decisionDeposit: string
}

/** The pallet's CURRENT tally from chain storage — conviction-weighted, delegation included. */
export interface LiveReferendumTally {
  ayes: string
  nays: string
  /** Support counts aye PLUS abstain capital; nay is excluded. */
  support: string
  electorate: string | null
}

export interface ReferendumDetail {
  pallet: 'opengov' | 'democracy'
  index: number
  title: string | null
  proposer: AccountRef | null
  track: number | null
  proposalHash: string | null
  proposalCall: {
    pallet: string
    callName: string
    args?: unknown
    encoded: string | null
    byteLength: number
    decodeError: string | null
  } | null
  status: string
  enactment: 'ok' | 'failed' | 'unavailable' | null
  submittedAt: { blockHeight: number; extrinsicIndex: number | null; timestamp: string } | null
  concludedAt: { blockHeight: number; extrinsicIndex: number | null; timestamp: string } | null
  /** The asset the tally is denominated in (HDX). */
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
  timelineTruncated?: boolean
  trackInfo: ReferendumTrackRef | null
  liveTally: LiveReferendumTally | null
  /** Phase progress against the track's periods. Shape not mirrored field by field. */
  progress?: unknown
  /** The forum record (description post, thread, counts); null while the forum store loads, absent on an older api. */
  forum?: SubjectForumRef | null
}

/* ============ revenue ============ */

/**
 * `/explorer/revenue/users/summary`: net User Revenue (what users earn) over the
 * last 24 / 168 / 720 CLOSED hours through `publishedThrough`, and all time. A
 * window not fully folded is null, never 0. Not additive with protocol revenue.
 */
export interface UserRevenueSummary {
  totals: { day: number | null; week: number | null; month: number | null; allTime: number | null }
  /** ISO end of the newest folded hour. */
  publishedThrough: string | null
  firstHour: string | null
  complete: boolean
  unpricedCells: number
  unmeasured: { id: string; label: string; reason: string }[]
}

/** `t` is UNIX SECONDS, not a ClickHouse timestamp. */
export interface RevenuePoint { t: number; usd: number }

export interface RevenueDashboard {
  totals: { day: number; week: number; month: number; allTime: number }
  history: {
    range: string
    bucketSeconds: number
    series: { stream: string; points: RevenuePoint[] }[]
  }
  /** `share` is a FRACTION (0.4289 = 42.89%) — not the percent units `sharePct` carries. */
  breakdown: { stream: string; usd: number; share: number }[]
  topAccounts: { account: AccountRef; usd: number }[]
  /** ISO-8601 with a `Z` (`"2026-09-18T14:08:35.000Z"`), not the usual zone-less ClickHouse string. */
  asOf: string
}

/** `t` is UNIX SECONDS. */
export interface StakerPoint { t: number; hdx: number; usd: number }

export interface StakerDistributions {
  range: string
  bucketSeconds: number
  series: { pot: 'staking' | 'gigahdx' | 'gigarwd'; points: StakerPoint[] }[]
  totals: { hdx: number; usd: number }
  allTime: { hdx: number; usd: number }
}

/* ============ trading volume ============ */
//
// The explorer's volume routes (api/src/routes/volume.ts, services/volumeHistory.ts
// and accountVolumeHistory.ts). Three definitions, never mixed: ROUTED volume
// (every trade once, netted across its route), VENUE/POOL volume (every fill once
// in its pool — sums to more than routed), ASSET volume (an asset's own legs, sold
// plus bought), and per-account TRADING volume (the netted per-trade model).
// Every window ends at `asOf`, the models' cut (first unpublished hour, ISO).

/** One window's figure with the same span immediately before; `changePct` is a PERCENT, null without a prior. */
export interface VolumeWindowStat { volumeUsd: number; prevUsd: number; changePct: number | null }
export interface VolumeKpis { d1: VolumeWindowStat; d7: VolumeWindowStat; d30: VolumeWindowStat }

/** `{ stepSec, buckets, series }` — the chart this server never prints raw. */
export interface VolumeChart { stepSec: number; buckets: string[]; series: Record<string, (number | null)[]> }

/** `/explorer/address/:a/volume-history` and `/explorer/tag/:t/volume-history`. */
export interface AccountVolumeHistory {
  stepSec: number
  buckets: { ts: string; endTs: string; blockHeight: number; volumeUsd: number; trades: number }[]
  /** Trailing 24 h / 7 d / 30 d before the newest indexed block, and all time — never windowed. */
  totals: { d1: number; d7: number; d30: number; all: number }
  asOfBlock: number | null
}

/** `/explorer/volume`. */
export interface PlatformVolume {
  asOf: string | null
  range: string
  routed: VolumeKpis
  routedTrades: { d1: number; d7: number; d30: number }
  venues: { venue: string; kpis: VolumeKpis }[]
  venueTotal: VolumeKpis
  chart: VolumeChart
  topPools: { venue: string; name: string; poolId: number | null; address: string | null; volume7dUsd: number; tvlUsd: number | null; volumeTvl7d: number | null }[]
  /** `sharePct`: percent of `venueTotal.d7` the asset was a side of; sums to ~200 %. */
  topAssets: { asset: AssetRef; volume7dUsd: number; sharePct: number }[]
  topTraders: { account: AccountRef; volume7dUsd: number; trades: number }[]
  tradersWindow: { fromBlock: number; toBlock: number; asOfBlock: number | null } | null
}

/** `/explorer/asset/:id/volume`. */
export interface AssetVolume {
  assetId: number
  assetIds: number[]
  assets: AssetRef[]
  asOf: string | null
  kpis: VolumeKpis
  byVenue: { venue: string; d1: number; d7: number; d30: number }[]
  allTimeUsd: number
  /** Ratios (1.14 = 114%) over the mean pooled value of the counted ids. */
  volumeTvl: { d7: number | null; d30: number | null; meanTvl7dUsd: number | null; meanTvl30dUsd: number | null }
  chart: VolumeChart
}

/** `/explorer/omnipool/volume` and `/explorer/pool/:id/volume`. */
export interface PoolVolume {
  venue: string
  poolKey: string
  asOf: string | null
  kpis: VolumeKpis
  fees: Record<'d1' | 'd7' | 'd30', { lpUsd: number; protocolUsd: number }>
  fills: { d1: number; d7: number; d30: number }
  allTime: { volumeUsd: number; lpFeeUsd: number; protocolFeeUsd: number; fills: number }
  tvlUsd: number | null
  meanTvl7dUsd: number | null
  /** Ratios: 24 h over CURRENT TVL, 7 d over the 7-day mean TVL. */
  volumeTvl: { d1: number | null; d7: number | null }
  feeApr7dPct: number | null
  chart: VolumeChart
  stackAssets?: AssetRef[]
}

/* ============ forum ============ */

/**
 * The forum the explorer serves under /explorer/forum/ (forumRead.ts). Every
 * string field below that a person wrote — titles, excerpts, bodies, labels,
 * legacy names — is hostile input and reaches a reply only through
 * format/untrusted.ts.
 */
export interface ForumAuthor { account: AccountRef | null; legacyName: string | null }

export interface DiscussionRow {
  postId: string
  title: string
  excerpt: string
  labels: string[]
  author: ForumAuthor
  /** ISO 8601 with a zone, unlike the ClickHouse timestamps elsewhere. */
  createdAt: string
  lastActivityAt: string
  editedAt: string | null
  commentsCount: number
  linked: string[]
  source: { name: 'subsquare' } | null
  hasPoll: boolean
}

export interface DiscussionsPage { generation: string; total: number; rows: DiscussionRow[]; nextCursor: string | null }

/** A hidden or deleted post: no title and no body, by design. */
export interface ForumPostStub { postId: string; kind: string; hidden: true; hiddenReason: string; deleted: boolean; createdAt: string }

export interface ForumPostDetail {
  postId: string
  kind: string
  title: string
  body: string
  /** 'markdown', or 'html' for some imported bodies. */
  bodyFormat: string
  tldr: string
  labels: string[]
  linked: string[]
  author: ForumAuthor
  authority: string
  revision: number
  createdAt: string
  editedAt: string | null
  lastActivityAt: string
  commentsCount: number
  updatesCount: number
  /** The thread a reader of this post sees: its own, or a linked subject's merged thread. */
  threadKey: string
  source: { name: 'subsquare'; id: string; cid: string | null; removed: boolean } | null
  poll: unknown
  locked: boolean
  /** Image URL in the body → our `/ipfs/<cid>` copy (forumRead mediaMapFor). */
  media?: Record<string, string>
  hidden: false
}

export interface ForumComment {
  commentId: string
  parentId: string | null
  replyToId: string | null
  /** Null on a deleted comment. */
  author: ForumAuthor | null
  /** Null on a hidden or deleted comment: a stub that keeps the thread's shape. */
  body: string | null
  bodyFormat: string
  hidden: boolean
  hiddenReason: string | null
  deleted: boolean
  createdAt: string
  editedAt: string | null
  /** On a referendum thread: the author's standing vote there. Raw HDX units. */
  position: { side: string; conviction: string | null; balance: string; weighted: string } | null
  /** Image URL in the body → our `/ipfs/<cid>` copy (forumRead mediaMapFor). */
  media?: Record<string, string>
  replies: ForumComment[]
}

export interface ForumThread {
  requested: string
  threadKey: string
  /** Top-level comments matching the filter (replies are nested under them). */
  total: number
  rows: ForumComment[]
  /** A referendum proposer's Updates, oldest first; never paged. */
  updates: ForumComment[]
  /** Opaque keyset cursor for the same `sort`; null on the last page. */
  nextCursor: string | null
  positionsComplete: boolean | null
  locked: boolean
}

export interface AccountForumItem {
  type: 'post' | 'comment'
  id: string
  threadKey: string
  title: string | null
  excerpt: string
  createdAt: string
}

export interface AccountForumPage { total: number; rows: AccountForumItem[]; nextCursor: string | null }

/** `forum` on a referendum detail; null while the forum store loads. */
export interface SubjectForumRef {
  postId: string
  threadKey: string
  commentsCount: number
  hasDescription: boolean
  authority: string | null
  source: { name: 'subsquare' } | null
}

import { createHash } from 'node:crypto'
import { keccakAsHex, xxhashAsU8a } from '@polkadot/util-crypto'
import { u8aConcat, u8aToHex } from '@polkadot/util'
// base58 is shared (chainPrimitives): a divergent leading-zero rule produces a
// wrong SS58 address that still looks like one. Re-exported so this module's own
// readers keep one import surface.
import { base58Encode } from './chainPrimitives.ts'
export { base58Decode, base58Encode } from './chainPrimitives.ts'

// Pure domain layer for the Wormhole NTT backing monitor: the log/payload
// parsers, the origin-chain decoders, the de-trim arithmetic, the Wormholescan
// normalizer and the backing classifier. Nothing here touches ClickHouse, the
// network or module state, so every rule below is testable against real bytes.
//
// Hydration bridges these assets with Wormhole NTT (Native Token Transfers),
// not the Portal token bridge. One NttManager per asset runs in BURNING mode on
// Hydration's EVM; the origin chain's manager runs in LOCKING mode and holds the
// custody the Hydration supply is a claim on. Every origin manager registers
// exactly one peer — Hydration — so per asset, in raw units:
//
//   locked == issuance + inflightIn + inflightOut + queued + residual
//
// `residual > 0` is benign: origin custody was seeded above the pre-NTT supply
// it had to back. `residual < 0` means minted supply exceeds backing, which is
// the condition this monitor exists to catch.
//
// `queued` is the third state between "in flight" and "settled": the origin
// manager runs an inbound rate limiter, so a transfer can be burned here AND
// redeemed at the peer yet still held in custody until its release window
// opens. Wormholescan reports such an operation as completed, so without this
// term the amount reads as unexplained custody surplus.

// ───────────────────────────── response shapes ─────────────────────────────

export type WormholeStatus = 'ok' | 'surplus' | 'attention' | 'deficit' | 'unverified' | 'unconfigured'
export type WormholeChainFamily = 'evm' | 'solana' | 'sui' | 'near'

// The shared account descriptor, narrowed to the two fields this module can
// state without importing the explorer's identity graph. The service fills it
// with the full `accountRef()` object — identity, tag, icon and all — so a pill
// renders a bridge counterparty exactly as every other account surface does.
export interface WormholeAccountRef {
  accountId: string
  address: string
}

// One rate-limiter leg as a fuse: how much value may still cross before the
// limiter starts holding transfers, expressed at the Hydration asset's own
// precision whatever units the chain it was read from keeps it in.
export interface WormholeFuse {
  limit: string            // raw integer, asset decimals
  capacity: string         // live capacity now, raw, asset decimals
  utilizationPct: number   // (limit − capacity) / limit × 100, clamped 0…100
  durationSec: number      // the window the limit refills over, read not assumed
  lastConsumedAt: string | null
}

// The four legs an asset's transfers pass through. Direction names are
// Hydration-centric: `in` is the origin manager's OUTBOUND limiter (the peer
// chain letting value leave towards Hydration) and `out` is its INBOUND limiter
// (the release leg of a Hydration exit — the one that held sUSDS). The two
// local legs are read for honesty; Hydration's own managers are deliberately
// uncapped, so the origin side carries every real fuse.
export interface WormholeAssetLimits {
  in: WormholeFuse | null
  out: WormholeFuse | null
  localOut: WormholeFuse | null
  localIn: WormholeFuse | null
}

export interface WormholeAssetRow {
  assetId: string
  symbol: string
  decimals: number
  originChainId: number
  originChainName: string
  originToken: string | null
  manager: string
  mode: 'burning' | 'locking' | null
  pausedLocal: boolean | null
  pausedOrigin: boolean | null
  peer: string | null
  // Null where the origin chain is unconfigured or went unread this cycle.
  limits: WormholeAssetLimits | null
  // GROSS supply, exactly as `Tokens.TotalIssuance` / `totalSupply()` report it.
  issuance: string | null
  // The part of that supply sitting at the dead address (0x…dEaD), which the
  // parity equation subtracts: `locked = (issuance − burned) + inflightIn +
  // inflightOut + queued + residual`. Gap-closing mints are sent there, no key
  // exists for the account, so those tokens can never be bridged back and need
  // no custody. Null where the read failed; 0 for every asset with none.
  //
  // Distinct from `flows.burnedOut`, which counts supply burned by an OUTBOUND
  // bridge transfer — that one still has custody behind it on the origin chain.
  burned: string | null
  locked: string | null
  inflightIn: string | null
  inflightOut: string | null
  inflightCount: number | null
  // Held by the origin manager's inbound rate limiter. Null where the origin
  // could not be read, or where its family has no queue reader yet (Sui).
  queued: string | null
  queuedCount: number | null
  residual: string | null
  flows: { mintedIn: string; burnedOut: string; nonNtt: string | null }
  issuanceUsd: number | null
  lockedUsd: number | null
  residualUsd: number | null
  status: WormholeStatus
  statusDetail: string
  transfers14d: { out: number; in: number }
  // ── multi-peer model (additive) ──
  //
  // `originChainId`/`originToken`/`peer` above stay the PRIMARY origin — the
  // registry's `wh` location, or (for an asset with none) the chain derived from
  // its peers — and `limits` that origin's legs. They are no longer the whole
  // backing: `locked` is the SUM over every lockbox (custody on each locking
  // peer, plus Hydration's own custody when Hydration is the locking side), and
  // `issuance` the SUM over every spoke (Hydration's TotalIssuance when Hydration
  // mints, plus each burning peer's supply). Every chain is one entry of `peers`.
  /** Hydration's own side: `spoke` when its manager mints/burns, `lockbox` when it locks. */
  hydrationRole: 'lockbox' | 'spoke' | null
  /** Hydration's own custody, at asset decimals, when it is the lockbox; else null. */
  hydrationLocked: string | null
  /** The token Hydration's manager answers for (ERC-20 precompile or Erc20 contract). */
  hydrationToken: string | null
  /** Every chain the Hydration manager has a peer on, primary first. */
  peers: WormholePeerRow[]
  /** How many of the asset's chains hold custody, Hydration included. */
  lockboxCount: number
}

export interface WormholeTokenRef {
  /** In its chain's own notation (EVM address, Solana mint, Sui coin type). */
  address: string
  name: string | null
  symbol: string | null
  decimals: number | null
}

/**
 * The four rate-limiter legs between Hydration and ONE peer chain. The two
 * peer legs are the peer manager's own; the two Hydration legs are Hydration's
 * manager's — its inbound limit is per source chain, its outbound limit one for
 * every destination.
 */
export interface WormholePeerLimits {
  /** The peer's OUTBOUND limiter — value leaving the peer chain (toward Hydration). */
  peerOut: WormholeFuse | null
  /** The peer's INBOUND limiter for Hydration — the release leg of a Hydration exit there. */
  peerIn: WormholeFuse | null
  /** Hydration's INBOUND limiter for this chain. */
  hydrationIn: WormholeFuse | null
  /** Hydration's OUTBOUND limiter, shared by every destination. */
  hydrationOut: WormholeFuse | null
}

export interface WormholePeerRow {
  chainId: number
  chainName: string
  family: WormholeChainFamily
  layer: WormholeChainLayer | null
  /** What custody on this chain additionally rests on; null for an L1. */
  riskNote: string | null
  /** The registry origin (or the derived primary origin). */
  primary: boolean
  /** The peer manager, in its chain's notation. */
  manager: string
  mode: 'locking' | 'burning' | null
  role: 'lockbox' | 'spoke' | null
  token: WormholeTokenRef | null
  /** At asset decimals: custody for a lockbox, gross supply for a spoke. Null when unread. */
  balance: string | null
  balanceUsd: number | null
  /** A spoke's supply at the dead address; null when unread or a lockbox. */
  burned: string | null
  paused: boolean | null
  /** The chain has a read endpoint. */
  configured: boolean
  /** Read on this cycle rather than carried over. */
  fresh: boolean
  asOf: string | null
  limits: WormholePeerLimits | null
  inflightIn: string | null
  inflightOut: string | null
  inflightCount: number | null
  /** Held by the PEER's inbound limiter (a Hydration exit toward it). */
  queued: string | null
  /** Held by HYDRATION's inbound limiter (an arrival from it). */
  queuedHydration: string | null
  /** Every indexed transfer between Hydration and this chain, at asset decimals. */
  flows: { received: string | null; sent: string; net: string | null; transfersIn: number; transfersOut: number }
  /** Lockboxes only: what it can release now, against the flows through Hydration. */
  payout: { capacity: string | null; potential: string | null; coversPotential: boolean | null; baseline: string | null } | null
  status: 'ok' | 'attention' | 'unverified' | 'unconfigured'
  statusDetail: string
  /** Index vs live `getPeer`: confirmed, index-only, live-only, mismatch. */
  evidence: PeerEvidence | null
  /** The first registration of this peer, from the Hydration manager's PeerUpdated log. */
  since: { blockHeight: number; timestamp: string; extrinsicIndex: number | null; origin: NttChangeOrigin } | null
  /** Registrations on this chain so far (a re-pointed peer has more than one). */
  changes: number
  /** The peer's own transceiver, as Hydration's transceiver registered it. */
  transceiverPeer: string | null
  /** Other chains the PEER manager has peers on — custody shared beyond Hydration. */
  alsoPeers: number[]
}

/** One custody, flattened across assets — the Security page's lockbox list. */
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
  // Outbound only: counted in flight because its destination — the one
  // authority for it (NEAR) — did not confirm it executed or pending this
  // cycle. A shortfall such sends could explain is not graded.
  unresolved?: true
}

export interface WormholeTransferRow {
  direction: 'in' | 'out'
  assetId: string
  symbol: string
  amount: string
  amountUsd: number | null
  account: string | null
  // Additive companion to `account`: the pill-ready descriptor, so the surface
  // renders an address the same way every other account surface does.
  accountRef: WormholeAccountRef | null
  counterpartyChainId: number
  blockHeight: number
  eventIndex: number
  extrinsicIndex: number | null
  timestamp: string
  sequence: string | null
  /** The token on the counterparty chain (e.g. Robinhood's own WETH), from the peer it travelled through. */
  counterpartyToken: WormholeTokenRef | null
}

// A transfer the origin chain has redeemed but its rate limiter still holds.
// The digest is the NTT message identity the origin manager keys the queue by;
// it is not a transaction hash and no explorer resolves it.
export interface WormholeQueuedRelease {
  digest: string
  assetId: string
  symbol: string
  amount: string
  amountUsd: number | null
  chainId: number
  recipient: string | null
  queuedAt: string | null
  releasableAt: string | null
  releasable: boolean
  /** `out`: a Hydration exit held by the peer's limiter (`chainId` is the peer). `in`: an arrival held by Hydration's own limiter (`chainId` is Hydration, `fromChainId` the source). */
  direction: 'in' | 'out'
  fromChainId: number
}

export interface WormholeChainState {
  chainId: number
  name: string
  family: WormholeChainFamily
  configured: boolean
  ok: boolean
  asOf: string | null
  /** From the chain table; null for a chain it does not know. */
  layer?: WormholeChainLayer | null
}

export interface WormholeBridgeDetail {
  assets: WormholeAssetRow[]
  inflight: WormholeInflightOp[]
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
  /** Every custody across every asset (additive): each peer lockbox, and Hydration's own where it locks. */
  lockboxes: WormholeLockboxRow[]
  scan: { configured: boolean; ok: boolean; asOf: string | null }
  hydrationChainId: number
  asOf: string | null
  indexedThrough: { block: number; at: string } | null
  // How far the indexed head trailed wall clock when the snapshot pinned
  // issuance to it, and whether that exceeded INDEX_STALE_AFTER_MS — the reason
  // a shortfall row reads `unverified`. Null before the first snapshot.
  indexLagSec: number | null
  indexBehind: boolean
}

export interface WormholeSummary {
  assets: number
  lockedUsd: number | null
  issuanceUsd: number | null
  inflightCount: number | null
  inflightUsd: number | null
  queuedCount: number | null
  queuedUsd: number | null
  worstStatus: WormholeStatus
  deficitUsd: number | null
  surplusUsd: number | null
  asOf: string | null
  /** The snapshot's indexed head was older than INDEX_STALE_AFTER_MS when read. */
  indexBehind: boolean
  /** Custodies across all assets, Hydration's own included. */
  lockboxCount: number
  /** Lockboxes whose payout check reads `attention`. */
  lockboxAttention: number
}

// ───────────────────────────── chain identity ─────────────────────────────

// Hydration's own Wormhole chain id. Discovered per cycle from the managers'
// `chainId()` so a redeployment cannot silently invalidate it; this is only the
// value used until the first successful read.
export const HYDRATION_WORMHOLE_CHAIN_ID = 73

// Wormhole numbers chains itself. Only the family matters to the read recipes:
// Solana is chain 1, Sui is chain 21, NEAR is chain 15, and everything else
// Hydration carries is an EVM chain reachable by JSON-RPC. An unknown future id with a configured
// endpoint is treated as EVM rather than skipped.
export function wormholeChainFamily(chainId: number): WormholeChainFamily {
  if (chainId === 1) return 'solana'
  if (chainId === 15) return 'near'
  if (chainId === 21) return 'sui'
  return 'evm'
}

/**
 * How a chain secures what is locked on it, as far as a reader of the backing
 * needs to know: an L1 answers for its own state, an L2 also leans on its
 * sequencer and its settlement bridge, and `other` is a chain with its own
 * validator set that is neither.
 */
export type WormholeChainLayer = 'l1' | 'l2' | 'other'

export interface WormholeChainInfo {
  name: string
  family: WormholeChainFamily
  /** The chain's own EVM chain id, where it has one. */
  evmChainId: number | null
  layer: WormholeChainLayer
  /**
   * A keyless public endpoint good enough for a once-a-minute multicall. Chains
   * without one are read only when the deployment supplies an endpoint in
   * WORMHOLE_ORIGIN_RPC_URLS (Ethereum/Solana/Sui/Base: their public endpoints
   * refuse or throttle the reads this monitor makes).
   */
  publicRpc: string | null
  /** One clause on what custody on this chain additionally depends on; null for an L1. */
  riskNote: string | null
  /** Address-page URL prefix on the chain's own explorer; null where there is none to link. */
  explorer: string | null
}

/**
 * Every Wormhole chain the monitor knows by name, and the ONE place a chain's
 * read endpoint is configured. A peer on a chain missing here is still found
 * (peers are discovered from the managers' own events) and still listed — it
 * is named by its number and marked unverified until it has an endpoint.
 *
 * Robinhood is 72 (its core bridge answers `chainId() = 0x48`), directly
 * below Hydration's own 73, so the two are easy to transpose. HyperEVM is 47.
 */
export const WORMHOLE_CHAINS: Readonly<Record<number, WormholeChainInfo>> = {
  1: { name: 'Solana', family: 'solana', evmChainId: null, layer: 'l1', publicRpc: null, riskNote: null, explorer: 'https://orbmarkets.io/address/' },
  2: { name: 'Ethereum', family: 'evm', evmChainId: 1, layer: 'l1', publicRpc: null, riskNote: null, explorer: 'https://etherscan.io/address/' },
  // NEAR: ZEC (zec.omft.near, NEAR Intents' omni token) arrives from here.
  15: { name: 'NEAR', family: 'near', evmChainId: null, layer: 'l1', publicRpc: 'https://near.drpc.org', riskNote: null, explorer: 'https://nearblocks.io/address/' },
  21: { name: 'Sui', family: 'sui', evmChainId: null, layer: 'l1', publicRpc: null, riskNote: null, explorer: 'https://suivision.xyz/object/' },
  30: {
    name: 'Base', family: 'evm', evmChainId: 8453, layer: 'l2', publicRpc: null,
    riskNote: 'Base is an Ethereum L2. Tokens locked there also depend on its operator and its bridge to Ethereum',
    explorer: 'https://basescan.org/address/',
  },
  47: {
    name: 'HyperEVM', family: 'evm', evmChainId: 999, layer: 'other', publicRpc: 'https://rpc.hyperliquid.xyz/evm',
    riskNote: "HyperEVM is Hyperliquid's own chain. Tokens locked there depend on Hyperliquid's validators, not on Ethereum",
    explorer: 'https://hyperevmscan.io/address/',
  },
  72: {
    name: 'Robinhood', family: 'evm', evmChainId: 4663, layer: 'l2', publicRpc: 'https://rpc.mainnet.chain.robinhood.com',
    riskNote: 'Robinhood is an Ethereum L2. Tokens locked there also depend on its operator and its bridge to Ethereum',
    explorer: 'https://robinhoodchain.blockscout.com/address/',
  },
  73: { name: 'Hydration', family: 'evm', evmChainId: 222222, layer: 'other', publicRpc: null, riskNote: null, explorer: null },
}

/** A chain's explorer page for an address/object on it, or null. */
export function wormholeExplorerUrl(chainId: number, address: string | null | undefined): string | null {
  const base = WORMHOLE_CHAINS[chainId]?.explorer
  return base && address ? base + encodeURIComponent(address) : null
}

/** A chain's display name from the table, or its number when it is not in it. */
export function wormholeChainName(chainId: number): string {
  return WORMHOLE_CHAINS[chainId]?.name ?? `Wormhole chain ${chainId}`
}

/**
 * The read endpoint per Wormhole chain: the table's public endpoint where it has
 * one, overridden (or extended) by the deployment's WORMHOLE_ORIGIN_RPC_URLS
 * map. The deployment's value always wins, so a keyed endpoint can replace a
 * throttled public one without a code change.
 */
export function resolveOriginRpcUrls(configured: ReadonlyMap<number, string>): Map<number, string> {
  const out = new Map<number, string>()
  for (const [id, info] of Object.entries(WORMHOLE_CHAINS)) {
    if (info.publicRpc && Number(id) !== HYDRATION_WORMHOLE_CHAIN_ID) out.set(Number(id), info.publicRpc)
  }
  for (const [id, url] of configured) out.set(id, url)
  return out
}

// ───────────────────────────── hex helpers ─────────────────────────────

const stripHex = (hex: string): string => (hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex).toLowerCase()

export function hexToBytes(hex: string): Uint8Array {
  const body = stripHex(hex)
  if (body.length % 2 !== 0 || /[^0-9a-f]/.test(body)) return new Uint8Array()
  return Uint8Array.from(Buffer.from(body, 'hex'))
}

export function bytesToHex(bytes: Uint8Array): string {
  return `0x${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex')}`
}

const bigintAt = (bytes: Uint8Array, offset: number, length: number): bigint => {
  let n = 0n
  for (let i = 0; i < length; i++) n = (n << 8n) | BigInt(bytes[offset + i] ?? 0)
  return n
}

// ─────────────────────── substrate storage keys ───────────────────────
// orml-tokens keys its currency maps with Twox64Concat over the SCALE-encoded
// u32 asset id. Deliberately reimplemented here rather than taken from
// chainPrimitives, so the layout stays pinned by this module's own tests.

const u32Le = (n: number): Uint8Array => new Uint8Array([n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff])
const twox64Concat = (b: Uint8Array): Uint8Array => u8aConcat(xxhashAsU8a(b, 64), b)

export function storagePrefix(pallet: string, item: string): string {
  return u8aToHex(u8aConcat(xxhashAsU8a(pallet, 128), xxhashAsU8a(item, 128)))
}

export function tokensTotalIssuanceKey(assetId: number): string {
  return storagePrefix('Tokens', 'TotalIssuance') + u8aToHex(twox64Concat(u32Le(assetId))).slice(2)
}

// A u128 storage value is little-endian SCALE. An unreadable key must surface as
// null (unknown), never as 0n (a claim that the asset has no supply).
export function decodeU128Le(hex: string | null | undefined): bigint | null {
  if (!hex) return null
  const bytes = hexToBytes(hex)
  if (bytes.length < 16) return null
  let n = 0n
  for (let i = 15; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i])
  return n
}

// ─────────────────────── EVM call encoding ───────────────────────

export const EVM_SELECTOR = {
  mode: '0x295a5212',            // mode()
  token: '0xfc0c546a',           // token()
  chainId: '0x9a8a0592',         // chainId()
  isPaused: '0xb187bd26',        // isPaused()
  getPeer: '0xc128d170',         // getPeer(uint16)
  balanceOf: '0x70a08231',       // balanceOf(address)
  // IRateLimiter, from the verified NttManager ABI:
  //   getInboundQueuedTransfer(bytes32 digest)
  //     → (TrimmedAmount amount /*uint72*/, uint64 txTimestamp, address recipient)
  //   rateLimitDuration() → uint64 (seconds)
  getInboundQueuedTransfer: '0xfd96063c',
  rateLimitDuration: '0x74aa7bfc',
  // isMessageExecuted(bytes32 digest) → bool. The receiving manager's own record
  // that it consumed a message, and the only redemption authority that cannot
  // disagree with the custody balance read in the same pass.
  isMessageExecuted: '0x396c16b7',
  // Rate-limiter views. The `getCurrent*Capacity` pair is the only honest
  // source for headroom: the struct's own capacity field is the capacity AT THE
  // LAST TRANSFER and does not include the refill since. getOutboundLimitParams
  // is declared `pure` in the ABI even though it reads storage; it answers over
  // eth_call regardless.
  getCurrentOutboundCapacity: '0xf5cfec18',
  getOutboundLimitParams: '0x86e11ffa',
  getCurrentInboundCapacity: '0x02717250',
  getInboundLimitParams: '0xd788c147',
  // Plain ERC-20 views, for a peer token's identity and a spoke's supply.
  name: '0x06fdde03',
  symbol: '0x95d89b41',
  decimals: '0x313ce567',
  totalSupply: '0x18160ddd',
  // WormholeTransceiver.nttManager() — which manager a transceiver serves.
  nttManager: '0x24fb21db',
} as const

/**
 * An ABI `string` return value. Null for anything that is not one — a token
 * answering with a bytes32 symbol (the old MKR style) is read as the
 * NUL-trimmed ASCII of that word instead.
 */
export function decodeAbiString(result: string | null | undefined): string | null {
  if (typeof result !== 'string') return null
  const body = stripHex(result)
  if (/[^0-9a-f]/.test(body)) return null
  if (body.length === 64) {
    const text = Buffer.from(body, 'hex').toString('utf8').replace(/\0+$/, '')
    return /^[\x20-\x7e]+$/.test(text) ? text : null
  }
  if (body.length < 128) return null
  const offset = Number(BigInt('0x' + body.slice(0, 64)))
  if (!Number.isSafeInteger(offset) || offset * 2 + 64 > body.length) return null
  const length = Number(BigInt('0x' + body.slice(offset * 2, offset * 2 + 64)))
  const start = offset * 2 + 64
  if (!Number.isSafeInteger(length) || start + length * 2 > body.length) return null
  const text = Buffer.from(body.slice(start, start + length * 2), 'hex').toString('utf8')
  return text.length ? text : null
}

export function encodeGetPeer(chainId: number): string {
  return EVM_SELECTOR.getPeer + chainId.toString(16).padStart(64, '0')
}

export function encodeGetCurrentInboundCapacity(chainId: number): string {
  return EVM_SELECTOR.getCurrentInboundCapacity + chainId.toString(16).padStart(64, '0')
}

export function encodeGetInboundLimitParams(chainId: number): string {
  return EVM_SELECTOR.getInboundLimitParams + chainId.toString(16).padStart(64, '0')
}

export function encodeGetInboundQueuedTransfer(digest: string): string {
  return EVM_SELECTOR.getInboundQueuedTransfer + stripHex(digest).padStart(64, '0')
}

export function encodeIsMessageExecuted(digest: string): string {
  return EVM_SELECTOR.isMessageExecuted + stripHex(digest).padStart(64, '0')
}

export function encodeBalanceOf(address: string): string {
  return EVM_SELECTOR.balanceOf + stripHex(address).padStart(64, '0')
}

// ───────────────────────────── multicall ─────────────────────────────
// An origin pass reads the same handful of views off every manager, and a
// provider bills per METHOD however well those are batched into one HTTP
// request. Multicall3 turns a whole pass into one `eth_call`: same reads, same
// block, one billed call. Deployed at this address on every chain that has it —
// verified on Ethereum and Base before this was written.
export const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11'

// aggregate3((address target, bool allowFailure, bytes callData)[])
//   → (bool success, bytes returnData)[]
const MULTICALL3_AGGREGATE3 = '0x82ad56cb'

const abiWord = (hex: string): string => stripHex(hex).toLowerCase().padStart(64, '0')
/** Calldata as whole 32-byte words, right-padded — the ABI's `bytes` tail. */
const abiBytesTail = (hex: string): string => {
  const body = stripHex(hex)
  return body.padEnd(Math.ceil(body.length / 64) * 64, '0')
}

/**
 * One `eth_call` standing for `calls`, every leg `allowFailure: true` so one
 * reverting view cannot take the pass down with it — a revert has to arrive as
 * that leg's own null, not as a dropped batch.
 */
export function encodeAggregate3(calls: readonly { to: string; data: string }[]): string {
  // Each element is head(target, allowFailure, bytes-offset) + length + payload.
  const elements = calls.map(call => abiWord(call.to) + abiWord('1') + abiWord('60')
    + abiWord((stripHex(call.data).length / 2).toString(16)) + abiBytesTail(call.data))
  // Offsets are measured from the end of the array's length word, past the
  // offset table itself.
  let cursor = calls.length * 32
  const offsets = elements.map(element => {
    const at = cursor
    cursor += element.length / 2
    return abiWord(at.toString(16))
  })
  return MULTICALL3_AGGREGATE3 + abiWord('20') + abiWord(calls.length.toString(16))
    + offsets.join('') + elements.join('')
}

/**
 * The `expected` return-data strings, in the order the calls were given. A leg
 * that reverted is null — never a zero word, which a custody or capacity reader
 * would take for a real reading of nothing. The whole answer is null (the pass
 * is unread, and the caller keeps its previous readings) when it is missing,
 * malformed, or does not carry exactly the expected number of results.
 */
export function decodeAggregate3(result: string | null | undefined, expected: number): (string | null)[] | null {
  if (typeof result !== 'string') return null
  const body = stripHex(result)
  if (body.length < 128 || body.length % 64 !== 0) return null
  const wordAt = (byteOffset: number): number | null => {
    const hex = body.slice(byteOffset * 2, byteOffset * 2 + 64)
    if (hex.length < 64) return null
    const value = Number(BigInt('0x' + hex))
    return Number.isSafeInteger(value) ? value : null
  }
  const arrayAt = wordAt(0)
  if (arrayAt == null) return null
  const count = wordAt(arrayAt)
  if (count !== expected) return null
  const base = arrayAt + 32
  const out: (string | null)[] = []
  for (let i = 0; i < count; i++) {
    const offset = wordAt(base + i * 32)
    if (offset == null) return null
    const item = base + offset
    const success = wordAt(item)
    // A dynamic member's offset is measured from the start of its own tuple.
    const dataAt = wordAt(item + 32)
    if (success == null || dataAt == null) return null
    const length = wordAt(item + dataAt)
    if (length == null) return null
    const start = (item + dataAt + 32) * 2
    const hex = body.slice(start, start + length * 2)
    if (hex.length < length * 2) return null
    out.push(success === 1 && length > 0 ? '0x' + hex : null)
  }
  return out
}

// eth_call results are 32-byte words. A missing/short/garbage answer is unknown,
// so every decoder below returns null rather than a plausible zero.
export function decodeUint(result: string | null | undefined): bigint | null {
  if (typeof result !== 'string' || !/^0x[0-9a-f]*$/i.test(result) || result.length < 4) return null
  try { return BigInt(result) } catch { return null }
}

export function decodeBool(result: string | null | undefined): boolean | null {
  const v = decodeUint(result)
  return v == null ? null : v !== 0n
}

export function decodeAddress(result: string | null | undefined): string | null {
  if (typeof result !== 'string') return null
  const body = stripHex(result)
  if (body.length < 64) return null
  return '0x' + body.slice(24, 64)
}

// NttManager.getPeer(uint16) returns (bytes32 peerAddress, uint8 tokenDecimals).
// The peer is a bytes32 because it must hold a Solana program id or a Sui object
// id as easily as an EVM address; narrowing happens per family, not here.
export interface NttPeer { address: string; decimals: number }
export function decodeGetPeer(result: string | null | undefined): NttPeer | null {
  if (typeof result !== 'string') return null
  const body = stripHex(result)
  if (body.length < 128) return null
  const address = '0x' + body.slice(0, 64)
  if (/^0x0+$/.test(address)) return null
  return { address, decimals: Number(BigInt('0x' + body.slice(64, 128))) }
}

// ─────────────────────── registry `wh` location ───────────────────────

// Wormhole-bridged assets carry a purely local X3 location:
//   X3(GeneralKey("wh"), GeneralIndex(<wormhole chain id>), GeneralKey(<32-byte token>))
// A GeneralKey's `data` is a fixed 32-byte field with `length` naming the real
// key size, so the padding has to come off before "wh" means anything.
export interface WormholeLocation { assetId: number; originChainId: number; originToken: string }

interface JunctionLike { __kind?: unknown; value?: unknown; data?: unknown; length?: unknown }

function generalKeyBytes(junction: JunctionLike, expected?: number): string | null {
  const padded = typeof junction.data === 'string' ? stripHex(junction.data) : null
  if (padded == null) return null
  const declared = typeof junction.length === 'number' ? junction.length : null
  const key = declared != null && declared * 2 <= padded.length ? padded.slice(0, declared * 2) : padded
  return expected == null || key.length === expected * 2 ? '0x' + key : null
}

export function parseWormholeLocation(argsJson: string): WormholeLocation | null {
  let parsed: unknown
  try { parsed = JSON.parse(argsJson) } catch { return null }
  const args = parsed as { assetId?: unknown; location?: { parents?: unknown; interior?: { __kind?: unknown; value?: unknown } } } | null
  const assetId = Number(args?.assetId)
  if (!Number.isSafeInteger(assetId)) return null
  const location = args?.location
  if (!location || location.parents !== 0) return null
  const interior = location.interior
  if (interior?.__kind !== 'X3' || !Array.isArray(interior.value) || interior.value.length !== 3) return null
  const [marker, chain, token] = interior.value as JunctionLike[]
  if (marker?.__kind !== 'GeneralKey' || generalKeyBytes(marker, 2) !== '0x7768') return null
  if (chain?.__kind !== 'GeneralIndex' || token?.__kind !== 'GeneralKey') return null
  const originChainId = Number(chain.value)
  const originToken = generalKeyBytes(token, 32)
  if (!Number.isSafeInteger(originChainId) || originChainId <= 0 || originToken == null) return null
  return { assetId, originChainId, originToken }
}

// NEAR accounts are named, and Wormhole carries one as sha256(account id), which
// does not invert. The accounts Hydration's assets are known to come from, keyed
// by that hash; anything else on NEAR stays hex.
const NEAR_KNOWN_ACCOUNTS: ReadonlyMap<string, string> = new Map(
  ['zec.omft.near', 'wrap.near'].map(id => [createHash('sha256').update(id).digest('hex'), id]),
)

// A 32-byte origin token or peer handle rendered the way its own chain writes it:
// an EVM address is the low 20 bytes, a Solana account is base58 over all 32, a
// known NEAR account is its name, and a Sui object id stays hex.
export function displayChainAddress(family: WormholeChainFamily, bytes32: string): string {
  const body = stripHex(bytes32).padStart(64, '0')
  if (family === 'solana') return base58Encode(hexToBytes(body))
  if (family === 'near') return NEAR_KNOWN_ACCOUNTS.get(body.toLowerCase()) ?? '0x' + body
  if (family === 'evm' && /^0{24}/.test(body)) return '0x' + body.slice(24)
  return '0x' + body
}

// ─────────────────────── NEAR views ───────────────────────

/** A NEAR `call_function` view request (JSON-RPC `query`) on a contract. */
export function nearViewRequest(account: string, method: string, args: Record<string, unknown> = {}): unknown {
  return {
    jsonrpc: '2.0', id: 1, method: 'query',
    params: {
      request_type: 'call_function', finality: 'final', account_id: account, method_name: method,
      args_base64: Buffer.from(JSON.stringify(args)).toString('base64'),
    },
  }
}

/** A view's JSON return value, or undefined for an error or a malformed answer. */
export function parseNearViewResult(json: unknown): unknown {
  const result = (json as { result?: { result?: unknown } } | null)?.result?.result
  if (!Array.isArray(result) || !result.every(b => Number.isInteger(b) && b >= 0 && b < 256)) return undefined
  try { return JSON.parse(Buffer.from(result as number[]).toString('utf8')) } catch { return undefined }
}

// ─────────────────────── NTT wire format ───────────────────────

export const TOPIC = {
  // Core bridge: LogMessagePublished(address indexed sender, uint64 sequence,
  // uint32 nonce, bytes payload, uint8 consistencyLevel)
  logMessagePublished: '0x6eb224fb001ed210e379b335e35efe88672a8ce935d981a6896b27ffdf52a3b2',
  // Transceiver: ReceivedMessage(bytes32 digest, uint16 emitterChainId,
  // bytes32 emitterAddress, uint64 sequence)
  receivedMessage: '0xf6fc529540981400dc64edf649eb5e2e0eb5812a27f8c81bac2c1d317e71a5f0',
  // NttManager: TransferRedeemed(bytes32 indexed digest)
  transferRedeemed: '0x504e6efe18ab9eed10dc6501a417f5b12a2f7f2b1593aed9b89f9bce3cf29a91',
  // NttManager: TransferSent(bytes32 recipient, bytes32 refundAddress,
  // uint256 amount, uint256 fee, uint16 recipientChain, uint64 msgSequence).
  // Its `msgSequence` is the manager's own counter, NOT the VAA sequence, so it
  // is only a cross-check; LogMessagePublished carries the VAA sequence.
  transferSent: '0xe54e51e42099622516fa3b48e9733581c9dbdcb771cafb093f745a0532a35982',
  // Governance actions on a manager, from the verified NttManager ABI. NTT uses
  // its own PausableUpgradeable, so the pair is Paused(bool)/NotPaused(bool) —
  // NOT OpenZeppelin's Paused(address)/Unpaused(address).
  paused: '0x0e2fb031ee032dc02d8011dc50b816eb450cf856abd8261680dac74f72165bd2',
  notPaused: '0xe11c2112add17fb763d3bd59f63b10429c3e11373da4fb8ef6725107a2fdc4b0',
  // OutboundTransferLimitUpdated(uint256 oldLimit, uint256 newLimit) — both
  // untrimmed to the token's own decimals by the emitter.
  outboundLimitUpdated: '0x7e3b0fc388be9d36273f66210aed83be975df3a9adfffa4c734033f498f362cd',
  // InboundTransferLimitUpdated(uint16 indexed chainId, uint256 oldLimit,
  // uint256 newLimit) — the peer chain is topic1, the limits are in data.
  inboundLimitUpdated: '0x739ed886fd81a3ddc9f4b327ab69152e513cd45b26fda0c73660eaca8e119301',
  // NttManager.PeerUpdated(uint16 indexed chainId, bytes32 oldPeerContract,
  // uint8 oldPeerDecimals, bytes32 peerContract, uint8 peerDecimals) — the event
  // that registers (or replaces) the manager a Hydration manager talks to on
  // one chain. Every peer an asset has ever had is one of these.
  peerUpdated: '0x1456404e7f41f35c3daac941bb50bad417a66275c3040061b4287d787719599d',
  // WormholeTransceiver.SetWormholePeer(uint16 chainId, bytes32 peerContract) —
  // the transceiver-level equivalent, both fields in data.
  wormholePeerSet: '0xa559263ee060c7a2560843b3a064ff0376c9753ae3e2449b595a3b615d326466',
  // A transfer the manager's own rate limiter is holding for the refill window.
  // OutboundTransferQueued(uint64 queueSequence) names the manager's outbound
  // queue slot; InboundTransferQueued(bytes32 digest) names the message. Neither
  // carries the amount — the queue entry itself holds it, and reading it back
  // needs a chain call the ledger deliberately does not make.
  outboundTransferQueued: '0x69add1952a6a6b9cb86f04d05f0cb605cbb469a50ae916139d34495a9991481f',
  inboundTransferQueued: '0x7f63c9251d82a933210c2b6d0b0f116252c3c116788120e64e8e8215df6f3162',
} as const

const TRANSCEIVER_PREFIX = '9945ff10'
const NATIVE_TOKEN_TRANSFER_PREFIX = '994e5454'

export interface NativeTokenTransfer {
  trimmedAmount: bigint
  trimmedDecimals: number
  sourceToken: string
  recipient: string
  toChain: number
}

export interface NttTransceiverMessage {
  sourceManager: string
  recipientManager: string
  messageId: string
  sender: string
  transfer: NativeTokenTransfer
  // The encoded NttManagerMessage exactly as it sits on the wire. Every NTT
  // implementation keys its rate-limiter queue and its replay set by a digest
  // over these bytes, so they are carried through rather than re-encoded.
  managerMessage: string
}

export interface LogMessagePublished {
  emitter: string
  sequence: bigint
  nonce: number
  consistencyLevel: number
  payload: string
}

// The core bridge log's non-indexed words are (sequence, nonce, payload offset,
// consistencyLevel) followed by the length-prefixed payload.
export function parseLogMessagePublished(topics: readonly string[], data: string): LogMessagePublished | null {
  if (topics[0]?.toLowerCase() !== TOPIC.logMessagePublished || topics.length < 2) return null
  const emitter = decodeAddress(topics[1])
  const bytes = hexToBytes(data)
  if (emitter == null || bytes.length < 160) return null
  const sequence = bigintAt(bytes, 0, 32)
  const nonce = Number(bigintAt(bytes, 32, 32))
  const offset = Number(bigintAt(bytes, 64, 32))
  const consistencyLevel = Number(bigintAt(bytes, 96, 32))
  if (!Number.isSafeInteger(offset) || offset + 32 > bytes.length) return null
  const length = Number(bigintAt(bytes, offset, 32))
  if (!Number.isSafeInteger(length) || offset + 32 + length > bytes.length) return null
  return { emitter, sequence, nonce, consistencyLevel, payload: bytesToHex(bytes.subarray(offset + 32, offset + 32 + length)) }
}

// TransceiverMessage: prefix(4) ‖ sourceNttManager(32) ‖ recipientNttManager(32)
// ‖ u16 len ‖ NttManagerMessage ‖ u16 len ‖ transceiverPayload.
// NttManagerMessage: id(32) ‖ sender(32) ‖ u16 len ‖ NativeTokenTransfer.
// NativeTokenTransfer: prefix(4) ‖ decimals(1) ‖ u64 amount ‖ sourceToken(32)
// ‖ recipient(32) ‖ u16 toChain.
export function parseNttTransceiverMessage(payload: string): NttTransceiverMessage | null {
  const b = hexToBytes(payload)
  if (b.length < 4 || bytesToHex(b.subarray(0, 4)).slice(2) !== TRANSCEIVER_PREFIX) return null
  let o = 4
  const read = (n: number): Uint8Array | null => {
    if (o + n > b.length) return null
    const slice = b.subarray(o, o + n)
    o += n
    return slice
  }
  const sourceManager = read(32)
  const recipientManager = read(32)
  if (!sourceManager || !recipientManager) return null
  if (o + 2 > b.length) return null
  o += 2 // NttManagerMessage length; the fields below are self-describing
  const managerMessageStart = o
  const messageId = read(32)
  const sender = read(32)
  if (!messageId || !sender || o + 2 > b.length) return null
  const transferLength = (b[o] << 8) | b[o + 1]
  o += 2
  const body = read(transferLength)
  if (!body || body.length < 79) return null
  if (bytesToHex(body.subarray(0, 4)).slice(2) !== NATIVE_TOKEN_TRANSFER_PREFIX) return null
  return {
    sourceManager: bytesToHex(sourceManager),
    recipientManager: bytesToHex(recipientManager),
    messageId: bytesToHex(messageId),
    sender: bytesToHex(sender),
    managerMessage: bytesToHex(b.subarray(managerMessageStart, o)),
    transfer: {
      trimmedDecimals: body[4],
      trimmedAmount: bigintAt(body, 5, 8),
      sourceToken: bytesToHex(body.subarray(13, 45)),
      recipient: bytesToHex(body.subarray(45, 77)),
      toChain: (body[77] << 8) | body[78],
    },
  }
}

export interface ReceivedMessage { digest: string; emitterChainId: number; emitterAddress: string; sequence: bigint }

// Every field of ReceivedMessage is non-indexed, so the whole record is in `data`.
export function parseReceivedMessage(topics: readonly string[], data: string): ReceivedMessage | null {
  if (topics[0]?.toLowerCase() !== TOPIC.receivedMessage) return null
  const b = hexToBytes(data)
  if (b.length < 128) return null
  return {
    digest: bytesToHex(b.subarray(0, 32)),
    emitterChainId: Number(bigintAt(b, 32, 32)),
    emitterAddress: bytesToHex(b.subarray(64, 96)),
    sequence: bigintAt(b, 96, 32),
  }
}

// The identity a redemption is keyed by on both sides of the check: the VAA's
// (emitter chain, emitter address, sequence). Wormholescan and our own
// ReceivedMessage rows must agree on it byte for byte.
export function vaaKey(emitterChainId: number, emitterAddress: string, sequence: bigint | string): string {
  return `${emitterChainId}:${stripHex(emitterAddress).padStart(64, '0')}:${sequence.toString()}`
}

// ─────────────────────── rate-limiter queue ───────────────────────

// The NTT message digest: keccak256 over the source chain id as a big-endian
// uint16 followed by the encoded NttManagerMessage. It is the identity every
// receiving implementation keys by — the EVM manager's inbound queue map and
// the Solana program's InboxItem account both — and it is derived from the
// bytes the sending chain published, so it can be computed from our own
// indexed logs without asking the origin chain anything.
export function nttDigest(sourceChainId: number, managerMessage: string): string {
  const body = stripHex(managerMessage)
  if (!body.length || body.length % 2 !== 0) return ''
  return keccakAsHex('0x' + (sourceChainId & 0xffff).toString(16).padStart(4, '0') + body)
}

// NTT packs a trimmed amount into a single uint72: the uint64 value in the high
// bits, the decimals it is expressed at in the low byte.
export interface TrimmedAmount { amount: bigint; decimals: number }
export function unpackTrimmedAmount(packed: bigint): TrimmedAmount {
  return { amount: packed >> 8n, decimals: Number(packed & 0xffn) }
}

export interface InboundQueuedTransfer {
  amount: bigint
  trimmedDecimals: number
  txTimestampSec: number
  recipient: string
}

// getInboundQueuedTransfer returns a static tuple, so its three fields are three
// inline words. A zeroed struct means the digest is not queued — either it never
// was, or it has been released, which is permanent. An unreadable answer is
// null, so a failed call is retried rather than cached as settled.
export function decodeInboundQueuedTransfer(result: string | null | undefined): InboundQueuedTransfer | null {
  if (typeof result !== 'string') return null
  const body = stripHex(result)
  if (body.length < 192 || /[^0-9a-f]/.test(body.slice(0, 192))) return null
  const { amount, decimals } = unpackTrimmedAmount(BigInt('0x' + body.slice(0, 64)))
  return {
    amount,
    trimmedDecimals: decimals,
    txTimestampSec: Number(BigInt('0x' + body.slice(64, 128))),
    recipient: '0x' + body.slice(152, 192),
  }
}

// ─────────────────────── rate-limiter fuses ───────────────────────

// Every NTT leg on every chain runs the same limiter: a linear refill of the
// whole limit over `rateLimitDuration`. A transfer larger than the headroom is
// HELD — for a flat duration, and only if the sender asked to queue on the
// outbound side — rather than consuming what is left, so a queued transfer
// never draws down capacity. A send also BACKFILLS the opposite direction, so
// the two legs of one manager move together.
export const RATE_LIMIT_REFILL_SEC = 86_400

export interface RateLimitParams {
  limit: bigint            // trimmed amount, at `limitDecimals`
  limitDecimals: number
  capacityAtLastTx: bigint // trimmed amount at the same decimals
  lastTxSec: number
}

// getOutboundLimitParams()/getInboundLimitParams(uint16) return a static struct,
// so its three fields are three inline words: two packed TrimmedAmounts and the
// uint64 timestamp of the last transfer that moved this leg.
export function decodeRateLimitParams(result: string | null | undefined): RateLimitParams | null {
  if (typeof result !== 'string') return null
  const body = stripHex(result)
  if (body.length < 192 || /[^0-9a-f]/.test(body.slice(0, 192))) return null
  const limit = unpackTrimmedAmount(BigInt('0x' + body.slice(0, 64)))
  const capacity = unpackTrimmedAmount(BigInt('0x' + body.slice(64, 128)))
  // A leg that was never configured packs a null TrimmedAmount (0 decimals and
  // 0 amount); reporting it as a zero-capacity fuse would read as fully spent.
  if (limit.decimals === 0 && limit.amount === 0n) return null
  return {
    limit: limit.amount,
    limitDecimals: limit.decimals,
    capacityAtLastTx: capacity.amount,
    lastTxSec: Number(BigInt('0x' + body.slice(128, 192))),
  }
}

// The limiter's own capacity formula. Solana and Sui expose only the stored
// capacity-at-last-transfer, so the live figure has to be recomputed the way the
// contract does: refill linearly since the last transfer, never past the limit,
// and never below the stored value (a clock behind the chain's must not read as
// a spent fuse).
export function liveCapacity(input: {
  capacityAtLastTx: bigint
  limit: bigint
  lastTxSec: number
  nowSec: number
  durationSec: number
}): bigint {
  if (input.durationSec <= 0) return input.limit
  const elapsed = BigInt(Math.max(0, Math.floor(input.nowSec) - Math.floor(input.lastTxSec)))
  const refilled = input.capacityAtLastTx + (input.limit * elapsed) / BigInt(Math.floor(input.durationSec))
  return refilled > input.limit ? input.limit : refilled
}

// A fuse stated at the Hydration asset's precision. `limitRaw` and `capacityRaw`
// arrive at whatever precision their chain keeps them in — an EVM trimmed limit
// untrimmed to the origin token's decimals, a Solana account's native mint
// units, a Sui object's native units — and are rescaled once, here.
export function buildFuse(input: {
  limitRaw: bigint | null
  capacityRaw: bigint | null
  sourceDecimals: number
  assetDecimals: number
  durationSec: number
  lastConsumedSec: number | null
}): WormholeFuse | null {
  if (input.limitRaw == null || input.capacityRaw == null || input.limitRaw <= 0n) return null
  const limit = rescaleAmount(input.limitRaw, input.sourceDecimals, input.assetDecimals)
  const capacity = rescaleAmount(input.capacityRaw, input.sourceDecimals, input.assetDecimals)
  if (limit <= 0n) return null
  const consumedBp = Number(((input.limitRaw - input.capacityRaw) * 1_000_000n) / input.limitRaw) / 10_000
  return {
    limit: limit.toString(),
    capacity: capacity.toString(),
    utilizationPct: Math.min(100, Math.max(0, consumedBp)),
    durationSec: input.durationSec,
    lastConsumedAt: input.lastConsumedSec != null && input.lastConsumedSec > 0
      ? new Date(Math.floor(input.lastConsumedSec) * 1000).toISOString()
      : null,
  }
}

// ─────────────────── Solana rate-limit accounts ───────────────────

// Two tiny accounts per manager program, found by their Anchor discriminators
// rather than a derived address. The outbox one is the program's own outbound
// leg; there is exactly one inbox one because every manager registers exactly
// one peer — Hydration.
export const SOLANA_OUTBOX_RATE_LIMIT_DISCRIMINATOR = '5a3600482fba1b58' // account:OutboxRateLimit
export const SOLANA_OUTBOX_RATE_LIMIT_LENGTH = 32                        // disc ‖ RateLimitState
export const SOLANA_INBOX_RATE_LIMIT_DISCRIMINATOR = 'efd0e8ca4a07ebfc'  // account:InboxRateLimit
export const SOLANA_INBOX_RATE_LIMIT_LENGTH = 33                         // disc ‖ bump ‖ RateLimitState

export interface NttRateLimitState { limit: bigint; capacityAtLastTx: bigint; lastTxSec: number }

// RateLimitState is three little-endian 64-bit fields — limit, capacity at the
// last transfer, and the last transfer's UNIX time in SECONDS — in native mint
// units. `offset` is where the state starts: straight after the discriminator
// for the outbox account, one byte later for the inbox one's bump.
export function parseNttRateLimitState(bytes: Uint8Array, offset: number): NttRateLimitState | null {
  if (bytes.length < offset + 24) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return {
    limit: view.getBigUint64(offset, true),
    capacityAtLastTx: view.getBigUint64(offset + 8, true),
    lastTxSec: Number(view.getBigInt64(offset + 16, true)),
  }
}

// ─────────────────────── Sui rate limit ───────────────────────

// Sui keeps the same three fields as decimal strings and stamps the timestamp in
// MILLISECONDS — its window is 86,400,000 ms, the same 24 hours every other leg
// refills over. The outbound leg sits inline on the manager's state object; the
// inbound one lives on the peer entry for Hydration in the state's peers table.
export function parseSuiRateLimit(json: unknown): NttRateLimitState | null {
  const raw = json as { limit?: unknown; capacity_at_last_tx?: unknown; last_tx_timestamp?: unknown } | null
  if (!raw || typeof raw !== 'object') return null
  const num = (v: unknown): bigint | null => {
    if (typeof v !== 'string' && typeof v !== 'number') return null
    try { return BigInt(v) } catch { return null }
  }
  const limit = num(raw.limit)
  const capacity = num(raw.capacity_at_last_tx)
  const lastMs = num(raw.last_tx_timestamp)
  if (limit == null || capacity == null) return null
  return { limit, capacityAtLastTx: capacity, lastTxSec: lastMs == null ? 0 : Number(lastMs / 1000n) }
}

// The peer entry Hydration is registered under, out of the peers table's
// dynamic fields. The field name is the peer's Wormhole chain id.
export interface SuiPeerEntry { tokenDecimals: number | null; inboundRateLimit: NttRateLimitState | null }

export function parseSuiPeerEntry(nodes: unknown, chainId: number): SuiPeerEntry | null {
  if (!Array.isArray(nodes)) return null
  for (const node of nodes) {
    const entry = node as { name?: { json?: unknown }; value?: { json?: unknown } } | null
    if (Number(entry?.name?.json) !== chainId) continue
    const value = entry?.value?.json as { token_decimals?: unknown; inbound_rate_limit?: unknown } | null
    if (!value || typeof value !== 'object') return null
    return {
      tokenDecimals: Number.isSafeInteger(Number(value.token_decimals)) ? Number(value.token_decimals) : null,
      inboundRateLimit: parseSuiRateLimit(value.inbound_rate_limit),
    }
  }
  return null
}

// One entry of the Sui manager's inbox: a message it has accepted. The dynamic
// field's KEY carries the NttManagerMessage id (base64 32 bytes) and the source
// chain, which is the identity our own indexed sends already carry — so an entry
// attributes back to a send without any amount or recipient matching. The value
// says whether the tokens have actually left custody yet.
export interface SuiInboxEntry { sourceChainId: number; messageId: string; released: boolean }

export function parseSuiInboxEntries(nodes: unknown): SuiInboxEntry[] {
  if (!Array.isArray(nodes)) return []
  const out: SuiInboxEntry[] = []
  for (const node of nodes) {
    const entry = node as {
      name?: { json?: { chain_id?: unknown; message?: { id?: { data?: unknown } } } }
      value?: { json?: { release_status?: { '@variant'?: unknown } } }
    } | null
    const data = entry?.name?.json?.message?.id?.data
    const sourceChainId = Number(entry?.name?.json?.chain_id)
    if (typeof data !== 'string' || !Number.isSafeInteger(sourceChainId)) continue
    const bytes = Buffer.from(data, 'base64')
    if (bytes.length !== 32) continue
    out.push({
      sourceChainId,
      messageId: bytesToHex(new Uint8Array(bytes)),
      released: entry?.value?.json?.release_status?.['@variant'] === 'Released',
    })
  }
  return out
}

// ─────────────────── manager governance events ───────────────────

// A pause flip on a manager. Both events carry the resulting flag in data, but
// the topic already says which way it went, so the flag is only a cross-check.
export function parseNttPauseEvent(topics: readonly string[]): boolean | null {
  const topic = topics[0]?.toLowerCase()
  if (topic === TOPIC.paused) return true
  if (topic === TOPIC.notPaused) return false
  return null
}

export interface NttLimitUpdate {
  direction: 'outbound' | 'inbound'
  /** The peer the limit applies to, on the inbound event only. */
  peerChainId: number | null
  oldLimit: bigint
  newLimit: bigint
}

// Both limits are emitted UNTRIMMED, at the manager's own token decimals.
export function parseNttLimitUpdate(topics: readonly string[], data: string): NttLimitUpdate | null {
  const topic = topics[0]?.toLowerCase()
  const outbound = topic === TOPIC.outboundLimitUpdated
  if (!outbound && topic !== TOPIC.inboundLimitUpdated) return null
  const body = stripHex(data)
  if (body.length < 128 || /[^0-9a-f]/.test(body.slice(0, 128))) return null
  const peer = outbound ? null : decodeUint(topics[1])
  return {
    direction: outbound ? 'outbound' : 'inbound',
    peerChainId: peer == null ? null : Number(peer),
    oldLimit: BigInt('0x' + body.slice(0, 64)),
    newLimit: BigInt('0x' + body.slice(64, 128)),
  }
}

/** A transfer a manager's rate limiter has taken out of the flow. */
export interface NttQueuedTransfer {
  direction: 'outbound' | 'inbound'
  /** Outbound: the manager's own queue slot. Null on the inbound event. */
  sequence: bigint | null
  /** Inbound: the queued message's digest. Null on the outbound event. */
  digest: string | null
}

// Hydration's own managers are uncapped (limits at the u64 trimmed ceiling), so
// these logs do not exist here today. They are decoded anyway because the day a
// limit is set is exactly the day a held transfer must reach the ledger, and a
// silent parser is indistinguishable from a limiter that never engaged.
export function parseNttQueuedTransfer(topics: readonly string[], data: string): NttQueuedTransfer | null {
  const topic = topics[0]?.toLowerCase()
  const outbound = topic === TOPIC.outboundTransferQueued
  if (!outbound && topic !== TOPIC.inboundTransferQueued) return null
  const body = stripHex(data)
  if (body.length < 64 || /[^0-9a-f]/.test(body.slice(0, 64))) return null
  const word = body.slice(0, 64)
  return outbound
    ? { direction: 'outbound', sequence: BigInt('0x' + word), digest: null }
    : { direction: 'inbound', sequence: null, digest: '0x' + word }
}

// ─────────────────────── peer registration ───────────────────────

/** One peer registration, from either the manager's or the transceiver's log. */
export interface NttPeerEvent {
  kind: 'manager' | 'transceiver'
  chainId: number
  /** The registered peer as bytes32; null when the event cleared it. */
  peer: string | null
  /** The peer token's decimals, on the manager event only. */
  decimals: number | null
}

const zeroWord = (hex: string): boolean => /^0x0*$/.test(hex)

export function parsePeerEvent(topics: readonly string[], data: string): NttPeerEvent | null {
  const topic = topics[0]?.toLowerCase()
  const body = stripHex(data)
  if (topic === TOPIC.peerUpdated) {
    // The chain is topic1; data is (oldPeer, oldDecimals, peer, peerDecimals).
    const chain = decodeUint(topics[1])
    if (chain == null || body.length < 256 || /[^0-9a-f]/.test(body.slice(0, 256))) return null
    const peer = '0x' + body.slice(128, 192)
    return {
      kind: 'manager',
      chainId: Number(chain),
      peer: zeroWord(peer) ? null : peer,
      decimals: Number(BigInt('0x' + body.slice(192, 256))),
    }
  }
  if (topic === TOPIC.wormholePeerSet) {
    if (body.length < 128 || /[^0-9a-f]/.test(body.slice(0, 128))) return null
    const peer = '0x' + body.slice(64, 128)
    return { kind: 'transceiver', chainId: Number(BigInt('0x' + body.slice(0, 64))), peer: zeroWord(peer) ? null : peer, decimals: null }
  }
  return null
}

/**
 * Who made a change, read off the events of the extrinsic that carried it. A
 * Technical Committee motion names its proposal (and, once looked up, its
 * index); a plain EVM transaction names the account that sent it; a change
 * dispatched outside any extrinsic (the scheduler — a referendum's
 * enactment) is `scheduled`. Nothing is guessed: an extrinsic none of these fit
 * is `unknown`.
 */
export type NttChangeOrigin =
  | { kind: 'technical-committee'; proposalHash: string; motionIndex: number | null }
  | { kind: 'account'; account: string }
  | { kind: 'scheduled' }
  | { kind: 'unknown' }

export function changeOriginFromEvents(
  extrinsicIndex: number | null,
  events: readonly { eventName: string; args: unknown }[],
  motionIndexByHash: ReadonlyMap<string, number> = new Map(),
): NttChangeOrigin {
  if (extrinsicIndex == null) return { kind: 'scheduled' }
  for (const event of events) {
    if (event.eventName !== 'TechnicalCommittee.Executed') continue
    const hash = (event.args as { proposalHash?: unknown } | null)?.proposalHash
    if (typeof hash === 'string') {
      const proposalHash = hash.toLowerCase()
      return { kind: 'technical-committee', proposalHash, motionIndex: motionIndexByHash.get(proposalHash) ?? null }
    }
  }
  for (const event of events) {
    if (event.eventName !== 'Ethereum.Executed') continue
    const from = (event.args as { from?: unknown } | null)?.from
    if (typeof from === 'string' && /^0x[0-9a-fA-F]{40}$/.test(from)) return { kind: 'account', account: from.toLowerCase() }
  }
  return { kind: 'unknown' }
}

/** A located peer registration: the event plus where on chain it sits. */
export interface PeerChange {
  contract: string
  blockHeight: number
  eventIndex: number
  extrinsicIndex: number | null
  timestampMs: number
  event: NttPeerEvent
  origin: NttChangeOrigin
}

export interface PeerHistory {
  chainId: number
  /** The registration in force at the newest event; null when it was cleared. */
  current: PeerChange | null
  /** The first registration on this chain — when the asset gained the peer. */
  first: PeerChange
  /** Every registration on this chain, oldest first. */
  changes: PeerChange[]
}

/**
 * The peer set of each contract over time, from its own registration events:
 * contract → chain → history. Events are ordered by their on-chain position, so
 * a replayed or out-of-order input yields the same answer; identical positions
 * collapse to one.
 */
export function buildPeerHistories(changes: readonly PeerChange[]): Map<string, Map<number, PeerHistory>> {
  const seen = new Set<string>()
  const ordered = [...changes]
    .sort((a, b) => a.blockHeight - b.blockHeight || a.eventIndex - b.eventIndex)
    .filter(c => {
      const key = `${c.contract.toLowerCase()}:${c.blockHeight}:${c.eventIndex}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  const out = new Map<string, Map<number, PeerHistory>>()
  for (const change of ordered) {
    const contract = change.contract.toLowerCase()
    const byChain = out.get(contract) ?? new Map<number, PeerHistory>()
    const prev = byChain.get(change.event.chainId)
    byChain.set(change.event.chainId, {
      chainId: change.event.chainId,
      current: change.event.peer ? change : null,
      first: prev?.first ?? change,
      changes: [...(prev?.changes ?? []), change],
    })
    out.set(contract, byChain)
  }
  return out
}

/**
 * Whether the live answer agrees with the indexed history, per chain:
 * `confirmed` (both name the same peer), `index-only` (the index has a peer the
 * manager no longer reports — or could not be asked about), `live-only` (the
 * manager reports a peer no indexed event explains), `mismatch` (both answer,
 * differently). The peer used is always the LIVE one where there is one: the
 * index states history, the chain states what is in force.
 */
export type PeerEvidence = 'confirmed' | 'index-only' | 'live-only' | 'mismatch'

export function peerEvidence(indexed: string | null, live: string | null | undefined): PeerEvidence | null {
  const norm = (v: string | null | undefined) => (v ? '0x' + stripHex(v).padStart(64, '0') : null)
  const a = norm(indexed), b = norm(live)
  if (a && b) return a === b ? 'confirmed' : 'mismatch'
  if (a) return 'index-only'
  if (b) return 'live-only'
  return null
}

// ─────────────────────── de-trim arithmetic ───────────────────────

const pow10 = (n: number): bigint => 10n ** BigInt(n)

// NTT trims every payload amount to min(8, localDecimals, peerDecimals) so the
// same integer survives a hop between chains of different precision.
export function trimmedDecimalsFor(localDecimals: number, peerDecimals: number | null): number {
  return Math.min(8, localDecimals, peerDecimals ?? localDecimals)
}

// Restore a trimmed payload amount to the asset's own precision. Trimming only
// ever removes low-order digits, so widening is exact.
export function deTrim(trimmedAmount: bigint, trimmedDecimals: number, assetDecimals: number): bigint {
  return rescaleAmount(trimmedAmount, trimmedDecimals, assetDecimals)
}

// Move a raw integer between two decimal scales. Widening is exact; narrowing
// truncates, which only happens when an origin token carries more precision than
// the Hydration asset — the direction that cannot invent backing.
export function rescaleAmount(raw: bigint, fromDecimals: number, toDecimals: number): bigint {
  if (toDecimals === fromDecimals) return raw
  if (toDecimals > fromDecimals) return raw * pow10(toDecimals - fromDecimals)
  return raw / pow10(fromDecimals - toDecimals)
}

// ─────────────────────── backing classification ───────────────────────

// The band inside which a difference is noise rather than a finding: 100 units
// of the payload's trimmed precision, at least the raw equivalent of one dollar,
// and never zero.
export function backingTolerance(decimals: number, priceUsd: number | null): bigint {
  let tol = 100n * pow10(Math.max(0, decimals - 8))
  if (priceUsd != null && Number.isFinite(priceUsd) && priceUsd > 0) {
    const priceMicros = BigInt(Math.max(1, Math.round(priceUsd * 1_000_000)))
    const dollar = (pow10(decimals) * 1_000_000n) / priceMicros
    if (dollar > tol) tol = dollar
  }
  return tol > 0n ? tol : 1n
}

// How far behind wall clock the indexed head may be before a shortfall measured
// against it stops being evidence. Measured:
//
// - normal head age is 37–76 s, not seconds — raw-live ingests finalized blocks,
//   so `now − max(block_timestamp)` sits at p50 ≈ 45 s, p99 ≈ 60 s, 7-day max
//   76 s while ingestion is healthy;
// - an outbound send redeems on the origin chain 49–850 s after its Hydration
//   block (Wormholescan, 50 newest chain-73 operations; typical ~60 s).
//
// The two ranges overlap, so no threshold sits cleanly between them. What the
// guard has to guarantee is narrower: a frozen head must never yield TWO
// agreeing shortfall readings. The false shortfall cannot appear before the
// head is at least one redemption old (≥ ~49 s), and the confirming read comes
// CONFIRM_DELAY (15 s) after the first sighting, so the confirming read always
// sees a head ≥ ~64 s old. 60 s is therefore the highest value that keeps every
// stall shortfall from confirming. "A few minutes" would not: a send right
// after a freeze redeems in about a minute and would confirm long before the
// head was minutes old.
//
// The cost of sitting inside the normal-lag tail is small and only ever on the
// quiet side: the ~1% of cycles whose head is a little over a minute old hold a
// shortfall at 'unverified' (inconclusive — it neither advances nor resets the
// confirmation streak) instead of grading it; a real shortfall is graded on the
// next cycle with a normal head. Surplus and ok readings are never affected.
export const INDEX_STALE_AFTER_MS = 60_000

const MINOR_DEFICIT_USD = 100
const MINOR_DEFICIT_PERMILLE_OF_ISSUANCE = 1n // 0.1% expressed as 1/1000

export interface BackingInput {
  locked: bigint | null
  issuance: bigint | null
  // Supply sent to the dead address (0x…dEaD) to close a gap. `Tokens.TotalIssuance`
  // and `totalSupply()` both still count it, but no key exists for that account, so
  // it can never be bridged back and needs no custody behind it. Subtracting it is
  // what makes the parity equation state CIRCULATING supply. Null (unread) is not
  // zero: it leaves the equation on gross issuance, which under-states the residual
  // and can only make a row look worse, never better.
  //
  // NOT the same thing as `flows.burnedOut`, which is supply burned by an OUTBOUND
  // bridge transfer and does have custody behind it. Every sentence about this term
  // says "burned at the dead address" for exactly that reason.
  burned: bigint | null
  inflightIn: bigint | null
  inflightOut: bigint | null
  // Redeemed at the peer but still held by its inbound rate limiter. Unknown
  // (null) counts as nothing queued, which under-subtracts and therefore only
  // widens a surplus — it can never manufacture a deficit.
  queued: bigint | null
  // The part of `inflightOut` whose destination did not confirm it either way
  // this cycle (see `WormholeInflightOp.unresolved`). Absent or 0n: none.
  inflightUnresolved?: bigint | null
  decimals: number
  /** Ticker, so a verdict that names an amount reads as an amount of something. */
  symbol: string
  priceUsd: number | null
  originConfigured: boolean
  // Whether `locked` was read from the origin chain on THIS cycle. A chain that
  // failed to answer keeps its last balance rather than blanking the row, which
  // is the right call for the surplus side and not for the shortfall side — see
  // the guard in `classifyBacking`.
  custodyFresh: boolean
  // How far the indexed head — the block issuance is pinned to — trailed wall
  // clock when this cycle read it, in ms. Null when unread, which counts as
  // stale. Custody is read live on the origin, so an indexer that has stopped
  // advancing puts the two halves of the equation at different moments: every
  // outbound send after the frozen head is already released from custody but
  // still inside the pinned issuance, and reads as missing backing. See
  // INDEX_STALE_AFTER_MS and the guard in `classifyBacking`.
  indexLagMs: number | null
  scanEnabled: boolean
  lookbackDays: number
  // Whether a shortfall has been read on two consecutive cycles. Every input to
  // this equation is sampled from a different place — issuance from chain state,
  // redemptions from the indexed logs, custody from the origin chain — and a
  // sample skew of seconds shows up as a shortfall the size of one transfer. A
  // real shortfall persists; a skew does not, so a single-cycle reading is
  // reported as unconfirmed rather than as a finding. Upgrades are immediate:
  // only the downgrade waits.
  downgradeConfirmed: boolean
}

export interface BackingVerdict {
  status: WormholeStatus
  residual: bigint | null
  detail: string
}

// A raw amount for a sentence, at the precision its magnitude deserves — the
// same rule the Security ledger's amounts follow.
function humanAmount(raw: bigint, decimals: number): string {
  const value = Number(raw) / 10 ** decimals
  return value.toLocaleString('en-US', { maximumFractionDigits: value >= 1000 ? 0 : value >= 1 ? 2 : 6 })
}

function humanDuration(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 120) return `${sec} s`
  const min = Math.round(sec / 60)
  if (min < 120) return `${min} min`
  return `${Math.round(min / 60)} h`
}

const rawToUsd = (raw: bigint, decimals: number, priceUsd: number | null): number | null => {
  if (priceUsd == null || !Number.isFinite(priceUsd)) return null
  const amount = Number(raw) / 10 ** decimals
  return Number.isFinite(amount) ? amount * priceUsd : null
}

// The one place a backing verdict is decided. Unknown inputs never become zero:
// an unread custody balance is 'unconfigured', not a total deficit.
export function classifyBacking(input: BackingInput): BackingVerdict {
  const { locked, issuance, inflightIn, inflightOut, decimals, priceUsd, originConfigured, scanEnabled } = input
  if (!originConfigured) {
    return { status: 'unconfigured', residual: null, detail: 'The other chain is not read here, so the locked tokens are unknown.' }
  }
  if (locked == null || issuance == null) {
    return { status: 'unconfigured', residual: null, detail: 'The locked tokens or the supply on Hydration could not be read just now, so the backing is unknown.' }
  }
  const tol = backingTolerance(decimals, priceUsd)
  // Queued and outbound in-flight have identical sign logic: the supply is
  // already burned here while the custody backing it has not left the origin.
  const queued = input.queued ?? 0n
  // What the equation is actually about: supply that could still come back for
  // its custody. Tokens at the burn address cannot.
  const burnedAtDead = input.burned ?? 0n
  const circulating = issuance - burnedAtDead
  // Stated wherever a verdict is, because it is the difference between the
  // supply figure the page shows and the one the equation used. Always spelled
  // out in full: a bare "burned" would read as an outbound bridge burn.
  const burnedNote = burnedAtDead > 0n
    ? ` ${humanAmount(burnedAtDead, decimals)} ${input.symbol} burned at the dead address are excluded.`
    : ''

  if (!scanEnabled || inflightIn == null || inflightOut == null) {
    const gap = locked - circulating - queued
    if (gap > tol) {
      return { status: 'surplus', residual: gap, detail: `More is locked than was issued, which is the safe side. Transfers under way are not checked here.${burnedNote}` }
    }
    if (gap < -tol) {
      return { status: 'unverified', residual: gap, detail: `More was issued than is locked, but transfers under way are not checked here, so this may be one that has not arrived yet.${burnedNote}` }
    }
    return { status: 'ok', residual: gap, detail: `What is locked matches what was issued. Transfers under way are not checked here.${burnedNote}` }
  }

  const unconfirmed = 'One reading showed a shortfall and no second one has confirmed it. It is probably a transfer under way.'

  const residual = locked - circulating - inflightIn - inflightOut - queued
  // A transfer older than the lookback is invisible in BOTH directions, and both
  // blind directions push the residual up, so an aged stuck transfer degrades to
  // a visible surplus and can never mask a deficit.
  const window = `Transfers are followed for ${input.lookbackDays} days; an older one that never arrived counts as surplus, not as a shortfall.${burnedNote}`
  if (residual > tol) {
    return { status: 'surplus', residual, detail: `More is locked than the issued supply and the transfers under way need. ${window}` }
  }
  if (residual >= -tol) {
    return { status: 'ok', residual, detail: `What is locked covers the issued supply and every transfer under way. ${window}` }
  }
  // A shortfall measured against a balance this cycle could not read is not a
  // finding. The carried-over custody figure and the freshly read supply state
  // different moments, and the read that failed is the same one that says which
  // transfers the origin has already unlocked — so the two halves of the
  // equation degrade in opposite directions and the gap between them looks
  // exactly like missing backing.
  if (!input.custodyFresh) {
    return {
      status: 'unverified',
      residual,
      detail: `The locked tokens could not be read this cycle, so this shortfall is based on an older balance.${burnedNote}`,
    }
  }
  // The same failure from the other half of the equation: issuance is pinned
  // to the indexed head, custody is live. With the head stalled, every outbound
  // send since it is already released from custody on the origin yet still
  // counted in the pinned supply, so the gap grows by one transfer per send
  // until indexing catches up.
  if (input.indexLagMs == null || !(input.indexLagMs <= INDEX_STALE_AFTER_MS)) {
    const behind = input.indexLagMs == null
      ? 'The Hydration index head could not be dated this cycle'
      : `The Hydration index is ${humanDuration(input.indexLagMs)} behind the chain`
    return {
      status: 'unverified',
      residual,
      detail: `${behind}, so the supply figure is older than the locked balance. This shortfall is not confirmed until it catches up.${burnedNote}`,
    }
  }
  // Sends counted in flight that their destination did not confirm either way
  // (NEAR, which only its own manager can answer for) may already be released:
  // a shortfall they could explain is not a finding, and one larger than them
  // is graded at the floor that holds whichever way they went.
  const unresolved = input.inflightUnresolved ?? 0n
  let graded = residual
  if (unresolved > 0n) {
    graded = residual + unresolved
    if (graded >= -tol) {
      return {
        status: 'unverified',
        residual,
        detail: `${humanAmount(unresolved, decimals)} ${input.symbol} of outgoing transfers were not confirmed by their destination this cycle. They may already be paid out, which would explain this shortfall.${burnedNote}`,
      }
    }
  }
  // One cycle is not a finding: hold the row on the safe side of the line and
  // say why, rather than raising a shortfall the next cycle may erase.
  if (!input.downgradeConfirmed) return { status: 'ok', residual: graded, detail: `${unconfirmed}${burnedNote}` }
  const shortfall = -graded
  const shortfallUsd = rawToUsd(shortfall, decimals, priceUsd)
  const minorByValue = shortfallUsd != null && shortfallUsd < MINOR_DEFICIT_USD
  // Measured against CIRCULATING supply, the same quantity the residual is:
  // supply sitting at the dead address would otherwise make a shortfall read as
  // a smaller share of the asset than it is.
  const minorByShare = circulating > 0n && shortfall * 1000n < circulating * MINOR_DEFICIT_PERMILLE_OF_ISSUANCE
  if (minorByValue && minorByShare) {
    return { status: 'attention', residual: graded, detail: `Slightly more was issued than is locked. ${window}` }
  }
  return { status: 'deficit', residual: graded, detail: `More was issued than is locked, so part of the supply is not backed. ${window}` }
}

const STATUS_SEVERITY: Record<WormholeStatus, number> = {
  deficit: 5,
  attention: 4,
  unverified: 3,
  unconfigured: 2,
  surplus: 1,
  ok: 0,
}

export function worstStatus(statuses: readonly WormholeStatus[]): WormholeStatus {
  let worst: WormholeStatus = 'ok'
  for (const s of statuses) if (STATUS_SEVERITY[s] > STATUS_SEVERITY[worst]) worst = s
  return worst
}

/**
 * The order the backing page lists assets in: whatever needs a look first (by the
 * same severity `worstStatus` ranks), then the larger bridged supply by value, and
 * an asset Hydration cannot price after the priced ones of its status, by symbol.
 */
export function compareBackingRows(
  a: { status: WormholeStatus; issuanceUsd: number | null; symbol: string },
  b: { status: WormholeStatus; issuanceUsd: number | null; symbol: string },
): number {
  const severity = STATUS_SEVERITY[b.status] - STATUS_SEVERITY[a.status]
  if (severity !== 0) return severity
  if (a.issuanceUsd != null && b.issuanceUsd != null && a.issuanceUsd !== b.issuanceUsd) return b.issuanceUsd - a.issuanceUsd
  if (a.issuanceUsd != null && b.issuanceUsd == null) return -1
  if (a.issuanceUsd == null && b.issuanceUsd != null) return 1
  return a.symbol.localeCompare(b.symbol)
}

/**
 * Whether a reading is one the classifier would call a shortfall, and whether it
 * could tell at all. An unverifiable reading (no scan, unconfigured origin,
 * carried-over custody, a stalled index) is neither confirmation nor refutation
 * and must move nothing.
 */
export type BackingGrade = 'negative' | 'clean' | 'inconclusive'
export function gradeBacking(status: WormholeStatus): BackingGrade {
  if (status === 'deficit' || status === 'attention') return 'negative'
  if (status === 'ok' || status === 'surplus') return 'clean'
  return 'inconclusive'
}

/**
 * The consecutive-shortfall count after one more reading: a shortfall advances
 * it, a clean reading resets it, and an inconclusive one leaves it exactly where
 * it stood — so a stall can neither confirm a shortfall nor erase one already
 * half-confirmed.
 */
export function advanceStreak(prev: number, grade: BackingGrade): number {
  if (grade === 'negative') return prev + 1
  if (grade === 'clean') return 0
  return prev
}

// ─────────────────────── multi-peer backing ───────────────────────

// An NTT asset is one token spread over several chains. Each chain's manager
// either LOCKS the real token (a lockbox: custody) or BURNS/MINTS a
// representation (a spoke: supply). Hydration is one of those chains and may be
// either — WETH is minted here against Ethereum and Robinhood lockboxes,
// HDX is locked here against a Robinhood spoke. The invariant is the same
// for every arrangement:
//
//   Σ lockbox custody == Σ spoke supply (net of the dead address)
//                        + in flight + queued + residual
//
// so the one classifier above decides every asset, fed by these sums.

export interface BackingLeg {
  chainId: number
  role: 'lockbox' | 'spoke'
  /** At the Hydration asset's decimals: custody for a lockbox, gross supply for a spoke. */
  amount: bigint | null
  /** Supply at the dead address on a spoke; null when unread, ignored on a lockbox. */
  burned: bigint | null
  /**
   * The chain has a dead-address balance to read for this spoke (Hydration and
   * EVM peers do; Solana and Sui burn for real). A null `burned` is then a read
   * that failed, not a zero.
   */
  burnedExpected?: boolean
  /** Read on this cycle (not carried over from an earlier one). */
  fresh: boolean
  /** The chain has a read endpoint at all. */
  readable: boolean
}

export interface LegSums {
  locked: bigint | null
  issuance: bigint | null
  burned: bigint | null
  /** Every leg that contributed was read this cycle. */
  fresh: boolean
  /** Chains with no endpoint: their leg is not in the sums. */
  unreadable: number[]
  /** Chains with an endpoint whose leg could not be read: not in the sums either. */
  unread: number[]
  /** Spokes whose supply is in the sums but whose dead-address balance went unread. */
  burnUnread: number[]
  lockboxes: number
  spokes: number
}

export function sumBackingLegs(legs: readonly BackingLeg[]): LegSums {
  let locked: bigint | null = null
  let issuance: bigint | null = null
  let burned: bigint | null = null
  let fresh = true
  const unreadable: number[] = []
  const unread: number[] = []
  const burnUnread: number[] = []
  for (const leg of legs) {
    if (!leg.readable) { unreadable.push(leg.chainId); continue }
    if (leg.amount == null) { unread.push(leg.chainId); continue }
    if (!leg.fresh) fresh = false
    if (leg.role === 'lockbox') locked = (locked ?? 0n) + leg.amount
    else {
      issuance = (issuance ?? 0n) + leg.amount
      if (leg.burned != null) burned = (burned ?? 0n) + leg.burned
      else if (leg.burnedExpected) burnUnread.push(leg.chainId)
    }
  }
  return {
    locked, issuance, burned, fresh, unreadable, unread, burnUnread,
    lockboxes: legs.filter(l => l.role === 'lockbox').length,
    spokes: legs.filter(l => l.role === 'spoke').length,
  }
}

/**
 * The backing verdict over every leg. A leg left out of the sums — a chain with
 * no endpoint, or one that did not answer — makes the result `unverified` with
 * that chain named: a missing lockbox understates custody and a missing spoke
 * understates supply, so neither a shortfall nor a balance measured without it
 * is a finding. So does a spoke whose dead-address balance went unread: counting
 * it as zero would state every token retired there as unbacked supply.
 * (`unverified` grades inconclusive, so it can never page.)
 */
export function classifyLegs(
  input: Omit<BackingInput, 'locked' | 'issuance' | 'burned' | 'custodyFresh' | 'originConfigured'>,
  legs: readonly BackingLeg[],
  chainName: (chainId: number) => string = wormholeChainName,
): BackingVerdict & { sums: LegSums } {
  const sums = sumBackingLegs(legs)
  const verdict = classifyBacking({
    ...input,
    locked: sums.locked,
    issuance: sums.issuance,
    burned: sums.burned,
    custodyFresh: sums.fresh,
    // The custody side decides "configured": with no readable lockbox there is
    // nothing to measure supply against, whichever side Hydration is on.
    originConfigured: legs.some(l => l.readable && l.role === 'lockbox'),
  })
  const missing = [...sums.unreadable, ...sums.unread]
  if ((!missing.length && !sums.burnUnread.length) || verdict.status === 'unconfigured') return { ...verdict, sums }
  const roleOf = (chainId: number) => legs.find(l => l.chainId === chainId)?.role === 'spoke' ? 'minted supply' : 'lockbox'
  const said = missing.map(c => `${chainName(c)} (${roleOf(c)}, ${sums.unreadable.includes(c) ? 'no endpoint configured' : 'did not answer'})`)
  const parts = [
    ...(missing.length ? [`Not every chain of this asset could be read: ${said.join(', ')} ${missing.length === 1 ? 'is' : 'are'} left out of the sums, so the figure covers only the chains that answered.`] : []),
    ...(sums.burnUnread.length ? [`The supply at the dead address on ${sums.burnUnread.map(chainName).join(', ')} could not be read, so supply retired there is still counted as circulating.`] : []),
  ]
  return { status: 'unverified', residual: verdict.residual, detail: parts.join(' '), sums }
}

/** What one lockbox can pay out, measured against the flows through Hydration. */
export interface LockboxPayoutInput {
  /** Custody on the lockbox's chain, at the Hydration asset's decimals. Null when unread. */
  balance: bigint | null
  /** Minted (or released) on Hydration from this chain, over every indexed transfer. Null when an amount was unreadable. */
  received: bigint | null
  /** Sent from Hydration to this chain, over every indexed transfer. */
  sent: bigint
  /** Locked on this chain but not yet minted on Hydration. */
  pendingIn: bigint
  /** Burned on Hydration toward this chain but not yet released from it (in flight + queued). */
  pendingOut: bigint
  /** The part of `pendingOut` this lockbox's chain did not confirm executed or pending this cycle. */
  pendingUnresolved?: bigint
  /** How much this lockbox's inbound limiter would let through from Hydration right now. */
  inboundCapacity: bigint | null
  /** Hydration-side supply that could be sent here. */
  circulating: bigint | null
  tolerance: bigint
  /** The balance was read on this cycle. */
  fresh: boolean
  /** Other chains this lockbox's manager also has peers on. */
  sharedWith: readonly number[]
  symbol: string
  decimals: number
}

export interface LockboxPayout {
  status: 'ok' | 'attention' | 'unverified'
  detail: string
  /** received − sent: what Hydration holders have, net, brought in through this lockbox. */
  netFlow: bigint | null
  /**
   * balance − netFlow − pendingIn − pendingOut: custody the flows through
   * Hydration do not explain — the seed a lockbox was funded with outside NTT
   * (the 2026-07 legacy migration), ≈0 for one born with NTT. It should hold
   * still; below zero, the lockbox has released more than it ever took in.
   */
  baseline: bigint | null
  /** balance − pendingOut: what it can release right now. */
  capacity: bigint | null
  /** The most that could be sent toward it before its limiter refills. */
  potential: bigint | null
  /** Whether `capacity` covers `potential`. Informational: a lockbox smaller than its own limit is a fact, not a fault. */
  coversPotential: boolean | null
}

export function lockboxPayout(input: LockboxPayoutInput): LockboxPayout {
  const { balance, received, sent, pendingIn, pendingOut, tolerance: tol } = input
  const netFlow = received == null ? null : received - sent
  const capacity = balance == null ? null : balance - pendingOut
  const caps = [input.circulating, input.inboundCapacity].filter((v): v is bigint => v != null)
  const potential = caps.length ? caps.reduce((a, b) => (a < b ? a : b)) : null
  const coversPotential = capacity != null && potential != null ? capacity + tol >= potential : null
  const baseline = balance != null && netFlow != null ? balance - netFlow - pendingIn - pendingOut : null
  const amt = (v: bigint) => `${humanAmount(v < 0n ? -v : v, input.decimals)} ${input.symbol}`
  const limitNote = coversPotential === false && capacity != null && potential != null
    ? ` It can release ${amt(capacity > 0n ? capacity : 0n)} now while up to ${amt(potential)} could be sent toward it before its limit refills; an exit larger than its custody waits until deposits refill it.`
    : ''
  const out = { netFlow, baseline, capacity, potential, coversPotential }
  if (balance == null) return { ...out, status: 'unverified', detail: 'The lockbox could not be read this cycle.' }
  if (input.sharedWith.length) {
    return { ...out, status: 'unverified', detail: `This lockbox also has peers on chain ${input.sharedWith.join(', ')}, and backs supply there, and the transfers through Hydration alone do not explain its balance.${limitNote}` }
  }
  if (netFlow == null || baseline == null) {
    return { ...out, status: 'unverified', detail: `Not every transfer through this lockbox could be measured, so what it owes cannot be stated.${limitNote}` }
  }
  const shortRelease = capacity != null && capacity < -tol
  const shortFlows = baseline < -tol
  if ((shortRelease || shortFlows) && !input.fresh) {
    return { ...out, status: 'unverified', detail: `This shortfall is based on an older balance, so it is not confirmed.${limitNote}` }
  }
  // Sends its chain did not answer for may already be released from it: a gap
  // they alone could explain is not graded.
  const unresolved = input.pendingUnresolved ?? 0n
  if ((shortRelease || shortFlows) && unresolved > 0n
    && !(balance - (pendingOut - unresolved) < -tol) && !(baseline + unresolved < -tol)) {
    return { ...out, status: 'unverified', detail: `${amt(unresolved)} of transfers toward it were not confirmed by its chain this cycle. They may already be paid out, which would explain the gap.${limitNote}` }
  }
  if (shortRelease) {
    return { ...out, status: 'attention', detail: `Transfers already burned on Hydration toward this lockbox (${amt(pendingOut)}) exceed what it holds (${amt(balance)}).${limitNote}` }
  }
  if (shortFlows) {
    return { ...out, status: 'attention', detail: `This lockbox holds ${amt(balance)} but the transfers through Hydration put ${amt(netFlow + pendingIn + pendingOut)} net into it: it has released ${amt(baseline)} more than it took in, so it cannot cover what holders could send back to it.${limitNote}` }
  }
  const funded = baseline > tol ? `${amt(baseline)} it was funded with outside Wormhole` : null
  const flowText = netFlow > tol
    ? `Covers the net ${amt(netFlow)} Hydration holders brought in through it${funded ? `, plus ${funded}` : ''}.`
    : netFlow < -tol
      ? `Holders have sent ${amt(netFlow)} more back through it than came in, paid out of ${funded ?? 'its seed'}; it still holds ${amt(balance)}.`
      : `In and out of it through Hydration balance${funded ? `; it holds ${funded}` : ''}.`
  return { ...out, status: 'ok', detail: `${flowText}${limitNote}` }
}

// ─────────────────────── inbound amounts from calldata ───────────────────────

/**
 * Every NTT TransceiverMessage inside an extrinsic's call arguments, wherever
 * it sits — a bare `receiveMessage(bytes vaa)`, a relayer's
 * `receiveWormholeMessages`, a batch. The amount of an inbound transfer is in
 * no log, only in this payload, and only the manager's own TransferRedeemed /
 * InboundTransferQueued digest says WHICH payload in the call was executed, so
 * the caller matches on that digest.
 */
export function transceiverMessagesIn(callArgs: string): NttTransceiverMessage[] {
  const out: NttTransceiverMessage[] = []
  for (const match of callArgs.matchAll(/0x([0-9a-fA-F]+)/g)) {
    const body = match[1].toLowerCase()
    let at = body.indexOf(TRANSCEIVER_PREFIX)
    while (at >= 0) {
      if (at % 2 === 0) {
        const parsed = parseNttTransceiverMessage('0x' + body.slice(at))
        if (parsed) out.push(parsed)
      }
      at = body.indexOf(TRANSCEIVER_PREFIX, at + 1)
    }
  }
  return out
}

/** The executed transfer among `messages` whose NTT digest is `digest`, from `sourceChainId`. */
export function messageForDigest(messages: readonly NttTransceiverMessage[], sourceChainId: number, digest: string): NttTransceiverMessage | null {
  const want = digest.toLowerCase()
  return messages.find(m => nttDigest(sourceChainId, m.managerMessage).toLowerCase() === want) ?? null
}

// ─────────────────────── Solana NTT config ───────────────────────

// The manager program's single config account, found by its Anchor
// discriminator rather than a derived address, so no PDA derivation is needed.
export const SOLANA_NTT_CONFIG_DISCRIMINATOR = '9b0caae01efacc82'
export const SOLANA_NTT_CONFIG_LENGTH = 192

export interface SolanaNttConfig {
  mint: string
  mode: number
  chainId: number
  paused: boolean
  custody: string
}

// Fixed byte layout of the config account: [42..74] mint, [106] mode
// (0 = LOCKING), [107..109] chain id u16 BE, [127] paused, [128..160] custody
// token account.
export function parseSolanaNttConfig(bytes: Uint8Array): SolanaNttConfig | null {
  if (bytes.length < 160) return null
  return {
    mint: base58Encode(bytes.subarray(42, 74)),
    mode: bytes[106],
    chainId: (bytes[107] << 8) | bytes[108],
    paused: bytes[127] !== 0,
    custody: base58Encode(bytes.subarray(128, 160)),
  }
}

// The manager program's per-transfer inbox record, one account per redeemed
// inbound message. Both discriminators are the Anchor default — the first eight
// bytes of sha256("account:<TypeName>") — so they identify the account type
// without an IDL and without deriving any PDA.
export const SOLANA_NTT_INBOX_ITEM_DISCRIMINATOR = 'ed8dcc67bb7a395c' // account:InboxItem
export const SOLANA_NTT_INBOX_ITEM_LENGTH = 75

// Anchor lays the account out in declaration order:
//   [0..8] discriminator, [8] init, [9] bump, [10..18] amount u64 LE (in the
//   ORIGIN mint's decimals), [18..50] recipient pubkey, [50..66] transceiver
//   vote bitmap, [66] release status, [67..75] the ReleaseAfter timestamp.
// Status 1 (ReleaseAfter) carries that timestamp; status 2 (Released) does not,
// and Borsh leaves the previous value in the tail rather than zeroing it, so the
// timestamp is only meaningful while the item is still queued.
export const SOLANA_RELEASE_STATUS = { notApproved: 0, releaseAfter: 1, released: 2 } as const

export interface SolanaNttInboxItem {
  bump: number
  amount: bigint
  recipient: string
  status: number
  releaseAfterSec: number | null
}

export function parseSolanaInboxItem(bytes: Uint8Array): SolanaNttInboxItem | null {
  if (bytes.length < SOLANA_NTT_INBOX_ITEM_LENGTH) return null
  if (bytesToHex(bytes.subarray(0, 8)).slice(2) !== SOLANA_NTT_INBOX_ITEM_DISCRIMINATOR) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const status = bytes[66]
  return {
    bump: bytes[9],
    amount: view.getBigUint64(10, true),
    recipient: base58Encode(bytes.subarray(18, 50)),
    status,
    releaseAfterSec: status === SOLANA_RELEASE_STATUS.releaseAfter ? Number(view.getBigInt64(67, true)) : null,
  }
}

/** What an inbox item says of the send it completes. */
export interface SolanaInboxCandidate {
  digest: string
  /** 32-byte hex. */
  recipient: string
  trimmedAmount: bigint
  trimmedDecimals: number
  /** At Hydration's precision; a send without one is matched but never claimed. */
  amount: bigint | null
}

/**
 * Pairs inbox items with the sends they complete: each call answers the first of
 * `candidates` with the item's recipient and amount that no earlier item took, or null.
 * Repeated (recipient, amount) pairs therefore pair up in the candidates' order. An item
 * carries its amount at the origin mint's precision, `peerDecimals`.
 */
export function solanaInboxMatcher<T extends SolanaInboxCandidate>(
  candidates: readonly T[], peerDecimals: number | null,
): (item: Pick<SolanaNttInboxItem, 'recipient' | 'amount'>) => T | null {
  const keyOf = (recipient: string, amount: bigint): string => `${recipient}:${amount}`
  const open = new Map<string, { sends: T[]; next: number }>()
  for (const send of candidates) {
    const key = keyOf(displayChainAddress('solana', send.recipient), deTrim(send.trimmedAmount, send.trimmedDecimals, peerDecimals ?? send.trimmedDecimals))
    const group = open.get(key)
    if (group) group.sends.push(send)
    else open.set(key, { sends: [send], next: 0 })
  }
  // One message can be logged by more than one send row.
  const claimed = new Set<string>()
  return item => {
    const group = open.get(keyOf(item.recipient, item.amount))
    if (!group) return null
    while (group.next < group.sends.length && claimed.has(group.sends[group.next].digest)) group.next += 1
    const send = group.sends[group.next]
    if (!send || send.amount == null) return null
    claimed.add(send.digest)
    return send
  }
}

// ─────────────────────── Sui NTT state ───────────────────────

export interface SuiNttState {
  balance: bigint
  paused: boolean | null
  mode: string | null
  chainId: number | null
  inboxSize: number | null
  /** The manager's own outbound rate limiter, inline on the state object. */
  outboundRateLimit: NttRateLimitState | null
  /** Object id of the peers table; the inbound limiter lives on its entries. */
  peersTableId: string | null
  /** Object id of the inbox table; its entries are the messages accepted. */
  inboxTableId: string | null
}

export function parseSuiNttState(json: unknown): SuiNttState | null {
  const state = json as {
    balance?: unknown; paused?: unknown; mode?: unknown; chain_id?: unknown
    inbox?: unknown; outbox?: unknown; peers?: unknown
  } | null
  if (!state || typeof state !== 'object') return null
  const balance = typeof state.balance === 'string' || typeof state.balance === 'number' ? BigInt(state.balance) : null
  if (balance == null) return null
  const mode = state.mode as { '@variant'?: unknown } | null
  const inbox = state.inbox as { entries?: { size?: unknown; id?: unknown } } | null
  const inboxSize = Number(inbox?.entries?.size)
  const outbox = state.outbox as { rate_limit?: unknown } | null
  const peers = state.peers as { id?: unknown } | null
  const objectId = (v: unknown): string | null => (typeof v === 'string' && /^0x[0-9a-fA-F]+$/.test(v) ? v : null)
  return {
    balance,
    paused: typeof state.paused === 'boolean' ? state.paused : null,
    mode: typeof mode?.['@variant'] === 'string' ? mode['@variant'] : null,
    chainId: Number.isSafeInteger(Number(state.chain_id)) ? Number(state.chain_id) : null,
    inboxSize: Number.isSafeInteger(inboxSize) ? inboxSize : null,
    outboundRateLimit: parseSuiRateLimit(outbox?.rate_limit),
    peersTableId: objectId(peers?.id),
    inboxTableId: objectId(inbox?.entries?.id),
  }
}

// ─────────────────────── Wormholescan normalizer ───────────────────────

export interface NormalizedScanOp {
  id: string
  emitterChain: number
  emitterAddress: string
  sequence: string
  fromChain: number
  toChain: number
  sourceManager: string | null
  recipientManager: string | null
  trimmedAmount: bigint | null
  trimmedDecimals: number | null
  sentAt: string | null
  sourceTx: string | null
  redeemedByScan: boolean
}

const asString = (v: unknown): string | null => (typeof v === 'string' && v.length ? v : null)
const asChain = (v: unknown): number => (Number.isSafeInteger(Number(v)) ? Number(v) : 0)

// Wormholescan returns one row per operation STATE, so the same operation
// arrives several times; a row that carries `targetChain` is the redeemed view
// of it. Dedupe by id and let any redeemed row win, or a redeemed transfer looks
// pending purely because a stale row sorted last.
export function normalizeScanOperations(rows: readonly unknown[]): NormalizedScanOp[] {
  const byId = new Map<string, NormalizedScanOp>()
  for (const row of rows) {
    const op = row as {
      id?: unknown
      emitterChain?: unknown
      emitterAddress?: { hex?: unknown }
      sequence?: unknown
      targetChain?: unknown
      sourceChain?: { timestamp?: unknown; transaction?: { txHash?: unknown } }
      content?: {
        payload?: {
          transceiverMessage?: { sourceNttManager?: unknown; recipientNttManager?: unknown }
          nttMessage?: { trimmedAmount?: { amount?: unknown; decimals?: unknown } }
        }
        standarizedProperties?: { fromChain?: unknown; toChain?: unknown }
      }
    } | null
    const id = asString(op?.id)
    if (!id) continue
    const payload = op?.content?.payload
    const trimmed = payload?.nttMessage?.trimmedAmount
    const amountRaw = trimmed?.amount
    let trimmedAmount: bigint | null = null
    try { trimmedAmount = typeof amountRaw === 'string' || typeof amountRaw === 'number' ? BigInt(amountRaw) : null } catch { trimmedAmount = null }
    // "standarized" is Wormholescan's own spelling; do not correct it.
    const props = op?.content?.standarizedProperties
    const next: NormalizedScanOp = {
      id,
      emitterChain: asChain(op?.emitterChain),
      emitterAddress: stripHex(asString(op?.emitterAddress?.hex) ?? '').padStart(64, '0'),
      sequence: String(op?.sequence ?? ''),
      fromChain: asChain(props?.fromChain),
      toChain: asChain(props?.toChain),
      sourceManager: asString(payload?.transceiverMessage?.sourceNttManager),
      recipientManager: asString(payload?.transceiverMessage?.recipientNttManager),
      trimmedAmount,
      trimmedDecimals: Number.isSafeInteger(Number(trimmed?.decimals)) ? Number(trimmed?.decimals) : null,
      sentAt: asString(op?.sourceChain?.timestamp),
      sourceTx: asString(op?.sourceChain?.transaction?.txHash),
      redeemedByScan: op?.targetChain != null && typeof op.targetChain === 'object',
    }
    const prev = byId.get(id)
    if (!prev) { byId.set(id, next); continue }
    byId.set(id, {
      id,
      emitterChain: prev.emitterChain || next.emitterChain,
      emitterAddress: /[^0]/.test(prev.emitterAddress) ? prev.emitterAddress : next.emitterAddress,
      sequence: prev.sequence || next.sequence,
      fromChain: prev.fromChain || next.fromChain,
      toChain: prev.toChain || next.toChain,
      sourceManager: prev.sourceManager ?? next.sourceManager,
      recipientManager: prev.recipientManager ?? next.recipientManager,
      trimmedAmount: prev.trimmedAmount ?? next.trimmedAmount,
      trimmedDecimals: prev.trimmedDecimals ?? next.trimmedDecimals,
      sentAt: prev.sentAt ?? next.sentAt,
      sourceTx: prev.sourceTx ?? next.sourceTx,
      redeemedByScan: prev.redeemedByScan || next.redeemedByScan,
    })
  }
  return [...byId.values()]
}

// ─────────────────────── in-flight determination ───────────────────────

export interface ManagerFacts {
  assetId: number
  symbol: string
  decimals: number
  manager: string
  originChainId: number
  peerDecimals: number | null
}

export interface OutboundSend {
  sequence: string
  emitterAddress: string
  toChain: number
  assetId: number
  amount: bigint
  sentAtMs: number
  blockHeight: number
  txRef: string | null
  /** The NTT message identity the receiving chain records against. */
  digest: string
}

export interface InflightContext {
  hydrationChainId: number
  // 32-byte lowercase hex (0x-prefixed) of a manager on either side → the asset
  // it belongs to. Both the Hydration manager and the origin peer are keyed, so
  // an operation resolves whichever end Wormholescan names.
  assetByManager: Map<string, ManagerFacts>
  redeemedInbound: Set<string>
  outboundSends: readonly OutboundSend[]
  // Per target chain, the digests that chain's own manager says it has executed,
  // read in the same pass as its custody balance. This is the authority wherever
  // it is present: custody and redemption then move together, so the window in
  // which an unlock has reduced custody while the transfer still counts as in
  // flight — which reads as a deficit the size of that transfer — cannot open.
  // A chain absent from this map falls back to the counts below, then the scan.
  //
  // It carries only the digests THIS cycle asked about; one already resolved is
  // never asked again, so it is not a complete statement on its own.
  executedOutboundByChain?: Map<number, ReadonlySet<string>>
  // Every digest a target chain has confirmed executed, on this cycle or any
  // earlier one. An execution is permanent, so this outranks both the per-chain
  // sets and the scan: a chain that fails to answer must not un-resolve a
  // redemption already witnessed, or its unlock — which has already left the
  // custody balance the cycle carries over — is subtracted a second time as a
  // transfer still in flight.
  executedOutbound?: ReadonlySet<string>
  // Per target chain, how many of OUR sends that chain's own state says are
  // still unredeemed. Present only for chains Wormholescan cannot resolve (Sui);
  // absent means "trust the scan".
  unresolvedOutboundByChain?: Map<number, number>
  // Per target chain whose redemptions Wormholescan does not index and whose
  // manager answers per digest (NEAR): the digests it answered NOT executed this
  // cycle. A send to such a chain is never decided by the scan — executed
  // (`executedOutbound`) settles it, answered-not-executed is in flight, and
  // anything the chain did not answer is in flight but `unresolved`.
  scanBlindOutbound?: Map<number, ReadonlySet<string>>
  // VAA keys of our sends the origin's rate limiter is already holding. They are
  // redeemed, so they are not in flight, and the queued term already subtracts
  // them — counting them twice would subtract the same amount twice and raise a
  // deficit that does not exist.
  queuedOutbound?: ReadonlySet<string>
  nowMs: number
  lookbackMs: number
}

const managerKey = (value: string): string => '0x' + stripHex(value).padStart(64, '0')

// An operation Wormholescan cannot resolve is treated as REDEEMED, never as
// in flight: an over-counted in-flight amount subtracts from the residual and
// would raise a deficit that does not exist, while an under-counted one only
// widens the surplus.
export function decideInflight(ops: readonly NormalizedScanOp[], ctx: InflightContext): WormholeInflightOp[] {
  const out: WormholeInflightOp[] = []
  const cutoff = ctx.nowMs - ctx.lookbackMs

  for (const op of ops) {
    if (op.toChain !== ctx.hydrationChainId) continue
    const sentMs = op.sentAt ? Date.parse(op.sentAt) : NaN
    if (Number.isFinite(sentMs) && sentMs < cutoff) continue
    if (ctx.redeemedInbound.has(vaaKey(op.emitterChain, op.emitterAddress, op.sequence))) continue
    const facts = (op.recipientManager ? ctx.assetByManager.get(managerKey(op.recipientManager)) : null)
      ?? (op.sourceManager ? ctx.assetByManager.get(managerKey(op.sourceManager)) : null)
      ?? null
    const amount = facts && op.trimmedAmount != null && op.trimmedDecimals != null
      ? deTrim(op.trimmedAmount, op.trimmedDecimals, facts.decimals)
      : null
    out.push({
      id: op.id,
      direction: 'in',
      assetId: facts ? String(facts.assetId) : null,
      symbol: facts ? facts.symbol : null,
      amount: amount != null ? amount.toString() : null,
      amountUsd: null,
      fromChainId: op.fromChain || op.emitterChain,
      toChainId: op.toChain,
      sequence: op.sequence,
      sentAt: op.sentAt,
      sourceTx: op.sourceTx,
    })
  }

  const scanByKey = new Map<string, NormalizedScanOp>()
  for (const op of ops) scanByKey.set(vaaKey(op.emitterChain, op.emitterAddress, op.sequence), op)

  // Sends the target chain's own state says are still pending, newest first: the
  // chain reports a count, not identities, so the newest unmatched sends are the
  // ones still in flight.
  const pendingBudget = new Map<number, number>()
  for (const [chainId, count] of ctx.unresolvedOutboundByChain ?? []) pendingBudget.set(chainId, Math.max(0, count))

  const sends = [...ctx.outboundSends].sort((a, b) => b.sentAtMs - a.sentAtMs || Number(BigInt(b.sequence) - BigInt(a.sequence)))
  for (const send of sends) {
    if (send.sentAtMs < cutoff) continue
    const key = vaaKey(ctx.hydrationChainId, send.emitterAddress, send.sequence)
    if (ctx.queuedOutbound?.has(key)) continue
    if (ctx.executedOutbound?.has(send.digest)) continue
    const scanOp = scanByKey.get(key)
    let pending: boolean
    let unresolved = false
    const executed = ctx.executedOutboundByChain?.get(send.toChain)
    const blind = ctx.scanBlindOutbound?.get(send.toChain)
    if (blind) {
      pending = true
      unresolved = !blind.has(send.digest)
    } else if (executed) {
      pending = !executed.has(send.digest)
    } else if (ctx.unresolvedOutboundByChain?.has(send.toChain)) {
      const budget = pendingBudget.get(send.toChain) ?? 0
      pending = budget > 0
      if (pending) pendingBudget.set(send.toChain, budget - 1)
    } else {
      pending = scanOp != null && !scanOp.redeemedByScan
    }
    if (!pending) continue
    const facts = [...ctx.assetByManager.values()].find(f => f.assetId === send.assetId) ?? null
    out.push({
      id: scanOp?.id ?? `${ctx.hydrationChainId}/${stripHex(send.emitterAddress).padStart(64, '0')}/${send.sequence}`,
      direction: 'out',
      assetId: String(send.assetId),
      symbol: facts?.symbol ?? null,
      amount: send.amount.toString(),
      amountUsd: null,
      fromChainId: ctx.hydrationChainId,
      toChainId: send.toChain,
      sequence: send.sequence,
      sentAt: new Date(send.sentAtMs).toISOString(),
      sourceTx: send.txRef,
      ...(unresolved ? { unresolved: true as const } : {}),
    })
  }

  out.sort((a, b) => (Date.parse(b.sentAt ?? '') || 0) - (Date.parse(a.sentAt ?? '') || 0))
  return out
}

// ─────────────────────── inbound mint matching ───────────────────────

export interface DepositCandidate { eventIndex: number; assetId: number; who: string; amount: bigint }

// An inbound redemption mints straight to the recipient with no marker of its
// own, and the same extrinsic can carry unrelated deposits of the SAME asset —
// the relayer's gas refund and the treasury's fee cut, both in WETH. The
// discriminator is the wire format: an NTT amount is a trimmed payload value
// widened back out, so it is always a whole multiple of the trim step, which a
// fee never is. Where several rows still qualify, the mint is the earliest.
export function matchInboundDeposit(
  candidates: readonly DepositCandidate[],
  assetId: number,
  assetDecimals: number,
  trimmedDecimals: number,
): DepositCandidate | null {
  const step = pow10(Math.max(0, assetDecimals - trimmedDecimals))
  const sameAsset = candidates.filter(c => c.assetId === assetId).sort((a, b) => a.eventIndex - b.eventIndex)
  const onStep = sameAsset.filter(c => c.amount > 0n && c.amount % step === 0n)
  return onStep[0] ?? sameAsset[0] ?? null
}

// ─────────────────────── environment ───────────────────────

// Optional JSON map of Wormhole chain id → endpoint. An absent or malformed
// value disables origin custody reads for the affected chains; it never fails
// startup, and no URL is ever logged.
export function parseOriginRpcUrls(raw: string | undefined): Map<number, string> {
  const out = new Map<number, string>()
  const value = raw?.trim()
  if (!value) return out
  let parsed: unknown
  try { parsed = JSON.parse(value) } catch {
    console.error('[wormhole] WORMHOLE_ORIGIN_RPC_URLS is not valid JSON; origin custody reads are disabled')
    return out
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    console.error('[wormhole] WORMHOLE_ORIGIN_RPC_URLS must be a JSON object keyed by Wormhole chain id; origin custody reads are disabled')
    return out
  }
  for (const [key, url] of Object.entries(parsed as Record<string, unknown>)) {
    const chainId = Number(key)
    if (!Number.isSafeInteger(chainId) || chainId <= 0) continue
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url.trim())) continue
    out.set(chainId, url.trim())
  }
  return out
}

// ─────────────────────── summary ───────────────────────

export function summarizeWormhole(detail: WormholeBridgeDetail | null): WormholeSummary | null {
  if (!detail) return null
  // The queue was read only where at least one asset came back with a figure;
  // otherwise "nothing queued" would be a claim nothing measured.
  const queuedKnown = detail.assets.some(a => a.queued != null)
  let queuedUsd: number | null = queuedKnown ? 0 : null
  if (queuedKnown) for (const q of detail.queued) if (q.amountUsd != null) queuedUsd = (queuedUsd ?? 0) + q.amountUsd
  return {
    assets: detail.assets.length,
    lockedUsd: detail.totals.lockedUsd,
    issuanceUsd: detail.totals.issuanceUsd,
    inflightCount: detail.scan.configured ? detail.inflight.length : null,
    inflightUsd: detail.totals.inflightUsd,
    queuedCount: queuedKnown ? detail.queued.length : null,
    queuedUsd,
    worstStatus: worstStatus(detail.assets.map(a => a.status)),
    deficitUsd: detail.totals.deficitUsd,
    surplusUsd: detail.totals.surplusUsd,
    asOf: detail.asOf,
    indexBehind: detail.indexBehind,
    lockboxCount: detail.lockboxes?.length ?? 0,
    lockboxAttention: (detail.lockboxes ?? []).filter(l => l.status === 'attention').length,
  }
}

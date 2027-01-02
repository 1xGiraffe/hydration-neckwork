import { z } from 'zod'
import { EVM_CHAIN_META } from '../../services/evmChains.ts'
import { iso } from '../../services/isoTimestamp.ts'
import { ExplorerUpstreamError } from './explorerUpstream.ts'

// One account's cross-chain transfers: the explorer's Cross-chain tab of an account page
// (`/explorer/address/<account>/activity?type=xcm`) without the cross-chain swaps it also
// lists (`action=xcm`; those are in `/v1/activity/trades`), led by the transfers on their way here
// (`/explorer/journeys/under-way`), mapped field by field into the public row.

// What the public row reads off an explorer row — nothing else is looked at. zod strips
// every other field, so whatever the explorer adds stays out of the contract.
const zFarAccount = z.object({ raw: z.string(), address: z.string() }).nullable().optional()
const zInt = z.number().int()
export const zExplorerTransferRow = z.object({
  type: z.string(),
  blockHeight: zInt.nonnegative(),
  timestamp: z.string(),
  eventIndex: zInt.nullable().optional(),
  extrinsicIndex: zInt.nullable().optional(),
  who: z.object({ accountId: z.string() }).nullable().optional(),
  asset: z.object({ assetId: zInt.nonnegative() }).nullable().optional(),
  amount: z.string().nullable().optional(),
  valueUsd: z.number().nullable().optional(),
  xcmDir: z.enum(['in', 'out']).optional(),
  xcmLegIndex: zInt.optional(),
  bridge: z.string().nullable().optional(),
  messageId: z.string().nullable().optional(),
  fromChain: z.string().nullable().optional(),
  fromParachainId: zInt.nullable().optional(),
  fromAccount: zFarAccount,
  fromTxUrl: z.string().nullable().optional(),
  destChain: z.string().nullable().optional(),
  destParachainId: zInt.nullable().optional(),
  destAccount: zFarAccount,
  destTxUrl: z.string().nullable().optional(),
  onward: z.object({ chain: z.string().nullable(), account: zFarAccount }).optional(),
  xcmTrapped: z.object({}).optional(),
  journey: z.object({
    status: z.string(),
    sentAt: z.string().nullable(),
    receivedAt: z.string().nullable(),
    guardians: z.object({ signed: zInt, quorum: zInt, total: zInt }).optional(),
  }).optional(),
})
export type ExplorerTransferRow = z.infer<typeof zExplorerTransferRow>

export const TRANSFER_STATUSES = ['sent', 'signing', 'signed', 'forwarded', 'delivered', 'failed', 'unconfirmed', 'dropped'] as const
export type TransferStatus = (typeof TRANSFER_STATUSES)[number]
export const TRANSFER_BRIDGES = ['wormhole', 'basejump', 'snowbridge', 'hyperbridge'] as const
export type TransferBridge = (typeof TRANSFER_BRIDGES)[number]

export interface TransferEnd {
  chain: string | null
  chainId: string | null
  address: string | null
  txUrl: string | null
  timestamp: string | null
}
export interface CrossChainTransfer {
  id: string
  messageId: string | null
  direction: 'in' | 'out'
  status: TransferStatus
  bridge: TransferBridge | null
  blockHeight: number | null
  eventIndex: number | null
  extrinsicIndex: number | null
  asset: string | null
  amount: string | null
  valueUsd: string | null
  origin: TransferEnd
  destination: TransferEnd
  via: TransferEnd | null
  wormhole: { signatures: number; signaturesRequired: number; redeemable: boolean } | null
  explorerPath: string | null
}

const HYDRATION = { chain: 'Hydration', chainId: 'polkadot:2034' }
// The chains with one network each; every other id is a number the explorer states or an EVM chain's own.
const CHAIN_IDS: Record<string, string> = {
  Polkadot: 'polkadot:0', Kusama: 'kusama:0', 'Kusama AssetHub': 'kusama:1000',
  Solana: 'solana:101', Sui: 'sui:0x35834a8a', NEAR: 'near:397', Zcash: 'zcash:mainnet', Bitcoin: 'bitcoin:mainnet',
  ...Object.fromEntries(Object.entries(EVM_CHAIN_META).map(([id, { name }]) => [name, `ethereum:${id}`])),
}
/** `<ecosystem>:<chain id>` of a chain the explorer names, or null for one without a known id. */
export function chainIdOf(name: string | null | undefined, parachainId: number | null | undefined): string | null {
  if (parachainId != null) return `polkadot:${parachainId}`
  if (!name) return null
  const evm = /^EVM chain (\d+)$/.exec(name)
  return evm ? `ethereum:${evm[1]}` : CHAIN_IDS[name] ?? null
}

const HEX_ACCOUNT = /^0x[0-9a-f]{40}([0-9a-f]{24})?$/
const RAW = /^\d+$/
// A substrate or EVM account as its hex key, any other chain's address as that chain writes it.
function farAddress(account: ExplorerTransferRow['fromAccount'], chainId: string | null): string | null {
  if (!account) return null
  const raw = account.raw.toLowerCase()
  const hexChain = chainId == null || /^(polkadot|kusama|ethereum):/.test(chainId)
  return (hexChain && HEX_ACCOUNT.test(raw) ? raw : account.address) || null
}

const rawOf = (amount: string | null | undefined): string | null => (amount != null && RAW.test(amount) ? amount : null)
const usdOf = (usd: number | null | undefined): string | null => (usd != null && Number.isFinite(usd) ? usd.toFixed(2) : null)
const accountOf = (who: ExplorerTransferRow['who']): string | null => {
  const id = who?.accountId.toLowerCase()
  return id && HEX_ACCOUNT.test(id) ? id : null
}

function statusOf(row: ExplorerTransferRow): TransferStatus {
  if (row.xcmTrapped) return 'failed'
  // An inbound row of ours IS the arrival, whether or not a reader saw the send.
  if (row.xcmDir === 'in' && row.blockHeight > 0) return 'delivered'
  // An outbound one without a journey was never followed past Hydration.
  return TRANSFER_STATUSES.find(s => s === row.journey?.status) ?? 'unconfirmed'
}

/** One explorer row as the public row; null for a row of another type. */
export function crossChainTransfer(row: ExplorerTransferRow): CrossChainTransfer | null {
  if (row.type !== 'xcm' || !row.xcmDir) return null
  const inbound = row.xcmDir === 'in'
  // No block of ours holds a transfer still on its way here: the explorer gives it height 0.
  const indexed = row.blockHeight > 0
  const status = statusOf(row)
  const at = iso(row.timestamp)
  const sentAt = row.journey?.sentAt ?? (inbound && indexed ? null : at)
  const receivedAt = row.journey?.receivedAt ?? (inbound && indexed ? at : null)
  const local: TransferEnd = {
    ...HYDRATION, address: accountOf(row.who), txUrl: null, timestamp: inbound ? receivedAt : sentAt,
  }
  const farName = (inbound ? row.fromChain : row.destChain) ?? null
  const farId = chainIdOf(farName, inbound ? row.fromParachainId : row.destParachainId)
  const far: TransferEnd = {
    chain: farName, chainId: farId, address: farAddress(inbound ? row.fromAccount : row.destAccount, farId),
    txUrl: (inbound ? row.fromTxUrl : row.destTxUrl) ?? null, timestamp: inbound ? sentAt : receivedAt,
  }
  const onwardId = row.onward ? chainIdOf(row.onward.chain, null) : null
  const final: TransferEnd | null = !inbound && row.onward
    ? { chain: row.onward.chain, chainId: onwardId, address: farAddress(row.onward.account, onwardId), txUrl: null, timestamp: null }
    : null
  const guardians = row.journey?.guardians
  const messageId = row.messageId?.toLowerCase() ?? null
  const place = indexed && row.eventIndex != null ? `${row.blockHeight}-e${row.eventIndex}`
    : indexed && row.extrinsicIndex != null ? `${row.blockHeight}-${row.extrinsicIndex}` : null
  const asset = row.asset ? String(row.asset.assetId) : null
  return {
    id: [place ?? messageId ?? at, row.xcmDir, asset ?? '', ...(row.xcmLegIndex ? [row.xcmLegIndex] : [])].join(':'),
    messageId,
    direction: row.xcmDir,
    status,
    bridge: TRANSFER_BRIDGES.find(b => b === row.bridge?.toLowerCase()) ?? null,
    blockHeight: indexed ? row.blockHeight : null,
    eventIndex: indexed ? row.eventIndex ?? null : null,
    extrinsicIndex: indexed ? row.extrinsicIndex ?? null : null,
    asset,
    amount: rawOf(row.amount),
    valueUsd: usdOf(row.valueUsd),
    origin: inbound ? far : local,
    destination: inbound ? local : final ?? far,
    via: final ? far : null,
    wormhole: guardians
      ? { signatures: guardians.signed, signaturesRequired: guardians.quorum, redeemable: status === 'signed' }
      : null,
    explorerPath: place ?? messageId ? `/cross-chain/${place ?? messageId}` : null,
  }
}

/** The explorer's answer as rows; a body that is not a row list is an upstream fault. */
export function parseTransferRows(body: unknown): (CrossChainTransfer | null)[] {
  const parsed = z.array(zExplorerTransferRow).safeParse(body)
  if (!parsed.success) throw new ExplorerUpstreamError('explorer cross-chain rows have an unexpected shape', 200, 502)
  return parsed.data.map(crossChainTransfer)
}

const timeOf = (t: CrossChainTransfer): string => (t.direction === 'in' ? t.destination.timestamp ?? t.origin.timestamp : t.origin.timestamp) ?? ''
/**
 * A first page with the transfers on their way here among its rows, by the time they were
 * sent. Hydration holds no row of those yet; an outbound one has its own from the start.
 */
export function withUnderWay(page: readonly CrossChainTransfer[], underWay: readonly CrossChainTransfer[]): CrossChainTransfer[] {
  const have = new Set(page.map(t => t.messageId))
  const adding = underWay.filter(t => t.direction === 'in' && !have.has(t.messageId))
  return adding.length ? [...page, ...adding].sort((a, b) => timeOf(b).localeCompare(timeOf(a))) : [...page]
}

import { z } from 'zod'
import { iso } from '../../services/isoTimestamp.ts'
import { ExplorerUpstreamError } from './explorerUpstream.ts'

// The chain-wide trade activity feed: the explorer's Activity page, Trade tab
// (`/explorer/activity?type=trade`), finalized rows only and without protocol revenue,
// mapped field by field into the public row.

// What the public row reads off an explorer activity row — nothing else is looked at.
// zod strips every other field, so whatever the explorer adds stays out of the contract.
const zAccountRef = z.object({ accountId: z.string() }).nullable().optional()
const zAssetRef = z.object({ assetId: z.number().int().nonnegative() }).nullable().optional()
const zInt = z.number().int()
export const zExplorerTradeRow = z.object({
  type: z.string(),
  blockHeight: zInt.nonnegative(),
  timestamp: z.string(),
  eventIndex: zInt.nullable().optional(),
  extrinsicIndex: zInt.nullable().optional(),
  who: zAccountRef,
  assetIn: zAssetRef,
  assetOut: zAssetRef,
  amountIn: z.string().nullable().optional(),
  amountOut: z.string().nullable().optional(),
  valueUsd: z.number().nullable().optional(),
  dca: z.boolean().optional(),
  dcaStatus: z.string().optional(),
  dcaScheduleId: zInt.optional(),
  otcAction: z.string().optional(),
  otcOrderId: zInt.optional(),
  otcPartial: z.boolean().optional(),
  intentId: z.string().optional(),
  intentKind: z.string().optional(),
  intentAction: z.string().optional(),
  intentPartial: z.boolean().optional(),
  xcswapStatus: z.string().nullable().optional(),
  xcswapDestChain: z.string().nullable().optional(),
  xcswapDestChainName: z.string().nullable().optional(),
  xcswapDestSymbol: z.string().nullable().optional(),
  xcswapDestAmount: z.string().nullable().optional(),
  xcswapDestDecimals: zInt.nullable().optional(),
  finalized: z.boolean().optional(),
  mempool: z.boolean().optional(),
})
export type ExplorerTradeRow = z.infer<typeof zExplorerTradeRow>

export const TRADE_KINDS = [
  'swap', 'dca', 'dcaFailed',
  'otcPlace', 'otcFill', 'otcPull',
  'intentPlace', 'intentFill', 'intentCancel', 'intentExpire', 'intentDcaTrade',
  'crossChainSwap',
] as const
export type TradeKind = (typeof TRADE_KINDS)[number]

export const TRADE_KIND_DESCRIPTION = [
  '`swap` — a market trade: a Router route or a direct pool trade (Omnipool, Stableswap, XYK, LBP), a Hollar Stability Module trade, or a direct swap against a concentrated-liquidity (Uniswap v3) pool. One row per user-level trade: a multi-hop route is one row in the pair the user named.',
  '`dca` — one execution of a DCA schedule (the DCA pallet era); `dcaScheduleId` names the schedule.',
  '`dcaFailed` — a DCA execution that did not trade; `amountOut` is null, `amountIn` is the amount it would have sold.',
  '`otcPlace` / `otcFill` / `otcPull` — an OTC order placed, filled (`otc.partial` for a partial fill), or pulled by its owner. A place and a pull carry the ORDER\'s terms (what it offers and asks), not a trade.',
  '`intentPlace` / `intentFill` / `intentCancel` / `intentExpire` / `intentDcaTrade` — an ICE intent (limit order or DCA intent; `intent.kind`) placed, filled (`intent.partialFill` when the fill resolved only part of it), cancelled, expired, or one trade of a DCA intent. A place, cancel and expire carry the intent\'s terms.',
  '`crossChainSwap` — a swap out to another chain through NEAR Intents: `assetIn`/`amountIn` are the Hydration side the chain records; `assetOut`/`amountOut` are null, and `crossChain` carries the destination as resolved off chain (null fields until it is).',
].join('\n')

function kindOf(row: ExplorerTradeRow): TradeKind | null {
  switch (row.type) {
    case 'trade':
      if (row.dcaStatus === 'failed') return 'dcaFailed'
      if (row.dcaStatus != null) return null
      return row.dca ? 'dca' : 'swap'
    case 'otc':
      return row.otcAction === 'Place' ? 'otcPlace' : row.otcAction === 'Fill' ? 'otcFill' : row.otcAction === 'Pull' ? 'otcPull' : null
    case 'intent':
      switch (row.intentAction) {
        case 'Place': return 'intentPlace'
        case 'Fill': case 'PartialFill': return 'intentFill'
        case 'Cancel': return 'intentCancel'
        case 'Expire': return 'intentExpire'
        case 'DcaTrade': return 'intentDcaTrade'
        default: return null
      }
    case 'xcswap': return 'crossChainSwap'
    default: return null
  }
}

const INTENT_SLUG: Record<string, string> = {
  Place: 'intent-place', Fill: 'intent-fill', PartialFill: 'intent-fill', Cancel: 'intent-cancel', Expire: 'intent-expire', DcaTrade: 'intent-dca-trade',
}
const OTC_SLUG: Record<string, string> = { Place: 'otc-place', Fill: 'otc-fill', Pull: 'otc-pull' }

/**
 * Where the explorer's own Activity table links this row — the same target, so a link
 * from the UI lands on the page an explorer reader reaches by clicking the row
 * (explorer-ui ActivityTable: activityId + activityHref, feed rows):
 *
 *   - a DCA execution (or failed one) → its schedule, /dca/<scheduleId>
 *   - an intent row → its order, /intent/<intentId>
 *   - a cross-chain swap → the extrinsic that placed it, /extrinsic/<block>-<index>
 *   - any other row → /<slug>/<block>-e<eventIndex> (swap, otc-fill, …), or
 *     /<slug>/<block>-<extrinsicIndex> when the row has no event coordinates
 *
 * Null when the explorer offers no target either (a cross-chain swap with no extrinsic,
 * a row with no coordinates).
 */
export function explorerPathOf(row: ExplorerTradeRow): string | null {
  const b = row.blockHeight
  if (row.type === 'xcswap') return row.extrinsicIndex != null ? `/extrinsic/${b}-${row.extrinsicIndex}` : null
  if (row.dca && row.dcaScheduleId != null) return `/dca/${row.dcaScheduleId}`
  if (row.type === 'intent' && row.intentId != null && /^\d+$/.test(row.intentId)) return `/intent/${row.intentId}`
  const coords = row.eventIndex != null ? `${b}-e${row.eventIndex}` : row.extrinsicIndex != null ? `${b}-${row.extrinsicIndex}` : null
  if (!coords) return null
  const slug = row.type === 'trade' ? (row.dca ? 'dca' : 'swap')
    : row.type === 'otc' ? OTC_SLUG[row.otcAction ?? '']
    : row.type === 'intent' ? INTENT_SLUG[row.intentAction ?? '']
    : undefined
  return slug ? `/${slug}/${coords}` : null
}

export interface TradeActivityRow {
  id: string
  kind: TradeKind
  blockHeight: number
  eventIndex: number | null
  extrinsicIndex: number | null
  timestamp: string
  account: string | null
  assetIn: string | null
  amountIn: string | null
  assetOut: string | null
  amountOut: string | null
  valueUsd: string | null
  dcaScheduleId: number | null
  intent: { id: string; kind: 'swap' | 'dca'; partiallyFillable: boolean; partialFill: boolean } | null
  otc: { orderId: number; partial: boolean } | null
  crossChain: { destinationChain: string | null; destinationSymbol: string | null; destinationAmount: string | null; destinationDecimals: number | null; status: string | null } | null
  explorerPath: string | null
}

const HEX_ACCOUNT = /^0x[0-9a-f]{40}([0-9a-f]{24})?$/
const RAW = /^\d+$/

/** One explorer row as the public row; null for a row that is not part of this feed. */
export function tradeActivityRow(row: ExplorerTradeRow): TradeActivityRow | null {
  // Defensive: the upstream is asked for finalized rows only.
  if (row.finalized === false || row.mempool === true) return null
  const kind = kindOf(row)
  if (!kind) return null
  const account = row.who?.accountId?.toLowerCase() ?? null
  const path = explorerPathOf(row)
  const eventIndex = row.eventIndex ?? null
  const extrinsicIndex = row.extrinsicIndex ?? null
  return {
    id: eventIndex != null ? `${row.blockHeight}-${eventIndex}` : `${row.blockHeight}-x${extrinsicIndex ?? ''}`,
    kind,
    blockHeight: row.blockHeight,
    eventIndex,
    extrinsicIndex,
    timestamp: iso(row.timestamp),
    account: account && HEX_ACCOUNT.test(account) ? account : null,
    assetIn: row.assetIn ? String(row.assetIn.assetId) : null,
    amountIn: row.amountIn != null && RAW.test(row.amountIn) ? row.amountIn : null,
    assetOut: kind === 'crossChainSwap' || !row.assetOut ? null : String(row.assetOut.assetId),
    amountOut: kind === 'crossChainSwap' || row.amountOut == null || !RAW.test(row.amountOut) ? null : row.amountOut,
    valueUsd: row.valueUsd != null && Number.isFinite(row.valueUsd) ? row.valueUsd.toFixed(2) : null,
    dcaScheduleId: (kind === 'dca' || kind === 'dcaFailed') ? row.dcaScheduleId ?? null : null,
    intent: row.type === 'intent' && row.intentId != null && RAW.test(row.intentId)
      ? { id: row.intentId, kind: row.intentKind === 'dca' ? 'dca' : 'swap', partiallyFillable: row.intentPartial === true, partialFill: row.intentAction === 'PartialFill' }
      : null,
    otc: row.type === 'otc' && row.otcOrderId != null ? { orderId: row.otcOrderId, partial: row.otcPartial === true } : null,
    crossChain: kind === 'crossChainSwap'
      ? {
        destinationChain: row.xcswapDestChainName ?? row.xcswapDestChain ?? null,
        destinationSymbol: row.xcswapDestSymbol ?? null,
        destinationAmount: row.xcswapDestAmount != null && RAW.test(row.xcswapDestAmount) ? row.xcswapDestAmount : null,
        destinationDecimals: row.xcswapDestDecimals ?? null,
        status: row.xcswapStatus ?? null,
      }
      : null,
    explorerPath: path,
  }
}

/** The explorer's answer as rows; a body that is not a row list is an upstream fault. */
export function parseExplorerTradeRows(body: unknown): ExplorerTradeRow[] {
  const parsed = z.array(zExplorerTradeRow).safeParse(body)
  if (!parsed.success) throw new ExplorerUpstreamError('explorer activity rows have an unexpected shape', 200, 502)
  return parsed.data
}

/**
 * One upstream page as what is held in process: every upstream row's position (so a
 * cursor can be cut and a page known to be short) and its public row, or null for a
 * row this feed does not publish. Only the mapped row is held, never the explorer's.
 */
export interface UpstreamTradeEntry { blockHeight: number; eventIndex: number; row: TradeActivityRow | null }
export interface UpstreamTradePage { rows: UpstreamTradeEntry[] }
export function parseUpstreamTradePage(body: unknown): UpstreamTradePage {
  return { rows: parseExplorerTradeRows(body).map(row => ({ blockHeight: row.blockHeight, eventIndex: row.eventIndex ?? -1, row: tradeActivityRow(row) })) }
}

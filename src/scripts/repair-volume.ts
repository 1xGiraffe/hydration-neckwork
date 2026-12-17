import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import type { ClickHouseSettings } from '@clickhouse/client'
import { createClickHouseClient, type ClickHouseClient } from '../db/client.js'
import type { PriceRow, TradeVolumeRow } from '../db/schema.js'
import { rebuildOHLCForTimeRange } from '../ohlc/repair.js'
import { ALL_SWAP_EVENT_NAMES, BROADCAST_SWAP_EVENT_NAMES, LEGACY_SWAP_EVENT_NAMES, decodeRawTrade, decodeRawUniswapV3Swap, resolveRawOtcSides, type DecodedRawTrade, type RawTradeEventRow, type TradeAssetAmount } from './tradeEventDecoder.js'
import { OTC_FILL_EVENT_NAMES } from '../blocks/otcCounterparty.js'
import {
  ICE_FIRST_BLOCK,
  ICE_POT_ACCOUNT,
  ICE_SETTLEMENT_TRANSFER_EVENTS,
  ICE_SOLUTION_CALL,
  bookIceSettlements,
  ICE_FILL_EVENTS,
  iceStatedFillOf,
  icePotLegOf,
  isUnattributableVolumePot,
  type IceBookingAccess,
  type IcePotLeg,
  type IceStatedFill,
} from '../blocks/icePotSettlement.js'
import { EVM_LOG_EVENT_NAME, resolveEvmTokenAssetId, routedUniswapV3Extrinsics, type UniswapV3PoolIndex, type UniswapV3PoolTokens } from '../price/uniswapV3.js'
import { aggregateTradeVolumeRows, decimalToScaledBigInt, formatDecimal128, sumBigIntStrings, sumDecimal128Strings, sumVolumeFields } from '../blocks/volumeMath.js'
import { foldOmnipoolHubHops } from '../blocks/hubHops.js'
export { decimalToScaledBigInt, formatDecimal128 } from '../blocks/volumeMath.js'
const DEFAULT_CHUNK_SIZE = 5_000
const DEFAULT_SAFETY_LAG_BLOCKS = 100
const DEFAULT_KEY_DELETE_BATCH_SIZE = 5_000

type RepairTarget = 'trade-volume' | 'prices' | 'ohlc'

interface Args {
  fromBlock?: number
  toBlock?: number
  fromTime?: string
  toTime?: string
  lastHours?: number
  lastDays?: number
  allHistory: boolean
  /** A file of block heights to repair one by one instead of a range (`--block-list`). */
  blockList?: string
  targets: Set<RepairTarget>
  assetIds?: Set<number>
  chunkSize: number
  safetyLagBlocks: number
  apply: boolean
  help: boolean
}

export type RawEventRow = RawTradeEventRow

/** A raw `ICE.submit_solution` extrinsic: the call that states what its solution resolved. */
export interface IceSolutionCallRow {
  block_height: number
  extrinsic_index: number
  call_args_json: string
}

interface SnapshotRow {
  block_height: number
  payload_json: string
}

export type DecodedTrade = DecodedRawTrade

interface TradeLeg extends TradeAssetAmount {
  canonicalAssetId: number
}

export interface AliasState {
  atokenToBase: Map<number, number>
  lpToDisplay: Map<number, number>
  decimals: Map<number, number>
}

interface AssetAliasRow {
  asset_id: number
  symbol: string
  decimals: number
}

export interface PriceVolumeRow {
  asset_id: number
  block_height: number
  native_volume_buy: string
  native_volume_sell: string
  usd_volume_buy: string
  usd_volume_sell: string
}

interface ExistingPriceRow extends PriceRow {
  block_timestamp: string
  native_volume_buy: string
  native_volume_sell: string
  usd_volume_buy: string
  usd_volume_sell: string
  hops: number
}

interface RepairChunkResult {
  events: number
  tradeRows: number
  priceKeys: number
  /** Targeted legs the block indexed no price for, booked as live did: no price row. */
  unpricedLegs: number
}

function parsePositiveInt(value: string | undefined): number | undefined {
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined
}

function parsePositiveNumber(value: string | undefined): number | undefined {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

function parseTargets(value: string): Set<RepairTarget> {
  const targets = new Set<RepairTarget>()
  for (const rawPart of value.split(',')) {
    const part = rawPart.trim()
    if (part === 'trade-volume' || part === 'prices' || part === 'ohlc') {
      targets.add(part)
      continue
    }
    if (part === 'all') {
      targets.add('trade-volume')
      targets.add('prices')
      targets.add('ohlc')
      continue
    }
    throw new Error(`Unknown repair target: ${part}`)
  }
  return targets
}

function parseAssetIds(value: string): Set<number> {
  const ids = new Set<number>()
  for (const part of value.split(',')) {
    const id = parsePositiveInt(part.trim())
    if (id == null) throw new Error(`Invalid asset id: ${part}`)
    ids.add(id)
  }
  if (ids.size === 0) throw new Error('--asset-ids requires at least one asset id')
  return ids
}

export function parseArgs(argv = process.argv.slice(2)): Args {
  const args: Args = {
    allHistory: false,
    targets: parseTargets('all'),
    chunkSize: DEFAULT_CHUNK_SIZE,
    safetyLagBlocks: DEFAULT_SAFETY_LAG_BLOCKS,
    apply: false,
    help: false,
  }

  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      args.help = true
    } else if (arg === '--apply') {
      args.apply = true
    } else if (arg === '--all-history') {
      args.allHistory = true
    } else if (arg.startsWith('--block-list=')) {
      args.blockList = arg.slice('--block-list='.length)
    } else if (arg.startsWith('--from-block=')) {
      args.fromBlock = parsePositiveInt(arg.split('=')[1])
    } else if (arg.startsWith('--to-block=')) {
      args.toBlock = parsePositiveInt(arg.split('=')[1])
    } else if (arg.startsWith('--from-time=')) {
      args.fromTime = arg.slice('--from-time='.length)
    } else if (arg.startsWith('--to-time=')) {
      args.toTime = arg.slice('--to-time='.length)
    } else if (arg.startsWith('--last-hours=')) {
      args.lastHours = parsePositiveNumber(arg.split('=')[1])
    } else if (arg.startsWith('--last-days=')) {
      args.lastDays = parsePositiveNumber(arg.split('=')[1])
    } else if (arg.startsWith('--targets=')) {
      args.targets = parseTargets(arg.slice('--targets='.length))
    } else if (arg.startsWith('--asset-ids=')) {
      args.assetIds = parseAssetIds(arg.slice('--asset-ids='.length))
    } else if (arg === '--skip-ohlc') {
      args.targets.delete('ohlc')
    } else if (arg.startsWith('--chunk-size=')) {
      args.chunkSize = parsePositiveInt(arg.split('=')[1]) ?? args.chunkSize
    } else if (arg.startsWith('--safety-lag-blocks=')) {
      args.safetyLagBlocks = parsePositiveInt(arg.split('=')[1]) ?? args.safetyLagBlocks
    }
  }

  // A prices repair DELETEs and re-INSERTs price_data.prices rows. The ohlc_* tables are fed by
  // materialized views that only fire on INSERT, so the DELETE never reverses their existing
  // sumState/argMinState contributions and the re-INSERT adds new state on top: affected candles
  // end up with old+new volume and corrupted open/close extremes. An OHLC rebuild for the repaired
  // range is therefore mandatory whenever prices are touched, regardless of --skip-ohlc or a custom
  // --targets= list that omits 'ohlc'.
  // A block list rewrites single blocks' per-account rows, for a booking change that
  // moves no candle volume (an ICE attribution rule, say). Prices and candles are
  // range repairs; a list must not touch them.
  if (args.blockList != null && (args.targets.size !== 1 || !args.targets.has('trade-volume'))) {
    throw new Error('--block-list repairs trade volume only: pass --targets=trade-volume')
  }
  if (args.targets.has('prices') && !args.targets.has('ohlc')) {
    args.targets.add('ohlc')
    console.log('[volume-repair] prices repair rewrites rows feeding the OHLC materialized views; forcing OHLC rebuild for the repaired range (--skip-ohlc ignored)')
  }

  return args
}

function printHelp(): void {
  console.log(`
Volume Repair

Usage:
  npm run repair:volume -- [range] [options]

Ranges, choose one:
  --from-block=N [--to-block=N]       Repair from block N through to-block or the safe tip.
  --from-time=TIME --to-time=TIME     Repair blocks with UTC timestamps in [from, to].
  --last-hours=N                      Repair the latest N hours, capped by the safety lag.
  --last-days=N                       Repair the latest N days, capped by the safety lag.
  --all-history                       Repair all raw swap history, capped by the safety lag.
  --block-list=FILE                   Repair the block heights in FILE (whitespace or comma
                                      separated, deduplicated) one block at a time, each
                                      within the safety lag. Requires --targets=trade-volume.

Options:
  --targets=all|trade-volume,prices,ohlc
                                      What to repair. Default: all.
  --asset-ids=A,B,C                   Limit mutations to these canonical asset IDs.
  --skip-ohlc                         Skip the OHLC rebuild. Only takes effect when
                                      'prices' is not also a target: a prices repair
                                      deletes and re-inserts price_data.prices rows,
                                      and the ohlc_* materialized views are insert-only,
                                      so skipping the rebuild would leave candles with
                                      old+new volume double-counted. If 'prices' is
                                      targeted (the default, or via --targets=...,prices),
                                      'ohlc' is added back automatically and --skip-ohlc
                                      is ignored.
  --chunk-size=N                      Blocks per repair chunk. Default: ${DEFAULT_CHUNK_SIZE}.
  --safety-lag-blocks=N               Do not repair the latest N blocks. Default: ${DEFAULT_SAFETY_LAG_BLOCKS}.
  --apply                             Mutate ClickHouse. Without this, the script is a dry run.
  --help, -h                          Print this help message.

Examples:
  npm run repair:volume -- --last-days=1
  npm run repair:volume -- --last-days=1 --apply
  npm run repair:volume -- --from-time="2026-01-01 00:00:00" --to-time="2026-01-01 01:00:00" --apply
`)
}

function normalizeDateTime(value: string): string {
  const trimmed = value.trim()
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)) return trimmed
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(trimmed)) return trimmed.replace('T', ' ')

  const parsed = new Date(/[zZ]|[+-]\d{2}:\d{2}$/.test(trimmed) ? trimmed : `${trimmed}Z`)
  if (Number.isNaN(parsed.getTime())) throw new Error(`Invalid timestamp: ${value}`)
  return parsed.toISOString().slice(0, 19).replace('T', ' ')
}

/**
 * A leg's USD volume at the indexed event-time price, or null when the block
 * indexed no positive price for the asset (or its snapshot no decimals) — the
 * live extractor's "unpriced" case, never a guess from a neighbouring block.
 */
function calculateUsdVolume(nativeAmount: bigint, price: string | undefined, decimals: number | undefined): string | null {
  if (nativeAmount === 0n) return '0.000000000000'
  if (!price || decimals == null) return null
  return formatDecimal128((nativeAmount * decimalToScaledBigInt(price)) / (10n ** BigInt(decimals)))
}

function positivePrice(prices: Map<string, string>, blockHeight: number, assetId: number): string | undefined {
  const price = prices.get(priceKey(blockHeight, assetId))
  return price != null && Number(price) > 0 ? price : undefined
}

function calculateLegUsdVolume(
  leg: TradeLeg,
  blockHeight: number,
  aliases: AliasState,
  prices: Map<string, string>,
): string | null {
  const originalPrice = positivePrice(prices, blockHeight, leg.assetId)
  if (originalPrice) {
    return calculateUsdVolume(leg.amount, originalPrice, aliases.decimals.get(leg.assetId))
  }

  return calculateUsdVolume(
    leg.amount,
    positivePrice(prices, blockHeight, leg.canonicalAssetId),
    aliases.decimals.get(leg.canonicalAssetId),
  )
}

function zeroPriceVolume(blockHeight: number, assetId: number): PriceVolumeRow {
  return {
    asset_id: assetId,
    block_height: blockHeight,
    native_volume_buy: '0',
    native_volume_sell: '0',
    usd_volume_buy: '0.000000000000',
    usd_volume_sell: '0.000000000000',
  }
}

export function decodeTrade(row: RawEventRow): DecodedTrade | null {
  return decodeRawTrade(row)
}

/**
 * Raw swap rows (ordered by block and event index) → one block's trades at a
 * time, with each routed Omnipool trade's two hub hops folded back into the one
 * trade the pallet executed — the same walk the live extractor makes over a
 * block's events (src/blocks/hubHops.ts), so a repaired history books the hub
 * asset exactly as new blocks do.
 */
const OTC_FILL_EVENT_SET = new Set<string>(OTC_FILL_EVENT_NAMES)
const ICE_TRANSFER_EVENT_SET = new Set<string>(ICE_SETTLEMENT_TRANSFER_EVENTS)
const ICE_FILL_EVENT_SET = new Set<string>(ICE_FILL_EVENTS)

/**
 * The taker named by the OTC pallet's fill event sitting immediately before
 * `row` — same block, `event_index - 1`. Null when the previous row is not that
 * event, which leaves the fill booked as the Broadcast stated it.
 */
function otcTakerBefore(row: RawEventRow, previous: RawEventRow | undefined): string | null {
  if (!previous || previous.block_height !== row.block_height) return null
  if (!OTC_FILL_EVENT_SET.has(previous.event_name)) return null
  if (row.event_index != null && previous.event_index != null && previous.event_index !== row.event_index - 1) return null
  try {
    const who = (JSON.parse(previous.args_json) as { who?: unknown }).who
    return typeof who === 'string' && who.length > 0 ? who : null
  } catch {
    return null
  }
}

/** The ICE booking's view of the repair's trade type — the live extractor's twin. */
const ICE_BOOKING: IceBookingAccess<DecodedTrade> = {
  traderOf: trade => trade.account,
  withTrader: (trade, owner) => ({ ...trade, account: owner }),
  withFillRoute: (trade, owner, assets) => ({ ...trade, account: owner, iceFillAssets: assets }),
  bookedAsFills: trade => ({ ...trade, bookedAsIceFills: true }),
  fillTrade: fill => ({
    account: fill.owner,
    inputs: [{ assetId: fill.assetIn, amount: fill.amountIn }],
    outputs: [{ assetId: fill.assetOut, amount: fill.amountOut }],
    iceFill: true,
  }),
}

export function decodeBlockTrades(
  rows: readonly RawEventRow[],
  uniswapV3Pools: UniswapV3PoolIndex = new Map(),
  iceSolutions: readonly IceSolutionCallRow[] = [],
): Array<{ blockHeight: number; trade: DecodedTrade }> {
  const out: Array<{ blockHeight: number; trade: DecodedTrade }> = []
  // The solutions' call args by block, then extrinsic: what books a solution to
  // its owners' fills (see icePotSettlement.ts).
  const solutionArgs = new Map<number, Map<number, unknown>>()
  for (const call of iceSolutions) {
    let args: unknown
    try {
      args = JSON.parse(call.call_args_json)
    } catch {
      continue // An unreadable call states nothing; its solution stays on the pot.
    }
    const height = Number(call.block_height)
    const inBlock = solutionArgs.get(height) ?? new Map<number, unknown>()
    inBlock.set(Number(call.extrinsic_index), args)
    solutionArgs.set(height, inBlock)
  }
  let block: RawEventRow['block_height'] | null = null
  // A pool's Swap log (EVM.Log) counts only when no Broadcast fill of its
  // extrinsic already booked the hop — the same rule as the live extractor.
  let slots: Array<{ trade: DecodedTrade; extrinsicIndex: number | null | undefined; fromPoolLog: boolean }> = []
  // The pot's transfer legs of the block being read, per extrinsic — what names
  // the intent owners of an ICE settlement (see icePotSettlement.ts).
  let icePotLegs = new Map<number, IcePotLeg[]>()
  // The Intent fill events of the block, per extrinsic: what each solution
  // actually settled per intent, replacing the call's floors (icePotSettlement.ts).
  let iceStated = new Map<number, IceStatedFill[]>()
  const flush = () => {
    if (block == null) return
    const fills = bookIceSettlements(slots, icePotLegs, solutionArgs.get(block) ?? new Map(), ICE_BOOKING, iceStated)
    const routed = routedUniswapV3Extrinsics(slots.filter(slot => !slot.fromPoolLog).map(slot => ({ filler: slot.trade.filler, extrinsicIndex: slot.extrinsicIndex })))
    const trades = slots
      .filter(slot => !slot.fromPoolLog || slot.extrinsicIndex == null || !routed.has(slot.extrinsicIndex))
      .map(slot => slot.trade)
    for (const trade of [...foldOmnipoolHubHops(trades, t => t.account), ...fills]) out.push({ blockHeight: block, trade })
    slots = []
    icePotLegs = new Map()
    iceStated = new Map()
  }
  // The row before the one being read. The rows arrive ordered by (block,
  // event_index) and an OTC Broadcast fill's pallet event sits immediately ahead
  // of it, which is the only thing naming the fill's taker (otcCounterparty.ts).
  // The pallet event is not a swap event, so decodeTrade returns null for it and
  // it never becomes a trade of its own.
  let previous: RawEventRow | undefined
  for (const row of rows) {
    const priorRow = previous
    previous = row
    if (row.block_height !== block) { flush(); block = row.block_height }
    if (ICE_TRANSFER_EVENT_SET.has(row.event_name)) {
      // Collected, never a trade of its own: the settlement's transfer legs exist
      // only to name the owners its route legs or its fills belong to.
      if (row.extrinsic_index == null) continue
      try {
        const leg = icePotLegOf(row.event_name, JSON.parse(row.args_json))
        if (leg) {
          const legs = icePotLegs.get(row.extrinsic_index)
          if (legs) legs.push(leg)
          else icePotLegs.set(row.extrinsic_index, [leg])
        }
      } catch {
        // A leg we cannot read simply does not name an owner.
      }
      continue
    }
    if (ICE_FILL_EVENT_SET.has(row.event_name)) {
      try {
        const fill = row.extrinsic_index != null ? iceStatedFillOf(JSON.parse(row.args_json)) : null
        if (fill) {
          const list = iceStated.get(row.extrinsic_index as number)
          if (list) list.push(fill)
          else iceStated.set(row.extrinsic_index as number, [fill])
        }
      } catch {
        // An unreadable event states nothing; the call's amounts stand.
      }
      continue
    }
    if (row.event_name === EVM_LOG_EVENT_NAME) {
      const swap = decodeRawUniswapV3Swap(row, uniswapV3Pools)
      if (swap) slots.push({ trade: swap, extrinsicIndex: row.extrinsic_index, fromPoolLog: true })
      continue
    }
    const decoded = decodeTrade(row)
    if (!decoded || (decoded.inputs.length === 0 && decoded.outputs.length === 0)) continue
    const trade = resolveRawOtcSides(decoded, otcTakerBefore(row, priorRow))
    slots.push({ trade, extrinsicIndex: row.extrinsic_index, fromPoolLog: false })
  }
  flush()
  return out
}

// Every read the repair issues is a bounded range scan, but it runs against the
// ClickHouse the live deployment serves from, so each one carries an explicit
// memory and thread ceiling (AGENTS.md: an unbounded history pass reaches the
// box's OOM killer, and writing nothing does not make a query safe).
const BOUNDED_QUERY_SETTINGS: ClickHouseSettings = { max_memory_usage: '3000000000', max_threads: 4 }

// Keys per `IN ({…:Array})` lookup. A query parameter travels in the HTTP query
// string, which ClickHouse caps at 128 KiB per field: a busy 20,000-block chunk
// names more event blocks than fit ("HTML Form Exception: Field value too long"),
// so key lists are sent in slices of this size.
const KEY_LOOKUP_BATCH_SIZE = 4_000

export function chunked<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

function parseEquivalenceList(value: unknown): [number, number][] {
  if (!Array.isArray(value)) return []
  const pairs: [number, number][] = []

  for (const item of value) {
    if (Array.isArray(item) && item.length >= 2) {
      pairs.push([Number(item[0]), Number(item[1])])
    }
  }

  return pairs.filter(([left, right]) => Number.isFinite(left) && Number.isFinite(right))
}

function aliasStateFromAssetRows(rows: AssetAliasRow[]): AliasState {
  const atokenToBase = new Map<number, number>()
  const lpToDisplay = new Map<number, number>()
  const decimals = new Map<number, number>()
  const symbolToId = new Map<string, number>()

  for (const item of rows) {
    if (Number.isInteger(item.asset_id) && Number.isInteger(item.decimals)) {
      decimals.set(item.asset_id, item.decimals)
    }
    if (!symbolToId.has(item.symbol)) {
      symbolToId.set(item.symbol, item.asset_id)
    }
  }

  for (const item of rows) {
    if (item.symbol.startsWith('a') && item.symbol.length > 1) {
      const baseId = symbolToId.get(item.symbol.slice(1))
      if (baseId !== undefined && baseId !== item.asset_id) {
        atokenToBase.set(item.asset_id, baseId)
      }
    }

    const lpMatch = item.symbol.match(/^\d+-Pool-(.+)$/)
    if (lpMatch) {
      const displayId = symbolToId.get(lpMatch[1])
      if (displayId !== undefined && displayId !== item.asset_id) {
        lpToDisplay.set(item.asset_id, displayId)
      }
    }
  }

  return { atokenToBase, lpToDisplay, decimals }
}

export function aliasStateFromSnapshot(payloadJson: string): AliasState {
  const payload = JSON.parse(payloadJson) as {
    assets?: {
      items?: Array<{ assetId: number; symbol?: string; decimals: number }>
      atoken_equivalences?: unknown
      lp_equivalences?: unknown
    }
  }

  // The live indexer canonicalizes with exactly the equivalence lists its tracker
  // held, which the snapshot records. Where it records them, they are the whole
  // alias state: guessing more from symbols books a share under a wrapper live
  // never used (2-Pool-HUSDT 115 under HUSDT 1111, a symbol two assets carry,
  // while the candle keeps 115 — the share/wrapper rule refuses an ambiguous
  // symbol, see lpAliasesFor). Only a snapshot without the lists is guessed.
  const explicit = Array.isArray(payload.assets?.atoken_equivalences) && Array.isArray(payload.assets?.lp_equivalences)
  const inferred = explicit
    ? { atokenToBase: new Map<number, number>(), lpToDisplay: new Map<number, number>() }
    : aliasStateFromAssetRows((payload.assets?.items ?? []).flatMap(item => {
      if (typeof item.symbol !== 'string') return []
      return [{ asset_id: item.assetId, symbol: item.symbol, decimals: item.decimals }]
    }))
  const atokenToBase = new Map(inferred.atokenToBase)
  for (const [baseId, aTokenId] of parseEquivalenceList(payload.assets?.atoken_equivalences)) {
    atokenToBase.set(aTokenId, baseId)
  }

  const lpToDisplay = new Map(inferred.lpToDisplay)
  for (const [lpId, displayId] of parseEquivalenceList(payload.assets?.lp_equivalences)) {
    lpToDisplay.set(lpId, displayId)
  }
  const decimals = new Map<number, number>()
  for (const item of payload.assets?.items ?? []) {
    if (Number.isInteger(item.assetId) && Number.isInteger(item.decimals)) {
      decimals.set(item.assetId, item.decimals)
    }
  }

  return { atokenToBase, lpToDisplay, decimals }
}

export function canonicalAssetId(assetId: number, aliases: AliasState): number {
  const baseId = aliases.atokenToBase.get(assetId)
  const canonicalId = baseId ?? assetId
  return aliases.lpToDisplay.get(canonicalId) ?? canonicalId
}

function canonicalTradeLegs(trade: DecodedTrade, aliases: AliasState): { inputs: TradeLeg[]; outputs: TradeLeg[] } {
  return {
    inputs: trade.inputs.map(input => ({ ...input, canonicalAssetId: canonicalAssetId(input.assetId, aliases) })),
    outputs: trade.outputs.map(output => ({ ...output, canonicalAssetId: canonicalAssetId(output.assetId, aliases) })),
  }
}

function originalsByCanonicalAsset(legs: TradeLeg[]): Map<number, Set<number>> {
  const result = new Map<number, Set<number>>()
  for (const leg of legs) {
    const originals = result.get(leg.canonicalAssetId) ?? new Set<number>()
    originals.add(leg.assetId)
    result.set(leg.canonicalAssetId, originals)
  }
  return result
}

function isCanonicalSelfConversion(leg: TradeLeg, opposingOriginalsByCanonical: Map<number, Set<number>>): boolean {
  const originals = opposingOriginalsByCanonical.get(leg.canonicalAssetId)
  return originals ? [...originals].some(opposingAssetId => opposingAssetId !== leg.assetId) : false
}

function priceKey(blockHeight: number, assetId: number): string {
  return `${blockHeight}:${assetId}`
}

function sortedAssetIds(assetIds: Set<number> | undefined): number[] | undefined {
  return assetIds ? [...assetIds].sort((a, b) => a - b) : undefined
}

function matchesAssetFilter(assetIds: Set<number> | undefined, assetId: number): boolean {
  return !assetIds || assetIds.has(assetId)
}

function assetFilterSql(assetIds: Set<number> | undefined, column: string): string {
  const ids = sortedAssetIds(assetIds)
  return ids && ids.length > 0 ? ` AND ${column} IN (${ids.join(', ')})` : ''
}

/**
 * One trade's per-account and per-asset volume rows. `targetAssetIds` is the
 * repair's asset scope: only legs of a targeted (canonical) asset are written.
 *
 * A targeted leg whose asset has no indexed price at event time gets NO price
 * row, exactly as the live path wrote none: the extractor books an unpriced leg
 * as zero USD, and the writer keeps no price row for it, because a row priced
 * at 0 would put a 0 low into every candle of its bucket. It is counted in
 * `unpricedLegs` so a run can tell an 8-hour price gap from a broken price
 * load. The account ledger keeps the native amount, unpriced, as live does. A
 * leg outside the scope is booked unpriced too — its rows are discarded anyway.
 */
export function rowsForTrade(
  trade: DecodedTrade,
  blockHeight: number,
  aliases: AliasState,
  prices: Map<string, string>,
  targetAssetIds?: Set<number>,
): { tradeRows: TradeVolumeRow[]; priceRows: PriceVolumeRow[]; unpricedLegs: number } {
  const { inputs, outputs } = canonicalTradeLegs(trade, aliases)
  const targeted = (leg: TradeLeg) => matchesAssetFilter(targetAssetIds, leg.canonicalAssetId)
  let unpricedLegs = 0
  const outputOriginalsByCanonical = originalsByCanonicalAsset(outputs)
  const inputOriginalsByCanonical = originalsByCanonicalAsset(inputs)
  const tradeRowsByAsset = new Map<number, TradeVolumeRow>()
  const counterpartyRowsByAsset = new Map<number, TradeVolumeRow>()
  const priceRowsByAsset = new Map<number, PriceVolumeRow>()

  const priceRowForAsset = (assetId: number): PriceVolumeRow => {
    let row = priceRowsByAsset.get(assetId)
    if (!row) {
      row = zeroPriceVolume(blockHeight, assetId)
      priceRowsByAsset.set(assetId, row)
    }
    return row
  }

  const rowIn = (rows: Map<number, TradeVolumeRow>, account: string, assetId: number, mirrored: boolean): TradeVolumeRow => {
    let row = rows.get(assetId)
    if (!row) {
      row = {
        asset_id: assetId,
        block_height: blockHeight,
        account,
        native_volume_buy: '0',
        native_volume_sell: '0',
        usd_volume_buy: '0.000000000000',
        usd_volume_sell: '0.000000000000',
        trade_count: 1,
        counterparty: mirrored ? 1 : 0,
      }
      rows.set(assetId, row)
    }
    return row
  }
  // A pot that swaps as machinery with nobody behind it gets no per-account row
  // (icePotSettlement.ts) — the price rows below still carry the volume.
  // An ICE solution booked to its owners' fills gives its route legs no account
  // row either; the fills carry the per-account side (icePotSettlement.ts).
  // An ICE route leg booked beside its intent's fill leaves the fill's two assets
  // to the fill, compared canonically as the rows are kept (icePotSettlement.ts).
  const fillAssets = trade.iceFillAssets
    ? new Set([canonicalAssetId(trade.iceFillAssets.assetIn, aliases), canonicalAssetId(trade.iceFillAssets.assetOut, aliases)])
    : null
  const tradeRowForAsset = (assetId: number): TradeVolumeRow | null =>
    trade.account && !trade.bookedAsIceFills && !isUnattributableVolumePot(trade.account) && !fillAssets?.has(assetId)
      ? rowIn(tradeRowsByAsset, trade.account, assetId, false) : null
  // The passive side of an OTC fill, booked with the legs mirrored (otcCounterparty.ts).
  const counterpartyAccount = trade.counterparty && trade.counterparty !== trade.account
    && !isUnattributableVolumePot(trade.counterparty) ? trade.counterparty : null
  const counterpartyRowForAsset = (assetId: number): TradeVolumeRow | null =>
    counterpartyAccount ? rowIn(counterpartyRowsByAsset, counterpartyAccount, assetId, true) : null

  for (const input of inputs) {
    if (isCanonicalSelfConversion(input, outputOriginalsByCanonical)) continue

    const priced = calculateLegUsdVolume(input, blockHeight, aliases, prices)
    const usdVolume = priced ?? '0.000000000000'
    if (trade.iceFill) {
      // A fill is no pool trade: the route legs that executed it are the candle's volume.
    } else if (priced == null && targeted(input)) {
      unpricedLegs += 1
    } else {
      const priceRow = priceRowForAsset(input.canonicalAssetId)
      priceRow.native_volume_sell = sumBigIntStrings(priceRow.native_volume_sell, input.amount.toString())
      priceRow.usd_volume_sell = sumDecimal128Strings(priceRow.usd_volume_sell, usdVolume)
    }

    const tradeRow = tradeRowForAsset(input.canonicalAssetId)
    if (tradeRow) {
      tradeRow.native_volume_sell = sumBigIntStrings(tradeRow.native_volume_sell, input.amount.toString())
      tradeRow.usd_volume_sell = sumDecimal128Strings(tradeRow.usd_volume_sell, usdVolume)
    }
    const cpRow = counterpartyRowForAsset(input.canonicalAssetId)
    if (cpRow) {
      cpRow.native_volume_buy = sumBigIntStrings(cpRow.native_volume_buy, input.amount.toString())
      cpRow.usd_volume_buy = sumDecimal128Strings(cpRow.usd_volume_buy, usdVolume)
    }
  }

  for (const output of outputs) {
    if (isCanonicalSelfConversion(output, inputOriginalsByCanonical)) continue

    const priced = calculateLegUsdVolume(output, blockHeight, aliases, prices)
    const usdVolume = priced ?? '0.000000000000'
    if (trade.iceFill) {
      // See the input side: no candle volume of its own.
    } else if (priced == null && targeted(output)) {
      unpricedLegs += 1
    } else {
      const priceRow = priceRowForAsset(output.canonicalAssetId)
      priceRow.native_volume_buy = sumBigIntStrings(priceRow.native_volume_buy, output.amount.toString())
      priceRow.usd_volume_buy = sumDecimal128Strings(priceRow.usd_volume_buy, usdVolume)
    }

    const tradeRow = tradeRowForAsset(output.canonicalAssetId)
    if (tradeRow) {
      tradeRow.native_volume_buy = sumBigIntStrings(tradeRow.native_volume_buy, output.amount.toString())
      tradeRow.usd_volume_buy = sumDecimal128Strings(tradeRow.usd_volume_buy, usdVolume)
    }
    const cpRow = counterpartyRowForAsset(output.canonicalAssetId)
    if (cpRow) {
      cpRow.native_volume_sell = sumBigIntStrings(cpRow.native_volume_sell, output.amount.toString())
      cpRow.usd_volume_sell = sumDecimal128Strings(cpRow.usd_volume_sell, usdVolume)
    }
  }

  return {
    tradeRows: [...tradeRowsByAsset.values(), ...counterpartyRowsByAsset.values()],
    priceRows: [...priceRowsByAsset.values()],
    unpricedLegs,
  }
}

export function aggregateTradeRows(rows: TradeVolumeRow[]): TradeVolumeRow[] {
  return aggregateTradeVolumeRows(rows)
}

export function aggregatePriceVolumeRows(rows: PriceVolumeRow[]): PriceVolumeRow[] {
  const byKey = new Map<string, PriceVolumeRow>()
  for (const row of rows) {
    const key = priceKey(row.block_height, row.asset_id)
    const existing = byKey.get(key)
    if (!existing) {
      byKey.set(key, { ...row })
      continue
    }

    byKey.set(key, {
      ...existing,
      ...sumVolumeFields(existing, row),
    })
  }
  return [...byKey.values()]
}

export function buildRepairedPriceRows(existingRows: ExistingPriceRow[], correctedRows: PriceVolumeRow[]): PriceRow[] {
  const existingByKey = new Map(existingRows.map(row => [priceKey(row.block_height, row.asset_id), row]))
  const correctedByKey = new Map(correctedRows.map(row => [priceKey(row.block_height, row.asset_id), row]))
  const touchedKeys = new Set([...existingByKey.keys(), ...correctedByKey.keys()])

  return [...touchedKeys].flatMap(key => {
    const existing = existingByKey.get(key)
    const corrected = correctedByKey.get(key)
    const [blockHeight, assetId] = key.split(':').map(Number)
    const usdPrice = existing?.usd_price
    if (!usdPrice || Number(usdPrice) <= 0) {
      if (corrected) throw new Error(`Cannot repair volume for ${key} without a positive indexed USD price`)
      return []
    }

    return [{
      asset_id: assetId,
      block_height: blockHeight,
      block_timestamp: existing?.block_timestamp,
      usd_price: usdPrice,
      native_volume_buy: corrected?.native_volume_buy ?? '0',
      native_volume_sell: corrected?.native_volume_sell ?? '0',
      usd_volume_buy: corrected?.usd_volume_buy ?? '0.000000000000',
      usd_volume_sell: corrected?.usd_volume_sell ?? '0.000000000000',
      hops: existing?.hops ?? 0,
    }]
  })
}

async function getUnifiedSwapFromBlock(client: ClickHouseClient): Promise<number> {
  const result = await client.query({
    query: `SELECT min(block_height) AS block_height FROM price_data.runtime_upgrades WHERE spec_version >= 282`,
    format: 'JSONEachRow',
  })
  const rows = await result.json<{ block_height: number }>()
  const blockHeight = Number(rows[0]?.block_height)
  if (!Number.isInteger(blockHeight) || blockHeight <= 0) {
    throw new Error('Cannot locate the unified swap runtime upgrade in price_data.runtime_upgrades')
  }
  return blockHeight
}

async function getSafeTip(client: ClickHouseClient, safetyLagBlocks: number): Promise<number> {
  const result = await client.query({
    query: `SELECT max(block_height) AS max_block FROM price_data.blocks`,
    format: 'JSONEachRow',
  })
  const rows = await result.json<{ max_block: number }>()
  return Math.max(0, Number(rows[0]?.max_block) - safetyLagBlocks)
}

// Block span of one bounded probe for the first swap event. Proven size for a scan
// over raw history; the same chunking the repair loop itself uses.
const HISTORY_SCAN_CHUNK_BLOCKS = 100_000

// Every predicate sits in ONE `WHERE`. Pairing an explicit `PREWHERE` with a
// separate `WHERE` returns a silent, drifting subset of the matching rows on this
// ClickHouse build, which here would name a first-swap block that is merely the
// first one the truncated read happened to keep.
async function firstSwapBlockInChunk(
  client: ClickHouseClient,
  from: number,
  to: number,
): Promise<number | null> {
  const result = await client.query({
    query: `
      SELECT min(block_height) AS min_block, count() AS hits
      FROM price_data.raw_events
      WHERE block_height >= {from:UInt32}
        AND block_height <= {to:UInt32}
        AND event_name IN ({names:Array(String)})
    `,
    query_params: { from, to, names: ALL_SWAP_EVENT_NAMES },
    format: 'JSONEachRow',
    clickhouse_settings: BOUNDED_QUERY_SETTINGS,
  })
  const rows = await result.json<{ min_block: number; hits: string | number }>()
  if (Number(rows[0]?.hits ?? 0) === 0) return null
  return Number(rows[0].min_block)
}

// `--all-history` needs the first block that carries a swap event. Asking
// `raw_events` for that directly is a full-history scan with no block bound — the
// shape that reaches most of the host's memory and takes ClickHouse, and every service sharing
// the box, down with the kernel's OOM killer. So the floor is found by walking
// bounded block-range chunks forward from the first indexed block and stopping at
// the first chunk that holds a swap; the ends come from `blocks`, whose sort key IS
// `block_height`, so its min/max is an index read rather than a scan.
//
// No `FINAL`: a replayed row carries the same `block_height`, so a duplicate
// cannot move a minimum. The upper end is the indexed tip — `resolveRange` clamps
// it to the safety lag regardless.
async function getRawSwapHistoryRange(client: ClickHouseClient): Promise<{ from: number; to: number }> {
  const result = await client.query({
    query: `SELECT min(block_height) AS min_block, max(block_height) AS max_block FROM price_data.blocks`,
    format: 'JSONEachRow',
  })
  const rows = await result.json<{ min_block: number; max_block: number }>()
  const floor = Number(rows[0]?.min_block) || 0
  const tip = Number(rows[0]?.max_block) || 0
  if (floor <= 0 || tip < floor) {
    throw new Error('price_data.blocks holds no blocks; cannot resolve --all-history')
  }

  for (let from = floor; from <= tip; from += HISTORY_SCAN_CHUNK_BLOCKS) {
    const to = Math.min(from + HISTORY_SCAN_CHUNK_BLOCKS - 1, tip)
    const firstSwap = await firstSwapBlockInChunk(client, from, to)
    if (firstSwap != null) return { from: firstSwap, to: tip }
  }

  throw new Error('No swap events in price_data.raw_events; --all-history has nothing to repair')
}

async function getMaxBlockTime(client: ClickHouseClient): Promise<string> {
  const result = await client.query({
    query: `SELECT toString(max(block_timestamp)) AS block_timestamp FROM price_data.blocks`,
    format: 'JSONEachRow',
  })
  const rows = await result.json<{ block_timestamp: string }>()
  return rows[0]?.block_timestamp
}

async function blockRangeForTimeRange(client: ClickHouseClient, fromTime: string, toTime: string): Promise<{ from: number; to: number }> {
  const result = await client.query({
    query: `
      SELECT min(block_height) AS min_block, max(block_height) AS max_block
      FROM price_data.blocks
      WHERE block_timestamp >= {from_time:DateTime}
        AND block_timestamp <= {to_time:DateTime}
    `,
    query_params: { from_time: fromTime, to_time: toTime },
    format: 'JSONEachRow',
  })
  const rows = await result.json<{ min_block: number; max_block: number }>()
  return { from: Number(rows[0]?.min_block) || 0, to: Number(rows[0]?.max_block) || 0 }
}

/** The heights a `--block-list` file names, deduplicated and ascending. */
export function parseBlockList(text: string): number[] {
  const heights = new Set<number>()
  for (const token of text.split(/[\s,]+/)) {
    if (token.length === 0) continue
    if (!/^\d+$/.test(token)) throw new Error(`--block-list: not a block height: ${token}`)
    heights.add(Number(token))
  }
  return [...heights].sort((a, b) => a - b)
}

export async function resolveRange(client: ClickHouseClient, args: Args): Promise<{ from: number; to: number; safeTip: number }> {
  const safeTip = await getSafeTip(client, args.safetyLagBlocks)
  let range: { from: number; to: number }

  if (args.fromBlock != null || args.toBlock != null) {
    if (args.fromBlock == null) throw new Error('--from-block is required when using --to-block')
    range = { from: args.fromBlock, to: args.toBlock ?? safeTip }
  } else if (args.fromTime || args.toTime) {
    if (!args.fromTime || !args.toTime) throw new Error('Both --from-time and --to-time are required')
    range = await blockRangeForTimeRange(client, normalizeDateTime(args.fromTime), normalizeDateTime(args.toTime))
  } else if (args.lastHours || args.lastDays) {
    const hours = args.lastHours ?? (args.lastDays ?? 0) * 24
    const maxTime = new Date(`${await getMaxBlockTime(client)}Z`)
    const fromTime = new Date(maxTime.getTime() - hours * 60 * 60 * 1000)
    range = await blockRangeForTimeRange(
      client,
      fromTime.toISOString().slice(0, 19).replace('T', ' '),
      maxTime.toISOString().slice(0, 19).replace('T', ' '),
    )
  } else if (args.allHistory) {
    range = await getRawSwapHistoryRange(client)
  } else {
    throw new Error('Pick a repair range: --last-hours, --last-days, --from-block, --from-time/--to-time, or --all-history')
  }

  if (range.from <= 0 || range.to <= 0 || range.from > range.to) {
    throw new Error(`Invalid repair range: ${range.from}..${range.to}`)
  }

  return { from: range.from, to: Math.min(range.to, safeTip), safeTip }
}

async function queryRawEvents(
  client: ClickHouseClient,
  from: number,
  to: number,
  unifiedSwapFromBlock: number,
  uniswapV3PoolAddresses: readonly string[] = [],
): Promise<RawEventRow[]> {
  // Pool Swap logs are EVM.Log rows whose log address is a known pool; the JSON
  // read runs only over the chunk's EVM.Log rows, which the name filter isolates.
  const poolLogArm = uniswapV3PoolAddresses.length > 0
    ? `OR (event_name = {evm_log:String} AND lower(JSONExtractString(args_json, 'log', 'address')) IN ({pools:Array(String)}))`
    : ''
  const result = await client.query({
    query: `
      SELECT block_height, event_name, args_json, extrinsic_index, event_index
      FROM price_data.raw_events FINAL
      WHERE block_height BETWEEN {from:UInt32} AND {to:UInt32}
        AND (
          (block_height < {unified_from:UInt32} AND event_name IN ({legacy_names:Array(String)}))
          OR
          (block_height >= {unified_from:UInt32} AND event_name IN ({broadcast_names:Array(String)}))
          -- An OTC Broadcast fill is booked against the taker the pallet's own fill
          -- event names, which sits at event_index - 1 (see otcCounterparty.ts). It
          -- is not a swap event, so it has to be asked for explicitly.
          OR event_name IN ({otc_fill_names:Array(String)})
          -- An ICE solution's route legs carry the solver's pot as swapper; its
          -- intent owners are named by the pot's own transfer legs in the same
          -- extrinsic (see icePotSettlement.ts). Bounded to the pot's own legs and
          -- to blocks at or above ICE's first event, so a repair below that range
          -- reads nothing extra.
          -- What each solution actually settled per intent: the Intent fill events,
          -- whose amounts replace the call's floors (icePotSettlement.ts).
          OR (block_height >= {ice_from:UInt32} AND event_name IN ({ice_fill_names:Array(String)}))
          OR (block_height >= {ice_from:UInt32} AND event_name IN ({ice_transfer_names:Array(String)})
              AND (JSONExtractString(args_json, 'from') = {ice_pot:String}
                OR JSONExtractString(args_json, 'to') = {ice_pot:String}))
          ${poolLogArm}
        )
      ORDER BY block_height, event_index
    `,
    query_params: {
      from,
      to,
      unified_from: unifiedSwapFromBlock,
      legacy_names: LEGACY_SWAP_EVENT_NAMES,
      broadcast_names: BROADCAST_SWAP_EVENT_NAMES,
      otc_fill_names: OTC_FILL_EVENT_NAMES,
      ice_from: ICE_FIRST_BLOCK,
      ice_transfer_names: ICE_SETTLEMENT_TRANSFER_EVENTS,
      ice_fill_names: ICE_FILL_EVENTS,
      ice_pot: ICE_POT_ACCOUNT,
      evm_log: EVM_LOG_EVENT_NAME,
      pools: [...uniswapV3PoolAddresses],
    },
    format: 'JSONEachRow',
    clickhouse_settings: BOUNDED_QUERY_SETTINGS,
  })
  return await result.json<RawEventRow>()
}

/**
 * The chunk's successful ICE solutions with their call args — what books a
 * solution serving several owners to each owner's fill (icePotSettlement.ts).
 * Nothing to read below ICE's first block.
 */
async function queryIceSolutionCalls(client: ClickHouseClient, from: number, to: number): Promise<IceSolutionCallRow[]> {
  if (to < ICE_FIRST_BLOCK) return []
  const result = await client.query({
    query: `
      SELECT block_height, extrinsic_index, call_args_json
      FROM price_data.raw_extrinsics FINAL
      PREWHERE block_height BETWEEN {from:UInt32} AND {to:UInt32} AND call_name = {call:String} AND success = 1
    `,
    query_params: { from: Math.max(from, ICE_FIRST_BLOCK), to, call: ICE_SOLUTION_CALL },
    format: 'JSONEachRow',
    clickhouse_settings: BOUNDED_QUERY_SETTINGS,
  })
  return (await result.json<IceSolutionCallRow>()).map(row => ({
    block_height: Number(row.block_height),
    extrinsic_index: Number(row.extrinsic_index),
    call_args_json: row.call_args_json,
  }))
}

/**
 * Known concentrated-liquidity pools with both tokens resolved to asset ids —
 * the pools table plus the registry's persisted ERC-20 contracts
 * (`assets.evm_address`) and the asset precompile rule. A pool whose token the
 * registry does not name is left out, as live leaves it out.
 */
export async function loadUniswapV3PoolIndex(client: ClickHouseClient): Promise<Map<string, UniswapV3PoolTokens>> {
  const [poolResult, assetResult] = await Promise.all([
    client.query({
      query: `SELECT pool_address, token0, token1 FROM price_data.uniswap_v3_pools FINAL`,
      format: 'JSONEachRow',
    }),
    client.query({
      query: `SELECT asset_id, evm_address FROM price_data.assets FINAL WHERE evm_address != ''`,
      format: 'JSONEachRow',
    }),
  ])
  const assetsByContract = new Map<string, number>()
  for (const row of await assetResult.json<{ asset_id: number; evm_address: string }>()) {
    assetsByContract.set(row.evm_address.toLowerCase(), Number(row.asset_id))
  }
  const index = new Map<string, UniswapV3PoolTokens>()
  for (const row of await poolResult.json<{ pool_address: string; token0: string; token1: string }>()) {
    const token0AssetId = resolveEvmTokenAssetId(row.token0, assetsByContract)
    const token1AssetId = resolveEvmTokenAssetId(row.token1, assetsByContract)
    if (token0AssetId == null || token1AssetId == null || token0AssetId === token1AssetId) {
      console.warn(`[volume-repair] Uniswap v3 pool ${row.pool_address} has an unresolved token (${row.token0}/${row.token1}); its swaps are not repaired`)
      continue
    }
    index.set(row.pool_address.toLowerCase(), { token0AssetId, token1AssetId })
  }
  return index
}

async function querySnapshots(
  client: ClickHouseClient,
  blockHeights: number[],
): Promise<Map<number, AliasState>> {
  if (blockHeights.length === 0) return new Map()

  const out = new Map<number, AliasState>()
  for (const blocks of chunked(blockHeights, KEY_LOOKUP_BATCH_SIZE)) {
    const result = await client.query({
      query: `
        SELECT block_height, payload_json
        FROM price_data.raw_block_snapshots FINAL
        WHERE block_height IN ({blocks:Array(UInt32)})
      `,
      query_params: { blocks },
      format: 'JSONEachRow',
      clickhouse_settings: BOUNDED_QUERY_SETTINGS,
    })
    for (const row of await result.json<SnapshotRow>()) out.set(row.block_height, aliasStateFromSnapshot(row.payload_json))
  }
  return out
}

async function queryPricesForAssets(client: ClickHouseClient, from: number, to: number, assetIds: number[]): Promise<Map<string, string>> {
  if (assetIds.length === 0) return new Map()

  const result = await client.query({
    query: `
      SELECT block_height, asset_id, toString(usd_price) AS usd_price
      FROM price_data.prices FINAL
      WHERE block_height BETWEEN {from:UInt32} AND {to:UInt32}
        AND asset_id IN ({asset_ids:Array(UInt32)})
    `,
    query_params: { from, to, asset_ids: assetIds },
    format: 'JSONEachRow',
    clickhouse_settings: BOUNDED_QUERY_SETTINGS,
  })
  const rows = await result.json<{ block_height: number; asset_id: number; usd_price: string }>()
  return new Map(rows.map(row => [priceKey(row.block_height, row.asset_id), row.usd_price]))
}

// How far back a skipped block looks for the prices the live indexer carried
// into it: far beyond any stretch without a processed block.
const SKIPPED_BLOCK_PRICE_LOOKBACK = 50_000

/**
 * The live indexer skips a block that moved no pool as price-irrelevant and
 * writes it no price row: its prices are the previous processed block's. The one
 * kind of event block that can be such a block is an ICE solution whose intents
 * matched each other with no route (icePotSettlement.ts; the indexer processes
 * those blocks now, history has three). An event block with no price row at all
 * is priced here at each asset's newest price below it, which is exactly what
 * the live path held for it. A block with price rows keeps the exact-block rule.
 */
async function carryPricesIntoSkippedBlocks(
  client: ClickHouseClient,
  prices: Map<string, string>,
  eventBlocks: readonly number[],
  assetIds: readonly number[],
): Promise<void> {
  if (assetIds.length === 0) return
  const priced = new Set<number>()
  for (const key of prices.keys()) priced.add(Number(key.split(':')[0]))
  const skipped = eventBlocks.filter(block => !priced.has(block))
  if (skipped.length === 0) return
  const withRows = await client.query({
    query: `SELECT DISTINCT block_height FROM price_data.prices WHERE block_height IN ({blocks:Array(UInt32)})`,
    query_params: { blocks: skipped },
    format: 'JSONEachRow',
    clickhouse_settings: BOUNDED_QUERY_SETTINGS,
  })
  const hasRows = new Set((await withRows.json<{ block_height: number }>()).map(row => Number(row.block_height)))
  for (const block of skipped.filter(b => !hasRows.has(b))) {
    const result = await client.query({
      query: `
        SELECT asset_id, toString(argMax(usd_price, block_height)) AS usd_price
        FROM price_data.prices FINAL
        WHERE asset_id IN ({asset_ids:Array(UInt32)})
          AND block_height < {block:UInt32} AND block_height >= {floor:UInt32}
        GROUP BY asset_id
      `,
      query_params: { asset_ids: [...assetIds], block, floor: Math.max(0, block - SKIPPED_BLOCK_PRICE_LOOKBACK) },
      format: 'JSONEachRow',
      clickhouse_settings: BOUNDED_QUERY_SETTINGS,
    })
    for (const row of await result.json<{ asset_id: number; usd_price: string }>()) {
      prices.set(priceKey(block, Number(row.asset_id)), row.usd_price)
    }
  }
}

async function queryExistingNonZeroPriceRows(
  client: ClickHouseClient,
  from: number,
  to: number,
  assetIds?: Set<number>,
): Promise<ExistingPriceRow[]> {
  const ids = sortedAssetIds(assetIds)
  const result = await client.query({
    query: `
      SELECT
        p.block_height AS block_height,
        p.asset_id AS asset_id,
        toString(b.block_timestamp) AS block_timestamp,
        toString(usd_price) AS usd_price,
        toString(native_volume_buy) AS native_volume_buy,
        toString(native_volume_sell) AS native_volume_sell,
        toString(usd_volume_buy) AS usd_volume_buy,
        toString(usd_volume_sell) AS usd_volume_sell,
        hops
      FROM (SELECT * FROM price_data.prices FINAL) AS p
      INNER JOIN price_data.blocks AS b ON b.block_height = p.block_height
      WHERE p.block_height BETWEEN {from:UInt32} AND {to:UInt32}
        ${ids && ids.length > 0 ? 'AND p.asset_id IN ({asset_ids:Array(UInt32)})' : ''}
        AND (
          p.native_volume_buy != 0
          OR p.native_volume_sell != 0
          OR p.usd_volume_buy != 0
          OR p.usd_volume_sell != 0
        )
    `,
    query_params: ids && ids.length > 0 ? { from, to, asset_ids: ids } : { from, to },
    format: 'JSONEachRow',
    clickhouse_settings: BOUNDED_QUERY_SETTINGS,
  })
  return await result.json<ExistingPriceRow>()
}

async function queryExistingPriceRowsForCorrectedKeys(
  client: ClickHouseClient,
  correctedRows: PriceVolumeRow[]
): Promise<ExistingPriceRow[]> {
  const blockHeights = [...new Set(correctedRows.map(row => row.block_height))]
  const assetIds = [...new Set(correctedRows.map(row => row.asset_id))]
  if (blockHeights.length === 0 || assetIds.length === 0) return []

  const out: ExistingPriceRow[] = []
  for (const blocks of chunked(blockHeights, KEY_LOOKUP_BATCH_SIZE)) {
    const result = await client.query({
      query: `
        SELECT
          p.block_height AS block_height,
          p.asset_id AS asset_id,
          toString(b.block_timestamp) AS block_timestamp,
          toString(usd_price) AS usd_price,
          toString(native_volume_buy) AS native_volume_buy,
          toString(native_volume_sell) AS native_volume_sell,
          toString(usd_volume_buy) AS usd_volume_buy,
          toString(usd_volume_sell) AS usd_volume_sell,
          hops
        FROM (SELECT * FROM price_data.prices FINAL) AS p
        INNER JOIN price_data.blocks AS b ON b.block_height = p.block_height
        WHERE p.block_height IN ({blocks:Array(UInt32)})
          AND p.asset_id IN ({asset_ids:Array(UInt32)})
      `,
      query_params: { blocks, asset_ids: assetIds },
      format: 'JSONEachRow',
      clickhouse_settings: BOUNDED_QUERY_SETTINGS,
    })
    out.push(...await result.json<ExistingPriceRow>())
  }
  return out
}

function mergeExistingPriceRows(rows: ExistingPriceRow[]): ExistingPriceRow[] {
  return [...new Map(rows.map(row => [priceKey(row.block_height, row.asset_id), row])).values()]
}

function tupleListForPriceKeys(keys: string[]): string {
  return keys.map(key => {
    const [blockHeight, assetId] = key.split(':').map(Number)
    return `(${assetId}, ${blockHeight})`
  }).join(', ')
}

async function deletePriceKeys(client: ClickHouseClient, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += DEFAULT_KEY_DELETE_BATCH_SIZE) {
    const batch = keys.slice(i, i + DEFAULT_KEY_DELETE_BATCH_SIZE)
    await client.command({
      query: `DELETE FROM price_data.prices WHERE (asset_id, block_height) IN (${tupleListForPriceKeys(batch)})`,
      clickhouse_settings: { mutations_sync: '1' },
    })
  }
}

async function insertTradeRows(client: ClickHouseClient, rows: TradeVolumeRow[]): Promise<void> {
  if (rows.length === 0) return
  await client.insert({
    table: 'price_data.trade_volume_by_account',
    values: rows,
    format: 'JSONEachRow',
  })
}

async function insertPriceRows(client: ClickHouseClient, rows: PriceRow[]): Promise<void> {
  if (rows.length === 0) return
  await client.insert({
    table: 'price_data.prices',
    values: rows,
    format: 'JSONEachRow',
  })
}

export async function repairChunk(
  client: ClickHouseClient,
  options: {
    from: number
    to: number
    /**
     * Refuse, before deleting anything, a chunk that decodes to no trade at all.
     * A block list names blocks KNOWN to hold trades, so an empty reconstruction
     * there means the source rows were not read, and deleting the stored rows
     * would replace them with nothing.
     */
    refuseEmpty?: boolean
    unifiedSwapFromBlock: number
    targets: Set<RepairTarget>
    targetAssetIds?: Set<number>
    apply: boolean
    uniswapV3Pools: UniswapV3PoolIndex
  }
): Promise<RepairChunkResult> {
  const [events, iceSolutions] = await Promise.all([
    queryRawEvents(client, options.from, options.to, options.unifiedSwapFromBlock, [...options.uniswapV3Pools.keys()]),
    queryIceSolutionCalls(client, options.from, options.to),
  ])
  const trades = decodeBlockTrades(events, options.uniswapV3Pools, iceSolutions)
  if (options.refuseEmpty && trades.length === 0) {
    throw new Error(`[volume-repair] ${options.from}..${options.to} decoded no trade; refusing to delete its stored rows`)
  }
  const eventBlocks = [...new Set(trades.map(row => row.blockHeight))]
  const snapshots = await querySnapshots(client, eventBlocks)
  const missingSnapshots = eventBlocks.filter(blockHeight => !snapshots.has(blockHeight))
  if (missingSnapshots.length > 0) {
    throw new Error(`Missing raw snapshots for ${missingSnapshots.length} event blocks, first missing block: ${missingSnapshots[0]}`)
  }

  const sourceAssetIds = new Set<number>()
  for (const { blockHeight, trade } of trades) {
    const aliases = snapshots.get(blockHeight)
    if (!aliases) throw new Error(`Missing aliases for block ${blockHeight}`)
    for (const leg of [...trade.inputs, ...trade.outputs]) {
      sourceAssetIds.add(leg.assetId)
      sourceAssetIds.add(canonicalAssetId(leg.assetId, aliases))
    }
  }
  const assetIdList = [...sourceAssetIds].sort((a, b) => a - b)
  const prices = await queryPricesForAssets(client, options.from, options.to, assetIdList)
  await carryPricesIntoSkippedBlocks(client, prices, eventBlocks, assetIdList)

  const generated = trades.map(({ blockHeight, trade }) => {
    const aliases = snapshots.get(blockHeight)
    if (!aliases) throw new Error(`Missing aliases for block ${blockHeight}`)
    return rowsForTrade(trade, blockHeight, aliases, prices, options.targetAssetIds)
  })
  const unpricedLegs = generated.reduce((count, item) => count + item.unpricedLegs, 0)
  const tradeRows = aggregateTradeRows(generated.flatMap(item => item.tradeRows))
    .filter(row => matchesAssetFilter(options.targetAssetIds, row.asset_id))
  const correctedPriceRows = aggregatePriceVolumeRows(generated.flatMap(item => item.priceRows))
    .filter(row => matchesAssetFilter(options.targetAssetIds, row.asset_id))

  let repairedPriceRows: PriceRow[] = []
  let priceKeysToDelete: string[] = []
  if (options.targets.has('prices')) {
    const [nonZeroExisting, correctedExisting] = await Promise.all([
      queryExistingNonZeroPriceRows(client, options.from, options.to, options.targetAssetIds),
      queryExistingPriceRowsForCorrectedKeys(client, correctedPriceRows),
    ])
    const existingRows = mergeExistingPriceRows([...nonZeroExisting, ...correctedExisting])
    priceKeysToDelete = [...new Set([
      ...existingRows.map(row => priceKey(row.block_height, row.asset_id)),
      ...correctedPriceRows.map(row => priceKey(row.block_height, row.asset_id)),
    ])]
    repairedPriceRows = buildRepairedPriceRows(existingRows, correctedPriceRows)
  }

  if (options.refuseEmpty && tradeRows.length === 0) {
    throw new Error(`[volume-repair] ${options.from}..${options.to} rebuilt no account row; refusing to delete its stored rows`)
  }

  if (options.apply) {
    if (options.targets.has('trade-volume')) {
      await client.command({
        query: `DELETE FROM price_data.trade_volume_by_account WHERE block_height BETWEEN ${options.from} AND ${options.to}${assetFilterSql(options.targetAssetIds, 'asset_id')}`,
        clickhouse_settings: { mutations_sync: '1' },
      })
      await insertTradeRows(client, tradeRows)
    }

    if (options.targets.has('prices')) {
      await deletePriceKeys(client, priceKeysToDelete)
      await insertPriceRows(client, repairedPriceRows)
    }
  }

  return {
    events: events.length,
    tradeRows: tradeRows.length,
    priceKeys: priceKeysToDelete.length,
    unpricedLegs,
  }
}

async function blockTimeBounds(client: ClickHouseClient, from: number, to: number): Promise<{ startTime: string; endTime: string }> {
  const result = await client.query({
    query: `
      SELECT
        toString(min(block_timestamp)) AS start_time,
        toString(max(block_timestamp)) AS end_time
      FROM price_data.blocks
      WHERE block_height BETWEEN {from:UInt32} AND {to:UInt32}
    `,
    query_params: { from, to },
    format: 'JSONEachRow',
  })
  const rows = await result.json<{ start_time: string; end_time: string }>()
  return { startTime: rows[0]?.start_time, endTime: rows[0]?.end_time }
}

/** `--block-list`: each listed block's per-account rows rewritten, one block per chunk. */
async function repairBlockList(client: ClickHouseClient, args: Args): Promise<void> {
  const blocks = parseBlockList(await readFile(args.blockList as string, 'utf8'))
  const safeTip = await getSafeTip(client, args.safetyLagBlocks)
  const beyond = blocks.filter(block => block > safeTip)
  if (beyond.length > 0) throw new Error(`--block-list: ${beyond.length} blocks above the safe tip ${safeTip}, first ${beyond[0]}`)
  const unifiedSwapFromBlock = await getUnifiedSwapFromBlock(client)
  const uniswapV3Pools = await loadUniswapV3PoolIndex(client)
  console.log(`[volume-repair] ${args.apply ? 'APPLY' : 'DRY RUN'} ${blocks.length} listed blocks (trade-volume), safe_tip=${safeTip}`)
  if (!args.apply) console.log('[volume-repair] Pass --apply to mutate ClickHouse.')
  let totalRows = 0
  for (const block of blocks) {
    const result = await repairChunk(client, {
      from: block, to: block, unifiedSwapFromBlock, targets: args.targets,
      targetAssetIds: args.assetIds, apply: args.apply, uniswapV3Pools, refuseEmpty: true,
    })
    totalRows += result.tradeRows
    console.log(`[volume-repair] ${block}: ${result.events} events -> ${result.tradeRows} account rows`)
  }
  console.log(`[volume-repair] Done: ${blocks.length} blocks -> ${totalRows} account rows`)
}

async function main(): Promise<void> {
  const args = parseArgs()
  if (args.help) {
    printHelp()
    return
  }

  const client = createClickHouseClient()
  try {
    if (args.blockList != null) {
      await repairBlockList(client, args)
      return
    }
    const { from, to, safeTip } = await resolveRange(client, args)
    if (from > to) {
      throw new Error(`Repair range is fully inside the safety lag. Safe tip is ${safeTip}.`)
    }

    const targets = [...args.targets].join(', ')
    const targetAssetIds = sortedAssetIds(args.assetIds)
    const unifiedSwapFromBlock = await getUnifiedSwapFromBlock(client)
    const uniswapV3Pools = await loadUniswapV3PoolIndex(client)
    console.log(`[volume-repair] ${args.apply ? 'APPLY' : 'DRY RUN'} ${from}..${to} (${targets}), chunk=${args.chunkSize}, safe_tip=${safeTip}, uniswap_v3_pools=${uniswapV3Pools.size}`)
    if (targetAssetIds) console.log(`[volume-repair] asset filter: ${targetAssetIds.join(', ')}`)
    if (!args.apply) console.log('[volume-repair] Pass --apply to mutate ClickHouse.')

    let totalEvents = 0
    let totalTradeRows = 0
    let totalPriceKeys = 0
    let totalUnpricedLegs = 0

    if (args.targets.has('trade-volume') || args.targets.has('prices')) {
      for (let start = from; start <= to; start += args.chunkSize) {
        const end = Math.min(to, start + args.chunkSize - 1)
        const result = await repairChunk(client, {
          from: start,
          to: end,
          unifiedSwapFromBlock,
          targets: args.targets,
          targetAssetIds: args.assetIds,
          apply: args.apply,
          uniswapV3Pools,
        })
        totalEvents += result.events
        totalTradeRows += result.tradeRows
        totalPriceKeys += result.priceKeys
        totalUnpricedLegs += result.unpricedLegs
        const unpriced = result.unpricedLegs > 0 ? `, ${result.unpricedLegs} legs unpriced at event time (no price row written, as live)` : ''
        console.log(`[volume-repair] ${start}..${end}: ${result.events} events -> ${result.tradeRows} account rows, ${result.priceKeys} price keys${unpriced}`)
      }
    }
    // A handful of unpriced legs is a price gap the live indexer had too; a
    // flood of them means the run's price load is broken, and the operator
    // should see that before trusting the rewritten rows.
    if (totalUnpricedLegs > 0) console.warn(`[volume-repair] ${totalUnpricedLegs} targeted legs had no indexed event-time price and were written without a price row`)

    if (args.targets.has('ohlc')) {
      const { startTime, endTime } = await blockTimeBounds(client, from, to)
      if (args.apply) {
        console.log(`[volume-repair] Rebuilding OHLC intervals for ${startTime}..${endTime}`)
        await rebuildOHLCForTimeRange(client, startTime, endTime, targetAssetIds, BOUNDED_QUERY_SETTINGS)
      } else {
        console.log(`[volume-repair] Would rebuild OHLC intervals for ${startTime}..${endTime}`)
      }
    }

    console.log(`[volume-repair] Done: ${totalEvents} events -> ${totalTradeRows} account rows, ${totalPriceKeys} price keys`)
  } finally {
    await client.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error('[volume-repair] Failed:', error)
    process.exit(1)
  })
}

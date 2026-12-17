// A money-market liquidation's context, read from its own extrinsic.
//
// The LiquidationCall states both legs and who executed it: the collateral seized
// (`liquidatedCollateralAmount` of `collateralAsset`), the debt repaid (`debtToCover` of
// `debtAsset`; Aave emits the amount actually covered) and the `liquidator`. A GIGAHDX
// liquidation also unwraps the seized stake into HDX, which only the pallet's own
// `Liquidation.GigaHdxLiquidated {user, debtRepaid, hdxSeized, gigahdxSeized}` states: it
// follows the LiquidationCall in the same extrinsic and names the same (H160) user.
//
// Pure: the caller reads the events (every LiquidationCall of the blocks concerned, its
// extrinsic, and the blocks' GigaHdxLiquidated events) and applies the result to its rows.

export type LiquidationContextKind = 'LiquidationCall' | 'GigaHdxLiquidated'

export interface LiquidationContextEvent {
  kind: LiquidationContextKind
  blockHeight: number
  eventIndex: number
  /** The substrate extrinsic the event belongs to; null when it could not be resolved. */
  extrinsicIndex: number | null
  /** The event's decoded arguments: the Aave event's for LiquidationCall, the pallet event's for GigaHdxLiquidated. */
  args: Record<string, unknown>
}

export interface LiquidationContext {
  blockHeight: number
  eventIndex: number
  /** H160s, lower-case. */
  user: string
  liquidator: string | null
  /** The debt reserve's address, lower-case. */
  debtAsset: string | null
  /** Raw debt repaid (`debtToCover`), digits only; null when the event does not state it. */
  debtToCover: string | null
  /** Raw HDX a GIGAHDX liquidation unwrapped the seized stake into (GigaHdxLiquidated); null for any other liquidation. */
  hdxSeized: string | null
}

const H160_RE = /^0x[0-9a-f]{40}$/
const DIGITS_RE = /^\d+$/

function h160Of(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const h = v.toLowerCase()
  return H160_RE.test(h) ? h : null
}
function digitsOf(v: unknown): string | null {
  const s = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : ''
  return DIGITS_RE.test(s) ? s : null
}

export const liquidationEventKey = (blockHeight: number, eventIndex: number): string => `${blockHeight}:${eventIndex}`

/**
 * Every LiquidationCall's context, by `${blockHeight}:${eventIndex}`. A replayed event read
 * twice counts once. Within one extrinsic each LiquidationCall takes the NEAREST matching
 * GigaHdxLiquidated after it, and each of those serves one liquidation only. An event whose
 * extrinsic is unknown keeps its own args but is matched with nothing.
 */
export function liquidationContexts(events: readonly LiquidationContextEvent[]): Map<string, LiquidationContext> {
  const seen = new Set<string>()
  const unique: LiquidationContextEvent[] = []
  for (const e of events) {
    const key = `${e.kind}:${e.blockHeight}:${e.eventIndex}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(e)
  }
  unique.sort((a, b) => a.blockHeight - b.blockHeight || a.eventIndex - b.eventIndex)

  const byExtrinsic = new Map<string, LiquidationContextEvent[]>()
  for (const e of unique) {
    if (e.extrinsicIndex == null) continue
    const key = `${e.blockHeight}:${e.extrinsicIndex}`
    const list = byExtrinsic.get(key)
    if (list) list.push(e)
    else byExtrinsic.set(key, [e])
  }

  const liquidations = new Map<string, LiquidationContext>()
  const used = new Set<LiquidationContextEvent>()
  for (const e of unique) {
    if (e.kind !== 'LiquidationCall') continue
    const user = h160Of(e.args.user)
    if (!user) continue
    const ctx: LiquidationContext = {
      blockHeight: e.blockHeight,
      eventIndex: e.eventIndex,
      user,
      liquidator: h160Of(e.args.liquidator),
      debtAsset: h160Of(e.args.debtAsset),
      debtToCover: digitsOf(e.args.debtToCover),
      hdxSeized: null,
    }
    const siblings = e.extrinsicIndex != null ? byExtrinsic.get(`${e.blockHeight}:${e.extrinsicIndex}`) ?? [] : []
    const giga = siblings.find(s => s.kind === 'GigaHdxLiquidated' && !used.has(s) && s.eventIndex > e.eventIndex
      && h160Of(s.args.user) === user)
    const hdxSeized = giga ? digitsOf(giga.args.hdxSeized) : null
    if (giga && hdxSeized != null) {
      used.add(giga)
      ctx.hdxSeized = hdxSeized
    }
    liquidations.set(liquidationEventKey(e.blockHeight, e.eventIndex), ctx)
  }
  return liquidations
}

/**
 * Whose trade an ICE settlement is.
 *
 * An ICE solution is submitted by the solver, so every AMM route it runs carries
 * the ICE pot as the Broadcast `swapper`. Booking those legs as they stand credits
 * the pot with the trade and leaves the people whose intents caused it with no
 * volume at all: the pot led every candle's per-account breakdown while the owner
 * of the DCA driving it appeared nowhere.
 *
 * The pot is a holding account, not a trader. Within one settlement extrinsic it
 * moves each owner's input IN and the fill OUT against the owner's own account, so
 * the extrinsic names the owners without any cross-block state. Two rules, by how
 * many owners the solution served:
 *
 * - ONE owner (45,128 of the 46,444 solutions by November 2026): the pot's
 *   transfer counterparties are that owner, and the route legs are booked to it as
 *   they stand (`icePotSettlementOwner`) — exact, and the same booking an ordinary
 *   routed trade gets.
 * - SEVERAL owners (1,316 solutions, two to four owners each): the routes cannot
 *   in general be divided between them — ICE matches the intents against each
 *   other and routes only the remainder, so one route's input can be one owner's
 *   and its output another's. Each owner is booked its FILL instead
 *   (`iceSolutionFills`): what the solution's own call states it resolved for the
 *   intent, paid out by the pot to the owner. A route the call shows was ONE
 *   intent's alone (`iceRouteIntents`: that intent is the only one selling the
 *   route's input, nothing else brought that input into the pot, and every
 *   route spending it ends in the intent's own asset) is booked to that intent's
 *   owner beside its fill, for every asset but the fill's two, which the fill
 *   books: the owner gets the hops through intermediate assets a one-owner
 *   solution's routes give it. Every other route leg gets no per-account row,
 *   the fee processor's rule; the candle's own volume still counts it.
 * - NO route at all (3 solutions by November 2026: the intents matched each other
 *   whole): there is nothing to re-attribute, so the owners' fills are booked from
 *   the call the same way, whatever the owner count.
 *
 * What that leaves between a candle's volume and its accounts. The candle's volume
 * is POOL volume — every Broadcast fill, the solution's routes included, the same
 * definition every other volume surface uses (pool_swap_legs, the explorer's and
 * the public API's volumes) — and a fill booked here adds nothing to it. So:
 * - the part of a fill ICE matched against another intent, never touching a pool,
 *   is in its owner's figures and in no candle (pure peer-to-peer matching is the
 *   extreme: accounts traded, the candle did not);
 * - a hop of a route no single intent paid for (an intermediate asset of a
 *   several-owner solution whose route turned one owner's input into another's
 *   asset) is in the candle and in no account's figures, as the fee processor's
 *   conversions are.
 * A candle's account sum can therefore fall short of its volume or exceed it. The
 * preis inspection states the difference as its own row rather than hiding it
 * (api/src/services/tradeVolumeService.ts, `candle*` fields). Counting matched
 * volume in the candle instead was weighed and refused: no other volume surface
 * can see it (it emits no Broadcast fill, unlike an OTC fill, which is one), so
 * the preis candles — and public `/v1/prices` `volumeUsd`, read from the same
 * candles — would disagree with every other volume Hydration Neckwork publishes.
 *
 * A solution neither rule can state keeps the pot rather than a guessed split —
 * the same "leave it as it was rather than guess" rule an unresolvable OTC fill
 * takes (see otcSides).
 *
 * This rule lives here because two paths book this same trade — the live indexer
 * (src/blocks/extractVolume.ts) and the repair script (src/scripts/repair-volume.ts).
 * The explorer's `account_trade_volume` (api/src/services/accountTradeVolume.ts)
 * books every owner's fill from the Intent events and the order, whatever the
 * owner count; the amounts are the same (see `iceSolutionFills`).
 */

/** The ICE solver's holding pot: `modl` + `ice_ice#`. */
export const ICE_POT_ACCOUNT = '0x6d6f646c6963655f696365230000000000000000000000000000000000000000'

/**
 * Runtime 443, which introduced the intent pallet. No settlement can exist below
 * it, so a range read for pot legs starts here (the first event actually observed
 * is at 14,396,667; the activation block is the safe bound).
 */
export const ICE_FIRST_BLOCK = 14_362_830

/** The fee processor's pot: `modl` + `feeproc/`. */
export const FEE_PROCESSOR_ACCOUNT = '0x6d6f646c66656570726f632f0000000000000000000000000000000000000000'

/**
 * Pots whose swaps are protocol machinery rather than anybody's trade, and which
 * have no owner to hand them to. The fee processor converts collected fees; the
 * accounts that paid them are the whole chain, so there is no account the volume
 * could name. Their rows are dropped from per-account volume rather than
 * re-attributed — the candle's own volume still counts the swap, so a candle
 * holding fee conversions lists accounts summing to less than it traded.
 *
 * The ICE pot is NOT here: its settlements DO name their owners, so they are
 * re-attributed (`icePotSettlementOwner`, `iceSolutionFills`) instead of dropped.
 */
export const UNATTRIBUTABLE_VOLUME_POTS = [FEE_PROCESSOR_ACCOUNT] as const

/**
 * The transfer events an ICE settlement moves the owner's funds with. BOTH are
 * read: an aToken or Erc20 leg is reported as `Currencies.Transferred` alone, and
 * every fill's payout to its owner is one (see ICE_PAYOUT_EVENT), so reading
 * `Tokens.Transfer` alone leaves a settlement naming no owner at all.
 */
export const ICE_SETTLEMENT_TRANSFER_EVENTS = ['Tokens.Transfer', 'Currencies.Transferred'] as const

const normalize = (account: string | null | undefined): string | null =>
  account == null || account.length === 0 ? null : account.toLowerCase()

/**
 * Substrate derives a pallet's own account from `modl` + its pallet id, so an
 * account starting with those bytes is protocol machinery and never an intent
 * owner. The pot's legs are full of them — the router paying a route's output
 * into the pot, the fee account taking ICE's cut — and counting those as owners
 * would make every such solution look multi-owner and stop it being attributed.
 */
const MODULE_ACCOUNT_PREFIX = '0x6d6f646c'
const isModuleAccount = (account: string): boolean => account.startsWith(MODULE_ACCOUNT_PREFIX)

/** Whether a Broadcast trade's swapper is the ICE pot, i.e. a solution's own route leg. */
export function isIcePotSwapper(swapper: string | null | undefined): boolean {
  return normalize(swapper) === ICE_POT_ACCOUNT
}

/** Whether an account's swaps are machinery with nobody to attribute them to. */
export function isUnattributableVolumePot(account: string | null | undefined): boolean {
  const id = normalize(account)
  return id != null && UNATTRIBUTABLE_VOLUME_POTS.some(pot => pot === id)
}

/**
 * The intent owner an ICE settlement belongs to, from the pot's transfer legs in
 * that same settlement extrinsic.
 *
 * `legs` are the extrinsic's transfers that have the pot on one side, in either
 * direction. Returns null when the extrinsic names no counterparty (nothing to
 * attribute to) or more than one (a multi-owner solution, whose routes cannot be
 * divided without guessing — `iceSolutionFills` books its owners instead).
 */
export function icePotSettlementOwner(
  legs: ReadonlyArray<{ from: string | null | undefined; to: string | null | undefined }>,
): string | null {
  const owners = new Set<string>()
  for (const leg of legs) {
    const from = normalize(leg.from)
    const to = normalize(leg.to)
    const counterparty = from === ICE_POT_ACCOUNT ? to : to === ICE_POT_ACCOUNT ? from : null
    if (counterparty == null || counterparty === ICE_POT_ACCOUNT || isModuleAccount(counterparty)) continue
    owners.add(counterparty)
  }
  return owners.size === 1 ? [...owners][0] : null
}

/** The call an ICE solution is submitted with. It states every intent the solution resolved. */
export const ICE_SOLUTION_CALL = 'ICE.submit_solution'

/**
 * The event the pot pays an intent's fill out with: one `Currencies.Transferred`
 * pot → owner of exactly the resolved `amountOut` in the intent's `assetOut`. It is
 * the one transfer event every asset reports — HDX's `Balances.Transfer` and an
 * Erc20 asset's EVM log both come with it, `Tokens.Transfer` does not.
 */
const ICE_PAYOUT_EVENT = 'Currencies.Transferred'

/** One intent as the solution resolved it: what the owner paid in and was paid out. */
export interface IceResolvedIntent {
  /** The intent's id, as the call and its Intent event state it. */
  id?: string
  /**
   * The amounts are the call's, no Intent event having stated what was settled:
   * `amountOut` is then only the solver's floor (see ICE_FILL_EVENTS).
   */
  floor?: boolean
  assetIn: number
  amountIn: bigint
  assetOut: number
  amountOut: bigint
}

/** A resolved intent with the account it belongs to. */
export interface IceFill extends IceResolvedIntent {
  owner: string
}

/** A pot transfer leg of the settlement extrinsic, with what it moved. */
export interface IcePotLeg {
  event: string
  from: string | null | undefined
  to: string | null | undefined
  assetId: number | null
  amount: bigint | null
}

function toAmount(value: unknown): bigint | null {
  if (typeof value === 'bigint') return value >= 0n ? value : null
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value)
  return null
}

function toAssetId(value: unknown): number | null {
  const id = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  return typeof id === 'number' && Number.isInteger(id) && id >= 0 ? id : null
}

/**
 * One of ICE_SETTLEMENT_TRANSFER_EVENTS' args (decoded or JSON form) as a pot leg,
 * or null when they name no two accounts.
 */
export function icePotLegOf(event: string, args: unknown): IcePotLeg | null {
  const a = args as { from?: unknown; to?: unknown; currencyId?: unknown; amount?: unknown } | null | undefined
  const from = typeof a?.from === 'string' && a.from.length > 0 ? a.from : null
  const to = typeof a?.to === 'string' && a.to.length > 0 ? a.to : null
  if (!from || !to) return null
  return { event, from, to, assetId: toAssetId(a?.currencyId), amount: toAmount(a?.amount) }
}

/**
 * The intents an `ICE.submit_solution` call resolved, from its JSON-form args
 * (`solution.resolvedIntents[].data`: `Swap { assetIn, assetOut, amountIn,
 * amountOut }`). Null when the call carries no list or any entry is a kind or a
 * shape this rule does not know — a solution read only in part would book its
 * owners only in part.
 */
export function iceResolvedIntents(args: unknown): IceResolvedIntent[] | null {
  const list = (args as { solution?: { resolvedIntents?: unknown } } | null | undefined)?.solution?.resolvedIntents
  if (!Array.isArray(list) || list.length === 0) return null
  const out: IceResolvedIntent[] = []
  for (const entry of list) {
    const intent = entry as { id?: unknown; data?: { __kind?: unknown; value?: Record<string, unknown> } } | null
    const data = intent?.data
    if (data?.__kind !== 'Swap' || data.value == null) return null
    const assetIn = toAssetId(data.value.assetIn)
    const assetOut = toAssetId(data.value.assetOut)
    const amountIn = toAmount(data.value.amountIn)
    const amountOut = toAmount(data.value.amountOut)
    if (assetIn == null || assetOut == null || amountIn == null || amountOut == null) return null
    const id = typeof intent?.id === 'string' || typeof intent?.id === 'number' || typeof intent?.id === 'bigint' ? String(intent.id) : undefined
    out.push({ ...(id != null ? { id } : {}), assetIn, amountIn, assetOut, amountOut })
  }
  return out
}

/**
 * The Intent events that state what a solution ACTUALLY settled for an intent.
 * The call's `amountOut` is the solver's floor: since runtime 2026-11 (block
 * ~17.7M) the pot pays out what the route really delivered, which can exceed it,
 * and the payout then matches the event, not the call (e.g. 999.0527 HUSDT paid
 * against 999.0507 in the call, block 17,838,776). `DcaCompleted` states no
 * amounts, so its intent keeps the call's.
 */
export const ICE_FILL_EVENTS = ['Intent.IntentResolved', 'Intent.IntentResovedPartially', 'Intent.DcaTradeExecuted'] as const

/** What an Intent fill event states it settled. */
export interface IceStatedFill {
  id: string
  amountIn: bigint
  amountOut: bigint
}

/** One of ICE_FILL_EVENTS' args (decoded or JSON form), or null when it states no amounts. */
export function iceStatedFillOf(args: unknown): IceStatedFill | null {
  const a = args as { id?: unknown; amountIn?: unknown; amountOut?: unknown } | null | undefined
  const id = typeof a?.id === 'string' || typeof a?.id === 'number' || typeof a?.id === 'bigint' ? String(a.id) : null
  const amountIn = toAmount(a?.amountIn)
  const amountOut = toAmount(a?.amountOut)
  return id != null && amountIn != null && amountOut != null ? { id, amountIn, amountOut } : null
}

/**
 * The call's intents with each one's amounts replaced by what its Intent event
 * in the same extrinsic states it settled (`stated`, by intent id). An intent no
 * event states keeps the call's amounts.
 */
export function withStatedAmounts(
  intents: readonly IceResolvedIntent[],
  stated: ReadonlyArray<IceStatedFill> | undefined,
): IceResolvedIntent[] {
  const byId = new Map((stated ?? []).map(fill => [fill.id, fill]))
  return intents.map(intent => {
    const fill = intent.id != null ? byId.get(intent.id) : undefined
    return fill ? { ...intent, amountIn: fill.amountIn, amountOut: fill.amountOut } : { ...intent, floor: true }
  })
}

/**
 * Each owner's FILL in a solution: every resolved intent, booked to the account
 * the pot paid exactly its `amountOut` in its `assetOut` within the settlement
 * extrinsic (`legs` are that extrinsic's pot transfer legs).
 *
 * Both halves are the explorer's figures. The amounts are the Intent event's
 * wherever one states them (IntentResolved, IntentResovedPartially,
 * DcaTradeExecuted; `withStatedAmounts`) — up to block ~17.7M the call's equal
 * them for every fill, from there the call states only the solver's floor and
 * the pot pays what the route delivered, which the event states. A payout of
 * exactly the event's amounts reaches the intent's order owner; for the 943
 * several-owner solutions of 2026-11/12 the call's floors alone matched none.
 *
 * The match is by (assetOut, amountOut) taken as a multiset: an intent group
 * sharing those must meet exactly as many payouts, and when the group's payouts
 * name different accounts its intents must be identical, so which one is whose
 * does not matter (twice on chain: two DCAs on the same terms in one solution).
 *
 * Intents an Intent event states are matched first, and claim their payouts.
 * An intent whose amounts are only the call's floor (`floor`: no event stated
 * them — a budget-exhausting DcaCompleted) then takes the one payout left in its
 * asset out that is at least its floor, at that payout's amount: since the pot
 * pays what the route delivered (block ~17.7M on), the floor alone is no longer
 * the payout. It must be the only floor intent in that asset and the payout the
 * only candidate; several floor intents in one asset book only by exact match.
 *
 * Anything else returns null and the caller leaves the solution on the pot. A
 * payout to a module account names no owner (see `isModuleAccount`).
 */
export function iceSolutionFills(
  intents: readonly IceResolvedIntent[],
  legs: readonly IcePotLeg[],
): IceFill[] | null {
  if (intents.length === 0) return null
  const key = (assetId: number, amount: bigint) => `${assetId}:${amount}`
  const payouts: Array<{ to: string; assetId: number; amount: bigint; claimed: boolean }> = []
  for (const leg of legs) {
    if (leg.event !== ICE_PAYOUT_EVENT || normalize(leg.from) !== ICE_POT_ACCOUNT) continue
    const to = normalize(leg.to)
    if (to == null || to === ICE_POT_ACCOUNT || isModuleAccount(to) || leg.assetId == null || leg.amount == null) continue
    payouts.push({ to, assetId: leg.assetId, amount: leg.amount, claimed: false })
  }
  // In the intents' own order, so fills[i] is intents[i]'s (see iceRouteIntents).
  const fills: IceFill[] = new Array(intents.length)
  // Exact (assetOut, amountOut) matching of the given intents against the
  // payouts not yet claimed, as a multiset.
  const assignExactly = (indices: readonly number[]): boolean => {
    const groups = new Map<string, number[]>()
    for (const i of indices) {
      const k = key(intents[i].assetOut, intents[i].amountOut)
      const group = groups.get(k)
      if (group) group.push(i)
      else groups.set(k, [i])
    }
    for (const [k, group] of groups) {
      const matching = payouts.filter(payout => !payout.claimed && key(payout.assetId, payout.amount) === k)
      if (matching.length !== group.length) return false
      const first = intents[group[0]]
      const interchangeable = new Set(matching.map(payout => payout.to)).size === 1
        || group.every(i => intents[i].assetIn === first.assetIn && intents[i].amountIn === first.amountIn)
      if (!interchangeable) return false
      group.forEach((i, n) => {
        matching[n].claimed = true
        fills[i] = { ...intents[i], owner: matching[n].to }
      })
    }
    return true
  }
  // Stated amounts first: they are what was paid, so their payouts are claimed
  // before any floor is read.
  if (!assignExactly(intents.flatMap((intent, i) => (intent.floor ? [] : [i])))) return null
  const floors = new Map<number, number[]>()
  intents.forEach((intent, i) => {
    if (!intent.floor) return
    const group = floors.get(intent.assetOut)
    if (group) group.push(i)
    else floors.set(intent.assetOut, [i])
  })
  for (const [assetOut, group] of floors) {
    if (group.length > 1) {
      // Several floors in one asset cannot be told apart by "at least": only an
      // exact match for every one of them (the call's amounts before ~17.7M)
      // books, and only when no other payout in the asset could be one of theirs.
      const lowest = group.reduce((min, i) => (intents[i].amountOut < min ? intents[i].amountOut : min), intents[group[0]].amountOut)
      const eligible = payouts.filter(payout => !payout.claimed && payout.assetId === assetOut && payout.amount >= lowest)
      if (eligible.length !== group.length || !assignExactly(group)) return null
      continue
    }
    const intent = intents[group[0]]
    const candidates = payouts.filter(payout => !payout.claimed && payout.assetId === assetOut && payout.amount >= intent.amountOut)
    if (candidates.length !== 1) return null
    candidates[0].claimed = true
    fills[group[0]] = { ...intent, amountOut: candidates[0].amount, owner: candidates[0].to }
  }
  return fills.map(({ floor: _floor, ...fill }) => fill)
}

/** One hop of a solution's route, as its call states it. */
export interface IceRouteHop {
  pool: string
  assetIn: number
  assetOut: number
}

/** One AMM route a solution ran (`solution.trades[]` of its call). */
export interface IceRoute {
  amountIn: bigint
  amountOut: bigint
  hops: IceRouteHop[]
}

/**
 * The routes an `ICE.submit_solution` call ran (`solution.trades[]`), in the
 * order the runtime executes them. Null when the call carries no list (a route-
 * less solution states an empty one) or any entry is a direction or a shape this
 * rule does not know: every solution on chain to date is `ExactIn`.
 */
export function iceSolutionRoutes(args: unknown): IceRoute[] | null {
  const list = (args as { solution?: { trades?: unknown } } | null | undefined)?.solution?.trades
  if (!Array.isArray(list)) return null
  const out: IceRoute[] = []
  for (const entry of list) {
    const trade = entry as { direction?: { __kind?: unknown }; amountIn?: unknown; amountOut?: unknown; route?: unknown } | null
    if (trade?.direction?.__kind !== 'ExactIn' || !Array.isArray(trade.route) || trade.route.length === 0) return null
    const amountIn = toAmount(trade.amountIn)
    const amountOut = toAmount(trade.amountOut)
    if (amountIn == null || amountOut == null) return null
    const hops: IceRouteHop[] = []
    for (const raw of trade.route) {
      const hop = raw as { pool?: { __kind?: unknown }; assetIn?: unknown; assetOut?: unknown } | null
      const pool = hop?.pool?.__kind
      const assetIn = toAssetId(hop?.assetIn)
      const assetOut = toAssetId(hop?.assetOut)
      if (typeof pool !== 'string' || assetIn == null || assetOut == null) return null
      hops.push({ pool, assetIn, assetOut })
    }
    out.push({ amountIn, amountOut, hops })
  }
  return out
}

/**
 * Which resolved intent each route was paid for by alone, as an index into
 * `intents` (null: no single intent). A route from X to Y is intent I's when
 * - I is the only intent selling X and no intent buys X, so no X entered the pot
 *   from another intent;
 * - no route delivers X, so none entered it from another route either;
 * - every route selling X ends in Y, I's own asset out, so all the X the routes
 *   spent went to I's asset;
 * - those routes together sold no more X than I put in.
 * Every unit such a route sold was then I's. Anything else is a route that may
 * turn one owner's input into another's asset, and it stays unattributed. What a
 * route delivers into a pot several intents are paid from is not traced: the
 * route is the trade I's input paid for, which is how a one-owner solution's
 * routes are booked too.
 */
export function iceRouteIntents(
  intents: readonly IceResolvedIntent[],
  routes: readonly IceRoute[],
): Array<number | null> {
  const first = (route: IceRoute) => route.hops[0].assetIn
  const last = (route: IceRoute) => route.hops[route.hops.length - 1].assetOut
  return routes.map(route => {
    const assetIn = first(route)
    const sellers = intents.flatMap((intent, i) => (intent.assetIn === assetIn ? [i] : []))
    if (sellers.length !== 1) return null
    const intent = intents[sellers[0]]
    if (intents.some(other => other.assetOut === assetIn)) return null
    if (routes.some(other => last(other) === assetIn)) return null
    const spending = routes.filter(other => first(other) === assetIn)
    if (spending.some(other => last(other) !== intent.assetOut)) return null
    const sold = spending.reduce((sum, other) => sum + other.amountIn, 0n)
    return sold <= intent.amountIn ? sellers[0] : null
  })
}

/** The hub asset of the Omnipool: one Omnipool hop is two Broadcast legs through it. */
const OMNIPOOL_HUB_ASSET = 1

/** What `iceRouteLegs` reads of a route leg: its venue and its assets in and out. */
export interface RouteLegTrade {
  filler?: string | null
  inputs: ReadonlyArray<{ assetId: number }>
  outputs: ReadonlyArray<{ assetId: number }>
}

/**
 * Which route each pot leg of a settlement extrinsic belongs to (an index into
 * `routes`), or null when the legs are not exactly the routes' hops in order.
 * A leg is one asset in and one out on the hop's own venue; a hop is one leg, or
 * for an Omnipool hop between two non-hub assets the two hub legs the pallet
 * emits for it (X→H2O, H2O→Y, see hubHops.ts). The runtime executes the routes
 * in the call's order — over ICE's history every one of the 4,647 solutions
 * serving several intents walks its routes exactly so, one Router execution per
 * route — and a solution that does not (a skipped dust trade, say) is not one
 * this rule reads.
 *
 * A route that starts by taking H2O in or ends by paying H2O out is refused: its
 * edge leg could pair with a neighbouring trade's in the hub-hop fold, which
 * pairs legs of one trader, and booking it to an owner would then change what
 * the fold merges — and with it the candle.
 */
export function iceRouteLegs(legs: readonly RouteLegTrade[], routes: readonly IceRoute[]): number[] | null {
  const out: number[] = []
  let at = 0
  const legIs = (i: number, pool: string, assetIn: number, assetOut: number): boolean => {
    const leg = legs[i]
    return leg != null && leg.inputs.length === 1 && leg.outputs.length === 1
      && (leg.filler ?? '').toLowerCase() === pool.toLowerCase()
      && leg.inputs[0].assetId === assetIn && leg.outputs[0].assetId === assetOut
  }
  for (let k = 0; k < routes.length; k++) {
    const hops = routes[k].hops
    if (hops[0].assetIn === OMNIPOOL_HUB_ASSET || hops[hops.length - 1].assetOut === OMNIPOOL_HUB_ASSET) return null
    for (const hop of hops) {
      if (legIs(at, hop.pool, hop.assetIn, hop.assetOut)) {
        out.push(k)
        at += 1
      } else if (
        hop.pool === 'Omnipool' && hop.assetIn !== OMNIPOOL_HUB_ASSET && hop.assetOut !== OMNIPOOL_HUB_ASSET
        && legIs(at, hop.pool, hop.assetIn, OMNIPOOL_HUB_ASSET) && legIs(at + 1, hop.pool, OMNIPOOL_HUB_ASSET, hop.assetOut)
      ) {
        out.push(k, k)
        at += 2
      } else {
        return null
      }
    }
  }
  return at === legs.length ? out : null
}

/** The two assets of an intent whose fill books them: its route legs leave them out. */
export interface IceFillAssets {
  assetIn: number
  assetOut: number
}

/** How a trade type is read and rewritten by `bookIceSettlements` (see foldOmnipoolHubHops). */
export interface IceBookingAccess<T> {
  traderOf(trade: T): string | null | undefined
  /** The route leg re-attributed to the solution's one owner. */
  withTrader(trade: T, owner: string): T
  /**
   * A route leg of a several-owner solution booked to the owner of the intent
   * that paid for it, beside that intent's fill: its per-account rows leave out
   * the fill's two assets (compared as the rows compare assets, canonically),
   * which the fill books.
   */
  withFillRoute(trade: T, owner: string, assets: IceFillAssets): T
  /** The route leg of a solution booked to its owners' fills: no per-account row. */
  bookedAsFills(trade: T): T
  /** An owner's fill as a trade: a per-account booking only, no candle volume. */
  fillTrade(fill: IceFill): T
}

/**
 * Book a block's ICE solutions to their intent owners, for both extractors.
 *
 * `slots` are the block's decoded trades in event order with their extrinsic; the
 * route legs of a solution (swapper = the pot) are rewritten in place. `legs` are
 * each settlement extrinsic's pot transfer legs, `solutions` each one's
 * `ICE.submit_solution` args (absent where the call was not read), `stated` each
 * one's Intent fill events (ICE_FILL_EVENTS), whose amounts replace the call's
 * floors (`withStatedAmounts`). Every extrinsic
 * that has route legs or a solution call is booked once:
 * - route legs and ONE owner named by the pot's legs: the legs go to that owner;
 * - otherwise (several owners, or no route at all) each owner's fill from the
 *   call; a route the call shows was one intent's alone (`iceRouteIntents`,
 *   `iceRouteLegs`) goes to that intent's owner for every asset but the fill's
 *   two, and every other route leg is marked as booked by the fills;
 * - neither stated: the routes stay on the pot, and a zero-route solution books
 *   nothing.
 * Returns the fills, by extrinsic, to append after the block's trades.
 */
export function bookIceSettlements<T extends RouteLegTrade>(
  slots: Array<{ trade: T; extrinsicIndex?: number | null }>,
  legs: ReadonlyMap<number, readonly IcePotLeg[]>,
  solutions: ReadonlyMap<number, unknown>,
  access: IceBookingAccess<T>,
  stated: ReadonlyMap<number, readonly IceStatedFill[]> = new Map(),
): T[] {
  // Each extrinsic's route legs, in event order, with where each sits in the block.
  const routeSlots = new Map<number, Array<{ slot: { trade: T }; at: number }>>()
  slots.forEach((slot, at) => {
    if (slot.extrinsicIndex == null || !isIcePotSwapper(access.traderOf(slot.trade))) return
    const list = routeSlots.get(slot.extrinsicIndex)
    if (list) list.push({ slot, at })
    else routeSlots.set(slot.extrinsicIndex, [{ slot, at }])
  })
  // The hub-hop fold pairs an Omnipool leg paying H2O out with the NEXT trade
  // taking it in, when both have one trader. Booking a route to its owner keeps
  // that pairing only when each of its Omnipool hops' two legs are neighbours in
  // the block: any trade between them (another account's, any venue) would let
  // the fold pair differently than it did with the legs on the pot.
  const hubPairsAdjacent = (route: ReadonlyArray<{ slot: { trade: T }; at: number }>): boolean => {
    for (let n = 0; n + 1 < route.length; n++) {
      const [a, b] = [route[n].slot.trade, route[n + 1].slot.trade]
      const pair = a.filler === 'Omnipool' && b.filler === 'Omnipool'
        && a.outputs.length === 1 && a.outputs[0].assetId === OMNIPOOL_HUB_ASSET
        && b.inputs.length === 1 && b.inputs[0].assetId === OMNIPOOL_HUB_ASSET
      if (pair && route[n + 1].at !== route[n].at + 1) return false
    }
    return true
  }
  const extrinsics = [...new Set([...routeSlots.keys(), ...solutions.keys()])].sort((a, b) => a - b)
  const fills: T[] = []
  for (const x of extrinsics) {
    const extrinsicLegs = legs.get(x) ?? []
    const route = routeSlots.get(x) ?? []
    const owner = route.length > 0 ? icePotSettlementOwner(extrinsicLegs) : null
    if (owner) {
      for (const { slot } of route) slot.trade = access.withTrader(slot.trade, owner)
      continue
    }
    const args = solutions.has(x) ? solutions.get(x) : undefined
    const called = args !== undefined ? iceResolvedIntents(args) : null
    const intents = called ? withStatedAmounts(called, stated.get(x)) : null
    const solved = intents ? iceSolutionFills(intents, extrinsicLegs) : null
    if (!intents || !solved) continue
    const routes = route.length > 0 ? iceSolutionRoutes(args) : null
    const routeIntent = routes ? iceRouteIntents(intents, routes) : null
    const legRoute = routes && routeIntent?.some(i => i != null) && hubPairsAdjacent(route)
      ? iceRouteLegs(route.map(({ slot }) => slot.trade), routes)
      : null
    route.forEach(({ slot }, n) => {
      const i = legRoute && routeIntent ? routeIntent[legRoute[n]] : null
      slot.trade = i == null
        ? access.bookedAsFills(slot.trade)
        : access.withFillRoute(slot.trade, solved[i].owner, { assetIn: solved[i].assetIn, assetOut: solved[i].assetOut })
    })
    for (const fill of solved) fills.push(access.fillTrade(fill))
  }
  return fills
}

/** The extrinsics whose pot legs `bookIceSettlements` needs: every route leg's and every solution call's. */
export function iceSettlementExtrinsics<T>(
  slots: ReadonlyArray<{ trade: T; extrinsicIndex?: number | null }>,
  solutions: ReadonlyMap<number, unknown>,
  traderOf: (trade: T) => string | null | undefined,
): Set<number> {
  const out = new Set<number>(solutions.keys())
  for (const slot of slots) {
    if (slot.extrinsicIndex != null && isIcePotSwapper(traderOf(slot.trade))) out.add(slot.extrinsicIndex)
  }
  return out
}

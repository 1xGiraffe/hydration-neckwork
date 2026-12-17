/* eslint-disable react-refresh/only-export-components -- shared account-section components + their count helper */
import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { F, Amt, Usd, Num, AssetIcon, AssetAmount, AreaChart, ChartCardSkeleton, AddrPill, MomentLink, ProgressRing, rowNav, Dash, EmptyRow, Copy } from './ui'
import type { ChartMarker, DetailTab } from './ui'
import { Link, paths, setQuery } from '../router'
import { limitBinding } from '../utils/limitBinding'
import type { ActivitySlug } from '../router'
import { performancePoints, WINDOWS_24H_7D_30D_12M, type PerformancePoint } from './performance'
import { parseUtcTimestamp } from '../utils/time'
import { UNFILTERED_COLOR } from './activityColors'
import type { RefinedSeries } from './chartZoom'
import { useVolumeHistory } from '../hooks/useExplorerData'
import { api } from '../api/explorer'
import { blockRangeForWindow } from '../utils/chartRefine'
import { CAT } from './activityColors'
import { estimateBlockCountdown } from '../utils/blockCountdown'
import { blockSeconds, blockSpanSeconds, dcaAmountLeft, dcaCadence, dcaLeftUsd, dcaProgress, dcaRunway, fmtDuration } from '../utils/dca'
import type { PositionsPresence, MoneyMarketPosition, ActiveDca, OpenLimitOrder, AssetBalanceHistory, AccountProxyInfo, MultisigInfo, MultisigMembership, ProxyRelation, ValueEvent, VolumeScope, ContractInfo, FarmRewardsSummary, MoneyMarketRewardsSummary, AddressBalance } from '../types'
import { UNCOUNTED_REASON } from '../types'
import type { ListCount } from '../api/explorer'
import type { ReactNode } from 'react'
import { PROTOCOL_REVENUE, PROTOCOL_REVENUE_HINT, PROTOCOL_REVENUE_SHORT, USER_REVENUE, USER_REVENUE_HINT, USER_REVENUE_SHORT } from '../utils/revenueNames'
import { LiquidationPriceRows, LiquidationSeized } from './positions/LiquidationPriceRows'

// Render helpers shared by the Account and Tag detail pages so both surface the
// same on-chain data (balances, DCA orders, LP positions, portfolio chart,
// balance history) with identical markup. The money-market position itself is
// the Borrow tab's (positions/BorrowTab.tsx).

// Live "next execution" cell for an Active DCA order: the distance to its planned
// block at the chain's measured pace (`blockSec`, from stats — block time has been
// 12s, is ~6s and is heading for 2s, so it is never assumed here).
// Re-renders on the shared 1s clock (`now`) so the countdown ticks; the title
// carries the estimated wall-clock time. Once the block is at/under the head it's
// either due (waiting for the next plan) or pending.
//
// Time leads and the block trails it: "in 12m" is the answer, block 13,336,587
// is where it will happen.
export function DcaNextExec({ nextBlock, headBlock, headTime, now, blockSec }: { nextBlock: number | null; headBlock: number; headTime?: string; now: number; blockSec?: number }) {
  if (nextBlock == null) return <Dash />
  // The block links even when not yet produced — the block page renders a live
  // countdown for future heights.
  const blockLink = <span className="dca-blocks muted mono"><Link to={paths.block(nextBlock)} className="hash">{F.int(nextBlock)}</Link></span>
  const blocksAway = nextBlock - headBlock
  if (blocksAway <= 0 || !headBlock) {
    return <span title="Next execution is at or before the current head — awaiting its turn">due <span className="dca-sub">{blockLink}</span></span>
  }
  const timing = estimateBlockCountdown(nextBlock, headBlock, headTime, now, blockSeconds(blockSec))
  const secondsUntil = timing?.secondsUntil ?? blockSpanSeconds(blocksAway, blockSec)
  return (
    <span title={timing ? `Est. ${F.datetime(new Date(timing.etaMs).toISOString())}` : `Approximately ${blocksAway} blocks away`}>
      in {fmtDuration(secondsUntil, { seconds: true })}<span className="dca-sub">{blockLink}</span>
    </span>
  )
}

// Value-event marker presentation: kind → badge label, marker link slug and the
// hover-card body. The slug only needs to resolve (SLUG_TYPES groups action-level
// slugs by family); the detail page canonicalizes add- vs remove-liquidity etc.
const VALUE_EVENT_LABELS: Record<ValueEvent['kind'], string> = {
  'transfer-in': 'Transfer in', 'transfer-out': 'Transfer out', swap: 'Swap',
  liquidity: 'Liquidity', liquidation: 'Liquidation', dca: 'DCA',
  'cross-chain': 'Cross-chain', price: 'Price move', other: 'Transfer',
}
const VALUE_EVENT_SLUGS: Record<ValueEvent['kind'], ActivitySlug> = {
  'transfer-in': 'transfer', 'transfer-out': 'transfer', swap: 'swap',
  liquidity: 'add-liquidity', liquidation: 'liquidate', dca: 'dca',
  'cross-chain': 'cross-chain', price: 'transfer' /* unlinked */, other: 'transfer',
}
// Cross-chain markers carry the flow direction alongside the kind.
function valueEventLabel(ev: ValueEvent): string {
  if (ev.kind === 'cross-chain' && ev.direction) return ev.direction === 'in' ? 'Cross-chain in' : 'Cross-chain out'
  return VALUE_EVENT_LABELS[ev.kind]
}
// Single-marker hover card: date + kind + value, then the event's asset
// context and (for transfers) the counterparty. The kind keeps the marker's
// --mk color. Swap/DCA markers carry their traded pair (in → out); transfer
// and cross-chain markers show the token amount when the marker is exactly one
// event's leg. A DCA marker is a whole schedule, so its card names the
// schedule and trade count; a 'price' marker has no asset/event row — just the
// signed move.
function valueEventTip(ev: ValueEvent): ReactNode {
  const dir = ev.kind === 'transfer-in' || (ev.kind === 'cross-chain' && ev.direction === 'in') ? 'from'
    : ev.kind === 'transfer-out' || (ev.kind === 'cross-chain' && ev.direction === 'out') ? 'to' : null
  const kindLabel = ev.kind === 'dca' && ev.dcaScheduleId != null ? `DCA #${ev.dcaScheduleId}` : valueEventLabel(ev)
  const pair = ev.assetIn && ev.assetOut && (
    <span className="trade-leg">
      <AssetIcon assetId={ev.assetIn.assetId} iconAssetId={ev.assetIn.iconAssetId} iconAssetIds={ev.assetIn.iconAssetIds} symbol={ev.assetIn.symbol} size={16} parachainId={ev.assetIn.parachainId} origin={ev.assetIn.origin} />
      {' '}<span className="mono">{ev.assetIn.symbol}</span>
      <span className="muted">{' → '}</span>
      <AssetIcon assetId={ev.assetOut.assetId} iconAssetId={ev.assetOut.iconAssetId} iconAssetIds={ev.assetOut.iconAssetIds} symbol={ev.assetOut.symbol} size={16} parachainId={ev.assetOut.parachainId} origin={ev.assetOut.origin} />
      {' '}<span className="mono">{ev.assetOut.symbol}</span>
    </span>
  )
  return <>
    <div className="apx-mark-row">
      <span className="t-d">{ev.timestamp.slice(0, 10)}</span>
      <span className="t-k" style={{ color: 'var(--mk)' }}>{kindLabel}</span>
      <span className="t-p">{F.usd(ev.valueUsd)}</span>
    </div>
    {(pair || ev.asset || (dir && (ev.counterparty || ev.remote)) || (ev.kind === 'dca' && ev.dcaTrades != null)) && (
      <div className="apx-mark-row">
        {pair || (ev.asset && <span className="trade-leg">
          <AssetIcon assetId={ev.asset.assetId} iconAssetId={ev.asset.iconAssetId} iconAssetIds={ev.asset.iconAssetIds} symbol={ev.asset.symbol} size={16} parachainId={ev.asset.parachainId} origin={ev.asset.origin} />
          {' '}<span className="mono">{ev.amount != null ? `${F.amount(ev.amount, ev.asset.decimals)} ` : ''}{ev.asset.symbol}</span>
        </span>)}
        {dir && ev.remote && (ev.remote.chain || ev.remote.address) && <>
          <span className="muted">{dir}</span>
          {ev.remote.chain && <span>{ev.remote.chain}</span>}
          {ev.remote.address && <span className="mono">{F.shortAddr(ev.remote.address)}</span>}
          {ev.remote.bridge && <span className="muted">via {ev.remote.bridge}</span>}
        </>}
        {dir && !ev.remote && ev.counterparty && <><span className="muted">{dir}</span><AddrPill account={ev.counterparty} noCopy /></>}
        {ev.kind === 'dca' && ev.dcaTrades != null && <span className="muted">{F.int(ev.dcaTrades)} trades</span>}
      </div>
    )}
    {ev.liquidation && <LiquidationPriceRows collateral={ev.liquidation.collateral} debt={ev.liquidation.debt} />}
  </>
}
// Compact asset context for a cluster row: the traded pair for swap/DCA
// markers, else the (amount +) symbol of the value-bearing asset. Price-move
// markers have no asset and stay bare.
function valueEventDetail(ev: ValueEvent): ReactNode | undefined {
  if (ev.liquidation) return <LiquidationSeized asset={ev.liquidation.collateral.asset} amount={ev.liquidation.collateral.amount} priceUsd={ev.liquidation.collateral.priceUsd} />
  if (ev.assetIn && ev.assetOut) {
    return <span className="trade-leg">
      <AssetIcon assetId={ev.assetIn.assetId} iconAssetId={ev.assetIn.iconAssetId} iconAssetIds={ev.assetIn.iconAssetIds} symbol={ev.assetIn.symbol} size={13} parachainId={ev.assetIn.parachainId} origin={ev.assetIn.origin} />
      <span className="mono">{ev.assetIn.symbol}</span>
      <span className="muted">→</span>
      <AssetIcon assetId={ev.assetOut.assetId} iconAssetId={ev.assetOut.iconAssetId} iconAssetIds={ev.assetOut.iconAssetIds} symbol={ev.assetOut.symbol} size={13} parachainId={ev.assetOut.parachainId} origin={ev.assetOut.origin} />
      <span className="mono">{ev.assetOut.symbol}</span>
    </span>
  }
  if (ev.asset) {
    return <span className="trade-leg">
      <AssetIcon assetId={ev.asset.assetId} iconAssetId={ev.asset.iconAssetId} iconAssetIds={ev.asset.iconAssetIds} symbol={ev.asset.symbol} size={13} parachainId={ev.asset.parachainId} origin={ev.asset.origin} />
      <span className="mono">{ev.amount != null ? `${F.amount(ev.amount, ev.asset.decimals)} ` : ''}{ev.asset.symbol}</span>
    </span>
  }
  return undefined
}
function valueEventMarker(ev: ValueEvent): ChartMarker {
  return {
    ts: ev.timestamp,
    kind: ev.kind,
    label: valueEventLabel(ev),
    valueUsd: ev.valueUsd,
    detail: valueEventDetail(ev),
    // A DCA marker links to its schedule page; a 'price' marker (and a cross-
    // chain marker the server couldn't match to a feed row) annotates a move
    // with no detail row to open; everything else links to the event.
    href: ev.kind === 'dca' && ev.dcaScheduleId != null
      ? paths.dcaSchedule(ev.dcaScheduleId)
      : ev.kind === 'price' || ev.linkable === false
        ? null
        : paths.activityDetail(VALUE_EVENT_SLUGS[ev.kind], `${ev.blockHeight}-e${ev.eventIndex}`),
    tip: valueEventTip(ev),
  }
}

// Portfolio value area chart. `netUsd` is the value shown at the top of the
// card (portfolio minus any borrowed debt); the series carries no dates of its
// own, so we borrow the first asset's balance-history point timestamps when the
// lengths line up (else a value-only tooltip). `valueEvents` (scope-agnostic —
// the parent fetches per account or tag) flag the largest transfers/swaps/
// liquidations as clickable markers on the chart's time axis.
//
// The strip states the 24H / 7D / 30D / 12M changes. A long history's grid is
// coarse (a bucket every few days), which cannot place a point 24 hours or a week
// back, so with a `perfKey` (the scope's identity, for the cache) the chart also
// reads the last RECENT_DAYS through its own `refine` — the zoom's window route,
// rebuilt on a fine grain — and takes 24H and 7D from that; 30D and 12M stay on
// the full series.
const RECENT_DAYS = 9
export function PortfolioChart({ title, netUsd, series, dates: datesProp, balanceHistory, loading, valueEvents, refine, exHdxSeries, exHdxNetUsd, perfKey }: {
  title: string; netUsd: number; series: number[]; dates?: string[]; balanceHistory?: AssetBalanceHistory[]; loading?: boolean; valueEvents?: ValueEvent[] | null
  /** The scope's identity (`account:<address>`, `tag:<id>`, …): enables the fine-grained recent read for 24H / 7D. */
  perfKey?: string
  refine?: (fromSec: number, toSec: number, points: number) => Promise<{ data: number[]; dates: string[]; overlay?: number[] }| null>
  /** The same curve with HDX and HDX LP taken out, for holders whose own token
   *  dominates the balance sheet (the Treasury). Absent everywhere else, so the
   *  second line and the legend exist exactly where the API ships the series. */
  exHdxSeries?: number[]
  exHdxNetUsd?: number
}) {
  // Stable across renders: Account holds a 1s clock, and AreaChart's marker
  // clustering memoizes on this array's identity.
  const markers = useMemo(() => (valueEvents?.length ? valueEvents.map(valueEventMarker) : undefined), [valueEvents])
  const lastDate = datesProp && datesProp.length === series?.length ? datesProp[datesProp.length - 1] : undefined
  const lastSec = lastDate ? Math.floor(parseUtcTimestamp(lastDate) / 1000) : Number.NaN
  const recent = useQuery({
    queryKey: ['value-recent', perfKey, lastDate],
    queryFn: () => refine!(lastSec - RECENT_DAYS * 86_400, lastSec, 240),
    enabled: !!perfKey && !!refine && Number.isFinite(lastSec) && (series?.length ?? 0) > 1,
    staleTime: 60_000,
    retry: false,
  })
  if (!series || series.length <= 1) {
    return loading ? (
      <>
        <h2 className="sec-title">{title}</h2>
        {/* Same shape as the loaded card below: value + the 24H/7D/30D/12M row. */}
        <ChartCardSkeleton metrics={4} />
      </>
    ) : null
  }
  // Prefer the portfolio's own per-bucket dates; fall back to a same-length asset
  // history if that's all that lines up. Either way the AreaChart shows the date
  // on hover (no static x-axis labels).
  const bp = balanceHistory?.[0]?.points
  const dates = datesProp && datesProp.length === series.length ? datesProp
    : bp && bp.length === series.length ? bp.map(p => p.ts) : undefined
  const perf = (label: string, val: number) => (
    <span key={label} className="perf"><span className="pk">{label}</span><span className="pv" style={{ color: val >= 0 ? 'var(--green)' : 'var(--red)' }}>{val >= 0 ? '+' : ''}{val.toFixed(1)}%</span></span>
  )
  // Suppress windows whose baseline is dust or that span the account's initial
  // funding (>20× growth) — "+1859057.1%" carries no information.
  const guards = { minBase: 1, maxRatio: 20 }
  const fine = recent.data && recent.data.data.length > 1 && recent.data.dates.length === recent.data.data.length ? recent.data : null
  const short = WINDOWS_24H_7D_30D_12M.filter(w => w.days <= 7)
  const fromFine = fine ? performancePoints(fine.data, fine.dates, short, guards) : []
  const perfItems: PerformancePoint[] = WINDOWS_24H_7D_30D_12M.flatMap(w => {
    const p = (w.days <= 7 && fine ? fromFine : performancePoints(series, dates, [w], guards)).find(x => x.label === w.label)
    return p ? [p] : []
  })
  // The second curve renders only when it covers the same points as the total; a
  // mismatched length means the two came from different reconstructions, and the
  // comparison a reader would draw from them would be wrong.
  const overlay = exHdxSeries && exHdxSeries.length === series.length
    ? { data: exHdxSeries, label: 'Ex-HDX', color: 'var(--sky)' }
    : undefined
  // The total keeps its own green/red directional tint and its area fill — the
  // ex-HDX curve is an addition to that chart, not a restyling of it. The legend
  // swatch therefore reads the direction off the FULL series, which is the state
  // the legend is read in; a zoom retints the line by its own slice, exactly as it
  // always has on the single-curve chart.
  const totalUp = series[series.length - 1] >= series[0]
  return (
    <>
      <h2 className="sec-title">{title}</h2>
      <div className="pf-card">
        <div className="pf-head pf-head-volume"><div className="pf-now"><Usd v={netUsd} /></div>{perfItems.length > 0 && <div className="perf-row">{perfItems.map(p => perf(p.label, p.value))}</div>}</div>
        {/* Legend only with two curves: it names them and carries the ex-HDX figure
            beside the headline, so the lower line has a number the reader can
            attach to it without hovering. */}
        {overlay && (
          <div className="pf-legend">
            <span className="pf-key"><i className="pf-swatch" style={{ background: totalUp ? 'var(--green)' : 'var(--red)' }} />Total</span>
            <span className="pf-key"><i className="pf-swatch" style={{ background: 'var(--sky)' }} />Ex-HDX{exHdxNetUsd != null && <span className="pf-key-val"><Usd v={exHdxNetUsd} /></span>}</span>
          </div>
        )}
        <AreaChart data={series} h={180} dates={dates} markers={markers} refine={refine} zoomKey="zv" label="Total" overlay={overlay} />
      </div>
    </>
  )
}

// The trading volume behind the header's "Trading" figure, per bucket of the value
// chart's grid: bars (a flow, not a level) drawn and hovered like the Value chart —
// no axes, a date and a value on hover — sharing its zoom (`zv`) and refining through
// the volume window route. Headline: the total, which IS the header's figure; the
// strip beside it the totals of the Value strip's windows, 24H / 7D / 30D / 12M.
// Absent for a scope that never traded (`tradingVolumeUsd` 0 or missing). The bars
// wear the neutral ink of /activity's unfiltered daily bars: a flow of everything
// the scope traded, not one category of it.
const VOLUME_COLOR = UNFILTERED_COLOR
export function VolumeSection({ scope, tradingVolumeUsd }: {
  scope: VolumeScope
  tradingVolumeUsd?: number
}) {
  const traded = (tradingVolumeUsd ?? 0) > 0
  const q = useVolumeHistory(scope, traded)
  // A payload without a bucket array is no volume history at all: drawn as none.
  const h = q.data && Array.isArray(q.data.buckets) ? q.data : undefined
  const data = useMemo(() => (h ? h.buckets.map(b => b.volumeUsd) : []), [h])
  const dates = useMemo(() => (h ? h.buckets.map(b => b.ts) : []), [h])
  if (!traded) return null
  if (!h) {
    return q.isLoading || q.isFetching ? (
      <>
        <h2 className="sec-title">Volume</h2>
        <ChartCardSkeleton metrics={4} />
      </>
    ) : null
  }
  if (!h.buckets.length || !(h.totals?.all > 0)) return null
  // The zoom addresses time; the window route takes a block range. The bars' own
  // (end time, end block) pairs widen a time window outward to whole buckets, and
  // the first bar opens at block 0 so a window from the start keeps its flow.
  const edges = [h.buckets[0].ts, ...h.buckets.map(b => b.endTs)]
  const blocks = [0, ...h.buckets.map(b => b.blockHeight)]
  const refine = async (fromSec: number, toSec: number): Promise<RefinedSeries | null> => {
    const range = blockRangeForWindow(edges, blocks, fromSec, toSec)
    if (!range) return null
    const w = await api.volumeHistory(scope, range)
    if (w.buckets.length < 2) return null
    return { data: w.buckets.map(b => b.volumeUsd), dates: w.buckets.map(b => b.ts) }
  }
  const perf = (label: string, v: number) => (
    <span key={label} className="perf"><span className="pk">{label}</span><span className="pv"><Usd v={v} /></span></span>
  )
  const lag = h.asOfBlock != null ? `Trades through block ${F.int(h.asOfBlock)}; the newest can trail the chain head by up to one indexing cycle.` : undefined
  return (
    <>
      <h2 className="sec-title">Volume</h2>
      <div className="pf-card">
        <div className="pf-head pf-head-volume">
          <div className="pf-now" title={lag}><Usd v={h.totals.all} /></div>
          <div className="perf-row">
            {perf('24H', h.totals.d1)}
            {perf('7D', h.totals.d7)}
            {perf('30D', h.totals.d30)}
            {perf('12M', h.totals.d365)}
          </div>
        </div>
        <AreaChart bars data={data} dates={dates} h={180} floor={0} color={VOLUME_COLOR} zoomKey="zv" refine={refine} />
      </div>
    </>
  )
}


// A strategy custody account's market (the Juicer vault's Main, its loop) is shown but
// in no value — its share token's holders carry it — so its debt nets nothing either.
export function moneyMarketDebtUsd(markets: MoneyMarketPosition[]): number {
  return markets.reduce((total, market) => total + (market.custody ? 0 : Number(market.totalDebtBase) / 1e8), 0)
}

// What the three position tabs hold right now, plus whether the holder has
// history worth a tab of its own when nothing is open (positions-presence).
// Orders counts active DCAs + resting limit orders, Liquidity the LP position
// rows, Borrow one per (account × market) area — each badge counts what its
// tab lists first.
export interface PositionTabCounts {
  orders: number
  liquidity: number
  borrow: number
  /** Strategy positions (Juicer vaults, Brazilian Invoice Loans, bonds) and open withdrawal/redemption requests — the Strategies tab. */
  strategies?: number
  /** The Strategies read is pending or unavailable: a deep link keeps the tab (it says so) rather than losing it. */
  strategiesUnsettled?: boolean
  presence?: PositionsPresence | null
  /**
   * positions-presence is still loading: the position tab a `?view=` names is
   * kept (without a badge) until it answers, so a deep link does not fall back to
   * Overview and then jump once presence lands.
   */
  presenceLoading?: boolean
  /** The `?view=` the page was asked for. */
  requestedView?: string
}

export function profileTabs(
  balanceCount: number,
  positions: PositionTabCounts,
  // The activity list's own total. `activity.complete === false` means it counts
  // only the newest rows of a longer feed, which the badge marks with a `+` rather
  // than passing off as the account's whole history.
  activity?: ListCount,
  votesCount?: number,
  hasContract?: boolean,
  // Raw extrinsic/event counts for the flattened first-level tabs.
  extrinsicsCount?: number,
  eventsCount?: number,
  // Header-stat revenue total; the Protocol Revenue tab exists exactly when
  // the stat does, so the two can never disagree about whether there is any.
  revenueUsd?: number,
  // User Revenue (net, all time; null = not yet published, or not a user
  // account): the User Revenue tab exists exactly when its stat does — any
  // published figure, $0 included (the directory's rule).
  userRevenueUsd?: number | null,
  // Governance without a vote of its own on record: a conviction lock, a proxy it can
  // vote through, or forum activity — the tab shows, without a count.
  hasGovernance = false,
): DetailTab[] {
  const p = positions.presence
  // A tab with nothing open still shows when its history exists; its badge then
  // stays off rather than reading "0".
  const positionTab = (key: string, label: string, count: number, hasHistory: boolean): DetailTab[] =>
    count > 0 ? [{ key, label, count }]
      : hasHistory || (positions.presenceLoading && positions.requestedView === key) ? [{ key, label }] : []
  return [
    { key: 'overview', label: 'Overview' },
    { key: 'balances', label: 'Balances', count: balanceCount },
    ...positionTab('orders', 'Orders', positions.orders, (p?.orderHistory ?? 0) > 0),
    ...positionTab('liquidity', 'Liquidity', positions.liquidity, !!p?.liquidityHistory),
    ...positionTab('borrow', 'Borrow', positions.borrow, !!p?.moneyMarketHistory),
    ...positionTab('strategies', 'Strategies', positions.strategies ?? 0, !!positions.strategiesUnsettled && positions.requestedView === 'strategies'),
    ...(hasContract ? [{ key: 'contract', label: 'Contract' }] : []),
    { key: 'activity', label: 'Activity', ...(activity?.total == null ? {} : { count: activity.total, countAtLeast: !activity.complete }) },
    // Extrinsics and Events are first-level tabs, not sub-tabs of Activity: all
    // three are ways of listing what the account did, and burying two of them
    // one level down made them invisible.
    { key: 'extrinsics', label: 'Extrinsics', ...(extrinsicsCount == null ? {} : { count: extrinsicsCount }) },
    { key: 'events', label: 'Events', ...(eventsCount == null ? {} : { count: eventsCount }) },
    // Governance (an account's votes, locks, proxies and forum activity; a tag's the
    // same summed over its members — each with the vote history) replaced the Votes
    // tab; it shows wherever a vote was cast, or when it is asked for.
    ...(votesCount && votesCount > 0 ? [{ key: 'governance', label: 'Governance', count: votesCount }]
      : hasGovernance || positions.requestedView === 'governance' || positions.requestedView === 'votes' ? [{ key: 'governance', label: 'Governance' }] : []),
    ...(revenueUsd && revenueUsd > 0 ? [{ key: 'revenue', label: 'Protocol Revenue' }] : []),
    ...(userRevenueUsd != null ? [{ key: 'user-revenue', label: 'User Revenue' }] : []),
  ]
}

// The tab a `?view=` asks for, among the tabs the page actually has. The old
// Positions tab split into Orders · Liquidity · Borrow, so a `positions` link
// lands on the first of those the holder has — Borrow first, since the money
// market card is what Positions used to lead with.
export function resolveProfileView(view: string, tabs: DetailTab[]): string {
  const has = (key: string) => tabs.some(t => t.key === key)
  if (view === 'positions') return ['borrow', 'liquidity', 'orders'].find(has) ?? 'overview'
  // The Votes tab became Governance; an old ?view=votes link lands there.
  if (view === 'votes') return has('governance') ? 'governance' : 'overview'
  return has(view) ? view : 'overview'
}

// The Value stat is portfolio MINUS money-market debt on every surface that shows
// it, so a borrower's headline figure is netted against a loan the balance list
// never holds — and goes negative once the debt outgrows the wallet. This is the
// row that names that subtraction: what the primary market lent and borrowed,
// then each supplemental market (GIGAHDX, BIL, …) carrying debt of its own. The
// markets are isolated, so each is named separately rather than blended into one
// figure that would hide which one is levered. Returns null when nothing is
// borrowed, so the caller renders no row at all rather than an empty one.
function moneyMarketValueBreakdown(markets: MoneyMarketPosition[]): ReactNode {
  const primary = markets.find(p => p.role === 'primary') ?? markets.find(p => p.marketKey === 'core')
  const primarySupplyUsd = Number(primary?.totalSuppliedBase ?? primary?.totalCollateralBase ?? 0) / 1e8
  const primaryDebtUsd = Number(primary?.totalDebtBase ?? 0) / 1e8
  const supplementalDebts = markets
    .filter(p => p !== primary && Number(p.totalDebtBase) > 0)
    .map(p => ({ key: p.marketKey, label: p.market, usd: Number(p.totalDebtBase) / 1e8 }))
  if (primaryDebtUsd <= 0 && !supplementalDebts.length) return null
  return (
    <div className="hint">
      {primaryDebtUsd > 0 && <>primary <Usd v={primarySupplyUsd} /> lent · −<Usd v={primaryDebtUsd} /> borrowed</>}
      {supplementalDebts.map((m, i) => <span key={m.key}>{(primaryDebtUsd > 0 || i > 0) && <span aria-hidden="true"> · </span>}<span className="mm-secondary-debt">{m.label} debt −<Usd v={m.usd} /></span></span>)}
    </div>
  )
}

const MM_REWARDS_TITLE = 'What claiming every lending incentive now would pay (the money market\'s own getAllUserRewards), at current prices. Included in Value; rewards whose asset has no price are not.'
const MM_BELOW_ED_TITLE = ' Some amounts are below the reward asset\'s existential deposit: a claim including them reverts until the account holds at least that much of the asset. Still owed.'

const FARM_REWARDS_TITLE = 'What claiming every farm entry now would pay (loyalty multiplier applied, already-claimed rewards subtracted), at current prices. Included in Value; rewards whose asset has no price are not.'
const BELOW_ED_TITLE = ' Some amounts are below the reward asset\'s existential deposit while the account holds less than that of the asset: a claim now would pay them to the treasury (a withdraw forfeits them the same way), so they are not counted.'
// Non-zero rewards whose asset has no price: they are in no USD sum.
const unpricedCount = (entries: { amount: string; valueUsd: number | null }[]): number =>
  entries.filter(e => e.amount !== '0' && e.valueUsd == null).length
// Non-zero farm rewards a claim would not pay the account (below ED, owner holding less).
const unpayableCount = (entries: { amount: string; payable?: boolean }[]): number =>
  entries.filter(e => e.amount !== '0' && e.payable === false).length

const UNCOUNTED_TITLE = 'A balance the value leaves out on purpose. The Omnipool prices H2O off the assets it pools, so its own hub reserve valued at that price would restate the pooled assets Value already counts. Shown as a balance, counted in no value.'

export function ProfileStats({ tradingVolumeUsd, liquidationVolumeUsd, revenueUsd, userRevenueUsd, valueUsd, exHdxValueUsd, moneyMarket, farmRewards, moneyMarketRewards, balances }: {
  tradingVolumeUsd?: number | null
  liquidationVolumeUsd?: number | null
  // Protocol revenue earned from this account (fees paid, penalties, interest).
  revenueUsd?: number | null
  // User Revenue: what the account EARNED, net (signed). null / absent = not
  // yet published, and then no tile — never a $0 standing in for it.
  userRevenueUsd?: number | null
  valueUsd: number
  // `valueUsd` with HDX and HDX LP taken out. Shipped only for holders whose own
  // token dominates the balance sheet (the Treasury), so — like revenueUsd — the
  // tile exists exactly when the figure does. Rendered even at/above `valueUsd`
  // (an account with no HDX) rather than hidden on a threshold: on a surface that
  // advertises the split, a missing tile reads as missing data.
  exHdxValueUsd?: number | null
  // The positions `valueUsd` was already netted against. Owned by this component
  // rather than each page, so the account and tag surfaces cannot drift into
  // explaining the same subtraction differently — or, as the account page did,
  // not at all.
  moneyMarket?: MoneyMarketPosition[]
  // Unclaimed farm rewards: already inside `valueUsd`; stated as its share.
  farmRewards?: FarmRewardsSummary | null
  // Claimable lending incentives: the same — inside `valueUsd`, stated as its share.
  moneyMarketRewards?: MoneyMarketRewardsSummary | null
  // The balance rows `valueUsd` was summed from: a row with an `uncounted` slice
  // (the Omnipool's own H2O reserve) is named beside the Value the way the
  // rewards are — so a reader of the figure learns what it leaves out without
  // opening the Balances tab.
  balances?: AddressBalance[]
}) {
  const trading = tradingVolumeUsd ?? 0
  const liquidation = liquidationVolumeUsd ?? 0
  const revenue = revenueUsd ?? 0
  const valueHint = moneyMarket?.length ? moneyMarketValueBreakdown(moneyMarket) : null
  const uncounted = (balances ?? []).filter((b): b is AddressBalance & { uncounted: NonNullable<AddressBalance['uncounted']> } => b.uncounted != null && b.uncounted.amount !== '0')
  const rewardsUnpriced = unpricedCount((farmRewards?.items ?? []).map(i => ({ amount: i.claimable, valueUsd: i.claimableUsd })))
  const rewardsUnpayable = unpayableCount((farmRewards?.items ?? []).map(i => ({ amount: i.claimable, payable: i.payable })))
  const incentivesUnpriced = unpricedCount((moneyMarketRewards?.items ?? []).map(i => ({ amount: i.claimable, valueUsd: i.claimableUsd })))
  const incentivesBelowEd = (moneyMarketRewards?.items ?? []).some(i => i.belowExistentialDeposit)
  return (
    <>
    <div className="acct-stats">
      {trading > 0 && <div className="acct-bal subtle">
        <div className="lab">Trading</div>
        <div className="amt"><Usd v={trading} /></div>
      </div>}
      {liquidation > 0 && <div className="acct-bal subtle">
        <div className="lab">Liquidation</div>
        <div className="amt"><Usd v={liquidation} /></div>
      </div>}
      {revenue > 0 && <div className="acct-bal subtle" title={PROTOCOL_REVENUE_HINT}>
        {/* The long form where the row has room; the narrow swap keeps the stat
            tiles on one line on phones. */}
        <div className="lab"><span className="lab-wide">{PROTOCOL_REVENUE}</span><span className="lab-narrow" title={PROTOCOL_REVENUE_HINT}>{PROTOCOL_REVENUE_SHORT}</span></div>
        <div className="amt"><Usd v={revenue} /></div>
      </div>}
      {userRevenueUsd != null && <div className="acct-bal subtle" title={USER_REVENUE_HINT}>
        <div className="lab"><span className="lab-wide">{USER_REVENUE}</span><span className="lab-narrow" title={USER_REVENUE_HINT}>{USER_REVENUE_SHORT}</span></div>
        <div className={`amt${userRevenueUsd < 0 ? ' ur-neg' : ''}`}><Usd v={userRevenueUsd} /></div>
      </div>}
      {exHdxValueUsd != null && <div className="acct-bal subtle">
        {/* Same wide/narrow pair as Protocol Revenue — "Ex-HDX value" where the row
            has room, "Ex-HDX" on phones, so the tiles stay on one line. */}
        <div className="lab"><span className="lab-wide">Ex-HDX value</span><span className="lab-narrow">Ex-HDX</span></div>
        <div className="amt"><Usd v={exHdxValueUsd} /></div>
      </div>}
      <div className="acct-bal">
        <div className="lab">Value</div>
        <div className="amt"><Usd v={valueUsd} /></div>
      </div>
    </div>
    {/* The money-market breakdown rides on its own full-width row below the
        stats, so it can run left under trading/liquidation instead of
        wrapping inside the value's narrow column. */}
    {valueHint && <div className="acct-stats-hint">{valueHint}</div>}
    {uncounted.length > 0 && <div className="acct-stats-hint">
      <div className="hint" title={UNCOUNTED_TITLE}>Excl. {uncounted.map((b, i) => <span key={b.asset.assetId}>{i > 0 && ', '}{F.amount(b.uncounted.amount, b.asset.decimals)} {b.asset.symbol}</span>)} — {UNCOUNTED_REASON[uncounted[0].uncounted.reason]}; shown as a balance, not counted</div>
    </div>}
    {farmRewards && (farmRewards.totalUsd > 0 || rewardsUnpriced > 0 || rewardsUnpayable > 0) && <div className="acct-stats-hint">
      <div className="hint" title={`${FARM_REWARDS_TITLE}${rewardsUnpayable > 0 ? BELOW_ED_TITLE : ''} As of block ${F.int(farmRewards.asOfBlock)}.`}>Incl. <Usd v={farmRewards.totalUsd} /> unclaimed farm rewards{rewardsUnpriced > 0 ? ` (+ ${rewardsUnpriced} unpriced, not included)` : ''}{rewardsUnpayable > 0 ? ` (+ ${rewardsUnpayable} unpayable, not included)` : ''}</div>
    </div>}
    {moneyMarketRewards && (moneyMarketRewards.totalUsd > 0 || incentivesUnpriced > 0) && <div className="acct-stats-hint">
      <div className="hint" title={`${MM_REWARDS_TITLE}${incentivesBelowEd ? MM_BELOW_ED_TITLE : ''} As of block ${F.int(moneyMarketRewards.asOfBlock)}.`}>Incl. <Usd v={moneyMarketRewards.totalUsd} /> unclaimed lending incentives{incentivesUnpriced > 0 ? ` (+ ${incentivesUnpriced} unpriced, not included)` : ''}</div>
    </div>}
  </>
  )
}

// What a section of orders adds up to, in the units its columns already speak.
// Every figure folds only what a row displays: the per-day rate is each order's
// per-trade value at its own cadence, the budget is each row's dollar figure
// (funding balance for open-ended), and "left" scales a budget by the raw
// remaining/total ratio — an unknown remainder counts as fully left rather than
// silently spent. Rows with no price stay out of the sums instead of anchoring
// them at $0; `pricedOrders` says how many rows the money figures actually fold.
//
// Rates are NEXT-24H realistic, not instantaneous — the same cap the /hdx
// dashboard applies: each order contributes at most the trades it can still pay
// for (dcaRunway), so a 30-second whale minutes from exhausting its budget
// cannot inflate the daily figure by orders of magnitude.
export interface DcaAggregates {
  orders: number
  pricedOrders: number
  perDayUsd: number        // ≈ combined spend/buy rate, capped by what each order can still fund
  tradesPerDay: number     // combined execution rate (all orders, priced or not), same cap
  budgetUsd: number        // Σ budget (open-ended: spent so far + its share of the funding balance) in dollars
  leftUsd: number          // Σ still to spend, same basis
  trades: number           // Σ executions done
  nextBlock: number | null // the soonest planned execution across the orders
}
export function dcaAggregates(dcas: ActiveDca[], blockSec?: number): DcaAggregates {
  const agg: DcaAggregates = { orders: dcas.length, pricedOrders: 0, perDayUsd: 0, tradesPerDay: 0, budgetUsd: 0, leftUsd: 0, trades: 0, nextBlock: null }
  for (const d of dcas) {
    const cadence = dcaCadence(d.periodSeconds, d.period, blockSec)
    if (cadence.seconds > 0) {
      const runway = dcaRunway({
        direction: d.direction, amountPer: d.amountPerTrade, totalAmount: d.totalAmount,
        filledAmount: d.filledAmount, executionsDone: d.executionsDone,
        periodSeconds: cadence.seconds, fundingBalance: d.fundingShare ?? d.fundingBalance,
      })
      // No runway (a Buy that has never executed, an unreadable owner) leaves
      // the order uncapped — the rate is ≈ either way.
      const perDay = Math.min(86400 / cadence.seconds, runway?.trades ?? Infinity)
      agg.tradesPerDay += perDay
      if (d.valueUsd != null) agg.perDayUsd += d.valueUsd * perDay
    }
    const openEnded = d.totalAmount === '0'
    // An open-ended order counts its SHARE of the wallet, so orders sharing one
    // balance sum to it once; the whole balance only where the split is unknowable.
    const budget = openEnded ? (d.fundingShareUsd ?? d.fundingUsd) : d.budgetUsd
    if (budget != null) {
      agg.pricedOrders += 1
      if (openEnded) {
        // An open-ended order's visible dollar figure IS what is left; what it has
        // already spent, at the same price, makes it a plan the Filled share can be
        // read against — otherwise the combined row said ~0% filled beside orders
        // that are a seventh of the way through. Display-only, so Number() is fine.
        const leftRaw = Number(d.fundingShare ?? d.fundingBalance ?? 0)
        const spent = leftRaw > 0 ? Number(d.filledAmount) * (budget / leftRaw) : 0
        agg.budgetUsd += budget + (Number.isFinite(spent) ? spent : 0)
        agg.leftUsd += budget
      } else {
        agg.budgetUsd += budget
        // A budgeted order keeps the fraction its raw remainder says.
        const total = Number(d.totalAmount)
        const ratio = d.remainingAmount != null && total > 0 ? Math.min(1, Math.max(0, Number(d.remainingAmount) / total)) : 1
        agg.leftUsd += budget * ratio
      }
    }
    agg.trades += d.executionsDone
    if (d.nextExecutionBlock != null) agg.nextBlock = agg.nextBlock == null ? d.nextExecutionBlock : Math.min(agg.nextBlock, d.nextExecutionBlock)
  }
  return agg
}

// The aggregate first row of an asset's DCA section: the orders below it summed
// into the same columns — combined rate under Per trade, total money under
// Budget, overall share spent under Filled, the section's own pulse under Every
// and Next trade. Everything here is approximate by construction (measured
// cadences, current prices, projected open-ended budgets), so the money and
// share figures carry the ≈/~ the per-row cells reserve for estimates.
function DcaTotalsRow({ dcas, showOwner, headBlock, headTime, now, blockSec }: {
  dcas: ActiveDca[]; showOwner?: boolean; headBlock: number; headTime?: string; now: number; blockSec?: number
}) {
  const agg = dcaAggregates(dcas, blockSec)
  const spentShare = agg.budgetUsd > 0 ? Math.max(0, Math.min(100, (1 - agg.leftUsd / agg.budgetUsd) * 100)) : null
  const unpriced = agg.orders - agg.pricedOrders
  return (
    <tr className="dca-total">
      <td data-label="Orders" colSpan={showOwner ? 2 : 1}>
        <span className="muted">All {F.int(agg.orders)} orders combined</span>
        {unpriced > 0 && <span className="dca-sub mono muted" title="Orders in an asset with no price feed — in the counts and timing here, but not in the dollar figures">{F.int(unpriced)} unpriced</span>}
      </td>
      <td data-label="Rate" className="r">
        {agg.perDayUsd > 0 ? <><span className="mono">≈ <Usd v={agg.perDayUsd} /></span><span className="muted">/day</span></> : <Dash />}
        <span className="dca-sub mono muted">combined rate</span>
      </td>
      {/* Deliberately blank: these orders are limits on different pairs quoted in
          different assets, so there is no total of them to state. */}
      <td data-label="Limit" className="r"><Dash /></td>
      <td data-label="Budget" className="r">
        {agg.pricedOrders > 0 ? <>
          <span className="mono">≈ <Usd v={agg.budgetUsd} /></span>
          <span className="dca-sub mono muted"><Usd v={agg.leftUsd} /> left</span>
        </> : <Dash />}
      </td>
      <td data-label="Filled" className="r">
        {spentShare != null && <span className="mono">~{Math.round(spentShare)}%</span>}
        <span className="dca-sub mono muted">{F.int(agg.trades)} {agg.trades === 1 ? 'trade' : 'trades'}</span>
      </td>
      <td data-label="Every" className="r mono" title="One trade lands roughly this often across all these orders together">
        {agg.tradesPerDay > 0 ? <>~{fmtDuration(86400 / agg.tradesPerDay)}<span className="dca-sub mono muted">between trades</span></> : <Dash />}
      </td>
      <td data-label="Next trade" className="r mono">
        <DcaNextExec nextBlock={agg.nextBlock} headBlock={headBlock} headTime={headTime} now={now} blockSec={blockSec} />
        {agg.nextBlock != null && <span className="dca-sub mono muted">soonest</span>}
      </td>
      <td data-label="Runs out" className="r"><Dash /></td>
    </tr>
  )
}

// An active order answers, in this order: what it trades, how much per trade and
// in total (with today's dollar value under each), how far along it is, how often
// it fires, when that is next, and when the budget runs out. Cadence and timing
// are durations; the blocks that produce them ride underneath in the quiet type.
//
// The account and tag pages use the defaults; the asset page names each section
// itself (`title`), shows whose order each row is (`showOwner` — the page isn't
// the owner there), keeps an empty section visible (`emptyText`) so a reader
// sent to "sells" can see there are none rather than wonder where the table
// went, and leads with the aggregate of the whole section (`totals`).
// A DCA order's price ceiling, one axis for every kind and direction: the most it
// pays for a unit of what it buys. The exact 12 dp figure and the order's own term
// (a Sell's floor on what it receives, a Buy's cap on what it pays) ride in the
// title, since the cell shows the rough scale like every other number here.
function DcaLimitCell({ dca }: { dca: ActiveDca }) {
  const { limit, assetIn, assetOut } = dca
  if (!limit || !Number.isFinite(Number(limit.price))) {
    return <span className="muted" title="No absolute limit — this order relies on its slippage tolerance against the oracle price">—</span>
  }
  // The order's own term, scaled — a tooltip that stated raw integer units would
  // be a number nobody can compare to the amounts in the row beside it.
  const binding = limitBinding(limit.marketRatio)
  const bound = limit.asset === 'out'
    ? `at least ${F.exact(limit.amount, assetOut.decimals)} ${assetOut.symbol} per trade`
    : `at most ${F.exact(limit.amount, assetIn.decimals)} ${assetIn.symbol} per trade`
  return (
    <span title={`Pays at most ${limit.price} ${assetIn.symbol} per ${assetOut.symbol} — the order asks for ${bound}`}>
      ≤ <Num v={Number(limit.price)} /> <span className="muted">{assetIn.symbol}</span>
      <span className="dca-sub mono muted">per {assetOut.symbol}
        {binding && <span className={`limit-flag limit-flag-${binding.kind}`} title={binding.title}>{binding.label}</span>}
      </span>
    </span>
  )
}

export function ActiveDcaTable({ dcas, headBlock, headTime, now, blockSec, title, showOwner, emptyText, totals }: {
  dcas: ActiveDca[]; headBlock: number; headTime?: string; now: number; blockSec?: number
  title?: ReactNode; showOwner?: boolean; emptyText?: ReactNode; totals?: boolean
}) {
  if (!dcas.length && !emptyText) return null
  return (
    <>
      <h2 className="sec-title">{title ?? <>Active DCA orders · {dcas.length}</>}</h2>
      {/* The owner variant is the asset page's, where a Buys and a Sells table
          stack: fixed shared column widths keep the pair's columns on the same
          vertical lines (see .dca-tbl-aligned). */}
      <div className="panel"><table className={'tbl dca-tbl' + (showOwner ? ' dca-tbl-aligned' : '')}>
        <thead><tr>
          {/* Short headers carry their long form on hover, so the owner variant's
              nine columns fit a 1200px window without the panel scrolling. */}
          {showOwner && <th>Owner</th>}
          <th title="Selling → Buying">Sell → Buy</th>
          <th className="r" title="Amount per trade, with today’s dollar value">Per trade</th>
          <th className="r" title="Price limit — the most the order pays per unit of what it buys">Limit</th>
          <th className="r" title="Total budget, and what is left of it">Budget</th>
          <th className="r" title="Share of the budget spent, and trades so far">Filled</th>
          <th className="r" title="Time between trades">Every</th>
          <th className="r" title="Next trade — countdown and block">Next</th>
          <th className="r" title="Runs out — when the budget or funding balance is spent">Runs out</th>
        </tr></thead>
        <tbody>
          {/* A sum of one order would just repeat the order. */}
          {totals && dcas.length > 1 && <DcaTotalsRow dcas={dcas} showOwner={showOwner} headBlock={headBlock} headTime={headTime} now={now} blockSec={blockSec} />}
          {!dcas.length ? <EmptyRow cols={showOwner ? 9 : 8}>{emptyText}</EmptyRow> : dcas.map(d => {
            // Buy orders specify the output per trade ("buy 80 USDC"); sell orders the input.
            const isBuy = d.direction === 'Buy'
            const perAsset = isBuy ? d.assetOut : d.assetIn
            const openEnded = d.totalAmount === '0'
            // What the order still has to spend, in dollars: a budgeted one's
            // unspent share of its budget, an open-ended one's whole funding
            // balance (which is all it has left by definition). An asset with no
            // price feed keeps the figure in the sold asset rather than losing it.
            // Several open-ended orders selling one asset from one wallet share it, so
            // each states its own projected slice (fundingShare), never the whole balance.
            const funding = d.fundingShare ?? d.fundingBalance
            const leftUsd = openEnded ? (d.fundingShareUsd ?? d.fundingUsd) : dcaLeftUsd(d.totalAmount, d.filledAmount, d.budgetUsd)
            const leftRaw = openEnded ? funding : dcaAmountLeft(d.totalAmount, d.filledAmount)
            const left = leftUsd != null ? <Usd v={leftUsd} />
              : leftRaw != null ? <><Amt raw={leftRaw} dec={d.assetIn.decimals} /> {d.assetIn.symbol}</>
                : null
            // Open-ended orders have no budget to be a fraction of: their share and
            // their end come from the balance still funding them (see dcaProgress).
            const { pct, projected } = dcaProgress(d.totalAmount, d.filledAmount, funding)
            const timing = d.nextExecutionBlock != null && headBlock
              ? estimateBlockCountdown(d.nextExecutionBlock, headBlock, headTime, now, blockSeconds(blockSec))
              : null
            // Measured from this order's own trades where it has them, so an order
            // that outlived a block-time change reads at the pace it runs now.
            const cadence = dcaCadence(d.periodSeconds, d.period, blockSec)
            const runway = dcaRunway({
              direction: d.direction, amountPer: d.amountPerTrade, totalAmount: d.totalAmount,
              filledAmount: d.filledAmount, executionsDone: d.executionsDone,
              periodSeconds: cadence.seconds, secondsToNext: timing?.secondsUntil ?? null,
              fundingBalance: funding,
            })
            const sharedPool = openEnded && d.fundingPool && d.fundingPool.orders > 1 ? d.fundingPool : null
            return (
              // A DCA intent and a pallet-DCA schedule are the same order to a
              // reader, so they share this table — but not an id space (schedule
              // 76 and intent #76 both exist), so the key and the link come from
              // whichever identity the row actually has.
              <tr key={d.intentId ?? `dca-${d.id}`}
                {...rowNav(d.intentId ? paths.intent(d.intentId) : paths.dcaSchedule(d.id))}
                {...(d.intentId ? { 'data-intent-order': d.intentId } : { 'data-dca-schedule': d.id })}>
                {showOwner && <td data-label="Owner">{d.who ? <AddrPill account={d.who} noCopy /> : <Dash />}</td>}
                <td data-label="Selling → Buying">
                  <span className="asset-flow">
                    <span className="trade-leg"><AssetIcon assetId={d.assetIn.assetId} iconAssetId={d.assetIn.iconAssetId} iconAssetIds={d.assetIn.iconAssetIds} symbol={d.assetIn.symbol} size={20} parachainId={d.assetIn.parachainId} origin={d.assetIn.origin} /> <span className="mono">{d.assetIn.symbol}</span></span>
                    {' → '}
                    <span className="trade-leg"><AssetIcon assetId={d.assetOut.assetId} iconAssetId={d.assetOut.iconAssetId} iconAssetIds={d.assetOut.iconAssetIds} symbol={d.assetOut.symbol} size={20} parachainId={d.assetOut.parachainId} origin={d.assetOut.origin} /> <span className="mono">{d.assetOut.symbol}</span></span>
                    {d.intentId && <span className="dca-kind" title={`ICE DCA intent #${d.id} — runtime 443’s DCA, filled by a solver rather than by the DCA pallet`}>intent</span>}
                  </span>
                </td>
                <td data-label="Per trade" className="r">
                  <AssetAmount asset={perAsset} raw={d.amountPerTrade} />{isBuy ? <span className="muted"> bought</span> : null}
                  {d.valueUsd != null && <span className="dca-sub mono muted"><Usd v={d.valueUsd} /></span>}
                </td>
                {/* The most it will pay for what it buys. A Sell order floors what
                    it receives and a Buy order caps what it pays; those read as
                    opposite terms but bound the same thing, so both are quoted as
                    a ceiling on the price and the order's own term sits under it.
                    An order with no absolute bound rides on slippage against the
                    oracle alone — that is a dash, not a limit of zero. */}
                <td data-label="Limit" className="r mono">
                  <DcaLimitCell dca={d} />
                </td>
                <td data-label="Budget" className="r">
                  {openEnded ? <>
                    <span className="mono muted">open-ended</span>
                    {left && <span className="dca-sub mono muted" title={sharedPool
                      ? `This order’s share of the owner’s ${d.assetIn.symbol} balance, which ${sharedPool.orders} open-ended orders spend together — split by how fast each spends it`
                      : 'Owner’s balance of the sold asset — what the order still has to spend'}>
                      {left} left
                    </span>}
                    {sharedPool && <span className="dca-sub mono muted dca-shared" title={`Shared with ${sharedPool.siblings.map(x => `${d.assetIn.symbol} → ${x.assetOut.symbol}`).join(', ')}`}>
                      shared · {F.int(sharedPool.orders)} orders
                    </span>}
                  </> : <>
                    <AssetAmount asset={d.assetIn} raw={d.totalAmount} />
                    {/* What the order started with and what is still ahead of it,
                        on one line under the budget — two amounts of the same money,
                        read left to right the way the schedule page states them.
                        Stacked, they read as two unrelated facts. */}
                    {(d.budgetUsd != null || left) && <span className="dca-sub mono muted">
                      {d.budgetUsd != null && <Usd v={d.budgetUsd} />}
                      {d.budgetUsd != null && left ? ' · ' : ''}
                      {left && <span title="Left of the budget — what this order still has to spend">{left} left</span>}
                    </span>}
                  </>}
                </td>
                <td data-label="Filled" className="r">
                  <span className="dca-filled">
                    <ProgressRing pct={pct} size={18} stroke={8} title={pct == null ? 'Open-ended order — no balance to project against'
                      : projected ? `${pct.toFixed(1)}% of what it has spent plus what the owner’s balance still funds`
                        : `${pct.toFixed(1)}% of the budget spent`} />
                    <span className="mono">{pct != null ? `${projected ? '~' : ''}${Math.round(pct)}%` : '—'}</span>
                    <span className="dca-sub mono muted">{F.int(d.executionsDone)} {d.executionsDone === 1 ? 'trade' : 'trades'}</span>
                  </span>
                </td>
                <td data-label="Every" className="r mono" title={cadence.measured
                  ? 'Measured from the gaps between this order\u2019s own trades'
                  : 'Estimated from the chain\u2019s current block time'}>{cadence.measured ? '' : '~'}{fmtDuration(cadence.seconds)}
                  <span className="dca-sub dca-blocks mono muted">{F.int(d.period)} blocks</span>
                </td>
                <td data-label="Next trade" className="r mono"><DcaNextExec nextBlock={d.nextExecutionBlock} headBlock={headBlock} headTime={headTime} now={now} blockSec={blockSec} /></td>
                <td data-label="Runs out" className="r mono">
                  {runway && runway.trades > 0
                    ? <span title={runway.funded
                      ? sharedPool
                        ? `Projected: the ${F.int(sharedPool.orders)} open-ended orders selling ${d.assetIn.symbol} from this wallet spend its balance together and run out together — a top-up extends it`
                        : 'Projected from the owner’s current balance of the sold asset — a top-up extends it'
                      : runway.estimated
                        ? 'Estimated from what this order has spent per trade so far — a Buy order fixes what it buys, not what it costs'
                        : 'At this order’s per-trade amount and cadence'}>
                      {runway.estimated ? '~' : ''}{fmtDuration(runway.seconds)}
                      <span className="dca-sub mono muted">{runway.estimated ? '~' : ''}{F.int(runway.trades)} to go</span>
                    </span>
                    : <span className="muted">—</span>}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table></div>
    </>
  )
}

// How far through a partially-filled limit order we are, by the sold leg: what
// the partials have taken as a share of what was placed. Integer strings can
// exceed Number's exact range, so the ratio is taken as a ratio of two floats —
// display-only, and never an amount.
export function limitOrderFilledPct(amountIn: string, filledIn: string): number | null {
  const placed = Number(amountIn), filled = Number(filledIn)
  if (!Number.isFinite(placed) || !Number.isFinite(filled) || placed <= 0) return null
  return Math.max(0, Math.min(100, (filled / placed) * 100))
}

// Resting limit orders — unfilled swap intents. A separate table from the DCA one
// on purpose: a limit order has no period, no per-trade amount and no budget, so
// it answers different questions — what it sells, what it wants for it, at what
// price, and how much of it is still standing.
//
// `showOwner` is the asset page's variant (the page isn't the owner there); the
// profile pages use the defaults.
export function LimitOrdersTable({ orders, now, title, showOwner, emptyText }: {
  orders: OpenLimitOrder[]; now: number; title?: ReactNode; showOwner?: boolean; emptyText?: ReactNode
}) {
  if (!orders.length && !emptyText) return null
  return (
    <>
      <h2 className="sec-title">{title ?? <>Open limit orders · {orders.length}</>}</h2>
      <div className="panel"><table className="tbl dca-tbl">
        <thead><tr>
          {showOwner && <th>Owner</th>}
          <th title="Selling → Buying">Sell → Buy</th>
          <th className="r" title="Selling — what is still resting, with today’s dollar value">Selling</th>
          <th className="r" title="For at least — the least it accepts for what is still resting">Min. out</th>
          <th className="r" title="Limit price — what one unit sold must fetch">Limit</th>
          <th className="r" title="Share of the order filled, and fills so far">Filled</th>
          <th className="r" title="When the order was placed">Placed</th>
        </tr></thead>
        <tbody>
          {!orders.length ? <EmptyRow cols={showOwner ? 7 : 6}>{emptyText}</EmptyRow> : orders.map(o => {
            const pct = limitOrderFilledPct(o.amountIn, o.filledIn)
            return (
              <tr key={o.intentId} {...rowNav(paths.intent(o.intentId))} data-intent-order={o.intentId}>
                {showOwner && <td data-label="Owner"><AddrPill account={o.who} noCopy /></td>}
                <td data-label="Selling → Buying">
                  <span className="asset-flow">
                    <span className="trade-leg"><AssetIcon assetId={o.assetIn.assetId} iconAssetId={o.assetIn.iconAssetId} iconAssetIds={o.assetIn.iconAssetIds} symbol={o.assetIn.symbol} size={20} parachainId={o.assetIn.parachainId} origin={o.assetIn.origin} /> <span className="mono">{o.assetIn.symbol}</span></span>
                    {' → '}
                    <span className="trade-leg"><AssetIcon assetId={o.assetOut.assetId} iconAssetId={o.assetOut.iconAssetId} iconAssetIds={o.assetOut.iconAssetIds} symbol={o.assetOut.symbol} size={20} parachainId={o.assetOut.parachainId} origin={o.assetOut.origin} /> <span className="mono">{o.assetOut.symbol}</span></span>
                    {!o.partial && <span className="dca-kind" title="All-or-nothing — the order only fills in full">all-or-none</span>}
                  </span>
                </td>
                {/* What is still resting, not what was placed: a partially filled
                    order's remainder is the position, and the placed size rides
                    underneath it so the two can be read together. */}
                <td data-label="Selling" className="r">
                  <AssetAmount asset={o.assetIn} raw={o.remainingIn} />
                  {o.valueUsd != null && <span className="dca-sub mono muted"><Usd v={o.valueUsd} /></span>}
                </td>
                <td data-label="For at least" className="r">
                  <AssetAmount asset={o.assetOut} raw={o.remainingOut} />
                </td>
                <td data-label="Limit price" className="r mono">
                  {o.limitPrice != null
                    ? <span title={`One ${o.assetIn.symbol} for ${o.limitPrice} ${o.assetOut.symbol}`}>
                      <Num v={o.limitPrice} digits={4} /> <span className="muted">{o.assetOut.symbol}</span>
                      <span className="dca-sub mono muted">per {o.assetIn.symbol}</span>
                    </span>
                    : <Dash />}
                </td>
                <td data-label="Filled" className="r">
                  <span className="dca-filled">
                    <ProgressRing pct={pct} size={18} stroke={8} title={pct == null ? 'Nothing filled yet' : `${pct.toFixed(1)}% of the order filled`} />
                    <span className="mono">{pct != null ? `${Math.round(pct)}%` : '—'}</span>
                    <span className="dca-sub mono muted">{F.int(o.fills)} {o.fills === 1 ? 'fill' : 'fills'}</span>
                  </span>
                </td>
                <td data-label="Placed" className="r mono">
                  <MomentLink at={{ blockHeight: o.placedBlock, extrinsicIndex: o.placedIndex, timestamp: o.timestamp }} now={now} />
                </td>
              </tr>
            )
          })}
        </tbody>
      </table></div>
    </>
  )
}

/* ============ proxy & multisig ============ */
// A proxy type names the activity it is allowed to perform, so it takes that
// activity's colour. Any is the exception: it authorises everything, which is
// the dangerous one, so it keeps red.
const PROXY_TYPE_COLORS: Record<string, string> = {
  Any: 'var(--red)', CancelProxy: 'var(--text-low)', Governance: CAT.vote,
  Transfer: CAT.transfer, Liquidity: CAT.liquidity, LiquidityMining: CAT.liquidityCreate,
}
function ProxyTypeBadge({ type }: { type: string }) {
  const col = PROXY_TYPE_COLORS[type] ?? 'var(--text-medium)'
  return <span className="pill-badge" title={`Proxy type: ${type}`} style={{ color: col, background: `color-mix(in srgb, ${col} 14%, transparent)` }}>{type}</span>
}
// Delay in blocks rendered with its rough wall-clock equivalent, converted at
// the chain's measured pace (`blockSec`) — the pallet counts the announcement
// delay in blocks, and what that is worth in minutes changes with block time.
function proxyDelay(delay: number, blockSec?: number): string | null {
  if (delay <= 0) return null
  const s = blockSpanSeconds(delay, blockSec)
  const human = s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`
  return `${F.int(delay)} blocks (~${human})`
}
function ProxyRelationRow({ rel, blockSec }: { rel: ProxyRelation; blockSec?: number }) {
  const delay = proxyDelay(rel.delay, blockSec)
  return (
    <span className="proxy-rel">
      <AddrPill account={rel.account} />
      <ProxyTypeBadge type={rel.proxyType} />
      {delay && <span className="muted mono" style={{ fontSize: 11 }} title="Announcement delay before the proxy call executes">delay {delay}</span>}
    </span>
  )
}

// A clone implementation can serve thousands of proxies: the card names the first
// few and counts the rest.
const IMPLEMENTATION_OF_SHOWN = 12
function MoreCount({ total }: { total: number }) {
  return total > IMPLEMENTATION_OF_SHOWN ? <span className="muted mono" style={{ fontSize: 11 }}>+{F.int(total - IMPLEMENTATION_OF_SHOWN)} more</span> : null
}

// Deployed-contract card for the Overview tab: creation provenance with honest
// labels (a factory child is "created" only when its creating extrinsic is known,
// otherwise "first seen"; missing evidence stays "Unknown"), verification status,
// and the on-chain code identity.
export function ContractSection({ contract, now }: { contract?: ContractInfo | null; now: number }) {
  if (!contract) return null
  const c = contract.creation
  const neutralBadge = { color: 'var(--neutral)', background: 'color-mix(in srgb, var(--neutral) 14%, transparent)' } as const
  return (
    <div className="id-card">
      <div className="id-card-head">Contract</div>
      <div className="dl">
        {c.method === 'create' && (
          <>
            {c.deployer && (
              <>
                <div className="dt" title="The account whose CREATE transaction deployed this contract">Creator</div>
                <div className="dd proxy-dd">
                  <AddrPill account={c.deployer} />
                  {c.deployerWhitelisted && <span className="pill-badge" style={neutralBadge} title="In the EVMAccounts.ContractDeployer whitelist — advisory provenance only, the whitelist does not gate execution">whitelisted deployer</span>}
                </div>
              </>
            )}
            {c.timestamp && c.blockHeight != null && (
              <>
                <div className="dt">Created</div>
                <div className="dd proxy-dd"><span className="mono"><MomentLink at={{ blockHeight: c.blockHeight, extrinsicIndex: c.extrinsicIndex ?? null, timestamp: c.timestamp }} now={now} /></span></div>
              </>
            )}
          </>
        )}
        {c.method === 'factory' && c.factory && c.attribution === 'new-account' && (
          <>
            <div className="dt" title="Created inside a call to this contract — the call frame that stored this contract's code">Created by</div>
            <div className="dd proxy-dd"><AddrPill account={c.factory} /><span className="pill-badge" style={neutralBadge}>factory</span></div>
            {c.caller && (
              <>
                <div className="dt" title="The account that signed the transaction calling the factory">Called by</div>
                <div className="dd proxy-dd"><AddrPill account={c.caller} /></div>
              </>
            )}
            {c.timestamp && c.blockHeight != null && (
              <>
                <div className="dt">Created</div>
                <div className="dd proxy-dd"><span className="mono"><MomentLink at={{ blockHeight: c.blockHeight, extrinsicIndex: c.extrinsicIndex ?? null, timestamp: c.timestamp }} now={now} /></span></div>
              </>
            )}
          </>
        )}
        {c.method === 'factory' && c.factory && c.attribution !== 'new-account' && (
          <>
            <div className="dt" title="Internal creations emit no event — attributed from the transaction behind this contract's first log">Deployed by</div>
            <div className="dd proxy-dd"><AddrPill account={c.factory} /><span className="pill-badge" style={neutralBadge}>factory</span></div>
            {c.timestamp && c.blockHeight != null && (
              <>
                <div className="dt" title="Creation is not directly observable for factory children — this is the contract's first on-chain log">First seen</div>
                <div className="dd proxy-dd"><span className="mono"><MomentLink at={{ blockHeight: c.blockHeight, extrinsicIndex: null, timestamp: c.timestamp }} now={now} /></span></div>
              </>
            )}
          </>
        )}
        {c.method === 'unknown' && (
          <>
            <div className="dt">Created</div>
            <div className="dd"><span className="muted" title="Neither a top-level CREATE nor factory evidence exists for this address">Unknown</span></div>
          </>
        )}
        {contract.proxy && (
          <>
            <div className="dt" title={contract.proxy.kind === 'eip1167'
              ? 'EIP-1167: a minimal clone — its code forwards every call to the implementation, and the link can never change'
              : 'ERC-1967: this address is the one to call; it delegates its logic to the implementation'}>Proxy</div>
            <div className="dd proxy-dd">
              <span className="pill-badge" style={neutralBadge}>{contract.proxy.kind === 'eip1167' ? 'EIP-1167 clone' : 'ERC-1967 proxy'}</span>
              {contract.proxy.beacon && <><span className="muted">via beacon</span><AddrPill account={contract.proxy.beacon} /></>}
              {contract.proxy.implementation
                ? <><span className="muted">delegates to</span><AddrPill account={contract.proxy.implementation} /></>
                : <span className="muted">implementation unknown</span>}
            </div>
            {contract.proxy.history.length > 0 && (
              <>
                <div className="dt" title="Every Upgraded / BeaconUpgraded event this proxy emitted, newest first">Upgrades</div>
                <div className="dd">
                  {[...contract.proxy.history].reverse().map(u => (
                    <div key={`${u.blockHeight}:${u.target.accountId}`} className="proxy-dd">
                      <AddrPill account={u.target} />
                      {u.kind === 'beacon' && <span className="pill-badge" style={neutralBadge}>beacon</span>}
                      <span className="mono muted"><MomentLink at={{ blockHeight: u.blockHeight, extrinsicIndex: null, timestamp: u.timestamp }} now={now} /></span>
                    </div>
                  ))}
                </div>
              </>
            )}
          </>
        )}
        {(contract.implementationOf?.current.length ?? 0) > 0 && (
          <>
            <div className="dt" title="Proxies and clones that delegate to this contract now — call them, not this address">Implementation of</div>
            <div className="dd proxy-dd">
              <span className="pill-badge" style={neutralBadge}>implementation</span>
              {contract.implementationOf!.current.slice(0, IMPLEMENTATION_OF_SHOWN).map(p => <AddrPill key={p.accountId} account={p} />)}
              <MoreCount total={contract.implementationOf!.currentCount ?? contract.implementationOf!.current.length} />
            </div>
          </>
        )}
        {(contract.implementationOf?.former.length ?? 0) > 0 && (
          <>
            <div className="dt" title="Proxies that delegated to this contract until an upgrade moved them to another implementation">Formerly behind</div>
            <div className="dd proxy-dd">
              {contract.implementationOf!.former.slice(0, IMPLEMENTATION_OF_SHOWN).map(p => <AddrPill key={p.accountId} account={p} />)}
              <MoreCount total={contract.implementationOf!.formerCount ?? contract.implementationOf!.former.length} />
            </div>
          </>
        )}
        <div className="dt">Verification</div>
        <div className="dd proxy-dd">{contract.verification?.status === 'verified'
          ? <>
              <span className="badge ok">✓ Verified{contract.verification.matchType === 'exact_match' ? ' (exact match)' : ' (match)'}</span>
              {contract.verification.supersededBytecode && <span className="pill-badge" style={neutralBadge} title="The code at this address changed after verification (CREATE2 redeploy) — the verified source describes the previous bytecode">superseded bytecode</span>}
            </>
          : <>
              <span className="badge" style={neutralBadge}>Unverified</span>
              <button type="button" className="hint-link" style={{ fontSize: 12 }} onClick={() => setQuery({ view: 'contract' })}>verify →</button>
            </>}</div>
        <div className="dt">Code</div>
        <div className="dd proxy-dd">
          <span className="mono">{F.int(contract.codeSize)} bytes</span>
          <span className="mono muted" title={contract.codeHash}>{F.shortHash(contract.codeHash)}</span>
          <Copy text={contract.codeHash} />
        </div>
      </div>
    </div>
  )
}

// Proxy & multisig relations for the Overview tab. Three cards, each rendered
// only when the account actually has such a relation: who can act for this
// account (its proxies) / whom it can act for, the multisig composition with
// pending operations, and multisig memberships on signer pages.
export function ProxyMultisigSection({ proxy, multisig, memberships, now, blockSec }: {
  proxy?: AccountProxyInfo | null
  multisig?: MultisigInfo | null
  memberships?: MultisigMembership[]
  now: number
  blockSec?: number
}) {
  if (!proxy && !multisig && !memberships?.length) return null
  return (
    <>
      {proxy && (
        <div className="id-card">
          <div className="id-card-head">Proxy</div>
          <div className="dl">
            {proxy.isPure && (
              <>
                <div className="dt">Pure proxy</div>
                <div className="dd proxy-dd">
                  <span className="muted">Keyless account created by</span>
                  <AddrPill account={proxy.isPure.creator} />
                  <span className="mono"><MomentLink at={proxy.isPure} now={now} /></span>
                </div>
              </>
            )}
            {proxy.delegates.length > 0 && (
              <>
                <div className="dt" title="Accounts allowed to submit calls on behalf of this account">Controlled by</div>
                <div className="dd proxy-dd">{proxy.delegates.map((r, i) => <ProxyRelationRow key={`${r.account.accountId}-${r.proxyType}-${i}`} rel={r} blockSec={blockSec} />)}</div>
              </>
            )}
            {proxy.delegatorOf.length > 0 && (
              <>
                <div className="dt" title="Accounts this account may submit calls for">Proxy for</div>
                <div className="dd proxy-dd">{proxy.delegatorOf.map((r, i) => <ProxyRelationRow key={`${r.account.accountId}-${r.proxyType}-${i}`} rel={r} blockSec={blockSec} />)}</div>
              </>
            )}
          </div>
        </div>
      )}

      {multisig && (
        <div className="id-card">
          <div className="id-card-head">Multisig · {multisig.threshold} of {multisig.signatories.length}</div>
          <div className="dl">
            <div className="dt" title={`Any ${multisig.threshold} of these ${multisig.signatories.length} accounts can act as this account`}>Signatories</div>
            <div className="dd proxy-dd">{multisig.signatories.map(s => <AddrPill key={s.accountId} account={s} />)}</div>
            {multisig.pending.length > 0 && (
              <>
                <div className="dt">Pending calls</div>
                <div className="dd proxy-dd" style={{ flexDirection: 'column', alignItems: 'flex-start' }}>
                  {multisig.pending.map(p => (
                    <span key={p.callHash} className="proxy-rel">
                      <span className="mono" title={p.callHash}>{F.shortHash(p.callHash)}</span>
                      <span className="pill-badge" style={{ color: 'var(--neutral)', background: 'color-mix(in srgb, var(--neutral) 14%, transparent)' }}>{p.approvals.length}/{multisig.threshold} approved</span>
                      {p.approvals.map(a => <AddrPill key={a.accountId} account={a} noCopy />)}
                      <span className="muted mono" style={{ fontSize: 11 }}>since <Link className="hash" to={paths.block(p.sinceBlock)}>#{F.int(p.sinceBlock)}</Link></span>
                    </span>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {!!memberships?.length && (
        <div className="id-card">
          <div className="id-card-head">Multisig member</div>
          <div className="dl">
            <div className="dt" title="Multisig accounts this account is a signatory of">Signatory of</div>
            <div className="dd proxy-dd">
              {memberships.map(m => (
                <span key={m.account.accountId} className="proxy-rel">
                  <AddrPill account={m.account} />
                  <span className="pill-badge" style={{ color: 'var(--neutral)', background: 'color-mix(in srgb, var(--neutral) 14%, transparent)' }}>{m.threshold} of {m.signatories}</span>
                </span>
              ))}
            </div>
          </div>
        </div>
      )}
    </>
  )
}

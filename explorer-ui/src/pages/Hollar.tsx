import type { ReactNode } from 'react'
import { api } from '../api/explorer'
import { useHollarDashboard } from '../hooks/useExplorerData'
import { AssetFamilyNav } from '../components/AssetFamilyNav'
import { useDocumentTitle } from '../hooks/useDocumentTitle'
import { PAGE_TITLES } from '../pageTitles'
import { useNow } from '../hooks/useNow'
import { Link, paths } from '../router'
import { AssetAmount, Num, Usd, Crumbs, F, AssetChip, Ago, ChartSkeleton, TableSkeleton, EmptyRow, LoadError, compactAmount } from '../components/ui'
import { useAssetColors } from '../utils/iconColor'
import { ChartLegend, ShareBar, MirroredBarChart, StackedAreaChart, StackedBarChart, MultiLineChart } from '../components/HdxCharts'
import type { ShareSegment, MirrorBar, AreaSeries } from '../components/HdxCharts'
import type { AssetRef, HollarDashboard, HollarTrends, HollarCollateral, HollarPool, HollarWindowChart } from '../types'
import { gridRefine, payloadRefine } from '../utils/chartRefine'
import { ChartTooltipRow as TipRow, DashboardAsOf, DashboardSectionTitle as SecTitle } from '../components/DashboardPrimitives'
import { monthDayLabel as mdLabel } from '../utils/dashboardDates'

// formatting
// HOLLAR/collateral/partner amounts arrive as already-human-unit numbers (see
// types.ts), so they go straight to the shared rough scale (M/B/T/Q, k, plain).
function fmtAmt(v: number | null | undefined): string {
  return v == null ? '—' : compactAmount(v)
}
// Basis points as a plain percentage, to the same tenth of a point: 13 → 0.13%, -7.4 → -0.074%.
function bpsPct(v: number): string {
  const r = Math.round(v * 10) / 10
  return (r / 100).toFixed(Number.isInteger(r) ? 2 : 3) + '%'
}
// Peg deviation color bands: tight (≤10bps) green, watch (≤50bps) amber, beyond red.
function bpsColor(v: number | null | undefined): string {
  if (v == null) return 'var(--text-high)'
  const a = Math.abs(v)
  return a <= 10 ? 'var(--green)' : a <= 50 ? 'var(--amber)' : 'var(--red)'
}
// Fee/rate fields are already percentages (see hollarService.ts scale notes) —
// just pick enough precision to show sub-1% fees without a wall of zeros.
function fmtFeePct(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—'
  if (v === 0) return '0%'
  const dec = Math.abs(v) < 0.01 ? 4 : Math.abs(v) < 1 ? 3 : Math.abs(v) < 10 ? 2 : 1
  return v.toFixed(dec).replace(/\.?0+$/, '') + '%'
}

// Chart zoom: every trend chart refetches its zoomed window from the server at
// the finest grain the window allows (hourly for a few days), rebuilt by the
// same definition as the coarse series it replaces.
const hollarWindow = (chart: HollarWindowChart) => (fromTs: number, toTs: number, points: number) =>
  api.hollarWindow(chart, fromTs, toTs, points)
const positive = (v: number | null) => (v != null && v > 0 ? v : null)
// A bar's date at its bucket's own resolution: the clock only for sub-day buckets.
const barDate = (key: string, stepSec: number) =>
  stepSec > 0 && stepSec < 86_400 ? `${mdLabel(key)} ${key.slice(11, 16)}` : mdLabel(key)

// 1. stat ribbon
function Ribbon({ d }: { d: HollarDashboard }) {
  const chg = d.change24h
  // The api's total de-nests a pool holding a sibling pool's share; an older
  // payload without it falls back to the plain sum.
  const stablepoolTvl = d.stablepoolTvlUsd ?? d.pools.reduce((s, p) => s + (p.tvlUsd ?? 0), 0)
  const cells: { k: string; v: ReactNode }[] = [
    {
      k: 'Price',
      v: <>{F.priceUsd(d.price)}{chg != null && <span style={{ color: chg >= 0 ? 'var(--green)' : 'var(--red)', fontSize: 12, marginLeft: 6 }}>{F.pct(chg)}</span>}</>,
    },
    { k: 'Distance from $1', v: d.pegDeviationBps != null ? <span style={{ color: bpsColor(d.pegDeviationBps) }}>{d.pegDeviationBps > 0 ? '+' : ''}{bpsPct(d.pegDeviationBps)}</span> : '—' },
    { k: 'Supply', v: <Num v={d.supply.total} suffix=" HOLLAR" /> },
    { k: 'Holders', v: F.int(d.supply.holders) },
    { k: 'Stability reserves', v: <Usd v={d.hsm.totalHoldingsUsd} /> },
    { k: 'Stablepool TVL', v: <Usd v={stablepoolTvl} /> },
  ]
  return (
    <div className="ribbon standalone">
      {cells.map((c, i) => (
        <span key={c.k} style={{ display: 'contents' }}>
          {i > 0 && <span className="rs" />}
          <span className="cell"><span className="k">{c.k}</span><span className="v">{c.v}</span></span>
        </span>
      ))}
    </div>
  )
}

// 3. stability module (HSM)
const HSM_EXPLAINER = 'When HOLLAR trades above $1 in the pools, the module sells new HOLLAR for stablecoins. Below $1, it buys HOLLAR back and burns it, up to a limit per block. Profits go to the Treasury. Anyone can also buy new HOLLAR from it.'

function HsmCollateralTable({ collaterals, now }: { collaterals: HollarCollateral[]; now: number }) {
  return (
    <div className="panel">
      <table className="tbl">
        <thead>
          <tr>
            <th>Collateral</th><th>Pool</th><th className="r">Reserves</th>
            <th className="r">Purchase fee</th><th className="r">Buy-back fee</th>
            <th className="r">Max buy-back price</th>
            <th className="r" title="The share of a pool's imbalance the module may buy back in one block">Buy-back limit / block</th><th className="r">Last arbitrage</th>
          </tr>
        </thead>
        <tbody>
          {!collaterals.length ? <EmptyRow cols={8}>No collateral</EmptyRow> : collaterals.map(c => (
            <tr key={c.asset.assetId}>
              <td data-label="Collateral"><AssetChip asset={c.asset} /></td>
              <td data-label="Pool" className="mono muted">#{c.poolId}</td>
              <td data-label="Reserves" className="r mono">
                {/* one inline-flex line: keeps the USD tag vertically centered
                    with the icon+amount and stops it wrapping underneath */}
                <span className="trade-leg">
                  <AssetAmount asset={c.asset} raw={c.holdings} />
                  {c.holdingsUsd != null && <span className="muted"><Usd v={c.holdingsUsd} /></span>}
                </span>
              </td>
              <td data-label="Purchase fee" className="r mono">{fmtFeePct(c.purchaseFeePct)}</td>
              <td data-label="Buy-back fee" className="r mono">{fmtFeePct(c.buyBackFeePct)}</td>
              <td data-label="Max buy-back price" className="r mono">${c.maxBuyPrice.toFixed(3)}</td>
              <td data-label="Buy-back limit / block" className="r mono">{fmtFeePct(c.buybackRatePct)}</td>
              <td data-label="Last arbitrage" className="r mono muted">
                {c.lastArbTs
                  ? <>{c.lastArbDirection && <i style={{ display: 'inline-block', width: 7, height: 7, borderRadius: '50%', marginRight: 6, background: c.lastArbDirection === 'in' ? 'var(--green)' : 'var(--amber)' }} />}<Ago ts={c.lastArbTs} now={now} /></>
                  : '—'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// HSM reserves through time: one band per collateral the module has held, in
// token units. Every approved collateral is a dollar stablecoin, so the stack
// top reads as the module's reserve value — and the bands wear their tokens'
// icon-sampled colors, the same identity the collateral table and pool cards use.
function ReservesChart({ d }: { d: HollarDashboard }) {
  const { days, series } = d.hsm.reserveHistory
  const colorFor = useAssetColors(series.map(s => s.asset))
  // Two collaterals can share a symbol (aUSDT from Polkadot and from Wormhole): their name's source tells them apart.
  const labelOf = (a: AssetRef) => {
    const source = series.some(s => s.asset.assetId !== a.assetId && s.asset.symbol === a.symbol) ? /\([^)]+\)$/.exec(a.name ?? '')?.[0] : null
    return source ? `${a.symbol} ${source}` : a.symbol
  }
  const bands: AreaSeries[] = series.map(s => ({
    key: String(s.asset.assetId), label: labelOf(s.asset), color: colorFor(s.asset), values: s.values,
  }))
  if (!bands.length) return null
  const reservesNow = series.reduce((sum, s) => sum + (lastNum(s.values) ?? 0), 0)
  return (
    <>
      <SecTitle title="Reserves" subtitle="stablecoins held by the module, since launch" />
      <div className="pf-card">
        <ChartLegend items={bands.map(b => ({ label: b.label, color: b.color }))} />
        <StackedAreaChart buckets={days} series={bands} h={200} yFmt={v => fmtAmt(v)} totalLabel="Total reserves" zoomKey="zhsmres"
          refine={gridRefine(hollarWindow('hsmReserves'), bands)} />
        <div className="hdx-note">
          The module holds <Num v={reservesNow} /> stablecoins now. Reserves grow when it sells HOLLAR and shrink when it buys HOLLAR back.
        </div>
      </div>
    </>
  )
}

function arbitrageBars(dates: string[], hollarIn: number[], hollarOut: number[], stepSec: number): MirrorBar[] {
  return dates.map((date, i) => ({
    key: date, up: hollarIn[i] ?? 0, down: hollarOut[i] ?? 0,
    tip: (
      <>
        <span className="t-d">{barDate(date, stepSec)}</span>
        <TipRow color="var(--green)" label="Bought back & burned" value={fmtAmt(hollarIn[i] ?? 0) + ' HOLLAR'} />
        <TipRow color="var(--amber)" label="Minted & sold" value={fmtAmt(hollarOut[i] ?? 0) + ' HOLLAR'} />
      </>
    ),
  }))
}
const refineArbitrage = payloadRefine(hollarWindow('hsmArbitrage'), p =>
  p.series.hollarIn && p.series.hollarOut
    ? arbitrageBars(p.buckets, p.series.hollarIn.map(v => v ?? 0), p.series.hollarOut.map(v => v ?? 0), p.stepSec)
    : null)

function ArbitrageChart({ d, now }: { d: HollarDashboard; now: number }) {
  const daily = d.hsm.arbitrageDaily
  const bars = arbitrageBars(daily.map(a => a.date), daily.map(a => a.hollarIn), daily.map(a => a.hollarOut), 86_400)
  const ticks = daily.map((a, i) => ({ i, label: mdLabel(a.date) })).filter(t => t.i % 10 === 0)
  const lastArb = d.hsm.lastArb
  return (
    <>
      <SecTitle title="Arbitrage" subtitle="the module trading to bring the price back to $1, last 60 days" />
      <div className="pf-card">
        <ChartLegend items={[{ label: 'Bought back & burned', color: 'var(--green-text)' }, { label: 'Minted & sold', color: 'var(--amber-text)' }]} />
        <MirroredBarChart data={bars} xTicks={ticks} upColor="var(--green)" downColor="var(--amber)" zoomKey="zarb" refine={refineArbitrage} />
        <div className="hdx-note">
          {lastArb
            ? <>Last trade <Ago ts={lastArb.ts} now={now} /></>
            : 'No arbitrage recorded in the last 60 days.'}
        </div>
      </div>
    </>
  )
}

function tradeBars(dates: string[], bought: number[], sold: number[], stepSec: number): MirrorBar[] {
  return dates.map((date, i) => ({
    key: date, up: bought[i] ?? 0, down: sold[i] ?? 0,
    tip: (
      <>
        <span className="t-d">{barDate(date, stepSec)}</span>
        <TipRow color="var(--green)" label="Bought (minted)" value={fmtAmt(bought[i] ?? 0) + ' HOLLAR'} />
        <TipRow color="var(--red)" label="Sold (burned)" value={fmtAmt(sold[i] ?? 0) + ' HOLLAR'} />
      </>
    ),
  }))
}
const refineTrades = payloadRefine(hollarWindow('hsmTrades'), p =>
  p.series.bought && p.series.sold
    ? tradeBars(p.buckets, p.series.bought.map(v => v ?? 0), p.series.sold.map(v => v ?? 0), p.stepSec)
    : null)

function TradesChart({ d }: { d: HollarDashboard }) {
  const daily = d.hsm.tradesDaily
  const bars = tradeBars(daily.map(t => t.date), daily.map(t => t.bought), daily.map(t => t.sold), 86_400)
  const ticks = daily.map((t, i) => ({ i, label: mdLabel(t.date) })).filter(x => x.i % 10 === 0)
  return (
    <>
      <SecTitle title="Trades with the module" subtitle="HOLLAR bought from it and sold to it in swaps, last 60 days" />
      <div className="pf-card">
        <ChartLegend items={[{ label: 'Bought (minted)', color: 'var(--green-text)' }, { label: 'Sold (burned)', color: 'var(--red-text)' }]} />
        <MirroredBarChart data={bars} xTicks={ticks} zoomKey="ztrades" refine={refineTrades} />
      </div>
    </>
  )
}

// The only section that reads the clock (two `Ago` cells), so it subscribes to
// it here rather than at the page: a `now` threaded from the top would rebuild
// every chart section once a second for two strings.
function HsmSection({ d }: { d: HollarDashboard }) {
  const now = useNow()
  return (
    <>
      <SecTitle title="Stability Module" subtitle="keeps HOLLAR close to $1, also called the HSM" />
      <HsmCollateralTable collaterals={d.hsm.collaterals} now={now} />
      <div className="hdx-note" style={{ margin: '12px 0 24px' }}>{HSM_EXPLAINER}</div>
      <ReservesChart d={d} />
      <ArbitrageChart d={d} now={now} />
      <TradesChart d={d} />
    </>
  )
}

// 4. liquidity
// Minimal AssetRef for HOLLAR (asset 222) so its pool segment samples the same
// icon color as everywhere else, rather than a hard-coded token.
const HOLLAR_ASSET: AssetRef = { assetId: 222, iconAssetId: 222, symbol: 'HOLLAR', name: 'HOLLAR', decimals: 18, parachainId: null }
function poolLabel(p: HollarPool): string {
  return 'HOLLAR / ' + p.partners.map(pt => pt.asset.symbol).join(' + ')
}
function PoolCard({ p }: { p: HollarPool }) {
  // Each segment uses its token's icon-sampled brand color (central useAssetColors),
  // so a pool's composition reads by asset — consistent with the icons/legend — and
  // every asset (incl. ones with no curated color) gets its real hue automatically.
  const colorFor = useAssetColors([HOLLAR_ASSET, ...p.partners.map(pt => pt.asset)])
  const segs: ShareSegment[] = [
    {
      key: 'hollar', label: 'HOLLAR', color: colorFor(HOLLAR_ASSET), value: p.hollar.usd ?? 0,
      tip: <><span className="t-d">HOLLAR</span><TipRow label="Amount" value={fmtAmt(p.hollar.amount) + ' HOLLAR'} /><TipRow label="Value" value={F.usd(p.hollar.usd)} /></>,
    },
    ...p.partners.map((pt, i) => ({
      key: `p${i}`, label: pt.asset.symbol, color: colorFor(pt.asset), value: pt.usd ?? 0,
      tip: <><span className="t-d">{pt.asset.symbol}</span><TipRow label="Amount" value={fmtAmt(pt.amount) + ' ' + pt.asset.symbol} /><TipRow label="Value" value={F.usd(pt.usd)} /></>,
    })),
  ]
  // The pool id IS the share-token asset id, so the card links straight to the
  // pool page (same as the Liquidity tab's cards). Inner asset chips stay
  // link-less — a nested <a> is invalid and browsers reparent it.
  return (
    <Link to={paths.pool(p.poolId)} className="hdx-card hdx-card-link" style={{ gap: 10 }} ariaLabel={`${poolLabel(p)} pool`}>
      <div className="hk" style={{ flexWrap: 'wrap', rowGap: 2 }}><span>{poolLabel(p)}</span><span className="cap"><Usd v={p.tvlUsd} /> TVL</span></div>
      <ShareBar segments={segs} h={26} />
      <div className="hs">HOLLAR {p.hollarSharePct != null ? p.hollarSharePct.toFixed(1) + '%' : '—'}</div>
      <div className="hs">{p.partners.map((pt, i) => <span key={i}>{i > 0 && ' · '}<AssetAmount asset={pt.asset} formatted={fmtAmt(pt.amount)} link={false} /></span>)}</div>
    </Link>
  )
}
function LiquiditySection({ d }: { d: HollarDashboard }) {
  const segs: ShareSegment[] = [
    { key: 'stablepools', label: 'Stablepools', color: 'var(--sky)', value: d.supply.inStablepools, tip: <><span className="t-d">Stablepools</span><TipRow label="HOLLAR" value={fmtAmt(d.supply.inStablepools) + ' HOLLAR'} /></> },
    { key: 'omnipool', label: 'Omnipool', color: 'var(--sky-deep)', value: d.supply.inOmnipool, tip: <><span className="t-d">Omnipool</span><TipRow label="HOLLAR" value={fmtAmt(d.supply.inOmnipool) + ' HOLLAR'} /></> },
    { key: 'other', label: 'Everywhere else', color: 'var(--text-low)', value: d.supply.other, tip: <><span className="t-d">Everywhere else</span><TipRow label="HOLLAR" value={fmtAmt(d.supply.other) + ' HOLLAR'} /></> },
  ]
  return (
    <>
      <SecTitle title="Liquidity" />
      <div className="pf-card">
        <ChartLegend items={segs.map(s => ({ label: s.label, color: s.color }))} />
        <ShareBar segments={segs} />
        <div className="hdx-cards pool-cards">
          {d.pools.map(p => <PoolCard key={p.poolId} p={p} />)}
        </div>
      </div>
    </>
  )
}


// ── full-era trend sections (all series data-validated before charting) ─────
const trendSub = (text: string) => (
  <span style={{ color: 'var(--text-low)', textTransform: 'none', letterSpacing: 0 }}> · {text}</span>
)
const lastNum = (a: (number | null)[]): number | null => {
  for (let i = a.length - 1; i >= 0; i--) if (a[i] != null) return a[i]
  return null
}

// peg: weekly close inside the intraweek low/high range, in dollars —
// MultiLineChart's dashed $1.00 reference line IS the peg. Zooming refetches the
// window's closes and ranges at the finest grain it allows, down to hourly
// candles, anywhere in the history.
const PEG_CLOSE_COLOR = 'var(--text-high)'      // the reading itself — neutral ink, not a category hue
const PEG_RANGE_COLOR = 'var(--neutral-cool)'   // its context — a quiet cool grey envelope

function PegSection({ d }: { d: HollarDashboard }) {
  const t = d.trends
  const p = d.peg
  const st = t.pegStats
  // Close last so it draws over the range's hairline bounds.
  const lines: AreaSeries[] = [
    { key: 'high', label: 'Weekly high', color: PEG_RANGE_COLOR, values: t.peg.high },
    { key: 'low', label: 'Weekly low', color: PEG_RANGE_COLOR, values: t.peg.low },
    { key: 'close', label: 'Close', color: PEG_CLOSE_COLOR, values: t.peg.close },
  ]
  const has30d = p.min30d != null && p.max30d != null
  return (
    <>
      <SecTitle title="Peg" subtitle="the closing price of each week, with its high and low, since launch" />
      <div className="pf-card">
        <ChartLegend items={[{ label: 'Close', color: PEG_CLOSE_COLOR }, { label: 'Weekly range', color: PEG_RANGE_COLOR }]} />
        <MultiLineChart buckets={t.weeks} series={lines} band={{ lo: 'low', hi: 'high', label: 'Range' }}
          h={200} yFmt={v => '$' + v.toFixed(4)} zoomKey="zpegw" refine={gridRefine(hollarWindow('peg'), lines)} />
        {(has30d || st) && (
          <div className="hdx-cards" style={{ marginTop: 14 }}>
            {has30d && (
              <div className="hdx-card">
                <div className="hk">Last 30 days</div>
                <div className="hv">{`$${p.min30d!.toFixed(4)} – $${p.max30d!.toFixed(4)}`}</div>
                <div className="hs">hourly prices{p.within25bpsPct != null ? ` · ${p.within25bpsPct.toFixed(1)}% within 0.25% of $1` : ''}</div>
              </div>
            )}
            {st && (
              <>
                <div className="hdx-card">
                  <div className="hk">Within 0.25% of $1</div>
                  <div className="hv">{st.uptime25Pct.toFixed(1)}%</div>
                  <div className="hs">of daily closing prices, since launch</div>
                </div>
                <div className="hdx-card">
                  <div className="hk">Within 0.5% of $1</div>
                  <div className="hv">{st.uptime50Pct.toFixed(1)}%</div>
                  <div className="hs">of daily closing prices, since launch</div>
                </div>
                <div className="hdx-card">
                  <div className="hk">Furthest from $1</div>
                  <div className="hv">{bpsPct(Math.round(st.maxAbsDevBps))}</div>
                  <div className="hs">the largest gap at any moment, since launch</div>
                </div>
              </>
            )}
          </div>
        )}
        <div className="hdx-note">Drag across any chart on this page to zoom in.</div>
      </div>
    </>
  )
}

// supply composition + holders
const COMPOSITION_BANDS: { key: keyof HollarTrends['composition']; label: string; color: string }[] = [
  { key: 'stableswap', label: 'Stablepools', color: 'var(--sky)' },
  { key: 'omnipool', label: 'Omnipool', color: 'var(--sky-deep)' },
  { key: 'protocol', label: 'Protocol accounts', color: 'var(--neutral)' },
  { key: 'bridged', label: 'On other chains', color: '#9165D6' },
  { key: 'wallets', label: 'User accounts', color: '#2FA89D' },
]
function SupplyHoldersSection({ t }: { t: HollarTrends }) {
  const bands: AreaSeries[] = COMPOSITION_BANDS.map(b => ({
    key: b.key, label: b.label, color: b.color,
    values: t.composition[b.key].map(positive),
  }))
  const holdersSeries: AreaSeries[] = [
    { key: 'holders', label: 'Holders', color: 'var(--cat-liquidity)', values: t.holders.map(positive) },
  ]
  const holdersNow = lastNum(t.holders) ?? 0
  const holdersFirst = t.holders.find(v => v != null && v > 0) ?? 0
  return (
    <>
      <SecTitle title="Supply & holders" subtitle="where HOLLAR is held, and by how many accounts" />
      <div className="pf-card">
        <div className="sec-title" style={{ marginBottom: 6 }}>Where HOLLAR is{trendSub('the top of the stack is total supply')}</div>
        <ChartLegend items={COMPOSITION_BANDS.map(b => ({ label: b.label, color: b.color }))} />
        <StackedAreaChart buckets={t.weeks} series={bands} h={200} zoomKey="zsup" refine={gridRefine(hollarWindow('supply'), bands, positive)} />
        <div className="sec-title" style={{ margin: '18px 0 6px' }}>Holders{trendSub(`accounts with more than 0.01 HOLLAR, ${F.int(holdersFirst)} at launch, ${F.int(holdersNow)} now`)}</div>
        <StackedAreaChart buckets={t.weeks} series={holdersSeries} h={150} showShare={false} yFmt={v => F.int(Math.round(v))} zoomKey="zhold"
          refine={gridRefine(hollarWindow('holders'), holdersSeries, positive)} />
        <div className="hdx-note">Protocol accounts include the Treasury, bonds and incentives.</div>
      </div>
    </>
  )
}

// borrowing: supply by minter, borrowers, cumulative interest revenue
//
// HOLLAR is a GHO-style token: every mint moves a facilitator's bucket level, so
// total supply splits exactly into what the money markets minted against debt
// (their outstanding borrowed PRINCIPAL) and what everything else minted: the HSM,
// selling against collateral, and the Treasury, which sold nothing for it. Debt
// itself runs a little higher than the borrowed principal: interest accrues as
// debt and is never minted, so "supply minus debt" would understate the rest and
// could even go negative.
const MINTERS = [
  { id: 'hsm', label: 'Created by the Stability Module', card: 'From the Stability Module', note: 'sold for stablecoins, no loan behind it', color: 'var(--sky)' },
  { id: 'treasury', label: 'Created by the Treasury', card: 'From the Treasury', note: 'approved by governance, no loan behind it', color: 'var(--neutral)' },
  { id: 'rest', label: 'Created by other contracts', card: null, note: null, color: '#9165D6' },
] as const
// A payload cached before the api split them states the three as one.
const MINTERS_UNSPLIT = [{ id: 'other', label: 'Created without a loan', card: 'Created without a loan', note: 'by the protocol', color: 'var(--neutral)' }] as const
function BorrowingSection({ t }: { t: HollarTrends }) {
  // The borrowed band wears HOLLAR's own brand color — the same icon-sampled
  // hue its pool segments use (useAssetColors), not the generic borrow gold.
  const colorFor = useAssetColors([HOLLAR_ASSET])
  const hollarColor = colorFor(HOLLAR_ASSET)
  const minted = t.supplyByMinter
  const minters = (minted?.hsm ? MINTERS : MINTERS_UNSPLIT).flatMap(minter => {
    const values = minted?.[minter.id]
    return values?.some(v => v) ? [{ ...minter, values }] : []
  })
  const minterBands: AreaSeries[] = minted
    ? [
        { key: 'borrowed', label: 'Borrowed', color: hollarColor, values: minted.borrowed.map(positive) },
        ...minters.map(({ id, label, color, values }) => ({ key: id, label, color, values: values.map(positive) })),
      ]
    : [{ key: 'debt', label: 'HOLLAR borrowed', color: hollarColor, values: t.debt.map(positive) }]
  const borrowersSeries: AreaSeries[] = [
    { key: 'borrowers', label: 'Borrowers', color: '#3f88dd', values: t.borrowers.map(positive) },
  ]
  const revenueSeries: AreaSeries[] = [
    { key: 'revenueCumUsd', label: 'Cumulative interest', color: 'var(--green-text)', values: t.revenueCumUsd.map(positive) },
  ]
  const debtNow = lastNum(t.debt) ?? 0
  const borrowedNow = minted ? lastNum(minted.borrowed) : null
  const borrowersNow = lastNum(t.borrowers) ?? 0
  const revNow = lastNum(t.revenueCumUsd) ?? 0
  return (
    <>
      <SecTitle title="Borrowing" subtitle="HOLLAR is created when someone borrows it against collateral" />
      <div className="pf-card">
        <div className="sec-title" style={{ marginBottom: 6 }}>How HOLLAR was created{trendSub('borrowed, or created by the protocol; the top of the stack is total supply')}</div>
        {minted && <ChartLegend items={minterBands.map(b => ({ label: b.label, color: b.color }))} />}
        <StackedBarChart buckets={t.weeks} series={minterBands} h={180} yFmt={v => fmtAmt(v)} totalLabel="Total supply" zoomKey="zdebt"
          refine={minted ? gridRefine(hollarWindow('supplyByMinter'), minterBands, positive) : undefined} />
        <div className="hdx-cards" style={{ marginTop: 14 }}>
          <div className="hdx-card">
            <div className="hk"><i style={{ background: hollarColor }} />Borrowed now</div>
            <div className="hv"><Num v={debtNow} /> <span className="muted" style={{ fontSize: 12, fontWeight: 400 }}>HOLLAR</span></div>
            <div className="hs">{borrowedNow != null ? <>owed in all markets with interest, <Num v={borrowedNow} /> without it</> : 'owed in all markets, interest included'}</div>
          </div>
          {minters.map(({ id, card, note, color, values }) => card && (
            <div className="hdx-card" key={id}>
              <div className="hk"><i style={{ background: color }} />{card}</div>
              <div className="hv"><Num v={lastNum(values) ?? 0} /> <span className="muted" style={{ fontSize: 12, fontWeight: 400 }}>HOLLAR</span></div>
              <div className="hs">{note}</div>
            </div>
          ))}
          <div className="hdx-card">
            <div className="hk"><i style={{ background: '#3f88dd' }} />Borrowers</div>
            <div className="hv">{F.int(borrowersNow)}</div>
            <div className="hs">accounts with a HOLLAR loan</div>
          </div>
          <div className="hdx-card">
            <div className="hk"><i style={{ background: 'var(--green)' }} />Interest earned</div>
            <div className="hv"><Usd v={revNow} /></div>
            <div className="hs">by the protocol from HOLLAR loans, since launch</div>
          </div>
          {t.rates.map(r => (
            <div className="hdx-card" key={`${r.label}-${r.since}`}>
              <div className="hk">{r.label} borrow rate</div>
              <div className="hv">{r.pct.toFixed(2)}%</div>
              <div className="hs">{r.prevPct != null ? `${r.prevPct > r.pct ? 'cut' : 'raised'} from ${r.prevPct.toFixed(2)}% on ${r.since}` : `since ${r.since}`}</div>
            </div>
          ))}
        </div>
        <div className="sec-title" style={{ margin: '18px 0 6px' }}>Borrowers over time</div>
        <StackedAreaChart buckets={t.weeks} series={borrowersSeries} h={150} showShare={false} yFmt={v => F.int(Math.round(v))} zoomKey="zbor"
          refine={gridRefine(hollarWindow('borrowers'), borrowersSeries, positive)} />
        <div className="sec-title" style={{ margin: '18px 0 6px' }}>Interest earned by the protocol{trendSub('running total in dollars')}</div>
        <StackedAreaChart buckets={t.weeks} series={revenueSeries} h={150} showShare={false} yFmt={v => F.usd(v)} zoomKey="zrev"
          refine={gridRefine(hollarWindow('revenue'), revenueSeries, positive)} />
      </div>
    </>
  )
}

// market: stable-market share + pool depth history
function MarketSection({ t }: { t: HollarTrends }) {
  const shareLine: AreaSeries[] = [
    { key: 'stableSharePct', label: 'HOLLAR share', color: 'var(--accent)', values: t.stableSharePct },
  ]
  const depthBands: AreaSeries[] = [
    { key: 'stableswap', label: 'Stablepools', color: 'var(--sky)', values: t.depth.stableswap.map(positive) },
    { key: 'omnipool', label: 'Omnipool', color: 'var(--sky-deep)', values: t.depth.omnipool.map(positive) },
  ]
  const shareNow = lastNum(t.stableSharePct)
  return (
    <>
      <SecTitle title="Market" subtitle="how much of Hydration's stablecoin trading uses HOLLAR" />
      <div className="pf-card">
        <div className="sec-title" style={{ marginBottom: 6 }}>Share of stablecoin volume{trendSub(`now ${shareNow != null ? shareNow.toFixed(1) : '—'}% of trading between stablecoins`)}</div>
        <MultiLineChart buckets={t.months} series={shareLine} h={170} yFmt={v => `${v.toFixed(1)}%`} floorZero zoomKey="zshare"
          refine={gridRefine(hollarWindow('share'), shareLine)} />
        <div className="sec-title" style={{ margin: '18px 0 6px' }}>HOLLAR in pools</div>
        <ChartLegend items={depthBands.map(b => ({ label: b.label, color: b.color }))} />
        <StackedAreaChart buckets={t.weeks} series={depthBands} h={170} zoomKey="zdep" refine={gridRefine(hollarWindow('depth'), depthBands, positive)} />
        <div className="hdx-note">A trade that passes through several pools counts once.</div>
      </div>
    </>
  )
}

// loading skeleton (per section)
function HollarSkeleton() {
  return (
    <>
      <ChartSkeleton h={78} />
      <SecTitle title="Peg" subtitle="the closing price of each week, with its high and low, since launch" /><ChartSkeleton h={340} />
      <SecTitle title="Supply & holders" subtitle="where HOLLAR is held, and by how many accounts" /><ChartSkeleton h={430} />
      <SecTitle title="Stability Module" subtitle="keeps HOLLAR close to $1, also called the HSM" />
      <div className="panel"><table className="tbl"><tbody><TableSkeleton cols={8} rows={4} /></tbody></table></div>
      <ChartSkeleton h={210} />
      <ChartSkeleton h={210} />
      <ChartSkeleton h={210} />
      <SecTitle title="Borrowing" subtitle="HOLLAR is created when someone borrows it against collateral" /><ChartSkeleton h={600} />
      <SecTitle title="Market" subtitle="how much of Hydration's stablecoin trading uses HOLLAR" /><ChartSkeleton h={420} />
      <SecTitle title="Liquidity" /><ChartSkeleton h={230} />
    </>
  )
}

export function Hollar() {
  const { data, isError, refetch } = useHollarDashboard()
  useDocumentTitle(PAGE_TITLES['/hollar'])
  return (
    <div className="wrap">
      <div className="page-head">
        <Crumbs items={[{ label: 'Home', to: paths.dashboard() }, { label: 'HOLLAR' }]} />
        <h1 className="page-title">HOLLAR <span className="sub">a stablecoin that aims to stay at $1, borrowed against collateral on Hydration</span></h1>
      </div>
      <AssetFamilyNav />
      {isError
        ? <LoadError title="Couldn’t load the HOLLAR dashboard" onRetry={() => { void refetch() }} />
        : !data ? <HollarSkeleton /> : (
          <>
            <Ribbon d={data} />
            <DashboardAsOf ts={data.generatedAt} />
            <PegSection d={data} />
            <SupplyHoldersSection t={data.trends} />
            <HsmSection d={data} />
            <BorrowingSection t={data.trends} />
            <MarketSection t={data.trends} />
            <LiquiditySection d={data} />
          </>
        )}
    </div>
  )
}

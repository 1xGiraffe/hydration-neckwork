import { type ReactNode, useEffect } from 'react'
import { useAssetActivity, useBondDashboard } from '../hooks/useExplorerData'
import { AssetFamilyNav } from '../components/AssetFamilyNav'
import { useDocumentTitle } from '../hooks/useDocumentTitle'
import { useMediaQuery } from '../hooks/useMediaQuery'
import { useNow } from '../hooks/useNow'
import { Link, paths, setQuery, useQueryValue, usePageParam } from '../router'
import { AddrPill, Ago, AssetAmount, AssetChip, ChartSkeleton, Crumbs, EmptyRow, F, LoadError, Pager, TableSkeleton, TagGroupPill, Usd, compactAmount } from '../components/ui'
import { ActivityTable } from '../components/ActivityTable'
import { ChartLegend, MultiLineChart, ShareBar, StackedColumnChart } from '../components/HdxCharts'
import type { AreaSeries, ShareSegment, StackColumn } from '../components/HdxCharts'
import { ChartTooltipRow as TipRow, DashboardSectionTitle } from '../components/DashboardPrimitives'
import { monthDayLabel as mdLabel } from '../utils/dashboardDates'
import { fmtDuration } from '../utils/dca'
import type { BondDashboard, BondRound, BondSale } from '../types'
import { LBP_BUY_COLOR, LBP_SELL_COLOR, LBP_SPOT_COLOR, LbpSaleChart, lbpTime } from '../components/LbpSaleChart'
import { BOND_STATUS_LABEL, BOND_STATUS_TONE, bondDate, bondPct as pct } from '../components/positions/bondStatus'
import { bondFamilyUi } from '../bondFamilies'

// Section titles are the page outline's h2s under its h1.
const SecTitle = (p: { title: string; subtitle?: ReactNode }) => <DashboardSectionTitle {...p} as="h2" />

// A bond family's page (/<family>-bonds). The Treasury issues a bond against an
// underlying it locks in the Bonds pallet pot and sells it below face; from maturity any
// holder redeems it 1:1. Two ways of selling share one page, decided from the data (a
// sale's venue), not from the family:
//  - fixed-price OTC offers in face units (the HOLLAR bonds, for USDT and USDC, with a
//    rollover) — the round's fixed yield is the offer's, the APR climbs as maturity nears;
//  - liquidity bootstrapping pools paid in another asset (the HDX bonds, for DOT) — every
//    purchase paid its own price, stated in face units at its own time, so the page gives
//    the average, the discount and the APR as bought, and draws each pool's price curve
//    and fills.
// Then what the index adds: how each sale went, who bought, how quickly the matured
// bonds came back, who holds them and every act on them.

const NARROW = '(max-width: 720px)'
const ACTIVITY_PAGE = 40
const ACTIVITY_PAGE_NARROW = 10
const HOLDERS_SHOWN = 10
const DAY_MS = 86_400_000
const YEAR_MS = 365 * DAY_MS
const MUTED_SUB = { color: 'var(--text-low)', textTransform: 'none', letterSpacing: 0 } as const
/** One distinct colour per round, newest first — the newest in the bond family's teal; a rollover has its own. */
const ROUND_COLORS = ['var(--cat-bond)', 'var(--cat-liquidity)', 'var(--cat-stake)', 'var(--cat-borrow)', 'var(--cat-intent)']
const ROLLOVER_COLOR = 'var(--cat-bil-yield)'
const roundColor = (d: BondDashboard, bondId: number): string => {
  const i = d.rounds.findIndex(r => r.bondId === bondId)
  return ROUND_COLORS[Math.max(0, d.rounds.length - 1 - i) % ROUND_COLORS.length]
}
const UNSOLD_COLOR = 'var(--separator)'
const num = (raw: string | null | undefined, dec = 18): number => raw == null ? 0 : Number(BigInt(raw) * 1_000_000n / 10n ** BigInt(dec)) / 1e6
const tick = (v: number): string => v === 0 ? '0' : compactAmount(v)
/** Every day from the first to the last, inclusive (YYYY-MM-DD). */
function dayGrid(first: string, last: string): string[] {
  const out: string[] = []
  for (let t = Date.parse(first + 'T00:00:00Z'); t <= Date.parse(last + 'T00:00:00Z'); t += DAY_MS) out.push(new Date(t).toISOString().slice(0, 10))
  return out
}
const roundName = (r: Pick<BondRound, 'round'>) => `Round ${r.round}`
const saleName = (s: BondSale): ReactNode => s.kind === 'rollover'
  ? <>Rollover from {s.fromRound != null ? <a href={`#round-${s.fromRound}`}>Round {s.fromRound}</a> : <AssetChip asset={s.paymentAsset} />}</>
  : <>Sale for <AssetChip asset={s.paymentAsset} /></>
const venueName = (s: BondSale) => s.venue === 'otc' ? `OTC #${s.id}` : `LBP ${s.id.slice(0, 8)}…`
/** Whether a round, or any round of the page, sold through an LBP (prices in face units at each purchase's time). */
const lbpRound = (r: BondRound) => r.sales.some(s => s.lbp != null)
const anyLbp = (d: BondDashboard) => d.rounds.some(lbpRound)
/** The assets the money sales took, as symbols ("USDT / USDC", "DOT"). */
const paySymbols = (d: BondDashboard) => [...new Set(d.rounds.flatMap(r => r.sales.filter(s => s.kind === 'sale').map(s => s.paymentAsset.symbol)))].join(' / ')

function Card({ k, v, s, dot }: { k: string; v: ReactNode; s?: ReactNode; dot?: string }) {
  return (
    <div className="hdx-card">
      <div className="hk">{dot && <i style={{ background: dot }} />}{k}</div>
      <div className="hv">{v}</div>
      {s && <div className="hs">{s}</div>}
    </div>
  )
}
function Face({ d, raw }: { d: BondDashboard; raw: string | null | undefined }) {
  return raw == null ? <>—</> : <AssetAmount asset={d.underlying} raw={raw} />
}
/** The round a page-level `round` parameter names, else the newest. */
function useSelectedRound(d: BondDashboard): BondRound | undefined {
  const requested = useQueryValue('round', '')
  return d.rounds.find(x => String(x.round) === requested) ?? d.rounds[d.rounds.length - 1]
}

// 0. what this is — the official app's own explanation, the mechanics and the caveats
function Intro({ narrow, d, family }: { narrow: boolean; d: BondDashboard | undefined; family: string }) {
  const sym = d?.underlying.symbol ?? family.toUpperCase()
  const lbpPay = d ? (anyLbp(d) ? paySymbols(d) || 'DOT' : null) : bondFamilyUi(family)?.lbpPayment ?? null
  const body = lbpPay != null ? <LbpIntroBody sym={sym} pay={lbpPay} /> : <OtcIntroBody sym={sym} />
  if (narrow) return <details className="ice-gloss juicer-intro"><summary>What {sym} Bonds are and how they work</summary>{body}</details>
  return body
}
function OtcIntroBody({ sym }: { sym: string }) {
  return (
    <>
      <p className="ice-lede">
        The Hydration <b>Treasury</b> sells these bonds at a discount: you pay less than 1 USDT or USDC now and get 1 {sym} per bond on the maturity date. The difference is your fixed yield. The Treasury pays for it with its own strategies on Hydration.
      </p>
      <ol className="juicer-steps bond-steps" aria-label={`How ${sym} Bonds work`}>
        <li>
          <b>Buy</b>
          <span>Each round is a new bond with its own maturity date. You pay USDT or USDC, and a 0.1% fee is taken from the bonds you receive.</span>
        </li>
        <li>
          <b>Hold</b>
          <span>You can transfer bonds, but you cannot redeem them early and there is no pool to sell them in.</span>
        </li>
        <li>
          <b>Redeem</b>
          <span>From the maturity date, exchange each bond for 1 {sym} at any time. It does not happen by itself. If a new round offers it, you can move your bonds into that round instead (a rollover).</span>
        </li>
      </ol>
      <p className="juicer-risk">
        Your money is locked until maturity. You are paid in {sym}, not in the stablecoin you paid with, so the result depends on the price of {sym}. The {sym} for every bond is already locked. The Treasury borrowed it, and that debt is the Treasury’s, not yours.
      </p>
      <details className="ice-gloss">
        <summary>Terms on this page</summary>
        <dl>
          <dt>Fixed yield</dt><dd>What you earn in total by holding to maturity, after the 0.1% fee. It is the same for every buyer in a sale.</dd>
          <dt>APR</dt><dd>The fixed yield as a yearly rate. It is higher for later buyers, because they wait less.</dd>
          <dt>Rollover</dt><dd>Paying for new bonds with bonds of the previous round. It earns from the old maturity date to the new one.</dd>
          <dt>Worth now</dt><dd>The sale price while the sale is open, then rising steadily to 1 {sym} at maturity.</dd>
          <dt>Bonds pot</dt><dd>The account that holds the {sym} owed to bond holders.</dd>
        </dl>
      </details>
    </>
  )
}
function LbpIntroBody({ sym, pay }: { sym: string; pay: string }) {
  return (
    <>
      <p className="ice-lede">
        The Hydration <b>Treasury</b> sold these one-year bonds for {pay} in 2023 and 2024. From its maturity date, each bond is paid back as 1 {sym}.
      </p>
      <ol className="juicer-steps bond-steps" aria-label={`How ${sym} Bonds work`}>
        <li>
          <b>Buy</b>
          <span>Each round was sold in a liquidity bootstrapping pool (LBP) for one to two days. The price started high and fell over time, except when people bought. Every purchase had its own price.</span>
        </li>
        <li>
          <b>Hold</b>
          <span>During the sale, buyers could sell bonds back to the pool. Bonds can also be transferred, and some holders opened other pools for them. Unsold bonds went back to the Treasury.</span>
        </li>
        <li>
          <b>Redeem</b>
          <span>From the maturity date, exchange each bond for 1 {sym} at any time. It does not happen by itself.</span>
        </li>
      </ol>
      <p className="juicer-risk">
        Prices and yields on this page are in {sym} <b>at the moment of each purchase</b>. The result in {pay} or dollars also depends on how prices moved since. The earliest buyers paid more than 1 {sym} per bond, so they locked in a loss in {sym}.
      </p>
      <details className="ice-gloss">
        <summary>Terms on this page</summary>
        <dl>
          <dt>LBP</dt><dd>A pool whose weights shift from the bonds to {pay} during the sale. This lowers the price; each purchase raises it again.</dd>
          <dt>Discount</dt><dd>How far below 1 {sym} the average price per bond was, after bonds sold back.</dd>
          <dt>APR</dt><dd>What a purchase earns by holding to maturity, as a yearly rate. The average counts larger purchases more.</dd>
          <dt>Worth now</dt><dd>The average sale price during the sale, then rising steadily to 1 {sym} at maturity.</dd>
          <dt>Bonds pot</dt><dd>The account that holds the {sym} owed to bond holders.</dd>
        </dl>
      </details>
    </>
  )
}

// 1. headline strip — five cells, one line at desktop width
function Ribbon({ d }: { d: BondDashboard }) {
  const now = useNow()
  const live = [...d.rounds].reverse().find(r => r.status === 'selling' || r.status === 'active') ?? d.rounds[d.rounds.length - 1]
  const left = live ? (Date.parse(live.maturityAt) - now) / 1000 : null
  const t = d.totals
  const lbp = live != null && lbpRound(live)
  const cells: { k: string; v: ReactNode; s?: ReactNode }[] = [
    { k: 'Owed to holders', v: <><span className="mono">{F.amount(t.publicOutstanding ?? t.outstanding, d.underlying.decimals)}</span> {d.underlying.symbol}</>, s: <>worth <Usd v={t.publicUsd} /> · {t.holders != null ? F.int(t.holders) : '—'} holders</> },
    lbp
      ? { k: `${roundName(live)} · discount`, v: pct(live.discountPct, 2), s: <>on average · {pct(live.fixedYieldPct)} yield to maturity · {pct(live.avgAprPct)} APR</> }
      : { k: live ? `${roundName(live)} · fixed yield` : 'Fixed yield', v: pct(live?.fixedYieldPct ?? null, 4), s: live ? <>{pct(live.aprAtOpenPct)} APR on the first day, after the fee</> : undefined },
    { k: 'Status', v: live ? <span className={`badge ${BOND_STATUS_TONE[live.status]}`}>{BOND_STATUS_LABEL[live.status]}</span> : '—', s: live ? <>{left != null && left > 0 ? `matures ${bondDate(live.maturityAt)} · ${Math.ceil(left / 86_400)}d` : `matured ${bondDate(live.maturityAt)}`}</> : undefined },
    { k: 'Sold', v: <><span className="mono">{F.amount(t.soldForMoney, d.underlying.decimals)}</span> {d.underlying.symbol}</>, s: anyLbp(d) ? <>for {paySymbols(d)} in LBP sales · {F.int(t.buyers)} buyers</> : <>for {paySymbols(d) || 'money'} · +{F.amount(t.rolledOver, d.underlying.decimals)} rolled over</> },
    { k: 'Redeemed', v: <><span className="mono">{F.amount(t.redeemed, d.underlying.decimals)}</span> {d.underlying.symbol}</>, s: 'paid back so far' },
  ]
  return (
    <div className="ribbon standalone">
      {cells.map((c, i) => (
        <span key={c.k} style={{ display: 'contents' }}>
          {i > 0 && <span className="rs" />}
          <span className="cell"><span className="k">{c.k}</span><span className="v">{c.v}</span>{c.s && <span className="s">{c.s}</span>}</span>
        </span>
      ))}
    </div>
  )
}

// 2. the rounds — terms, each sale's progress, what is owed and to whom
function LbpSaleProgress({ d, r, s }: { d: BondDashboard; r: BondRound; s: BondSale }) {
  const l = s.lbp!
  const dec = r.asset.decimals
  const sold = num(s.sold, dec), unsold = num(s.unsold, dec), left = num(s.remaining, dec), offered = num(s.offered, dec)
  const color = roundColor(d, r.bondId)
  const pay = s.paymentAsset
  const segs: ShareSegment[] = [
    { key: 'sold', label: 'Sold', color, value: sold, tip: <><span className="t-d">Sold to {F.int(s.buyers)} buyer{s.buyers === 1 ? '' : 's'} in {F.int(s.fills)} trade{s.fills === 1 ? '' : 's'}, less {F.int(l.sellBacks)} sold back</span><TipRow label="Bonds" value={F.exact(s.sold, dec)} /><TipRow label={`Paid (${pay.symbol}, fees included)`} value={F.exact(s.paid, pay.decimals)} /></> },
    { key: 'left', label: 'In the pool', color: 'var(--text-low)', value: left, tip: <><span className="t-d">Still in the pool</span><TipRow label="Bonds" value={F.exact(s.remaining, dec)} /></> },
    { key: 'unsold', label: 'Unsold', color: UNSOLD_COLOR, value: unsold, tip: <><span className="t-d">Not sold, returned to the Treasury{l.returned ? ` on ${bondDate(l.returned.at)}` : ''}</span><TipRow label="Bonds" value={F.exact(s.unsold, dec)} /></> },
  ]
  const share = offered > 0 ? sold / offered * 100 : null
  return (
    <div className="bond-offer">
      <div className="bond-offer-head">
        <span><b>LBP sale for <AssetChip asset={pay} /></b> <AddrPill account={l.pool} noCopy /></span>
        <span className="muted">{F.amount(l.seed.bonds, dec)} bonds + {F.amount(l.seed.payment, pay.decimals)} {pay.symbol} at the start · {pay.symbol} weight {l.paymentWeightStart}% → {l.paymentWeightEnd}% · {l.feePct}% fee{l.startAt && l.endAt ? <> · {lbpTime(Date.parse(l.startAt))} → {lbpTime(Date.parse(l.endAt))} UTC</> : null}</span>
        <span className="mono">{share != null ? `${share.toFixed(1)}% sold · ` : ''}{s.state === 'open' ? 'open' : s.state === 'filled' ? 'sold out' : `closed ${s.endedAt ? bondDate(s.endedAt) : ''}`}</span>
      </div>
      <ShareBar segments={segs} h={12} />
    </div>
  )
}
function SaleProgress({ d, r, s }: { d: BondDashboard; r: BondRound; s: BondSale }) {
  if (s.lbp) return <LbpSaleProgress d={d} r={r} s={s} />
  const dec = r.asset.decimals
  const offered = num(s.offered, dec)
  const sold = num(s.sold, dec), left = num(s.remaining, dec), unsold = num(s.unsold, dec)
  const color = s.kind === 'rollover' ? ROLLOVER_COLOR : roundColor(d, r.bondId)
  const segs: ShareSegment[] = [
    { key: 'sold', label: 'Sold', color, value: sold, tip: <><span className="t-d">Sold to {F.int(s.buyers)} buyer{s.buyers === 1 ? '' : 's'} in {F.int(s.fills)} purchase{s.fills === 1 ? '' : 's'}</span><TipRow label="Bonds" value={F.exact(s.sold, dec)} /><TipRow label={`Paid (${s.paymentAsset.symbol})`} value={F.exact(s.paid, s.paymentAsset.decimals)} /></> },
    { key: 'left', label: 'On offer', color: 'var(--text-low)', value: left, tip: <><span className="t-d">Still on offer</span><TipRow label="Bonds" value={F.exact(s.remaining, dec)} /></> },
    { key: 'unsold', label: 'Unsold', color: UNSOLD_COLOR, value: unsold, tip: <><span className="t-d">Not sold, returned to the Treasury when the sale closed</span><TipRow label="Bonds" value={F.exact(s.unsold, dec)} /></> },
  ]
  const share = offered > 0 ? sold / offered * 100 : null
  return (
    <div className="bond-offer">
      <div className="bond-offer-head">
        <span><b>{saleName(s)}</b> <span className="muted mono">{venueName(s)}</span></span>
        <span className="muted">{s.kind === 'rollover'
          ? <>{s.price != null ? <>{s.price.toFixed(4)} old bonds per new bond</> : '—'} · {pct(s.fixedYieldPct, 4)} yield · {pct(s.aprAtOpenPct)} APR</>
          : <>{s.price != null ? <>{s.price.toFixed(4)} {s.paymentAsset.symbol} per bond</> : '—'} · {pct(s.fixedYieldPct, 4)} yield · {pct(s.aprAtOpenPct)} APR on the first day</>}</span>
        <span className="mono">{share != null ? `${share.toFixed(share >= 99.95 || share === 0 ? 0 : 1)}% sold · ` : ''}{s.state === 'open' ? 'open' : s.state === 'filled' ? `sold out ${s.endedAt ? bondDate(s.endedAt) : ''}` : `closed ${s.endedAt ? bondDate(s.endedAt) : ''}`}</span>
      </div>
      <ShareBar segments={segs} h={12} />
    </div>
  )
}

function RoundCard({ d, r }: { d: BondDashboard; r: BondRound }) {
  const now = useNow()
  const left = (Date.parse(r.maturityAt) - now) / 1000
  const dec = r.asset.decimals
  const redeemedPct = num(r.issued, dec) > 0 ? num(r.redeemed, dec) / num(r.issued, dec) * 100 : null
  return (
    <div className="pf-card bond-round" id={`round-${r.round}`}>
      <div className="sec-title-row" style={{ marginTop: 0 }}>
        <h3 className="sec-title" style={{ margin: 0 }}>
          <i className="bond-dot" style={{ background: roundColor(d, r.bondId) }} />{roundName(r)} <AssetChip asset={r.asset} />
          {' '}<span style={MUTED_SUB}>· issued {bondDate(r.createdAt)} · matures {bondDate(r.maturityAt)}{left > 0 ? ` (in ${fmtDuration(left)})` : ''}</span>
        </h3>
        <span className={`badge ${BOND_STATUS_TONE[r.status]}`}>{BOND_STATUS_LABEL[r.status]}</span>
      </div>
      {lbpRound(r) ? <LbpRoundCards d={d} r={r} /> : <div className="hdx-cards" style={{ marginTop: 10 }}>
        <Card k="Fixed yield" v={pct(r.fixedYieldPct, 4)} s={r.fixedYieldPct != null ? <>after the 0.1% fee · {pct(r.aprAtOpenPct)} APR on the first day{r.salePrice != null ? <> · {r.salePrice.toFixed(4)} paid per bond</> : null}</> : 'not sold for stablecoins'} />
        <Card k="Issued" v={<Face d={d} raw={r.issued} />} s={<>by <AddrPill account={r.issuer} noCopy /></>} />
        <Card k="Sold" dot={roundColor(d, r.bondId)} v={<Face d={d} raw={r.soldForMoney} />} s={<>{r.proceeds.length ? <>for {r.proceeds.map((p, i) => <span key={p.asset.assetId}>{i > 0 && ' + '}<AssetAmount asset={p.asset} raw={p.raw} /></span>)}</> : 'nothing sold yet'}{r.rolledOver !== '0' ? <> · <Face d={d} raw={r.rolledOver} /> rolled over</> : null} · {F.int(r.buyers)} buyers</>} />
        <Card k="Redeemed" v={<Face d={d} raw={r.redeemed} />} s={r.redemptions ? <>{redeemedPct != null ? `${redeemedPct.toFixed(redeemedPct > 99.9 ? 2 : 1)}% of all bonds` : ''}{r.lastRedemptionAt ? <> · last on {bondDate(r.lastRedemptionAt)}</> : null}</> : left > 0 ? 'possible from maturity' : 'none yet'} />
        <Card k="Owed to holders" v={<Face d={d} raw={r.publicOutstanding ?? r.outstanding} />} s={r.publicOutstanding != null ? <>outside the Treasury · worth <Usd v={r.publicUsd} /> now</> : <>includes the Treasury’s own: the holder list does not add up right now, so the split is not shown</>} />
        <Card k="The Treasury’s own" v={<Face d={d} raw={r.issuerHeld} />} s={r.issuerHeld != null ? <>unsold bonds and fees{r.rolledOver !== '0' ? ', and bonds taken back in the rollover' : ''} · worth <Usd v={r.issuerUsd} />{r.valueFactor != null && r.valueFactor < 1 ? <> · {r.valueFactor.toFixed(4)} {d.underlying.symbol} per bond</> : null}</> : 'not shown right now'} />
      </div>}
      {r.sales.length > 0 && <div className="bond-offers">{r.sales.map(s => <SaleProgress key={`${s.venue}:${s.id}`} d={d} r={r} s={s} />)}</div>}
    </div>
  )
}

// An LBP round: every purchase paid its own price, so the round states the average (in
// face units at each purchase's time), its discount and yield, and the APR as bought.
function LbpRoundCards({ d, r }: { d: BondDashboard; r: BondRound }) {
  const now = useNow()
  const left = (Date.parse(r.maturityAt) - now) / 1000
  const dec = r.asset.decimals
  const sales = r.sales.filter(s => s.lbp)
  const unsold = sales.reduce((a, s) => a + BigInt(s.unsold), 0n).toString()
  const returned = sales.map(s => s.lbp!.returned).find(x => x != null)
  const sellBacks = sales.reduce((a, s) => a + s.lbp!.sellBacks, 0)
  const fees = sales.map(s => ({ asset: s.paymentAsset, raw: s.lbp!.fees }))
  const redeemedPct = num(r.issued, dec) > 0 ? num(r.redeemed, dec) / num(r.issued, dec) * 100 : null
  // The issue fee is charged on what the issuer puts in (issued + fee), as the pallet takes it.
  const feePct = r.issueFee !== '0' ? num(r.issueFee, dec) / (num(r.issued, dec) + num(r.issueFee, dec)) * 100 : null
  return (
    <div className="hdx-cards" style={{ marginTop: 10 }}>
      <Card k="Discount" v={pct(r.discountPct, 2)} s={r.salePrice != null ? <>{r.salePrice.toFixed(4)} {d.underlying.symbol} per bond on average · {pct(r.fixedYieldPct)} yield to maturity · {pct(r.avgAprPct)} APR</> : 'the price of a purchase is unknown, so there is no average'} />
      <Card k="Issued" v={<Face d={d} raw={r.issued} />} s={<>by <AddrPill account={r.issuer} noCopy />{feePct != null ? <> · plus a {Number(feePct.toFixed(2))}% issue fee, <span className="nowrap">{F.amount(r.issueFee, d.underlying.decimals)} {d.underlying.symbol}</span></> : null}</>} />
      <Card k="Sold" dot={roundColor(d, r.bondId)} v={<Face d={d} raw={r.soldForMoney} />} s={<>for {r.proceeds.map((p, i) => <span key={p.asset.assetId} className="nowrap">{i > 0 && ' + '}{F.amount(p.raw, p.asset.decimals)} {p.asset.symbol}</span>)}, including {fees.map((p, i) => <span key={i} className="nowrap">{i > 0 && ' + '}{F.amount(p.raw, p.asset.decimals)} {p.asset.symbol}</span>)} in fees · {F.int(r.buyers)} buyers{sellBacks ? ` · ${F.int(sellBacks)} ${sellBacks === 1 ? 'sale' : 'sales'} back to the pool` : ''}</>} />
      <Card k="Unsold" dot={UNSOLD_COLOR} v={<Face d={d} raw={unsold} />} s={returned ? <>returned to the Treasury on {bondDate(returned.at)}</> : 'still in the pool'} />
      <Card k="Redeemed" v={<Face d={d} raw={r.redeemed} />} s={r.redemptions ? <>{redeemedPct != null ? `${redeemedPct.toFixed(redeemedPct > 99.9 ? 2 : 1)}% of all bonds` : ''}{r.lastRedemptionAt ? <> · last on {bondDate(r.lastRedemptionAt)}</> : null}</> : left > 0 ? 'possible from maturity' : 'none yet'} />
      <Card k="Owed to holders" v={<Face d={d} raw={r.publicOutstanding ?? r.outstanding} />} s={r.publicOutstanding != null ? <>outside the Treasury · worth <Usd v={r.publicUsd} /> now{r.issuerHeld != null && r.issuerHeld !== '0' ? <> · the Treasury’s own <Face d={d} raw={r.issuerHeld} /></> : null}</> : <>includes the Treasury’s own: the holder list does not add up right now, so the split is not shown</>} />
    </div>
  )
}

function RoundsSection({ d }: { d: BondDashboard }) {
  return (
    <>
      <SecTitle title="Rounds" subtitle="each bond the Treasury issued, newest first" />
      {[...d.rounds].reverse().map(r => <RoundCard key={r.bondId} d={d} r={r} />)}
    </>
  )
}

// 3. the yield a purchase locked in, day by day, at each sale's fixed price
interface YieldLine { key: string; label: string; color: string; dashed: boolean; aprOn: (dayEndMs: number) => number | null; from: string; to: string }
function yieldLines(d: BondDashboard, now: number): YieldLine[] {
  const out: YieldLine[] = []
  for (const r of d.rounds) {
    const maturity = Date.parse(r.maturityAt)
    // Sales of one round on the same terms (USDT and USDC at one price) are one line.
    const groups = new Map<string, BondSale[]>()
    // Fixed-price offers only: an LBP's purchases each paid their own price (its own section).
    for (const s of r.sales) if (s.fixedYieldPct != null && s.lbp == null) {
      const k = `${s.kind}:${s.price?.toFixed(9)}`
      ;(groups.get(k) ?? groups.set(k, []).get(k)!).push(s)
    }
    for (const [k, list] of groups) {
      const s = list[0]
      const opened = Math.min(...list.map(x => Date.parse(x.openedAt)))
      const ended = Math.max(...list.map(x => x.endedAt ? Date.parse(x.endedAt) : now))
      const oldMaturity = s.fromRound != null ? Date.parse(d.rounds.find(x => x.round === s.fromRound)?.maturityAt ?? '') : NaN
      const pays = list.map(x => x.paymentAsset.symbol).join(' / ')
      out.push({
        key: `${r.bondId}:${k}`,
        label: s.kind === 'rollover' ? `${roundName(r)} rollover` : `${roundName(r)} · ${pays}`,
        color: s.kind === 'rollover' ? ROLLOVER_COLOR : roundColor(d, r.bondId), dashed: s.kind === 'rollover',
        aprOn: dayEnd => {
          const at = Math.min(dayEnd, ended)
          const from = Number.isFinite(oldMaturity) ? Math.max(at, oldMaturity) : at
          return maturity > from ? s.fixedYieldPct! * YEAR_MS / (maturity - from) : null
        },
        from: new Date(opened).toISOString().slice(0, 10), to: new Date(ended).toISOString().slice(0, 10),
      })
    }
  }
  return out
}
function YieldSection({ d, narrow }: { d: BondDashboard; narrow: boolean }) {
  const now = useNow()
  const lines = yieldLines(d, now)
  if (!lines.length) return null
  const first = lines.map(l => l.from).sort()[0], last = lines.map(l => l.to).sort().reverse()[0]
  const days = dayGrid(first, last)
  const series: AreaSeries[] = lines.map(l => ({
    key: l.key, label: l.label, color: l.color, dashed: l.dashed,
    values: days.map(day => day >= l.from && day <= l.to ? l.aprOn(Date.parse(day + 'T00:00:00Z') + DAY_MS) : null),
  }))
  const vals = series.flatMap(s => s.values).filter((v): v is number => v != null)
  const hi = Math.max(0, ...vals)
  const step = hi > 20 ? 5 : 2
  const ticks: number[] = []
  for (let v = 0; v <= Math.ceil(hi / step) * step; v += step) ticks.push(v)
  const bought = new Map(d.rounds.map(r => [r.bondId, d.fillDays.filter(f => f.bondId === r.bondId && f.kind === 'sale')]))
  return (
    <>
      <SecTitle title="APR by purchase day" subtitle="what buyers locked in on each day of a sale" />
      <div className="pf-card">
        <ChartLegend items={series.map(s => ({ label: s.label, color: s.color, dashed: s.dashed }))} />
        <MultiLineChart buckets={days} series={series} h={narrow ? 320 : 200} yFmt={v => `${v.toFixed(1)}%`} refLine={null} yTicks={ticks} markLast />
        <div className="hdx-cards">
          {d.rounds.filter(r => !lbpRound(r)).map(r => {
            const fills = bought.get(r.bondId) ?? []
            const w = fills.reduce((s, f) => s + num(f.bonds), 0)
            const avg = w > 0 ? fills.reduce((s, f) => s + (f.aprPct ?? 0) * num(f.bonds), 0) / w : null
            return <Card key={r.bondId} k={roundName(r)} dot={roundColor(d, r.bondId)} v={pct(r.fixedYieldPct, 4)}
              s={<>fixed yield · {pct(r.aprAtOpenPct)} APR on the first day{avg != null ? <>, {pct(avg)} on average</> : null}{r.sales.some(s => s.kind === 'rollover') ? <> · rollover {r.sales.filter(s => s.kind === 'rollover').map(s => pct(s.aprAtOpenPct)).join(' / ')} APR</> : null}</>} />
          })}
        </div>
        <div className="hdx-note">The price stays the same during a sale, so a later buyer gets the same yield in less time: a higher APR. These figures count 1 {paySymbols(d) || 'unit'} as 1 {d.underlying.symbol}.</div>
      </div>
    </>
  )
}

// 4. sale progress over time and the redemption timeline
function FlowSection({ d, narrow, kind }: { d: BondDashboard; narrow: boolean; kind: 'sold' | 'redeemed' }) {
  const now = useNow()
  const dec = d.underlying.decimals
  const firstIdx = d.days.findIndex(x => Object.keys(x[kind]).length > 0)
  let lastIdx = -1
  d.days.forEach((x, i) => { if (Object.keys(x[kind]).length > 0) lastIdx = i })
  const title = kind === 'sold' ? 'Sales per day' : 'Redemptions per day'
  // An LBP sale ran a day or two: the LBP chart above shows it fill by fill, so a
  // daily bar chart of it says nothing more.
  if (kind === 'sold' && anyLbp(d)) return null
  if (firstIdx < 0) return kind === 'redeemed' ? (<><SecTitle title={title} /><div className="pf-card"><div className="hdx-note" style={{ marginTop: 0 }}>No bond has been redeemed yet. Redemptions open when the first round matures.</div></div></>) : null
  const from = Math.max(0, firstIdx - (kind === 'redeemed' ? 2 : 0))
  const to = Math.min(d.days.length - 1, lastIdx + 3)
  const rows = d.days.slice(from, to + 1)
  const every = Math.max(1, Math.ceil(rows.length / (narrow ? 4 : 10)))
  // A span that crosses a year names it on every axis label.
  const multiYear = rows.length > 0 && rows[0].day.slice(0, 4) !== rows[rows.length - 1].day.slice(0, 4)
  const axisLabel = (day: string) => (multiYear ? `${mdLabel(day)} ’${day.slice(2, 4)}` : mdLabel(day))
  const shown = d.rounds.filter(r => kind === 'sold' || Date.parse(r.maturityAt) <= now)
  const totals = new Map(d.rounds.map(r => [r.bondId, num(kind === 'sold' ? r.offered : r.issued, dec)]))
  const running = new Map<number, number>()
  for (const x of d.days.slice(0, from)) for (const [id, raw] of Object.entries(x[kind])) running.set(Number(id), (running.get(Number(id)) ?? 0) + num(raw, dec))
  const columns: StackColumn[] = rows.map((x, i) => {
    for (const [id, raw] of Object.entries(x[kind])) running.set(Number(id), (running.get(Number(id)) ?? 0) + num(raw, dec))
    const snap = new Map(running)
    return {
      key: x.day, label: i % every === 0 ? axisLabel(x.day) : '',
      segments: shown.map(r => ({ key: String(r.bondId), label: roundName(r), color: roundColor(d, r.bondId), value: num(x[kind][String(r.bondId)] ?? '0', dec) })),
      tip: (
        <>
          <span className="t-d">{mdLabel(x.day)}, {x.day.slice(0, 4)}</span>
          {shown.filter(r => x[kind][String(r.bondId)] || (snap.get(r.bondId) ?? 0) > 0).map(r => {
            const tot = totals.get(r.bondId) ?? 0, cum = snap.get(r.bondId) ?? 0
            return <TipRow key={r.bondId} color={roundColor(d, r.bondId)} label={roundName(r)} value={`${F.amount(x[kind][String(r.bondId)] ?? '0', dec)} · ${tot > 0 ? (cum / tot * 100).toFixed(1) : '—'}% ${kind === 'sold' ? 'of the offers' : 'of all bonds'} by then`} />
          })}
        </>
      ),
    }
  })
  return (
    <>
      <SecTitle title={title} subtitle={kind === 'sold' ? `bonds sold${d.rounds.some(r => r.rolledOver !== '0') ? ', rollovers included' : ''}` : `bonds exchanged for ${d.underlying.symbol}, the Treasury’s own included`} />
      <div className="pf-card">
        <ChartLegend items={shown.map(r => ({ label: `${roundName(r)}${kind === 'redeemed' ? ` · matured ${bondDate(r.maturityAt)}` : ''}`, color: roundColor(d, r.bondId) }))} />
        {/* Every column at its true height: a bond chart's tallest day (a round's sale, the
            Treasury redeeming what it kept) is the story, never a clamped outlier. */}
        <StackedColumnChart columns={columns} h={narrow ? 300 : 170} yFmt={tick} clamp={false} />
        {kind === 'redeemed' && (
          <div className="hdx-cards">
            {shown.map(r => {
              const issued = num(r.issued, dec), red = num(r.redeemed, dec)
              const m = Date.parse(r.maturityAt)
              let within = 0
              for (const x of d.days) if (Date.parse(x.day + 'T00:00:00Z') <= m + DAY_MS) within += num(x.redeemed[String(r.bondId)] ?? '0', dec)
              return <Card key={r.bondId} k={roundName(r)} dot={roundColor(d, r.bondId)} v={issued > 0 ? `${(red / issued * 100).toFixed(2)}%` : '—'}
                s={<>of <span className="nowrap">{F.amount(r.issued, dec)} {d.underlying.symbol}</span> redeemed · {issued > 0 ? `${(within / issued * 100).toFixed(1)}%` : '—'} by the day after maturity · <span className="nowrap">{F.amount(r.publicOutstanding ?? r.outstanding, dec)} {d.underlying.symbol}</span> still owed to holders</>} />
            })}
          </div>
        )}
      </div>
    </>
  )
}

// 4b. each LBP sale as it ran — the pool's price curve and every fill
function LbpSection({ d, narrow }: { d: BondDashboard; narrow: boolean }) {
  const rounds = [...d.rounds].reverse().filter(lbpRound)
  if (!rounds.length) return null
  const sym = d.underlying.symbol
  return (
    <>
      <SecTitle title="LBP sales" subtitle={`the pool’s price during each sale, in ${sym} per bond`} />
      {rounds.flatMap(r => r.sales.filter(s => s.lbp).map(s => {
        const l = s.lbp!
        const faces = l.curve.map(c => c.face).filter((v): v is number => v != null)
        const buys = l.fills.filter(f => f.side === 'buy' && f.face != null)
        const below = buys.filter(f => f.face! < 1).reduce((a, f) => a + f.bonds, 0)
        const total = buys.reduce((a, f) => a + f.bonds, 0)
        const withheld = l.reconciled === false || !l.curve.length
        return (
          <div className="pf-card lbp-sale" key={`${r.bondId}:${s.id}`} id={`lbp-round-${r.round}`}>
            <div className="sec-title-row" style={{ marginTop: 0 }}>
              <h3 className="sec-title" style={{ margin: 0 }}>
                <i className="bond-dot" style={{ background: roundColor(d, r.bondId) }} />{roundName(r)} <AssetChip asset={r.asset} />
                {' '}<span style={MUTED_SUB}>· {l.startAt ? lbpTime(Date.parse(l.startAt)) : '—'} → {l.endAt ? lbpTime(Date.parse(l.endAt)) : 'open'} UTC</span>
              </h3>
            </div>
            <ChartLegend items={[
              ...(withheld ? [] : [{ label: `Pool price (${sym} per bond)`, color: LBP_SPOT_COLOR }]),
              { label: 'Purchase', color: LBP_BUY_COLOR },
              ...(l.sellBacks ? [{ label: 'Sold back', color: LBP_SELL_COLOR }] : []),
              { label: `Paid back at maturity · 1 ${sym}`, color: 'var(--text-low)', dashed: true },
            ]} />
            <LbpSaleChart label={roundName(r)} lbp={l} maturityAt={r.maturityAt} faceSymbol={sym} paySymbol={s.paymentAsset.symbol} bondSymbol={r.asset.symbol} narrow={narrow} h={narrow ? 280 : 220} />
            <div className="hdx-cards">
              <Card k="Opened at" v={faces.length ? `${faces[0].toFixed(4)} ${sym}` : '—'} s={<>per bond{l.curve[0]?.pay != null ? <> · {l.curve[0].pay!.toPrecision(4)} {s.paymentAsset.symbol}</> : null}</>} />
              <Card k="Closed at" v={faces.length ? `${faces[faces.length - 1].toFixed(4)} ${sym}` : '—'} s={<>per bond · low {faces.length ? Math.min(...faces).toFixed(4) : '—'}, high {faces.length ? Math.max(...faces).toFixed(4) : '—'}</>} />
              <Card k="Average paid" v={s.avgFacePrice != null ? `${s.avgFacePrice.toFixed(4)} ${sym}` : '—'} s={<>per bond · {s.avgPrice != null ? `${s.avgPrice.toPrecision(4)} ${s.paymentAsset.symbol}` : '—'} · {pct(s.discountPct, 2)} discount</>} />
              <Card k="Average APR" v={pct(s.avgAprPct)} s={<>{F.int(buys.length)} purchases · {total > 0 ? `${(Math.floor(below / total * 1000) / 10).toFixed(1)}%` : '—'} of the bonds bought below 1 {sym}</>} />
            </div>
            <div className="hdx-note">
              {withheld
                ? <>The price line is not shown because a trade is missing from our data. The trades we have are shown. </>
                : null}
              Each dot is a purchase, or a sale back to the pool; a bigger dot is more bonds. A dot above the 1 {sym} line paid more than the bond pays back. Prices include the {s.lbp!.feePct}% fee.
            </div>
          </div>
        )
      }))}
    </>
  )
}

// 5. the round the buyers, holders and activity below show — one page-level selector
function RoundPicker({ d, r }: { d: BondDashboard; r: BondRound }) {
  return (
    <div className="bond-round-picker">
      <span className="muted">Buyers, holders and activity of</span>
      <div className="seg-bar" role="group" aria-label="Round shown below">
        {[...d.rounds].reverse().map(x => (
          <button key={x.bondId} type="button" className={`seg-btn${x.bondId === r.bondId ? ' active' : ''}`} aria-pressed={x.bondId === r.bondId}
            onClick={() => setQuery({ round: x.round === d.rounds[d.rounds.length - 1].round ? null : String(x.round), page: null, hpage: null, bpage: null })}>
            {roundName(x)} · {bondDate(x.maturityAt)}
          </button>
        ))}
      </div>
    </div>
  )
}

// 5b. who bought the selected round in its sales
const BUYERS_SHOWN = 10
function BuyersSection({ d, r }: { d: BondDashboard; r: BondRound }) {
  const page = Number(useQueryValue('bpage', '0')) || 0
  const b = r.buyerStats
  if (!b || !b.purchases) return null
  const pages = Math.max(1, Math.ceil(b.top.length / BUYERS_SHOWN))
  const shown = b.top.slice(page * BUYERS_SHOWN, (page + 1) * BUYERS_SHOWN)
  const lbp = lbpRound(r)
  return (
    <>
      <SecTitle title="Buyers" subtitle={<>{roundName(r)} · largest first{b.top.length < b.buyers ? ` · the ${F.int(b.top.length)} largest of ${F.int(b.buyers)}` : ''}</>} />
      <div className="hdx-cards bond-buyer-cards">
        <Card k="Buyers" v={F.int(b.buyers)} s={<>in {F.int(b.purchases)} purchases{lbp && b.sellers ? <> · {F.int(b.sellers)} sold some back</> : null}</>} />
        <Card k="Median purchase" v={<Face d={d} raw={b.medianPurchase} />} s={<>largest <Face d={d} raw={b.largestPurchase} /></>} />
        <Card k="Top 10 buyers" v={F.share(b.top10SharePct != null ? b.top10SharePct / 100 : null)} s="of the bonds sold" />
      </div>
      <div className="panel">
        <table className="tbl ice-rank">
          <thead><tr><th>Buyer</th><th className="r">{lbp ? 'Bonds kept' : 'Bonds bought'}</th><th className="r">Trades</th><th className="r">Paid</th><th className="r">Price</th><th className="r">APR</th></tr></thead>
          <tbody>
            {!shown.length ? <EmptyRow cols={6}>No purchases</EmptyRow> : shown.map(x => (
              <tr key={x.account.accountId}>
                <td data-label="Buyer"><AddrPill account={x.account} noCopy /></td>
                <td data-label={lbp ? 'Bonds kept' : 'Bonds bought'} className="r mono"><Face d={d} raw={x.bonds} /></td>
                <td data-label="Trades" className="r mono">{F.int(x.fills)}</td>
                <td data-label="Paid" className="r mono">{x.paid.length ? x.paid.map(p => <div key={p.asset.assetId}><AssetAmount asset={p.asset} raw={p.raw} /></div>) : '—'}</td>
                <td data-label="Price" className="r mono">{x.facePrice != null ? `${x.facePrice.toFixed(4)} ${d.underlying.symbol}` : '—'}</td>
                <td data-label="APR" className="r mono">{pct(x.aprPct)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {pages > 1 && <Pager page={page} totalPages={pages} onPage={p => setQuery({ bpage: p > 0 ? String(p) : null })} />}
      <div className="hdx-note">{lbp ? 'Bonds sold back are already subtracted. Price and APR are averages of a buyer’s purchases.' : 'Price and APR are averages of a buyer’s purchases, after the 0.1% fee.'}</div>
    </>
  )
}

// 6. who holds them — the asset page's own holder list, of the selected round
function HoldersSection({ d, r }: { d: BondDashboard; r: BondRound }) {
  const page = Number(useQueryValue('hpage', '0')) || 0
  const list = r.holders?.list ?? []
  const pages = Math.max(1, Math.ceil(list.length / HOLDERS_SHOWN))
  const shown = list.slice(page * HOLDERS_SHOWN, (page + 1) * HOLDERS_SHOWN)
  return (
    <>
      <SecTitle title="Holders" subtitle={<>{roundName(r)} · largest first · <Link to={paths.holders(r.bondId)}>all {F.int(r.holders?.holderCount ?? 0)} holders</Link></>} />
      <div className="panel">
        <table className="tbl ice-rank">
          <thead><tr><th>Holder</th><th className="r">Bonds</th><th className="r">Worth now</th><th className="r">Share</th></tr></thead>
          <tbody>
            {!shown.length ? <EmptyRow cols={4}>{r.holders ? 'No holders' : 'The holders could not be read right now'}</EmptyRow> : shown.map((h, i) => (
              <tr key={h.account?.accountId ?? h.tag?.tagId ?? i}>
                <td data-label="Holder">{h.tag ? <TagGroupPill tag={h.tag} /> : h.account ? <AddrPill account={h.account} noCopy /> : '—'}</td>
                <td data-label="Bonds" className="r mono"><Face d={d} raw={h.balance} /></td>
                <td data-label="Worth now" className="r mono"><Usd v={h.valueUsd ?? null} /></td>
                <td data-label="Share" className="r mono muted">{F.share(h.share ?? null)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {pages > 1 && <Pager page={page} totalPages={pages} onPage={p => setQuery({ hpage: p > 0 ? String(p) : null })} />}
    </>
  )
}

// 7. every act on the selected round's bond
interface ActKind { v: string; label: string; type: string; action?: string }
/** The kinds of act a round's activity filter offers: a rollover only where a sale was one, a sell back only where an LBP sold it. */
function bondActivityKinds(d: Pick<BondDashboard, 'rounds'>): ActKind[] {
  const sales = d.rounds.flatMap(r => r.sales)
  return [
    { v: '', label: 'All activity', type: 'all' },
    { v: 'purchases', label: 'Purchases', type: 'bond', action: 'Purchase' },
    ...(sales.some(s => s.kind === 'rollover') ? [{ v: 'rollovers', label: 'Rollovers', type: 'bond', action: 'Rollover' }] : []),
    ...(sales.some(s => s.lbp != null) ? [{ v: 'sellbacks', label: 'Sold back', type: 'bond', action: 'SellBack' }] : []),
    { v: 'transfers', label: 'Transfers', type: 'transfer' },
    { v: 'redemptions', label: 'Redemptions', type: 'bond', action: 'Redeem' },
  ]
}
function ActivitySection({ d, r, narrow }: { d: BondDashboard; r: BondRound; narrow: boolean }) {
  const now = useNow()
  const page = usePageParam()
  const size = narrow ? ACTIVITY_PAGE_NARROW : ACTIVITY_PAGE
  const kindParam = useQueryValue('kind', '')
  const KINDS = bondActivityKinds(d)
  const kind = KINDS.find(k => k.v === kindParam) ?? KINDS[0]
  const src = useAssetActivity(r.bondId, kind.type, page * size, kind.action, true, undefined, undefined, undefined, undefined, size)
  const rows = src.data ?? []
  return (
    <>
      <div className="sec-title-row">
        <h2 className="sec-title">Activity <span style={MUTED_SUB}>· {roundName(r)} · newest first</span></h2>
        <select className="activity-action" value={kind.v} onChange={e => setQuery({ kind: e.target.value || null, page: null })} aria-label="Kind">
          {KINDS.map(k => <option key={k.v} value={k.v}>{k.label}</option>)}
        </select>
      </div>
      <ActivityTable rows={rows} now={now} live={page === 0} anchorRef={src.anchorRef} loading={src.isFetching && rows.length === 0} pending={src.isPlaceholderData} pageSize={size} error={src.error} onRetry={() => { void src.refetch() }} />
      <Pager page={page} totalPages={page + (rows.length >= size ? 2 : 1)} hasNext={rows.length >= size} onPage={p => setQuery({ page: p > 0 ? String(p) : null })} />
    </>
  )
}

// 8. the accounts behind it
function AccountsSection({ d }: { d: BondDashboard }) {
  const p = d.pot
  return (
    <>
      <SecTitle title="Accounts" subtitle={`who issues and sells the bonds, and who holds the ${d.underlying.symbol} for them`} />
      <div className="panel">
        <table className="tbl">
          <thead><tr><th>Role</th><th>Account</th></tr></thead>
          <tbody>
            {d.accounts.map(a => (
              <tr key={a.account.accountId + a.role}>
                <td data-label="Role">{a.role}</td>
                <td data-label="Account"><AddrPill account={a.account} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="hdx-note">
        The Bonds pot holds <Face d={d} raw={p.balance} />{p.reconciled === true ? <>, exactly what is owed on all bonds not yet redeemed.</> : p.reconciled === false ? <> but <Face d={d} raw={p.outstanding} /> is owed: the two do <b>not</b> match right now.</> : <> (the balance could not be checked right now).</>}
      </div>
    </>
  )
}

function BondsSkeleton({ lbp }: { lbp: boolean }) {
  return (
    <>
      <ChartSkeleton h={78} />
      <SecTitle title="Rounds" /><ChartSkeleton h={260} />
      <SecTitle title={lbp ? 'LBP sales' : 'APR by purchase day'} /><ChartSkeleton h={220} />
      <SecTitle title="Holders" />
      <div className="panel"><table className="tbl"><tbody><TableSkeleton cols={4} rows={6} mobileCols={2} /></tbody></table></div>
    </>
  )
}

function SelectedRound({ d, narrow }: { d: BondDashboard; narrow: boolean }) {
  const r = useSelectedRound(d)
  if (!r) return null
  return (
    <>
      <RoundPicker d={d} r={r} />
      <BuyersSection d={d} r={r} />
      <HoldersSection d={d} r={r} />
      <ActivitySection d={d} r={r} narrow={narrow} />
    </>
  )
}

export function Bonds({ family }: { family: string }) {
  const { data, isError, refetch } = useBondDashboard(family)
  // A round linked from elsewhere (an activity page's #round-N, an LBP's #lbp-round-N)
  // is scrolled to once the page holds it: the router lands a new page at the top.
  const hash = typeof window === 'undefined' ? '' : window.location.hash
  useEffect(() => {
    const id = hash.slice(1)
    if (data && /^(lbp-)?round-\d+$/.test(id)) document.getElementById(id)?.scrollIntoView({ block: 'start' })
  }, [data, hash])
  const narrow = useMediaQuery(NARROW)
  const now = useNow()
  const fam = bondFamilyUi(family)
  const title = data?.family.title ?? fam?.title ?? 'Bonds'
  useDocumentTitle(title)
  const sym = data?.underlying.symbol ?? family.toUpperCase()
  const appUrl = data?.family.appUrl ?? fam?.appUrl ?? null
  return (
    <div className="wrap ice-page juicer-page bonds-page">
      {appUrl && (
        <div className="ext-link-row">
          <a className="ext-link" href={appUrl} target="_blank" rel="noopener noreferrer">Open in the Hydration app</a>
        </div>
      )}
      <div className="page-head">
        <Crumbs items={[{ label: 'Home', to: paths.dashboard() }, { label: 'Assets', to: paths.assets() }, { label: title }]} />
        <h1 className="page-title">{title} <span className="sub">{(data ? anyLbp(data) : bondFamilyUi(family)?.lbpPayment != null) ? `one-year bonds sold for ${data ? paySymbols(data) || 'DOT' : bondFamilyUi(family)?.lbpPayment}, paid back as 1 ${sym} each` : `bonds sold at a discount and paid back as 1 ${sym} each on a fixed date`}</span></h1>
      </div>
      <AssetFamilyNav />
      {!narrow && <Intro narrow={false} d={data} family={family} />}
      {isError
        ? <LoadError title={`Couldn’t load the ${title} dashboard`} onRetry={() => { void refetch() }} />
        : !data ? <BondsSkeleton lbp={bondFamilyUi(family)?.lbpPayment != null} /> : (
          <>
            <Ribbon d={data} />
            {narrow && <Intro narrow d={data} family={family} />}
            <div className="ice-asof">
              {data.asOfBlock != null
                ? <>As of <Link to={paths.block(data.asOfBlock)} className="hash">block {F.int(data.asOfBlock)}</Link> · <Ago ts={data.generatedAt} now={now} /></>
                : 'The current bond data is unavailable right now.'}
            </div>
            {!data.rounds.length ? <div className="pf-card"><div className="hdx-note" style={{ marginTop: 0 }}>{data.asOfBlock == null ? 'The current bond data is unavailable right now.' : 'No bonds have been issued yet.'}</div></div> : (
              <>
                <RoundsSection d={data} />
                <YieldSection d={data} narrow={narrow} />
                <LbpSection d={data} narrow={narrow} />
                <FlowSection d={data} narrow={narrow} kind="sold" />
                <FlowSection d={data} narrow={narrow} kind="redeemed" />
                <SelectedRound d={data} narrow={narrow} />
                <AccountsSection d={data} />
              </>
            )}
          </>
        )}
    </div>
  )
}

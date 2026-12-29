import { useId, useState } from 'react'
import type { ReactNode } from 'react'
import { F, Amt, Usd, AssetIcon, AddrPill, healthFactorDisplay } from '../ui'
import { Link, paths } from '../../router'
import { useMoneyMarketEarned, useMoneyMarketHistories, useMoneyMarketHistory, useYields } from '../../hooks/usePositions'
import type { AccountRef, AccountRewardsProgram, MoneyMarketEarned, MoneyMarketEarnedMarket, MoneyMarketHistory, MoneyMarketHistoryMarket, MoneyMarketPosition, AssetRef, LooperPositionRef, ReserveYield, RewardsProgramStage } from '../../types'
import { YieldHover } from './YieldHover'
import { ReserveRate } from './ReserveRate'
import { useRevenueHollarColor } from '../../hooks/useRevenueHollarColor'
import type { YieldRow } from './yieldFormat'
import { BorrowHistoryCharts } from './BorrowHistory'
import { defisimSupportsMarket, defisimUrl } from '../../utils/defisim'
import { borrowCards, claimedIncentivesUsd, marketEarned, netApy, netEarnedRows, netEarnedUsd, programmeNotice, rawHeld, reserveEarnedIndex, reserveRows, yieldsWithoutProgramme } from './borrowMath'
import type { BorrowCardSpec } from './borrowMath'
import { closedLoopers, looperArea } from './borrowAreas'
import { leverageOf, looperStatus } from './looperState'

// One holder's money-market footprint: the address its history is read by, the
// account pill a tag names it with, and its current per-market positions (empty
// when only history remains).
export interface BorrowArea {
  address: string
  account?: AccountRef
  markets: MoneyMarketPosition[]
  /** The address DefiSim opens this holder's markets for. */
  defisimAddress?: string
  /** The off-chain PRIME programme as this holder meets it (the account detail's `rewardsProgram`). */
  rewardsProgram?: AccountRewardsProgram
  /** The Looper position these markets belong to; the area's address is its contract. */
  looper?: LooperPositionRef
}

// Borrow tab: one card per (account or Looper position × isolated market) — never
// blended across accounts, positions or markets — with the current position, APYs, yield and incentives,
// and the area's history (supplied/borrowed, health factor, cumulative yield).
// A lone card opens with its details and history; with several, every card
// starts as its summary (header, LTV bar, KPIs) and opens on request. History is
// read per account and only for an open card — except an area with no current
// market, whose cards come from its history and so read it up front.
export function BorrowTab({ areas, showOwner }: { areas: BorrowArea[]; showOwner?: boolean }) {
  // The Net earned hover marks HOLLAR interest in HOLLAR's resolved colour (paidRows).
  useRevenueHollarColor()
  const yields = useYields(areas.length > 0)
  const ownHistory = useMoneyMarketHistory(showOwner ? null : (areas.find(a => !a.looper)?.address || null))
  const historyOnly = areas.map(a => !a.markets.length && !!a.address)
  const derived = useMoneyMarketHistories(areas.map((a, i) => (historyOnly[i] ? a.address : null)))
  // The collapse rule counts every card, so it waits for the history-derived ones:
  // deciding early would open a card that a late area then outnumbers.
  if (derived.some((q, i) => historyOnly[i] && q.isLoading)) {
    return <div className="bw-tab"><div className="bw-card bw-card-loading mm-card" aria-busy="true"><span className="muted">Loading history…</span></div></div>
  }
  // An account's closed Looper positions, known once its own history is read.
  const closed = showOwner ? [] : closedLoopers(ownHistory.data?.loopers, areas)
  const perArea = areas.map((a, i) => borrowCards(a.markets, historyOnly[i] ? derived[i].data : undefined))
  const single = perArea.reduce((n, c) => n + c.length, 0) === 1 && !closed.length
  return (
    <div className="bw-tab">
      {areas.map((a, i) => perArea[i].length > 0 && (
        <BorrowAreaCards key={a.address || `agg${i}`} area={a} cards={perArea[i]} yields={yields.data?.moneyMarket} yieldsLoading={yields.isLoading} showOwner={showOwner} defaultOpen={single} />
      ))}
      {closed.length > 0 && <ClosedLoopers loopers={closed} yields={yields.data?.moneyMarket} yieldsLoading={yields.isLoading} />}
    </div>
  )
}

type MarketYields = Record<string, Record<string, ReserveYield>> | undefined

// The Looper positions the account holds and has emptied: one read each, so none is
// made until they are asked for.
function ClosedLoopers({ loopers, yields, yieldsLoading }: { loopers: LooperPositionRef[]; yields: MarketYields; yieldsLoading: boolean }) {
  const [open, setOpen] = useState(false)
  const id = useId()
  return (
    <>
      <DisclosureRule open={open} onToggle={() => setOpen(o => !o)} controls={id}>
        {open ? 'Hide' : 'Show'} {loopers.length} closed Looper position{loopers.length === 1 ? '' : 's'}
      </DisclosureRule>
      {open && <div id={id} className="bw-tab">{loopers.map(l => <ClosedLooper key={l.contract.accountId} looper={l} yields={yields} yieldsLoading={yieldsLoading} />)}</div>}
    </>
  )
}

function ClosedLooper({ looper, yields, yieldsLoading }: { looper: LooperPositionRef; yields: MarketYields; yieldsLoading: boolean }) {
  const history = useMoneyMarketHistory(looper.contract.address)
  if (history.isLoading) return <div className="bw-card bw-card-loading mm-card" aria-busy="true"><span className="muted">Loading history…</span></div>
  const cards = borrowCards([], history.data)
  if (!cards.length) {
    return (
      <section className="mm-market-section bw-card bw-closed">
        <header className="bw-head"><LooperTitle looper={looper} /><LooperPair looper={looper} /><span className="bw-head-end"><span className="badge bw-closed-badge">closed</span></span></header>
        <div className="mm-card bw-body"><div className="bw-reserves muted" style={{ fontSize: 12 }}>{history.isError ? 'History could not be loaded.' : 'It was open too briefly to have a history.'}</div></div>
      </section>
    )
  }
  return <BorrowAreaCards area={looperArea(looper, [])} cards={cards} yields={yields} yieldsLoading={yieldsLoading} defaultOpen={false} />
}

function LooperTitle({ looper, id }: { looper: LooperPositionRef; id?: string }) {
  return (
    <h3 id={id} className="mm-title bw-title">
      <Link to={paths.account(looper.contract.address)} title="This position has its own contract. Its loan is separate from the account’s other loans">Looper position #{looper.id}</Link>
    </h3>
  )
}

const PairAsset = ({ a }: { a: AssetRef }) => <><AssetIcon assetId={a.assetId} iconAssetId={a.iconAssetId} iconAssetIds={a.iconAssetIds} symbol={a.symbol} size={14} parachainId={a.parachainId} origin={a.origin} /> {a.symbol}</>

// What the position holds and owes, and the way it bets when one of the two is a dollar.
function LooperPair({ looper }: { looper: LooperPositionRef }) {
  const { pair } = looper
  if (!pair) return <span className="mm-title-note">lend &amp; borrow</span>
  const bet = pair.side === 'long' ? pair.collateral : pair.debt
  return (
    <span className="mm-title-note" title={`Holds ${pair.collateral.symbol}, borrows ${pair.debt.symbol}`}>
      <PairAsset a={pair.collateral} /> / <PairAsset a={pair.debt} />{pair.side && <> · {pair.side} {bet.symbol}</>}
    </span>
  )
}

function BorrowAreaCards({ area, cards, yields, yieldsLoading, showOwner, defaultOpen }: {
  area: BorrowArea
  cards: BorrowCardSpec[]
  yields: MarketYields
  yieldsLoading: boolean
  showOwner?: boolean
  defaultOpen: boolean
}) {
  // Every market DefiSim knows gets its own link, opened on that market (each
  // is isolated, so a simulation is always about one). Closed markets (no
  // current position) have nothing to simulate.
  const defisimFor = (marketKey: string) => {
    const pos = area.markets.find(m => m.marketKey === marketKey && m.defiSimSupported)
    if (!pos || !defisimSupportsMarket(marketKey)) return undefined
    return pos.simAccount ?? area.defisimAddress
  }
  return (
    <>
      {cards.map(c => (
        <BorrowCard key={c.marketKey} spec={c} area={area} yields={yields?.[c.marketKey]} yieldsLoading={yieldsLoading}
          owner={showOwner ? area.account : undefined} defaultOpen={defaultOpen}
          defisimAddress={defisimFor(c.marketKey)} />
      ))}
    </>
  )
}

/**
 * A disclosure drawn as a quiet full-width rule with its label centred on it: the
 * whole row is the button, so it reads as a seam in the card rather than a
 * control bolted onto it. The chevron turns with the state.
 */
function DisclosureRule({ open, onToggle, controls, meta, sub, children }: {
  open: boolean
  onToggle: () => void
  controls: string
  meta?: ReactNode
  /** The nested variant (inside the details), a step quieter. */
  sub?: boolean
  children: ReactNode
}) {
  return (
    <button type="button" className={`bw-rule${sub ? ' bw-rule-sub' : ''}`} aria-expanded={open} aria-controls={controls} onClick={onToggle}>
      <span className="bw-rule-pill">
        <span className="bw-rule-label">{children}</span>
        {meta && <span className="bw-rule-meta">{meta}</span>}
        <svg className="bw-rule-chev" viewBox="0 0 10 6" width="10" height="6" aria-hidden="true" focusable="false">
          <path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    </button>
  )
}

// Non-primary market labels that map to a registered asset get its CDN icon
// next to the label (GIGAHDX → asset 67, BIL → asset 55 — the token each
// market is named after).
const MARKET_ICON_ASSET: Record<string, number> = { gigahdx: 67, bil: 55 }

// Net earned and its two sides are the User Revenue facts of this market (the
// tab's and the header stat's own, sliced per market): what reached the account
// through an aToken it supplied here, plus the market's direct interest — the
// headline nets the borrow interest off, its hover keeps both sides.
const EARNED_TITLE = 'What the supplied tokens earned here (interest, their own yield and pool fees), minus the interest paid on debt. Incentives are not included.'
// The hover's plain-words footnote.
const NET_EARNED_NOTE = 'Each amount uses the price when it was earned. Incentives are not included.'

function earnedBasis(e: MoneyMarketEarned | undefined, h: MoneyMarketHistory | undefined): string {
  if (!e) return ''
  const from = h?.reserveHistoryFrom?.time ? h.reserveHistoryFrom.time.slice(0, 10) : `block ${F.int(e.fromBlock)}`
  const asOf = e.asOf ? ` to ${e.asOf.slice(0, 16).replace('T', ' ')} UTC` : ''
  // The header's holder-class rule (userRevenueHolders.ts): User Revenue counts USER accounts only, so a
  // protocol or custody account's card states its own class's facts and says which class and why.
  const cls = e.holderClass === 'protocol'
    ? ' This is a protocol account, so User Revenue does not count it.'
    : e.holderClass === 'unattributed'
      ? ' This account holds funds for others, so User Revenue counts this income for those users where they are known, not here.'
      : ''
  const partial = e.complete ? '' : ' Some months are still missing.'
  return ` Counted from ${from}${asOf}, at the prices of that time.${cls}${partial}`
}

const UNCLAIMED_TITLE = 'Unclaimed: what claiming now would pay, at current prices. It is part of the account’s Value, not of Supplied.'
const CLAIMED_TITLE = 'Claimed: each claim at its price at the time.'

const PROGRAMME_STAGE_LABEL: Record<RewardsProgramStage, string> = { pending: 'claimable soon', closed: 'being processed', accruing: 'this round (est.)' }

/**
 * The off-chain PRIME programme on the main market's card: whether the holder
 * earns and what it has earned that is not claimable yet (in no value — it moves
 * into Unclaimed once its root is accepted on the distributor).
 */
function ProgrammeStat({ rp }: { rp: AccountRewardsProgram }) {
  const notEarning = rp.accounts.filter(a => a.status === 'not-earning')
  const stages = rp.accounts.flatMap(a => a.stages)
  const sym = rp.rewardAsset.symbol
  const ends = rp.endsAt ? ` Ends ${rp.endsAt.slice(0, 10)}.` : ''
  const assets = rp.assets?.length ? rp.assets.join(', ') : 'HUSDC, HUSDT'
  const title = `Extra ${sym} for supplying ${assets}, counted in daily rounds. A round can be claimed after a waiting period. An account with more than $${rp.maxHollarDebtUsd} of HOLLAR debt earns nothing.${ends} Updated ${rp.asOf.slice(0, 16).replace('T', ' ')} UTC.`
  return (
    <Stat k={`${sym} rewards`} title={title} className="bw-kpi-programme">
      {notEarning.length
        ? <span className="bw-unpriced" title={notEarning.map(a => `${a.holder}: ${a.reason === 'hollar_debt' ? `HOLLAR debt of $${a.hollarDebtUsd ?? '?'} is above the $${rp.maxHollarDebtUsd} limit` : a.reason ?? 'not earning'}`).join('; ')}>not earning</span>
        : rp.accounts.some(a => a.status === 'earning') ? <span>earning</span> : <span className="muted">not listed</span>}
      {stages.map((st, i) => (
        <span key={`${st.stage}-${i}`} className="bw-inc-part" title={st.claimableAt ? `Claimable from ${st.claimableAt.slice(0, 16).replace('T', ' ')} UTC` : undefined}>
          {' · '}<span className="bw-inc-k">{PROGRAMME_STAGE_LABEL[st.stage]}</span>{st.amountUsd != null ? <Usd v={st.amountUsd} /> : <><Amt raw={st.amount} dec={rp.rewardAsset.decimals} /> {sym}</>}
        </span>
      ))}
    </Stat>
  )
}

function currentLtvPct(mm: MoneyMarketPosition): number {
  const collateral = Number(mm.totalCollateralBase)
  const debt = Number(mm.totalDebtBase)
  return collateral > 0 && debt > 0 ? debt / collateral * 100 : 0
}

// Current LTV against the liquidation threshold: the fill reaches the red mark
// exactly when the health factor reaches 1.
function BorrowRiskBar({ mm }: { mm: MoneyMarketPosition }) {
  const debtUsd = Number(mm.totalDebtBase) / 1e8
  if (debtUsd <= 0 || mm.healthFactor === 'unknown' || Number(mm.liquidationThreshold) <= 0) return null
  const ltvPct = currentLtvPct(mm)
  const liqPct = Number(mm.liquidationThreshold) / 100
  const fillPct = liqPct > 0 ? Math.min(100, ltvPct / liqPct * 100) : 0
  return (
    // A phone puts the labels under the bar rather than squeezing it.
    <div className="bw-risk" style={{ flexWrap: 'wrap' }}>
      <div className="mm-bar-track" style={{ flexBasis: 160 }} role="meter" aria-label={`${mm.market} current loan-to-value`}
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, ltvPct)}
        aria-valuetext={`${ltvPct.toFixed(1)}% current loan-to-value; liquidation threshold ${liqPct.toFixed(0)}%`}>
        <div className="mm-bar-fill" style={{ width: `${fillPct.toFixed(1)}%` }} />
        <div className="mm-bar-liq" />
      </div>
      <span className="bw-risk-lab"><span>loan-to-value {ltvPct.toFixed(1)}%</span><span className="muted">liquidation at {liqPct.toFixed(0)}%</span></span>
    </div>
  )
}

function Stat({ k, title, children, className }: { k: string; title?: string; children: ReactNode; className?: string }) {
  return <div className={`mm-stat${className ? ` ${className}` : ''}`} title={title}><span className="k">{k}</span><span className="v">{children}</span></div>
}

type HistState = { data: MoneyMarketHistory | undefined; market: MoneyMarketHistoryMarket | undefined; loading: boolean; requested: boolean; error: boolean }
type EarnedState = { data: MoneyMarketEarned | undefined; market: MoneyMarketEarnedMarket | null | undefined; loading: boolean; requested: boolean; error: boolean }

// A history-backed figure before its history is read: a dash that says why,
// or an ellipsis while it loads.
function pending(h: HistState): ReactNode | null {
  if (h.loading) return <span className="muted">…</span>
  if (!h.requested) return <span className="muted" title="No history">—</span>
  return null
}

function BorrowCard({ spec, area, yields: marketYields, yieldsLoading, owner, defaultOpen, defisimAddress }: {
  spec: BorrowCardSpec
  area: BorrowArea
  yields: Record<string, ReserveYield> | undefined
  yieldsLoading: boolean
  owner?: AccountRef
  defaultOpen: boolean
  defisimAddress?: string
}) {
  const [open, setOpen] = useState(defaultOpen)
  // The off-chain PRIME programme pays nothing to an account with HOLLAR debt above
  // its limit: no reserve rate or Net APY of its market's card carries the programme's
  // rate, and such an account that supplies the programme's assets there gets the
  // Hydration app's notice.
  const programme = area.rewardsProgram?.marketKey === spec.marketKey ? area.rewardsProgram : undefined
  const unpaid = !!programme?.accounts.some(a => a.status === 'not-earning')
  const yields = unpaid ? yieldsWithoutProgramme(marketYields) : marketYields
  const notice = programmeNotice(programme, spec.current?.reserves ?? [], marketYields)
  // Read whether or not the card is open: the KPI row (interest, claimed
  // incentives) is the collapsed card's summary and comes from the history, and
  // one read per account serves every market card of that account.
  const q = useMoneyMarketHistory(area.address || null)
  const hist: HistState = {
    data: q.data, market: q.data?.markets.find(m => m.marketKey === spec.marketKey),
    loading: q.isLoading && q.fetchStatus !== 'idle', requested: !!area.address, error: q.isError,
  }
  const eq = useMoneyMarketEarned(area.address || null)
  const earned: EarnedState = {
    data: eq.data, market: marketEarned(eq.data, spec.marketKey),
    loading: eq.isLoading && eq.fetchStatus !== 'idle', requested: !!area.address, error: eq.isError,
  }
  const mm = spec.current
  const isPrimary = spec.role === 'primary'
  const status = mm ? looperStatus(area.looper?.state) : null
  const iconAsset = MARKET_ICON_ASSET[spec.marketKey]
  const headingId = `bw-${(area.address || 'agg').slice(-10)}-${spec.marketKey}`.replace(/[^a-z0-9_-]/gi, '-')
  const detailsId = useId()
  const hf = mm ? healthFactorDisplay(mm.healthFactor) : null
  // One zoom window per card, shared by its two history charts and carried in the
  // URL: `zmm-<market>`, plus the address of a tag's member or a Looper position so two
  // cards' windows stay apart.
  const zoomKey = `zmm-${spec.marketKey}${owner || area.looper ? `-${area.address.slice(-6).toLowerCase()}` : ''}`
  return (
    <section className={`mm-market-section bw-card${mm ? '' : ' bw-closed'}`} aria-labelledby={headingId} data-market-key={spec.marketKey} data-address={area.address || undefined}>
      <header className="bw-head">
        {owner && <AddrPill account={owner} />}
        {area.looper
          ? <LooperTitle looper={area.looper} id={headingId} />
          : <h3 id={headingId} className="mm-title bw-title">{isPrimary ? spec.label : 'Money Market'}</h3>}
        {area.looper && isPrimary ? <LooperPair looper={area.looper} /> : <span className="mm-title-note">
          {isPrimary ? 'main market' : <>{iconAsset != null && <AssetIcon assetId={iconAsset} symbol={spec.label} size={14} />} {spec.label}</>} · lend &amp; borrow
        </span>}
        {status && <span className={`badge ${status.paused ? 'fail' : 'pending'}`}>{status.label}</span>}
        {spec.stakingBacked && <span className="mm-title-note bw-staking" title="Its value is counted once, in the account’s balances">collateral is staked HDX</span>}
        {!!mm?.unstatedCollateral?.length && <span className="mm-title-note bw-unstated" title="It came in before the explorer’s records begin, or has no price here. Supplied and Value still include it, using the market’s own figure.">{mm.unstatedCollateral.map(a => a.symbol).join(', ')} collateral not listed below</span>}
        <span className="bw-head-end">
          {mm && hf
            ? <span className="bw-hf" title={(mm.memberCount ?? 0) > 1 ? 'The lowest of these accounts. Below 1, the loan can be liquidated.' : 'Below 1, the loan can be liquidated.'}>
                <span className="bw-hf-k">{(mm.memberCount ?? 0) > 1 ? 'Lowest health factor' : 'Health factor'}</span><span className={`hf ${hf.cls}`}>{hf.label}</span>
              </span>
            : <span className="badge bw-closed-badge">closed</span>}
          {defisimAddress && <a className="ext-link bw-defisim" href={defisimUrl(defisimAddress, spec.marketKey)} target="_blank" rel="noopener noreferrer" title="See how price changes would affect this position">Open in DefiSim ↗</a>}
        </span>
      </header>
      <div className="mm-card bw-body">
        {mm && <BorrowRiskBar mm={mm} />}
        {status?.note && <div className="bw-notice" role="note">{status.note}</div>}
        {notice && <div className="bw-notice" role="note">{notice}</div>}
        <BorrowKpis mm={mm} looper={area.looper} yields={yields} yieldsLoading={yieldsLoading} hist={hist} earned={earned} programme={programme} />
        <DisclosureRule open={open} onToggle={() => setOpen(o => !o)} controls={detailsId} meta={open ? undefined : detailsMeta(spec, hist)}>
          {open ? 'Hide' : 'Show'} {area.address ? 'details & history' : 'assets'}
        </DisclosureRule>
        {open && (
          <div id={detailsId} className="bw-details">
            <BorrowReserves spec={spec} yields={yields} yieldsLoading={yieldsLoading} hist={hist} earned={earned} />
            {area.address && (
              <div className="bw-hist-body">
                {hist.loading ? <div className="bw-hist-loading muted" aria-busy="true">Loading history…</div>
                  : hist.error ? <div className="muted">History could not be loaded.</div>
                    : hist.data && hist.market ? <BorrowHistoryCharts history={hist.data} market={hist.market} address={area.address} zoomKey={zoomKey} />
                      : <div className="muted">No history for this market yet.</div>}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  )
}

// What a collapsed card holds: its reserve count and, once read, how far back the
// market's history reaches.
function detailsMeta(spec: BorrowCardSpec, hist: HistState): string {
  const held = (spec.current?.reserves ?? []).filter(r => rawHeld(r.supplied) || rawHeld(r.debt)).length
  const past = held ? 0 : (hist.market?.reserves.length ?? 0)
  const parts: string[] = []
  if (held) parts.push(`${held} asset${held === 1 ? '' : 's'}`)
  else if (past) parts.push(`${past} past asset${past === 1 ? '' : 's'}`)
  const first = hist.market?.points[0]
  const since = first != null ? hist.data?.dates[first.i]?.slice(0, 10) : undefined
  if (since) parts.push(`since ${since}`)
  return parts.join(' · ')
}

// An earned-read figure before it is read: an ellipsis while it loads, a dash
// that says why otherwise (no account behind the card, or a failed read).
function earnedPending(e: EarnedState): ReactNode | null {
  if (e.loading) return <span className="muted">…</span>
  if (!e.requested) return <span className="muted" title="No data">—</span>
  if (e.error || !e.data) return <span className="muted" title="Could not be loaded">—</span>
  return null
}

// Every unpriced hourly amount of the market, earned and paid alike, marks Net earned.
function earnedMarks(e: EarnedState): ReactNode {
  const unpriced = e.market?.unpriced ?? 0
  return <>
    {!e.data?.complete && <span className="bw-unpriced" title="Some months are still missing">*</span>}
    {unpriced > 0 && <span className="bw-unpriced" title="Some amounts had no known price at the time and are not included"> + unpriced</span>}
  </>
}

/**
 * Net earned (earned − interest paid) with both sides on hover: Earned and
 * Interest paid, then what each is made of — lending interest, token yield, pool
 * fees, other, each line by what earned it, and the borrow interest per reserve.
 */
function NetEarnedValue({ e }: { e: EarnedState }) {
  const p = earnedPending(e)
  if (p) return p
  const m = e.market
  if (!m) return <Usd v={0} />
  const rows = netEarnedRows(m, (label, usd) => `${label} · ${F.usd(usd)}`)
  return <>
    <YieldHover total={netEarnedUsd(m)} rows={rows} format={F.usd} title="Net earned in this market" totalLabel="Net earned"
      note={<>{NET_EARNED_NOTE} “in” names the supplied token it came through.</>} />
    {earnedMarks(e)}
  </>
}

const times = (v: number): string => `${Number(v.toFixed(v >= 10 ? 1 : 2))}×`

function BorrowKpis({ mm, looper, yields, yieldsLoading, hist, earned, programme }: { mm: MoneyMarketPosition | null; looper?: LooperPositionRef; yields: Record<string, ReserveYield> | undefined; yieldsLoading: boolean; hist: HistState; earned: EarnedState; programme?: AccountRewardsProgram }) {
  const claimed = claimedIncentivesUsd(hist.market)
  const rewards = (mm?.unclaimedRewards ?? []).filter(r => rawHeld(r.claimable))
  const pricedRewards = rewards.filter(r => r.claimableUsd != null)
  const unclaimedUsd = pricedRewards.reduce((s, r) => s + (r.claimableUsd ?? 0), 0)
  const basis = earnedBasis(earned.data, hist.data)
  const supplyUsd = mm ? Number(mm.totalSuppliedBase ?? mm.totalCollateralBase) / 1e8 : null
  const debtUsd = mm ? Number(mm.totalDebtBase) / 1e8 : null
  const leverage = mm && looper ? leverageOf(supplyUsd!, debtUsd!) : null
  // A holder the programme does not pay already reads `yields` without its rate (BorrowCard).
  const withoutProgramme = !!programme?.accounts.some(a => a.status === 'not-earning')
  const apy = mm ? netApy(mm.reserves ?? [], yields) : null
  const apyRows: YieldRow[] = apy && apy.netPct != null ? [
    { key: 'sb', label: 'Supply APY', pct: apy.supplyBasePct },
    ...(apy.supplyAccrualPct ? [{ key: 'sa', label: 'Token yield', note: 'earned by the tokens themselves', pct: apy.supplyAccrualPct }] : []),
    ...(apy.supplyIncentivePct ? [{ key: 'si', label: 'Supply incentives', pct: apy.supplyIncentivePct }] : []),
    ...(apy.borrowBasePct ? [{ key: 'bb', label: 'Borrow APY', pct: apy.borrowBasePct }] : []),
    ...(apy.borrowIncentivePct ? [{ key: 'bi', label: 'Borrow incentives', pct: apy.borrowIncentivePct }] : []),
  ] : []
  return (
    <div className="mm-summary bw-kpis">
      {mm && <>
        <Stat k="Supplied"><Usd v={supplyUsd} /></Stat>
        <Stat k="Borrowed">{debtUsd ? <Usd v={debtUsd} /> : '—'}</Stat>
        <Stat k="Net"><Usd v={supplyUsd! - debtUsd!} /></Stat>
        {leverage != null && <Stat k="Leverage" title={`Supplied divided by Net.${looper?.targetLeverage ? ` The position was opened for ${times(looper.targetLeverage)}. Prices move it up and down.` : ''}`}>
          {times(leverage)}{looper?.state?.status === 'building' && looper.targetLeverage ? <span className="muted bw-target">of {times(looper.targetLeverage)}</span> : null}
        </Stat>}
        <Stat k="Net APY" title={`Yearly rate on Net: what the supply earns minus what the debt costs, at current rates.${withoutProgramme ? ' The PRIME rewards are left out, because this account does not earn them.' : ''}${!yieldsLoading && apy?.netPct == null ? ' Unknown: a rate or price is missing.' : ''}`}>
          {yieldsLoading ? <span className="muted">…</span>
            : <YieldHover total={apy?.netPct ?? null} rows={apyRows} title="Net APY"
                note="Each part is its share of Net (supplied minus borrowed)." />}
        </Stat>
      </>}
      <Stat k="Net earned" title={EARNED_TITLE + basis} className="bw-kpi-earned"><NetEarnedValue e={earned} /></Stat>
      {programme && <ProgrammeStat rp={programme} />}
      <Stat k="Incentives" title={`${CLAIMED_TITLE} ${UNCLAIMED_TITLE}`} className="bw-kpi-inc">
        <span className="bw-inc">
          <span className="bw-inc-part"><span className="bw-inc-k">claimed</span>{pending(hist) ?? (claimed ? <><Usd v={claimed.usd} />{claimed.unpriced > 0 && <span className="bw-unpriced" title={`${claimed.unpriced} claim${claimed.unpriced === 1 ? ' has no known price and is' : 's have no known price and are'} not included`}> + {claimed.unpriced} unpriced</span>}</> : '—')}</span>
          <span className="bw-inc-sep">/</span>
          <span className="bw-inc-part"><span className="bw-inc-k">unclaimed</span>{!mm ? '—' : pricedRewards.length ? <Usd v={unclaimedUsd} />
            : rewards.length ? rewards.map((r, i) => <span key={`${r.asset.assetId}-${i}`}>{i > 0 ? ' · ' : ''}<Amt raw={r.claimable} dec={r.asset.decimals} /> {r.asset.symbol}</span>) : <Usd v={0} />}</span>
        </span>
      </Stat>
    </div>
  )
}

// Current reserves first; the ones held only in the past wait behind a toggle
// that always starts closed.
function BorrowReserves({ spec, yields, yieldsLoading, hist, earned }: { spec: BorrowCardSpec; yields: Record<string, ReserveYield> | undefined; yieldsLoading: boolean; hist: HistState; earned: EarnedState }) {
  const [showClosed, setShowClosed] = useState(false)
  const closedId = useId()
  const all = reserveRows(spec, hist.market, earned.data ? reserveEarnedIndex(earned.market) : undefined)
  if (!all.length) return null
  const closedCount = all.filter(r => r.closed).length
  const rows = all.filter(r => !r.closed || showClosed)
  const anySupply = rows.some(r => rawHeld(r.supplied))
  const anyDebt = rows.some(r => rawHeld(r.debt))
  const anyInterest = rows.some(r => r.interest != null)
  return (
    <div className="bw-reserves" id={closedId}>
      {rows.length > 0 && (
        <div className="bw-tbl-wrap">
        <table className="tbl bw-tbl">
          <thead>
            <tr>
              <th>Asset</th>
              {anySupply && <><th className="r">Supplied</th><th className="r">Supply APY</th><th>Collateral</th></>}
              {anyDebt && <><th className="r">Borrowed</th><th className="r">Borrow APY</th></>}
              {anyInterest && <th className="r" title={`What each supplied token earned, and the interest paid on debt in it.${earnedBasis(earned.data, hist.data)}`}>Earned / Paid</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map(r => {
              const y = yields?.[String(r.asset.assetId)]
              const hasS = rawHeld(r.supplied), hasD = rawHeld(r.debt)
              return (
                <tr key={r.asset.assetId} className={r.closed ? 'bw-row-closed' : undefined}>
                  <td data-label="Asset">
                    <Link to={paths.asset(r.asset.assetId)} className="trade-leg bw-asset">
                      <AssetIcon assetId={r.asset.assetId} iconAssetId={r.asset.iconAssetId} iconAssetIds={r.asset.iconAssetIds} symbol={r.asset.symbol} size={18} parachainId={r.asset.parachainId} origin={r.asset.origin} />
                      <span className="mono">{r.asset.symbol}</span>
                    </Link>
                    {r.closed && <span className="muted bw-closed-note">past</span>}
                  </td>
                  {anySupply && <>
                    <td data-label="Supplied" className={`r mono${hasS ? '' : ' bw-nil'}`}>{hasS ? <><Amt raw={r.supplied} dec={r.asset.decimals} /> <span className="muted bw-usd"><Usd v={r.suppliedUsd} /></span></> : '—'}</td>
                    <td data-label="Supply APY" className={`r${hasS ? '' : ' bw-nil'}`}>{hasS ? <ReserveRate y={y} side="supply" loading={yieldsLoading} /> : '—'}</td>
                    <td data-label="Collateral" className={hasS ? undefined : 'bw-nil'}>{hasS ? (r.collateral ? <span className="badge ok mm-collateral-badge">collateral</span> : <span className="muted">no</span>) : '—'}</td>
                  </>}
                  {anyDebt && <>
                    <td data-label="Borrowed" className={`r mono${hasD ? '' : ' bw-nil'}`}>{hasD ? <><Amt raw={r.debt} dec={r.asset.decimals} /> <span className="muted bw-usd"><Usd v={r.debtUsd} /></span></> : '—'}</td>
                    <td data-label="Borrow APY" className={`r${hasD ? '' : ' bw-nil'}`}>{hasD ? <ReserveRate y={y} side="borrow" loading={yieldsLoading} /> : '—'}</td>
                  </>}
                  {anyInterest && (
                    <td data-label="Earned / Paid" className="r mono bw-interest"
                      title={r.interest ? `Earned ${F.usd(r.interest.earnedUsd)} · paid ${F.usd(r.interest.paidUsd)}` : undefined}>
                      {r.interest ? <>
                        <span className={r.interest.earnedUsd ? 'bw-earned' : 'muted'}><Usd v={r.interest.earnedUsd} /></span>
                        <span className="muted"> / </span>
                        <span className={r.interest.paidUsd ? 'bw-paid' : 'muted'}><Usd v={r.interest.paidUsd} /></span>
                      </> : '—'}
                    </td>
                  )}
                </tr>
              )
            })}
          </tbody>
        </table>
        </div>
      )}
      {closedCount > 0 && (
        <DisclosureRule sub open={showClosed} onToggle={() => setShowClosed(v => !v)} controls={closedId}>
          {showClosed ? 'Hide past assets' : `Show ${closedCount} past asset${closedCount === 1 ? '' : 's'}`}
        </DisclosureRule>
      )}
    </div>
  )
}

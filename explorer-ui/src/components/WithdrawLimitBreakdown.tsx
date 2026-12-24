import { useState } from 'react'
import type { ReactNode } from 'react'
import { useWithdrawBreakdown } from '../hooks/useExplorerData'
import { Link, paths } from '../router'
import { AddrPill, Ago, AssetAmount, ChartSkeleton, compactAmount, Dash, EmptyRow, F, LoadError, Num, Pager, pendingRows, TableSkeleton, Usd } from './ui'
import { DashboardSectionTitle as SecTitle } from './DashboardPrimitives'
import { fmtPct, routeLabel } from '../utils/security'
import type { WithdrawBreakdownAccount, WithdrawBreakdownLink, WithdrawBreakdownQuery, WithdrawBreakdownReady, WithdrawBreakdownRow } from '../types'

// What uses the global withdraw limit (its accumulator) right now: every block
// that changed it since it last stood at zero, each block's exact net split over
// the transfers that caused it, and what of each the decay has left. Read from the
// API's ledger (/explorer/security/withdraw-limit), which follows the chain within
// a refresh cycle.

const PAGE = 25

const DIRS: { v: WithdrawBreakdownQuery['dir']; label: string }[] = [
  { v: 'all', label: 'Both ways' },
  { v: 'out', label: 'Withdrawals' },
  { v: 'in', label: 'Arrivals' },
]
const KINDS: { v: WithdrawBreakdownQuery['kind']; label: string }[] = [
  { v: 'transfers', label: 'Transfers' },
  { v: 'fees', label: 'Fees' },
  { v: 'all', label: 'Everything' },
]
const SORTS: { v: WithdrawBreakdownQuery['sort']; label: string }[] = [
  { v: 'remaining', label: 'Largest now' },
  { v: 'time', label: 'Newest' },
]

function hrefOf(link: WithdrawBreakdownLink): string {
  switch (link.kind) {
    case 'activity': return paths.activityDetail(link.slug, link.id)
    case 'extrinsic': return paths.extrinsic(link.id)
    case 'event': return paths.event(link.id)
    default: return paths.block(link.height)
  }
}

function SignedHdx({ v, approx }: { v: number; approx?: boolean }) {
  return (
    <span className="mono" title={approx ? 'Estimate: its block had several transfers, split by hourly prices' : undefined}>
      {approx && <span className="muted">≈</span>}{v > 0 ? '+' : v < 0 ? '−' : ''}<Num v={Math.abs(v)} />
    </span>
  )
}

function Card({ label, value, sub, tone }: { label: string; value: ReactNode; sub: ReactNode; tone?: string }) {
  return (
    <div className="hdx-card">
      <div className="hk">{label}</div>
      <div className="hv" style={tone ? { color: tone } : undefined}>{value}</div>
      <div className="hs">{sub}</div>
    </div>
  )
}

function sinceText(d: WithdrawBreakdownReady): string {
  switch (d.span.startKind) {
    case 'zero': return 'since the amount used was last zero'
    case 'genesis': return 'since the limit started'
    case 'decayed': return 'with older ones, now under 0.01%, added as one sum'
    default: return 'as far back as the data goes'
  }
}

function Summary({ d, now }: { d: WithdrawBreakdownReady; now: number }) {
  const t = d.totals
  const from = d.span.fromTimestampMs ? new Date(d.span.fromTimestampMs).toISOString() : null
  return (
    <>
      <div className="hdx-cards">
        <Card label="Withdrawals still counted" value={<>+<Num v={t.outflowHdx} suffix=" HDX" /></>}
          sub={<Usd v={d.hdxUsd != null ? t.outflowHdx * d.hdxUsd : null} />} tone="var(--sky)" />
        <Card label="Arrivals taken off" value={<>−<Num v={t.inflowHdx} suffix=" HDX" /></>}
          sub={t.feesHdx > 0 ? <><Num v={t.feesHdx} suffix=" HDX" /> of it from fees</> : <>they free up the limit</>} tone="var(--green)" />
        <Card label="Used now" value={<Num v={d.valueHdx} suffix=" HDX" />}
          sub={<>{fmtPct(d.usagePct)} of the {compact(d.limitHdx)} HDX limit</>} />
        <Card label="Counted from" value={from ? <Ago ts={from} now={now} /> : <Dash />}
          sub={<>{F.int(d.span.changes)} blocks {sinceText(d)}</>} />
      </div>
      <div className="hdx-note sec-wl-sum">
        <span className="mono">+{compact(t.outflowHdx)} − {compact(t.inflowHdx)}{d.span.openingHdx > 0 ? <> + {compact(d.span.openingHdx)} older</> : null} = {compact(d.valueHdx)} HDX</span>
        {' '}used at block {F.int(d.asOfBlock)}.
        {t.unexplainedHdx !== 0 && <> {signedCompact(t.unexplainedHdx)} HDX of it has no known cause and is listed under Everything.</>}
      </div>
    </>
  )
}

const compact = (v: number): string => compactAmount(v)
const signedCompact = (v: number): string => (v < 0 ? '−' : '+') + compactAmount(Math.abs(v))

function AccountTable({ title, rows, tone, sign }: { title: string; rows: WithdrawBreakdownAccount[]; tone: string; sign: '+' | '−' }) {
  return (
    <div>
      <div className="sec-sub">{title}</div>
      <div className="panel">
        <table className="tbl sec-tbl sec-wl-acc">
          <thead><tr><th>Account</th><th className="r">Counts now</th><th className="r">Share</th></tr></thead>
          <tbody>
            {!rows.length ? <EmptyRow cols={3}>None</EmptyRow> : rows.map(a => (
              <tr key={a.account.accountId}>
                <td data-label="Account"><AddrPill account={a.account} /></td>
                <td data-label="Counts now" className="r">
                  <span className="mono" style={{ color: tone }}>{sign}<Num v={a.remainingHdx} /></span>
                  <span className="muted mono sec-usd"><Usd v={a.remainingUsd} />{a.contributions > 1 ? ` · ${F.int(a.contributions)} transfers` : ''}</span>
                </td>
                <td data-label="Share" className="r">
                  <span className="sec-wl-share" title={`${a.sharePct}% of this side`}>
                    <span className="sec-wl-bar" aria-hidden="true"><i style={{ width: `${Math.min(100, Math.max(1, a.sharePct))}%`, background: tone }} /></span>
                    <span className="mono sec-wl-pct">{fmtPct(a.sharePct, 1)}</span>
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function ContributionRow({ r, now }: { r: WithdrawBreakdownRow; now: number }) {
  const out = r.direction === 'out'
  return (
    <tr>
      <td data-label="When"><Link to={hrefOf(r.link)} className="hash"><Ago ts={r.timestamp} now={now} /></Link></td>
      <td data-label="Flow" className="mono" style={{ color: out ? 'var(--sky)' : 'var(--green)' }}>{out ? '+ out' : '− in'}</td>
      <td data-label="Route" className="sec-wl-route">{routeLabel(r)}</td>
      <td data-label="Account" className={r.account ? undefined : 'cell-empty'}>{r.account ? <AddrPill account={r.account} /> : <Dash />}</td>
      <td data-label="Amount" className="r">
        {r.asset && r.amount ? <AssetAmount asset={r.asset} raw={r.amount} /> : <Dash />}
        {r.operations > 1 && <span className="muted mono sec-usd">{F.int(r.operations)} movements</span>}
      </td>
      <td data-label="At first" className="r">
        <SignedHdx v={r.valueHdx} />
        <span className="muted mono sec-usd"><Usd v={r.valueUsd} /></span>
      </td>
      <td data-label="Counts now" className="r">
        <SignedHdx v={r.remainingHdx} approx={!r.exact} />
        <span className="muted mono sec-usd"><Usd v={r.remainingUsd} /></span>
      </td>
    </tr>
  )
}

function Seg<T extends string>({ label, options, value, onChange }: { label: string; options: { v: T; label: string }[]; value: T; onChange: (v: T) => void }) {
  return (
    <div className="seg-bar" role="group" aria-label={label}>
      {options.map(o => (
        <button key={o.v} type="button" aria-pressed={value === o.v} className={`seg-btn${value === o.v ? ' active' : ''}`} onClick={() => onChange(o.v)}>{o.label}</button>
      ))}
    </div>
  )
}

function BreakdownSkeleton({ note }: { note?: string }) {
  return (
    <>
      <SecTitle title="What uses the limit now" subtitle={note} />
      <ChartSkeleton h={92} />
      <div className="panel"><table className="tbl sec-tbl"><tbody><TableSkeleton cols={7} rows={6} /></tbody></table></div>
    </>
  )
}

export function WithdrawLimitBreakdown({ now }: { now: number }) {
  const [dir, setDir] = useState<WithdrawBreakdownQuery['dir']>('all')
  const [kind, setKind] = useState<WithdrawBreakdownQuery['kind']>('transfers')
  const [sort, setSort] = useState<WithdrawBreakdownQuery['sort']>('remaining')
  const [page, setPage] = useState(0)
  const { data, isError, refetch, isPlaceholderData } = useWithdrawBreakdown({ dir, kind, sort, offset: page * PAGE, limit: PAGE })
  if (isError && !data) {
    return (
      <>
        <SecTitle title="What uses the limit now" />
        <LoadError card="pf-card" title="Couldn’t load what uses the limit" onRetry={() => { void refetch() }} />
      </>
    )
  }
  if (!data) return <BreakdownSkeleton />
  if (data.status === 'unconfigured') return null
  if (data.status !== 'ready') return <BreakdownSkeleton note="still loading, this can take a minute" />
  const d = data
  const pages = Math.max(1, Math.ceil(d.total / PAGE))
  const reset = <T,>(set: (v: T) => void) => (v: T) => { set(v); setPage(0) }

  return (
    <>
      <SecTitle title="What uses the limit now" subtitle={`as of block ${F.int(d.asOfBlock)}`} />
      <div className="pf-card">
        <Summary d={d} now={now} />
      </div>

      <SecTitle title="Accounts" subtitle="how much of the limit their transfers use now" />
      <div className="sec-split">
        <AccountTable title="Withdrawals (+)" rows={d.accounts.outflow} tone="var(--sky)" sign="+" />
        <AccountTable title="Arrivals (−)" rows={d.accounts.inflow} tone="var(--green)" sign="−" />
      </div>

      <SecTitle title="What was counted" subtitle={`${F.int(d.total)} ${kind === 'fees' ? 'fee payments' : kind === 'all' ? 'entries' : 'transfers'}`} />
      <div className="sec-wl-controls">
        <Seg label="Direction" options={DIRS} value={dir} onChange={reset(setDir)} />
        <Seg label="Kind" options={KINDS} value={kind} onChange={reset(setKind)} />
        <Seg label="Order" options={SORTS} value={sort} onChange={reset(setSort)} />
      </div>
      <div className="panel">
        <table className="tbl sec-tbl sec-wl-tbl">
          <thead>
            <tr>
              <th>When</th><th>Flow</th><th>Route</th><th>Account</th><th className="r">Amount</th>
              <th className="r">At first<span className="th-sub">HDX</span></th>
              <th className="r">Counts now<span className="th-sub">HDX</span></th>
            </tr>
          </thead>
          <tbody {...pendingRows(isPlaceholderData)}>
            {!d.rows.length ? <EmptyRow cols={7}>Nothing here uses the limit now</EmptyRow>
              : d.rows.map(r => <ContributionRow key={`${r.blockHeight}:${r.kind}:${r.extrinsicIndex ?? ''}:${r.eventIndex ?? ''}`} r={r} now={now} />)}
          </tbody>
        </table>
      </div>
      {pages > 1 && <Pager page={page} totalPages={pages} onPage={setPage} />}

      <div className="hdx-note sec-wl-note">
        Every amount shrinks over time: <em>at first</em> is what the chain counted, <em>counts now</em> is what is left of it.
        Fees paid in another asset than HDX take some off too. ≈ marks an estimate.
      </div>
    </>
  )
}

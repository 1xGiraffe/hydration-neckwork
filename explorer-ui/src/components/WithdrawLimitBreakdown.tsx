import { useState } from 'react'
import type { ReactNode } from 'react'
import { useWithdrawBreakdown } from '../hooks/useExplorerData'
import { Link, paths } from '../router'
import { AddrPill, Ago, AssetAmount, ChartSkeleton, compactAmount, Dash, EmptyRow, F, LoadError, Num, Pager, pendingRows, TableSkeleton, Usd } from './ui'
import { DashboardSectionTitle as SecTitle } from './DashboardPrimitives'
import { fmtPct, routeLabel } from '../utils/security'
import type { WithdrawBreakdownAccount, WithdrawBreakdownLink, WithdrawBreakdownQuery, WithdrawBreakdownReady, WithdrawBreakdownRow } from '../types'

// What the global withdraw limit's accumulator is made of right now: every block
// that changed it since it last stood at zero, each block's exact net split over
// the transfers that caused it, and what of each the decay has left. Read from the
// API's ledger (/explorer/security/withdraw-limit), which follows the chain within
// a refresh cycle.

const PAGE = 25

const DIRS: { v: WithdrawBreakdownQuery['dir']; label: string }[] = [
  { v: 'all', label: 'Both ways' },
  { v: 'out', label: 'Outflow' },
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
    <span className="mono" title={approx ? 'Split from its block by hourly prices: approximate' : undefined}>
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
    case 'zero': return 'since it last stood at zero'
    case 'genesis': return 'since it was first written'
    case 'decayed': return 'older changes keep under 0.01% and are carried as one balance'
    default: return 'as far back as the chain state reaches'
  }
}

function Summary({ d, now }: { d: WithdrawBreakdownReady; now: number }) {
  const t = d.totals
  const from = d.span.fromTimestampMs ? new Date(d.span.fromTimestampMs).toISOString() : null
  return (
    <>
      <div className="hdx-cards">
        <Card label="Outflow still counted" value={<>+<Num v={t.outflowHdx} suffix=" HDX" /></>}
          sub={<><Usd v={d.hdxUsd != null ? t.outflowHdx * d.hdxUsd : null} /> of withdrawals and sends, after decay</>} tone="var(--sky)" />
        <Card label="Arrivals still offsetting" value={<>−<Num v={t.inflowHdx} suffix=" HDX" /></>}
          sub={<>deposits and returns{t.feesHdx > 0 ? <>, <Num v={t.feesHdx} /> of it fees</> : null}</>} tone="var(--green)" />
        <Card label="Held now" value={<Num v={d.valueHdx} suffix=" HDX" />}
          sub={<>{fmtPct(d.usagePct)} of the {compact(d.limitHdx)} HDX limit</>} />
        <Card label="Reconstructed from" value={from ? <Ago ts={from} now={now} /> : <Dash />}
          sub={<>{F.int(d.span.changes)} changed blocks {sinceText(d)}</>} />
      </div>
      <div className="hdx-note sec-wl-sum">
        <span className="mono">+{compact(t.outflowHdx)} − {compact(t.inflowHdx)}{d.span.openingHdx > 0 ? <> + {compact(d.span.openingHdx)} carried</> : null} = {compact(d.valueHdx)} HDX</span>
        {' '}— the lines below sum to the chain&apos;s own figure at block {F.int(d.asOfBlock)}{Math.abs(t.roundingHdx) > 0 ? <>, to within {F.int(Math.round(Math.abs(t.roundingHdx) * 1e12))} planck (10⁻¹² HDX) of integer rounding</> : null}.
        {t.unexplainedHdx !== 0 && <> {signedCompact(t.unexplainedHdx)} HDX is not explained by any operation the events show, and is listed as such.</>}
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
          <thead><tr><th>Account</th><th className="r">Held now</th><th className="r">Share</th></tr></thead>
          <tbody>
            {!rows.length ? <EmptyRow cols={3}>None</EmptyRow> : rows.map(a => (
              <tr key={a.account.accountId}>
                <td data-label="Account"><AddrPill account={a.account} /></td>
                <td data-label="Held now" className="r">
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
      <td data-label="Then" className="r">
        <SignedHdx v={r.valueHdx} />
        <span className="muted mono sec-usd"><Usd v={r.valueUsd} /></span>
      </td>
      <td data-label="Held now" className="r">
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
      <SecTitle title="What the accumulator holds" subtitle={note} />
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
        <SecTitle title="What the accumulator holds" />
        <LoadError card="pf-card" title="Couldn’t load the accumulator’s breakdown" onRetry={() => { void refetch() }} />
      </>
    )
  }
  if (!data) return <BreakdownSkeleton />
  if (data.status === 'unconfigured') return null
  if (data.status !== 'ready') return <BreakdownSkeleton note="reconstructing from chain history — about a minute after a restart" />
  const d = data
  const pages = Math.max(1, Math.ceil(d.total / PAGE))
  const reset = <T,>(set: (v: T) => void) => (v: T) => { set(v); setPage(0) }

  return (
    <>
      <SecTitle title="What the accumulator holds" subtitle={`as of block ${F.int(d.asOfBlock)} · ${F.int(d.span.changes)} changed blocks`} />
      <div className="pf-card">
        <Summary d={d} now={now} />
      </div>

      <SecTitle title="Accounts" subtitle="what each account's transfers still hold, after decay" />
      <div className="sec-split">
        <AccountTable title="Outflow (+)" rows={d.accounts.outflow} tone="var(--sky)" sign="+" />
        <AccountTable title="Arrivals (−)" rows={d.accounts.inflow} tone="var(--green)" sign="−" />
      </div>

      <SecTitle title="Contributions" subtitle={`${F.int(d.total)} ${kind === 'fees' ? 'fee payments' : kind === 'all' ? 'contributions' : 'transfers'}`} />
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
              <th className="r">Then<span className="th-sub">HDX</span></th>
              <th className="r">Held now<span className="th-sub">HDX</span></th>
            </tr>
          </thead>
          <tbody {...pendingRows(isPlaceholderData)}>
            {!d.rows.length ? <EmptyRow cols={7}>Nothing on this side holds any of the accumulator</EmptyRow>
              : d.rows.map(r => <ContributionRow key={`${r.blockHeight}:${r.kind}:${r.extrinsicIndex ?? ''}:${r.eventIndex ?? ''}`} r={r} now={now} />)}
          </tbody>
        </table>
      </div>
      {pages > 1 && <Pager page={page} totalPages={pages} onPage={setPage} />}

      <div className="hdx-note sec-wl-note">
        How this is read: the chain keeps one figure and the time it last changed, so its history is walked back one change at a time,
        and each block&apos;s own effect is exact — the new figure less the old one after the pallet&apos;s decay. Carried forward, a
        contribution shrinks with every later decay step, which is what <em>held now</em> shows. Within a block the effect is split over
        the operations the runtime counts: withdrawals and sends into bridge or sibling-chain accounts add; arrivals and returns subtract;
        a fee paid in a non-native asset subtracts too, because only its deposit is counted. One operation in a block takes the
        block&apos;s exact figure ({fmtPct(d.totals.exactPct, 1)} of what is held now). Several are split by their value at the
        hour&apos;s close — the chain prices through its ten-minute oracle, which is not indexed — and are marked ≈. Anything the
        operations do not explain is listed, never folded away.
      </div>
    </>
  )
}

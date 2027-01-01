import { DashboardSectionTitle as SecTitle } from './DashboardPrimitives'
import { AddrPill, Ago, F } from './ui'
import { Link, paths } from '../router'
import { useOracleWatch } from '../api/oracles'
import type { OracleSenderRow, OracleWatch } from '../api/oracles'
import { DeviationTile } from './OracleRanges'
import { eventText, notableDeviations, outOfRange, rangeUsedPct } from './oracleFormat'
import { fmtDuration } from '../utils/security'
import { parseUtcTimestamp } from '../utils/time'

// The Security overview's oracle section: the prices that have used up half of their
// usual range or more, the feeds that jump or have stopped, and the last crossings.
// Every price is on the Oracles page (OracleRanges).

/** What to say while no price stands out: the furthest one, and how far it could still go. */
function furthestText(w: OracleWatch): string {
  const top = w.deviations[0], used = top && rangeUsedPct(top)
  if (used == null) return 'No price stands out.'
  return `No price stands out. The furthest is ${top.name}, which has used ${Math.round(used)}% of its usual range.`
}

/** How long a crossing lasted, or where the price stands while its alert is still open. */
function crossingState(w: OracleWatch, e: OracleWatch['recent'][number]): string {
  if (e.endedAt) return `for ${fmtDuration(parseUtcTimestamp(e.endedAt) - parseUtcTimestamp(e.startedAt))}`
  const row = e.kind === 'deviation' ? w.deviations.find(r => r.id === e.id) : undefined
  return row && !outOfRange(row) ? 'back in range' : 'still going on'
}

const gasLeft = (days: number): string => (days * 24 < 1 ? 'less than an hour' : `about ${fmtDuration(Math.round(days * 24) * 3_600_000)}`)

/** Whether the accounts that send the prices can go on paying for it: the ones that soon cannot, else the one that stops first. */
function Senders({ w }: { w: OracleWatch }) {
  const low = w.senders.filter(s => s.low)
  const first = w.senders.find(s => s.daysLeft != null)
  const feeds = ({ feeds: f }: OracleSenderRow) => (f.length > 3 ? `${f.slice(0, 2).join(', ')} and ${f.length - 2} more` : f.join(', '))
  if (!first) return null
  return (
    <p className={`ow-line${low.length ? ' is-out' : ''}`}>
      {low.length
        ? low.map(s => <span key={s.account.accountId}><AddrPill account={s.account} noCopy /> sends {feeds(s)} and has gas for {gasLeft(s.daysLeft!)}. </span>)
        : `Every account that sends these prices has gas for at least ${gasLeft(first.daysLeft!).replace('about ', '')}.`}
    </p>
  )
}

function Crossings({ w, now }: { w: OracleWatch; now: number }) {
  if (!w.recent.length) return null
  return (
    <ul className="ow-recent" aria-label={`Alerts of the last ${w.rules.rangeDays} days`}>
      {w.recent.slice(0, 6).map(e => (
        <li key={`${e.kind === 'jitter' ? e.feedId : e.id}:${e.startedAt}`}>
          <span className="ow-when"><Ago ts={e.startedAt} now={now} /></span>
          <span>{eventText(e)}</span>
          <span className="muted">{crossingState(w, e)}</span>
        </li>
      ))}
    </ul>
  )
}

export function OracleWatchPanel({ now }: { now: number }) {
  const { data } = useOracleWatch()
  if (!data) return null
  const w = data.watch
  if (!w) {
    return (
      <>
        <SecTitle title="Oracle prices" />
        <div className="pf-card hdx-note">Learning each asset&apos;s usual range from past prices. This takes a few minutes after a restart. <Link className="sec-inline-link" to={paths.oracles()}>See all oracles →</Link></div>
      </>
    )
  }
  const rows = notableDeviations(w.deviations)
  const all = w.deviations.length
  const out = rows.filter(outOfRange).length
  const silent = w.silence.filter(f => f.silent)
  const jumping = w.jitter.filter(f => f.episode)
  return (
    <>
      <SecTitle title="Oracle prices" subtitle={out ? `${F.int(out)} of ${F.int(all)} away from their usual distance to the market` : `all ${F.int(all)} at their usual distance to the market`} />
      <div className="pf-card">
        {rows.length ? <div className="ow-grid">{rows.map(r => <DeviationTile key={r.id} row={r} />)}</div> : <p className="ow-line">{furthestText(w)}</p>}
        <p className={`ow-line${jumping.length ? ' is-out' : ''}`}>
          {jumping.length
            ? jumping.map(f => (
              <span key={f.feedId}><Link className="sec-inline-link" to={paths.oracle(f.feedId)}>{f.label}</Link> is jumping back and forth, {f.now.pathPct.toFixed(2)}% in {w.rules.jitterHours} hours. </span>
            ))
            : `None of the ${F.int(w.jitter.length)} stable and pool feeds is jumping back and forth.`}
        </p>
        <p className={`ow-line${silent.length ? ' is-out' : ''}`}>
          {silent.length
            ? silent.map(f => (
              <span key={f.feedId}><Link className="sec-inline-link" to={paths.oracle(f.feedId)}>{f.label}</Link> has not updated for {fmtDuration(now - parseUtcTimestamp(f.updatedAt))}, far longer than usual. </span>
            ))
            : `None of the ${F.int(w.silence.length)} feeds in use has been quiet for far longer than usual.`}
        </p>
        <Senders w={w} />
        <Crossings w={w} now={now} />
        <div className="hdx-note" style={{ marginTop: 12 }}>
          {rows.length > 0 && <>Only prices past half of their usual range are shown; the shaded part is that range, over the last {w.rules.rangeDays} days.{' '}</>}
          <Link className="sec-inline-link" to={paths.oracles()}>See all {F.int(all)} prices →</Link>
        </div>
      </div>
    </>
  )
}

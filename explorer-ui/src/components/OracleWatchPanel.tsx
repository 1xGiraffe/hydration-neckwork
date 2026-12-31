import { DashboardSectionTitle as SecTitle } from './DashboardPrimitives'
import { Ago, F } from './ui'
import { Link, paths } from '../router'
import { useOracleWatch } from '../api/oracles'
import type { OracleDeviationRow, OracleWatch } from '../api/oracles'
import { eventText, shownDeviations, signedPct, trackPosition } from './oracleFormat'
import { fmtDuration } from '../utils/security'
import { parseUtcTimestamp } from '../utils/time'

// The Security overview's oracle section: how far each oracle price is from the
// market, drawn against the range that is usual for that asset, because 1% is an
// ordinary day for one and an alarm for another. The rules are the API's
// (services/oracleWatch.ts), and the same ones the alerts use.

function DeviationTile({ row }: { row: OracleDeviationRow }) {
  const at = trackPosition(row)
  const usual = row.usualPct == null || row.bandPct == null
    ? 'New here, its usual range is known after a day'
    : `usually ${signedPct(row.usualPct)}, give or take ${row.bandPct.toFixed(2)}%`
  return (
    <div className={`ow-tile${row.episode ? ' is-out' : ''}`}>
      <div className="ow-top"><b>{row.name}</b><span className="ow-pct">{signedPct(row.deviationPct)}</span></div>
      <div className="ow-track" aria-hidden="true">{at != null && <><i className="ow-band" /><i className="ow-now" style={{ left: `${at}%` }} /></>}</div>
      <div className="ow-usual">{row.episode ? `out of range, ${usual}` : usual}</div>
    </div>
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
          <span className="muted">{e.endedAt ? `for ${fmtDuration(parseUtcTimestamp(e.endedAt) - parseUtcTimestamp(e.startedAt))}` : 'still going on'}</span>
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
  const rows = shownDeviations(w.deviations)
  const out = rows.filter(r => r.episode).length
  const jumping = w.jitter.filter(f => f.episode)
  return (
    <>
      <SecTitle title="Oracle prices" subtitle={out ? `${F.int(out)} of ${F.int(rows.length)} away from their usual distance to the market` : `all ${F.int(rows.length)} at their usual distance to the market`} />
      <div className="pf-card">
        <div className="ow-grid">{rows.map(r => <DeviationTile key={r.id} row={r} />)}</div>
        <p className={`ow-jitter${jumping.length ? ' is-out' : ''}`}>
          {jumping.length
            ? jumping.map(f => (
              <span key={f.feedId}><Link className="sec-inline-link" to={paths.oracle(f.feedId)}>{f.label}</Link> is jumping back and forth, {f.now.pathPct.toFixed(2)}% in {w.rules.jitterHours} hours. </span>
            ))
            : `None of the ${F.int(w.jitter.length)} stable and pool feeds is jumping back and forth.`}
        </p>
        <Crossings w={w} now={now} />
        <div className="hdx-note" style={{ marginTop: 12 }}>
          The shaded part is each asset&apos;s usual range over the last {w.rules.rangeDays} days.{' '}
          <Link className="sec-inline-link" to={paths.oracles()}>See all oracles →</Link>
        </div>
      </div>
    </>
  )
}

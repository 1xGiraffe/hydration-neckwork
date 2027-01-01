import { Link, paths } from '../router'
import { useOracleWatch, type OracleDeviationRow } from '../api/oracles'
import { DashboardSectionTitle as SecTitle } from './DashboardPrimitives'
import { F } from './ui'
import { outOfRange, signedPct, trackPosition } from './oracleFormat'

// How far oracle prices are from the market, one tile per price, each drawn against
// the range that is usual for that asset, because 1% is an ordinary day for one and an
// alarm for another. The Security overview shows the tiles that stand out, the Oracles
// page all of them. The ranges are the API's (services/oracleWatch.ts), and the same
// ones the alerts use.

/** What the number leaves out or borrows, where it is not simply this asset against its own market. */
const basisText = (row: OracleDeviationRow): string | null =>
  row.comparedWith ? `market price of ${row.comparedWith.symbol}` : row.base ? `without ${row.base.symbol}'s part` : null

export function DeviationTile({ row }: { row: OracleDeviationRow }) {
  const at = trackPosition(row)
  const usual = row.usualPct == null || row.bandPct == null
    ? 'new, its range is known after a day'
    : `usually ${signedPct(row.usualPct)} ± ${row.bandPct.toFixed(2)}%`
  const basis = basisText(row)
  const out = outOfRange(row)
  return (
    <div className={`ow-tile${out ? ' is-out' : ''}`}>
      <div className="ow-top"><b>{row.name}</b><span className="ow-pct">{signedPct(row.deviationPct)}</span></div>
      <div className="ow-track" aria-hidden="true">{at != null && <><i className="ow-band" /><i className="ow-now" style={{ left: `${at}%` }} /></>}</div>
      <div className="ow-usual">{out ? `out of range, ${usual}` : row.episode ? `back in range, ${usual}` : usual}</div>
      {basis && <div className="ow-basis">{basis}</div>}
    </div>
  )
}

/** Every watched price, the furthest from usual first. */
export function OracleRanges() {
  const { data } = useOracleWatch()
  if (!data) return null
  const w = data.watch
  const out = w?.deviations.filter(outOfRange).length ?? 0
  const unchecked = w ? [...new Set(w.unchecked.map(a => a.symbol))] : []
  return (
    <>
      <SecTitle title="Distance to the market" subtitle={!w ? undefined : out ? `${F.int(out)} of ${F.int(w.deviations.length)} prices away from their usual distance` : `all ${F.int(w.deviations.length)} prices at their usual distance`} />
      <div className="pf-card">
        {!w ? <div className="hdx-note" style={{ marginTop: 0 }}>Learning each asset&apos;s usual range from past prices. This takes a few minutes after a restart.</div> : <>
          <div className="ow-grid">{w.deviations.map(r => <DeviationTile key={r.id} row={r} />)}</div>
          <div className="hdx-note">
            The shaded part is each asset&apos;s usual range over the last {w.rules.rangeDays} days. The furthest from usual come first.
            {unchecked.length > 0 && ` Not compared, because they have no market price: ${unchecked.join(', ')}.`}
            {' '}<Link className="hash" to={paths.security()}>Alerts and recent changes →</Link>
          </div>
        </>}
      </div>
    </>
  )
}

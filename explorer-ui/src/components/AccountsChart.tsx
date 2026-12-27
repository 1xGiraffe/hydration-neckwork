// Dual-line daily Active & New accounts chart with independent left/right scales.
// The chart stays mounted while data resolves so its dimensions remain stable.
import { useMediaQuery } from '../hooks/useMediaQuery'
import { DayChartSkeleton, F } from './ui'

export function AccountsChart({ data, loading }: { data: { date: string; active: number; new: number }[]; loading?: boolean }) {
  // Low above the directory it heads. The drawing scales with its width, so a phone gets
  // its own narrower one: scaled down from the wide one, the figures would be unreadable.
  const narrow = useMediaQuery('(max-width: 720px)')
  const W = narrow ? 320 : 860, H = narrow ? 68 : 80, padX = 2, padT = 12, padB = 8
  const has = data.length > 1
  const active = data.map(d => d.active), neu = data.map(d => d.new)
  const axisA = Math.max(...active, 1) * 1.1, axisN = Math.max(...neu, 1) * 1.3
  const sx = (i: number) => padX + (has ? i / (data.length - 1) : 0) * (W - 2 * padX)
  const syA = (v: number) => padT + (1 - v / axisA) * (H - padT - padB)
  const syN = (v: number) => padT + (1 - v / axisN) * (H - padT - padB)
  const path = (vals: number[], sy: (v: number) => number) => vals.map((v, i) => `${i ? 'L' : 'M'} ${sx(i).toFixed(1)} ${sy(v).toFixed(1)}`).join(' ')
  // The lines run the card's full width like the other charts above a list, so each
  // scale's figures sit inside the plot, on their gridline.
  const grid = [0, 0.5, 1].map(t => {
    const y = padT + (1 - t) * (H - padT - padB)
    return <line key={t} x1={padX} x2={W - padX} y1={y.toFixed(1)} y2={y.toFixed(1)} stroke="var(--separator)" strokeWidth="1" />
  })
  const labels = [0, 0.5, 1].map(t => {
    const y = (padT + (1 - t) * (H - padT - padB) - 3).toFixed(1)
    return (
      <g key={t}>
        <text x={padX} y={y} textAnchor="start" className="ax-lbl ax-in" fill="var(--sky)">{F.count(axisA * t)}</text>
        <text x={W - padX} y={y} textAnchor="end" className="ax-lbl ax-in" fill="var(--green)">{F.count(axisN * t)}</text>
      </g>
    )
  })
  return (
    <>
      <div className="sec-title">Daily active &amp; new accounts <span style={{ color: 'var(--text-low)', textTransform: 'none', letterSpacing: 0 }}>· last 30 days</span></div>
      <div className="pf-card">
        <div className="bal-legend" style={{ margin: '0 0 10px' }}><span><i style={{ background: 'var(--sky)' }} />Active</span><span><i style={{ background: 'var(--green)' }} />New</span></div>
        {loading && !has ? <DayChartSkeleton ratio={W / H} /> : (
        <svg className="day-chart" viewBox={`0 0 ${W} ${H}`}>
          {grid}
          {has && <path className="chart-line" d={path(active, syA)} fill="none" stroke="var(--sky)" strokeWidth="2" strokeLinejoin="round" />}
          {has && <path className="chart-line" d={path(neu, syN)} fill="none" stroke="var(--green)" strokeWidth="2" strokeLinejoin="round" />}
          {labels}
        </svg>
        )}
      </div>
    </>
  )
}

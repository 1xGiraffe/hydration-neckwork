import type { ReactNode } from 'react'
import { useNow } from '../hooks/useNow'
import { Ago } from './ui'

export function ChartTooltipRow({ color, label, value }: { color?: string; label: string; value: string }) {
  return <span className="t-row">{color && <i style={{ background: color }} />}{label}<span className="tv">{value}</span></span>
}

/** A section's title; `as="h2"` makes it the page outline's heading (a page whose title is its h1). */
export function DashboardSectionTitle({ title, subtitle, as: Tag = 'div' }: { title: string; subtitle?: ReactNode; as?: 'div' | 'h2' }) {
  return (
    <Tag className="sec-title">
      {title}
      {subtitle && <span style={{ color: 'var(--text-low)', textTransform: 'none', letterSpacing: 0 }}> · {subtitle}</span>}
    </Tag>
  )
}

/**
 * When the api built a dashboard's payload, under its ribbon. The payload is served
 * from the api's cache, so its figures are as old as this says, not as old as the page.
 * Its own component so the ticking clock re-renders this line only.
 */
export function DashboardAsOf({ ts, children }: { ts?: string; children?: ReactNode }) {
  const now = useNow()
  if (!ts) return null
  return <div className="dash-asof">As of <Ago ts={ts} now={now} />{children}</div>
}

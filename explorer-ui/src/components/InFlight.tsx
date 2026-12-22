import { useJourneysUnderWay } from '../hooks/useExplorerData'
import { ActivityTable } from './ActivityTable'
import type { ActivityRow } from '../types'

/**
 * The cross-chain transfers under way, above the list they will land in. A list places a
 * pending transfer at the moment it was sent, so one waiting out a slow chain's finality
 * sinks with its time; here it stays in sight until it arrives. `shown` are the list's own
 * rows: a transfer already on screen is not repeated.
 */
export function InFlight({ scope, shown, minUsd, now }: { scope: { address?: string; tag?: string }; shown: readonly ActivityRow[]; minUsd?: number; now: number }) {
  const { data } = useJourneysUnderWay(scope, true)
  const seen = new Set(shown.map(r => r.messageId).filter(Boolean))
  const rows = (data ?? []).filter(r => !seen.has(r.messageId) && (minUsd == null || (r.valueUsd ?? 0) >= minUsd))
  if (!rows.length) return null
  return (
    <section className="in-flight-group" aria-label="In flight">
      <h2 className="sec-title">In flight · {rows.length}</h2>
      <ActivityTable rows={rows} now={now} />
    </section>
  )
}

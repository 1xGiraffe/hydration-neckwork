import type { OracleFeedRow } from '../api/oracles'

/** The feed list shows what is live or read by something; the rest folds behind one line. */
export function splitFeeds(feeds: OracleFeedRow[]): { shown: OracleFeedRow[]; folded: OracleFeedRow[] } {
  const shown: OracleFeedRow[] = [], folded: OracleFeedRow[] = []
  for (const f of feeds) (f.status === 'live' || (f.status === 'stale' && f.consumers.length > 0) ? shown : folded).push(f)
  return { shown, folded }
}

const PERIOD_TEXT: Record<string, string> = { LastBlock: 'last block', Short: 'short average', TenMinutes: '10 min average', Day: '1 day average' }

/** A label with its averaging period in words: "Bifrost vDOT/DOT · 10 min average". */
export function sourceText(label: string): string {
  return label.replace(/ · (LastBlock|Short|TenMinutes|Day)\b/g, (_, period: string) => ` · ${PERIOD_TEXT[period]}`)
}

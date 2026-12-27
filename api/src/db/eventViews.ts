// The materialized views of raw_events and the two tables they can read it through:
// raw_events itself, or raw_events_active, which is every raw event but a few routine names
// and stores nothing (clickhouse/schema/001_tables.sql). A view of raw_events_active leaves
// those names out in its own WHERE, so its SELECT gives the same rows over either table; a
// replay of stored events therefore always reads raw_events.

export const RAW_EVENTS = 'price_data.raw_events'
export const ACTIVE_EVENTS = 'price_data.raw_events_active'
export const ACTIVE_EVENTS_MV = 'price_data.raw_events_active_mv'

/** The two sources a view of single events may have. */
export type EventSource = 'raw' | 'active'

/** The statement reading the named table, its table-qualified columns included. */
export function fromEventSource(sql: string, source: EventSource): string {
  return source === 'raw' ? sql.replace(/\braw_events_active\b/g, 'raw_events') : sql.replace(/\braw_events\b/g, 'raw_events_active')
}

/** Which of the two a statement reads, or null when it reads neither. */
export function eventSourceOf(sql: string): EventSource | null {
  if (/\bprice_data\.raw_events_active\b/.test(sql)) return 'active'
  return /\bprice_data\.raw_events\b/.test(sql) ? 'raw' : null
}

/** A view's SELECT, out of its `CREATE MATERIALIZED VIEW … TO … [(columns)] AS SELECT …`. */
export function viewQuery(create: string): string {
  const at = /\sAS\s+(?=(?:WITH|SELECT)\s)/.exec(create)
  if (!at) throw new Error('no "AS SELECT" in the view definition')
  return create.slice(at.index + at[0].length).trim().replace(/;$/, '')
}

/**
 * A view's SELECT taken apart for a replay of stored events: `select` ends in
 * `FROM price_data.raw_events`, and `where` is what follows its WHERE, or null without one.
 * The caller puts its block range and `where` into ONE PREWHERE: CH 26.3 answers an explicit
 * PREWHERE beside a separate WHERE with a fraction of the rows.
 */
export function rawEventsReplay(create: string): { select: string; where: string | null } {
  const query = fromEventSource(viewQuery(create), 'raw')
  const from = ` FROM ${RAW_EVENTS}`
  const at = query.lastIndexOf(from)
  const rest = query.slice(at + from.length)
  const where = /^\s+WHERE\s+([\s\S]+)$/.exec(rest)
  if (at < 0 || (rest.trim() !== '' && !where)) throw new Error(`the view SELECT does not end in FROM ${RAW_EVENTS}, with or without a WHERE`)
  return { select: query.slice(0, at + from.length), where: where ? where[1] : null }
}

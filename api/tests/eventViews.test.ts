import { readFileSync, readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ACTIVE_EVENTS, ACTIVE_EVENTS_MV, RAW_EVENTS, eventSourceOf, fromEventSource, rawEventsReplay, viewQuery } from '../src/db/eventViews.ts'
import { MV_QUERY_UPGRADES, createStatementFor, onLiveEventSource, selectSchemaFiles, splitSqlStatements } from '../src/db/schemaBootstrap.ts'
import { couldWant } from './helpers/eventNameFilter.ts'

const dir = new URL('../../clickhouse/schema/', import.meta.url)
const statements = selectSchemaFiles(readdirSync(dir)).flatMap(f => splitSqlStatements(readFileSync(new URL(f, dir), 'utf8')))
const views = statements.map(st => st.replace(/^[ \t]*--.*$/gm, '').trim())
  .filter(st => st.startsWith('CREATE MATERIALIZED VIEW IF NOT EXISTS '))
  .map(st => ({ name: /EXISTS\s+(\S+)/.exec(st)![1], select: viewQuery(st) }))
const reading = (table: string) => views.filter(v => new RegExp(`\\bFROM\\s+${table.replace('.', '\\.')}(?!\\w)`).test(v.select))
const gate = views.find(v => v.name === ACTIVE_EVENTS_MV)!
const passes = couldWant(gate.select, RAW_EVENTS)
const named = [...gate.select.matchAll(/'([A-Za-z]+\.[A-Za-z]+)'/g)].map(m => m[1])

// raw_events_active is raw_events less the names its view leaves out. A view reading it that
// wanted one of them would lose rows in silence, so each must rule them out in its own WHERE:
// then its SELECT gives the same rows over raw_events, which every replay reads.
describe('the views of raw_events_active', () => {
  it('get every event but the ones named, a name the chain adds later included', () => {
    expect(named).toHaveLength(3)
    for (const name of named) expect(passes(name), name).toBe(false)
    for (const name of ['Somewhere.NewEvent', 'System.ExtrinsicFailed', 'Treasury.Awarded']) expect(passes(name), name).toBe(true)
  })

  it('rule out by their own WHERE every event they are not given', () => {
    const active = reading(ACTIVE_EVENTS)
    expect(active.length).toBeGreaterThan(50)
    const missing = active.flatMap(v => named.filter(couldWant(v.select, ACTIVE_EVENTS)).map(name => `${v.name} could want ${name}`))
    expect(missing).toEqual([])
  })

  // Reading raw_events is always right and costs every quiet block a view more. A new view of
  // single events belongs on raw_events_active; one that needs every event is added here.
  it('are all the views of single events: only these read raw_events itself', () => {
    expect(reading(RAW_EVENTS).map(v => v.name).sort()).toEqual([
      'price_data.account_swap_activity_queue_mv', // its table keeps duplicates, so it never moves
      'price_data.daily_event_identity_counts_v2_mv', // counts every event
      ACTIVE_EVENTS_MV,
      'price_data.revenue_hour_watermarks_events_mv', // marks an hour for every event
    ].sort())
  })

  it('name one source throughout, so moving them there and back is exact', () => {
    for (const { name, select } of reading(ACTIVE_EVENTS)) {
      const raw = fromEventSource(select, 'raw')
      expect(select, name).not.toMatch(/\braw_events\b/)
      expect(raw, name).not.toContain('raw_events_active')
      expect(fromEventSource(raw, 'active'), name).toBe(select)
      expect([eventSourceOf(select), eventSourceOf(raw)], name).toEqual(['active', 'raw'])
    }
  })
})

describe('reading an event name out of a WHERE', () => {
  const wants = (where: string, name = 'Treasury.UpdatedInactive', select = 'SELECT block_height') => couldWant(`${select} FROM price_data.t ${where}`, 'price_data.t')(name)

  it('is sure of a name only when the condition settles it', () => {
    for (const where of [
      "WHERE event_name = 'A.B'", "WHERE (event_name IN ('A.B', 'C.D')) AND JSONHas(args_json, 'id')", "WHERE t.event_name = 'A.B' AND x > 1",
      "WHERE ((event_name LIKE 'Referenda.%') AND f(a, 'OR')) OR (event_name = 'A.B')", "WHERE event_name NOT IN ('Treasury.UpdatedInactive')",
      "WHERE NOT (event_name LIKE 'Treasury.%')", "WHERE startsWith(event_name, 'System.')", "WHERE event_name = 'A.B' GROUP BY day", "WHERE event_name != 'Treasury.UpdatedInactive'",
    ]) expect(wants(where), where).toBe(false)
  })

  it('takes anything else for a name that could pass', () => {
    for (const where of [
      '', 'GROUP BY day', "WHERE event_name LIKE 'Treasury.%'", "WHERE event_name = 'A.B' OR JSONHas(args_json, 'id')", "WHERE event_name NOT IN ('A.B')",
      "WHERE lower(event_name) = 'a.b'", "WHERE event_name IN (SELECT name FROM price_data.names)", "WHERE event_name > 'Z'", "WHERE NOT (event_name = 'A.B' AND x)",
      "WHERE other.event_name = 'A.B'", "WHERE startsWith(event_name, 'Treasury.')", "WHERE extrinsic_index IS NULL",
    ]) expect(wants(where), where).toBe(true)
    // The alias, not the column.
    expect(wants("WHERE event_name = 'A.B'", 'Treasury.UpdatedInactive', "SELECT 'A.B' AS event_name")).toBe(true)
  })
})

describe('replaying a view of raw_events_active', () => {
  it('reads the stored events under the view\'s own condition', () => {
    expect(rawEventsReplay("CREATE MATERIALIZED VIEW price_data.x_mv TO price_data.x (`a` UInt32) AS SELECT raw_events_active.block_height AS a FROM price_data.raw_events_active WHERE raw_events_active.event_name = 'E.F';"))
      .toEqual({ select: 'SELECT raw_events.block_height AS a FROM price_data.raw_events', where: "raw_events.event_name = 'E.F'" })
    expect(rawEventsReplay('CREATE MATERIALIZED VIEW x_mv TO x AS SELECT 1 AS a FROM price_data.raw_events')).toEqual({ select: 'SELECT 1 AS a FROM price_data.raw_events', where: null })
    expect(() => rawEventsReplay('CREATE MATERIALIZED VIEW x_mv TO x AS SELECT count() FROM price_data.raw_events GROUP BY day')).toThrow(/does not end in/)
    expect(() => rawEventsReplay('CREATE VIEW x AS (1)')).toThrow()
  })
})

// The bootstrap runs beside live inserts, which keep the source they began with: it may give a
// view its new SELECT, never its new source.
describe('a bootstrap over a view still on raw_events', () => {
  it('alters it in place without moving it', () => {
    for (const { name } of MV_QUERY_UPGRADES.filter(u => u.name !== ACTIVE_EVENTS_MV)) {
      const create = createStatementFor(statements, name)!
      expect(eventSourceOf(onLiveEventSource(create, 'CREATE … AS SELECT 1 FROM price_data.raw_events')), name).toBe('raw')
      expect(onLiveEventSource(create, 'CREATE … AS SELECT 1 FROM price_data.raw_events_active'), name).toBe(create)
    }
    const own = createStatementFor(statements, ACTIVE_EVENTS_MV)!
    expect(onLiveEventSource(own, `CREATE MATERIALIZED VIEW ${ACTIVE_EVENTS_MV} TO price_data.raw_events_active AS SELECT 1 FROM price_data.raw_events`)).toBe(own)
  })
})

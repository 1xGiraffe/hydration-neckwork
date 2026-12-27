import { randomUUID } from 'node:crypto'
import type { ClickHouseSettings } from '@clickhouse/client'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createDefaultDatabaseClickHouseClient, type ClickHouseClient } from './client.ts'
import { ACTIVE_EVENTS, ACTIVE_EVENTS_MV, RAW_EVENTS, eventSourceOf, fromEventSource, viewQuery, type EventSource } from './eventViews.ts'
import { DEFAULT_SCHEMA_DIRECTORY, declaredObjects, createStatementFor, resolveSchemaDirArg, selectSchemaFiles, splitSqlStatements, statementsSettled } from './schemaBootstrap.ts'

// Moves the views of an existing database between raw_events and raw_events_active
// (db/eventViews.ts). The schema files create a fresh database's views on raw_events_active;
// an existing view keeps its source through a bootstrap, and reads the same rows either way.
//
// An insert into raw_events keeps the views it found when it began, so one that runs across
// the move can miss a view on both of its sources. The move therefore needs the writers of
// raw_events stopped: raw-live, the supervisor that starts the range workers, and those
// workers. ops/move-event-views.sh stops them, runs this and starts them again. What this
// module adds is the database's own evidence: no insert into raw_events is running when
// the move begins, and none reached the table while it lasted (a new part is numbered above
// every earlier one).
//
// Each view is altered by one statement that the server applies whole or not at all, so a
// move that stops halfway leaves every view complete on one source or the other, and the
// next run moves the rest.

interface EventView { name: string; select: string }

/** The declared views that read raw_events_active, by name, with their declared SELECT. */
export function movableEventViews(statements: readonly string[]): EventView[] {
  return declaredObjects(statements)
    .map(name => ({ name, create: createStatementFor(statements, name) }))
    .filter((v): v is { name: string; create: string } => v.create != null && v.name !== ACTIVE_EVENTS_MV && eventSourceOf(viewQuery(v.create)) === 'active')
    .map(v => ({ name: v.name, select: viewQuery(v.create) }))
}

async function rows<T>(client: ClickHouseClient, query: string, query_params: Record<string, unknown> = {}, clickhouse_settings: ClickHouseSettings = {}): Promise<T[]> {
  return (await client.query({ query, query_params, clickhouse_settings, format: 'JSONEachRow' })).json<T>()
}

/** Each statement as the server itself prints it, so two texts of one definition compare equal. */
async function canonical(client: ClickHouseClient, statements: string[]): Promise<string[]> {
  const quoted = statements.map(q => `'${q.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`)
  // In the query's own text: together they are longer than a request parameter may be.
  const [r] = await rows<{ q: string[] }>(client, `SELECT arrayMap(q -> formatQuerySingleLine(q), [${quoted.join(', ')}]) AS q`, {}, { max_query_size: '10000000' })
  return r.q
}

export interface EventViewState {
  /** The views wholly on each source: their declared SELECT over it, and fired by its inserts. */
  on: Record<EventSource, string[]>
  /** What is wrong, in words (empty = every view is complete on one source). */
  problems: string[]
}

/**
 * Where every movable view stands. A view counts only when its live SELECT is the declared
 * one over the source it reads AND the server lists it among the views an insert into that
 * source fires, and into the other one does not.
 */
export async function eventViewState(client: ClickHouseClient, statements: readonly string[]): Promise<EventViewState> {
  const views = movableEventViews(statements)
  const gate = createStatementFor(statements, ACTIVE_EVENTS_MV)
  if (!views.length || !gate) throw new Error(`the schema files declare no view of ${ACTIVE_EVENTS}`)
  const live = new Map((await rows<{ qname: string; q: string }>(client,
    `SELECT concat(database, '.', name) AS qname, formatQuerySingleLine(as_select) AS q FROM system.tables
     WHERE concat(database, '.', name) IN {names:Array(String)} AND as_select != ''`, { names: [ACTIVE_EVENTS_MV, ...views.map(v => v.name)] })).map(r => [r.qname, r.q]))
  const fired = new Map((await rows<{ source: string; views: string[] }>(client,
    `SELECT concat(database, '.', name) AS source, arrayMap((d, t) -> concat(d, '.', t), dependencies_database, dependencies_table) AS views FROM system.tables
     WHERE concat(database, '.', name) IN {names:Array(String)}`, { names: [RAW_EVENTS, ACTIVE_EVENTS] })).map(r => [r.source, new Set(r.views)]))
  const firedBy = { raw: fired.get(RAW_EVENTS), active: fired.get(ACTIVE_EVENTS) }
  const [gateSelect, ...selects] = await canonical(client, [viewQuery(gate), ...views.flatMap(v => [fromEventSource(v.select, 'raw'), fromEventSource(v.select, 'active')])])

  const state: EventViewState = { on: { raw: [], active: [] }, problems: [] }
  if (!firedBy.raw) state.problems.push(`missing: ${RAW_EVENTS}`)
  if (!firedBy.active) state.problems.push(`missing: ${ACTIVE_EVENTS}`)
  if (live.get(ACTIVE_EVENTS_MV) !== gateSelect) state.problems.push(live.has(ACTIVE_EVENTS_MV) ? `${ACTIVE_EVENTS_MV} is not the declared definition` : `missing: ${ACTIVE_EVENTS_MV}`)
  if (!firedBy.raw?.has(ACTIVE_EVENTS_MV)) state.problems.push(`no insert into ${RAW_EVENTS} fires ${ACTIVE_EVENTS_MV}`)
  for (const [i, { name }] of views.entries()) {
    const q = live.get(name)
    if (q == null) { state.problems.push(`missing: ${name}`); continue }
    const source: EventSource = eventSourceOf(q) === 'active' ? 'active' : 'raw'
    if (q !== selects[2 * i + (source === 'raw' ? 0 : 1)]) state.problems.push(`${name} is not the declared definition over ${source === 'raw' ? RAW_EVENTS : ACTIVE_EVENTS}`)
    else if (!firedBy[source]?.has(name)) state.problems.push(`${name} reads ${source === 'raw' ? RAW_EVENTS : ACTIVE_EVENTS}, whose inserts do not fire it`)
    else if (firedBy[source === 'raw' ? 'active' : 'raw']?.has(name)) state.problems.push(`${name} is fired by inserts into both sources`)
    else state.on[source].push(name)
  }
  return state
}

// An insert into raw_events by its statement text: the table with or without its database, quoted or not.
const RAW_EVENTS_INSERT = String.raw`(?i)^\s*INSERT\s+INTO\s+(TABLE\s+)?(\x60?price_data\x60?\.)?\x60?raw_events\x60?(\s|\(|$)`

/** The inserts into raw_events the server is running or has buffered. */
async function runningInserts(client: ClickHouseClient): Promise<number> {
  const [r] = await rows<{ running: string; buffered: string }>(client,
    `SELECT toString((SELECT count() FROM system.processes WHERE query_kind != 'Select' AND match(query, {insert:String}))) AS running,
            toString((SELECT count() FROM system.asynchronous_inserts WHERE database = 'price_data' AND table = 'raw_events')) AS buffered`, { insert: RAW_EVENTS_INSERT })
  return Number(r.running) + Number(r.buffered)
}

/** The number of raw_events' newest insert: a new part is numbered above every earlier one, and a merge keeps its parts' numbers. */
async function newestInsert(client: ClickHouseClient): Promise<number> {
  const [r] = await rows<{ n: string }>(client, `SELECT toString(max(max_block_number)) AS n FROM system.parts WHERE active AND database = 'price_data' AND table = 'raw_events'`)
  return Number(r?.n ?? 0)
}

export interface MoveOptions {
  /** How often, and how far apart, to look for the last insert to end before giving up. */
  attempts?: number
  delayMs?: number
  sleep?: (ms: number) => Promise<void>
}

/**
 * Moves every view to `to`, given that the writers of raw_events are stopped. Throws, having
 * changed nothing, when the views are not in a known state or an insert is still running;
 * and throws after the fact when a view did not arrive or an insert reached the table
 * meanwhile. Idempotent. Returns how many views it moved.
 */
export async function moveEventViews(client: ClickHouseClient, statements: readonly string[], to: EventSource, options: MoveOptions = {}): Promise<number> {
  const { attempts = 60, delayMs = 500, sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)) } = options
  const other: EventSource = to === 'raw' ? 'active' : 'raw'
  const before = await eventViewState(client, statements)
  if (before.problems.length) throw new Error(`the event views are not in a known state, nothing was changed: ${before.problems.join('; ')}`)
  if (!before.on[other].length) return 0

  // The number first, then the look for running inserts: one that begins after the look then
  // always ends above it.
  let mark = await newestInsert(client)
  for (let attempt = 1; await runningInserts(client) > 0; attempt++) {
    if (attempt >= attempts) throw new Error(`an insert into ${RAW_EVENTS} is still running, nothing was changed: stop its writer first`)
    await sleep(delayMs)
    mark = await newestInsert(client)
  }
  const [{ t: since }] = await rows<{ t: string }>(client, 'SELECT toString(now()) AS t')
  const selects = new Map(movableEventViews(statements).map(v => [v.name, v.select]))
  let failure: unknown
  for (const name of before.on[other]) {
    const query_id = randomUUID()
    try {
      await client.command({ query: `ALTER TABLE ${name} MODIFY QUERY ${fromEventSource(selects.get(name)!, to)}`, query_id })
    } catch (error) {
      // What the client reports is not what the server did: once the statement has ended, the
      // state below says that.
      failure = error
      if (!await statementsSettled(client, [query_id], attempts, delayMs, sleep)) throw new Error(`${name}: its ALTER (query_id ${query_id}) is still running and its outcome unknown: run this again once it has ended`)
      break
    }
  }
  const after = await eventViewState(client, statements)
  const inserted = await runningInserts(client) > 0 || await newestInsert(client) !== mark
  const errors = [...after.problems]
  if (after.on[other].length) errors.push(`${after.on[other].length} view(s) still read ${other === 'raw' ? RAW_EVENTS : ACTIVE_EVENTS}${failure == null ? '' : ` (${failure instanceof Error ? failure.message : String(failure)})`}: run it again`)
  if (inserted) errors.push(`an insert reached ${RAW_EVENTS} during the move, and a view may lack its rows: index the blocks raw_blocks took in since ${since} (server clock) again`)
  if (errors.length) throw new Error(errors.join('; '))
  return before.on[other].length
}

async function schemaStatements(dir = DEFAULT_SCHEMA_DIRECTORY): Promise<string[]> {
  const statements: string[] = []
  for (const file of selectSchemaFiles(await readdir(dir))) statements.push(...splitSqlStatements(await readFile(join(dir, file), 'utf8')))
  return statements
}

// `--to=active` or `--to=raw` moves; `--check` only reports. Either ends with one line
// `views: <n> on raw_events_active, <n> on raw_events` and exits nonzero unless every view is
// complete on one of the two (and, for a move, on the one asked for).
async function main(): Promise<void> {
  const to = process.argv.find(a => a.startsWith('--to='))?.slice('--to='.length)
  if (to != null && to !== 'active' && to !== 'raw') throw new Error(`--to=${to}: active or raw`)
  if (to == null && !process.argv.includes('--check')) throw new Error('--to=active, --to=raw or --check')
  const client = createDefaultDatabaseClickHouseClient()
  try {
    const statements = await schemaStatements(resolveSchemaDirArg())
    if (to != null) console.log(`[event-views] moved ${await moveEventViews(client, statements, to)} view(s)`)
    const { on, problems } = await eventViewState(client, statements)
    for (const p of problems) console.error(`[event-views] INVALID ${p}`)
    console.log(`[event-views] views: ${on.active.length} on raw_events_active, ${on.raw.length} on raw_events`)
    if (problems.length) throw new Error(`${problems.length} problem(s)`)
  } finally {
    await client.close().catch(() => {})
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then(() => process.exit(0)).catch(error => {
    console.error('[event-views] failed', error instanceof Error ? error.message : error)
    process.exit(1)
  })
}

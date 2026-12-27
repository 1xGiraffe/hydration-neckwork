import { readFileSync, readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'
import { ACTIVE_EVENTS, ACTIVE_EVENTS_MV, RAW_EVENTS, eventSourceOf, fromEventSource, viewQuery, type EventSource } from '../src/db/eventViews.ts'
import { eventViewState, movableEventViews, moveEventViews } from '../src/db/eventViewSwitch.ts'
import { createStatementFor, selectSchemaFiles, splitSqlStatements } from '../src/db/schemaBootstrap.ts'

const dir = new URL('../../clickhouse/schema/', import.meta.url)
const statements = selectSchemaFiles(readdirSync(dir)).flatMap(f => splitSqlStatements(readFileSync(new URL(f, dir), 'utf8')))
const movable = movableEventViews(statements)
const names = movable.map(v => v.name)
const printed = (sql: string) => sql.replace(/--.*$/gm, '').replace(/\s+/g, ' ').trim()
const nap = { attempts: 3, sleep: async () => {} }

/** The parts of a server the move uses: live view definitions, who fires whom, running statements and part numbers. */
function server(on: EventSource, faults: { alter?: (nth: number) => 'refuse' | 'lose' | undefined; running?: number[]; insertDuring?: boolean; insertAfterLook?: boolean } = {}) {
  const live = new Map(movable.map(v => [v.name, printed(fromEventSource(v.select, on))]))
  live.set(ACTIVE_EVENTS_MV, printed(viewQuery(createStatementFor(statements, ACTIVE_EVENTS_MV)!)))
  const running = [...faults.running ?? [0]]
  const altered: string[] = []
  let part = 41
  const answer = (query: string): unknown[] => {
    if (query.includes('formatQuerySingleLine(q)')) return [{ q: [...query.matchAll(/'((?:[^'\\]|\\.)*)'/g)].map(m => printed(m[1].replace(/\\(.)/g, '$1'))) }]
    if (query.includes('formatQuerySingleLine(as_select)')) return [...live].map(([qname, q]) => ({ qname, q }))
    if (query.includes('dependencies_table')) {
      const fires = (table: string) => [...live].filter(([name, q]) => name === ACTIVE_EVENTS_MV ? table === RAW_EVENTS : (eventSourceOf(q) === 'active' ? ACTIVE_EVENTS : RAW_EVENTS) === table).map(([name]) => name)
      return [RAW_EVENTS, ACTIVE_EVENTS].map(source => ({ source, views: fires(source) }))
    }
    // An insert that begins right after the look is over before anything else is asked.
    if (query.includes('system.asynchronous_inserts') && faults.insertAfterLook) part++
    if (query.includes('system.asynchronous_inserts')) return [{ running: String(running.length > 1 ? running.shift() : running[0]), buffered: '0' }]
    if (query.includes('system.processes')) return [{ n: '0' }]
    if (query.includes('system.parts')) return [{ n: String(part) }]
    if (query.includes('now()')) return [{ t: '2026-01-01 00:00:00' }]
    throw new Error(`unexpected: ${query.slice(0, 80)}`)
  }
  const client = {
    query: async ({ query }: { query: string }) => ({ json: async () => answer(query) }),
    command: async ({ query }: { query: string }) => {
      const m = /^ALTER TABLE (\S+) MODIFY QUERY ([\s\S]+)$/.exec(query)
      if (!m) throw new Error(`unexpected: ${query.slice(0, 80)}`)
      const fault = faults.alter?.(altered.length + 1)
      if (fault === 'refuse') throw new Error('refused')
      altered.push(m[1])
      live.set(m[1], printed(m[2]))
      if (faults.insertDuring) part++
      if (fault === 'lose') throw new Error('Timeout error.')
    },
  } as unknown as ClickHouseClient
  const sources = () => new Set(names.map(n => eventSourceOf(live.get(n)!)))
  return { client, live, altered, sources, heal: () => { faults.alter = undefined } }
}

describe('moving the event views', () => {
  it('moves each once, forth and back, and nothing when they are there', async () => {
    const s = server('raw')
    const before = new Map(s.live)
    expect(await moveEventViews(s.client, statements, 'active', nap)).toBe(names.length)
    expect([...s.altered].sort()).toEqual([...names].sort())
    expect(await eventViewState(s.client, statements)).toEqual({ on: { raw: [], active: names }, problems: [] })
    expect(await moveEventViews(s.client, statements, 'active', nap)).toBe(0)
    expect(s.altered).toHaveLength(names.length)
    expect(await moveEventViews(s.client, statements, 'raw', nap)).toBe(names.length)
    expect(s.live).toEqual(before)
  })

  it('never names a view that needs every event, nor the swap queue\'s', () => {
    expect(names).not.toContain(ACTIVE_EVENTS_MV)
    expect(names).not.toContain('price_data.account_swap_activity_queue_mv')
    expect(names).not.toContain('price_data.revenue_hour_watermarks_events_mv')
  })

  it('waits for a running insert to end, and alters nothing while one does not', async () => {
    const ending = server('raw', { running: [2, 1, 0] })
    expect(await moveEventViews(ending.client, statements, 'active', nap)).toBe(names.length)
    const stuck = server('raw', { running: [1] })
    await expect(moveEventViews(stuck.client, statements, 'active', nap)).rejects.toThrow(/still running, nothing was changed/)
    expect(stuck.altered).toEqual([])
  })

  it('leaves every view whole when it stops halfway, and moves the rest on the next run', async () => {
    const s = server('raw', { alter: nth => nth > 20 ? 'refuse' : undefined })
    await expect(moveEventViews(s.client, statements, 'active', nap)).rejects.toThrow(`${names.length - 20} view(s) still read ${RAW_EVENTS} (refused)`)
    const half = await eventViewState(s.client, statements)
    expect(half.problems).toEqual([])
    expect([half.on.active.length, half.on.raw.length]).toEqual([20, names.length - 20])
    s.heal()
    expect(await moveEventViews(s.client, statements, 'active', nap)).toBe(names.length - 20)
    expect(s.sources()).toEqual(new Set(['active']))
  })

  it('goes by the live definition, not by what the client heard', async () => {
    const s = server('raw', { alter: nth => nth === names.length ? 'lose' : undefined })
    expect(await moveEventViews(s.client, statements, 'active', nap)).toBe(names.length)
  })

  it('fails when an insert reached the table meanwhile', async () => {
    for (const fault of [{ insertDuring: true }, { insertAfterLook: true }]) {
      await expect(moveEventViews(server('raw', fault).client, statements, 'active', nap)).rejects.toThrow(/an insert reached price_data\.raw_events during the move/)
    }
  })

  it('touches nothing when a view is absent, is not the declared one, or raw_events_active has another filter', async () => {
    for (const damage of [
      (live: Map<string, string>) => live.delete(names[3]),
      (live: Map<string, string>) => live.set(names[3], 'SELECT 1 FROM price_data.raw_events'),
      (live: Map<string, string>) => live.set(ACTIVE_EVENTS_MV, live.get(ACTIVE_EVENTS_MV)!.replace('System.ExtrinsicSuccess', 'System.ExtrinsicFailed')),
      (live: Map<string, string>) => live.delete(ACTIVE_EVENTS_MV),
    ]) {
      const s = server('raw')
      damage(s.live)
      await expect(moveEventViews(s.client, statements, 'active', nap)).rejects.toThrow(/nothing was changed/)
      expect(s.altered).toEqual([])
    }
  })
})

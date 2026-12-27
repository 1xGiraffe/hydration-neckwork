import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ClickHouseError } from '@clickhouse/client'
import type { ClickHouseClient } from '../src/db/client.ts'
import { createHash } from 'node:crypto'
import {
  AGGREGATED_UPGRADE_SETTINGS, DATA_UPGRADES, DATA_UPGRADE_CHECKS_TABLE, DATA_UPGRADE_CHUNK_BLOCKS, HOUR_MARGIN_BLOCKS, RAW_CHANGE_MARGIN_SECONDS, RAW_ROW_KEY,
  applyDataUpgrades, applySchema, dataUpgradeChunks, dataUpgradeFingerprint, dataUpgradeState, declaredObjects, mergeRanges, replayRanges,
  MV_QUERY_UPGRADES, PROJECTION_UPGRADES, TABLE_CHUNKS_SETTINGS, alterViewQuery, applyProjectionUpgrades, createStatementFor, mvQueryUpgradePlan, selectSchemaFiles, splitSqlStatements, swapView, tableChunksSql,
} from '../src/db/schemaBootstrap.ts'
import { fromEventSource, viewQuery } from '../src/db/eventViews.ts'
import { HOUR_CLOSE_SQL } from '../src/services/hourCloses.ts'

const dir = new URL('../../clickhouse/schema/', import.meta.url)
/** A SELECT list's items, split at its top-level commas. */
const topLevelItems = (list: string): string[] => {
  const items: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < list.length; i++) {
    if (list[i] === '(') depth++
    else if (list[i] === ')') depth--
    else if (list[i] === ',' && depth === 0) { items.push(list.slice(start, i)); start = i + 1 }
  }
  return [...items, list.slice(start)]
}
const statements = selectSchemaFiles(readdirSync(dir)).flatMap(f => splitSqlStatements(readFileSync(new URL(f, dir), 'utf8')))

describe('schema data upgrades', () => {
  // The backfill must be the MV's own SELECT/WHERE, or an upgraded database would
  // hold different rows than a fresh one.
  it('replays exactly the MV SELECT of each upgraded table', () => {
    for (const u of DATA_UPGRADES) {
      // A table two views feed (juicer_logs) has an entry per view: one of them must be it.
      const mvs = statements.filter(st => new RegExp(`CREATE MATERIALIZED VIEW IF NOT EXISTS \\S+ TO ${u.table.replace('.', '\\.')} `).test(st)).map(st => fromEventSource(st, 'raw'))
      expect(mvs.length, u.table).toBeGreaterThan(0)
      const body = `AS SELECT ${u.select} FROM price_data.${u.source} WHERE ${u.mvWhere ?? u.where}`
      // An aggregating view's GROUP BY closes its statement, and the replay groups by it too.
      expect(mvs.some(mv => u.groupBy == null ? mv.includes(body) : mv.endsWith(`${body} GROUP BY ${u.groupBy}`)), u.table).toBe(true)
    }
  })

  // Coverage is judged on the raw row's identity, so the table must carry it and
  // replace on it: a replayed chunk then collapses instead of duplicating.
  it('keys every upgraded table on the raw row identity, replay-safe', () => {
    for (const u of DATA_UPGRADES) {
      const create = statements.find(st => st.includes(`CREATE TABLE IF NOT EXISTS ${u.table} (`))
      expect(create, u.table).toBeDefined()
      expect(u.where.startsWith(`${u.source}.`), u.table).toBe(true)
      if (u.key == null) {
        expect(create).toContain('`block_height` UInt32')
        expect(create).toContain('`event_index` UInt32')
        expect(create).toMatch(/ENGINE = ReplacingMergeTree\(ingested_at\)/)
      } else if (/ENGINE = ReplacingMergeTree\(ingested_at\)/.test(create!)) {
        // An identity-keyed table on its own key (an extrinsic's): it replaces on it.
        expect(create).toContain(`ORDER BY (${u.key.columns})`)
        expect(topLevelItems(u.key.raw).length).toBe(topLevelItems(u.key.columns).length)
      } else {
        // An aggregated table: its key columns exist and every state is idempotent
        // under replay (max/min), never an additive sum or count.
        for (const col of u.key.columns.split(',').map(c => c.trim())) expect(create).toContain(`\`${col}\``)
        expect(create).toMatch(/ENGINE = AggregatingMergeTree/)
        expect(create).not.toMatch(/AggregateFunction\((sum|count|uniq)/)
        expect(topLevelItems(u.key.raw).length).toBe(u.key.columns.split(',').length)
      }
    }
  })

  // A NULL into an ordinary column fails the SOURCE insert (raw ingestion stalls):
  // every Nullable raw column an upgraded MV reads is guarded or lands in a Nullable column.
  it('guards the Nullable raw columns it reads', () => {
    const evm = DATA_UPGRADES.find(u => u.table === 'price_data.wormhole_ntt_logs')!
    expect(evm.select).toContain("ifNull(raw_evm_logs.topic0, '') AS topic0")
    const create = statements.find(st => st.includes('CREATE TABLE IF NOT EXISTS price_data.wormhole_ntt_logs ('))!
    expect(create).toContain('`extrinsic_index` Nullable(UInt32)')
    const pre = statements.find(st => st.includes('CREATE TABLE IF NOT EXISTS price_data.referendum_preimage_events ('))!
    expect(pre).toContain('`extrinsic_index` Nullable(UInt32)')
  })

  it('covers raw\'s first record through its head in chunks', () => {
    expect(dataUpgradeChunks(null, 100)).toEqual([])
    const C = DATA_UPGRADE_CHUNK_BLOCKS
    expect(dataUpgradeChunks(50, 50 + C)).toEqual([{ from: 50, to: 50 + C }, { from: 50 + C, to: 51 + C }])
    expect(mergeRanges([{ from: 3, to: 5 }, { from: 0, to: 3 }, { from: 9, to: 10 }])).toEqual([{ from: 0, to: 5 }, { from: 9, to: 10 }])
  })

  it('names every declared table and view for validation', () => {
    const names = declaredObjects(statements)
    expect(names).toContain('price_data.gigahdx_reward_records')
    expect(names).toContain('price_data.gigahdx_reward_records_mv')
    expect(names).toContain('price_data.account_activity_v3')
    expect(names.length).toBeGreaterThan(350)
  })
})

// ClickHouse substitutes a SELECT alias into WHERE: `concat(database, '.', name) AS
// name … WHERE concat(database, '.', name) IN …` matched nothing, so the MV upgrade
// plan was always empty and validation saw every object as missing.
describe('system.tables lookups', () => {
  it('never alias the qualified name as `name`', () => {
    const src = readFileSync(new URL('../src/db/schemaBootstrap.ts', import.meta.url), 'utf8')
    expect(src).not.toMatch(/concat\(database, '\.', name\) AS name\b/)
    expect(src.match(/AS qname, create_table_query/g)?.length).toBe(2)
  })
})

// An in-memory raw_events + upgraded table, answering the bootstrap's own queries
// by their query_params, so the coverage logic runs against real chunk arithmetic.
function fakeUpgradeDb(rawBlocks: number[], opts: { failInsertFrom?: number } = {}) {
  const u = DATA_UPGRADES[0]
  const table = new Set<number>()
  let failNext = opts.failInsertFrom
  const queries: string[] = []
  const inRange = (b: number, p: Record<string, unknown>) => b >= Number(p.lo) && b < Number(p.hi)
  const client = {
    async query({ query, query_params = {} }: { query: string; query_params?: Record<string, unknown> }) {
      queries.push(query)
      let v: number | null
      // Raw holds rows of the first upgrade's predicate only; the others find none.
      const mine = query.includes(u.where)
      if (/SELECT max\(block_height\) AS v FROM price_data\.raw_events/.test(query)) v = Math.max(...rawBlocks)
      else if (/NOT IN/.test(query)) v = mine ? rawBlocks.filter(b => inRange(b, query_params) && !table.has(b)).length : 0
      else if (/min\(block_height\)/.test(query)) { const m = mine ? rawBlocks.filter(b => inRange(b, query_params)) : []; v = m.length ? Math.min(...m) : null }
      else throw new Error('unexpected query ' + query)
      return { json: async () => [{ v }] }
    },
    async command({ query, query_params = {} }: { query: string; query_params?: Record<string, unknown> }) {
      queries.push(query)
      expect(query).toContain(`INSERT INTO ${u.table}`)
      if (failNext != null && Number(query_params.lo) >= failNext) { failNext = undefined; throw new Error('chunk insert failed') }
      for (const b of rawBlocks) if (inRange(b, query_params)) table.add(b)
      return {}
    },
  }
  return { client: client as unknown as ClickHouseClient, table, queries }
}

describe('data upgrade coverage', () => {
  const C = DATA_UPGRADE_CHUNK_BLOCKS
  const first = DATA_UPGRADES[0].fromBlock + 10
  // Rows in three chunks: [first], [first + C .. ], [first + 2C ..].
  const raw = [first, first + 5, first + C + 1, first + C + 7, first + 2 * C + 3]

  it('is incomplete after a later chunk fails, though the table reaches raw\'s first record', async () => {
    const db = fakeUpgradeDb(raw, { failInsertFrom: first + C })
    await expect(applyDataUpgrades(db.client)).rejects.toThrow('chunk insert failed')
    expect(db.table.has(first)).toBe(true) // the lowest row IS present — a boundary test would call this complete
    const [state] = await dataUpgradeState(db.client)
    expect(state.incomplete).toEqual([{ from: first + C, to: first + 2 * C }, { from: first + 2 * C, to: first + 2 * C + 4 }])
    expect(state.missing).toEqual([{ from: first + C, to: first + 2 * C + 4 }])
    // The re-run replays only the incomplete chunks, then the state is complete.
    expect(await applyDataUpgrades(db.client)).toBe(2)
    expect([...db.table].sort((a, b) => a - b)).toEqual(raw)
    expect((await dataUpgradeState(db.client))[0].incomplete).toEqual([])
    expect(await applyDataUpgrades(db.client)).toBe(0)
  })

  it('finds a hole in the middle of the table', async () => {
    const db = fakeUpgradeDb(raw)
    for (const b of raw) if (b !== first + C + 7) db.table.add(b)
    expect((await dataUpgradeState(db.client))[0].incomplete).toEqual([{ from: first + C, to: first + 2 * C }])
  })

  // On CH 26.3 an explicit PREWHERE paired with a separate WHERE silently returns a
  // fraction of the rows: every raw read keeps its predicates in one PREWHERE.
  it('never pairs a PREWHERE with a separate WHERE on raw', async () => {
    const db = fakeUpgradeDb(raw, { failInsertFrom: first + C })
    await applyDataUpgrades(db.client).catch(() => {})
    await applyDataUpgrades(db.client)
    for (const q of db.queries.filter(q => q.includes('PREWHERE'))) {
      const afterPrewhere = q.slice(q.indexOf('PREWHERE')).split(/\)\s*WHERE/)[0]
      expect(afterPrewhere, q).not.toMatch(/\bWHERE\b/)
    }
  })
})

// A server modelling what the verification memo reads: raw rows of the first upgrade's
// predicate in numbered PARTS (an insert, an ATTACH and a mutation each take the next
// number, a merge keeps the largest it combined; every write stamps the clock), the
// upgraded table's keys, the memo table, system.parts and mergeTreeIndex.
function fakeMemoDb(rawBlocks: number[]) {
  const u = DATA_UPGRADES[0]
  let number = 0
  const db = {
    clock: 1_000_000,
    parts: [] as Array<{ name: string; blocks: number[]; v: number; t: number }>,
    table: new Set<number>(),
    memo: [] as Array<Record<string, unknown>>,
    antiJoins: [] as number[],
    memoReadFails: false,
  }
  const addPart = (blocks: number[], t = db.clock) => { const v = ++number; db.parts.push({ name: `p_${v}`, blocks, v, t }) }
  for (const b of rawBlocks) addPart([b], db.clock - 10 * 24 * 3600)
  const raw = () => db.parts.flatMap(p => p.blocks)
  const inRange = (b: number, lo: unknown, hi: unknown) => b >= Number(lo) && b < Number(hi)
  const rows = (r: unknown[]) => ({ json: async () => r })
  const client = {
    async query({ query, query_params: p = {} }: { query: string; query_params?: Record<string, unknown> }) {
      if (/SELECT max\(block_height\) AS v FROM price_data\.raw_events/.test(query)) return rows([{ v: Math.max(...raw()) }])
      if (query.includes('toUnixTimestamp(now())')) return rows([{ v: db.clock }])
      if (query.includes(DATA_UPGRADE_CHECKS_TABLE)) {
        if (db.memoReadFails) throw new Error('UNKNOWN_TABLE')
        const latest = new Map<string, Record<string, unknown>>()
        for (const r of db.memo) {
          const k = `${r.upgrade_fp}|${r.chunk_from}|${r.chunk_to}`
          if (!latest.has(k) || Number(latest.get(k)!.verified_at) <= Number(r.verified_at)) latest.set(k, r)
        }
        return rows([...latest.values()].filter(r => (p.fps as string[]).includes(String(r.upgrade_fp)))
          .map(r => ({ upgrade_fp: r.upgrade_fp, chunk_from: r.chunk_from, chunk_to: r.chunk_to, n: String(r.table_keys), x: String(r.table_xor), t: r.verified_at, mark: r.raw_mark })))
      }
      if (query.includes('FROM system.parts') && query.includes('GROUP BY table')) return rows((p.sources as string[]).map(table => ({ table, mark: number })))
      if (query.includes('FROM system.parts')) {
        expect(p.source).toBe(u.source)
        return rows(db.parts.filter(x => x.t >= Number(p.since) || x.v > Number(p.mark)).map(x => ({ name: x.name, t: x.t, v: x.v })))
      }
      if (query.includes('mergeTreeIndex')) {
        return rows(db.parts.filter(x => (p.names as string[]).includes(x.name)).map(x => ({ part_name: x.name, lo: Math.min(...x.blocks), hi: Math.max(...x.blocks) })))
      }
      if (query.includes('groupBitXor(h)')) {
        expect(query).toContain(u.table)
        const byChunk = new Map<number, { n: number; x: bigint }>()
        for (const b of db.table) {
          if (b < Number(p.first) || b > Number(p.head)) continue
          const c = Math.floor((b - Number(p.first)) / Number(p.size))
          const e = byChunk.get(c) ?? { n: 0, x: 0n }
          byChunk.set(c, { n: e.n + 1, x: e.x ^ BigInt(b) * 2654435761n })
        }
        return rows([...byChunk].map(([chunk, e]) => ({ chunk, n: String(e.n), x: String(e.x) })))
      }
      const mine = query.includes(u.where)
      if (/NOT IN/.test(query)) {
        if (mine) db.antiJoins.push(Number(p.lo))
        return rows([{ v: mine ? raw().filter(b => inRange(b, p.lo, p.hi) && !db.table.has(b)).length : 0 }])
      }
      if (/min\(block_height\)/.test(query)) { const m = mine ? raw().filter(b => inRange(b, p.lo, p.hi)) : []; return rows([{ v: m.length ? Math.min(...m) : null }]) }
      throw new Error('unexpected query ' + query)
    },
    async command({ query, query_params: p = {} }: { query: string; query_params?: Record<string, unknown> }) {
      expect(query).toContain(`INSERT INTO ${u.table}`)
      for (const b of raw()) if (inRange(b, p.lo, p.hi)) db.table.add(b)
      return {}
    },
    async insert({ table, values }: { table: string; values: Array<Record<string, unknown>> }) {
      expect(table).toBe(DATA_UPGRADE_CHECKS_TABLE)
      db.memo.push(...values)
      return {}
    },
  }
  return {
    client: client as unknown as ClickHouseClient,
    db,
    /** A raw insert that reached the source only (no view): a new numbered part. */
    rawInsert: (b: number) => addPart([b]),
    /** An old part attached back: a new number, its files' old modification time. */
    attach: (b: number) => addPart([b], db.clock - 30 * 24 * 3600),
    /** A mutation rewriting the part holding block b (no number of its own here: only the write time moves). */
    rewrite: (b: number) => { const x = db.parts.find(q => q.blocks.includes(b))!; x.t = db.clock },
    /** A merge of every part: the largest number, rows unchanged. */
    mergeAll: (t: number) => { db.parts = [{ name: `m_${number}`, blocks: raw(), v: number, t }] },
  }
}

describe('data upgrade verification memo', () => {
  const C = DATA_UPGRADE_CHUNK_BLOCKS
  const first = DATA_UPGRADES[0].fromBlock + 10
  const raw = [first, first + 5, first + C + 1, first + C + 7, first + 2 * C + 3, first + 3 * C + 2]
  const day = 24 * 3600
  const checked = async (client: ClickHouseClient, record = true) => (await dataUpgradeState(client, { record }))[0]
  const complete = () => { const f = fakeMemoDb(raw); for (const b of raw) f.db.table.add(b); return f }

  it('records what it verified and then skips only the chunks whose raw and table stand still', async () => {
    const f = complete()
    expect(await applyDataUpgrades(f.client)).toBe(0)
    expect(f.db.antiJoins.length).toBe(4)
    expect(f.db.memo.map(r => r.chunk_from)).toEqual([first, first + C, first + 2 * C, first + 3 * C])
    f.db.clock += day; f.db.antiJoins = []
    const state = await checked(f.client)
    expect(state).toMatchObject({ incomplete: [], checked: 0, skipped: 4 })
    expect(f.db.antiJoins).toEqual([])
  })

  it('re-checks and finds a key the table lost after it was recorded', async () => {
    const f = complete()
    await applyDataUpgrades(f.client)
    f.db.clock += day; f.db.antiJoins = []
    f.db.table.delete(first + C + 7)
    const state = await checked(f.client)
    expect(state.incomplete).toEqual([{ from: first + C, to: first + 2 * C }])
    expect(f.db.antiJoins).toEqual([first + C])
  })

  it('finds the loss even when the table also gained a key in the same chunk', async () => {
    const f = complete()
    await applyDataUpgrades(f.client)
    f.db.clock += day
    f.db.table.delete(first + C + 7)
    f.db.table.add(first + C + 9) // e.g. a catch-up's row: the key count is unchanged
    expect((await checked(f.client)).incomplete).toEqual([{ from: first + C, to: first + 2 * C }])
  })

  it('finds raw rows that reached the source but not the view, in an old chunk', async () => {
    const f = complete()
    await applyDataUpgrades(f.client)
    f.db.clock += day
    f.rawInsert(first + 8)
    expect((await checked(f.client)).incomplete).toEqual([{ from: first, to: first + C }])
  })

  it('finds an attached part whose files carry an old modification time', async () => {
    const f = complete()
    await applyDataUpgrades(f.client)
    f.db.clock += day
    f.attach(first + 2 * C + 50)
    expect((await checked(f.client)).incomplete).toEqual([{ from: first + 2 * C, to: first + 3 * C }])
  })

  it('re-checks a chunk whose raw part was rewritten after its check, or just before it', async () => {
    const f = complete()
    await applyDataUpgrades(f.client)
    f.db.clock += day; f.db.antiJoins = []
    f.rewrite(first + C + 1)
    expect((await checked(f.client)).skipped).toBe(3)
    expect(f.db.antiJoins).toEqual([first + C])
    // A part written inside the margin before the recorded start also re-checks it.
    const g = complete()
    g.rewrite(first + 2 * C + 3)
    g.db.clock += RAW_CHANGE_MARGIN_SECONDS - 60
    await applyDataUpgrades(g.client)
    g.db.clock += day; g.db.antiJoins = []
    g.db.parts.find(x => x.blocks.includes(first + 2 * C + 3))!.t = g.db.clock - day - RAW_CHANGE_MARGIN_SECONDS + 120
    await checked(g.client)
    expect(g.db.antiJoins).toEqual([first + 2 * C])
  })

  it('lets a merge of unchanged rows through only outside the margin', async () => {
    const f = complete()
    await applyDataUpgrades(f.client)
    f.mergeAll(f.db.clock - 2 * RAW_CHANGE_MARGIN_SECONDS)
    f.db.clock += day
    expect((await checked(f.client)).skipped).toBe(4)
  })

  it('records nothing on a read-only validation, and checks every chunk without a readable memo', async () => {
    const f = complete()
    await checked(f.client, false)
    expect(f.db.memo).toEqual([])
    await applyDataUpgrades(f.client)
    f.db.memoReadFails = true; f.db.antiJoins = []
    expect((await checked(f.client)).checked).toBe(4)
    expect(f.db.antiJoins.length).toBe(4)
  })

  it('never records an incomplete chunk', async () => {
    const f = fakeMemoDb(raw)
    for (const b of raw) if (b !== first + 2 * C + 3) f.db.table.add(b)
    expect((await checked(f.client)).incomplete).toEqual([{ from: first + 2 * C, to: first + 3 * C }])
    expect(f.db.memo.map(r => r.chunk_from)).not.toContain(first + 2 * C)
  })

  it('keys a memo on everything a verdict depends on', () => {
    const u = DATA_UPGRADES[1]
    expect(dataUpgradeFingerprint({ ...u })).toBe(dataUpgradeFingerprint(u))
    expect(dataUpgradeFingerprint({ ...u, where: `${u.where} AND 1` })).not.toBe(dataUpgradeFingerprint(u))
    expect(dataUpgradeFingerprint({ ...u, select: `${u.select}, 1` })).not.toBe(dataUpgradeFingerprint(u))
    expect(dataUpgradeFingerprint({ ...u, table: 'price_data.other' })).not.toBe(dataUpgradeFingerprint(u))
  })

  // The fingerprint must cover exactly the region the anti-join reads: every key that
  // states no tableChunks of its own bounds its table side to the chunk's blocks.
  it('fingerprints the region each anti-join reads', () => {
    for (const u of DATA_UPGRADES) {
      const key = u.key ?? RAW_ROW_KEY
      if (key.tableChunks == null) {
        // An anti-join may read less than the fingerprint covers (the pots' accounts), never more.
        expect(key.tableWhere === RAW_ROW_KEY.tableWhere || key.tableWhere.endsWith(` AND ${RAW_ROW_KEY.tableWhere}`), u.table).toBe(true)
        expect(tableChunksSql(u)).toContain(`cityHash64(${key.columns})`)
      } else {
        expect(key.tableChunks).toContain(`cityHash64(${key.columns.split(',').map(c => `t.${c.trim()}`).join(', ')})`)
      }
    }
  })

  // Hashing the table's side of the hour join reaches the memory cap; an unreadable
  // fingerprint re-checks every chunk.
  it('hashes the hour list, never the table, when it fingerprints a joined table', () => {
    expect(TABLE_CHUNKS_SETTINGS.query_plan_join_swap_table).toBe('false')
    const bootstrap = readFileSync(new URL('../src/db/schemaBootstrap.ts', import.meta.url), 'utf8')
    const at = bootstrap.indexOf('async function tableChunkFingerprints(')
    expect(bootstrap.slice(at, bootstrap.indexOf('\n}\n', at))).toContain('clickhouse_settings: TABLE_CHUNKS_SETTINGS')
    for (const u of DATA_UPGRADES) {
      const chunks = u.key?.tableChunks
      if (chunks != null) expect(chunks.replace(/\s+/g, ' '), u.table).toMatch(new RegExp(`FROM ${u.table} AS t (FINAL )?INNER JOIN \\(`))
    }
  })

  it('is declared in the schema files', () => {
    expect(declaredObjects(statements)).toContain(DATA_UPGRADE_CHECKS_TABLE)
  })
})

// A fake server holding one view: DROP/CREATE change `live` exactly as ClickHouse
// would; `lose` makes a statement EXECUTE and then still throw at the client (the
// ambiguous timeout), `refuse` makes it throw without executing. `failReads` makes the
// next N system.tables readbacks throw; `slowDrop` makes the DROP throw at the client
// while it is still running for that many system.processes polls, and only then drop;
// `slowRestore` does the same to the restore (a CREATE of the captured `restoreOf` text);
// `hangingDrop` makes the DROP take effect at once yet throw at the client and stay in
// system.processes for that many polls (its completion changes nothing further);
// `linger` makes a statement execute and RETURN normally at the client, yet stay listed
// in system.processes for that many polls.
// system.processes is modelled per query_id: every poll is one tick for every running
// statement, and it answers the count of ONLY the ids it was asked about. Each poll's
// ids and settings are recorded (`polls`), so a test can assert what was waited for.
// The server clock advances a second per read, from 12:00:00.
function fakeViewDb(initial: string | null, opts: { lose?: (q: string) => boolean; refuse?: (q: string) => boolean; failReads?: number; slowDrop?: number; slowRestore?: number; hangingDrop?: number; linger?: (q: string) => number } = {}) {
  const running = new Map<string, { left: number; settle: () => void }>()
  const state = { live: initial as string | null, commands: [] as string[], queryIds: [] as Array<string | undefined>, reads: 0, polls: [] as Array<{ ids: string[]; query: string }>, failReads: opts.failReads ?? 0, clock: 0 }
  const run = (id: string | undefined, left: number, settle: () => void) => { expect(id, 'every statement runs under a query_id').toBeTruthy(); running.set(id!, { left, settle }) }
  const client = {
    command: vi.fn(async ({ query, query_id }: { query: string; query_id?: string }) => {
      state.commands.push(query)
      state.queryIds.push(query_id)
      if (opts.refuse?.(query)) throw new Error('refused')
      if (query.startsWith('DROP VIEW') && opts.slowDrop) { run(query_id, opts.slowDrop, () => { state.live = null }); throw new Error('Timeout error') }
      if (query.startsWith('DROP VIEW') && opts.hangingDrop) { state.live = null; run(query_id, opts.hangingDrop, () => {}); throw new Error('Timeout error') }
      if (query === initial && opts.slowRestore && state.live == null) {
        run(query_id, opts.slowRestore, () => { state.live = query })
        throw new Error('Timeout error')
      }
      if (query.startsWith('DROP VIEW')) state.live = null
      else if (query.startsWith('CREATE')) {
        if (state.live != null && !/IF NOT EXISTS/.test(query)) throw new Error('already exists')
        if (state.live == null) state.live = query
      }
      const lingers = opts.linger?.(query) ?? 0
      if (lingers > 0) run(query_id, lingers, () => {})
      if (opts.lose?.(query)) throw new Error('Timeout error')
    }),
    query: vi.fn(async ({ query, query_params }: { query: string; query_params?: Record<string, unknown> }) => {
      if (query.includes('system.processes')) {
        expect(query).toContain('query_id IN {ids:Array(String)}')
        const ids = query_params?.ids as string[]
        expect(Array.isArray(ids) && ids.length > 0).toBe(true)
        state.polls.push({ ids: [...ids], query })
        for (const [id, r] of [...running]) if (--r.left === 0) { running.delete(id); r.settle() }
        return { json: async () => [{ n: String(ids.filter(id => running.has(id)).length) }] }
      }
      if (query.includes('now()')) return { json: async () => [{ t: `2026-10-05 12:00:${String(state.clock++).padStart(2, '0')}` }] }
      state.reads++
      if (state.failReads > 0) { state.failReads--; throw new Error('connect ECONNRESET') }
      return { json: async () => state.live == null ? [] : [{ q: state.live }] }
    }),
  } as unknown as ClickHouseClient
  return { client, state }
}
const noSleep = { sleep: async () => {} }

// A view whose SELECT alone changed is altered in place: one statement, no window.
describe('MV query upgrade in place', () => {
  const NAME = 'price_data.pool_swap_legs_mv'
  const OLD = `CREATE MATERIALIZED VIEW ${NAME} TO price_data.pool_swap_legs (\`venue\` String) AS SELECT 'old' AS venue FROM price_data.raw_events`
  const NEW = `CREATE MATERIALIZED VIEW IF NOT EXISTS ${NAME} TO price_data.pool_swap_legs (\`venue\` String) AS SELECT 'new' AS venue FROM price_data.raw_events;`
  const db = (o: { refuse?: boolean; lose?: boolean } = {}) => {
    let live: string | null = OLD
    const commands: string[] = []
    const client = {
      command: async ({ query }: { query: string }) => {
        commands.push(query)
        if (o.refuse) throw new Error('refused')
        live = live!.replace("'old'", "'new'")
        if (o.lose) throw new Error('Timeout error.')
      },
      query: async () => ({ json: async () => [{ q: live }] }),
    } as unknown as ClickHouseClient
    return { client, commands }
  }

  it('sends one ALTER holding the schema SELECT and checks the definition is live', async () => {
    const { client, commands } = db()
    expect(await alterViewQuery(client, NAME, NEW, "'new'", noSleep)).toBe(1)
    expect(commands).toEqual([`ALTER TABLE ${NAME} MODIFY QUERY SELECT 'new' AS venue FROM price_data.raw_events`])
  })

  it('trusts the live definition, not the client, about the outcome', async () => {
    expect(await alterViewQuery(db({ lose: true }).client, NAME, NEW, "'new'", noSleep)).toBe(1)
    await expect(alterViewQuery(db({ refuse: true }).client, NAME, NEW, "'new'", noSleep)).rejects.toThrow(/refused.*old definition is still live and no rows were missed/)
  })

  it('plans a listed view only while its definition is the older one, and the schema satisfies every marker', () => {
    const dir = new URL('../../clickhouse/schema/', import.meta.url)
    const statements = selectSchemaFiles(readdirSync(dir)).flatMap(f => splitSqlStatements(readFileSync(new URL(f, dir), 'utf8')))
    for (const { name, marker } of MV_QUERY_UPGRADES) {
      const create = createStatementFor(statements, name)
      expect(create, name).toBeDefined()
      expect(viewQuery(create!), name).toContain(marker)
      expect(viewQuery(create!), name).toMatch(/^(SELECT|WITH) /)
      expect(mvQueryUpgradePlan(new Map([[name, create!]]))).toEqual([])
      expect(mvQueryUpgradePlan(new Map([[name, create!.replace(marker, 'another text')]]))).toEqual([name])
    }
    expect(mvQueryUpgradePlan(new Map())).toEqual([])
  })
})

// A projection added to a table a fold publishes by REPLACE PARTITION, built for the parts
// an existing database already holds.
describe('projection upgrades', () => {
  const U = { table: 'price_data.t', projection: 'p_new', replaces: 'p_old' }
  /** `lacking`: what each successive count of parts without the projection answers. */
  const db = (lacking: number[], { refuse = false, held = true } = {}) => {
    const commands: Array<{ query: string; settings?: unknown }> = []
    let at = 0
    const client = {
      command: async ({ query, clickhouse_settings }: { query: string; clickhouse_settings?: unknown }) => {
        commands.push({ query, settings: clickhouse_settings })
        if (refuse && query.includes('MATERIALIZE')) throw new Error('Timeout error.')
      },
      query: async ({ query }: { query: string }) => ({
        json: async () => query.includes('system.parts')
          ? [{ n: String(lacking[Math.min(at++, lacking.length - 1)]) }]
          : [{ q: `CREATE TABLE t (a UInt8, ${held ? 'PROJECTION p_old (SELECT a), ' : ''}PROJECTION p_old_2 (SELECT a)) ENGINE = MergeTree` }],
      }),
    } as unknown as ClickHouseClient
    return { client, commands, sent: () => commands.map(c => c.query) }
  }
  // The twin may lack a projection its live table has, never the reverse: a fold's
  // REPLACE PARTITION between the two statements would be refused.
  const DROPS = ['ALTER TABLE price_data.t_staging DROP PROJECTION IF EXISTS p_old', 'ALTER TABLE price_data.t DROP PROJECTION IF EXISTS p_old']

  it('builds the projection, waits for it, then drops the replaced one from the twin first', async () => {
    const d = db([3, 0])
    expect(await applyProjectionUpgrades(d.client, [U])).toBe(3)
    expect(d.sent()).toEqual(['ALTER TABLE price_data.t MATERIALIZE PROJECTION p_new', ...DROPS])
    expect(d.commands[0].settings).toEqual({ mutations_sync: '1' })
  })

  // Dropping an absent projection would still rewrite every part, on every deploy.
  it('sends nothing once every part holds it and the replaced one is gone', async () => {
    const d = db([0], { held: false })
    expect(await applyProjectionUpgrades(d.client, [U])).toBe(0)
    expect(d.sent()).toEqual([])
  })

  it('builds again for a part published without it meanwhile', async () => {
    const d = db([3, 1, 0])
    await applyProjectionUpgrades(d.client, [U])
    expect(d.sent().filter(q => q.includes('MATERIALIZE'))).toHaveLength(2)
  })

  it('keeps the replaced projection, and does not fail the bootstrap, while a part lacks the new one', async () => {
    const d = db([3], { refuse: true })
    expect(await applyProjectionUpgrades(d.client, [U])).toBe(0)
    expect(d.sent().some(q => q.includes('DROP'))).toBe(false)
  })

  it('declares each on its table and, where a fold publishes from one, the twin after it, and no longer declares what it replaces', () => {
    const statements = selectSchemaFiles(readdirSync(dir)).flatMap(f => splitSqlStatements(readFileSync(new URL(f, dir), 'utf8')))
      .map(q => q.replace(/^[ \t]*--.*$/gm, '').trim())
    for (const u of PROJECTION_UPGRADES) {
      const createOf = (table: string) => statements.find(q => q.startsWith(`CREATE TABLE IF NOT EXISTS ${table} `))
      const twin = createOf(`${u.table}_staging`) ? [`${u.table}_staging`] : []
      const definitions = [u.table, ...twin].map(table => {
        const create = createOf(table)!
        const at = statements.findIndex(q => q.startsWith(`ALTER TABLE ${table} ADD PROJECTION IF NOT EXISTS ${u.projection} `))
        expect(at, table).toBeGreaterThan(statements.indexOf(create))
        const definition = statements[at].split('ADD PROJECTION IF NOT EXISTS ')[1]
        expect(create, table).toContain(`PROJECTION ${definition}`)
        if (u.replaces) expect(create, table).not.toContain(`PROJECTION ${u.replaces} `)
        return { at, definition }
      })
      if (!twin.length) continue
      expect(definitions[0].at).toBeLessThan(definitions[1].at)
      expect(definitions[1].definition).toBe(definitions[0].definition)
    }
  })

  // A replacing table that drops the projection of a merged part, or refuses the merge, would
  // leave reads without it or parts without merges.
  it('rebuilds the projection when a merge replaces rows, on fresh and existing databases alike', () => {
    const statements = splitSqlStatements(readFileSync(new URL('001_tables.sql', dir), 'utf8')).map(q => q.replace(/^[ \t]*--.*$/gm, '').trim())
    for (const table of ['price_data.erc20_transfer_deltas', 'price_data.atoken_scaled_deltas']) {
      expect(statements.find(q => q.startsWith(`CREATE TABLE IF NOT EXISTS ${table} `))).toContain("deduplicate_merge_projection_mode = 'rebuild'")
      const setting = statements.indexOf(`ALTER TABLE ${table} MODIFY SETTING deduplicate_merge_projection_mode = 'rebuild'`)
      expect(setting).toBeGreaterThan(-1)
      expect(setting).toBeLessThan(statements.findIndex(q => q.startsWith(`ALTER TABLE ${table} ADD PROJECTION`)))
    }
  })
})

describe('MV upgrade swap', () => {
  const OLD = 'CREATE MATERIALIZED VIEW price_data.v_mv AS SELECT 1 FROM hand_list'
  const NEW = 'CREATE MATERIALIZED VIEW IF NOT EXISTS price_data.v_mv AS SELECT 1 FROM erc20_wallet_contracts'
  const MARK = 'erc20_wallet_contracts'
  // An MV_UPGRADES entry whose catch-up is a spy recording the windows it was run over.
  const up = (backfill: string) => ({ marker: MARK, backfill, catchUp: vi.fn(async (_c: ClickHouseClient, w: { from: string; to: string }) => `filled ${w.from}..${w.to}`) })
  // The swap's own settle poll asks for exactly its DROP's and CREATE's query_ids.
  const expectSwapPoll = (db: ReturnType<typeof fakeViewDb>) => {
    const [poll] = db.state.polls
    expect(poll.ids).toHaveLength(2)
    expect(poll.ids[0]).toBe(db.state.queryIds[0])
    if (db.state.queryIds.length > 1 && db.state.commands[1] === NEW) expect(poll.ids[1]).toBe(db.state.queryIds[1])
    expect(new Set(poll.ids).size).toBe(2)
  }

  // A clean swap leaves a window — rows inserted between the DROP and the CREATE
  // reached no view — so its catch-up runs over exactly that window, every time.
  it('swaps a view, checks the new definition is live, and runs the catch-up for its window', async () => {
    const db = fakeViewDb(OLD)
    const u = up('the catch-up')
    expect(await swapView(db.client, 'price_data.v_mv', OLD, NEW, u, noSleep)).toBe(2)
    expect(db.state.live).toBe(NEW)
    // Settlement is checked on the clean path too, for the two statements it sent.
    expect(db.state.polls).toHaveLength(1)
    expectSwapPoll(db)
    expect(db.state.polls[0].ids).toEqual(db.state.queryIds)
    // The window opens before the DROP (first clock read) and closes after the CREATE.
    expect(u.catchUp).toHaveBeenCalledTimes(1)
    expect(u.catchUp).toHaveBeenCalledWith(db.client, { from: '2026-10-05 12:00:00', to: '2026-10-05 12:00:01' })
    expect(u.catchUp.mock.invocationCallOrder[0]).toBeGreaterThan((db.client.command as unknown as ReturnType<typeof vi.fn>).mock.invocationCallOrder[1])
  })

  // The new definition reads back, but the DROP is still listed in system.processes:
  // no success is claimed and no catch-up is run.
  it('reports UNKNOWN, not success, when the new marker reads back but the drop is still running', async () => {
    const db = fakeViewDb(OLD, { linger: q => q.startsWith('DROP') ? 50 : 0 })
    const u = up('the catch-up')
    const err = await swapView(db.client, 'price_data.v_mv', OLD, NEW, u, { ...noSleep, settleAttempts: 4 }).then(() => new Error('resolved'), e => e as Error)
    expect(db.state.live).toBe(NEW) // the marker IS visible
    expect(err.message).toMatch(/NEW definition reads back live.*state is UNKNOWN.*still in system\.processes.*NO catch-up was run.*the catch-up/)
    expect(err.message).toContain(db.state.queryIds[0]!)
    expect(db.state.polls).toHaveLength(4)
    for (const poll of db.state.polls) expect(poll.ids).toEqual(db.state.queryIds)
    expect(u.catchUp).not.toHaveBeenCalled()
  })

  it('succeeds once a lingering drop leaves system.processes within the wait', async () => {
    const db = fakeViewDb(OLD, { linger: q => q.startsWith('DROP') ? 3 : 0 })
    const u = up('x')
    expect(await swapView(db.client, 'price_data.v_mv', OLD, NEW, u, { ...noSleep, settleAttempts: 4 })).toBe(2)
    expect(db.state.polls).toHaveLength(3)
    expect(u.catchUp).toHaveBeenCalledTimes(1)
  })

  // A statement of SOMETHING ELSE still running is not this swap's business: the poll
  // asks only for the swap's own ids, and the server answers only for those.
  it('waits only for its own query ids', async () => {
    const db = fakeViewDb(OLD, { linger: q => q === 'SELECT sleep(3)' ? 50 : 0 })
    await db.client.command({ query: 'SELECT sleep(3)', query_id: 'unrelated' })
    expect(await swapView(db.client, 'price_data.v_mv', OLD, NEW, up('x'), { ...noSleep, settleAttempts: 2 })).toBe(2)
    expect(db.state.polls).toHaveLength(1)
    expect(db.state.polls[0].ids).toEqual(db.state.queryIds.slice(1))
    expect(db.state.polls[0].ids).not.toContain('unrelated')
  })

  it('fails the upgrade, naming the window, when the catch-up after a clean swap fails', async () => {
    const db = fakeViewDb(OLD)
    const u = { ...up('the catch-up'), catchUp: vi.fn(async () => { throw new Error('insert refused') }) }
    await expect(swapView(db.client, 'price_data.v_mv', OLD, NEW, u, { ...noSleep, attempts: 2 })).rejects.toThrow(/NEW definition is live, but its catch-up for rows inserted between 2026-10-05 12:00:00 and 2026-10-05 12:00:01.*insert refused.*the catch-up/)
    expect(u.catchUp).toHaveBeenCalledTimes(2) // retried: it is idempotent
    expect(db.state.live).toBe(NEW)
  })

  it('restores the old view and names the gap when the new definition is refused', async () => {
    const db = fakeViewDb(OLD, { refuse: q => q === NEW })
    const u = up('the catch-up')
    await expect(swapView(db.client, 'price_data.v_mv', OLD, NEW, u, noSleep)).rejects.toThrow(/old definition was restored.*between 2026-10-05 12:00:00 and 2026-10-05 12:00:01.*missed both views; its catch-up filled them/)
    expect(db.state.commands).toEqual(['DROP VIEW IF EXISTS price_data.v_mv', NEW, OLD])
    expect(db.state.live).toBe(OLD)
    expectSwapPoll(db)
    // The gap closes at the restore: the catch-up runs over drop..restore.
    expect(u.catchUp).toHaveBeenCalledWith(db.client, { from: '2026-10-05 12:00:00', to: '2026-10-05 12:00:01' })
  })

  // The case the old code missed: the DROP executes on the server, the client
  // times out, and the error used to leave before anything was checked or restored.
  it('restores the old view when the drop executed but the client errored', async () => {
    const db = fakeViewDb(OLD, { lose: q => q.startsWith('DROP') })
    await expect(swapView(db.client, 'price_data.v_mv', OLD, NEW, up('the catch-up'), noSleep)).rejects.toThrow(/Timeout error.*old definition was restored.*missed both views; its catch-up filled them/)
    expectSwapPoll(db)
    expect(db.state.commands).toEqual(['DROP VIEW IF EXISTS price_data.v_mv', OLD])
    expect(db.state.live).toBe(OLD)
  })

  it('reports nothing missed when the drop never ran', async () => {
    const db = fakeViewDb(OLD, { refuse: q => q.startsWith('DROP') })
    await expect(swapView(db.client, 'price_data.v_mv', OLD, NEW, up('x'), noSleep)).rejects.toThrow(/OLD definition is still live.*no rows were missed/)
    expect(db.state.live).toBe(OLD)
  })

  // A DROP that reports success without running turns `CREATE … IF NOT EXISTS` into a no-op.
  it('fails when a clean CREATE left the old definition live', async () => {
    const db = fakeViewDb(OLD)
    const client = { ...db.client, command: vi.fn(async ({ query }: { query: string }) => { if (!query.startsWith('DROP')) await db.client.command({ query }) }) } as unknown as ClickHouseClient
    await expect(swapView(client, 'price_data.v_mv', OLD, NEW, up('x'), noSleep)).rejects.toThrow(/OLD definition is still live/)
  })

  it('succeeds when the create executed but the client errored, and runs the catch-up', async () => {
    const db = fakeViewDb(OLD, { lose: q => q === NEW })
    const u = up('x')
    expect(await swapView(db.client, 'price_data.v_mv', OLD, NEW, u, noSleep)).toBe(2)
    expect(db.state.live).toBe(NEW)
    expectSwapPoll(db)
    expect(u.catchUp).toHaveBeenCalledWith(db.client, { from: '2026-10-05 12:00:00', to: '2026-10-05 12:00:01' })
  })

  it('says the view is absent when the restore fails too', async () => {
    const db = fakeViewDb(OLD, { refuse: q => q.startsWith('CREATE') })
    const u = up('x')
    await expect(swapView(db.client, 'price_data.v_mv', OLD, NEW, u, noSleep)).rejects.toThrow(/ABSENT.*since 2026-10-05 12:00:00/)
    expect(u.catchUp).not.toHaveBeenCalled()
    expect(db.state.live).toBeNull()
  })

  it('retries a readback that fails transiently, then restores', async () => {
    const db = fakeViewDb(OLD, { lose: q => q.startsWith('DROP'), failReads: 3 })
    await expect(swapView(db.client, 'price_data.v_mv', OLD, NEW, up('the catch-up'), noSleep)).rejects.toThrow(/old definition was restored.*its catch-up filled them/)
    expect(db.state.live).toBe(OLD)
    expect(db.state.reads).toBeGreaterThanOrEqual(5)
  })

  it('says the view may be absent when it can never be read back, without guessing', async () => {
    const db = fakeViewDb(OLD, { lose: q => q.startsWith('DROP'), failReads: 100 })
    await expect(swapView(db.client, 'price_data.v_mv', OLD, NEW, up('x'), { ...noSleep, attempts: 3 })).rejects.toThrow(/could not be read back.*failed after 3 attempts.*may be ABSENT/)
    expect(db.state.commands).toEqual(['DROP VIEW IF EXISTS price_data.v_mv'])
  })

  // The restore's own client error is as ambiguous as the swap's: it executed, the
  // response was lost. Read back, it is restored — not "absent", and not retried into
  // an "already exists".
  it('reconciles a restore whose response failed by reading it back', async () => {
    const db = fakeViewDb(OLD, { lose: q => q.startsWith('DROP') || q === OLD })
    await expect(swapView(db.client, 'price_data.v_mv', OLD, NEW, up('x'), noSleep)).rejects.toThrow(/old definition was restored — rows inserted between/)
    expect(db.state.commands).toEqual(['DROP VIEW IF EXISTS price_data.v_mv', OLD])
    expect(db.state.live).toBe(OLD)
  })

  it('retries a restore that did not take while the view is still absent', async () => {
    let refusals = 2
    const db = fakeViewDb(OLD, { lose: q => q.startsWith('DROP'), refuse: q => q === OLD && refusals-- > 0 })
    await expect(swapView(db.client, 'price_data.v_mv', OLD, NEW, up('x'), noSleep)).rejects.toThrow(/old definition was restored/)
    expect(db.state.commands.filter(c => c === OLD)).toHaveLength(3)
    expect(db.state.live).toBe(OLD)
  })

  // The DROP's client errors while the server is still executing it: read back at once,
  // the old view is still there and the swap would report "nothing missed" — then the
  // DROP lands and the view is gone. Waiting for it to leave system.processes first
  // sees the absent view, and restores it.
  it('waits for a still-running drop before deciding nothing was missed', async () => {
    const db = fakeViewDb(OLD, { slowDrop: 3 })
    await expect(swapView(db.client, 'price_data.v_mv', OLD, NEW, up('the catch-up'), noSleep)).rejects.toThrow(/old definition was restored.*missed both views/)
    expect(db.state.polls).toHaveLength(3)
    for (const poll of db.state.polls) expect(poll.ids[0]).toBe(db.state.queryIds[0])
    expect(db.state.live).toBe(OLD)
  })

  it('never claims nothing was missed while the drop is still running', async () => {
    const db = fakeViewDb(OLD, { slowDrop: 50 })
    await expect(swapView(db.client, 'price_data.v_mv', OLD, NEW, up('x'), { ...noSleep, settleAttempts: 4 })).rejects.toThrow(/still in system\.processes.*DROP may still be executing/)
  })

  // The view reads back absent while the DROP is still in system.processes after the
  // wait: a restore now could be dropped again by the DROP completing after it, and
  // reported "restored" while the view is gone. Nothing is restored; UNKNOWN, naming
  // the unsettled query ids.
  it('reports UNKNOWN and issues no restore while an absent view\'s drop is unsettled', async () => {
    const db = fakeViewDb(OLD, { hangingDrop: 50 })
    const u = up('the catch-up')
    const err = await swapView(db.client, 'price_data.v_mv', OLD, NEW, u, { ...noSleep, settleAttempts: 4 }).then(() => new Error('resolved'), e => e as Error)
    expect(u.catchUp).not.toHaveBeenCalled()
    expect(err.message).toMatch(/state is UNKNOWN.*still in system\.processes.*NO restore was issued.*re-run.*the catch-up/)
    expect(err.message).toContain(db.state.queryIds[0]!)
    expect(err.message).not.toMatch(/restored|is ABSENT/)
    expect(db.state.commands).toEqual(['DROP VIEW IF EXISTS price_data.v_mv'])
    expect(db.state.polls).toHaveLength(4)
    for (const poll of db.state.polls) expect(poll.ids[0]).toBe(db.state.queryIds[0])
    expect(db.state.live).toBeNull()
  })

  it('restores an absent view once the drop has settled, and reads the restore back', async () => {
    const db = fakeViewDb(OLD, { hangingDrop: 3 })
    await expect(swapView(db.client, 'price_data.v_mv', OLD, NEW, up('the catch-up'), noSleep)).rejects.toThrow(/old definition was restored.*missed both views; its catch-up filled them/)
    expect(db.state.commands).toEqual(['DROP VIEW IF EXISTS price_data.v_mv', OLD])
    expect(db.state.polls).toHaveLength(3)
    expect(db.state.reads).toBe(2) // the swap's readback, then the restore's
    expect(db.state.live).toBe(OLD)
  })

  // The restore's client errors while the server is still executing it. Read back at
  // once, the view is absent and would be declared ABSENT (or the restore re-sent into an
  // "already exists"); waiting for its query_id to leave system.processes first finds it
  // restored.
  it('waits for a still-running restore before deciding the view is absent', async () => {
    const db = fakeViewDb(OLD, { lose: q => q.startsWith('DROP'), slowRestore: 3 })
    await expect(swapView(db.client, 'price_data.v_mv', OLD, NEW, up('the catch-up'), noSleep)).rejects.toThrow(/old definition was restored.*missed both views; its catch-up filled them/)
    expect(db.state.commands.filter(c => c === OLD)).toHaveLength(1)
    expect(db.state.polls).toHaveLength(1 + 3) // the swap's settle, then the restore's
    expectSwapPoll(db)
    // The restore's polls ask for the restore's own query_id only.
    const restoreId = db.state.queryIds[db.state.commands.indexOf(OLD)]
    for (const poll of db.state.polls.slice(1)) expect(poll.ids).toEqual([restoreId])
    expect(db.state.live).toBe(OLD)
    // Every statement, the restore included, ran under a query_id it can be settled by.
    expect(db.state.queryIds.every(id => typeof id === 'string' && id.length > 0)).toBe(true)
  })

  it('reports UNKNOWN, never ABSENT, while the restore is still running after the wait', async () => {
    const db = fakeViewDb(OLD, { lose: q => q.startsWith('DROP'), slowRestore: 50 })
    const u = up('the catch-up')
    const err = await swapView(db.client, 'price_data.v_mv', OLD, NEW, u, { ...noSleep, settleAttempts: 4 }).then(() => new Error("resolved"), e => e as Error)
    expect(u.catchUp).not.toHaveBeenCalled()
    expect(err.message).toMatch(/UNKNOWN \(restore may still be running\).*query_id .*still in system\.processes.*the catch-up/)
    expect(err.message).not.toMatch(/is ABSENT/)
    // Not re-sent behind a CREATE that may still land.
    expect(db.state.commands.filter(c => c === OLD)).toHaveLength(1)
  })

  it('reports UNKNOWN when the restored state can never be read back', async () => {
    const db = fakeViewDb(OLD, { lose: q => q.startsWith('DROP') })
    let reads = 0
    const client = {
      ...db.client,
      query: vi.fn(async (args: { query: string }) => {
        if (args.query.includes('system.tables') && ++reads > 1) throw new Error('connect ECONNRESET')
        return (db.client.query as unknown as (a: { query: string }) => Promise<unknown>)(args)
      }),
    } as unknown as ClickHouseClient
    const err = await swapView(client, 'price_data.v_mv', OLD, NEW, up('x'), { ...noSleep, attempts: 2 }).then(() => new Error("resolved"), e => e as Error)
    expect(err.message).toMatch(/UNKNOWN \(it could not be read back\)/)
    expect(err.message).not.toMatch(/is ABSENT/)
  })

  // The erc20 view's catch-up is the refresher's own insert-only-missing fill, over the
  // buckets holding Transfer logs INGESTED in the window (± the margin).
  it('wires the erc20 view\'s catch-up to the bounded insert-only-missing fill over the window', async () => {
    const { MV_UPGRADES } = await import('../src/db/schemaBootstrap.ts')
    const { CATCHUP_INSERT_SQL, CATCHUP_INSERT_PARTY_TRANSFERS_SQL, CATCHUP_WINDOW_BUCKETS_SQL, CATCHUP_BUCKET_BLOCKS, CATCHUP_WINDOW_MARGIN_SECONDS } = await import('../src/services/erc20WalletService.ts')
    const u = MV_UPGRADES.find(m => m.name === 'price_data.erc20_transfer_deltas_mv')!
    const A = '0x531a654d1696ed52e7275a8cede955e82620f99a'
    const B = '0x6a21891db0940491603f3cca0a9f4dba4c6e810c'
    const params: Array<Record<string, unknown> | undefined> = []
    const inserts: Array<Record<string, unknown>> = []
    const client = {
      query: vi.fn(async ({ query, query_params }: { query: string; query_params?: Record<string, unknown> }) => {
        params.push(query_params)
        if (query.includes('erc20:wallet-contracts:current')) return { json: async () => [{ contract: A, asset_id: 222, active: 1 }, { contract: B, asset_id: 69, active: 1 }, { contract: '0xdead', asset_id: 1, active: 0 }] }
        expect(query).toBe(CATCHUP_WINDOW_BUCKETS_SQL)
        return { json: async () => [{ contract: A, bucket: '154' }, { contract: B, bucket: 154 }] }
      }),
      // Every bucket fills the deltas and then their block-first twin, same keys.
      command: vi.fn(async ({ query, query_params }: { query: string; query_params: Record<string, unknown> }) => {
        expect([CATCHUP_INSERT_SQL, CATCHUP_INSERT_PARTY_TRANSFERS_SQL]).toContain(query)
        if (query === CATCHUP_INSERT_SQL) inserts.push(query_params)
      }),
    } as unknown as ClickHouseClient
    const summary = await u.catchUp(client, { from: '2026-10-05 12:00:00', to: '2026-10-05 12:00:07' })
    expect(params[1]).toEqual({ cs: [A, B], size: CATCHUP_BUCKET_BLOCKS, from: '2026-10-05 12:00:00', to: '2026-10-05 12:00:07', margin: CATCHUP_WINDOW_MARGIN_SECONDS })
    const lo = 154 * CATCHUP_BUCKET_BLOCKS
    expect(inserts).toEqual([{ c: A, lo, hi: lo + CATCHUP_BUCKET_BLOCKS - 1 }, { c: B, lo, hi: lo + CATCHUP_BUCKET_BLOCKS - 1 }])
    expect(summary).toMatch(/2 bucket\(s\) of 2 contract\(s\)/)
    // The window is read by INGEST time, widened on both sides.
    expect(CATCHUP_WINDOW_BUCKETS_SQL).toMatch(/ingested_at BETWEEN \{from:DateTime\} - INTERVAL \{margin:UInt32\} SECOND AND \{to:DateTime\} \+ INTERVAL \{margin:UInt32\} SECOND/)
  })

  it('declares a marker for every MV upgrade, present in its schema definition', async () => {
    const { MV_UPGRADES, createStatementFor } = await import('../src/db/schemaBootstrap.ts')
    for (const u of MV_UPGRADES) {
      expect(u.marker, u.name).toMatch(/\S/)
      expect(typeof u.catchUp, u.name).toBe('function')
      expect(createStatementFor(statements, u.name), u.name).toContain(u.marker)
    }
  })

  it('applySchema captures the live definition and puts it back on a failed create', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'schema-'))
    const name = 'price_data.erc20_transfer_deltas_mv'
    const newCreate = `CREATE MATERIALIZED VIEW IF NOT EXISTS ${name} TO price_data.t AS SELECT 1 FROM erc20_wallet_contracts`
    writeFileSync(join(dir, '001_x.sql'), newCreate + ';\n')
    const oldCreate = `CREATE MATERIALIZED VIEW ${name} TO price_data.t AS SELECT 1 FROM hand_list`
    const db = fakeViewDb(oldCreate, { refuse: q => q === newCreate && db.state.commands.filter(c => c === newCreate).length > 1 })
    const query = db.client.query as unknown as (a: { query: string }) => Promise<{ json: () => Promise<unknown[]> }>
    const client = { command: db.client.command, query: vi.fn(async (a: { query: string }) => a.query.includes('IN {names') ? { json: async () => db.state.live == null ? [] : [{ qname: name, q: db.state.live }] } : query(a)) } as unknown as ClickHouseClient
    await expect(applySchema(client, { schemaDir: dir })).rejects.toThrow(/old definition was restored/)
    expect(db.state.commands.slice(1)).toEqual([`DROP VIEW IF EXISTS ${name}`, newCreate, oldCreate])
    expect(db.state.live).toBe(oldCreate)
  })
})

describe('workload statements', () => {
  const refusing = (pattern: RegExp, error: Error) => {
    const commands: string[] = []
    const client = {
      command: async ({ query }: { query: string }) => {
        commands.push(query.trim().split('\n').at(-1)!)
        if (pattern.test(query)) throw error
      },
      query: async () => ({ json: async () => [] }),
    } as unknown as ClickHouseClient
    return { client, commands }
  }
  const files = () => {
    const schemaDir = mkdtempSync(join(tmpdir(), 'schema-workloads-'))
    writeFileSync(join(schemaDir, '001_w.sql'), readFileSync(new URL('032_workloads.sql', dir)))
    writeFileSync(join(schemaDir, '002_t.sql'), 'CREATE TABLE IF NOT EXISTS price_data.t (`a` UInt32) ENGINE = MergeTree ORDER BY a;')
    return schemaDir
  }
  const refusal = new ClickHouseError({ message: 'Syntax error', code: '62', type: 'SYNTAX_ERROR' })

  it('are applied, and a server that refuses them still gets the rest of the schema', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { client, commands } = refusing(/^CREATE (OR REPLACE )?(RESOURCE|WORKLOAD)/m, refusal)
    // The upgrades that follow the files need tables this server does not have.
    await applySchema(client, { schemaDir: files() }).catch(() => {})
    expect(commands.slice(0, 5).map(c => c.split(' ').slice(0, 6).join(' '))).toEqual([
      'CREATE RESOURCE IF NOT EXISTS cpu', 'CREATE WORKLOAD IF NOT EXISTS all', 'CREATE OR REPLACE WORKLOAD live IN', 'CREATE OR REPLACE WORKLOAD default IN', 'CREATE TABLE IF NOT EXISTS price_data.t',
    ])
    expect(warn).toHaveBeenCalledTimes(4)
    warn.mockRestore()
  })

  it('do not hide a lost connection, nor does any other statement get away with a refusal', async () => {
    await expect(applySchema(refusing(/WORKLOAD/, new Error('ECONNREFUSED')).client, { schemaDir: files() })).rejects.toThrow('ECONNREFUSED')
    const { client, commands } = refusing(/CREATE TABLE/, refusal)
    await expect(applySchema(client, { schemaDir: files() })).rejects.toThrow('Syntax error')
    expect(commands.at(-1)).toContain('CREATE TABLE')
  })
})

// A column added by `ALTER TABLE … ADD COLUMN` that never ran leaves the table present
// and every object check green, while every insert naming the column fails.
describe('schema validation compares columns', () => {
  it('reads every declared column with its type, through comments, indexes and ADD COLUMNs', async () => {
    const { declaredColumns } = await import('../src/db/schemaBootstrap.ts')
    const cols = declaredColumns([
      "CREATE TABLE IF NOT EXISTS price_data.t\n(\n    `a` UInt32,\n    -- the manager's key, 'quoted', (paren\n    `b` Nullable(String) DEFAULT NULL,\n    `c` Array(Tuple(x UInt8, y String)) CODEC(ZSTD(1)),\n    `d` Enum8('in' = 1, 'out' = 2),\n    INDEX idx_a a TYPE minmax GRANULARITY 1\n)\nENGINE = MergeTree ORDER BY a",
      'ALTER TABLE price_data.t ADD COLUMN IF NOT EXISTS `e` UInt64 DEFAULT 0 AFTER `d`',
      'CREATE MATERIALIZED VIEW IF NOT EXISTS price_data.t_mv TO price_data.t (`a` UInt32) AS SELECT 1 AS a',
    ])
    expect([...cols.keys()]).toEqual(['price_data.t'])
    expect([...cols.get('price_data.t')!]).toEqual([
      ['a', 'UInt32'], ['b', 'Nullable(String)'], ['c', 'Array(Tuple(x UInt8, y String))'], ['d', "Enum8('in' = 1, 'out' = 2)"], ['e', 'UInt64'],
    ])
    // The real schema: every declared table has its columns read.
    const real = declaredColumns(statements)
    const tables = declaredObjects(statements).filter(n => statements.some(st => st.replace(/^(?:--[^\n]*\n\s*)*/, '').startsWith(`CREATE TABLE IF NOT EXISTS ${n}`)))
    for (const t of tables) expect(real.get(t)?.size, t).toBeGreaterThan(0)
    expect(real.get('price_data.account_activity_totals')?.get('raw_mm_keys')).toBe('UInt64')
    expect(real.get('price_data.account_activity_totals')?.get('raw_change')).toBe('UInt64')
    expect(real.get('price_data.account_activity_totals')?.get('raw_mm_change')).toBe('DateTime')
    expect(real.get('price_data.account_activity_totals')?.get('raw_mm_fp')).toBe('UInt64')
  })

  it('fails validation on a missed ADD COLUMN and on a changed type, whitespace aside', async () => {
    const { validateSchema } = await import('../src/db/schemaBootstrap.ts')
    const dir = mkdtempSync(join(tmpdir(), 'schema-cols-'))
    writeFileSync(join(dir, '001_t.sql'), [
      'CREATE TABLE IF NOT EXISTS price_data.t (`a` UInt32, `b` Decimal(38,18), `c` String) ENGINE = MergeTree ORDER BY a;',
      'ALTER TABLE price_data.t ADD COLUMN IF NOT EXISTS `d` UInt64 DEFAULT 0;',
    ].join('\n'))
    const liveColumns = [{ column: 'a', type: 'UInt32' }, { column: 'b', type: 'Decimal(38, 18)' }, { column: 'c', type: 'Nullable(String)' }]
    const client = {
      query: vi.fn(async ({ query }: { query: string }) => ({
        json: async () => query.includes('system.columns') ? liveColumns.map(c => ({ qname: 'price_data.t', ...c }))
          : query.includes('system.tables') ? [{ qname: 'price_data.t', q: 'CREATE TABLE price_data.t' }]
          : [{ v: null }],
      })),
    } as unknown as ClickHouseClient
    expect(await validateSchema(client, dir)).toEqual([
      'column type differs: price_data.t.c is Nullable(String), declared String',
      'missing column: price_data.t.d UInt64',
    ])
    liveColumns[2].type = 'String'
    liveColumns.push({ column: 'd', type: 'UInt64' })
    expect(await validateSchema(client, dir)).toEqual([])
  })
})

// The hourly closes (027_hour_closes.sql) are AGGREGATED: a close's key lands with the
// first of its hour's rows, so their coverage compares states, not keys, and a chunk
// replays through the view's GROUP BY.
describe('aggregated data upgrades', () => {
  const aggregated = DATA_UPGRADES.filter(u => u.groupBy != null)

  it('are the two hour-close tables, keyed by the readers\' own hour', () => {
    expect(aggregated.map(u => u.table)).toEqual(['price_data.account_balance_hour_closes', 'price_data.reserve_hour_closes'])
    for (const u of aggregated) {
      expect(u.select).toContain(`${HOUR_CLOSE_SQL} AS hour`)
      expect(u.key!.raw).toContain(`${HOUR_CLOSE_SQL} AS hour`)
      expect(u.groupBy!.endsWith(', hour')).toBe(true)
    }
  })

  // Every other entry keeps the fingerprint its memo rows were recorded under, so adding
  // the aggregated fields re-checks nothing that was already verified.
  it('leave every other entry\'s memo fingerprint as it was', () => {
    for (const u of DATA_UPGRADES.filter(d => d.groupBy == null && d.key?.missing == null)) {
      const key = u.key ?? RAW_ROW_KEY
      const legacy = createHash('sha256').update(JSON.stringify([u.table, u.source, key.raw, key.columns, key.tableWhere, key.tableChunks ?? '', u.where, u.mvWhere ?? '', u.select])).digest('hex').slice(0, 32)
      expect(dataUpgradeFingerprint(u), u.table).toBe(legacy)
    }
    const u = aggregated[0]
    expect(dataUpgradeFingerprint({ ...u, groupBy: `${u.groupBy}, 1` })).not.toBe(dataUpgradeFingerprint(u))
    expect(dataUpgradeFingerprint({ ...u, key: { ...u.key!, missing: `${u.key!.missing} ` } })).not.toBe(dataUpgradeFingerprint(u))
  })

  // The check recomputes from raw exactly the states the view writes — each argMaxState's
  // value and version, and the hour's first and last block — over whole hours.
  it('check each hour\'s merged state against raw\'s, over whole hours', () => {
    for (const u of aggregated) {
      const missing = u.key!.missing!
      for (const [, value, version, column] of u.select.matchAll(/argMaxState\((.+?), (tuple\([^)]*\))\) AS (\w+)/g)) {
        expect(missing, column).toContain(`argMax(${value}, ${version})`)
        expect(missing, column).toContain(`argMaxMerge(${column})`)
      }
      expect(missing).toContain('minMerge(first_block_state)')
      expect(missing).toContain('maxMerge(last_block_state)')
      expect(missing).toContain(`greatest({lo:UInt32}, ${HOUR_MARGIN_BLOCKS}) - ${HOUR_MARGIN_BLOCKS}`)
      expect(missing).toContain(`{hi:UInt32} + ${HOUR_MARGIN_BLOCKS}`)
      expect(missing).toContain('HAVING countIf(block_height >= {lo:UInt32} AND block_height < {hi:UInt32}) > 0')
      expect(missing).toContain(u.key!.tableWhere)
      // The table side is read by the chunk's own entities, on the primary key.
      expect(missing).toMatch(/WHERE \(\w+, \w+\) IN \(SELECT /)
    }
    // An hour holds at most HOUR_MARGIN_BLOCKS blocks: the chain's fastest is 2 s.
    expect(HOUR_MARGIN_BLOCKS).toBeGreaterThanOrEqual(3_600 / 1)
  })

  it('cut a replay into sub-ranges that tile the chunk', () => {
    expect(replayRanges({ from: 5, to: 25 })).toEqual([{ from: 5, to: 25 }])
    expect(replayRanges({ from: 5, to: 25 }, 10)).toEqual([{ from: 5, to: 15 }, { from: 15, to: 25 }])
    expect(replayRanges({ from: 5, to: 26 }, 10)).toEqual([{ from: 5, to: 15 }, { from: 15, to: 25 }, { from: 25, to: 26 }])
  })

  // An in-memory server whose raw holds one hour-close chunk: the check answers by the
  // entry's own statement, and the replay is recorded.
  function fakeAggregatedDb(u: (typeof DATA_UPGRADES)[number], first: number, head: number) {
    let complete = false
    const commands: Array<{ query: string; params: Record<string, unknown>; settings: Record<string, unknown> }> = []
    const checks: Array<Record<string, unknown>> = []
    const client = {
      async query({ query, query_params: p = {}, clickhouse_settings: settings = {} }: { query: string; query_params?: Record<string, unknown>; clickhouse_settings?: Record<string, unknown> }) {
        const rows = (r: unknown[]) => ({ json: async () => r })
        if (/SELECT max\(block_height\) AS v FROM price_data\.raw_events/.test(query)) return rows([{ v: head }])
        if (query === u.key!.missing) { checks.push(settings); return rows([{ v: complete ? 0 : 7 }]) }
        if (/min\(block_height\)/.test(query) && query.includes(`FROM price_data.${u.source}`) && query.includes(u.where)) {
          return rows([{ v: Number(p.lo) <= first && first < Number(p.hi) ? first : null }])
        }
        if (/min\(block_height\)/.test(query)) return rows([{ v: null }])
        throw new Error('unreadable') // memo, marks and fingerprints: every chunk is checked
      },
      async command({ query, query_params: p = {}, clickhouse_settings: settings = {} }: { query: string; query_params?: Record<string, unknown>; clickhouse_settings?: Record<string, unknown> }) {
        commands.push({ query, params: p, settings })
        return {}
      },
      async insert() { return {} },
    }
    return { client: client as unknown as ClickHouseClient, commands, checks, markComplete: () => { complete = true } }
  }

  it('replay an incomplete chunk through the view\'s GROUP BY, in sub-ranges, spilling its grouping', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const u = aggregated[0]
      const first = 20_000_000 + 17
      const db = fakeAggregatedDb(u, first, first + 25_000)
      const statements = await applyDataUpgrades(db.client)
      const mine = db.commands.filter(c => c.query.includes(`INSERT INTO ${u.table} `))
      expect(statements).toBe(mine.length)
      expect(mine.map(c => [c.params.lo, c.params.hi])).toEqual(replayRanges({ from: first, to: first + 25_001 }, u.replayBlocks).map(r => [r.from, r.to]))
      for (const c of mine) {
        expect(c.query).toContain(`GROUP BY ${u.groupBy}`)
        expect(c.settings).toEqual(AGGREGATED_UPGRADE_SETTINGS)
      }
      expect(db.checks.every(st => st === AGGREGATED_UPGRADE_SETTINGS)).toBe(true)
      db.markComplete()
      db.commands.length = 0
      expect(await applyDataUpgrades(db.client)).toBe(0)
      expect((await dataUpgradeState(db.client)).find(st => st.table === u.table)!.incomplete).toEqual([])
    } finally {
      warn.mockRestore()
      log.mockRestore()
    }
  })
})

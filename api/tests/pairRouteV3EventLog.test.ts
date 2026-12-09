import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { loadFoldHourInputs, PAIR_ROUTE_V3_FINGERPRINT_SQL, pairRouteV3EventsSql, V3EventLog, type V3EventRow } from '../src/services/pairRouteFold.ts'

// The live route tail is rebuilt at every new raw head, and each build needs every
// v3 pool log up to that head: the logs carry the pools' prices (Swap's sqrt price
// and tick) as well as their liquidity, so they are not topology that may be
// cached on a timer. Read whole, that is ~72k rows (~16 MB of JSON) per head;
// V3EventLog holds the logs up to the last step boundary and reads only the ones
// above it, keeping the prefix only while a fingerprint of everything it was read
// from holds. Its rows must always be the single statement's.

const log = (b: number, ei = 0, name = 'Swap'): V3EventRow => ({
  pool: '0xpool', b, ei, name, sp: String(1_000 + b), tick: b % 50, tl: 0, tu: 0, liq: '0', t0: 5, t1: 10, fee: 3_000, spacing: 60,
})

function fakeClient(table: V3EventRow[], fp: { logs: string; pools: string; tokens: string }) {
  const reads = { prefix: 0, delta: 0, fingerprint: 0 }
  const query = vi.fn(async ({ query, query_params }: { query: string; query_params: Record<string, number> }) => {
    if (query.includes('-- pair-route:v3-fingerprint')) {
      reads.fingerprint++
      return { json: async () => [{ ...fp }] }
    }
    if (query.includes('-- pair-route:v3')) {
      expect(query).toContain('AND block_height > {after:Int64}')
      if (query_params.after === -1) reads.prefix++
      else reads.delta++
      return { json: async () => table.filter(r => r.b > query_params.after && r.b <= query_params.b1) }
    }
    throw new Error(`unexpected query: ${query}`)
  })
  return { client: { query } as never, reads }
}

describe('the v3 logs behind the live tail', () => {
  const table = [log(10), log(1_790, 1), log(1_800, 2, 'Mint'), log(1_801), log(3_599), log(3_600), log(3_650)]
  const statement = (b1: number) => table.filter(r => r.b <= b1)

  it('answers the single statement\'s rows, in its order, at every head', async () => {
    const { client } = fakeClient(table, { logs: '7:1', pools: '1:2', tokens: '3:4' })
    const memo = new V3EventLog(1_800)
    for (const b1 of [1_799, 1_800, 1_801, 3_599, 3_600, 3_700]) expect(await memo.upTo(client, b1)).toEqual(statement(b1))
  })

  it('reads the prefix once per step while its fingerprint holds, and only the delta per head', async () => {
    const { client, reads } = fakeClient(table, { logs: '7:1', pools: '1:2', tokens: '3:4' })
    const memo = new V3EventLog(1_800)
    await memo.upTo(client, 1_801)
    await memo.upTo(client, 1_900)
    await memo.upTo(client, 3_599)
    expect(reads).toEqual({ prefix: 1, delta: 3, fingerprint: 3 })
    await memo.upTo(client, 3_600)
    expect(reads.prefix).toBe(2)
  })

  // A log backfilled below the step, a new pool or a remapped token moves the
  // fingerprint; the prefix is re-read on that same call.
  it.each(['logs', 'pools', 'tokens'] as const)('re-reads the prefix when the %s fingerprint moves', async part => {
    const fp = { logs: '7:1', pools: '1:2', tokens: '3:4' }
    const rows = [...table]
    const { client, reads } = fakeClient(rows, fp)
    const memo = new V3EventLog(1_800)
    await memo.upTo(client, 1_900)
    rows.push(log(1_500, 9))
    rows.sort((x, y) => x.b - y.b || x.ei - y.ei)
    fp[part] = 'moved'
    expect(await memo.upTo(client, 1_900)).toEqual(rows.filter(r => r.b <= 1_900))
    expect(reads.prefix).toBe(2)
  })

  // The fingerprint runs at every head, so it reads only what identifies a stored
  // log and its version: the table's sort key and its ReplacingMergeTree version
  // (a re-ingest restamps it, so any replacement still moves the sum) plus the
  // columns the statement filters on, which it reads anyway. The decoded values
  // are most of a row's width and are never hashed.
  it('hashes each log by its sort key and replacement version, never by its values', () => {
    const schema = readFileSync(new URL('../../clickhouse/schema/010_uniswap_v3.sql', import.meta.url), 'utf8')
    const ddl = schema.split('\n').find(l => l.startsWith('CREATE TABLE IF NOT EXISTS price_data.uniswap_v3_events '))!
    const version = /ENGINE = ReplacingMergeTree\((\w+)\)/.exec(ddl)![1]
    const sortKey = /ORDER BY \(([^)]*)\)/.exec(ddl)![1].split(',').map(c => c.trim())
    const logsPart = /\(SELECT [^\n]*\n\s*FROM price_data\.uniswap_v3_events\n[^\n]*\) AS logs/.exec(PAIR_ROUTE_V3_FINGERPRINT_SQL)![0]
    const hashed = /cityHash64\(([^)]*)\)/.exec(logsPart)![1].split(',').map(c => c.trim())
    expect(hashed).toEqual([...sortKey, 'kind', 'event_name', version])
    for (const wide of ['sqrt_price_x96', 'liquidity', 'tick', 'tick_lower', 'tick_upper', 'amount0', 'amount1', 'aux0', 'aux1', 'contract_address']) {
      expect(logsPart, wide).not.toMatch(new RegExp(`\\b${wide}\\b`))
    }
    // The set it covers is still exactly the logs the prefix statement can read.
    expect(logsPart).toContain("WHERE kind = 'pool' AND event_name IN ('Initialize', 'Swap', 'Mint', 'Burn') AND block_height <= {settled:UInt32}")
    expect(pairRouteV3EventsSql()).toContain("WHERE kind = 'pool' AND event_name IN ('Initialize', 'Swap', 'Mint', 'Burn') AND block_height <= {b1:UInt32}")
  })

  it('shares one prefix read among concurrent builds', async () => {
    const { client, reads } = fakeClient(table, { logs: '7:1', pools: '1:2', tokens: '3:4' })
    const memo = new V3EventLog(1_800)
    await Promise.all([memo.upTo(client, 1_801), memo.upTo(client, 1_802)])
    expect(reads.prefix).toBe(1)
  })

  it('leaves the folded hours\' own statement as it was', () => {
    expect(pairRouteV3EventsSql()).not.toContain('{after:Int64}')
    expect(pairRouteV3EventsSql({ above: true })).toContain('AND block_height <= {b1:UInt32} AND block_height > {after:Int64}')
  })
})

describe('the fold hour reads its histories from the sources it is given', () => {
  const answer = (query: string) => {
    if (query.includes('-- pair-route:blocks')) return [{ b: 5, t: 3_600 }]
    if (query.includes('-- pair-route:fees')) return []
    if (query.includes('-- pair-route:state')) return []
    throw new Error(`unexpected statement: ${query.slice(0, 60)}`)
  }
  const client = { query: vi.fn(async ({ query }: { query: string }) => ({ json: async () => answer(query) })) } as never
  const shared = { priced: [5, 10], usd: new Map(), decimals: () => 12, reservePairs: new Set<string>(), computedAt: '2026-01-01 00:00:00', v3: true }

  it('runs no history statement when every source is given', async () => {
    const v3 = vi.fn(async () => [log(2)])
    const slipFee = vi.fn(async () => [{ b: 3, ei: 0, permill: 50_000 }])
    const slipLevel = vi.fn(async () => [{ b: 4, ei: 0, asset: 5, level: 80 }])
    const inputs = await loadFoldHourInputs(client, { hour: 3_600, minb: 5, maxb: 9 }, shared, { v3, slipFee, slipLevel })
    for (const source of [v3, slipFee, slipLevel]) expect(source).toHaveBeenCalledWith(9)
    expect(inputs.changes.map(c => c.k)).toEqual(expect.arrayContaining(['v:0xpool']))
    expect(inputs.changes.length).toBe(3)
  })
})

// The tail's slip events come from the rare-event ledger, cut at the tail's head
// like the statements' `block_height <= {b1}`.
describe('the tail\'s history sources', () => {
  const source = readFileSync(new URL('../src/services/pairPriceSource.ts', import.meta.url), 'utf8')
  it('cuts the ledgers at the build\'s head and hands every source to the fold', () => {
    expect(source.match(/\.filter\(r => r\.block_height <= b1\)/g)).toHaveLength(2)
    expect(source).toContain("ledger<SlipFeeEvent>(['Omnipool.SlipFeeSet']")
    expect(source).toContain("ledger<SlipLevelEvent>(['Omnipool.AssetSlipFeeLevelSet']")
    expect(source).toContain('}, await tailHistorySources(client))')
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetCacheForTests } from '../src/services/cache.ts'
import { blockListSpanSql, getRecentActivity, inBarrierContextSql, initExplorerService, type ActivityRow } from '../src/services/explorerService.ts'

const ALICE = `0x${'a1'.repeat(32)}`
const BOB = `0x${'b0'.repeat(32)}`
const MESSAGE = `0x${'5e'.repeat(32)}`
const NEW = 18_000_000
const OLD = 5_000_000 // before the MessageQueue migration: messages run inside an inherent

interface Leg { block: number; index: number; ext: number | null; name: 'Currencies.Withdrawn' | 'Currencies.Deposited'; who: string; amount: string }
interface Barrier { block: number; index: number; ext: number | null; ok: boolean }

const withdrawn = (block: number, index: number, ext: number | null, amount: string, who = ALICE): Leg => ({ block, index, ext, name: 'Currencies.Withdrawn', who, amount })
const deposited = (block: number, index: number, ext: number | null, amount: string, who = BOB): Leg => ({ block, index, ext, name: 'Currencies.Deposited', who, amount })

let head = NEW + 1_000
const statements: string[] = []
// Whether the candidate reads apply the barrier condition they are written with, or hand
// the decode every leg.
let narrowed = true
let legs: Leg[] = []
let barriers: Barrier[] = []
const candidateReads: string[] = []

function answer(sql: string): unknown[] {
  if (sql.includes('raw_ingestion_state')) return [{ head }]
  const listed = /block_height IN \(([\d,]+)\)/.exec(sql)?.[1]?.split(',').map(Number)
  if (sql.includes('AS succeeded')) {
    return barriers.filter(b => listed!.includes(b.block)).map(b => ({
      block_height: b.block, ts: '2026-08-20 12:00:00', event_index: b.index, extrinsic_index: b.ext,
      succeeded: b.ok, message_id: MESSAGE, origin_kind: 'Sibling', origin_value: 1000,
    }))
  }
  const wire = (l: Leg) => ({ block_height: l.block, event_index: l.index, extrinsic_index: l.ext, event_name: l.name, who: l.who, asset_id: 5, amount: l.amount })
  if (/SELECT block_height FROM price_data\.xcm_event_activity\b/.test(sql)) {
    const name = sql.includes("event_name = 'Currencies.Withdrawn' AND (extrinsic_index IS NULL") ? 'Currencies.Withdrawn'
      : sql.includes("'Currencies.Deposited'") ? 'Currencies.Deposited' : null
    if (!name) return []
    candidateReads.push(sql)
    return legs.filter(l => l.name === name && (l.ext == null || l.block < 5_433_625)
      && (!narrowed || barriers.some(b => b.block === l.block && b.ext === l.ext)))
      .sort((a, b) => b.block - a.block).map(l => ({ block_height: l.block }))
  }
  if (!listed) return []
  if (sql.includes('xcm_inbound_walk_events')) return legs.filter(l => listed.includes(l.block) && l.ext == null).map(wire)
  if (sql.includes('extrinsic_index IS NOT NULL') && sql.includes('event_name, who')) return legs.filter(l => listed.includes(l.block) && l.ext != null).map(wire)
  if (sql.includes("event_name = 'Currencies.Withdrawn'") && sql.includes('(extrinsic_index IS NULL OR')) return legs.filter(l => listed.includes(l.block) && l.name === 'Currencies.Withdrawn').map(wire)
  return []
}

const read = async (): Promise<string[]> => {
  resetCacheForTests()
  const rows: ActivityRow[] = await getRecentActivity(25, undefined, undefined, 0, 'xcm', {}, undefined, { revenue: false })
  return rows.map(r => `${r.blockHeight}:${r.eventIndex}:${r.xcmDir}:${r.amount}:${r.messageId}`)
}

beforeEach(() => {
  head = NEW + 1_000; narrowed = true; legs = []; barriers = []; candidateReads.length = 0; statements.length = 0
  initExplorerService({ query: vi.fn(async ({ query }: { query: string }) => { statements.push(query); return { json: async () => answer(query) } }) } as never)
})

// A cross-chain walk over every account asks only for the legs of an execution context
// that ran an inbound message. The decode is the authority on what is a row, so the
// condition is right exactly when it leaves out nothing the decode would have shown.
describe('candidates held to the contexts that ran an inbound message', () => {
  it('state the condition on the withdrawals and the deposits, under the page\'s own bound', async () => {
    await read()
    const names = candidateReads.map(sql => sql.includes("event_name = 'Currencies.Withdrawn'") ? 'out' : 'in')
    expect(new Set(names)).toEqual(new Set(['out', 'in']))
    for (const sql of candidateReads) expect(sql).toContain('AND (block_height, ifNull(extrinsic_index, 4294967295)) IN (')
    expect(inBarrierContextSql('block_height < 7')).toContain('WHERE (block_height < 7) AND event_name IN (')
  })

  it('lose no row the decode shows, in either message era', async () => {
    legs = [
      // A remote pull and an arrival, each below its message's barrier.
      withdrawn(NEW + 9, 4, null, '900'), deposited(NEW + 8, 4, null, '800'),
      // Hook-context legs of a block that ran no message (a DCA, a payout).
      withdrawn(NEW + 7, 4, null, '700'), deposited(NEW + 6, 4, null, '600'),
      // A leg above its block's only barrier, and one whose message failed.
      withdrawn(NEW + 5, 9, null, '500'), withdrawn(NEW + 4, 4, null, '400'),
      // The inherent's legs pair with the inherent's barrier; a hook leg beside it does not.
      withdrawn(OLD + 3, 4, 1, '300'), deposited(OLD + 2, 4, 1, '200'), withdrawn(OLD + 1, 4, null, '100'),
    ]
    barriers = [
      { block: NEW + 9, index: 5, ext: null, ok: true }, { block: NEW + 8, index: 5, ext: null, ok: true },
      { block: NEW + 5, index: 5, ext: null, ok: true }, { block: NEW + 4, index: 5, ext: null, ok: false },
      { block: OLD + 3, index: 5, ext: 1, ok: true }, { block: OLD + 2, index: 5, ext: 1, ok: true }, { block: OLD + 1, index: 5, ext: 1, ok: true },
    ]
    const shown = await read()
    expect(shown).toEqual([
      `${NEW + 9}:4:out:900:${MESSAGE}`, `${NEW + 8}:4:in:800:${MESSAGE}`,
      `${OLD + 3}:4:out:300:${MESSAGE}`, `${OLD + 2}:4:in:200:${MESSAGE}`,
    ])
    narrowed = false
    expect(await read()).toEqual(shown)
  })

  // Nothing about the far chain decides the row: no journey, delivery or settlement is
  // known here, and the send still shows with the message id a later decode is matched by.
  it('show a send whose arrival is still open', async () => {
    legs = [withdrawn(NEW + 9, 4, null, '900')]
    barriers = [{ block: NEW + 9, index: 5, ext: null, ok: true }]
    expect(await read()).toEqual([`${NEW + 9}:4:out:900:${MESSAGE}`])
  })

  // A leg and its barrier can become readable apart from each other, and a block below the
  // head can be written after the blocks above it. The condition is read with each page.
  it('show a send as soon as its block\'s message is indexed, below newer blocks too', async () => {
    legs = [withdrawn(NEW + 9, 4, null, '900'), withdrawn(NEW + 20, 4, null, '950')]
    barriers = [{ block: NEW + 20, index: 5, ext: null, ok: true }]
    expect(await read()).toEqual([`${NEW + 20}:4:out:950:${MESSAGE}`])
    barriers.push({ block: NEW + 9, index: 5, ext: null, ok: true })
    head += 1
    expect(await read()).toEqual([`${NEW + 20}:4:out:950:${MESSAGE}`, `${NEW + 9}:4:out:900:${MESSAGE}`])
  })
})

// The table those decodes read is keyed by event and asset: a block list alone is looked
// for in every month of history.
describe('a decode read of a block list', () => {
  it('states the time the list spans, open-ended while its newest block is not stored', () => {
    const span = blockListSpanSql([7, 9, 5])
    expect(span).toContain('block_timestamp >= (SELECT min(block_timestamp) FROM price_data.blocks WHERE block_height = 5)')
    expect(span).toContain("block_timestamp <= (SELECT if(count() = 0, toDateTime('2100-01-01 00:00:00'), max(block_timestamp)) FROM price_data.blocks WHERE block_height = 9)")
    expect(blockListSpanSql([])).toBe('')
  })

  it('stops the inherent-context legs at the migration', async () => {
    legs = [withdrawn(NEW + 9, 4, null, '900'), deposited(OLD + 2, 4, 1, '200')]
    barriers = [{ block: NEW + 9, index: 5, ext: null, ok: true }, { block: OLD + 2, index: 5, ext: 1, ok: true }]
    expect(await read()).toHaveLength(2)
    const inherent = statements.filter(sql => sql.includes('extrinsic_index IS NOT NULL') && sql.includes('event_name, who'))
    expect(inherent.length).toBeGreaterThan(0)
    for (const sql of inherent) expect(sql).toContain("block_timestamp < toDateTime('2024-07-01 00:00:00')")
  })
})

import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  enumeratedFingerprint, locateAcross, locateInView, newScopeGen, resolveScopeView, retireScopeStore, scopeFamily, scopeGkey, viewTotal, walkPerBlock,
  type GenSummary, type ScopeHeader, type ScopeMarks, type ScopeSource, type ScopeStoreTables, type StoredWalk,
} from '../src/services/activityScopeStore.ts'

// ── An in-memory twin of the two tables ───────────────────────────────────────
// Physical rows as inserted (duplicates and older gens included, as ClickHouse keeps them
// until a merge), with `merge()` applying ReplacingMergeTree(gen) per (gkey, family,
// block): only the largest gen's row survives. Readers read the way the SQL does — the
// header by FINAL (largest gen), a gen's blocks deduplicated per block, never FINAL.
interface BlockRow { gkey: string; family: string; gen: string; block: number; rows: number }
class MemoryTables implements ScopeStoreTables {
  blocks: BlockRow[] = []
  headers: Array<ScopeHeader & { gkey: string; family: string }> = []
  failHeaderWrite = false

  insertBlocks(gkey: string, family: string, gen: string, perBlock: ReadonlyArray<readonly [number, number]>): void {
    for (const [block, rows] of perBlock) this.blocks.push({ gkey, family, gen, block, rows })
  }
  merge(): void {
    const best = new Map<string, BlockRow>()
    for (const row of this.blocks) {
      const key = `${row.gkey}|${row.family}|${row.block}`
      const held = best.get(key)
      if (!held || BigInt(row.gen) >= BigInt(held.gen)) best.set(key, row)
    }
    this.blocks = [...best.values()]
  }
  private genBlocks(gkey: string, family: string, gen: string, head: number | null): Array<[number, number]> {
    const byBlock = new Map<number, number>()
    for (const row of this.blocks) {
      if (row.gkey === gkey && row.family === family && row.gen === gen && (head == null || row.block <= head)) byBlock.set(row.block, row.rows)
    }
    return [...byBlock]
  }
  async readHeader(gkey: string, family: string) {
    const mine = this.headers.filter(h => h.gkey === gkey && h.family === family)
    if (!mine.length) return null
    return mine.reduce((a, b) => (BigInt(b.gen) >= BigInt(a.gen) ? b : a))
  }
  async summary(gkey: string, family: string, gen: string, head: number) {
    const sum = (rows: Array<[number, number]>): GenSummary => ({ blocks: rows.length, total: rows.reduce((n, [, r]) => n + r, 0) })
    return { atHead: sum(this.genBlocks(gkey, family, gen, head)), all: sum(this.genBlocks(gkey, family, gen, null)) }
  }
  async walk(gkey: string, family: string, gen: string, head: number | null, offset: number, limit: number): Promise<StoredWalk> {
    const rows = this.genBlocks(gkey, family, gen, head).sort((a, b) => b[0] - a[0])
    const total = rows.reduce((n, [, r]) => n + r, 0)
    let cum = 0
    const out = []
    for (const [block, r] of rows) {
      cum += r
      if (cum > offset && cum - r < offset + limit) out.push({ block, rows: r, cum })
    }
    return { rows: out, total: out.length ? total : null, blocks: out.length ? rows.length : null }
  }
  async writeHeader(gkey: string, family: string, header: ScopeHeader) {
    if (this.failHeaderWrite) throw new Error('header insert failed')
    this.headers.push({ ...header, gkey, family })
  }
}

// ── A scope over a mutable "chain": its classified rows per block ─────────────
// Marks move whenever a row at or below the asked head changes (identities and a content
// fingerprint, like activitySourceMarksOf); the delta is the relation above a floor.
class FakeScope implements ScopeSource {
  gkey = 'acct'
  family = 'all||||'
  ruleFp = 'rule-1'
  chain = new Map<number, number>()
  head = 1_000
  enumerated = new Map<number, number>()
  writes = 0
  deltas = 0
  failWriteAfter: number | null = null
  constructor(private tables: MemoryTables) {}
  enumFp(head: number) { return enumeratedFingerprint([['per_block', [...this.enumerated]]], head) }
  async settledHead() { return this.head - 100 }
  async drainedTo() { return true }
  async marksAt(head: number): Promise<ScopeMarks> {
    const rows = [...this.chain].filter(([block]) => block <= head)
    return {
      activity: rows.length, mm: 0,
      activityChange: String(rows.reduce((x, [block, r]) => x ^ (block * 2_654_435_761 + r), 0)),
      mmChange: '', mmFp: '',
    }
  }
  async writeBlocks(gen: string) {
    this.writes++
    const rows = [...this.chain]
    if (this.failWriteAfter != null) {
      this.tables.insertBlocks(this.gkey, this.family, gen, rows.slice(0, this.failWriteAfter))
      throw new Error('insert died half way')
    }
    this.tables.insertBlocks(this.gkey, this.family, gen, rows)
  }
  async delta(floor: number) {
    this.deltas++
    return [...this.chain].filter(([block]) => block > floor)
  }
  isRefusal(_error: unknown) { return false }
  truth() { return [...this.chain].reduce((n, [, r]) => n + r, 0) }
}

function setup(blocks: Array<[number, number]>) {
  const tables = new MemoryTables()
  const scope = new FakeScope(tables)
  for (const [block, rows] of blocks) scope.chain.set(block, rows)
  return { tables, scope }
}
const opts = { maxAgeMs: 7_200_000 }
const history: Array<[number, number]> = [[100, 3], [250, 1], [400, 7], [655, 2], [800, 4], [880, 5]]

afterEach(() => { vi.unstubAllEnvs() })

describe('the exact activity store', () => {
  it('answers the stored total plus the live delta, equal to a recount', async () => {
    const { tables, scope } = setup(history)
    const first = await resolveScopeView(scope, tables, opts)
    expect(first.resolution).toBe('written')
    expect(viewTotal(first.view!)).toBe(scope.truth())
    // The header names the head its marks were read at, and the rows at or below it.
    expect(tables.headers[0]).toMatchObject({ rawHead: 900, blocks: 6, total: 22 })

    // Later rows above the head are counted live, the stored rows are not rebuilt.
    scope.head = 1_200
    scope.chain.set(950, 6)
    scope.chain.set(1_050, 2)
    const second = await resolveScopeView(scope, tables, opts)
    expect(second.resolution).toBe('hit')
    expect(second.view).toMatchObject({ head: 900, stored: { blocks: 6, total: 22 }, deltaTotal: 8 })
    expect(viewTotal(second.view!)).toBe(scope.truth())
    expect(scope.writes).toBe(1)
  })

  it('recounts when the marks at the stored head moved (a backfill or a replacement below it)', async () => {
    const { tables, scope } = setup(history)
    await resolveScopeView(scope, tables, opts)
    scope.chain.set(300, 9) // backfilled under the stored head
    const again = await resolveScopeView(scope, tables, opts)
    expect(again.resolution).toBe('miss-marks')
    expect(scope.writes).toBe(2)
    expect(viewTotal(again.view!)).toBe(scope.truth())
    // A replacement that keeps the identity count but changes the row moves the change mark.
    scope.chain.set(300, 8)
    expect((await resolveScopeView(scope, tables, opts)).resolution).toBe('miss-marks')
    // And the rewritten store answers the next request again.
    expect((await resolveScopeView(scope, tables, opts)).resolution).toBe('hit')
  })

  it('recounts when the plan shape, the enumerated rows at the head or the age say so', async () => {
    const { tables, scope } = setup(history)
    let now = 1_000_000
    await resolveScopeView(scope, tables, { ...opts, now: () => now })
    scope.ruleFp = 'rule-2'
    expect((await resolveScopeView(scope, tables, { ...opts, now: () => now })).resolution).toBe('miss-rule')
    scope.enumerated.set(500, 1)
    expect((await resolveScopeView(scope, tables, { ...opts, now: () => now })).resolution).toBe('miss-enum')
    // An enumerated row above the head is the delta's, not a reason to recount.
    scope.enumerated.set(990, 1)
    expect((await resolveScopeView(scope, tables, { ...opts, now: () => now })).resolution).toBe('hit')
    now += opts.maxAgeMs
    expect((await resolveScopeView(scope, tables, { ...opts, now: () => now })).resolution).toBe('miss-age')
  })

  it('never reads a partial gen', async () => {
    const { tables, scope } = setup(history)
    // The insert dies half way: no header names the gen, so nothing ever reads it.
    scope.failWriteAfter = 3
    const failed = await resolveScopeView(scope, tables, opts)
    expect(failed).toEqual({ view: null, resolution: 'error' })
    expect(tables.headers).toHaveLength(0)
    scope.failWriteAfter = null

    // A whole gen, then a newer gen whose header never landed: once a merge lets the newer
    // rows replace the older gen's, the older header no longer sums to its own count, and
    // the store rebuilds instead of answering short.
    const whole = await resolveScopeView(scope, tables, opts)
    expect(whole.resolution).toBe('written')
    tables.failHeaderWrite = true
    scope.ruleFp = 'rule-2'
    await resolveScopeView(scope, tables, opts) // writes blocks, header refused
    tables.failHeaderWrite = false
    scope.ruleFp = 'rule-1'
    tables.merge()
    const read = await resolveScopeView(scope, tables, opts)
    expect(read.resolution).toBe('miss-partial')
    expect(viewTotal(read.view!)).toBe(scope.truth())

    // An orphaned block of an older gen (one the newer gen no longer holds) is never counted.
    scope.chain.delete(880)
    scope.chain.set(500, 1)
    const rebuilt = await resolveScopeView(scope, tables, opts)
    expect(rebuilt.resolution).toBe('miss-marks')
    tables.merge()
    expect(tables.blocks.some(row => row.block === 880)).toBe(true)
    const after = await resolveScopeView(scope, tables, opts)
    expect(after.resolution).toBe('hit')
    expect(viewTotal(after.view!)).toBe(scope.truth())
  })

  it('treats a replayed write of the same gen as the same gen', async () => {
    const { tables, scope } = setup(history)
    const first = await resolveScopeView(scope, tables, opts)
    const gen = first.view!.gen
    // The same INSERT … SELECT and the same header, written again (a retried insert).
    tables.insertBlocks(scope.gkey, scope.family, gen, [...scope.chain])
    tables.headers.push({ ...tables.headers[0] })
    const again = await resolveScopeView(scope, tables, opts)
    expect(again.resolution).toBe('hit')
    expect(viewTotal(again.view!)).toBe(scope.truth())
    for (const [offset, limit] of [[0, 5], [5, 5], [10, 40]]) {
      expect(await locateInView(tables, scope.gkey, scope.family, again.view!, offset, limit)).toEqual(walkPerBlock([...scope.chain], offset, limit))
    }
  })

  it('hands every unusable store back to the current path', async () => {
    const { tables, scope } = setup(history)
    vi.stubEnv('ACTIVITY_SCOPE_STORE', 'off')
    expect(await resolveScopeView(scope, tables, opts)).toEqual({ view: null, resolution: 'disabled' })
    vi.unstubAllEnvs()
    // A head the swap queue has not drained to is never stored.
    scope.drainedTo = async () => false
    expect(await resolveScopeView(scope, tables, opts)).toEqual({ view: null, resolution: 'unsettled' })
    expect(scope.writes).toBe(0)
    // An unreadable header table.
    tables.readHeader = async () => { throw new Error('UNKNOWN_TABLE') }
    expect(await resolveScopeView(scope, tables, opts)).toEqual({ view: null, resolution: 'error' })
  })

  it('rebuilds a scope whose stored location was retired', async () => {
    const { tables, scope } = setup(history)
    await resolveScopeView(scope, tables, opts)
    await retireScopeStore(tables, scope.gkey, scope.family)
    const again = await resolveScopeView(scope, tables, opts)
    expect(again.resolution).toBe('miss-rule')
    expect(viewTotal(again.view!)).toBe(scope.truth())
    expect((await resolveScopeView(scope, tables, opts)).resolution).toBe('hit')
  })

  it('lets the plan\'s own refusal through, as the direct count would', async () => {
    const { tables, scope } = setup(history)
    const refusal = Object.assign(new Error('MEMORY_LIMIT_EXCEEDED'), { code: '241' })
    scope.isRefusal = error => error === refusal
    scope.writeBlocks = async () => { throw refusal }
    await expect(resolveScopeView(scope, tables, opts)).rejects.toBe(refusal)
  })
})

describe('locating ranks over a stored gen and its live delta', () => {
  // Every offset of a feed, located from the store, is the walk over the whole relation:
  // no gap and no overlap at any page boundary, whichever side of the stored head it is on.
  it('matches the whole relation\'s walk at every offset', async () => {
    const { tables, scope } = setup(history)
    await resolveScopeView(scope, tables, opts)
    scope.head = 1_300
    for (const [block, rows] of [[905, 3], [990, 1], [1_100, 6]] as Array<[number, number]>) scope.chain.set(block, rows)
    const { view, resolution } = await resolveScopeView(scope, tables, opts)
    expect(resolution).toBe('hit')
    const all = [...scope.chain]
    const total = scope.truth()
    for (const limit of [1, 3, 7, 40]) {
      for (let offset = 0; offset <= total + 2; offset++) {
        expect(await locateInView(tables, scope.gkey, scope.family, view!, offset, limit), `${offset}+${limit}`).toEqual(walkPerBlock(all, offset, limit))
      }
    }
  })

  it('is deterministic across a gen boundary: consecutive pages tile the feed', async () => {
    const { tables, scope } = setup(history.concat([[950, 2], [990, 3]]))
    let now = 5_000_000
    const at = () => now
    const page = async (offset: number, limit: number) => {
      const { view } = await resolveScopeView(scope, tables, { ...opts, now: at })
      const located = await locateInView(tables, scope.gkey, scope.family, view!, offset, limit)
      return { gen: view!.gen, located }
    }
    const one = await page(0, 9)
    // The store is rebuilt between the two pages (aged out): a different gen, same rows.
    now += opts.maxAgeMs
    const two = await page(9, 9)
    expect(two.gen).not.toBe(one.gen)
    // Ranks [0, 9) then [9, 18): the second page starts in the block where the first ended.
    const expectOne = walkPerBlock([...scope.chain], 0, 9)
    const expectTwo = walkPerBlock([...scope.chain], 9, 9)
    expect(one.located).toEqual(expectOne)
    expect(two.located).toEqual(expectTwo)
    // Row ranks covered by each page's blocks, relative to the feed: contiguous.
    const lastOne = one.located.blocks.at(-1)!
    const firstTwo = two.located.blocks[0]
    expect(firstTwo).toBeLessThanOrEqual(lastOne)
    expect(two.located.above).toBeLessThanOrEqual(9)
  })

  it('refuses a stored gen that no longer matches its view', async () => {
    const { tables, scope } = setup(history)
    const { view } = await resolveScopeView(scope, tables, opts)
    tables.blocks = tables.blocks.filter(row => row.block !== 400)
    await expect(locateInView(tables, scope.gkey, scope.family, view!, 0, 40)).rejects.toThrow(/changed under its view/)
  })

  it('answers a page the delta only partly fills when the stored gen holds no rows', async () => {
    const { tables, scope } = setup([])
    await resolveScopeView(scope, tables, opts)
    scope.head = 1_300
    for (const [block, rows] of [[990, 2], [1_100, 1]] as Array<[number, number]>) scope.chain.set(block, rows)
    const { view, resolution } = await resolveScopeView(scope, tables, opts)
    expect(resolution).toBe('hit')
    expect(view!.stored).toEqual({ blocks: 0, total: 0 })
    for (const [offset, limit] of [[0, 25], [0, 3], [2, 25], [3, 25]]) {
      expect(await locateInView(tables, scope.gkey, scope.family, view!, offset, limit), `${offset}+${limit}`).toEqual(walkPerBlock([...scope.chain], offset, limit))
    }
  })

  it('refuses a stored gen that lost every row its view counted, with and without a delta', async () => {
    const { tables, scope } = setup(history)
    await resolveScopeView(scope, tables, opts)
    scope.head = 1_300
    for (const delta of [[], [[1_100, 2]]] as Array<Array<[number, number]>>) {
      for (const [block, rows] of delta) scope.chain.set(block, rows)
      const { view, resolution } = await resolveScopeView(scope, tables, opts)
      expect(resolution).toBe('hit')
      const kept = tables.blocks
      tables.blocks = []
      await expect(locateInView(tables, scope.gkey, scope.family, view!, 0, 40)).rejects.toThrow(/changed under its view/)
      tables.blocks = kept
    }
  })

  it('does not take a gen for empty when its header says so and rows are there', async () => {
    const { tables, scope } = setup([])
    const { view } = await resolveScopeView(scope, tables, opts)
    tables.insertBlocks(scope.gkey, scope.family, view!.gen, [[400, 3]])
    expect((await resolveScopeView(scope, tables, opts)).resolution).toBe('miss-partial')
  })

  it('places a window across the head without the stored walk when the delta covers it', () => {
    const delta: Array<[number, number]> = [[1_100, 6], [990, 1]]
    expect(locateAcross(delta, 22, [], 2, 3)).toEqual({ total: 29, blocks: [1_100], perBlock: new Map([[1_100, 6]]), above: 0 })
    expect(locateAcross(delta, 22, [{ block: 880, rows: 5, cum: 5 }], 6, 3))
      .toEqual({ total: 29, blocks: [990, 880], perBlock: new Map([[990, 1], [880, 5]]), above: 6 })
  })
})

describe('scope identity', () => {
  it('keys a scope by its account set and its feed shape', () => {
    expect(scopeGkey(['0xbb', '0xaa'])).toBe(scopeGkey(['0xaa', '0xbb', '0xaa']))
    expect(scopeGkey(['0xaa'])).toBe('0xaa')
    expect(scopeGkey(['0xaa', '0xbb'])).not.toBe(scopeGkey(['0xaa', '0xbc']))
    expect(scopeFamily('all', undefined, undefined, undefined, '')).toBe('all||||')
    expect(scopeFamily('trade', 'swap', '2026-01-01', undefined, 'token=HDX')).toBe('trade|swap|2026-01-01||token=HDX')
    expect(scopeFamily('all', undefined, undefined, undefined, 'x'.repeat(500)).length).toBeLessThanOrEqual(200)
  })

  it('orders gens by when they were written, strictly within a process', () => {
    const now = Date.now() + 10_000
    const a = BigInt(newScopeGen(now, 0.5))
    const b = BigInt(newScopeGen(now + 1, 0))
    const c = BigInt(newScopeGen(now + 1, 0)) // same millisecond, same random digits
    const d = BigInt(newScopeGen(now - 5, 0.9)) // a clock that stepped back
    expect(b).toBeGreaterThan(a)
    expect(c).toBeGreaterThan(b)
    expect(d).toBeGreaterThan(c)
  })

  it('fingerprints the enumerated inputs at or below a head only', () => {
    const parts: Array<[string, Array<[number, number | string]>]> = [['per_block', [[10, 1], [20, 2]]], ['owners', [[15, '0xaa']]]]
    const moved: Array<[string, Array<[number, number | string]>]> = [['per_block', [[10, 1], [20, 3]]], ['owners', [[15, '0xaa']]]]
    expect(enumeratedFingerprint(parts, 15)).toBe(enumeratedFingerprint(moved, 15))
    expect(enumeratedFingerprint(parts, 20)).not.toBe(enumeratedFingerprint(moved, 20))
  })
})

// The ClickHouse side: the stored rows ARE the arms' relation, and the reads are the
// ones whose semantics the in-memory twin above assumes.
describe('the store\'s statements', () => {
  const explorerService = readFileSync(new URL('../src/services/explorerService.ts', import.meta.url), 'utf8')
  const schema = readFileSync(new URL('../../clickhouse/schema/001_tables.sql', import.meta.url), 'utf8')
  const body = (name: string): string => {
    const at = explorerService.indexOf(name)
    expect(at, name).toBeGreaterThan(-1)
    return explorerService.slice(at, explorerService.indexOf('\n}\n', at))
  }

  it('writes the very per_block relation the count and the locate query read', () => {
    const source = body('function exactScopeSource')
    expect(source).toContain('INSERT INTO price_data.activity_scope_blocks (gkey, family, gen, block_height, rows)\n            ${perBlockSql(arms)}')
    expect(body('async function countPerBlock')).toContain('${perBlockSql(arms)} SELECT toString(sum(rows)) AS total FROM per_block')
    // The delta is the same arms with a block floor.
    expect(source).toContain('const arms = await plan.arms(floor)')
    expect(explorerService).toContain("const floored = `(${bound}) AND ${at ? `block_timestamp >= '${at}' AND ` : ''}block_height > ${Math.trunc(floor)}`")
  })

  it('reads a gen deduplicated per block and never through FINAL, the header through FINAL', () => {
    const tables = body('const EXACT_SCOPE_TABLES')
    expect(tables).toContain('FROM price_data.activity_scope_headers FINAL')
    expect(tables).not.toContain('activity_scope_blocks FINAL')
    expect((tables.match(/any\(rows\) AS r FROM price_data\.activity_scope_blocks/g) ?? []).length).toBe(2)
    expect((tables.match(/AND gen = \{gen:UInt64\}/g) ?? []).length).toBe(2)
  })

  it('locates again from the arms, and retires the store, when the classifier disagrees with a stored location', () => {
    const located = body('async function locatedAccountActivityPage')
    expect(located).toContain('if (!(error instanceof ExactActivityDisagreement) || !location.stored) throw error')
    expect(located).toContain('await retireScopeStore(EXACT_SCOPE_TABLES, plan.store.gkey, plan.store.family)')
    expect(located).toContain('location = await locatePerBlock(await plan.arms(), offset, limit)')
    expect(body('async function locateExactActivity')).toContain('return { ...located, stored: !view.fresh }')
  })

  it('never writes a viewer\'s private list tag to the shared store', () => {
    expect(body('async function exactScopeView')).toContain('if (privateActivityScope.getStore()) return null')
    expect(body('async function getListTagActivityUnmarked')).toContain('return inPrivateActivityScope(() => getScopedAccountActivity(')
    expect(body('export async function getListTagListTotal')).toContain('return inPrivateActivityScope(() => scopedListTotal(')
  })

  it('declares the tables keyed and replaced by gen', () => {
    expect(schema).toMatch(/CREATE TABLE IF NOT EXISTS price_data\.activity_scope_blocks \(.*\) ENGINE = ReplacingMergeTree\(gen\) ORDER BY \(gkey, family, block_height\) TTL written_at \+ toIntervalDay\(3\) SETTINGS index_granularity = 1024;/)
    expect(schema).toMatch(/CREATE TABLE IF NOT EXISTS price_data\.activity_scope_headers \(.*\) ENGINE = ReplacingMergeTree\(gen\) ORDER BY \(gkey, family\) TTL written_at \+ toIntervalDay\(3\)/)
    // A header is trusted for hours; the TTL that clears unread scopes is days.
    const maxAge = Number(explorerService.match(/const EXACT_SCOPE_MAX_AGE_MS = (\d+) \* 3_600_000/)?.[1])
    expect(maxAge * 3_600_000).toBeLessThan(3 * 86_400_000)
  })
})

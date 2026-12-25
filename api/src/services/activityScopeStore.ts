import { createHash } from 'node:crypto'

// ── The exact activity store ──────────────────────────────────────────────────
//
// An exact activity total and a located page are both walks over one relation: the
// scope's classified rows per block (`per_block`, built by the exact plan's arms in
// explorerService). Rebuilding it costs the scope's whole history on every request —
// 18 tables and tens of millions of rows for one statement, even for a small account.
// This module keeps that relation per scope in `activity_scope_blocks`, written by the
// very statement that builds it (an INSERT … SELECT of the same `per_block`, so the rows
// are the arms' own classification, never a restatement), and answers later requests
// from it while it provably still describes the scope:
//
//   - the header (`activity_scope_headers`) names the gen that is whole, and is written
//     only after that gen's blocks, so a reader never follows a header to a partial gen;
//     a reader also checks the gen's block count and sum at or below the header's head
//     against the header, so a gen a later write damaged (a newer gen's merge replaced
//     its rows, an insert that died half way) is a miss, never a short count;
//   - it is trusted at or below its `raw_head` only, a settled block the source marks
//     (the swept totals' identities and change fingerprints, activitySourceMarksOf) were
//     read at BEFORE the rows were built; a backfill or a replacement under it moves them;
//   - the enumerated rows the plan carries in its SQL (their per-block counts and the
//     transfer arm's suppression context) are fingerprinted at or below that head, and
//     the plan's SQL shape (the arms with no enumerated data) is fingerprinted whole, so a
//     changed classification, registry or venue list is a miss, not a stale hit;
//   - it is younger than the caller's max age, which bounds anything none of that sees.
//
// Above the head the answer is the live remainder: the same arms with a block floor
// (`block_height > raw_head`), which is exact because every arm classifies a block from
// that block's own rows (ownership is by extrinsic or by (block, owner); verified on
// production shapes by comparing the floored per-block rows with the whole relation's).
//
// A store that cannot answer — no header, a moved mark, a partial gen, any read error —
// hands the request back to the current path (a null view), which rebuilds and rewrites
// it. Nothing is ever gated on the store being populated.

export interface ScopeMarks { activity: number; mm: number; activityChange: string; mmChange: string; mmFp: string }

export interface ScopeHeader {
  gen: string
  rawHead: number
  marks: ScopeMarks
  enumFp: string
  ruleFp: string
  // The gen's distinct blocks and row sum at or below rawHead.
  blocks: number
  total: number
  // When the rows of this gen were built (ms).
  basedAt: number
}

export interface GenSummary { blocks: number; total: number }
export interface WalkRow { block: number; rows: number; cum: number }
// The blocks of a gen overlapping the requested ranks, plus the gen's own count and sum
// over the walked range (the integrity check; null when no block overlapped).
export interface StoredWalk { rows: WalkRow[]; total: number | null; blocks: number | null }

// The two tables. Implemented over ClickHouse in explorerService; a test implements
// them in memory with the same replacement semantics.
export interface ScopeStoreTables {
  readHeader(gkey: string, family: string): Promise<ScopeHeader | null>
  // The gen's distinct blocks at or below `head`, and all of them.
  summary(gkey: string, family: string, gen: string, head: number): Promise<{ atHead: GenSummary; all: GenSummary }>
  // The gen's blocks at or below `head` (every block when null), newest first, that
  // overlap ranks [offset, offset + limit) of that range.
  walk(gkey: string, family: string, gen: string, head: number | null, offset: number, limit: number): Promise<StoredWalk>
  writeHeader(gkey: string, family: string, header: ScopeHeader): Promise<void>
}

// One scope as the exact plan sees it.
export interface ScopeSource {
  gkey: string
  family: string
  ruleFp: string
  // The enumerated inputs' fingerprint at or below `head`.
  enumFp(head: number): string
  // The newest block a store may be exact at (settled under the indexed head), 0 = none.
  settledHead(): Promise<number>
  // Whether every row a late writer could still add at or below `head` has landed.
  drainedTo(head: number): Promise<boolean>
  marksAt(head: number): Promise<ScopeMarks>
  // The whole per_block relation, written under `gen`.
  writeBlocks(gen: string): Promise<void>
  // The per_block rows above `floor`.
  delta(floor: number): Promise<Array<[number, number]>>
  // Whether a failure is the plan's own refusal (too heavy to count), which the caller
  // handles as it always has, rather than a store failure.
  isRefusal(error: unknown): boolean
}

export interface ScopeView {
  gen: string
  // The stored rows are read at or below `head`; null = every block of the gen (a gen
  // this request just wrote, whose rows are all current).
  head: number | null
  stored: GenSummary
  // The live rows above `head`, newest first.
  delta: Array<[number, number]>
  deltaTotal: number
  fresh: boolean
}

export type ScopeResolution =
  | 'hit' | 'written'
  | 'miss-none' | 'miss-rule' | 'miss-age' | 'miss-enum' | 'miss-marks' | 'miss-partial'
  | 'unsettled' | 'disabled' | 'error'

export class ScopeStoreIntegrityError extends Error {}

export function viewTotal(view: ScopeView): number {
  return view.stored.total + view.deltaTotal
}

export function sameScopeMarks(a: ScopeMarks, b: ScopeMarks): boolean {
  return a.activity === b.activity && a.mm === b.mm && a.activityChange === b.activityChange && a.mmChange === b.mmChange && a.mmFp === b.mmFp
}

// The scope's key: the account itself, or a hash of the sorted set (a tag's members, a
// list, an address with its linked forms). A changed membership is a different key, so
// it is a miss rather than a stale hit.
export function scopeGkey(accounts: readonly string[]): string {
  const sorted = [...new Set(accounts)].sort()
  if (sorted.length === 1) return sorted[0]
  return `h:${createHash('sha256').update(sorted.join(',')).digest('hex').slice(0, 40)}`
}

// The feed shape: everything the exact plan reads besides the accounts.
export function scopeFamily(type: string, action: string | undefined, from: string | undefined, to: string | undefined, filterKey: string): string {
  const family = `${type}|${action ?? ''}|${from ?? ''}|${to ?? ''}|${filterKey}`
  return family.length <= 200 ? family : `${family.slice(0, 120)}#${createHash('sha256').update(family).digest('hex').slice(0, 40)}`
}

// A fresh generation: later writes get larger gens (the tables replace by gen) — strictly
// so within a process — and the random low digits keep two processes writing in the same
// millisecond apart.
let lastGen = 0n
export function newScopeGen(now = Date.now(), random = Math.random()): string {
  let gen = BigInt(now) * 1_000_000n + BigInt(Math.floor(random * 1_000_000))
  if (gen <= lastGen) gen = lastGen + 1n
  lastGen = gen
  return gen.toString()
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 40)
}

// The enumerated inputs at or below `head`: each named list of (block, value) pairs,
// order-insensitive.
export function enumeratedFingerprint(parts: ReadonlyArray<[string, ReadonlyArray<readonly [number, number | string]>]>, head: number): string {
  const hash = createHash('sha256')
  for (const [name, pairs] of parts) {
    const kept = pairs.filter(([block]) => block <= head).map(([block, value]) => `${block}:${value}`).sort()
    hash.update(`${name}=${kept.join(',')};`)
  }
  return hash.digest('hex').slice(0, 40)
}

// What fraction of store answers are re-counted from scratch and compared, off the
// request (ACTIVITY_SCOPE_STORE_SHADOW_RATE, 0..1, default 0.05; 0 turns it off).
export function shadowRate(): number {
  const raw = process.env.ACTIVITY_SCOPE_STORE_SHADOW_RATE?.trim()
  if (!raw) return 0.05
  const rate = Number(raw)
  return Number.isFinite(rate) ? Math.min(1, Math.max(0, rate)) : 0.05
}

// ACTIVITY_SCOPE_STORE=off answers every request from the current path and writes nothing.
export function scopeStoreEnabled(): boolean {
  return (process.env.ACTIVITY_SCOPE_STORE?.trim().toLowerCase() ?? '') !== 'off'
}

/**
 * The store's answer for one scope: a view whose rows are exact now, or null when the
 * caller must take the current path (and `resolution` says why).
 *
 * A valid header gives a stored view plus the live delta above its head. Otherwise the
 * whole relation is rebuilt by the plan's own statement, written under a fresh gen and
 * read back, and — when the head is settled and its marks were read before the build —
 * the header naming that gen is written last.
 */
export async function resolveScopeView(
  source: ScopeSource, tables: ScopeStoreTables, opts: { maxAgeMs: number; now?: () => number },
): Promise<{ view: ScopeView | null; resolution: ScopeResolution }> {
  const now = opts.now ?? Date.now
  if (!scopeStoreEnabled()) return { view: null, resolution: 'disabled' }
  let header: ScopeHeader | null
  try {
    header = await tables.readHeader(source.gkey, source.family)
  } catch (error) {
    console.warn('[explorer] activity scope store unreadable, counting directly', (error as Error).message)
    return { view: null, resolution: 'error' }
  }
  let resolution: ScopeResolution = 'miss-none'
  if (header) {
    try {
      resolution = await validateHeader(source, tables, header, opts.maxAgeMs, now())
      if (resolution === 'hit') {
        const delta = (await source.delta(header.rawHead)).filter(([, rows]) => rows > 0).sort((a, b) => b[0] - a[0])
        return {
          view: { gen: header.gen, head: header.rawHead, stored: { blocks: header.blocks, total: header.total }, delta, deltaTotal: delta.reduce((n, [, rows]) => n + rows, 0), fresh: false },
          resolution,
        }
      }
    } catch (error) {
      if (source.isRefusal(error)) throw error
      console.warn('[explorer] activity scope store check failed, rebuilding', (error as Error).message)
      resolution = 'error'
    }
  }
  return rebuild(source, tables, now, resolution)
}

// One resolution per scope in flight: a page asks for its count and its first page at
// once, and both are answered by the one rebuild (or the one validation) rather than
// each building the relation.
const inFlight = new Map<string, Promise<{ view: ScopeView | null; resolution: ScopeResolution }>>()
export function resolveScopeViewShared(
  source: ScopeSource, tables: ScopeStoreTables, opts: { maxAgeMs: number; now?: () => number },
): Promise<{ view: ScopeView | null; resolution: ScopeResolution }> {
  const key = `${source.gkey}\u0000${source.family}`
  const running = inFlight.get(key)
  if (running) return running
  const started = resolveScopeView(source, tables, opts).finally(() => { inFlight.delete(key) })
  inFlight.set(key, started)
  return started
}

async function validateHeader(source: ScopeSource, tables: ScopeStoreTables, header: ScopeHeader, maxAgeMs: number, at: number): Promise<ScopeResolution> {
  if (header.ruleFp !== source.ruleFp) return 'miss-rule'
  if (!(at - header.basedAt < maxAgeMs)) return 'miss-age'
  if (header.enumFp !== source.enumFp(header.rawHead)) return 'miss-enum'
  const [marks, summary] = await Promise.all([
    source.marksAt(header.rawHead),
    tables.summary(source.gkey, source.family, header.gen, header.rawHead),
  ])
  if (!sameScopeMarks(marks, header.marks)) return 'miss-marks'
  if (summary.atHead.blocks !== header.blocks || summary.atHead.total !== header.total) return 'miss-partial'
  return 'hit'
}

async function rebuild(source: ScopeSource, tables: ScopeStoreTables, now: () => number, why: ScopeResolution): Promise<{ view: ScopeView | null; resolution: ScopeResolution }> {
  let head = 0
  let marks: ScopeMarks | null = null
  try {
    head = await source.settledHead()
    if (head > 0) {
      // Read BEFORE the rows are built: a row landing at or below the head after this
      // read moves the marks a later reader compares, so it can only cost a spare rebuild.
      const [read, drained] = await Promise.all([source.marksAt(head), source.drainedTo(head)])
      if (drained) marks = read
    }
  } catch (error) {
    console.warn('[explorer] activity scope store marks unavailable, counting directly', (error as Error).message)
    return { view: null, resolution: 'error' }
  }
  if (!marks) return { view: null, resolution: 'unsettled' }
  const gen = newScopeGen(now())
  const basedAt = now()
  let summary: { atHead: GenSummary; all: GenSummary }
  try {
    await source.writeBlocks(gen)
    summary = await tables.summary(source.gkey, source.family, gen, head)
  } catch (error) {
    if (source.isRefusal(error)) throw error
    console.warn('[explorer] activity scope store write failed, counting directly', (error as Error).message)
    return { view: null, resolution: 'error' }
  }
  try {
    await tables.writeHeader(source.gkey, source.family, {
      gen, rawHead: head, marks, enumFp: source.enumFp(head), ruleFp: source.ruleFp,
      blocks: summary.atHead.blocks, total: summary.atHead.total, basedAt,
    })
  } catch (error) {
    // The rows just written still answer this request; only later ones lose them.
    console.warn('[explorer] activity scope store header write failed', (error as Error).message)
  }
  return { view: { gen, head: null, stored: summary.all, delta: [], deltaTotal: 0, fresh: true }, resolution: why === 'miss-none' ? 'written' : why }
}

export interface ScopeLocation { total: number; blocks: number[]; perBlock: Map<number, number>; above: number }

/**
 * Ranks [offset, offset + limit) of a view: the live delta's blocks first (they are
 * all newer than the stored head), then the stored gen's, walked newest first. The
 * stored walk is asked only for the ranks the delta does not cover — never of a gen
 * that holds no rows, which has none to give — and checked against the view's own
 * count and sum, so a gen damaged since it was validated is an integrity error (the
 * caller locates directly) rather than a shifted page.
 */
export async function locateInView(tables: ScopeStoreTables, gkey: string, family: string, view: ScopeView, offset: number, limit: number): Promise<ScopeLocation> {
  const end = offset + limit
  let walk: StoredWalk = { rows: [], total: null, blocks: null }
  if (view.stored.total > 0 && end > view.deltaTotal && offset < view.deltaTotal + view.stored.total) {
    const from = Math.max(0, offset - view.deltaTotal)
    walk = await tables.walk(gkey, family, view.gen, view.head, from, end - Math.max(offset, view.deltaTotal))
    // Ranks inside the stored part always overlap a stored block, so an empty walk is
    // as much a damaged gen as a moved sum.
    if (!walk.rows.length || walk.total !== view.stored.total || walk.blocks !== view.stored.blocks) {
      throw new ScopeStoreIntegrityError(`stored gen ${view.gen} changed under its view (${walk.blocks}/${walk.total} against ${view.stored.blocks}/${view.stored.total})`)
    }
  }
  return locateAcross(view.delta, view.stored.total, walk.rows, offset, limit)
}

// The pure half of locateInView: `delta` newest first, `walk` the stored blocks that
// overlap the stored part of the ranks, with their running sums over the stored part.
export function locateAcross(delta: ReadonlyArray<readonly [number, number]>, storedTotal: number, walk: readonly WalkRow[], offset: number, limit: number): ScopeLocation {
  const end = offset + limit
  const deltaTotal = delta.reduce((n, [, rows]) => n + rows, 0)
  const blocks: number[] = []
  const perBlock = new Map<number, number>()
  let above: number | null = null
  let cum = 0
  for (const [block, rows] of delta) {
    const start = cum
    cum += rows
    if (cum > offset && start < end) {
      if (above == null) above = start
      blocks.push(block)
      perBlock.set(block, rows)
    }
  }
  for (const row of walk) {
    const start = deltaTotal + row.cum - row.rows
    if (deltaTotal + row.cum > offset && start < end) {
      if (above == null) above = start
      blocks.push(row.block)
      perBlock.set(row.block, row.rows)
    }
  }
  return { total: deltaTotal + storedTotal, blocks, perBlock, above: above ?? 0 }
}

// The whole relation walked newest first, the reference every stored location must
// equal (tests, and the walk's own SQL twin).
export function walkPerBlock(perBlock: ReadonlyArray<readonly [number, number]>, offset: number, limit: number): ScopeLocation {
  const sorted = [...perBlock].filter(([, rows]) => rows > 0).sort((a, b) => b[0] - a[0])
  return locateAcross(sorted, 0, [], offset, limit)
}

// Retire a scope's stored gen: a newer header that matches no plan shape, so the next
// reader rebuilds instead of answering from it. For a stored location the classifier
// disagreed with; failures are logged, the stale header then only ages out.
export async function retireScopeStore(tables: ScopeStoreTables, gkey: string, family: string): Promise<void> {
  try {
    await tables.writeHeader(gkey, family, {
      gen: newScopeGen(), rawHead: 0, marks: { activity: 0, mm: 0, activityChange: '', mmChange: '', mmFp: '' },
      enumFp: '', ruleFp: 'retired', blocks: 0, total: 0, basedAt: 0,
    })
  } catch (error) {
    console.warn('[explorer] activity scope store retire failed', (error as Error).message)
  }
}

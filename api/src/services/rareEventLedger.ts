import type { ClickHouseClient } from '../db/client.ts'

// An in-process ledger of one rare `raw_events` family, extended by block.
//
// Several surfaces need EVERY row of an event family that holds a few thousand
// rows across the whole chain: collective votes, asset-registry limit changes,
// whitelisted calls. raw_events is keyed (block_height, event_index), so a read
// that names only the family cannot prune by key, and the event-name skip index
// still leaves millions of rows of args_json to read when the family is spread
// thinly over history — measured 2026-08-30: 6.3M rows / 700 MiB per read for
// the 1,644 AssetRegistry rows, 3.9M / 190 MiB for 199 Whitelist rows, 3–5M for
// ~3k collective votes. The security dashboard ran the first two on every 20 s
// rebuild and the votes are read on every account page: ~90B rows and 5 TiB a
// day for rows that do not change.
//
// The ledger reads the family once, keeps it, and afterwards asks only about the
// blocks above a settled floor — a range on the table's first key column, so the
// tail read costs a few thousand rows however busy the chain. The floor trails
// the ingested head by a reorg margin, so every block that can still change is
// re-read on every call; a row below the floor can only change under a backward
// backfill, which no timer-driven memo in this codebase observes either (the same
// contract as securityService's trip cache). A replayed raw range can hand the
// tail read a second copy of a row: rows are keyed by (block_height, event_index),
// so the newer copy replaces the older one.
//
// Families must stay small: the result travels whole through the client's
// 100k-row guard, and it is held in memory.

export interface RareEventRow { block_height: number; event_index: number }

export interface RareEventLedgerOptions {
  eventNames: readonly string[]
  // The SELECT list read from price_data.raw_events. It must yield `block_height`
  // and `event_index`, which identify a row.
  columnsSql: string
  // The ingested head the settled floor trails.
  head: () => Promise<number>
  client: () => ClickHouseClient
  reorgMarginBlocks?: number
}

export const RARE_EVENT_REORG_MARGIN_BLOCKS = 600

export interface RareEventWindow<T extends RareEventRow> { upTo: number; rows: Map<string, T> }

export function rareEventKey(row: RareEventRow): string {
  return `${row.block_height}:${row.event_index}`
}

// One incremental step: the whole family as it now stands, and the part of it
// that may be kept for the next step.
//
// The floor never moves backwards. A head that reads lower than the last one — a
// restarted ingester, a lagging replica — would otherwise drop rows out of the
// settled set while the next read only asks about blocks above the OLD floor, and
// the window between the two would be in neither.
export function mergeRareEventWindow<T extends RareEventRow>(
  settled: RareEventWindow<T> | null,
  fresh: readonly T[],
  headBlock: number,
  margin = RARE_EVENT_REORG_MARGIN_BLOCKS,
): { next: RareEventWindow<T>; all: T[] } {
  const merged = new Map(settled?.rows ?? [])
  for (const row of fresh) merged.set(rareEventKey(row), row)
  const floor = Math.max(settled?.upTo ?? -1, headBlock - margin)
  const rows = new Map<string, T>()
  for (const [key, row] of merged) if (row.block_height <= floor) rows.set(key, row)
  const all = [...merged.values()].sort((a, b) => a.block_height - b.block_height || a.event_index - b.event_index)
  return { next: { upTo: floor, rows }, all }
}

export class RareEventLedger<T extends RareEventRow> {
  private settled: RareEventWindow<T> | null = null
  private inflight: Promise<T[]> | null = null

  constructor(private readonly opts: RareEventLedgerOptions) {}

  // Every row of the family, oldest first. Concurrent callers share one read.
  rows(): Promise<T[]> {
    if (!this.inflight) {
      this.inflight = this.refresh().finally(() => { this.inflight = null })
    }
    return this.inflight
  }

  private async refresh(): Promise<T[]> {
    const from = this.settled?.upTo ?? -1
    // Both reads start inside Promise.all: a client that throws synchronously
    // (no database wired up) must reject THIS promise, not leave the head read
    // dangling as an unhandled rejection.
    const [headBlock, fresh] = await Promise.all([this.opts.head(), this.readTail(from)])
    const merged = mergeRareEventWindow(this.settled, fresh, headBlock, this.opts.reorgMarginBlocks)
    this.settled = merged.next
    return merged.all
  }

  private async readTail(from: number): Promise<T[]> {
    const res = await this.opts.client().query({
      query: `SELECT ${this.opts.columnsSql}
              FROM price_data.raw_events
              WHERE block_height > {from:Int64} AND event_name IN {names:Array(String)}
              ORDER BY block_height, event_index`,
      query_params: { from, names: [...this.opts.eventNames] },
      format: 'JSONEachRow',
    })
    return res.json<T>()
  }
}

/**
 * Every partition of a table with the signature of its active parts. An insert, a merge
 * or a mutation leaves a part under a new name and a name is never reused, so an equal
 * signature means equal rows.
 */
export async function partitionSignatures(client: ClickHouseClient, table: string): Promise<Map<string, string>> {
  const [database, name] = table.split('.')
  const res = await client.query({
    query: `SELECT partition_id AS p, toString(cityHash64(arraySort(groupArray(name)))) AS sig FROM system.parts
            WHERE database = {database:String} AND table = {name:String} AND active GROUP BY partition_id`,
    query_params: { database, name }, format: 'JSONEachRow',
  })
  return new Map((await res.json<{ p: string; sig: string }>()).map(r => [r.p, r.sig]))
}

// A family of a handful of rows for a reader that must also see one that lands, or is
// corrected, in an old block: a derivation whose stored hours depend on it, a registry
// re-read on a timer. It keeps the rows of each partition (month) of raw_events under the
// partition's part signature and reads again only the partitions whose parts changed: the
// month being written on every call, and an old month as soon as anything is written to it.
// So each call answers what a read of the whole family would at that moment. The signature
// is read BEFORE the rows: a part landing in between is then in the rows but not under
// their signature, and the next call reads that partition once more.
export class PartitionedRareEvents<T extends RareEventRow> {
  private held = new Map<string, { sig: string; rows: T[] }>()

  constructor(private readonly opts: Pick<RareEventLedgerOptions, 'eventNames' | 'columnsSql'>) {}

  // Every row of the family, oldest first.
  async rows(client: ClickHouseClient): Promise<T[]> {
    const held = this.held
    const signatures = await partitionSignatures(client, 'price_data.raw_events')
    const partitions = [...signatures].filter(([p, sig]) => held.get(p)?.sig !== sig).map(([p]) => p)
    const fresh = new Map<string, Map<string, T>>()
    if (partitions.length) {
      const res = await client.query({
        // The newest copy of a replayed row comes last, and replaces the earlier ones.
        query: `SELECT _partition_id AS p, ${this.opts.columnsSql}
                FROM price_data.raw_events
                WHERE event_name IN (${this.opts.eventNames.map(n => `'${n}'`).join(',')}) AND _partition_id IN {partitions:Array(String)}
                ORDER BY block_height, event_index, ingested_at`,
        query_params: { partitions }, format: 'JSONEachRow',
      })
      for (const { p, ...row } of await res.json<T & { p: string }>()) {
        const rows = fresh.get(p) ?? fresh.set(p, new Map()).get(p)!
        rows.set(rareEventKey(row as unknown as T), row as unknown as T)
      }
    }
    this.held = new Map([...signatures].map(([p, sig]) => [p, partitions.includes(p) ? { sig, rows: [...(fresh.get(p)?.values() ?? [])] } : held.get(p)!]))
    return [...this.held.values()].flatMap(partition => partition.rows)
      .sort((a, b) => a.block_height - b.block_height || a.event_index - b.event_index)
  }
}

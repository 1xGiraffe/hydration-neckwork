import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { hollarStableShareSql, hollarSupplySql } from '../src/services/hollarService.ts'

const explorerService = readFileSync(new URL('../src/services/explorerService.ts', import.meta.url), 'utf8')

// Raw ranges can be inserted again, so `dca_schedules` (ReplacingMergeTree keyed on
// id) can hold two rows for one schedule until its parts merge. A plain join then
// multiplies every activity row it matches — silently doubling failed DCA rows in
// the global, account, tag and asset feeds, none of which dedupe afterwards. The
// duplicate is resolved on the schedule side, before the join sees it; asking the
// join to pick one row instead is what `dcaScheduleJoinSql` explains it cannot do.
describe('dca_schedules joins are replay-safe', () => {
  it('never joins the table without resolving its replacements first', () => {
    const joins = explorerService.match(/JOIN[^;]{0,200}?price_data\.dca_schedules[^\n]*/g) ?? []

    expect(joins.length).toBeGreaterThan(0)
    for (const join of joins) expect(join, join).toContain('FINAL')
  })
})

// dca_events replaces on (event_name, block_height, event_index, id), so a
// re-inserted raw range holds one execution twice until its parts merge. Most reads
// of the table build a lookup keyed on the execution's own identity, where a
// duplicate is indistinguishable from the row it replaces; these four instead emit
// one output per ROW, so a duplicate renders the same execution twice (an account
// feed showed block 13296172 twice) or inflates a count and a sum.
describe('dca_events row reads are replay-safe', () => {
  // Each read is pinned by the predicate that identifies it — asserted to occur
  // exactly once, so a second undeduplicated copy of the same read fails here too —
  // and the FROM clause it is reached through has to carry FINAL.
  // Account reads take the (who, block_height, event_index) twin, which replaces
  // on the same identity, so FINAL means the same thing on either table.
  const sourceFinal = /^price_data\.dca_events(\s+AS\s+\w+)?\s+FINAL/
  const twinFinal = /^price_data\.dca_events_by_account\s+AS\s+e\s+FINAL/
  const perRowReads: [string, RegExp, RegExp][] = [
    // The account feed's own executions — one activity row per execution.
    ['account activity executions', /AND e\.event_name='DCA\.TradeExecuted' AND e\.who IN \(/g, twinFinal],
    // The failed attempts the same feed merges in; the table is chosen per call
    // (twin for an account, source for the global and per-block reads).
    ['account activity failures', /AND e\.event_name = 'DCA\.TradeFailed'/g, /FROM \$\{table\} AS e FINAL/],
    // The block's hook executions on the block activity feed.
    ['block detail executions', /WHERE block_height = \{h:UInt32\} AND event_name = 'DCA\.TradeExecuted'\s+ORDER BY event_index/g, sourceFinal],
    // Executions done and amount filled on the active-schedule list.
    ['active schedule progress', /WHERE event_name='DCA\.TradeExecuted' AND id IN \(/g, sourceFinal],
  ]

  for (const [name, anchor, finalRead] of perRowReads) {
    it(`resolves replacements before ${name}`, () => {
      const hits = [...explorerService.matchAll(anchor)]
      expect(hits.length, name).toBe(1)

      const at = hits[0].index
      const from = explorerService.lastIndexOf('price_data.dca_events', at)
      expect(explorerService.slice(from, at), name).toMatch(finalRead)
    })
  }

  it('lets the failures read choose only between the source and its account twin', () => {
    expect(explorerService).toContain("const table = accounts?.length ? 'price_data.dca_events_by_account' : 'price_data.dca_events'")
  })
})

// raw_blocks/raw_extrinsics/raw_events all replace on their event identity, so a
// re-indexed range holds each row twice until its parts merge. The blocks list
// paged and counted those rows directly, showing a block twice with doubled
// extrinsic and event counts.
describe('block list reads are replay-safe', () => {
  it('pages the block list from a deduplicated source', () => {
    const at = explorerService.indexOf('SELECT block_height, toString(block_timestamp) AS ts, block_hash, author, spec_version')
    expect(at).toBeGreaterThan(-1)
    const paged = explorerService.slice(at, explorerService.indexOf('OFFSET {offset:UInt32}', at))

    expect(paged).toContain('FROM price_data.raw_blocks FINAL')
  })

  it('counts extrinsic and event identities per block, not rows', () => {
    expect(explorerService).toContain('SELECT block_height, uniqExact(extrinsic_index) AS c FROM price_data.raw_extrinsics')
    expect(explorerService).toContain('SELECT block_height, uniqExact(event_index) AS c FROM price_data.raw_events')
    expect(explorerService).toContain('SELECT uniqExact(event_index) AS c FROM price_data.raw_events WHERE block_height = {h:UInt32}')
    expect(explorerService).not.toContain('SELECT block_height, count() AS c FROM price_data.raw_events')
  })
})

// The HOLLAR dashboard and the asset directory count the same holders. HOLLAR sits
// in two pots (EVM ERC-20 and the Tokens pallet), so counting the rows of their
// union counts a holder of both twice.
describe('HOLLAR supply', () => {
  it('folds an account across its two pots before counting holders', () => {
    const sql = hollarSupplySql()

    expect(sql).toContain('count() AS holders')
    expect(sql).not.toContain('countIf(bal > 0) AS holders')
    // The union is grouped per account before the holder count sees it.
    const unionAt = sql.indexOf('UNION ALL')
    const groupAfterUnion = sql.indexOf('GROUP BY account_id', unionAt)
    expect(unionAt).toBeGreaterThan(-1)
    expect(groupAfterUnion).toBeGreaterThan(unionAt)
    expect(sql.slice(groupAfterUnion)).toContain('WHERE bal > 0')
  })
})

// The HOLLAR stable share reads the pair fold (pair_volume_5min), a
// ReplacingMergeTree keyed (asset_lo, asset_hi, interval_start): a refolded hour
// can sit beside the row it replaces until the parts merge, so the read resolves
// the key with FINAL before anything is summed, and the USD sums come back as
// decimal text for the exact integer fold rather than as floats.
describe('HOLLAR stable-share volume', () => {
  const sql = hollarStableShareSql()

  it('resolves the fold\'s replacement key before summing', () => {
    expect(sql).toContain('FROM price_data.pair_volume_5min FINAL')
    expect(sql).toContain('toString(sum(volume_usd))')
    expect(sql).not.toContain('toFloat64')
  })
})

// money_market_reserve_indices is a ReplacingMergeTree, but every reader resolves
// duplicates itself with argMax over (block_height, event_index, ingested_at) —
// the full replacement key plus the version column — so FINAL only added a part
// merge. Proven output-identical on the live table (1,875 rows / same checksum,
// 84 -> 39 ms; and 25 rows / same checksum, 98 -> 44 ms).
describe('money-market reserve indices', () => {
  it('resolves duplicates with argMax instead of FINAL', () => {
    // The supplied-collateral history's raw tail lives beside its closes (hourCloses.ts).
    const sources = explorerService + readFileSync(new URL('../src/services/hourCloses.ts', import.meta.url), 'utf8')
    const reads = sources.match(/FROM price_data\.money_market_reserve_indices[^\n]*/g) ?? []

    expect(reads.length).toBe(2)
    for (const read of reads) expect(read, read).not.toContain('FINAL')
    // The dedup must still be explicit wherever the table is read, finalised there or not.
    expect((sources.match(/argMax(?:State)?\([a-z_]+, tuple\(block_height,\s*event_index,\s*ingested_at\)\)/g) ?? []).length)
      .toBeGreaterThanOrEqual(reads.length)
  })
})

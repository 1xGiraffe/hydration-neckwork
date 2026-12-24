import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'
import { attachTripSpecVersions, buildLiquidations, mergeTripWindow } from '../src/services/securityService.ts'

// A circuit-breaker trip is found by a pallet index and an error byte that both
// live inside JSON, so none of the four arms can prune on anything: read
// unbounded, they scan raw_extrinsics and raw_events end to end to return the
// 253 rows four years of chain hold. The dashboard rebuilds every 20 seconds,
// which made that 24 billion rows an hour.
//
// The read is incremental instead. These pin the two properties that keep the
// ANSWER the same: everything ever seen is still returned, newest first, and the
// floor only lets go of blocks the next read will not be asked about.
const row = (block_height: number, source = 'extrinsic'): Parameters<typeof mergeTripWindow>[1][number] => ({
  block_height, block_timestamp: '2026-08-26 10:00:00', extrinsic_index: 2,
  call_name: 'Omnipool.sell', signer: null, spec_version: 300, error_index: 3, source,
})

describe('mergeTripWindow', () => {
  it('returns the whole history, newest first, from a cold start', () => {
    const { all, next } = mergeTripWindow(null, [row(500), row(100), row(300)], 10_000)
    expect(all.map(r => r.block_height)).toEqual([500, 300, 100])
    expect(next.upTo).toBe(9_400)
    expect(next.rows.map(r => r.block_height)).toEqual([500, 300, 100])
  })

  it('keeps the cached rows and folds the new ones in by height', () => {
    const cached = { upTo: 9_400, rows: [row(500), row(100)] }
    const { all } = mergeTripWindow(cached, [row(9_900), row(9_500)], 10_400)
    expect(all.map(r => r.block_height)).toEqual([9_900, 9_500, 500, 100])
  })

  it('holds back the blocks a reorg could still rewrite', () => {
    // Above the floor nothing is kept, so the next read asks about those blocks
    // again and any rewrite of them lands.
    const { next } = mergeTripWindow(null, [row(9_900), row(500)], 10_000)
    expect(next.upTo).toBe(9_400)
    expect(next.rows.map(r => r.block_height)).toEqual([500])
  })

  it('never lets the floor move backwards', () => {
    // A head that reads lower than the last one must not drop rows the next
    // read — bounded by the OLD floor — will never ask for again.
    const cached = { upTo: 9_400, rows: [row(9_000), row(500)] }
    const { next } = mergeTripWindow(cached, [], 8_000)
    expect(next.upTo).toBe(9_400)
    expect(next.rows.map(r => r.block_height)).toEqual([9_000, 500])
  })

  it('is exactly the read bound the query uses', () => {
    // The cached floor is an exclusive lower bound on the next read, so a row
    // sitting exactly on it must be kept — otherwise it is in neither.
    const source = readFileSync(new URL('../src/services/securityService.ts', import.meta.url), 'utf8')
    expect(source).toContain('block_height > ${fromBlock}')
    expect(source.split('block_height > ${fromBlock}').length - 1).toBe(3)
    const { next } = mergeTripWindow(null, [row(9_400)], 10_000)
    expect(next.rows.map(r => r.block_height)).toEqual([9_400])
  })
})

// The cold read (fromBlock = -1) is the whole of history. Joined to raw_blocks in
// place, each arm hashed all 16.8M block rows as its right side, and once that
// passed 2^24 rows the hash tables doubled and the read overran the api's 4 GB
// cap on every attempt — the dashboard and both safety lanes failed with it. The
// spec_version comes from a key lookup over the trips' own blocks instead.
describe('attachTripSpecVersions', () => {
  const bare = (block_height: number) => {
    const { spec_version: _drop, ...rest } = row(block_height)
    return rest
  }

  it('puts each block\'s spec_version on every trip in it, keeping the order', () => {
    const out = attachTripSpecVersions([bare(900), bare(900), bare(500)], [
      { block_height: 500, spec_version: 280 },
      { block_height: '900', spec_version: '310' },
    ])
    expect(out.map(r => [r.block_height, r.spec_version])).toEqual([[900, 310], [900, 310], [500, 280]])
  })

  it('drops a trip whose block row is missing, as the inner join did', () => {
    expect(attachTripSpecVersions([bare(900), bare(500)], [{ block_height: 500, spec_version: 280 }])
      .map(r => r.block_height)).toEqual([500])
  })

  it('never joins raw_blocks inside the trip scan', () => {
    const source = readFileSync(new URL('../src/services/securityService.ts', import.meta.url), 'utf8')
    const scan = source.slice(source.indexOf('async function queryTripsAbove'), source.indexOf('export function attachTripSpecVersions'))
    expect(scan).not.toMatch(/JOIN\s+price_data\.raw_blocks/)
    expect(scan).toMatch(/FROM price_data\.raw_blocks\s+WHERE block_height IN \{heights:Array\(UInt32\)\}/)
  })
})

// `Liquidation.Liquidated` is only the pallet's liquidator on the main market: GIGAHDX and
// third-party liquidations do not emit it. The source is every market's own LiquidationCall.
describe('liquidations', () => {
  const DOT = `0x${'0'.repeat(31)}100000005`, STHDX = `0x${'0'.repeat(31)}10000029e`
  const user = `0x${'ab'.repeat(20)}`

  it('reads the LiquidationCall projection, not one pallet event', () => {
    const source = readFileSync(new URL('../src/services/securityService.ts', import.meta.url), 'utf8')
    expect(source).toContain('money_market_liquidation_calls FINAL')
    expect(source).not.toContain("event_name = 'Liquidation.Liquidated'")
  })

  it('names both legs by their reserve address and skips a row it cannot name', () => {
    const at = { block_height: 7, block_timestamp: '2026-12-22 20:05:00', extrinsic_index: 2, user }
    const out = buildLiquidations({
      counts: { day: '1', week: '2', month: '3', total: '4', last: null },
      recent: [{ ...at, collateral: STHDX, debt: DOT }, { ...at, collateral: DOT, debt: '' }],
    })
    expect(out.recent.map(r => [r.collateral.assetId, r.debt.assetId, r.blockHeight])).toEqual([[670, 5, 7]])
    expect([out.day, out.week, out.month, out.total, out.lastTimestamp]).toEqual([1, 2, 3, 4, null])
  })
})

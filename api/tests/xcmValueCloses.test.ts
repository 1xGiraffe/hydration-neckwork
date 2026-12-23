import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { candidateRanges, eventValueFilterSql, feedWindowBoundSql, feedWindowSinceSql } from '../src/services/explorerService.ts'

const explorerService = readFileSync(new URL('../src/services/explorerService.ts', import.meta.url), 'utf8')

const fn = (name: string) => {
  const at = explorerService.indexOf(`async function ${name}(`)
  expect(at, name).toBeGreaterThan(-1)
  return explorerService.slice(at, explorerService.indexOf('\n}\n', at))
}

// A USD floor on the cross-chain arms ASOF-joins each candidate to the hourly
// closes. Unbounded, that relation folds every asset's every hour of ohlc_1h
// (~1.25M rows) on every page of every walk, while a walk inside the feed's
// recent window can only ever match the window's own hours plus each asset's
// newest close before it. Each page's join is therefore built for the floor its
// rows lie at or after, and for the assets a token filter restricts them to — a
// superset of every key the join can ask for, so each match is the one the whole
// relation made.
describe('the cross-chain arms fold only the closes their rows can match', () => {
  const usd = { min: 10, unit: 'usd' as const }

  it('carries a floor and an asset set into the closes relation', () => {
    const { joinSql } = eventValueFilterSql('asset_id', 'amount', 'block_timestamp', usd, new Map(), 'p', {
      since: feedWindowSinceSql(),
      narrowTo: '5,10',
    })
    expect(joinSql).toContain('AND asset_id IN (5,10)')
    expect(joinSql).toContain(`interval_start >= toStartOfHour(${feedWindowSinceSql()}) - INTERVAL 1 HOUR`)
    // The newest close before the floor stays reachable for an early row in a quiet asset.
    expect(joinSql).toContain('price_data.ohlc_1h_day_closes')
    const plain = eventValueFilterSql('asset_id', 'amount', 'block_timestamp', usd, new Map(), 'p')
    expect(plain.joinSql).not.toContain('interval_start >=')
  })

  // The window bound admits the blocks after the window's first block; the floor is
  // that block's own timestamp, so no admitted row lies before it. With no block in
  // the window the bound admits everything, and the floor must keep every hour.
  it('floors the feed window at its first block, or keeps all history when it has none', () => {
    expect(feedWindowBoundSql()).toContain('min(block_height) AS h FROM price_data.blocks WHERE block_timestamp >= now() - INTERVAL 168 HOUR')
    expect(feedWindowSinceSql()).toBe(
      "(SELECT if(count() = 0, toDateTime('2000-01-01 00:00:00'), min(block_timestamp)) FROM price_data.blocks WHERE block_timestamp >= now() - INTERVAL 168 HOUR)")
  })

  // A close is labelled with the hour's end, so one known by `until` opened before it.
  it('stops the closes at the latest moment a row can carry', () => {
    const until = "toDateTime('2025-09-10 00:00:00')"
    const both = eventValueFilterSql('asset_id', 'amount', 'block_timestamp', usd, new Map(), 'p', { since: "toDateTime('2025-09-09 00:00:00')", until })
    expect(both.joinSql).toContain(`interval_start >= toStartOfHour(toDateTime('2025-09-09 00:00:00')) - INTERVAL 1 HOUR AND interval_start < ${until}`)
    const oldest = eventValueFilterSql('asset_id', 'amount', 'block_timestamp', usd, new Map(), 'p', { until })
    expect(oldest.joinSql).toContain(`AND interval_start < ${until} GROUP BY`)
  })

  it('hands each read the floor and ceiling of its own bound', () => {
    const body = fn('fetchDecodedXcmDeep')
    expect(body).toContain('limit - candidates.length, since, until)')
    expect(body).toContain("if (base !== '1') return walk([{ bound: base, since: window.since, until: window.until }])")
    expect(body).toContain('bound: `${feedWindowBoundSql()} AND block_timestamp >= ${recentSince}`, since: recentSince')
  })

  // Read in turn, the ranges are all of history once: each starts where the one before ended.
  it('splits all of history into adjoining ranges, newest first', () => {
    const ranges = candidateRanges(Date.parse('2026-12-22T12:00:00Z'))
    expect(ranges[0]).toEqual({ bound: "block_timestamp >= toDateTime('2026-11-24 12:00:00')", since: "toDateTime('2026-11-24 12:00:00')", until: undefined })
    for (const [i, range] of ranges.entries()) {
      if (i === 0) continue
      expect(range.until).toBe(ranges[i - 1]!.since)
      expect(range.bound).toContain(`block_timestamp < ${ranges[i - 1]!.since}`)
    }
    expect(ranges.at(-1)!.since).toBeUndefined()
    expect(ranges.at(-1)!.bound).not.toContain('>=')
  })

  it.each([
    ['getRecentXcmOutRemote', 'xcm_remote_price', 2],
    ['getRecentXcmExecuted', 'xcm_executed_price', 1],
    ['getRecentXcmIn', 'xcm_in_price', 2],
  ])('%s builds its value join per page from that floor and its token set', (name, alias, pages) => {
    const body = fn(name)
    expect(body).toContain(`'${alias}', { since, until, narrowTo: closesNarrowedTo(tokenIds) })`)
    expect(body.match(/const candidateValue = candidateValueFor\(since, until\)/g)).toHaveLength(pages)
    // No join built once for every walk.
    expect(body).not.toMatch(/const candidateValue = eventValueFilterSql/)
    // A dated window's walk is limited to the window's own moments.
    expect(body).toContain('since: timeWindowSinceSql(from), until: timeWindowUntilSql(to)')
  })
})

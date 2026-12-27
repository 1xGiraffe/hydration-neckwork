import { afterEach, describe, expect, it } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'
import { CORE_MM_MARKET } from '../src/services/explorerAssets.ts'
import { eventValueFilterSql } from '../src/services/explorerService.ts'
import {
  candleClosesSql,
  loadOracleFillIds,
  oracleFillGeneration,
  oracleFillIds,
  oracleFillFor,
  oracleFillReserves,
  oracleFillRowsSql,
  resetOracleFill,
  setOracleFillReserves,
} from '../src/services/oracleFill.ts'

// The historical oracle fill: the primary market's own oracle values a reserve at a
// moment no venue prices it, under the current-price fallback's precedence (a fresh
// venue close always wins, aliases reach it through their reserve, shares never take
// it) and the one staleness rule.

const WBTC = 19
const WBTC_RESERVE = '0x0000000000000000000000000000000100000013'

afterEach(() => resetOracleFill())

describe('the fill series', () => {
  it('reads the primary market oracle’s changes, in USD, only where the venue was silent for the bound', () => {
    const sql = oracleFillRowsSql([{ reserveId: WBTC, priceId: WBTC }])
    expect(sql).toContain(`pool_address = '${CORE_MM_MARKET.poolProxy}' AND reserve_address IN ('${WBTC_RESERVE}')`)
    expect(sql).toContain('is_change = 1 AND price > 0')
    // 1e8 base units → Decimal(38,12), integer arithmetic.
    expect(sql).toContain(`toDecimal128(toString(price), 0) * toDecimal128('0.00000001', 12) AS close`)
    // The venue's own closes decide: a change is part of the series only after seven
    // days without one, so a fresh venue close is always the newer match.
    expect(sql).toContain('ON v.asset_id = o.asset_id AND v.price_time <= o.t')
    expect(sql).toContain('WHERE v.price_time < o.t - INTERVAL 7 DAY')
  })

  it('keys a reserve on the price series it values', () => {
    setOracleFillReserves([670]) // stHDX values through HDX's series
    expect(oracleFillReserves()).toEqual([{ reserveId: 670, priceId: 0 }])
    expect(oracleFillIds()).toEqual([0])
    expect(oracleFillRowsSql()).toContain('toUInt32(transform(reserve_address, [')
  })

  it('is an empty relation without reserves', () => {
    expect(oracleFillRowsSql([])).toContain('WHERE 0')
  })
})

describe('candle readers', () => {
  it('read the venue candles alone while nothing is filled', () => {
    const sql = candleClosesSql('1h', '{ids:Array(UInt32)}', 'toDateTime({minT:UInt32})', 'toDateTime({maxT:UInt32})', [])
    expect(sql).toContain('FROM price_data.ohlc_1h')
    expect(sql).not.toContain('UNION ALL')
  })

  it('add the fill bucketed the way each candle view buckets', () => {
    const fill = [{ reserveId: WBTC, priceId: WBTC }]
    for (const [grain, table, start] of [['1h', 'ohlc_1h', 'toStartOfHour(t)'], ['1d', 'ohlc_1d', 'toStartOfDay(t)'], ['1w', 'ohlc_1w', 'toStartOfWeek(t, 1)']] as const) {
      const sql = candleClosesSql(grain, '(19)', 'toDateTime(0)', 'now()', fill)
      expect(sql).toContain(`FROM price_data.${table}`)
      expect(sql).toContain(`SELECT asset_id, ${start} AS interval_start, argMax(close, t) AS close`)
      expect(sql).toContain(`WHERE asset_id IN (19) AND ${start} >= toDateTime(0)`)
    }
  })
})

// A literal id list says which series the reader wants; reading the fill for others
// costs a scan whose every row the reader's own filter drops.
describe('the reserves a reader can take the fill from', () => {
  const fill = [{ reserveId: WBTC, priceId: WBTC }, { reserveId: 670, priceId: 0 }]

  it('are the ones whose price series a literal list names', () => {
    expect(oracleFillFor('(5,19,222)', fill)).toEqual([fill[0]])
    expect(oracleFillFor('0', fill)).toEqual([fill[1]])
    // By the series, not the reserve: 670 values through 0.
    expect(oracleFillFor('(670)', fill)).toEqual([])
    // A longer id containing the digits is another asset.
    expect(oracleFillFor('(190,1900)', fill)).toEqual([])
  })

  it('are all of them when the ids are not known in advance', () => {
    for (const ids of ['{ids:Array(UInt32)}', '({assets:Array(UInt32)})', 'SELECT DISTINCT asset_id FROM t WHERE x IN (5)', '']) {
      expect(oracleFillFor(ids, fill)).toEqual(fill)
    }
  })

  it('decide whether the candle read has a fill side', () => {
    expect(candleClosesSql('1d', '(5,10)', 'a', 'b', fill)).toBe(candleClosesSql('1d', '(5,10)', 'a', 'b', []))
    expect(candleClosesSql('1d', '(5,19)', 'a', 'b', fill)).toContain(WBTC_RESERVE)
  })
})

describe('the explorer’s closes relation', () => {
  it('carries the fill, labelled by observation time, beside the closes', () => {
    setOracleFillReserves([WBTC])
    const { joinSql } = eventValueFilterSql('asset_id', 'amount', 'block_timestamp', { min: 1, unit: 'usd' }, new Map(), 'p')
    expect(joinSql).toContain('SELECT asset_id, t AS price_time, close, toUInt8(1) AS asof_join_key FROM')
    expect(joinSql).toContain(WBTC_RESERVE)
    // A dated window reads the fill from the staleness bound before it on.
    const dated = eventValueFilterSql('asset_id', 'amount', 'block_timestamp', { min: 1, unit: 'usd' }, new Map(), 'p', { since: "toDateTime('2026-11-01 00:00:00')" })
    expect(dated.joinSql).toContain("block_timestamp >= toStartOfHour(toDateTime('2026-11-01 00:00:00')) - INTERVAL 1 HOUR - INTERVAL 7 DAY")
  })

  it('carries nothing extra while no reserve needs it', () => {
    const { joinSql } = eventValueFilterSql('asset_id', 'amount', 'block_timestamp', { min: 1, unit: 'usd' }, new Map(), 'p')
    expect(joinSql).not.toContain('raw_money_market_oracle_prices')
  })
})

describe('the fill set', () => {
  function client(reserves: string[], uncovered: number[] | Error) {
    const queries: string[] = []
    return {
      queries,
      client: {
        query: async ({ query }: { query: string }) => {
          queries.push(query)
          return {
            json: async () => {
              if (query.includes('-- oracle-fill:reserves')) return reserves.map(reserve => ({ reserve }))
              if (uncovered instanceof Error) throw uncovered
              return uncovered.map(reserve_id => ({ reserve_id }))
            },
          }
        },
      } as unknown as ClickHouseClient,
    }
  }

  it('takes the primary market’s non-share reserves the venue left uncovered, and keeps the last set on a failed read', async () => {
    const share = '0x0000000000000000000000000000000100001068' // 2-Pool-GETH (4200), a pool share
    const first = client([WBTC_RESERVE, share, '0x0000000000000000000000000000000100000005'], [WBTC])
    const gen = oracleFillGeneration()
    await loadOracleFillIds(first.client)
    expect(oracleFillIds()).toEqual([WBTC])
    expect(oracleFillGeneration()).toBe(gen + 1)
    // The share never reaches the uncovered test; the others do.
    const uncoveredSql = first.queries.find(q => q.includes('-- oracle-fill:uncovered'))!
    expect(uncoveredSql).not.toContain(share)
    expect(uncoveredSql).toContain(WBTC_RESERVE)
    // Within its TTL the set is reused; a failed refresh never drops it.
    await loadOracleFillIds(client([], new Error('down')).client)
    expect(oracleFillIds()).toEqual([WBTC])
  })
})

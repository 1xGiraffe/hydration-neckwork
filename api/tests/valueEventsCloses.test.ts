import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const explorerService = readFileSync(new URL('../src/services/explorerService.ts', import.meta.url), 'utf8')

const fn = (name: string) => {
  const at = explorerService.indexOf(`async function ${name}(`)
  expect(at, name).toBeGreaterThan(-1)
  return explorerService.slice(at, explorerService.indexOf('\n}\n', at))
}

// Every value-event read ASOF-joins its rows to the hourly closes. Unnarrowed,
// that relation folds all of ohlc_1h (every asset's every hour, ~1.3M rows) in
// each of the build's five joins, which was most of what a cold build read. Each
// join now folds only the closes its own rows can match: the price ids of the
// assets the read's source holds for the scoped accounts — a superset of what the
// join asks for, so every match is the one the whole relation would have made.
describe('value-event closes are narrowed to the assets the rows can match', () => {
  const body = fn('getAccountValueEvents')

  it('never joins the unnarrowed closes relation', () => {
    expect(body).not.toContain('historicalClosesRelationSql({ joinKey: true })')
    for (const m of body.matchAll(/ASOF LEFT JOIN \$\{(\w+)\} (\w+)/g)) {
      expect(['activityCloses', 'liquidationCloses', 'dcaOutCloses'], `${m[2]} joins ${m[1]}`).toContain(m[1])
    }
  })

  it('narrows each relation by its own source, keyed by price id', () => {
    const activity = fn('activityPriceIds')
    expect(activity).toContain("SELECT DISTINCT ${priceAliasIdSql('asset_id')} AS id FROM price_data.account_activity_v3")
    expect(activity).toContain('WHERE account IN (${list}) AND has_amount = 1')
    // Never empty: an empty `narrowTo` narrows nothing.
    expect(activity).toContain("|| '0'")
    expect(body).toContain('activityPriceIds(list)')
    expect(body).toContain('historicalClosesRelationSql({ joinKey: true, narrowTo: activityIds })')
    expect(body).toContain("narrowTo: `SELECT DISTINCT ${priceAliasIdSql(mmAssetIdSql('asset_address'))} FROM price_data.account_money_market_activity WHERE account_id IN (${mmList}) AND event_name = 'LiquidationCall'`")
    expect(body).toContain("narrowTo: `SELECT DISTINCT ${priceAliasIdSql('asset_out')} FROM price_data.dca_schedules WHERE who IN (${list})`")
    expect(body).toMatch(/ASOF LEFT JOIN \$\{liquidationCloses\} liq_price/)
    expect(body).toMatch(/ASOF LEFT JOIN \$\{dcaOutCloses\} out_price/)
  })

  // The relation takes the oracle fill's reserves from what is loaded when it is built,
  // which is before the history (another loader of them) has answered.
  it('loads the oracle fill before building a relation', () => {
    const load = body.indexOf('loadOracleFillIds(client)')
    expect(load).toBeGreaterThan(-1)
    expect(load).toBeLessThan(body.indexOf('historicalClosesRelationSql('))
  })

  // Only the jump windows come out of the history; the reads over the whole bound start
  // beside it.
  it('reads the whole bound without waiting for the history', () => {
    const wait = body.indexOf('await historyRead')
    const start = body.indexOf('const boundReads = ahead(')
    expect(start).toBeGreaterThan(-1)
    expect(start).toBeLessThan(wait)
    expect(body.indexOf('selectValueJumps(history')).toBeGreaterThan(wait)
  })

  // The schedule read joins each execution to the owner's hook-context swap legs
  // in its block; the legs of every other block can never match and are not read.
  it('reads the DCA executions\' swap legs at their blocks only', () => {
    const at = body.indexOf('AND a.has_amount = 1 AND a.extrinsic_index IS NULL')
    expect(at).toBeGreaterThan(-1)
    expect(body.slice(at, at + 400)).toContain('AND a.block_height IN (SELECT block_height FROM (${dcaExecsSql}))')
  })
})

// Equal values are common (round deposits, a schedule's fixed-size executions within one
// hour's close); ranked by value alone, two builds of one answer could differ.
describe('value-event candidates of equal value have one order', () => {
  const body = fn('getAccountValueEvents')

  it('ranks them in chain order in every read', () => {
    const orders = [...body.matchAll(/ORDER BY (?:w, )?((?:total_)?value_usd DESC.*)/g)].map(m => m[1])
    expect(orders).toEqual([
      'value_usd DESC, block_height, event_index',
      'value_usd DESC, block_height, event_index',
      'total_value_usd DESC, schedule_id',
      'value_usd DESC, block_height, event_index',
    ])
  })

  it('marks a schedule at the earliest of its largest executions', () => {
    expect(body).toContain('(exec_value, -toInt64(block_height)) AS peak')
    expect(body).not.toMatch(/argMax\([\w.]+, (?:exec_value|s\.value_usd)\)/)
  })
})

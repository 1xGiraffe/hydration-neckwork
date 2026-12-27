import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { SIBLING_READ_TOPICS } from '../../src/raw/store.ts'

// The live followers let the views of raw_events, raw_evm_logs and prices run side by side. A
// view that looks something up in a table another view of the same insert fills would then
// see that table with or without the insert's own rows, by chance.

interface View { name: string; target: string; reads: Set<string>; query: string }

const schema = new URL('../../clickhouse/schema/', import.meta.url)
const statements = readdirSync(schema).filter(file => file.endsWith('.sql')).sort()
  .flatMap(file => readFileSync(new URL(file, schema), 'utf8').replace(/--.*$/gm, '').split(/;\s*(?:\n|$)/))

const views: View[] = statements.filter(sql => /CREATE\s+MATERIALIZED\s+VIEW/i.test(sql)).map(sql => {
  const head = /VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?price_data\.(\w+)\s+TO\s+price_data\.(\w+)/i.exec(sql)
  if (head == null) throw new Error(`cannot read the view in: ${sql.trim().slice(0, 120)}`)
  const query = sql.slice(head.index + head[0].length)
  return { name: head[1], target: head[2], reads: new Set([...query.matchAll(/price_data\.(\w+)/g)].map(match => match[1])), query }
})

/** The views one insert into `root` fires, directly or through another view, with the tables they fill. */
function firedBy(root: string): { fired: View[]; filled: Set<string> } {
  const filled = new Set([root])
  const fired = new Set<View>()
  for (let before = -1; before !== fired.size;) {
    before = fired.size
    for (const view of views) {
      if (![...view.reads].some(table => filled.has(table))) continue
      fired.add(view)
      filled.add(view.target)
    }
  }
  return { fired: [...fired], filled }
}

function siblingReads(root: string): Record<string, string[]> {
  const { fired, filled } = firedBy(root)
  return Object.fromEntries(fired
    .map(view => [view.name, [...view.reads].filter(table => filled.has(table)).sort()] as const)
    .filter(([, reads]) => reads.length > 1))
}

describe('views that run side by side in a live insert', () => {
  it('reads every view of the schema', () => {
    expect(views.length).toBeGreaterThan(150)
    expect(firedBy('raw_events').fired.length).toBeGreaterThan(50)
    expect(firedBy('raw_evm_logs').fired.length).toBeGreaterThan(30)
    // The day closes hang on the hourly candles, one view further down.
    expect(firedBy('prices').fired.map(view => view.name)).toEqual(expect.arrayContaining(['ohlc_1h_mv', 'ohlc_1h_day_closes_mv', 'asset_price_latest_mv']))
  })

  it.each(['raw_events', 'prices'])('has no view of %s that looks into a table the same insert fills', root => {
    expect(siblingReads(root)).toEqual({})
  })

  it('knows every view of raw_evm_logs that does, and the logs that fill what it looks into', () => {
    expect(siblingReads('raw_evm_logs')).toEqual({
      uniswap_v3_vault_events_mv: ['raw_evm_logs', 'uniswap_v3_vaults'],
      uniswap_v3_histogram_mv: ['raw_evm_logs', 'uniswap_v3_pools', 'uniswap_v3_vaults'],
      uniswap_v3_compound_histogram_mv: ['raw_evm_logs', 'uniswap_v3_vaults'],
    })

    const filling = firedBy('raw_evm_logs').fired.filter(view => ['uniswap_v3_pools', 'uniswap_v3_vaults'].includes(view.target))
    expect(filling.map(view => view.name).sort()).toEqual(['uniswap_v3_pools_mv', 'uniswap_v3_vaults_mv'])
    const topics = filling.map(view => /WHERE \(?topic0 = '(0x[0-9a-f]{64})'\)? AND/.exec(view.query)?.[1])
    expect(new Set(topics)).toEqual(SIBLING_READ_TOPICS)
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

let traps: { blockHeight: number; beneficiary: string | null }[] = []
vi.mock('../src/services/xcmTrappedArrivals.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/xcmTrappedArrivals.ts')>(),
  trappedArrivalsKnown: () => traps,
}))

import type { ClickHouseClient } from '../src/db/client.ts'
import { activityScopesAbove, initExplorerService, resolveRelatedAccounts, type ActivityScope } from '../src/services/explorerService.ts'
import { initTagService } from '../src/services/tagService.ts'
import { OMNIPOOL_ACCOUNT } from '../src/services/valuation.ts'

const account = (byte: string): string => '0x' + byte.repeat(32)
const h160 = (acc: string): string => acc.slice(0, 42)
const FLOOR = 1_000

// Each arm's rows as (id, block): the fake applies the two predicates every arm carries.
let rows: Record<string, { id: string; block: number }[]>
// The blocks' events by their arguments, and their extrinsics by signer.
let blocks: { args: string; block: number }[]
let signed: { signer: string; block: number }[]
let aliases: { account_id: string; evm_address: string }[]
let failing: string | null

const client = {
  query: async ({ query, query_params = {} }: { query: string; query_params?: Record<string, unknown> }) => ({
    json: async () => {
      if (failing && query.includes(failing)) throw new Error('unavailable')
      if (query.includes('account_alias_directory')) {
        const ids = [query_params.ids, query_params.evms, query_params.acc, query_params.evm].flat()
        return aliases.filter(a => (query.includes('account_id IN') || query.includes('account_id = ')) && ids.includes(a.account_id)
          || (query.includes('evm_address IN') || query.includes('evm_address = ')) && ids.includes(a.evm_address))
          .map(a => ({ ...a, primary_profile: `evm:${a.evm_address}`, relationship: 'explicit_binding', confidence: 'high' }))
      }
      if (query.includes('price_data.raw_events')) {
        if (failing && ['raw_events', 'raw_extrinsics'].some(t => failing === `price_data.${t}`)) throw new Error('unavailable')
        const runs = [
          ...blocks.filter(b => b.block > Number(query_params.floor)).flatMap(b => b.args.toLowerCase().match(/[0-9a-f]{40,}/g) ?? []),
          ...signed.filter(b => b.block > Number(query_params.floor)).map(b => b.signer),
        ]
        return [...new Set(runs)].map(hex => ({ hex }))
      }
      const table = Object.keys(rows).find(t => query.includes(`price_data.${t}`))
      if (!table) return []
      if (query.startsWith('SELECT max(block_height) AS w')) return [{ w: Math.max(0, ...rows[table].map(r => r.block)) }]
      const ids = query_params.ids as string[]
      // The schedule owners are read for everyone at once, the other arms by id.
      return rows[table].filter(r => (table === 'dca_events' || ids?.includes(r.id)) && r.block > Number(query_params.floor)).map(r => ({ id: r.id }))
    },
  }),
} as unknown as ClickHouseClient

const quiet = account('11')
const above = (scopes: Record<string, ActivityScope>) => activityScopesAbove(new Map(Object.entries(scopes)), FLOOR)
const of = (...members: string[]): ActivityScope => ({ kind: 'members', members })

beforeEach(() => {
  traps = [{ blockHeight: 10, beneficiary: null }]
  aliases = []
  failing = null
  rows = { dca_events: [], juicer_logs: [], bil_logs: [] }
  blocks = []
  signed = []
  initExplorerService(client)
  initTagService(client)
})

describe('which scopes may hold an activity row above a block', () => {
  it('names a scope its blocks name, in every form an account is written in', async () => {
    const who = account('22'), pot = `0x45544800${'5a'.repeat(20)}0000000000000000`, evm = '5A'.repeat(20)
    const forms: [string, string, string][] = [
      ['an account id', who, `{"who":"${who}"}`],
      ['the account id of an H160', pot, `{"who":"${pot}"}`],
      ['an H160', pot, `{"to":"0x${evm}"}`],
      ['the H160 of an account id', who, `{"to":"${h160(who)}"}`],
      // A repay or a supply on behalf: only the market's log names whose debt it was.
      ['a padded log topic', pot, `{"log":{"address":"0x${'77'.repeat(20)}","data":"0x","topics":["0x${'0'.repeat(24)}${evm}"]}}`],
      ['a word of the log data', pot, `{"log":{"data":"0x${'0'.repeat(24)}${evm}${'0'.repeat(63)}1"}}`],
    ]
    for (const [form, id, args] of forms) {
      blocks = [{ args, block: FLOOR + 1 }]
      expect(await above({ who: of(id), tag: of(quiet, id), quiet: of(quiet) }), form).toEqual(new Set(['who', 'tag']))
      blocks = [{ args, block: FLOOR }]
      expect(await above({ who: of(id), quiet: of(quiet) }), form).toEqual(new Set())
    }
  })

  it('names a scope that signed an extrinsic', async () => {
    signed = [{ signer: account('22'), block: FLOOR + 1 }]
    expect(await above({ who: of(account('22')), quiet: of(quiet) })).toEqual(new Set(['who']))
  })

  it('names a scope for a row attributed from outside its block, and only that scope', async () => {
    const who = account('22')
    const arms: [string, string][] = [['dca_events', who], ['juicer_logs', h160(who)], ['bil_logs', h160(who)]]
    for (const [table, id] of arms) {
      rows[table] = [{ id, block: FLOOR + 1 }]
      expect(await above({ who: of(who), tag: of(quiet, who), quiet: of(quiet) }), table).toEqual(new Set(['who', 'tag']))
      rows[table] = [{ id, block: FLOOR }]
      expect(await above({ who: of(who), quiet: of(quiet) }), table).toEqual(new Set())
      rows[table] = []
    }
  })

  it('reads the trap set for the arrivals no event names an account on', async () => {
    traps = [{ blockHeight: FLOOR + 5, beneficiary: account('22') }]
    expect(await above({ who: of(account('22')), quiet: of(quiet) })).toEqual(new Set(['who']))
  })

  it('resolves an address to the related set its own page reads', async () => {
    const holder = account('33'), bound = '0x' + '44'.repeat(20), pot = `0x45544800${'44'.repeat(20)}0000000000000000`
    aliases = [{ account_id: holder, evm_address: bound }]
    for (const address of [holder, bound]) {
      const related = (await resolveRelatedAccounts(address))!.related
      expect(related, address).toEqual(expect.arrayContaining([holder, pot]))
      for (const id of related) {
        blocks = [{ args: `{"who":"${id}"}`, block: FLOOR + 1 }]
        expect(await above({ who: { kind: 'address', address } }), `${address} by ${id}`).toEqual(new Set(['who']))
      }
    }
  })

  it('names every scope it cannot vouch for', async () => {
    expect(await above({
      pool: of(OMNIPOOL_ACCOUNT), empty: of(), unknown: { kind: 'tag', tagId: 'no-such-tag' },
      garbled: { kind: 'address', address: 'not an address' }, quiet: of(quiet),
    })).toEqual(new Set(['pool', 'empty', 'unknown', 'garbled']))
    traps = []
    expect(await above({ quiet: of(quiet) })).toEqual(new Set(['quiet']))
  })

  it('throws when an arm cannot be read, rather than calling its scopes quiet', async () => {
    for (const table of [...Object.keys(rows), 'raw_events', 'raw_extrinsics']) {
      failing = `price_data.${table}`
      await expect(above({ quiet: of(quiet) }), table).rejects.toThrow('unavailable')
    }
  })
})

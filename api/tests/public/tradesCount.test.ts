import { describe, expect, it } from 'vitest'
import { globalCount } from '../../src/public/services/trades.ts'

// The global /v1/trades total is summed per partition and a partition's count is
// held while its part names and the legacy DCA blocks stand still. A fake server
// holding event keys per partition, its part names and the DCA fingerprint.
function fakeServer() {
  const state = {
    partitions: new Map<string, { names: string; keys: Set<string> }>([
      ['202402', { names: 'a_1_1_0', keys: new Set(['1:1', '1:2', '2:5']) }],
      ['202411', { names: 'b_2_2_0', keys: new Set(['3:1']) }],
      ['202412', { names: 'c_3_3_0', keys: new Set(['4:1', '4:2']) }],
    ]),
    dca: { n: '10', x: '77' },
    counted: [] as string[][],
    legacyRule: [] as boolean[],
    partsFail: false,
    whole: 0,
  }
  const rows = (r: unknown[]) => ({ json: async () => r })
  const client = {
    async query({ query, query_params: p = {} }: { query: string; query_params?: Record<string, unknown> }) {
      if (query.includes('FROM system.parts')) {
        if (state.partsFail) throw new Error('denied')
        return rows([...state.partitions].map(([part, v]) => ({ p: part, names: v.names })))
      }
      if (query.includes('-- pub:trades:global-count-dca')) return rows([state.dca])
      if (query.includes('_partition_id IN')) {
        const asked = p.partitions as string[]
        state.counted.push([...asked].sort())
        state.legacyRule.push(query.includes('price_data.dca_events'))
        return rows(asked.filter(x => state.partitions.get(x)?.keys.size).map(x => ({ p: x, n: String(state.partitions.get(x)!.keys.size) })))
      }
      if (query.includes('uniqExact')) {
        state.whole++
        return rows([{ total: String([...state.partitions.values()].reduce((n, v) => n + v.keys.size, 0)) }])
      }
      throw new Error('unexpected query ' + query)
    },
  }
  return { client: client as never, state }
}

// The counts are held per filter for the process's life: each test takes its own filter.
let filter = 0
const nextFilter = () => [++filter]
const count = (client: never, assets: number[]) => globalCount(client, 'price_data.swap_activity', '', { assets })

describe('the global trades total', () => {
  it('counts every partition once, then only the ones whose parts moved', async () => {
    const { client, state } = fakeServer()
    const f = nextFilter()
    expect(await count(client, f)).toBe(6)
    expect(state.counted).toEqual([['202402', '202411', '202412']])
    expect(await count(client, f)).toBe(6)
    expect(state.counted.length).toBe(1)
    // An insert into the current month: a new part, a new key.
    state.partitions.get('202412')!.names = 'c_3_3_0,c_4_4_0'
    state.partitions.get('202412')!.keys.add('5:1')
    expect(await count(client, f)).toBe(7)
    expect(state.counted[1]).toEqual(['202412'])
  })

  it('re-counts a closed month a replay or a merge touched, and drops a vanished partition', async () => {
    const { client, state } = fakeServer()
    const f = nextFilter()
    await count(client, f)
    state.partitions.get('202402')!.names = 'a_1_5_1'
    state.partitions.get('202402')!.keys.delete('2:5')
    state.partitions.delete('202411')
    expect(await count(client, f)).toBe(4)
    expect(state.counted[1]).toEqual(['202402'])
  })

  it('re-counts the months the legacy DCA blocks decide about when those change', async () => {
    const { client, state } = fakeServer()
    const f = nextFilter()
    await count(client, f)
    state.dca = { n: '11', x: '78' }
    await count(client, f)
    // Only the months that hold blocks from before the router event rename read them.
    expect(state.counted[1]).toEqual(['202402'])
  })

  it('states the legacy DCA rule only for a month it can match in', async () => {
    const { client, state } = fakeServer()
    const f = nextFilter()
    await count(client, f)
    state.partitions.get('202412')!.names = 'c_3_4_1'
    await count(client, f)
    state.partitions.get('202402')!.names = 'a_1_4_1'
    await count(client, f)
    expect(state.legacyRule).toEqual([true, false, true])
  })

  it('holds each asset filter apart', async () => {
    const { client, state } = fakeServer()
    const f = nextFilter()
    await count(client, f)
    await count(client, [f[0] + 1000])
    expect(state.counted.length).toBe(2)
  })

  it('counts a partition with no matching row as zero', async () => {
    const { client, state } = fakeServer()
    const f = nextFilter()
    state.partitions.set('202501', { names: 'd_9_9_0', keys: new Set() })
    expect(await count(client, f)).toBe(6)
  })

  it('falls back to one whole-table count when the part list is unreadable', async () => {
    const { client, state } = fakeServer()
    const f = nextFilter()
    state.partsFail = true
    expect(await count(client, f)).toBe(6)
    expect(state.whole).toBe(1)
  })
})

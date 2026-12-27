import { describe, expect, it } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'
import { loadPegGrid } from '../src/services/userRevenueTokens.ts'

// The grid is asked for by every staleness check and build, and read again only when a row it stands on has moved.
describe('the held peg grid', () => {
  const db = {
    stored: { n: '2', h: '11' },
    params: [{ p: '143', b: '1', e: 'Stableswap.PoolCreated', a: '{"peg":{"maxPegUpdate":100}}' }],
    rows: [
      { p: '143', b: '600', ts: '7200', ids: ['222', '43'], pn: ['1', '10'], pd: ['1', '10'] },
      { p: '143', b: '1200', ts: '14400', ids: ['222', '43'], pn: ['1', '11'], pd: ['1', '10'] },
    ],
    onRows: () => {},
  }
  const seen: string[] = []
  const texts: string[] = []
  // A client per call, as the derivations open one per cycle.
  const load = async () => {
    seen.length = 0
    const client = {
      query: async ({ query }: { query: string }) => {
        seen.push(query.match(/^-- (\S+)/)![1])
        texts.push(query.replace(/\s+/g, ' '))
        const answer = query.includes('-- ur:token-pegs-fp') ? [{ ...db.stored }]
          : query.includes('-- ur:token-peg-params') ? db.params.map(r => ({ ...r }))
            : db.rows.map(r => ({ ...r }))
        if (query.startsWith('-- ur:token-pegs\n')) db.onRows()
        return { json: async () => answer }
      },
    } as unknown as ClickHouseClient
    return (await loadPegGrid(client)).get(43)!
  }
  const reads = () => seen.filter(t => t === 'ur:token-pegs').length

  it('is reused while its inputs stand, and rebuilt when a state row or a peg parameter changes', async () => {
    expect((await load()).map(p => p.block)).toEqual([600, 1200])
    expect(reads()).toBe(1)
    const held = await load()
    expect(reads()).toBe(0)
    expect(held).toHaveLength(2)

    // A replaced row: the count stands, its content does not.
    db.stored = { n: '2', h: '12' }
    db.rows[1].pn = ['1', '12']
    expect((await load())[1].rate).toBeGreaterThan(held[1].rate)
    expect(reads()).toBe(1)

    db.params.push({ p: '143', b: '900', e: 'Stableswap.PoolMaxPegUpdateUpdated', a: '{"maxPegUpdate":7}' })
    expect((await load()).map(p => p.cap)).toEqual([100, 7])
    expect(reads()).toBe(1)
  })

  // The rows are the newest by ingested_at, so two versions of a row trading ingest times change the grid too.
  it('fingerprints every column the grid is read from, the one that picks the newest row included', () => {
    const hashed = texts.find(q => q.startsWith('-- ur:token-pegs-fp'))!.match(/cityHash64\(([^)]*)\)/)![1].split(', ')
    const read = texts.find(q => q.startsWith('-- ur:token-pegs '))!.split(' FROM ')[0]
    const columns = ['pool_id', 'block_height', 'block_timestamp', 'asset_ids', 'peg_num', 'peg_den', 'ingested_at']
    for (const c of columns) expect(read).toContain(c)
    expect([...hashed].sort()).toEqual([...columns].sort())
  })

  it('reads its fingerprint before the rows, so one landing in between is read next time', async () => {
    db.stored = { n: '3', h: '13' }
    db.onRows = () => { db.stored = { n: '4', h: '14' }; db.rows.push({ p: '143', b: '1800', ts: '21600', ids: ['222', '43'], pn: ['1', '13'], pd: ['1', '10'] }); db.onRows = () => {} }
    expect(await load()).toHaveLength(2)
    expect(await load()).toHaveLength(3)
    expect(reads()).toBe(1)
  })
})

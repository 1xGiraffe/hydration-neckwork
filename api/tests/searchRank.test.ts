import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SearchResult } from '../src/services/explorerService.ts'
import { RANK } from '../src/services/searchNames.ts'
import { rankSearchHits } from '../src/services/searchRank.ts'

const account = (display: string, verified = true, label = `1${'x'.repeat(47)}`): SearchResult =>
  ({ type: 'address', value: `0x${display}`, label, identity: display ? { display, verified, email: '', web: '', twitter: '' } : null })
const asset = (label: string, desc = ''): SearchResult => ({ type: 'asset', value: label, label, desc })
const order = (query: string, hits: SearchResult[]) => rankSearchHits(query, hits).map(h => h.identity?.display ?? h.label ?? h.value)

describe('one order across every kind', () => {
  it('puts the better match first whatever its kind', () => {
    expect(order('hdx', [
      { type: 'tag', value: 'lp', label: 'HDX Kraken LP' }, asset('HDXb'), asset('HDX'),
      { type: 'referendum', value: 'r', label: 'Buy back HDX' }, account('HDXKobi'), account('hdx'),
    ])).toEqual(['HDX', 'hdx', 'HDX Kraken LP', 'HDXb', 'HDXKobi', 'Buy back HDX'])
  })

  it('puts the other forms of an asset right behind it, but only for a text that is a symbol', () => {
    expect(order('dot', [asset('DOT', 'Polkadot'), asset('vDOT'), account('dotmemo'), asset('GDOT')])).toEqual(['DOT', 'vDOT', 'GDOT', 'dotmemo'])
    expect(order('arb', [asset('HOLLARb'), account('Desk (arb)')])).toEqual(['Desk (arb)', 'HOLLARb'])
  })

  it('keeps pools in the order they came, by size, but for a full name', () => {
    const pool = (label: string): SearchResult => ({ type: 'pool', value: label, label })
    expect(order('dot', [pool('2-Pool-GDOT'), pool('DOT / MYTH')])).toEqual(['2-Pool-GDOT', 'DOT / MYTH'])
    expect(order('omnipool', [pool('X Omnipool'), pool('Omnipool')])).toEqual(['Omnipool', 'X Omnipool'])
  })

  it('puts an unverified name behind a verified one', () => {
    expect(order('kraken', [account('Kraken', false, '1a'), account('kraken')])).toEqual(['kraken', 'Kraken'])
  })

  it('puts an account found by its code or avatar behind every name', () => {
    const byCode = account('', true, '15393Vqx7K'), byEmoji = account('', true, '1fox')
    const ranked = rankSearchHits('x7K', [byEmoji, byCode, { type: 'tag', value: 't', label: 'x7Kings' }])
    expect(ranked.map(h => h.label)).toEqual(['x7Kings', '15393Vqx7K', '1fox'])
    expect(rankSearchHits('x7k fox', [byCode])[0].rank).toBeLessThan(RANK.prefix)
  })

  it('keeps a rank a hit already carries, and says the rank of every hit', () => {
    const ranked = rankSearchHits('100', [{ type: 'pool', value: '1', label: '100' }, { type: 'block', value: '100', rank: RANK.lookup }])
    expect(ranked[0].type).toBe('block')
    expect(ranked.every(h => typeof h.rank === 'number')).toBe(true)
  })
})

const fixture = vi.hoisted(() => ({ tags: [] as string[] }))
vi.mock('../src/services/tagService.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/tagService.ts')>(),
  allTags: () => fixture.tags.map(name => ({ tagId: name, name, color: '', icon: '', note: '', members: [] })),
}))

describe('search with a typing error', () => {
  afterEach(() => { vi.resetModules(); vi.restoreAllMocks() })

  it('tries the near names only when nothing matches as written', async () => {
    fixture.tags = ['Hydration Treasury', 'Kraken']
    vi.resetModules()
    const { initExplorerService, search } = await import('../src/services/explorerService.ts')
    const { initGovernanceService } = await import('../src/services/governanceService.ts')
    const { initIdentityService, loadIdentities } = await import('../src/services/identityService.ts')
    const client = { query: vi.fn(async () => ({ json: async () => [] })) } as never
    initExplorerService(client); initGovernanceService(client)
    initIdentityService({ query: vi.fn(async () => ({ json: async () => [
      { chain: 'hydration', priority: 0, account_id: '0x' + '1'.repeat(64), display: 'Krakem', verified: 0, email: '', web: '', twitter: '' },
    ] })) } as never)
    await loadIdentities()
    expect((await search('hydrstion tresury')).map(r => r.label)).toEqual(['Hydration Treasury'])
    expect((await search('krakem')).map(r => r.type)).toEqual(['address'])
    expect((await search('kraken')).map(r => r.type)).toEqual(['tag'])
  })
})

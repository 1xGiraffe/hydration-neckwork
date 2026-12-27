import { afterEach, describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { SearchResultBody } from '../src/components/SearchBar'
import { mixSearchHits, type Hit } from '../src/searchMix'
import { RANK } from '../src/searchNames'
import type { SearchResult, TagMapResponse } from '../src/types'
import { searchUserTags, setTagMap } from '../src/userTags'

const id = (n: number) => '0x' + n.toString(16).padStart(64, '0')
const tagMap = (tags: { name: string; members?: string[] }[]) => setTagMap({
  lists: [{ listId: 'mine', name: 'Mine', tags: tags.map(({ name, members = [] }) => ({ tagId: `t:${name}`, name, color: '#0f0', icon: '', members })) }],
} as unknown as TagMapResponse)
const account = (n: number, display: string, rank: number): SearchResult =>
  ({ type: 'address', value: id(n), label: `1${'x'.repeat(47)}`, identity: { display, verified: true, email: '', web: '', twitter: '' }, rank })
const asset = (symbol: string, rank: number): SearchResult => ({ type: 'asset', value: symbol, label: symbol, rank })
const names = (hits: Hit[]) => hits.map(h => (h.type === 'user-tag' ? `#${h.name}` : h.type === 'address' ? h.identity!.display : h.label ?? h.value))
const mix = (query: string, server: SearchResult[]) => names(mixSearchHits(searchUserTags(query), server))

afterEach(() => setTagMap(null))

describe('own tags and shared hits in one list', () => {
  it('puts an exact name first, then the own tags, then weaker shared matches', () => {
    tagMap([{ name: 'Kian (Parity)' }, { name: 'Alin (Parity)' }, { name: 'disparity' }])
    expect(mix('parity', [account(1, 'Parity', 2), account(2, 'Parity Data', 10), account(3, 'paritytest', 13)]))
      .toEqual(['Parity', '#Alin (Parity)', '#Kian (Parity)', 'Parity Data', 'paritytest', '#disparity'])
  })

  it('never puts an own tag that only starts with a symbol above the asset itself', () => {
    tagMap([{ name: 'HDX whale' }])
    expect(mix('hdx', [asset('HDX', 0), asset('HDXb', 10)])).toEqual(['HDX', '#HDX whale', 'HDXb'])
    tagMap([{ name: 'HDX' }])
    expect(mix('hdx', [asset('HDX', 0)])).toEqual(['#HDX', 'HDX'])
  })

  it('leaves room for other kinds when one kind has many matches', () => {
    tagMap(Array.from({ length: 18 }, (_, i) => ({ name: `Person ${i} (Parity)` })))
    const top = mix('parity', [account(1, 'Parity Data', 10), { type: 'referendum', value: 'opengov:1', label: 'Pay Parity', rank: 18 }]).slice(0, 12)
    expect(top.filter(n => n.startsWith('#'))).toHaveLength(10)
    expect(top).toContain('Parity Data')
    expect(top).toContain('Pay Parity')
  })

  it('does not let one name repeat itself down the list', () => {
    const same = Array.from({ length: 6 }, (_, i) => account(i + 1, 'Parity', 2))
    expect(mix('parity', [...same, account(9, 'Parity Data', 10)]).slice(0, 4)).toEqual(['Parity', 'Parity', 'Parity', 'Parity Data'])
  })

  it('shows an account once: not again below the own tag that holds it', () => {
    tagMap([{ name: 'Alin (Parity)', members: [id(2), id(1)] }])
    expect(mix('parity', [account(1, 'Parity', 2), account(2, 'Parity Alin', 10), account(3, 'Parity Bo', 10)]))
      .toEqual(['Parity', '#Alin (Parity)', 'Parity Bo'])
  })

  it('keeps what the text names outright in front', () => {
    tagMap([{ name: '100', members: [id(7)] }])
    const block: SearchResult = { type: 'block', value: '100', rank: RANK.lookup }
    expect(mix('100', [block, { ...account(7, 'x', RANK.lookup) }])).toEqual(['100', 'x', '#100'])
  })

  it('offers a tag with a typing error only when nothing matched as written', () => {
    tagMap([{ name: 'Hydration Team #1' }, { name: 'Kraken' }])
    expect(mix('hydrstion team', [])).toEqual(['#Hydration Team #1'])
    expect(mix('kraker', [account(1, 'Kraker', 2)])).toEqual(['Kraker'])
  })

  it('still lists the hits of an answer without ranks', () => {
    tagMap([{ name: 'Kraken cold' }])
    expect(mix('kraken', [{ type: 'tag', value: 'kraken', label: 'Kraken' }])).toEqual(['#Kraken cold', 'Kraken'])
  })

  it('names the own tag of an account found by something else', () => {
    tagMap([{ name: 'Desk', members: [id(4)] }])
    expect(renderToStaticMarkup(<SearchResultBody r={account(4, 'Someone', 2)} />)).toContain('>Desk<')
    expect(renderToStaticMarkup(<SearchResultBody r={account(5, 'Someone', 2)} />)).not.toContain('>Desk<')
  })
})

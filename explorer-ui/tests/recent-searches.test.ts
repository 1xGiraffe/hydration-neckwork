import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Hit } from '../src/searchMix'

const KEY = 'explorer-recent-searches:v1'
let store: Map<string, string>

// A fresh module each time: the list is read from storage once, when the page loads.
async function load() {
  vi.resetModules()
  return { ...await import('../src/recentSearches'), ...await import('../src/userTags') }
}
const block = (n: number): Hit => ({ type: 'block', value: String(n) })

beforeEach(() => {
  store = new Map()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v) },
    removeItem: (k: string) => { store.delete(k) },
  })
})

describe('recent searches', () => {
  it('puts the item opened last on top, once, and keeps eight', async () => {
    const m = await load()
    for (let i = 1; i <= 9; i++) m.rememberSearch(block(i))
    m.rememberSearch(block(5))
    expect(m.recentSearches().map(r => r.type !== 'user-tag' && r.value)).toEqual(['5', '9', '8', '7', '6', '4', '3', '2'])
    // The next page load reads the same list.
    expect((await load()).recentSearches()).toEqual(m.recentSearches())
  })

  it('removes one item or all of them', async () => {
    const m = await load()
    m.rememberSearch(block(1)); m.rememberSearch(block(2))
    m.forgetSearch('block:2')
    expect(m.recentSearches()).toEqual([block(1)])
    m.forgetAllSearches()
    expect(m.recentSearches()).toEqual([])
    expect(store.has(KEY)).toBe(false)
  })

  it('keeps what names an item and drops what changes', async () => {
    const m = await load()
    m.rememberSearch({ type: 'pool', value: 'omnipool', label: 'Omnipool', poolKind: 'omnipool', tvlUsd: 5_000_000, rank: 1 })
    m.rememberSearch({ type: 'referendum', value: 'opengov:7', label: 'A title', pallet: 'opengov', index: 7, status: 'deciding' })
    m.rememberSearch({ type: 'spend', value: '3', label: 'Treasury spend #3', desc: '10 HDX · pending' })
    m.rememberSearch({ type: 'asset', value: '5', label: 'DOT', desc: 'Polkadot' })
    expect(m.recentSearches()).toEqual([
      { type: 'asset', value: '5', label: 'DOT', desc: 'Polkadot' },
      { type: 'spend', value: '3', label: 'Treasury spend #3' },
      { type: 'referendum', value: 'opengov:7', label: 'A title', pallet: 'opengov', index: 7 },
      { type: 'pool', value: 'omnipool', label: 'Omnipool', poolKind: 'omnipool' },
    ])
  })

  it('stores an own tag without its name and shows it only while signed in', async () => {
    const m = await load()
    const map = { lists: [{ listId: 'l1', name: 'My list', tags: [{ tagId: 't1', name: 'Secret whale', color: '#22c55e', icon: '👀', members: [] }] }] }
    m.setTagMap(map as unknown as Parameters<typeof m.setTagMap>[0])
    m.rememberSearch({ type: 'user-tag', listId: 'l1', listName: 'My list', tagId: 't1', name: 'Secret whale', color: '#22c55e', icon: '👀', rank: 0 })
    expect(m.recentSearches()).toMatchObject([{ type: 'user-tag', name: 'Secret whale', listName: 'My list' }])
    expect(store.get(KEY)).not.toContain('Secret')
    expect(store.get(KEY)).not.toContain('My list')
    m.setTagMap(null)
    expect(m.recentSearches()).toEqual([])
    m.setTagMap(map as unknown as Parameters<typeof m.setTagMap>[0])
    expect(m.recentSearches()).toHaveLength(1)
  })

  it('ignores stored text that is not a list of items', async () => {
    store.set(KEY, '{oops')
    expect((await load()).recentSearches()).toEqual([])
    store.set(KEY, JSON.stringify([null, 5, { type: 'nope', value: '1' }, { type: 'asset', value: 5 }, { type: 'user-tag' }, { type: 'asset', value: '5', asset: 'x' }]))
    expect((await load()).recentSearches()).toEqual([{ type: 'asset', value: '5' }])
  })

  it('still works for the open page where storage is refused', async () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('no') }, setItem: () => { throw new Error('no') }, removeItem: () => { throw new Error('no') } })
    const m = await load()
    m.rememberSearch(block(1))
    expect(m.recentSearches()).toEqual([block(1)])
  })
})

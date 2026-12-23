import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { FIXED_PAGE_PATHS, pageMeta, renderHead } from '../src/routes/seo.ts'
import { PAGE_TITLES, accountTitle, documentTitle, listTitle, referendumTitle, tagTitle } from '../src/routes/pageTitles.ts'

// The head renderer and the app title a page from one module, copied into each
// image's own build context. A crawler indexes the title the app leaves behind, so
// a drifted copy is two different pages to it.
describe('page titles', () => {
  it('are one module, byte-identical in the api and the app', () => {
    const api = readFileSync(new URL('../src/routes/pageTitles.ts', import.meta.url), 'utf8')
    const ui = readFileSync(new URL('../../explorer-ui/src/pageTitles.ts', import.meta.url), 'utf8')
    expect(ui).toBe(api)
  })

  it('give every fixed page the head renderer describes the title the app sets', () => {
    for (const path of FIXED_PAGE_PATHS) {
      if (!Object.hasOwn(PAGE_TITLES, path)) continue
      expect(pageMeta(path).title, path).toBe(PAGE_TITLES[path])
    }
    // Bond families are titled from their own registry, on both sides.
    expect(FIXED_PAGE_PATHS.filter(p => !Object.hasOwn(PAGE_TITLES, p)).every(p => /^\/[a-z0-9]+-bonds$/.test(p))).toBe(true)
  })

  it('suffix the site name once, as the head does', () => {
    const meta = pageMeta('/assets')
    expect(renderHead(meta, '/assets')).toContain(`<title>${documentTitle(meta.title)}</title>`)
    expect(documentTitle(PAGE_TITLES['/'])).toBe(PAGE_TITLES['/'])
  })

  it('tell a tag from the pool or asset of the same name', () => {
    expect(tagTitle('Omnipool', 1)).toBe('Omnipool account on Hydration')
    expect(tagTitle('Kraken', 7)).toBe('Kraken accounts on Hydration')
    expect(tagTitle('Hydration Multisig', 2)).toBe('Hydration Multisig accounts')
    expect(listTitle('whales')).toBe('whales · account list')
  })

  it('name an account and a referendum the way the head does', () => {
    const polkadot = '14gxC4rWay5HmsPuZtFtbapekZvnpcZ1ZZjKHafK3Z7H1ebc'
    expect(pageMeta(`/account/${polkadot}`).title).toBe(accountTitle(null, polkadot))
    expect(referendumTitle('opengov', 12, 'Referendum #12')).toBe(referendumTitle('opengov', 12, null))
  })
})

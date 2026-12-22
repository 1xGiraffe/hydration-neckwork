import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { resolveFamilyRoute, familyTabs } from '../src/assetFamilies'
import { AssetCrumbs, AssetFamilyNav, FamilyPageContext } from '../src/components/AssetFamilyNav'
import { AssetChip } from '../src/components/ui'
import { routeElement } from '../src/App'
import { routePage } from '../../api/src/routes/routePages'
import { parseRoute, paths } from '../src/router'
import type { AssetFamily } from '../src/types'

// An asset that is several registry entries has one page: every entry's own URL leads
// there, onto the view it was about, and the page's query says which view is shown.

const ref = (assetId: number, symbol: string, label: string) => ({ asset: { assetId, symbol, name: null, decimals: 18, parachainId: null }, label })
const FAMILIES: AssetFamily[] = [
  { path: '/asset/69', title: 'GDOT', product: null, leadId: 69, poolId: 690, members: [ref(69, 'GDOT', 'Token'), ref(690, 'GDOT', 'Pool share')], related: [] },
  { path: '/pool/103', title: '3-Pool', product: null, leadId: 103, poolId: 103, members: [ref(103, '3-Pool', 'Pool share'), ref(1008, 'a3-Pool', 'Money-market supply')], related: [] },
  { path: '/hdx', title: 'HDX', product: 'hdx', leadId: 0, poolId: null, members: [ref(0, 'HDX', 'Token'), ref(670, 'stHDX', 'Staked HDX'), ref(67, 'GIGAHDX', 'Money-market supply')], related: [{ title: 'HDX Bonds', path: '/hdx-bonds' }] },
  { path: '/juicer', title: 'Juicer', product: 'juicer', leadId: null, poolId: null, members: [ref(5551, 'jETH', 'Vault share'), ref(5552, 'jBTC', 'Vault share')], related: [] },
  { path: '/hollar-bonds', title: 'HOLLAR Bonds', product: 'bonds', leadId: null, poolId: null, members: [ref(1001353, 'HOLLARb', 'Round 2'), ref(1001351, 'HOLLARb', 'Round 1')], related: [] },
]
const resolve = (url: string, families: AssetFamily[] | undefined = FAMILIES) => resolveFamilyRoute(parseRoute(url), new URLSearchParams(url.split('?')[1] ?? ''), families)
const pending = (url: string) => resolveFamilyRoute(parseRoute(url), new URLSearchParams(url.split('?')[1] ?? ''), undefined)

describe('an entry\'s own URL leads to its family\'s page', () => {
  const cases: [string, string][] = [
    ['/asset/690', '/asset/69?asset=690'],
    ['/asset/690?tab=liquidity', '/asset/69?asset=690&tab=liquidity'],
    ['/holders/690', '/asset/69?asset=690&tab=holders'],
    ['/holders/69', '/asset/69?tab=holders'],
    ['/pool/690', '/asset/69?view=pool'],
    ['/pool/690?zlp=1-2', '/asset/69?view=pool&zlp=1-2'],
    ['/asset/103', '/pool/103?view=token'],
    ['/asset/1008', '/pool/103?asset=1008'],
    ['/asset/0', '/hdx'],
    ['/asset/0?tab=dcas&side=buys', '/hdx?view=token&tab=dcas&side=buys'],
    ['/holders/0', '/hdx?view=token&tab=holders'],
    ['/asset/67', '/hdx?asset=67'],
    ['/asset/5551', '/juicer?asset=5551'],
    ['/asset/1001351', '/hollar-bonds?asset=1001351'],
  ]
  for (const [from, to] of cases) {
    it(`${from} → ${to}`, () => {
      const first = resolve(from)
      expect(first.redirect).toBe(to)
      // The URL it leads to stays put and shows the same view.
      const settled = resolve(to)
      expect(settled.redirect).toBeNull()
      expect(settled.page).toMatchObject({ view: first.page!.view, memberId: first.page!.memberId })
    })
  }

  it('leaves everything else where it is', () => {
    for (const url of ['/asset/16', '/holders/16', '/pool/1000194', '/asset/69', '/pool/103', '/hdx', '/assets', '/asset/xc/near']) {
      expect(resolve(url).redirect, url).toBeNull()
    }
    expect(resolve('/asset/16').page).toBeNull()
  })
})

describe('the query picks the view', () => {
  it('opens on the dashboard, the pool or the token', () => {
    expect(resolve('/hdx').route).toEqual({ name: 'hdx' })
    expect(resolve('/hollar-bonds').route).toEqual({ name: 'bonds', family: 'hollar' })
    expect(resolve('/pool/103').route).toEqual({ name: 'pool', poolId: 103 })
    expect(resolve('/asset/69').route).toEqual({ name: 'asset', assetId: 69 })
  })
  it('shows a member, the pool, or the token\'s own tab', () => {
    expect(resolve('/hdx?asset=67').route).toEqual({ name: 'asset', assetId: 67 })
    expect(resolve('/hdx?tab=holders').route).toEqual({ name: 'asset', assetId: 0 })
    expect(resolve('/pool/103?view=token').route).toEqual({ name: 'asset', assetId: 103 })
    expect(resolve('/asset/69?view=pool').route).toEqual({ name: 'pool', poolId: 690 })
    expect(resolve('/juicer?view=token').route).toEqual({ name: 'asset', assetId: 5551 })
  })
  it('falls back to the page\'s own view for one it does not have', () => {
    expect(resolve('/hdx?view=pool').route).toEqual({ name: 'hdx' })
    expect(resolve('/hdx?asset=5').route).toEqual({ name: 'hdx' })
    expect(resolve('/asset/69?view=overview').route).toEqual({ name: 'asset', assetId: 69 })
    expect(resolve('/asset/16?asset=69').route).toEqual({ name: 'asset', assetId: 16 })
  })
})

describe('before the families are known, and without them', () => {
  it('resolves a product at once and trusts a deep link', () => {
    expect(pending('/asset/0').redirect).toBe('/hdx')
    expect(pending('/hdx?asset=67').route).toEqual({ name: 'asset', assetId: 67 })
    expect(pending('/hdx').page).toMatchObject({ pending: true, view: 'overview' })
    expect(pending('/asset/69?asset=690').route).toEqual({ name: 'asset', assetId: 690 })
    expect(pending('/hollar-bonds?asset=1001353').route).toEqual({ name: 'asset', assetId: 1001353 })
    expect(pending('/pool/103?asset=1008').route).toEqual({ name: 'asset', assetId: 1008 })
    expect(pending('/pool/103?view=token').route).toEqual({ name: 'asset', assetId: 103 })
    expect(pending('/asset/69?view=pool').waiting).toBe(true)
  })
  it('keeps every page readable as only itself when the read failed', () => {
    for (const url of ['/asset/690', '/pool/690', '/holders/690', '/asset/69?view=pool', '/hollar-bonds']) {
      const r = resolve(url, [])
      expect(r, url).toMatchObject({ redirect: null, page: null })
      expect(r.waiting, url).toBeUndefined()
      expect(r.route, url).toEqual(parseRoute(url))
    }
    expect(resolve('/asset/67', []).redirect).toBe('/hdx?asset=67')
  })
})

describe('the family nav', () => {
  const html = (url: string, families: AssetFamily[] | null = FAMILIES) =>
    renderToString(createElement(FamilyPageContext.Provider, { value: (families ? resolve(url, families) : pending(url)).page },
      createElement('div', null, createElement(AssetCrumbs, { label: 'GDOT' }), createElement(AssetFamilyNav))))
  const tabs = (url: string) => familyTabs(resolve(url).page!, new URLSearchParams(url.split('?')[1] ?? '')).map(t => `${t.active ? '*' : ''}${t.label} ${t.to}`)

  it('lists every side of the asset, the pool beside the token', () => {
    expect(tabs('/asset/69')).toEqual(['*GDOT /asset/69', 'Pool /asset/69?view=pool', 'GDOT /asset/69?asset=690'])
    expect(tabs('/pool/103')).toEqual(['*Pool /pool/103', '3-Pool /pool/103?view=token', 'a3-Pool /pool/103?asset=1008'])
    expect(tabs('/hdx')).toEqual(['*Overview /hdx', 'HDX /hdx?view=token', 'stHDX /hdx?asset=670', 'GIGAHDX /hdx?asset=67'])
  })
  it('keeps the open tab from one token to the next, and drops it elsewhere', () => {
    expect(tabs('/hdx?view=token&tab=holders&hpage=3')).toEqual(['Overview /hdx', '*HDX /hdx?view=token&tab=holders', 'stHDX /hdx?asset=670&tab=holders', 'GIGAHDX /hdx?asset=67&tab=holders'])
  })
  it('marks the current view and links the related pages', () => {
    const out = html('/hdx')
    expect(out).toContain('aria-current="page"')
    expect(out).toContain('href="/hdx-bonds"')
    // Symbols arrive with the families; until then their places are held.
    const early = html('/hdx', null)
    expect((early.match(/fam-pending/g) ?? []).length).toBe(3)
    expect(early).toContain('Overview')
  })
  it('names the crumb of a share that carries its token\'s symbol by what it is', () => {
    expect(html('/asset/69?asset=690')).toMatch(/href="\/asset\/69"[^>]*>GDOT<\/a>.*aria-current="page">Pool share</)
  })
  it('renders nothing on a page that is only itself', () => {
    expect(html('/asset/16')).not.toContain('fam-nav')
  })
})

describe('paths.asset', () => {
  it('links a product\'s own token straight to its page', () => {
    expect([0, 222, 55].map(paths.asset)).toEqual(['/hdx', '/hollar', '/bil'])
    expect([67, 5551, 69].map(paths.asset)).toEqual(['/asset/67', '/asset/5551', '/asset/69'])
  })
  it('keeps the asset\'s id on its chip, which the hover card reads', () => {
    expect(renderToString(createElement(AssetChip, { asset: ref(0, 'HDX', '').asset }))).toMatch(/href="\/hdx"[^>]*data-asset-id="0"/)
  })
  it('is preloaded as the page it opens', () => {
    expect(routePage('/asset/0', [])).toBe('Hdx')
    expect(routePage('/asset/55', [])).toBe('Bil')
    expect(routePage('/asset/67', [])).toBe('AssetDetail')
    expect(routeElement(resolve('/asset/0').route).type).toBe(routeElement(parseRoute('/hdx')).type)
  })
})

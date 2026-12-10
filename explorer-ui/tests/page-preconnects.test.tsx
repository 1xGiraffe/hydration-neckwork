import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ICON_ORIGIN, ICON_PAGES, iconPreconnectLinks } from '../../api/src/routes/pagePreconnects'
import { AssetIcon, assetIconCandidates, originChainIconUrl } from '../src/components/ui'

// The api's head renderer opens the icon host's connection ahead of time on pages
// that draw asset icons (api/src/routes/pagePreconnects.ts: the api image cannot
// import the UI). A preconnect is used only by requests to the same origin in the
// same credentials mode, so both are pinned here against what the explorer does.

const src = (path: string): string => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')

describe('the icon preconnect', () => {
  it('names the origin every first icon request goes to', () => {
    const polkadot = assetIconCandidates(5)
    const ethereum = assetIconCandidates(1000766, { ecosystem: 'ethereum', chainId: '1', assetId: '0xA0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' })
    const chain = originChainIconUrl({ ecosystem: 'polkadot', chainId: '1000', assetId: null })
    for (const url of [polkadot[0], ethereum[0], chain]) expect(new URL(url).origin, url).toBe(ICON_ORIGIN)
  })

  it('opens a credentialed connection for the <img> icons, which carry no crossorigin', () => {
    const html = renderToStaticMarkup(<AssetIcon assetId={5} symbol="DOT" />)
    expect(html).toMatch(new RegExp(`<img [^>]*src="${ICON_ORIGIN}/`))
    expect(html).not.toMatch(/crossorigin/i)
    expect(iconPreconnectLinks('Assets')).toEqual([`<link rel="preconnect" href="${ICON_ORIGIN}" data-route />`])
  })

  it('opens an anonymous connection on every page that samples icon colours over CORS', () => {
    // The colour sampler loads the same icons with crossOrigin = 'anonymous'.
    expect(src('utils/iconColor.ts')).toMatch(/img\.crossOrigin = 'anonymous'/)
    const cors = `<link rel="preconnect" href="${ICON_ORIGIN}" crossorigin data-route />`
    const sampling = readdirSync(new URL('../src/pages/', import.meta.url))
      .filter(file => file.endsWith('.tsx') && /from '\.\.\/(?:utils\/iconColor|hooks\/useRevenueHollarColor)'/.test(src(`pages/${file}`)))
      .map(file => file.slice(0, -4))
    expect(sampling).toContain('Omnipool')
    for (const page of sampling) expect(iconPreconnectLinks(page), page).toContain(cors)
  })

  it('names only page files the explorer has', () => {
    for (const page of Object.keys(ICON_PAGES)) expect(existsSync(new URL(`../src/pages/${page}.tsx`, import.meta.url)), page).toBe(true)
    expect(iconPreconnectLinks('Dashboard')).toEqual([])
    expect(iconPreconnectLinks(null)).toEqual([])
  })
})

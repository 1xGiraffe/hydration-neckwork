import { describe, expect, it } from 'vitest'
import { OG_DESIGN, ogImagePath, ogVersion } from '../src/routes/ogImage.ts'
import { pagePicture, renderHead, type PageMeta } from '../src/routes/seo.ts'
import { renderPreisHead } from '../src/routes/seoPreis.ts'
import { robotsTxt } from '../src/routes/sitemap.ts'

const NOW = new Date('2026-12-22T22:41:07Z'), LATER = new Date('2026-12-22T23:01:00Z'), NEXT = new Date('2026-12-23T00:00:01Z')
const meta = (over: Partial<PageMeta> = {}): PageMeta => ({ title: 'T', description: 'D', ...over })
const picture = (path: string, over: Partial<PageMeta> = {}, now = NOW, head = 18_000_000) => pagePicture(meta(over), path, now, head)

describe('the address of a page\'s preview picture', () => {
  it('moves when the picture should', () => {
    expect(ogVersion('day', NOW)).toBe(`${OG_DESIGN}.20261222`)
    expect(ogVersion('hour', NOW)).toBe(`${OG_DESIGN}.2026122222`)
    expect(ogVersion('fixed', NOW)).toBe(ogVersion('fixed', NEXT))
    expect(ogVersion('text', NOW, 'a')).not.toBe(ogVersion('text', NOW, 'b'))
    expect(ogVersion('text', NOW, 'a')).toBe(ogVersion('text', LATER, 'a'))
  })
  it('holds a page path as its own, and nothing a path could smuggle', () => {
    expect(ogImagePath('/', '1.f')).toBe('/og/index.png?v=1.f')
    expect(ogImagePath('/governance/tip/0xab@12', '1.f')).toBe('/og/governance/tip/0xab@12.png?v=1.f')
    expect(ogImagePath('/tag/a b?x="<', '1.f')).toBe('/og/tag/a%20b%3Fx%3D%22%3C.png?v=1.f')
  })
  it('is daily for a page with moving figures', () => {
    expect(picture('/account/13b')).toBe('/og/account/13b.png?v=2.20261222')
    expect(picture('/account/13b', {}, NEXT)).toBe('/og/account/13b.png?v=2.20261223')
  })
  it('is fixed for a settled row and hourly for a fresh one', () => {
    for (const path of ['/swap/17000000-e5', '/block/17000000', '/extrinsic/17000000-2']) expect(picture(path), path).toBe(picture(path, {}, NEXT))
    expect(picture('/swap/17999900-e5')).toContain('?v=2.2026122222')
    // An unknown head settles nothing.
    expect(picture('/swap/17000000-e5', {}, NOW, 0)).toContain('?v=2.2026122222')
    expect(picture(`/cross-chain/0x${'ab'.repeat(32)}`)).toContain('?v=2.2026122222')
  })
  it('stays hourly for what can still move: an order, a transfer on its way, a transaction by its hash', () => {
    const hourly = '?v=2.2026122222'
    for (const path of ['/intent/33166845660863838750555242516370', `/extrinsic/0x${'ab'.repeat(32)}`, '/cross-chain/17900000-e5', '/cross-chain-swap/17900000-e5']) expect(picture(path), path).toContain(hourly)
    // A Wormhole message's id opens with its chain's number, which is no block.
    expect(picture(`/cross-chain/73/${'0'.repeat(64)}/120`)).toContain(hourly)
    expect(picture('/cross-chain/17000000-e5')).toBe(picture('/cross-chain/17000000-e5', {}, NEXT))
    // One DCA trade settles; its schedule goes on.
    expect(picture('/dca/17000000-e5')).toBe(picture('/dca/17000000-e5', {}, NEXT))
    for (const path of ['/dca/37917', '/dca/17000000-5']) expect(picture(path), path).toContain('?v=2.20261222')
  })
  it('follows a forum page\'s own text', () => {
    const article = { publishedTime: '2026-12-01T00:00:00Z', modifiedTime: null }
    expect(picture('/discussions/42', { article })).not.toBe(picture('/discussions/42', { article, title: 'Hidden' }))
  })
  it('is its own for an asset\'s holders, whose canonical is the asset', () => {
    const holders = { canonicalPath: '/asset/5' }
    expect(picture('/holders/5', holders)).toContain('/og/holders/5.png')
    const head = renderHead(meta(holders), '/holders/5')
    expect(head).toContain('property="og:url" content="https://hydration-explorer.neckwork.net/holders/5"')
    expect(head).toMatch(/rel="canonical" href="[^"]+\/asset\/5"/)
  })
  it('is shared by two routes of one page, and the site\'s own for a page that names nothing', () => {
    expect(picture('/pool/5', { canonicalPath: '/omnipool' })).toContain('/og/omnipool.png')
    expect(picture('/account/zzz', { notFound: true })).toBe('/og-image.png')
  })
})

describe('the head of a shared page', () => {
  it('gives a chat its own words and picture, and the search result the long title', () => {
    const head = renderHead(meta({ title: 'Long title', share: { title: 'Short', description: 'Said "simply"' } }), '/hdx')
    expect(head).toContain('<title>Long title')
    expect(head).toContain('property="og:title" content="Short"')
    expect(head).toContain('name="twitter:title" content="Short"')
    expect(head).toContain('property="og:description" content="Said &quot;simply&quot;"')
    expect(head).toContain('<meta name="description" content="D"')
    const [og, x] = [/og:image" content="([^"]+)"/, /twitter:image" content="([^"]+)"/].map(re => re.exec(head)?.[1])
    expect(og).toMatch(/^https:\/\/[^/]+\/og\/hdx\.png\?v=/)
    expect(x).toBe(og)
  })
  it('gives every price chart the picture of its own interval', () => {
    const head = renderPreisHead({ title: 'HDX/USD', description: 'D', canonicalPath: '/0-10/1h', picturePath: '/0-10/4h' }, NOW)
    expect(head).toContain('/og/0-10/4h.png?v=2.2026122222')
    expect(head).toContain('name="twitter:image"')
    expect(renderPreisHead({ title: 'x', description: 'D', canonicalPath: '/', notFound: true }, NOW)).toContain('/og-image.png"')
  })
})

describe('robots.txt for X', () => {
  it('lets Twitterbot read every shared page and its picture, in plain ASCII', () => {
    const group = /User-agent: Twitterbot\n((?:.+\n)+)/.exec(robotsTxt())?.[1] ?? ''
    expect(group).toContain('Allow: /\n')
    expect(group).not.toMatch(/Disallow: \/(swap|block|account|og)/)
    expect([...robotsTxt()].every(c => c.charCodeAt(0) < 128)).toBe(true)
  })
})

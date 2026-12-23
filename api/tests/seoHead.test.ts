import { readFileSync } from 'node:fs'
import { cacheInstall, resetCacheForTests } from '../src/services/cache.ts'
import { accountDirectoryRankKey } from '../src/services/explorerService.ts'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { loadExplorerAssets, stopExplorerAssetsRefresh } from '../src/services/explorerAssets.ts'
import { setForumSnapshotForTest, type ForumPostMeta } from '../src/services/forumStore.ts'
import { ICON_ORIGIN } from '../src/routes/pagePreconnects.ts'
import { pageMeta, pagePicture, renderHead, renderPage, renderBody, pagePreloads, parseRouteChunks, renderPreloads, PUBLIC_URL, SECURITY_SECTIONS, UNBOUNDED_PREFIXES, ACTIVITY_PAGES, FIXED_PAGE_PATHS, __testing, setReferendumStatusesForTest } from '../src/routes/seo.ts'

// The real shell this rewrites, not a stand-in: what matters is that the regex
// finds the tags THIS file actually ships, so the test has to read it.
const shell = readFileSync(new URL('../../explorer-ui/index.html', import.meta.url), 'utf8')

const HOST = 'https://hydration-explorer.neckwork.net'

describe('pageMeta names the page', () => {
  it('describes a hub from fixed copy', () => {
    expect(pageMeta('/accounts').title).toBe('Hydration accounts: top holders by value')
    expect(pageMeta('/accounts').description).toMatch(/^Every account on Hydration/)
    expect(pageMeta('/accounts').crawlerExcluded).toBeUndefined()
  })

  it('treats a trailing slash as the same page', () => {
    expect(pageMeta('/accounts/')).toEqual(pageMeta('/accounts'))
  })

  it('names a block from its id alone, and marks the class crawlers are kept out of', () => {
    const meta = pageMeta('/block/14871261')
    expect(meta.title).toBe('Hydration block 14,871,261')
    expect(meta.share?.title).toBe('Block 14,871,261')
    expect(meta.crawlerExcluded).toBe(true)
  })

  it('marks every unbounded id space, and no entity page', () => {
    for (const path of ['/block/1', '/extrinsic/1-2', '/event/1-2', '/swap/1-2', '/transfer/1-2', '/dca/30104', '/intent/12345', '/liquidate/1-e2']) {
      expect(pageMeta(path).crawlerExcluded, path).toBe(true)
    }
    for (const path of ['/', '/accounts', '/asset/5', '/tag/kraken', '/referendum/opengov/411', '/account/0xabc']) {
      expect(pageMeta(path).crawlerExcluded, path).toBeUndefined()
    }
  })

  it('names an activity row by the product word, never by its capitalised slug', () => {
    // These shipped as "Dca 37917", "Dca 15027912-e35" and "Otc fill …" — a
    // schedule, an execution and a fill, all spelled as no one spells them.
    expect(pageMeta('/dca/37917').title).toBe('DCA schedule #37917')
    expect(pageMeta('/dca/37917').description).toMatch(/^DCA schedule #37917 on Hydration — .*execution/)
    expect(pageMeta('/dca/15027912-e35').title).toBe('DCA execution in block 15,027,912 · event 35')
    expect(pageMeta('/dca/15027912-e35').description).toContain('one execution of a DCA schedule')
    expect(pageMeta('/dca/15027912-35').title).toBe('DCA order in block 15,027,912 · extrinsic 35')
    expect(pageMeta('/dca/15027912-35').description).toContain('extrinsic 15027912-35')
    expect(pageMeta('/otc-fill/14940263-e14').title).toBe('OTC order filled in block 14,940,263 · event 14')
    expect(pageMeta('/otc-pull/1-e2').title).toBe('OTC order pulled in block 1 · event 2')
    expect(pageMeta('/intent-place/1-e2').title).toBe('Limit order placed in block 1 · event 2')
    expect(pageMeta('/intent-dca-trade/1-e2').title).toBe('DCA intent trade in block 1 · event 2')
    expect(pageMeta('/cross-chain/1-e2').title).toBe('Cross-chain transfer in block 1 · event 2')
    // The number the order's own page shows: the low 64 bits of its id.
    expect(pageMeta('/intent/33166845660863838750555242516370').title).toBe('ICE intent #20370')
    expect(pageMeta('/intent/1').description).toMatch(/limit order or DCA intent/)
  })

  it('names an extrinsic, an event and a transfer under way by where they are', () => {
    expect(pageMeta('/extrinsic/14871261-2').title).toBe('Extrinsic 2 in block 14,871,261')
    expect(pageMeta(`/extrinsic/0x${'ab'.repeat(32)}`).title).toBe('Extrinsic 0xabab…abab')
    expect(pageMeta('/event/14871261-7').title).toBe('Event 7 in block 14,871,261')
    expect(pageMeta(`/journey/73-${'0'.repeat(64)}-120`).title).toBe('Cross-chain transfer #120')
    expect(pageMeta(`/journey/0x${'cd'.repeat(32)}`).title).toBe('Cross-chain transfer 0xcdcd…cdcd')
  })

  it('has a product word for every activity slug, in the product’s own spelling', () => {
    // A slug added to UNBOUNDED_PREFIXES without an entry here would fall back
    // to the capitalised slug, which is how "Otc fill" shipped.
    const selfNamed = new Set(['block', 'extrinsic', 'event', 'dca', 'intent', 'journey'])
    for (const slug of UNBOUNDED_PREFIXES) {
      if (selfNamed.has(slug)) continue
      expect(ACTIVITY_PAGES[slug], slug).toBeDefined()
      const meta = pageMeta(`/${slug}/14940263-e14`)
      expect(meta.crawlerExcluded, slug).toBe(true)
      expect(meta.description, slug).toContain(`${ACTIVITY_PAGES[slug].label} 14940263-e14 on Hydration — `)
      // HOLLAR, OTC and DCA are written in capitals; the hub asset is H2O, never
      // its legacy name; an OTC cancellation is a pull.
      for (const text of [meta.title, meta.description]) {
        expect(text, slug).not.toMatch(/\bDca\b|\bOtc\b|\bIce\b|\bHollar\b|LRNA|OTC cancel/)
      }
    }
  })

  it('describes a cross-chain destination from the constant list, and calls an unknown one missing', () => {
    const zec = pageMeta('/asset/xc/zec')
    expect(zec.title).toBe('ZEC cross-chain swaps from Hydration')
    expect(zec.share?.title).toBe('Swap from Hydration into ZEC')
    expect(zec.notFound).toBeUndefined()
    // The chain is named only when the asset's name has not already said it.
    expect(zec.description).toMatch(/^Zcash \(ZEC\) — /)
    expect(pageMeta('/asset/xc/near').description).toMatch(/^Wrapped NEAR \(wNEAR\) on NEAR — /)
    expect(zec.facts).toContainEqual(['Chain', 'Zcash'])
    expect(zec.canonicalPath).toBeUndefined()
    // An alias (the symbol) is the same page; its canonical is the platform key.
    expect(pageMeta('/asset/xc/ZEC').canonicalPath).toBe('/asset/xc/zec')
    // The list is a constant, so absence from it is known, not "not loaded yet".
    expect(pageMeta('/asset/xc/doge').notFound).toBe(true)
  })

  it('describes the asset hubs in a length a search result shows whole', () => {
    for (const path of ['/assets', '/omnipool', '/liquidity', '/hdx', '/hollar', '/juicer', '/bil', '/oracles', '/hollar-bonds', '/hdx-bonds']) {
      const { description } = pageMeta(path)
      expect(description.length, path).toBeGreaterThanOrEqual(80)
      expect(description.length, path).toBeLessThanOrEqual(160)
    }
  })

  it('gives the site\u2019s own pages and the security sections a specific title and a description a chat shows whole', () => {
    __testing.setVolumeSnapshot(null)
    const sections = Object.keys(SECURITY_SECTIONS).map(s => `/security/${s}`)
    const paths = ['/', '/volume', '/revenue', '/revenue/users', '/revenue/protocol', '/security', ...sections, '/mcp', '/notifications', '/api-tokens']
    for (const path of paths) {
      const { title, description } = pageMeta(path)
      expect(title.length, path).toBeLessThanOrEqual(60)
      expect(description.length, path).toBeGreaterThanOrEqual(80)
      expect(description.length, path).toBeLessThanOrEqual(160)
    }
    expect(new Set(paths.map(p => pageMeta(p).description)).size).toBe(paths.length)
    expect(pageMeta('/security/wormhole').title).toBe('Wormhole \u00b7 Hydration security')
  })

  it('names a pool by its share token, and says nothing about one an unloaded registry lacks', () => {
    // A v3 pool is addressed by its contract address — no registry entry, generic copy.
    expect(pageMeta(`/pool/0x${'ab'.repeat(20)}`).title).toBe('Pool')
    expect(pageMeta(`/pool/0x${'ab'.repeat(20)}`).notFound).toBeUndefined()
    // The registry is empty in a unit test: not a verdict on any id.
    expect(pageMeta('/pool/999999').notFound).toBeUndefined()
    expect(pageMeta('/pool/999999').title).toBe('Hydration Explorer')
  })

  it('refuses to name a page whose id names nothing, and keeps it out of the index', () => {
    // Before this, the head asserted a page existed for any string in these
    // shapes — "notanaddress · Hydration Explorer" for a malformed address, and
    // a confident title for a referendum index far past the last real one. Both
    // are soft 404s, which Google counts against the whole site.
    for (const path of ['/list/not-a-public-list', '/account/notanaddress', '/somewhere']) {
      const meta = pageMeta(path)
      expect(meta.notFound, path).toBe(true)
      expect(meta.title, path).toBe('Hydration Explorer')
    }
  })

  it('claims absence only where absence is KNOWN, never where the lookup was unavailable', () => {
    // The asset registry is empty in a unit test. "Not in an empty registry" is
    // not evidence of anything, so an asset id must NOT be called missing here —
    // an unloaded registry would otherwise noindex every asset page on the site.
    expect(pageMeta('/asset/999999').notFound).toBeUndefined()
    // Same for a referendum with no titles loaded: there is no highest index to
    // compare against, so nothing can be called out of range.
    expect(pageMeta('/referendum/opengov/999999').notFound).toBeUndefined()
    // ...and for a tag with no tag index loaded.
    expect(pageMeta('/tag/does-not-exist').notFound).toBeUndefined()
  })

  it('reads an asset out of the registry, and says nothing about an unknown id', () => {
    // Asset 0 is HDX in every deployment; the registry is loaded at boot, and an
    // unloaded registry must degrade to the generic shell rather than invent.
    const known = pageMeta('/asset/0')
    const unknown = pageMeta('/asset/999999')
    expect(unknown.title).toBe('Hydration Explorer')
    expect(known.title === 'Hydration Explorer' || known.title.includes('—')).toBe(true)
  })

  it('builds a breadcrumb trail that stops before the page itself', () => {
    expect(pageMeta('/block/1').crumbs).toEqual([['Home', '/'], ['Blocks', '/blocks']])
    expect(pageMeta('/referendum/opengov/411').crumbs).toEqual([['Home', '/'], ['Governance', '/governance']])
    expect(pageMeta('/').crumbs).toEqual([])
  })
})

describe('fixed pages', () => {
  // The page-URL locations nginx sends to this renderer, read from the shipped config.
  const nginx = readFileSync(new URL('../../explorer-ui/nginx.conf', import.meta.url), 'utf8')
  const routed = [...nginx.matchAll(/location (=|~) (\S+) \{\s*include \/etc\/nginx\/seo_page\.conf;/g)]
    .map(([, kind, pattern]) => (path: string) => kind === '=' ? path === pattern : new RegExp(pattern).test(path))

  // An exact-match location outranks every regex, whatever it does.
  const exact = new Map([...nginx.matchAll(/location = (\S+) \{([^}]*)\}/g)].map(([, path, body]) => [path, body.includes('seo_page.conf')]))

  it('is routed by nginx for every path it describes', () => {
    // /volume had its copy here and was still served the bare shell, and so was
    // /assets, whose exact-match location (the bundle-directory guard) outranked
    // the hub regex.
    for (const path of FIXED_PAGE_PATHS) {
      expect(exact.has(path) ? exact.get(path) : routed.some(m => m(path)), path).toBe(true)
    }
  })

  it('keeps the session-only pages out of the index with a tag a crawler can read', () => {
    for (const path of ['/notifications', '/api-tokens']) {
      const meta = pageMeta(path)
      expect(meta.sessionOnly, path).toBe(true)
      expect(renderHead(meta, path), path).toContain('<meta name="robots" content="noindex" />')
    }
    expect(renderHead(pageMeta('/volume'), '/volume')).not.toContain('name="robots"')
  })

  it('states /volume\u2019s figures once its snapshot is resident, and its fixed copy before', () => {
    __testing.setVolumeSnapshot(null)
    expect(pageMeta('/volume')).toMatchObject({ title: 'Hydration trading volume by venue, pool and asset', crumbs: [['Home', '/']] })
    expect(pageMeta('/volume').facts).toBeUndefined()
    __testing.setVolumeSnapshot({
      asOf: '2026-10-02T08:00:00.000Z', d1: 2_576_474, d7: 17_300_000, d30: 60_120_000, trades1: 24_310,
      topPools: [['HUSDT', 7_749_476], ['Omnipool', 4_172_496]], topAssets: [['HOLLAR', 17_384_166]],
    })
    const meta = pageMeta('/volume')
    expect(meta.description).toBe('Trading volume on Hydration: $2.58M routed in the last 24 hours, $17.3M over 7 days and $60.1M over 30 days, by venue, pool and asset.')
    expect(meta.facts).toEqual([
      ['Routed volume · 24H', '$2.58M'], ['Routed volume · 7D', '$17.3M'], ['Routed volume · 30D', '$60.1M'],
      ['Trades · 24H', '24,310'], ['Top pools · 7D', 'HUSDT $7.75M, Omnipool $4.17M'], ['Top assets · 7D', 'HOLLAR $17.4M'],
      ['Through', '2026-10-02 08:00 UTC'],
    ])
    expect(renderBody(meta)).toContain('<dt>Routed volume · 24H</dt><dd>$2.58M</dd>')
    __testing.setVolumeSnapshot(null)
  })
})

describe('renderHead', () => {
  const meta = { title: 'Kraken', description: 'Seven tagged accounts.', crumbs: [['Home', '/'], ['Tags', '/tags']] as [string, string][] }

  it('suffixes the site name once, and never onto a title that already opens with it', () => {
    expect(renderHead(meta, '/tag/kraken')).toContain('<title>Kraken · Hydration Explorer</title>')
    expect(renderHead({ title: 'Hydration Explorer', description: 'x' }, '/')).toContain('<title>Hydration Explorer</title>')
    expect(renderHead({ title: 'Hydration Explorer — blocks', description: 'x' }, '/')).toContain('<title>Hydration Explorer — blocks</title>')
  })

  it('points the canonical at the bare path on the public host', () => {
    expect(renderHead(meta, '/tag/kraken')).toContain(`<link rel="canonical" href="${HOST}/tag/kraken" />`)
  })

  it('never marks a robots.txt-closed page noindex — the two must not both claim it', () => {
    // A disallowed URL is never fetched, so a noindex on it could not be read;
    // emitting both is the one combination Google tells you not to ship.
    expect(renderHead(meta, '/tag/kraken')).not.toContain('name="robots"')
    expect(renderHead({ ...meta, crawlerExcluded: true }, '/block/1')).not.toContain('name="robots"')
  })

  it('marks a page whose id names nothing noindex, which IS reachable and so can read it', () => {
    expect(renderHead({ ...meta, notFound: true }, '/asset/999999')).toContain('<meta name="robots" content="noindex" />')
  })

  it('claims the site identity on the home page only', () => {
    const home = renderHead({ title: 'Hydration Explorer', description: 'x' }, '/')
    expect(home).toContain('"@type":"WebSite"')
    expect(home).toContain('"@type":"Organization"')
    // Deliberately absent: the sitelinks search box it drove was retired in 2024.
    expect(home).not.toContain('SearchAction')
    expect(renderHead(meta, '/tag/kraken')).not.toContain('"@type":"WebSite"')
  })

  it('escapes page data, including into attributes', () => {
    // A tag name is written by a user and lands inside a content="…" attribute.
    const hostile = { title: '"><script>alert(1)</script>', description: "Bobby's <b>tag</b> & co" }
    const html = renderHead(hostile, '/tag/x')
    expect(html).not.toContain('<script>alert(1)')
    expect(html).toContain('&quot;&gt;&lt;script&gt;')
    expect(html).toContain('&amp; co')
    expect(html).toContain('&#39;s')
  })

  it('emits a BreadcrumbList ending at the page, escaped so it cannot close its own script', () => {
    const html = renderHead({ ...meta, title: '</script><img>' }, '/tag/x')
    const json = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)
    expect(json).not.toBeNull()
    expect(html).not.toContain('</script><img>')
    const data = JSON.parse(json![1].replace(/\\u003c/g, '<'))
    expect(data['@type']).toBe('BreadcrumbList')
    expect(data.itemListElement).toHaveLength(3)
    expect(data.itemListElement[2]).toMatchObject({ position: 3, item: `${HOST}/tag/x` })
  })
})

describe('the Revenue overview and its two subpages', () => {
  it('names each page by its metric, under the overview in the trail', () => {
    expect(pageMeta('/revenue')).toMatchObject({ title: 'Hydration revenue: what users and the protocol earn', crumbs: [['Home', '/']] })
    expect(pageMeta('/revenue').description).toMatch(/User Revenue.*Protocol Revenue/)
    expect(pageMeta('/revenue/users')).toMatchObject({ title: 'User Revenue: what people earn on Hydration', crumbs: [['Home', '/'], ['Revenue', '/revenue']] })
    expect(pageMeta('/revenue/users').description).toMatch(/net/)
    expect(pageMeta('/revenue/protocol')).toMatchObject({ title: 'Protocol Revenue: what Hydration earns, by source', crumbs: [['Home', '/'], ['Revenue', '/revenue']] })
  })

  // What a hard navigation (a crawler, a chat preview, a reload) is served:
  // the real shell with THIS page's head, not the overview's or the generic one.
  it('serves each subpage its own title and description on a hard navigation', () => {
    for (const path of ['/revenue/users', '/revenue/protocol']) {
      const meta = pageMeta(path)
      const html = renderPage(shell, path)
      expect(html.match(/<title>[^<]*<\/title>/g), path).toEqual([`<title>${meta.title}</title>`])
      expect(html, path).toContain(`<meta name="description" content="${meta.description.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}" />`)
      expect(html, path).toContain(`<link rel="canonical" href="${PUBLIC_URL}${path}" />`)
    }
  })
})

describe('renderPage rewrites the shell rather than appending to it', () => {
  const out = renderPage(shell, '/block/14871261')

  it('leaves exactly one of each tag a crawler reads', () => {
    for (const [label, re] of [
      ['title', /<title>/g],
      ['og:title', /property="og:title"/g],
      ['og:description', /property="og:description"/g],
      ['description', /name="description"/g],
      ['twitter:title', /name="twitter:title"/g],
      ['canonical', /rel="canonical"/g],
    ] as const) {
      expect(out.match(re)?.length ?? 0, label).toBe(1)
    }
  })

  it('drops the shell’s generic copy for the page’s own', () => {
    expect(shell).toContain('Explore Hydration: accounts, assets, pools, governance and cross-chain activity, block by block.')
    expect(out).not.toContain('Explore Hydration: accounts, assets, pools, governance and cross-chain activity, block by block.')
    expect(out).toContain('<title>Hydration block 14,871,261</title>')
  })

  it('keeps everything else in the shell — the bundle, the icons, the theme script', () => {
    expect(out).toContain('/src/main.tsx') // dev shell; the built one carries the hashed bundle
    expect(out).toContain('rel="manifest"')
    expect(out).toContain('apple-touch-icon')
    expect(out).toContain('GazpachoMedium-latin.woff2')
    expect(out).toContain("localStorage.getItem('explorer-theme')")
    // The app's mount point, now holding the server-rendered page the app replaces.
    expect(out).toContain('<div id="root"><div class="ssr">')
  })

  it('closes the head it opened', () => {
    expect(out.match(/<\/head>/g)).toHaveLength(1)
    expect(out.indexOf('rel="canonical"')).toBeLessThan(out.indexOf('</head>'))
  })

  it('works for a path the allowlist let through but nothing identifies', () => {
    const generic = renderPage(shell, '/somewhere')
    expect(generic).toContain('<title>Hydration Explorer</title>')
    expect(generic.match(/<title>/g)).toHaveLength(1)
  })
})

// Compose passes EXPLORER_PUBLIC_URL through as an empty string when it is not
// set, and `??` treats that as a value — which shipped relative <loc> elements
// in the sitemap and a relative og:url, both invalid.
describe('the canonical origin survives an unset environment', () => {
  it('is absolute', () => {
    expect(PUBLIC_URL).toMatch(/^https:\/\/[^/]+$/)
    expect(PUBLIC_URL).not.toMatch(/\/$/)
  })

  it('puts an absolute URL in every place that requires one', () => {
    const html = renderHead({ title: 'Accounts', description: 'x' }, '/accounts')
    for (const attr of [/<link rel="canonical" href="([^"]+)"/, /property="og:url" content="([^"]+)"/, /property="og:image" content="([^"]+)"/]) {
      expect(attr.exec(html)?.[1], String(attr)).toMatch(/^https:\/\//)
    }
  })
})

// An account answers to several strings that share no prefix — the Polkadot
// SS58, the Hydration SS58, the 32-byte account id, an H160 where there is one.
// Only the first ever appeared anywhere, so pasting either of the others into a
// search engine matched nothing.
// Any well-formed address is a URL, so the account pages are an unbounded space.
// An address the chain never showed is an empty page and is kept out of the
// index; one the directory knows, or that is someone, stays in it.
describe('an address the chain has never shown is not indexed', () => {
  const KNOWN = '0xa32d0f5749bd74dcddfed48e959f42529f8365c5bf321378d7d5209342f1eca1'
  const NEVER = `0x${'12'.repeat(32)}`
  afterEach(() => resetCacheForTests())

  it('noindexes an unknown address only once the directory ranking is in hand', () => {
    // No ranking cached: nothing is known, so nothing is marked.
    expect(pageMeta(`/account/${NEVER}`).thin).toBeUndefined()
    cacheInstall(accountDirectoryRankKey('value'), [KNOWN], 60_000)
    const never = pageMeta(`/account/${NEVER}`)
    expect(never.thin).toBe(true)
    expect(renderHead(never, `/account/${NEVER}`)).toContain('<meta name="robots" content="noindex" />')
    const known = pageMeta(`/account/${KNOWN}`)
    expect(known.thin).toBeUndefined()
    expect(renderHead(known, `/account/${KNOWN}`)).not.toContain('name="robots"')
  })
})

describe('every form of an address is stated, not just the one the page shows', () => {
  // A real substrate account: 32-byte id, and the two SS58 encodings of it.
  const ACCOUNT_ID = '0xa32d0f5749bd74dcddfed48e959f42529f8365c5bf321378d7d5209342f1eca1'
  const POLKADOT = '14gxC4rWay5HmsPuZtFtbapekZvnpcZ1ZZjKHafK3Z7H1ebc'

  it('keeps the short address in the title, and the full one where it is matched', () => {
    // Every explorer titles an account page with the truncated address, and the
    // client sets the same string on hydration, so the two never disagree. What
    // a search engine matches on is the URL, the description and the body.
    const meta = pageMeta(`/account/${POLKADOT}`)
    expect(meta.title).toBe('Hydration account 14gxC4…1ebc')
    expect(meta.description).toContain(POLKADOT)
  })

  it('gives a chat the name the page shows: the emoji’s, for an account without one', () => {
    const meta = pageMeta(`/account/${POLKADOT}`)
    expect(meta.share!.title).toMatch(/^[A-Z][A-Za-z -]+ · 14gxC4…1ebc$/)
    expect(meta.share!.title).not.toContain('Hydration')
    const head = renderHead(meta, `/account/${POLKADOT}`)
    expect(head).toContain(`<meta property="og:title" content="${meta.share!.title}" />`)
    expect(head).toContain('<title>Hydration account 14gxC4…1ebc</title>')
  })

  it('points every form of the address at the one canonical URL the sitemap lists', () => {
    const hydration = (pageMeta(`/account/${POLKADOT}`).facts ?? []).find(([label]) => label === 'Hydration (SS58)')?.[1]
    expect(hydration).toBeTruthy()
    for (const form of [POLKADOT, ACCOUNT_ID, hydration!]) {
      const meta = pageMeta(`/account/${form}`)
      expect(meta.canonicalPath, form).toBe(`/account/${POLKADOT}`)
      expect(renderHead(meta, `/account/${form}`)).toContain(`<link rel="canonical" href="${HOST}/account/${POLKADOT}" />`)
    }
  })

  it('canonicalises the other entities that answer at more than one spelling', () => {
    expect(pageMeta('/referendum/opengov/0433').canonicalPath).toBe('/referendum/opengov/433')
    expect(pageMeta('/referendum/opengov/433').canonicalPath).toBeUndefined()
    expect(pageMeta('/pool/0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD').canonicalPath).toBe('/pool/0xabcdefabcdefabcdefabcdefabcdefabcdefabcd')
    expect(pageMeta('/oracle/0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD').canonicalPath).toBe('/oracle/0xabcdefabcdefabcdefabcdefabcdefabcdefabcd')
  })

  it('lists the other encodings as facts', () => {
    const labels = (pageMeta(`/account/${POLKADOT}`).facts ?? []).map(([label]) => label)
    expect(labels).toContain('Polkadot (SS58)')
    expect(labels).toContain('Hydration (SS58)')
    expect(labels).toContain('Account ID')
  })

  it('states each one exactly once, and never the same string twice', () => {
    const values = (pageMeta(`/account/${POLKADOT}`).facts ?? []).map(([, value]) => value)
    expect(new Set(values).size).toBe(values.length)
    expect(values).toContain(ACCOUNT_ID)
    expect(values).toContain(POLKADOT)
  })

  it('renders them inside #root, where a client that does not run scripts reads them', () => {
    const html = renderPage(shell, `/account/${POLKADOT}`)
    // Inside #root, which createRoot clears on its first commit — not in a
    // <noscript> that a reader with scripts never sees and a crawler weighs less.
    expect(html).not.toContain('<noscript>')
    const root = /<div id="root">([\s\S]*?)<\/div>\s*<script/.exec(html)
    expect(root).not.toBeNull()
    expect(root![1]).toContain(ACCOUNT_ID)
    expect(root![1]).toContain(POLKADOT)
    expect(root![1]).toContain('<h1 class="page-title">Hydration account 14gxC4…1ebc</h1>')
  })

  it('escapes a fact, which can carry a user-written name', () => {
    expect(renderBody({ title: 't', description: 'd', facts: [['Name', '<script>x</script>']] })).not.toContain('<script>')
  })

  it('states no facts for a page with nothing to state', () => {
    expect(renderPage(shell, '/blocks')).not.toContain('ssr-facts')
  })
})

describe('the server-rendered body', () => {
  const post = (p: Partial<ForumPostMeta> & { postId: string }): ForumPostMeta => ({
    kind: 'discussion', title: 't', excerpt: '', bodyFormat: 'markdown', bodyLength: 1, tldr: '', labels: [], linked: [],
    authorAccountId: '', authorLegacyName: '', authority: 'native', source: '', sourceId: '', sourceCid: '',
    sourceRemoved: false, bannerCid: '', pollJson: '', revision: 0, hidden: false, hiddenReason: '', deleted: false, locked: false, moderated: false,
    createdAt: 0, editedAt: null, lastActivityAt: 0, updatedAt: 0, ...p,
  })
  // #root's children as the page ships them: the app's entry script follows #root.
  const rootOf = (html: string): string => /<div id="root">([\s\S]*?)<\/div>\s*<script/.exec(html)?.[1] ?? ''
  afterEach(() => setForumSnapshotForTest(null))

  it('gives every page a heading, its description and crawlable links to the hubs', () => {
    for (const path of ['/', '/assets', '/hdx', '/blocks', '/governance', `/account/14gxC4rWay5HmsPuZtFtbapekZvnpcZ1ZZjKHafK3Z7H1ebc`]) {
      const root = rootOf(renderPage(shell, path))
      expect(root, path).toMatch(/<h1 class="page-title">[^<]+<\/h1>/)
      expect(root, path).toContain(`<p class="ssr-lede">`)
      for (const hub of ['/assets', '/liquidity', '/governance', '/discussions', '/hdx', '/hollar', '/revenue', '/security']) {
        expect(root, `${path} → ${hub}`).toContain(`<a href="${hub}">`)
      }
    }
  })

  it('replaces the shell\'s empty #root rather than adding a second one beside it', () => {
    const html = renderPage(shell, '/assets')
    expect(html.match(/<div id="root">/g)).toHaveLength(1)
    expect(html).not.toContain('<div id="root"></div>')
    expect(rootOf(html).startsWith('<div class="ssr">')).toBe(true)
  })

  it('links the newest referenda and discussions from memory, escaped, and drops a hidden one at once', () => {
    setForumSnapshotForTest({
      posts: new Map([
        ['opengov:433', post({ postId: 'opengov:433', kind: 'opengov', title: 'Convert <b>WBTC</b>' })],
        ['opengov:432', post({ postId: 'opengov:432', kind: 'opengov', title: 'Referendum #432' })],
        ['7', post({ postId: '7', title: 'Fees "&" <script>x</script>', createdAt: 2 })],
        ['8', post({ postId: '8', title: 'Hidden one', hidden: true, createdAt: 3 })],
      ]),
    })
    const root = rootOf(renderPage(shell, '/'))
    expect(root).toContain('<a href="/referendum/opengov/433">#433 Convert &lt;b&gt;WBTC&lt;/b&gt;</a>')
    // A placeholder title says nothing the index does not.
    expect(root).toContain('<a href="/referendum/opengov/432">OpenGov referendum #432</a>')
    expect(root).toContain('<a href="/discussions/7">Fees &quot;&amp;&quot; &lt;script&gt;x&lt;/script&gt;</a>')
    expect(root).not.toContain('<script>x')
    expect(root).not.toContain('Hidden one')
  })

  it('states a referendum\'s and a discussion\'s opening paragraphs as escaped text', () => {
    setForumSnapshotForTest({
      posts: new Map([
        ['opengov:433', post({ postId: 'opengov:433', kind: 'opengov', title: 'Convert', excerpt: 'Swap it', bodyText: 'Swap the <img src=x onerror=alert(1)> WBTC.\n\nThen hold tBTC.' })],
        ['9', post({ postId: '9', title: 'Plan', bodyText: 'One.\n\nTwo & three.' })],
        ['10', post({ postId: '10', title: 'Gone', hidden: true, bodyText: 'secret text' })],
      ]),
    })
    const ref = rootOf(renderPage(shell, '/referendum/opengov/433'))
    expect(ref).toContain('<div class="ssr-text"><p>Swap the &lt;img src=x onerror=alert(1)&gt; WBTC.</p><p>Then hold tBTC.</p></div>')
    expect(rootOf(renderPage(shell, '/discussions/9'))).toContain('<p>One.</p><p>Two &amp; three.</p>')
    expect(renderPage(shell, '/discussions/10')).not.toContain('secret text')
  })

  it('says plainly that a missing page is missing, with the hubs to go on to', () => {
    const root = rootOf(renderPage(shell, '/foo/bar'))
    expect(root).toContain('<h1 class="page-title">Page not found</h1>')
    expect(root).not.toContain('ssr-facts')
    expect(root).toContain('<a href="/assets">')
  })
})

describe('titles for what people search', () => {
  it('names a referendum, an asset and HDX the way a search for them reads', () => {
    setReferendumStatusesForTest(null)
    expect(pageMeta('/referendum/opengov/433').title).toMatch(/^Hydration referendum #433/)
    expect(renderHead(pageMeta('/hdx'), '/hdx')).toContain('<title>HDX price, supply and staking · Hydration Explorer</title>')
    // A title that already names Hydration carries no second "Hydration" suffix.
    expect(renderHead(pageMeta('/referendum/democracy/12'), '/referendum/democracy/12')).toContain('<title>Hydration Democracy referendum #12</title>')
  })
})

describe('asset head without a registry name', () => {
  // aPRIME (1043) carries a symbol and no name; its page title read "aPRIME — null".
  beforeEach(async () => {
    const rows = [{ asset_id: 77777, symbol: 'XYZ', name: '', decimals: 6, parachain_id: null, origin_ecosystem: null, origin_chain_id: null, origin_asset_id: null }]
    await loadExplorerAssets({ query: vi.fn(async () => ({ json: async () => rows })) } as unknown as Parameters<typeof loadExplorerAssets>[0])
  })
  afterEach(() => stopExplorerAssetsRefresh())

  it('lets the symbol stand alone instead of printing null', () => {
    const meta = pageMeta('/asset/77777')
    expect(meta.title).toBe('XYZ price, liquidity and holders on Hydration')
    expect(meta.heading).toBe('XYZ')
    expect(meta.description).toMatch(/^XYZ on Hydration: /)
    expect(pageMeta('/holders/77777').description).toBe('Who holds XYZ on Hydration, largest first, with each one’s balance, its value and its share of the total.')
    expect(pageMeta('/holders/77777').share?.title).toBe('XYZ holders')
  })
})

describe('governance forum pages', () => {
  const meta = (p: Partial<ForumPostMeta> & { postId: string }): ForumPostMeta => ({
    kind: 'discussion', title: 't', excerpt: '', bodyFormat: 'markdown', bodyLength: 1, tldr: '', labels: [], linked: [],
    authorAccountId: '', authorLegacyName: '', authority: 'subsquare', source: 'subsquare', sourceId: 'x', sourceCid: '',
    sourceRemoved: false, bannerCid: '', pollJson: '', revision: 0, hidden: false, hiddenReason: '', deleted: false, locked: false, moderated: false,
    createdAt: 0, editedAt: null, lastActivityAt: 0, updatedAt: 0, ...p,
  })
  afterEach(() => setForumSnapshotForTest(null))

  it('titles a discussion from the forum store and escapes its hostile text', () => {
    setForumSnapshotForTest({
      posts: new Map([
        ['s5', meta({ postId: 's5', title: 'Fund "x"<b>', excerpt: 'A plan' })],
        ['s6', meta({ postId: 's6', title: 'Test"><img src=x>', hidden: true, hiddenReason: 'imported-hidden' })],
        ['council:7', meta({ postId: 'council:7', kind: 'council', title: 'Close the motion' })],
        ['tc:12', meta({ postId: 'tc:12', kind: 'tc', title: 'Fast-track $& the fix $\'' })],
      ]),
    })
    const visible = pageMeta('/discussions/s5')
    expect(visible.title).toBe('Fund "x"<b>')
    expect(visible.crumbs).toEqual([['Home', '/'], ['Governance', '/governance'], ['Discussions', '/discussions']])
    expect(renderHead(visible, '/discussions/s5')).not.toContain('<b>')
    // A hidden post: none of its text reaches the head, and it is kept out of the index.
    const hidden = pageMeta('/discussions/s6')
    expect(JSON.stringify(hidden)).not.toContain('img')
    expect(hidden.notFound).toBe(true)
    expect(pageMeta('/discussions/s999').notFound).toBe(true)
    expect(pageMeta('/governance/motion/council/7').title).toBe('Close the motion')
    // A TC motion by its index, and the two index-less early ones by hash@block.
    expect(pageMeta('/governance/motion/tc/425').notFound).toBe(true)
    expect(pageMeta(`/governance/motion/tc/0x${'a'.repeat(64)}@1839287`).notFound).toBe(true)
    expect(pageMeta('/governance/motion/tc/12x').crumbs).toEqual([['Home', '/'], ['Governance', '/governance']])
    expect(pageMeta('/governance/motion/council/x').notFound).toBe(true)
  })

  // An archive record with no text of its own is the page template alone (its
  // title the archive's placeholder): noindexed. One with text is a real page.
  it('keeps an archive record with no text out of the index, and one with text in it', () => {
    setForumSnapshotForTest({ posts: new Map([
      ['tc:462', meta({ postId: 'tc:462', kind: 'tc', title: 'Tech. Comm. motion 462', bodyLength: 0 })],
      ['tc:12', meta({ postId: 'tc:12', kind: 'tc', title: 'Fast-track the fix', bodyText: 'Fast-tracks referendum 9.' })],
      ['s9', meta({ postId: 's9', title: 'A discussion' })],
    ]) })
    const empty = pageMeta('/governance/motion/tc/462')
    expect(empty.thin).toBe(true)
    expect(empty.title).toBe('Technical committee motion #462')
    expect(renderHead(empty, '/governance/motion/tc/462')).toContain('<meta name="robots" content="noindex" />')
    expect(pageMeta('/governance/motion/tc/12').thin).toBeUndefined()
    // Only the archive is judged so: a discussion's page is its thread.
    expect(pageMeta('/discussions/s9').thin).toBeUndefined()
  })

  it('routes a TC motion by its index and keeps `$` patterns in a title literal', () => {
    setForumSnapshotForTest({ posts: new Map([['tc:12', meta({ postId: 'tc:12', kind: 'tc', title: 'Fast-track $& the fix' })]]) })
    expect(pageMeta('/governance/motion/tc/12').title).toBe('Fast-track $& the fix')
    const html = renderPage('<html><head><title>x</title></head><body><div id="root"></div></body></html>', '/governance/motion/tc/12')
    expect(html).toContain('<title>Fast-track $&amp; the fix · Hydration Explorer</title>')
    expect(html.match(/<\/head>/g)).toHaveLength(1)
  })

  it('cards a discussion as an article with its dates, and a referendum with its verdict', () => {
    setForumSnapshotForTest({
      posts: new Map([['s8', meta({ postId: 's8', title: 'Dated', excerpt: 'Body', createdAt: Date.parse('2026-03-01T10:00:00Z'), editedAt: Date.parse('2026-03-02T10:00:00Z') })]]),
    })
    const head = renderHead(pageMeta('/discussions/s8'), '/discussions/s8')
    expect(head).toContain('<meta property="og:type" content="article" />')
    expect(head).toContain('<meta property="article:published_time" content="2026-03-01T10:00:00.000Z" />')
    expect(head).toContain('<meta property="article:modified_time" content="2026-03-02T10:00:00.000Z" />')
    // A rendered page carries each managed tag once, article dates included.
    const page = renderPage(renderPage(shell, '/discussions/s8'), '/discussions/s8')
    expect(page.match(/article:published_time/g)).toHaveLength(1)
    expect(page.match(/property="og:type"/g)).toHaveLength(1)

    setReferendumStatusesForTest(new Map([['opengov:411', 'confirming']]))
    try {
      const ref = pageMeta('/referendum/opengov/411')
      expect(ref.description.startsWith('Confirming. ')).toBe(true)
      expect(ref.facts).toContainEqual(['Status', 'confirming'])
      expect(renderHead(ref, '/referendum/opengov/411')).toContain('content="website"')
      // The page's word for a passed one, and a picture whose address moves with the status and by the day.
      const now = new Date('2026-12-22T10:00:00Z'), picture = pagePicture(ref, '/referendum/opengov/411', now)
      expect(pagePicture(ref, '/referendum/opengov/411', new Date('2026-12-23T10:00:00Z'))).not.toBe(picture)
      setReferendumStatusesForTest(new Map([['opengov:411', 'executed']]))
      const passed = pageMeta('/referendum/opengov/411')
      expect(passed.description.startsWith('Approved. ')).toBe(true)
      expect(pagePicture(passed, '/referendum/opengov/411', now)).not.toBe(picture)
    } finally {
      setReferendumStatusesForTest(null)
    }
  })

  it('moves a post\'s picture when its title changes and gives a hidden one the site\'s', () => {
    const now = new Date('2026-12-22T10:00:00Z')
    const picture = (p: Partial<ForumPostMeta>) => {
      setForumSnapshotForTest({ posts: new Map([['s8', meta({ postId: 's8', title: 'First', ...p })]]) })
      return pagePicture(pageMeta('/discussions/s8'), '/discussions/s8', now)
    }
    const first = picture({})
    expect(first).toMatch(/^\/og\/discussions\/s8\.png\?v=\d+\.20261222-[0-9a-f]{8}$/)
    expect(picture({})).toBe(first)
    expect(picture({ title: 'Second' })).not.toBe(first)
    expect(picture({ hidden: true })).toBe('/og-image.png')
    expect(picture({ deleted: true })).toBe('/og-image.png')
  })

  it('knows a referendum the chain has before the forum describes it, and names it shortly in a chat', () => {
    setForumSnapshotForTest({ posts: new Map([['opengov:433', meta({ postId: 'opengov:433', kind: 'opengov', title: 'Convert WBTC' })]]) })
    setReferendumStatusesForTest(new Map([['opengov:434', 'submitted']]))
    try {
      expect(pageMeta('/referendum/opengov/433').share?.title).toBe('Referendum #433: Convert WBTC')
      expect(pageMeta('/referendum/opengov/434').notFound).toBeUndefined()
      expect(pageMeta('/referendum/opengov/434').share?.title).toBe('Referendum #434')
      expect(pageMeta('/referendum/opengov/435').notFound).toBe(true)
    } finally {
      setReferendumStatusesForTest(null)
    }
  })

  it('describes a discussion as a DiscussionForumPosting and a referendum as an Article, escaped', () => {
    setForumSnapshotForTest({
      posts: new Map([
        ['s8', meta({ postId: 's8', title: 'Fees </script><b>', excerpt: 'Lower them', authorLegacyName: 'alice', createdAt: Date.parse('2026-03-01T10:00:00Z') })],
        ['opengov:433', meta({ postId: 'opengov:433', kind: 'opengov', title: 'Convert WBTC', excerpt: 'Swap it', createdAt: Date.parse('2026-03-02T10:00:00Z') })],
      ]),
    })
    const ld = (head: string) => [...head.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1]))
    const discussionHead = renderHead(pageMeta('/discussions/s8'), '/discussions/s8')
    expect(discussionHead).not.toContain('</script><b>')
    const posting = ld(discussionHead).find(d => d['@type'] === 'DiscussionForumPosting')
    expect(posting).toMatchObject({ '@context': 'https://schema.org', headline: 'Fees </script><b>', author: { '@type': 'Person', name: 'alice' }, datePublished: '2026-03-01T10:00:00.000Z', text: 'Lower them' })
    expect(posting.interactionStatistic.userInteractionCount).toBe(0)
    const article = ld(renderHead(pageMeta('/referendum/opengov/433'), '/referendum/opengov/433')).find(d => d['@type'] === 'Article')
    expect(article).toMatchObject({ headline: 'Hydration referendum #433: Convert WBTC', datePublished: '2026-03-02T10:00:00.000Z', description: 'Swap it' })
    // A missing page claims no entity.
    expect(renderHead(pageMeta('/discussions/s999'), '/discussions/s999')).not.toContain('DiscussionForumPosting')
  })

  it('says nothing it cannot know before the forum store has loaded', () => {
    setForumSnapshotForTest(null)
    expect(pageMeta('/discussions/s5').notFound).toBeUndefined()
  })

  it('gives the removed tracks, calendar and treasury pages no head of their own', () => {
    for (const p of ['/governance/tracks', '/governance/tracks/0', '/governance/calendar', '/governance/treasury']) {
      expect(pageMeta(p).title, p).not.toMatch(/track|calendar|treasury/i)
    }
    expect(pageMeta('/governance/me').sessionOnly).toBe(true)
  })
})

describe('a page head preloads what its first render needs', () => {
  const chunks = parseRouteChunks({
    entry: 'assets/index-Abc123.js',
    pages: { Referendum: ['assets/Referendum-X1.js', 'assets/markdown-Y2.js', 'assets/forum-Z3.css'], Discussions: ['assets/Discussions-Q.js'] },
  })

  it('names exactly the api reads the app makes on a fresh load', () => {
    // These strings are what the explorer's api client requests (pageReads.ts;
    // explorer-ui/tests/page-reads.test.ts rebuilds each with the client itself).
    expect(pagePreloads('/referendum/opengov/450')).toEqual({
      page: 'Referendum',
      api: ['/api/explorer/referendum/opengov/450?limit=200', '/api/explorer/forum/post/opengov%3A450', '/api/explorer/forum/thread/opengov%3A450?sort=old&limit=20',
        '/api/explorer/governance/clock', '/api/explorer/governance/convictions', '/api/explorer/referendum/opengov/450/tally-history'],
    })
    // A democracy referendum has no tally chart.
    expect(pagePreloads('/referendum/democracy/3').api).not.toContain('/api/explorer/referendum/democracy/3/tally-history')
    expect(pagePreloads('/discussions/s160').api).toEqual(['/api/explorer/forum/post/s160', '/api/explorer/forum/thread/s160?sort=old&limit=20'])
    expect(pagePreloads('/discussions')).toEqual({ page: 'Discussions', api: ['/api/explorer/forum/discussions?limit=20'] })
    expect(pagePreloads('/discussions/new').api).toEqual([])
    expect(pagePreloads('/omnipool/')).toEqual({ page: 'Omnipool', api: [] })
    expect(pagePreloads('/liquidity').api).toEqual(['/api/explorer/pools', '/api/explorer/yields'])
    expect(pagePreloads('/pool/102')).toEqual({ page: 'PoolDetail', api: [] })
    expect(pagePreloads('/governance').api).toEqual(['/api/explorer/governance'])
    expect(pagePreloads('/block/14871261').api).toEqual(['/api/explorer/block/14871261', '/api/explorer/block/14871261/activity'])
    expect(pagePreloads('/extrinsic/14871261-2').api).toEqual(['/api/explorer/extrinsic-at/14871261/2', '/api/explorer/extrinsic-at/14871261/2/activity'])
    expect(pagePreloads('/extrinsics').api).toEqual(['/api/explorer/daily/extrinsics', '/api/explorer/counts', '/api/explorer/filter-names'])
    expect(pagePreloads('/blocks').api).toEqual(['/api/explorer/counts'])
    expect(pagePreloads('/asset/5').api).toEqual(['/api/explorer/asset-families', '/api/explorer/asset/5/volume'])
    expect(pagePreloads('/holders/5').api).toEqual(['/api/explorer/asset-families', '/api/explorer/asset/5/volume'])
    // Live reads (h=, pg=) and per-account reads are never named, nor anything for a
    // page whose first reads the query string or the content decides.
    for (const p of ['/', '/assets', '/activity', '/account/0x1234', '/tag/treasury', '/hdx', '/asset/xc/polkadot', `/pool/0x${'ab'.repeat(20)}`, '/extrinsic/0xabc']) {
      expect(pagePreloads(p).api, p).toEqual([])
    }
    expect(pagePreloads('/governance/me').page).toBe('GovernanceMe')
    expect(pagePreloads('/governance/motion/tc/425').page).toBe('Forum')
    // A referendum index the router reads as another page names none of its reads.
    expect(pagePreloads('/referendum/opengov/0450')).toEqual({ page: 'Activity', api: [] })
  })

  it('names the page file every path renders (explorer-ui/tests/route-pages.test.ts pins the rest)', () => {
    const cases: [string, string | null][] = [
      ['/', 'Dashboard'], ['/omnipool', 'Omnipool'], ['/asset/5', 'AssetDetail'], ['/holders/5', 'AssetDetail'],
      ['/pool/102', 'PoolDetail'], [`/pool/0x${'ab'.repeat(20)}`, 'UniswapV3Pool'], ['/blocks', 'Blocks'], ['/blocks/', 'Blocks'],
      ['/block/14871261', 'BlockDetail'], ['/extrinsics', 'Extrinsics'], ['/extrinsic/14871261-2', 'ExtrinsicDetail'],
      ['/assets', 'Assets'], ['/liquidity', 'Liquidity'], ['/activity', 'Activity'], ['/hdx', 'Hdx'], ['/hollar', 'Hollar'],
      ['/volume', 'Volume'], ['/tags', 'Tags'], ['/tags/hydration', 'Tags'], ['/tag/treasury', 'TagDetail'], ['/oracles', 'Oracles'],
      ['/oracle/dia:0xabc:DOT/USD', 'OracleFeed'], ['/swap/14871261-3', 'TradeDetail'], ['/transfer/14871261-e7', 'ActivityDetail'],
      ['/dca/1234', 'DcaSchedule'], ['/dca/14871261-4', 'DcaSchedule'], ['/dca/14871261-e4', 'DcaExecution'],
      ['/hollar-bonds', 'Bonds'], ['/revenue/users', 'RevenueUsers'], ['/security/omnipool', 'Security'], ['/asset/xc/polkadot', 'XcDestination'],
      ['/discussions/new', 'Forum'], ['/governance/motion/tc/425', 'Forum'], ['/account/0x1234', 'Account'],
      // Redirects and unknown paths render no page of their own.
      ['/tx/0xabc', null], ['/swap/x', null], ['/governance/x', null], ['/nope-bonds', null], ['/constructor', null], ['/__proto__', null],
    ]
    for (const [path, page] of cases) expect(pagePreloads(path).page, path).toBe(page)
  })

  it('preloads a hub page\'s own chunks and, where it has any, its path-determined reads', () => {
    const omni = parseRouteChunks({ entry: 'assets/index-Abc123.js', pages: { Omnipool: ['assets/Omnipool-A.js', 'assets/charts-B.js', 'assets/Omnipool-C.css'] } })
    expect(renderPreloads('/omnipool', omni)).toEqual([
      `<link rel="preconnect" href="${ICON_ORIGIN}" data-route />`,
      `<link rel="preconnect" href="${ICON_ORIGIN}" crossorigin data-route />`,
      '<link rel="modulepreload" crossorigin href="/assets/Omnipool-A.js" data-route />',
      '<link rel="modulepreload" crossorigin href="/assets/charts-B.js" data-route />',
      '<link rel="preload" as="style" crossorigin href="/assets/Omnipool-C.css" data-route />',
    ])
    const liq = parseRouteChunks({ entry: 'assets/index-Abc123.js', pages: { Liquidity: ['assets/Liquidity-A.js'] } })
    expect(renderPreloads('/liquidity', liq).filter(l => !l.includes('preconnect'))).toEqual([
      '<link rel="modulepreload" crossorigin href="/assets/Liquidity-A.js" data-route />',
      '<link rel="preload" as="fetch" crossorigin="anonymous" href="/api/explorer/pools" data-route />',
      '<link rel="preload" as="fetch" crossorigin="anonymous" href="/api/explorer/yields" data-route />',
    ])
    // A page the manifest does not list preloads only its reads.
    expect(renderPreloads('/blocks', omni)).toEqual(['<link rel="preload" as="fetch" crossorigin="anonymous" href="/api/explorer/counts" data-route />'])
    expect(renderPreloads('/assets', omni)).toEqual([`<link rel="preconnect" href="${ICON_ORIGIN}" data-route />`])
  })

  it('opens the icon connection only on pages that request icons, in the mode they request them', () => {
    const preconnects = (path: string) => renderPreloads(path, null).filter(l => l.includes('rel="preconnect"'))
    // The shell itself opens no third-party connection on any page.
    expect(shell).not.toMatch(/rel="(?:preconnect|dns-prefetch)"/)
    // Icons drawn as plain <img>: one credentialed (no crossorigin) connection.
    for (const path of ['/assets', '/asset/5', '/holders/5', '/activity', '/block/14871261', '/swap/14871261-3', '/oracles']) {
      expect(preconnects(path), path).toEqual([`<link rel="preconnect" href="${ICON_ORIGIN}" data-route />`])
    }
    // Pages that also sample chart colours from the icons over CORS need the
    // anonymous connection too: a connection serves one credentials mode only.
    for (const path of ['/omnipool', '/liquidity', '/pool/102', `/pool/0x${'ab'.repeat(20)}`]) {
      expect(preconnects(path), path).toEqual([
        `<link rel="preconnect" href="${ICON_ORIGIN}" data-route />`,
        `<link rel="preconnect" href="${ICON_ORIGIN}" crossorigin data-route />`,
      ])
    }
    expect(preconnects('/revenue'), '/revenue').toEqual([`<link rel="preconnect" href="${ICON_ORIGIN}" crossorigin data-route />`])
    // One page file, a view per path: only the Security sections that draw icons
    // on their first view open the connection.
    for (const path of ['/security/cross-chain', '/security/wormhole', '/security/omnipool', '/security/money-market', '/security/omnipool/']) {
      expect(preconnects(path), path).toEqual([`<link rel="preconnect" href="${ICON_ORIGIN}" data-route />`])
    }
    for (const path of ['/security/freezes', '/security/ledger', '/security/guardians', '/security/nope']) {
      expect(preconnects(path), path).toEqual([])
    }
    // Pages without icons make no third-party connection, nor does a page that is
    // not found (renderPage preloads nothing for it).
    for (const path of ['/', '/blocks', '/extrinsics', '/events', '/governance', '/discussions', '/discussions/s160', '/referendum/opengov/450',
      '/account/0x1234', '/tags', '/security', '/mcp', '/nope', '/tx/0xabc']) {
      expect(preconnects(path), path).toEqual([])
    }
    expect(pageMeta('/asset/999999999').notFound).toBe(true)
    expect(renderPage(shell, '/asset/999999999', null)).not.toContain('rel="preconnect"')
    // The page head carries them, managed like every route link: a re-render keeps one copy.
    const once = renderPage(shell, '/omnipool', null)
    expect(renderPage(once, '/omnipool', null).match(/rel="preconnect"/g)).toHaveLength(2)
    // The host is exactly the one the explorer builds icon URLs on
    // (explorer-ui/tests/page-preconnects.test.tsx pins it against the builder).
    expect(new URL(ICON_ORIGIN).origin).toBe(ICON_ORIGIN)
    expect(ICON_ORIGIN).toBe('https://cdn.jsdelivr.net')
  })

  it('emits module, style and fetch preloads from the manifest', () => {
    const links = renderPreloads('/referendum/opengov/450', chunks)
    expect(links).toContain('<link rel="modulepreload" crossorigin href="/assets/Referendum-X1.js" data-route />')
    expect(links).toContain('<link rel="preload" as="style" crossorigin href="/assets/forum-Z3.css" data-route />')
    expect(links).toContain('<link rel="preload" as="fetch" crossorigin="anonymous" href="/api/explorer/referendum/opengov/450?limit=200" data-route />')
    // Without a manifest only the api reads are named.
    expect(renderPreloads('/referendum/opengov/450', null).every(l => l.includes('as="fetch"'))).toBe(true)
  })

  it('requests every route chunk in the CORS mode the app loads it with', () => {
    // Vite's preload helper inserts a route's stylesheet and modules with
    // crossOrigin = '' (CORS, same-origin credentials); a preload in any other mode
    // is never used and the file downloads twice. explorer-ui/tests/route-preloads.test.ts
    // runs that helper from a real build and pins the same mode.
    const html = renderPage(shell, '/referendum/opengov/450', chunks)
    const route = html.match(/<link [^>]*data-route[^>]*>/g) ?? []
    const files = route.filter(l => !l.includes('as="fetch"'))
    expect(files.some(l => l.includes('as="style"'))).toBe(true)
    expect(files.some(l => l.includes('rel="modulepreload"'))).toBe(true)
    for (const link of files) expect(link, link).toMatch(/ crossorigin(?:="(?:anonymous)?")? /)
  })

  it('rejects a malformed manifest whole', () => {
    expect(parseRouteChunks({ entry: 'assets/index-Abc123.js', pages: { Referendum: ['https://evil.example/x.js'] } })).toBeNull()
    expect(parseRouteChunks({ entry: 'index.js', pages: {} })).toBeNull()
    expect(parseRouteChunks({ entry: 'assets/index-Abc123.js', pages: { 'a"b': [] } })).toBeNull()
    expect(parseRouteChunks(null)).toBeNull()
  })

  it('stays idempotent: a re-render replaces its preloads and keeps the shell\'s own', () => {
    const once = renderPage(shell, '/referendum/opengov/450', chunks)
    const twice = renderPage(once, '/referendum/opengov/450', chunks)
    expect(twice.match(/data-route/g)?.length).toBe(once.match(/data-route/g)?.length)
    const own = shell.match(/rel="modulepreload"/g)?.length ?? 0
    expect(twice.match(/rel="modulepreload"[^>]*data-route/g)?.length ?? 0).toBe(twice.match(/rel="modulepreload"/g)!.length - own)
  })
})

describe('an XYK pool whose share token the registry does not carry', () => {
  afterEach(() => resetCacheForTests())
  it('is named from the pool index rather than called missing', () => {
    cacheInstall('explorer:pools:index', { totalTvlUsd: 1, nestedTvlUsd: 0, pools: [{ kind: 'xyk', poolId: 1000086, name: 'WUD / DOT', tvlUsd: 2500, sharePct: 100, composition: [], hasPegs: false }] }, 60_000)
    const meta = pageMeta('/pool/1000086')
    expect(meta.notFound).toBeUndefined()
    expect(meta.title).toBe('WUD / DOT pool on Hydration')
    expect(meta.facts).toContainEqual(['TVL', '$2.5k'])
  })
})

describe('a concentrated-liquidity pool', () => {
  afterEach(() => resetCacheForTests())
  it('is missing only once the v3 registry is loaded and lacks it', async () => {
    const address = `0x${'cd'.repeat(20)}`
    expect(pageMeta(`/pool/${address}`).notFound).toBeUndefined()
    cacheInstall('uniswap-v3:registry', { pools: new Map([[`0x${'ab'.repeat(20)}`, { address: `0x${'ab'.repeat(20)}`, asset0: null, asset1: null, token0: `0x${'11'.repeat(20)}`, token1: `0x${'22'.repeat(20)}`, fee: 3000 }]]) }, 60_000)
    expect(pageMeta(`/pool/${address}`).notFound).toBe(true)
    expect(pageMeta(`/pool/0x${'ab'.repeat(20)}`).title).toMatch(/0\.3% pool on Hydration$/)
  })
})

describe('a block beyond the chain', () => {
  it('is missing only once the head is known and the height is far past it', async () => {
    const { beyondHead } = await import('../src/routes/seo.ts')
    expect(beyondHead(999_999_999, 0)).toBe(false)
    expect(beyondHead(999_999_999, 17_000_000)).toBe(true)
    expect(beyondHead(17_000_500, 17_000_000)).toBe(false)
    expect(beyondHead(null, 17_000_000)).toBe(false)
  })
})

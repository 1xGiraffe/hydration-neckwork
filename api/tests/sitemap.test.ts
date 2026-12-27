import { readFileSync } from 'node:fs'
import { afterEach, describe, it, expect, vi } from 'vitest'
import Fastify from 'fastify'
import { __testing, SITEMAP_ACCOUNT_LIMIT, isSomeone, robotsTxt } from '../src/routes/sitemap.ts'
import { UNBOUNDED_PREFIXES, pageMeta, renderHead, PUBLIC_URL } from '../src/routes/seo.ts'

const { paginate, renderUrlSet, renderIndex, w3c } = __testing
const robots = readFileSync(new URL('../../explorer-ui/public/robots.txt', import.meta.url), 'utf8')

// robots.txt as its groups: each `User-agent` line opens one, and the Allow and
// Disallow lines after it are its rules. A crawler obeys only the group naming
// it most specifically, so a rule means nothing outside its group.
function robotsGroups(text: string): Map<string, string[]> {
  const groups = new Map<string, string[]>()
  let rules: string[] | null = null
  for (const line of text.split('\n')) {
    const agent = line.match(/^User-agent: (\S+)$/)
    if (agent) { rules = []; groups.set(agent[1], rules); continue }
    if (/^(?:Allow|Disallow): \S+$/.test(line)) rules!.push(line)
  }
  return groups
}

const urls = (n: number, prefix = '/account/a') => Array.from({ length: n }, (_, i) => ({ loc: `https://x/${prefix}${i}` }))

describe('a sitemap file says only what the protocol reads', () => {
  it('omits changefreq and priority, which Google and Bing both ignore', () => {
    const xml = renderUrlSet([{ loc: 'https://x/a' }])
    expect(xml).not.toContain('changefreq')
    expect(xml).not.toContain('priority')
  })

  it('emits lastmod only when a real timestamp was supplied', () => {
    expect(renderUrlSet([{ loc: 'https://x/a' }])).not.toContain('<lastmod>')
    expect(renderUrlSet([{ loc: 'https://x/a', lastmod: '2026-09-21T00:00:00.000Z' }])).toContain('<lastmod>2026-09-21T00:00:00.000Z</lastmod>')
  })

  it('refuses to invent a timestamp from an unusable value', () => {
    expect(w3c(null)).toBeUndefined()
    expect(w3c('')).toBeUndefined()
    expect(w3c('not a date')).toBeUndefined()
    expect(w3c('2026-09-21 12:00:00')).toBe('2026-09-21T12:00:00.000Z')
  })

  it('escapes a URL rather than emitting XML that will not parse', () => {
    const xml = renderUrlSet([{ loc: 'https://x/tag/a&b<c>"d\'e' }])
    expect(xml).toContain('a&amp;b&lt;c&gt;&quot;d&apos;e')
    expect(xml).not.toMatch(/loc>[^<]*[&][^a-z]/)
  })
})

describe('a section that outgrows the protocol limits splits instead of truncating', () => {
  it('keeps one file below 50,000 URLs', () => {
    const files = paginate('accounts', urls(50_000))
    expect(files.size).toBe(1)
    expect(files.get('sitemap-accounts.xml')?.match(/<url>/g)).toHaveLength(50_000)
  })

  it('numbers the parts past the ceiling, losing nothing', () => {
    const files = paginate('accounts', urls(50_001))
    expect([...files.keys()]).toEqual(['sitemap-accounts.xml', 'sitemap-accounts-2.xml'])
    const total = [...files.values()].reduce((n, xml) => n + (xml.match(/<url>/g)?.length ?? 0), 0)
    expect(total).toBe(50_001)
  })

  it('still produces a valid, empty file for a section with nothing in it', () => {
    const files = paginate('tags', [])
    expect(files.get('sitemap-tags.xml')).toContain('<urlset')
    expect(files.get('sitemap-tags.xml')).not.toContain('<url>')
  })
})

describe('the index points at its children on the canonical host', () => {
  it('lists every file it was given', () => {
    const xml = renderIndex(['sitemap-core.xml', 'sitemap-tags.xml'])
    expect(xml).toContain('<sitemapindex')
    expect(xml).toContain('https://hydration-explorer.neckwork.net/sitemap-core.xml')
    expect(xml).toContain('https://hydration-explorer.neckwork.net/sitemap-tags.xml')
    expect(xml.match(/<sitemap>/g)).toHaveLength(2)
  })
})

// The sitemap advertises pages; robots.txt closes URL spaces. They have to agree
// about which spaces those are, or the sitemap invites a crawler somewhere
// robots.txt turns it away — which Search Console reports as an error against
// the sitemap.
describe('robots.txt and the sitemap are written from one list', () => {
  it('disallows every unbounded prefix the head layer marks', () => {
    for (const prefix of UNBOUNDED_PREFIXES) {
      expect(robotsTxt(), prefix).toContain(`Disallow: /${prefix}/`)
    }
  })

  // The generated file is what the site serves; the one in the image is the
  // fallback nginx reaches only when the API cannot answer — and it must answer
  // SOMETHING, because a 5xx on robots.txt tells a crawler to stop crawling the
  // host. A fallback that disagrees would quietly open a space the live one
  // closes, so the two are pinned to the same rules.
  it('ships a fallback file that closes exactly what the generated one closes', () => {
    const rules = (text: string) => [...robotsGroups(text)].map(([agent, lines]) => [agent, [...lines].sort()])
    expect(rules(robots)).toEqual(rules(robotsTxt()))
    expect(robots.match(/^(?:Allow|Disallow): /gm)!.length).toBe(robotsTxt().match(/^(?:Allow|Disallow): /gm)!.length)
  })

  // A crawler that renders every account page in a headless browser fires the
  // page's whole fan-out of per-account API reads per visit. Account pages are
  // closed to it alone. A group naming a crawler REPLACES the `*` group for it
  // (RFC 9309 §2.2.1), so that group has to restate every `*` rule or it would
  // reopen the per-row history to that crawler.
  it('closes account pages to ExaSearchBot only, keeping every rule `*` has', () => {
    for (const text of [robotsTxt(), robots]) {
      const groups = robotsGroups(text)
      expect([...groups.keys()]).toEqual(['*', 'Twitterbot', 'ExaSearchBot'])
      const all = groups.get('*')!
      const exa = groups.get('ExaSearchBot')!
      expect(all).not.toContain('Disallow: /account/')
      expect(exa).toContain('Disallow: /account/')
      for (const rule of all) expect(exa, rule).toContain(rule)
      expect(exa.filter(rule => !all.includes(rule))).toEqual(['Disallow: /account/'])
    }
  })

  it('builds the Sitemap line from the configured origin, never a fixed host', () => {
    // The generated one follows EXPLORER_PUBLIC_URL; only the fallback in the
    // image can name a host literally, because a file cannot read an env var.
    expect(robotsTxt()).toContain(`Sitemap: ${PUBLIC_URL}/sitemap.xml`)
  })

  it('disallows nothing the sitemap advertises to every crawler', () => {
    const disallowed = robotsGroups(robots).get('*')!.filter(l => l.startsWith('Disallow: ')).map(l => l.slice('Disallow: '.length))
    for (const path of ['/account/7L53bUTBbfuj14UpdCNPwmgzzHSsrsTWBHX5pys32mVWM3C1', '/accounts', '/assets', '/tag/kraken', '/asset/5', '/referendum/opengov/411', '/list/x', '/governance', '/']) {
      for (const rule of disallowed) {
        expect(path.startsWith(rule) && rule !== '/', `${path} vs ${rule}`).toBe(false)
      }
    }
  })

  it('points at the sitemap index', () => {
    expect(robotsTxt()).toContain('/sitemap.xml')
    expect(robots).toMatch(/^Sitemap: https:\/\/\S+\/sitemap\.xml$/m)
  })

  it('never pairs a Disallow with a robots meta tag on the same page', () => {
    // Shipping both is the combination Google documents as wrong: a disallowed
    // URL is never fetched, so the meta tag cannot be read. The tag IS used, for
    // soft 404s — those URLs are reachable, which is the whole difference.
    for (const path of ['/block/14871261', '/extrinsic/1-2', '/swap/1-2', '/dca/30104']) {
      const meta = pageMeta(path)
      expect(meta.crawlerExcluded, path).toBe(true)
      expect(renderHead(meta, path), path).not.toContain('name="robots"')
    }
  })
})

describe('the account slice is a ranked head, not the directory', () => {
  it('is capped far below the ~116,000 accounts that exist', () => {
    // Small on purpose: the tail is thin content. The rest of the directory is one
    // link away on /accounts.
    expect(SITEMAP_ACCOUNT_LIMIT).toBe(500)
    expect(SITEMAP_ACCOUNT_LIMIT).toBeLessThan(MAX_SECTION_URLS)
  })
})

const MAX_SECTION_URLS = 50_000

describe('what the sitemap advertises', () => {
  it('dates each child file in the index by the newest entry it holds', () => {
    const bodies = new Map([
      ['sitemap-governance.xml', renderUrlSet([{ loc: 'https://x/a', lastmod: '2026-11-01T00:00:00.000Z' }, { loc: 'https://x/b', lastmod: '2026-12-01T00:00:00.000Z' }])],
      ['sitemap-core.xml', renderUrlSet([{ loc: 'https://x/c' }])],
    ])
    const xml = renderIndex([...bodies.keys()], bodies)
    expect(xml).toContain('sitemap-governance.xml</loc>\n    <lastmod>2026-12-01T00:00:00.000Z</lastmod>')
    expect(xml.match(/<lastmod>/g)).toHaveLength(1)
  })

  it('lists every /security section, each a real page with its own head', () => {
    const sections = __testing.CORE_PATHS.filter(p => p.startsWith('/security/'))
    expect(sections.length).toBeGreaterThanOrEqual(7)
    for (const p of sections) expect(pageMeta(p).notFound, p).toBeUndefined()
  })

  it('keeps only the accounts that are someone', () => {
    expect(isSomeone({ tag: { id: 'omnipool' } })).toBe(true)
    expect(isSomeone({ identity: { display: 'Alice' } })).toBe(true)
    expect(isSomeone({ profile: { name: 'bob' } })).toBe(true)
    expect(isSomeone({ contractName: 'Vault' })).toBe(true)
    expect(isSomeone({ tag: null, identity: null, profile: null })).toBe(false)
  })
})

describe('a build whose directory cannot be read', () => {
  afterEach(() => { vi.doUnmock('../src/services/explorerService.ts'); vi.resetModules() })

  it('keeps the sitemap it had, and serves none rather than one without accounts', async () => {
    let read = async (): Promise<unknown[]> => { throw new Error('ranking unavailable') }
    vi.resetModules()
    vi.doMock('../src/services/explorerService.ts', async original => ({ ...await original<object>(), leadingDirectoryAccounts: () => read() }))
    const { sitemapRoutes, __testing } = await import('../src/routes/sitemap.ts')
    const app = Fastify()
    await app.register(sitemapRoutes)
    const accounts = async () => { const res = await app.inject('/sitemap-accounts.xml'); return [res.statusCode, res.body.match(/\/account\/\w+/g) ?? []] }

    await __testing.rebuild()
    expect((await accounts())[0]).toBe(503)

    read = async () => [{ address: 'named', identity: { display: 'Alice' } }, { address: 'plain' }]
    // The request above began a build of its own, which a build asked for meanwhile joins.
    await vi.waitFor(async () => {
      await __testing.rebuild()
      expect(await accounts()).toEqual([200, ['/account/named']])
    })

    read = async () => { throw new Error('ranking unavailable') }
    await __testing.rebuild()
    expect(await accounts()).toEqual([200, ['/account/named']])
    await app.close()
  })
})

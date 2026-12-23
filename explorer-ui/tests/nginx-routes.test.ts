import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseRoute, paths } from '../src/router'

// nginx answers a path its page allowlist does not route with 404 (`location /` →
// @unrouted). So every page the app can link to must be routed: a route the router
// builds that nginx does not know would be a real page answering 404. This picks
// the location nginx would pick for a path and checks it serves the page.

const conf = readFileSync(new URL('../nginx.conf', import.meta.url), 'utf8')

interface Loc { mod: string; pattern: string; body: string; depth: number }

function locations(text: string): Loc[] {
  const out: Loc[] = []
  for (const m of text.matchAll(/location\s+(=|~\*?|\^~)?\s*("[^"]+"|[^\s{]+)\s*\{/g)) {
    let depth = 1
    let i = m.index + m[0].length
    for (; i < text.length && depth > 0; i++) {
      if (text[i] === '{') depth++
      else if (text[i] === '}') depth--
    }
    // Nesting: how many unclosed braces precede it (the server block is one).
    const before = text.slice(0, m.index).replace(/#[^\n]*/g, '')
    const nesting = (before.match(/\{/g)?.length ?? 0) - (before.match(/\}/g)?.length ?? 0)
    out.push({ mod: m[1] ?? '', pattern: m[2].replace(/^"|"$/g, ''), body: text.slice(m.index + m[0].length, i - 1), depth: nesting })
  }
  return out
}

const top = locations(conf).filter(l => l.depth === 1 && !l.pattern.startsWith('@'))

/** The location nginx selects for a (decoded) path: exact, then ^~ prefix, then regexes in order, then the longest prefix. */
function selectLocation(path: string): Loc {
  const exact = top.find(l => l.mod === '=' && l.pattern === path)
  if (exact) return exact
  const prefixes = top.filter(l => (l.mod === '' || l.mod === '^~') && path.startsWith(l.pattern)).sort((a, b) => b.pattern.length - a.pattern.length)
  if (prefixes[0]?.mod === '^~') return prefixes[0]
  const regex = top.find(l => (l.mod === '~' || l.mod === '~*') && new RegExp(l.pattern, l.mod === '~*' ? 'i' : '').test(path))
  return regex ?? prefixes[0]
}

/** Whether that location serves a page (the head renderer, the static shell, or a redirect to one). */
function servesPage(path: string): boolean {
  const loc = selectLocation(path)
  return !(loc.mod === '' && loc.pattern === '/') && /include \/etc\/nginx\/seo_page\.conf;|try_files \/index\.html|return 301 /.test(loc.body)
}

// One path per route the router builds, with ids of each route's real shape.
const SAMPLES: string[] = [
  paths.dashboard(), paths.activity(), paths.blocks(), paths.block(17_000_000), paths.extrinsics(), paths.extrinsic('17000000-2'),
  paths.extrinsicAt(17_000_000, 2), paths.activityDetail('swap', '17000000-2'), paths.activityDetail('bil-repay', '17000000-e5'),
  paths.dcaSchedule(37_917), paths.dcaExecution(17_000_000, 4), paths.intent('340282366920938463463374607431768211455'),
  paths.journey(`0x${'a'.repeat(64)}`), paths.journey(`2-${'0'.repeat(63)}a-2131`), paths.activityDetail('cross-chain-swap', '17000000-e5'),
  paths.referendum('opengov', 433), paths.referendum('democracy', 12), paths.governance(), paths.discussions(), paths.discussion('s123'),
  paths.discussion('42'), paths.discussionNew(), paths.governanceModeration(), paths.governanceMe(), paths.governancePropose(),
  '/governance/motion/council/7', '/governance/motion/tc/12', `/governance/tip/0x${'a'.repeat(64)}@1839287`,
  '/governance/treasury/proposal/3', '/governance/treasury/spend/4', '/governance/democracy/proposal/5', `/governance/democracy/external/0x${'b'.repeat(64)}@12`,
  paths.events(), paths.event('17000000-3'), paths.eventAt(17_000_000, 3), paths.accounts(), paths.account('14gxC4rWay5HmsPuZtFtbapekZvnpcZ1ZZjKHafK3Z7H1ebc'),
  paths.account('0xa45417b858c5f874f3a21a7ec6260b090a7f0cc9'), paths.contracts(), paths.security(), paths.security('money-market'), paths.security('cross-chain'),
  paths.tags(), paths.tagsHydration(), paths.tag('omnipool'), paths.tag('a9895327-c047-436d-bbe6-1826a209ffc7'), paths.assets(), paths.hdx(), paths.hollar(),
  paths.intents(), paths.juicer(), paths.bil(), paths.bonds('hollar'), paths.bonds('hdx'), paths.revenue(), paths.revenueUsers(), paths.revenueProtocol(),
  paths.volume(), paths.oracles(), '/oracle/dia:0x48f6b3a9e8da1fb1d0ceafd8e1d1c3c5ba3b7d93:DOT/USD', paths.oracle('ema:omnipool:0-5'),
  paths.oracle('0x48f6b3a9e8da1fb1d0ceafd8e1d1c3c5ba3b7d93'), paths.asset(5), paths.xcDestination('near'), paths.holders(5), paths.pool(690),
  paths.v3Pool('0x48F6B3A9E8DA1FB1D0CEAFD8E1D1C3C5BA3B7D93'), paths.omnipool(), paths.liquidity(), paths.lists(), paths.list('b1f2ba7d-ca06-4d5c-9120-416be1fb1316'),
  paths.linkDevice(), paths.notifications(), paths.apiTokens(), paths.mcp(), paths.apiAdmin(),
]

describe('nginx routes every page the app builds', () => {
  it('covers every `paths` builder in the samples', () => {
    // A new builder must bring a sample, or this test would not see its pages.
    const built = new Set(SAMPLES.map(p => parseRoute(p).name))
    for (const name of ['dashboard', 'activity', 'blocks', 'block', 'extrinsics', 'extrinsic', 'activity-detail', 'dca-schedule', 'dca-execution', 'intent', 'journey', 'referendum', 'governance', 'discussions', 'discussion', 'discussionNew', 'governanceModeration', 'governanceMe', 'governancePropose', 'governanceSubject', 'events', 'event', 'accounts', 'account', 'contracts', 'security', 'tags', 'tags-hydration', 'tag', 'lists', 'list', 'assets', 'hdx', 'hollar', 'intents', 'juicer', 'bil', 'bonds', 'revenue', 'revenueUsers', 'revenueProtocol', 'volume', 'oracles', 'oracle', 'asset', 'xcDestination', 'holders', 'pool', 'v3pool', 'omnipool', 'liquidity', 'link-device', 'notifications', 'api-tokens', 'api-admin', 'mcp']) {
      expect(built.has(name as never), name).toBe(true)
    }
    expect(Object.keys(paths).length).toBeLessThanOrEqual(63)
  })

  it('serves each one as a page, never the 404 fallback', () => {
    for (const sample of SAMPLES) {
      const path = decodeURIComponent(sample.split('?')[0])
      expect(parseRoute(path).name, path).not.toBe('notfound')
      expect(servesPage(path), path).toBe(true)
    }
  })

  it('answers what the app has no page for with the 404 fallback, and a trailing slash with a redirect', () => {
    for (const path of ['/foo/bar', '/wp-json', '/sitemap.txt', '/.env', '/wp-login.php']) {
      const loc = selectLocation(path)
      expect((loc.mod === '' && loc.pattern === '/') || /=404/.test(loc.body), path).toBe(true)
    }
    for (const path of ['/assets/', '/asset/5/', '/governance/', '/account/14gxC4rWay5HmsPuZtFtbapekZvnpcZ1ZZjKHafK3Z7H1ebc/']) {
      expect(selectLocation(path).body, path).toMatch(/return 301 /)
    }
  })

  it('serves the not-found page with its status, never as a 200 shell', () => {
    const unrouted = locations(conf).find(l => l.pattern === '@unrouted')
    expect(unrouted?.body).toMatch(/proxy_set_header X-Page-Unrouted 1;/)
    expect(unrouted?.body).toMatch(/include \/etc\/nginx\/seo_page\.conf;/)
    const seoPage = readFileSync(new URL('../seo_page.conf', import.meta.url), 'utf8').replace(/#[^\n]*/g, '')
    expect(seoPage).toMatch(/error_page 500 502 503 504 = @spa;/)
    expect(seoPage).not.toMatch(/error_page[^;]*\b404\b/)
    expect(seoPage).toMatch(/proxy_cache_valid 404 10s;/)
  })
})

describe('the API is never indexed on its own', () => {
  it('marks every /api/ response noindex, in the locations that drop the server headers too', () => {
    const code = conf.replace(/#[^\n]*/g, '')
    // $request_uri, not $uri: every /api/ location rewrites $uri before headers are added.
    expect(code).toMatch(/map \$request_uri \$api_robots_tag \{\s*"~\^\/api\/" "noindex";\s*default "";\s*\}/)
    expect(code).toMatch(/\n {4}add_header X-Robots-Tag \$api_robots_tag always;/)
    // A location with an add_header of its own inherits none from the server block.
    for (const loc of locations(conf).filter(l => l.pattern.startsWith('/api/') || l.pattern === '@api_rate_limited')) {
      if (/add_header/.test(loc.body)) expect(loc.body, loc.pattern).toMatch(/add_header X-Robots-Tag (?:"noindex"|\$api_robots_tag) always;/)
    }
  })
})

describe('nginx serves each page\'s preview picture', () => {
  it.each(['/og/index.png', '/og/account/0xa45417b858c5f874f3a21a7ec6260b090a7f0cc9.png', '/og/oracle/dia:0x48f6b3a9e8da1fb1d0ceafd8e1d1c3c5ba3b7d93:DOT/USD.png'])('sends %s to the og service', path => {
    const loc = selectLocation(path)
    expect(loc.pattern).toBe('/og/')
    expect(loc.body).toContain('proxy_pass http://$og_upstream')
    // Down or refused: the static card, never the app's HTML.
    expect(loc.body).toMatch(/error_page 429 500 502 503 504 =200 @og_default/)
  })
})

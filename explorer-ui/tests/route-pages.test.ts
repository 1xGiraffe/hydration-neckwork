import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ACTIVITY_SLUGS, SUBJECT_ROUTES as API_SUBJECT_ROUTES, routePage } from '../../api/src/routes/routePages'
import { BOND_FAMILIES_UI } from '../src/bondFamilies'
import { SUBJECT_ROUTES } from '../src/governanceSubjects'
import { ACTIVITY_SLUG_TAB, parseRoute, type Route } from '../src/router'

// The api's head renderer names a page's chunks in its <head> (modulepreload, from
// route-chunks.json) by the page file the path renders, which it works out itself
// (api/src/routes/routePages.ts: the api image cannot import the UI). Pinned here
// against the two places the explorer decides the same thing: the router's
// parseRoute and the page App.tsx lazily loads for each route kind. A route kind or
// page added without its line there fails below.

const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
const router = readFileSync(new URL('../src/router.tsx', import.meta.url), 'utf8')
const nginx = readFileSync(new URL('../nginx.conf', import.meta.url), 'utf8')

// Component -> page file, from App.tsx's `const X = lazyView(() => import('./pages/File')…`.
const lazyPage = new Map([...app.matchAll(/const (\w+) = lazyView\(\(\) => import\('\.\/pages\/(\w+)'\)/g)].map(([, comp, file]) => [comp, file]))
// Route kind -> the JSX App.tsx's routeElement switch returns for it.
const switchBody = app.slice(app.indexOf('switch (route.name) {'), app.indexOf('\n  }\n}\n', app.indexOf('switch (route.name) {')))
const caseBody = new Map([...switchBody.matchAll(/case '([\w-]+)':([\s\S]*?)(?=\n\s*case '|$)/g)].map(([, kind, body]) => [kind, body]))
// Every route kind the router declares (the `Route` union).
const routeUnion = router.slice(router.indexOf('export type Route ='), router.indexOf('// Internal nav event'))
const ROUTE_KINDS = [...routeUnion.matchAll(/\{ name: '([\w-]+)'/g)].map(m => m[1])

/** The page file App.tsx renders for a parsed route (null: a component that is no lazy page). */
function appPage(route: Route): string | null {
  const body = caseBody.get(route.name)
  if (body === undefined) throw new Error(`App.tsx has no case for route ${route.name}`)
  const comps = [...body.matchAll(/<(\w+)[\s/>]/g)].map(m => m[1])
  if (comps.length === 1) return lazyPage.get(comps[0]) ?? null
  // `route.<field> === '<value>' ? <A … /> : <B … />`
  const t = /route\.(\w+) === '([^']*)'\s*\?\s*<(\w+)[\s\S]*?:\s*<(\w+)/.exec(body)
  if (!t) throw new Error(`cannot tell which page App.tsx renders for route ${route.name}`)
  const pick = (route as unknown as Record<string, unknown>)[t[1]] === t[2] ? t[3] : t[4]
  return lazyPage.get(pick) ?? null
}

const HASH = `0x${'ab'.repeat(32)}`
const ADDR = '7KTFfPoa44KxwZsa5N3syqxoSPddApcioLEMUEjYY8cohVos'
const BONDS = BOND_FAMILIES_UI.map(f => f.key)

// Sample paths per route kind; the first of each is the canonical shape nginx must
// send to the renderer (checked below), the rest are fallbacks the router accepts.
const SAMPLES: Record<string, string[]> = {
  dashboard: ['/'],
  activity: ['/activity', '/activity/x', '/referendum/other/1', '/referendum/opengov/x'],
  blocks: ['/blocks', '/block/x', '/block/01'],
  block: ['/block/14871261'],
  extrinsics: ['/extrinsics', '/extrinsic'],
  extrinsic: ['/extrinsic/14871261-2', '/extrinsic/0xabc'],
  'activity-detail': ['/swap/14871261-3', '/transfer/14871261-e7', '/bil-repay/1-2'],
  'dca-schedule': ['/dca/1234'],
  intent: [`/intent/${'1'.repeat(39)}`],
  journey: [`/cross-chain/0x${'ab'.repeat(32)}`, `/cross-chain/73/${'ab'.repeat(32)}/468`],
  referendum: ['/referendum/opengov/450', '/referendum/democracy/0'],
  governance: ['/governance'],
  discussions: ['/discussions'],
  discussion: ['/discussions/s160', '/discussions/42'],
  discussionNew: ['/discussions/new'],
  governanceModeration: ['/governance/moderation'],
  governanceMe: ['/governance/me'],
  governancePropose: ['/governance/propose'],
  governanceSubject: ['/governance/motion/tc/425', `/governance/tip/${HASH}@123`],
  'dca-execution': ['/dca/14871261-e4'],
  'dca-resolve': ['/dca/14871261-4'],
  events: ['/events', '/event'],
  event: ['/event/14871261-5'],
  legacy: ['/tx/0xabc', '/trade', '/transfers', '/referenda/12', '/posts/4', `/user/${ADDR}`, '/ice', '/intent/x', '/cross-chain/x', '/swap', '/swap/x', '/dca', '/dca/x'],
  accounts: ['/accounts', '/account'],
  account: [`/account/${ADDR}`],
  contracts: ['/contracts'],
  security: ['/security', '/security/omnipool', '/security/x'],
  tags: ['/tags', '/tags/other', '/tag'],
  'tags-hydration': ['/tags/hydration'],
  tag: ['/tag/treasury'],
  lists: ['/lists', '/list'],
  list: ['/list/abc'],
  assets: ['/assets', '/asset/x', '/asset/xc/!', '/holders/x', '/pool/x', '/pool'],
  hdx: ['/hdx'],
  hollar: ['/hollar'],
  intents: ['/intents'],
  juicer: ['/juicer'],
  bil: ['/bil'],
  bonds: BONDS.map(k => `/${k}-bonds`),
  revenue: ['/revenue', '/revenue/x'],
  revenueUsers: ['/revenue/users'],
  revenueProtocol: ['/revenue/protocol'],
  volume: ['/volume'],
  oracles: ['/oracles', '/oracle'],
  oracle: ['/oracle/0x1234567890abcdef1234567890abcdef12345678', '/oracle/dia:0xabc:DOT/USD'],
  asset: ['/asset/5'],
  xcDestination: ['/asset/xc/polkadot'],
  holders: ['/holders/5'],
  pool: ['/pool/102'],
  v3pool: [`/pool/0x${'Ab'.repeat(20)}`],
  omnipool: ['/omnipool'],
  liquidity: ['/liquidity'],
  'link-device': ['/link-device'],
  notifications: ['/notifications'],
  'api-tokens': ['/api-tokens'],
  'api-admin': ['/admin/api'],
  mcp: ['/mcp'],
  notfound: ['/nope', '/governance/x', '/governance/motion/tc/x', '/discussions/a/b', '/admin', '/x-bonds', '/hollar-bonds/x', '/treasury/x'],
}

// Pages a reader reaches only by navigating inside the app (a device-link handoff,
// the admin and moderation consoles): nginx serves them the static shell, so they
// get no head and no preloads.
const STATIC_SHELL = new Set(['/link-device', '/admin/api', '/governance/moderation'])

const routed = [...nginx.matchAll(/location (=|~) (\S+) \{\s*include \/etc\/nginx\/seo_page\.conf;/g)]
  .map(([, kind, pattern]) => (path: string) => kind === '=' ? path === pattern : new RegExp(pattern).test(path))
const exact = new Map([...nginx.matchAll(/location = (\S+) \{([^}]*)\}/g)].map(([, path, body]) => [path, body.includes('seo_page.conf')]))

describe('the head renderer names the page each path renders', () => {
  it('reads every route kind and every page from the router and App.tsx', () => {
    expect(ROUTE_KINDS.length).toBeGreaterThan(50)
    expect(lazyPage.size).toBeGreaterThan(50)
    expect(new Set(caseBody.keys())).toEqual(new Set(ROUTE_KINDS))
    for (const file of lazyPage.values()) expect(existsSync(new URL(`../src/pages/${file}.tsx`, import.meta.url)), file).toBe(true)
  })

  it('has samples for every route kind, each parsing to it', () => {
    expect(new Set(Object.keys(SAMPLES))).toEqual(new Set(ROUTE_KINDS))
    for (const [kind, paths] of Object.entries(SAMPLES)) {
      expect(paths.length, kind).toBeGreaterThan(0)
      for (const path of paths) expect(parseRoute(path).name, path).toBe(kind)
    }
  })

  it('answers the page App.tsx renders for every sample', () => {
    for (const paths of Object.values(SAMPLES)) {
      for (const path of paths) {
        expect(routePage(path, BONDS), path).toBe(appPage(parseRoute(path)))
        expect(routePage(`${path}/`, BONDS), `${path}/`).toBe(appPage(parseRoute(`${path}/`)))
      }
    }
  })

  it('knows every activity slug and every governance subject route', () => {
    expect([...ACTIVITY_SLUGS].sort()).toEqual(Object.keys(ACTIVITY_SLUG_TAB).sort())
    for (const slug of ACTIVITY_SLUGS) {
      for (const path of [`/${slug}/14871261-2`, `/${slug}/14871261-e2`, `/${slug}/x`, `/${slug}`]) {
        expect(routePage(path, BONDS), path).toBe(appPage(parseRoute(path)))
      }
    }
    expect(Object.fromEntries(Object.entries(API_SUBJECT_ROUTES).map(([route, s]) => [route, { ...s, idRe: s.idRe.source }])))
      .toEqual(Object.fromEntries(SUBJECT_ROUTES.map(s => [s.route, { kind: s.kind, prefix: s.prefix, label: s.label, idRe: s.idRe.source }])))
    for (const { route, idRe } of SUBJECT_ROUTES) {
      const id = ['7', `${HASH}@123`].find(c => idRe.test(c))!
      for (const path of [`/governance/${route}/${id}`, `/governance/${route}/x`]) {
        expect(routePage(path, BONDS), path).toBe(appPage(parseRoute(path)))
      }
      expect(routePage(`/governance/${route}/${id}`, BONDS)).toBe('Forum')
    }
  })

  it('is reached through nginx’s head-renderer locations for every page it names', () => {
    for (const [kind, [path]] of Object.entries(SAMPLES)) {
      if (!routePage(path, BONDS) || STATIC_SHELL.has(path)) continue
      expect(exact.has(path) ? exact.get(path) : routed.some(m => m(path)), `${kind}: ${path}`).toBe(true)
    }
    for (const path of STATIC_SHELL) expect(exact.has(path) ? exact.get(path) : routed.some(m => m(path)), path).toBe(false)
  })
})

import type { FastifyInstance, FastifyReply } from 'fastify'
import { BOND_FAMILIES, bondFamilyPath } from '../services/bonds.ts'
import { allExplorerAssets } from '../services/explorerAssets.ts'
import { assetPagePath } from '../services/assetFamilies.ts'
import { allTags } from '../services/tagService.ts'
import { publicLists, publicListTags } from '../services/userListService.ts'
import { referendumTitles } from '../services/referendumTitleService.ts'
import { forumPost, forumReady } from '../services/forumStore.ts'
import { listDiscussions } from '../services/forumRead.ts'
import { getAccounts, getAssets, XC_DESTINATIONS } from '../services/explorerService.ts'
import { getReferenda } from '../services/governanceService.ts'
import { getPoolsIndex } from '../services/poolService.ts'
import { getOraclesOverview } from '../services/oracleService.ts'
import { LISTED_POST_KINDS } from '../services/forumRead.ts'
import { SUBJECT_ROUTES } from './routePages.ts'
import { PUBLIC_URL, SECURITY_SECTIONS, UNBOUNDED_PREFIXES, isThinArchivePost } from './seo.ts'
import { asJob } from '../services/runningJobs.ts'

// What the explorer offers a search engine, as a sitemap index plus one file per
// kind of thing. A sitemap is a discovery hint, not an inventory: the chain has
// tens of millions of block, extrinsic and event URLs, and listing them would
// spend a new site's small crawl allowance on the pages nobody searches for —
// the same pages robots.txt keeps crawlers out of entirely (UNBOUNDED_PREFIXES,
// which this file and robots.txt both read so they cannot disagree).
//
// Everything here is read live: the asset registry and the system tag index from
// memory, the public lists and their tags from the resident model ClickHouse
// loads at boot, the referendum titles from their own refreshed map, and the
// ranked account slice from the accounts directory.

const CHILD_SECTIONS = ['core', 'assets', 'pools', 'tags', 'governance', 'accounts'] as const
type Section = typeof CHILD_SECTIONS[number]

// The protocol's own ceilings, per file. A section that would exceed either is
// split into numbered parts rather than truncated — a sitemap that silently
// drops URLs is worse than one that is honestly long.
const MAX_URLS_PER_FILE = 50_000
const MAX_BYTES_PER_FILE = 50 * 1024 * 1024
// Fixed markup around one <url> entry and around the document, before escaping —
// escaping only ever lengthens a value, so these are counted generously enough
// that an entry can never be measured as smaller than it is written.
const ENTRY_OVERHEAD = '  <url>\n    <loc></loc>\n  </url>\n'.length + '\n    <lastmod></lastmod>'.length + 48
const DOCUMENT_OVERHEAD = 1024

// The accounts directory holds ~116,000 accounts and most of them have never
// held anything: a page per empty account is thin content that invites a crawler
// to conclude the site is mostly filler. Only the ranked head is advertised, and
// of it only the accounts that are someone — a name (identity, profile, contract)
// or a tag. An anonymous wallet's page is the most expensive page to render and
// the one nobody searches for by name.
//
// Kept small for a second reason: the directory page this reads is the whole
// bounded ranking plus a per-row sparkline and top-holding enrichment, so its
// cost scales with the page SIZE, not just with the offset — asking it for ten
// thousand rows took minutes. The rest of the directory is not lost to a
// crawler, it is one link away on /accounts.
export const SITEMAP_ACCOUNT_LIMIT = 500

const REBUILD_MS = 60 * 60 * 1000
// Long enough for the boot-time loaders the sections read to have finished. A
// request that arrives before the first build kicks one off itself, so this
// being generous costs nothing.
const FIRST_BUILD_DELAY_MS = 60_000

interface SitemapUrl { loc: string; lastmod?: string }

const XML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }
const xml = (s: string): string => s.replace(/[&<>"']/g, c => XML_ESCAPES[c])

// W3C Datetime, which is what the protocol asks for. Emitted ONLY where a real
// timestamp for that entity exists — a lastmod set to "now" because nothing
// better was to hand tells a crawler the whole site changed every time it looks,
// and Google only honours the field while it stays verifiably accurate.
function w3c(value: string | number | Date | null | undefined): string | undefined {
  if (value == null || value === '') return undefined
  const date = value instanceof Date ? value : new Date(typeof value === 'number' ? value : String(value).replace(' ', 'T') + (String(value).endsWith('Z') ? '' : 'Z'))
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined
}

function renderUrlSet(urls: SitemapUrl[]): string {
  const body = urls.map(u =>
    `  <url>\n    <loc>${xml(u.loc)}</loc>${u.lastmod ? `\n    <lastmod>${xml(u.lastmod)}</lastmod>` : ''}\n  </url>`).join('\n')
  // No <changefreq> and no <priority>: Google and Bing both state outright that
  // they ignore them, so they would be bytes that assert something nobody reads.
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`
}

// The newest <lastmod> a file states — the index's own lastmod for it, so a crawler
// re-reads only the files whose entries moved. ISO 8601 UTC strings order as text.
function newestLastmod(body: string): string | undefined {
  let newest: string | undefined
  for (const m of body.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)) if (!newest || m[1] > newest) newest = m[1]
  return newest
}

function renderIndex(files: string[], bodies?: ReadonlyMap<string, string>): string {
  const body = files.map(f => {
    const lastmod = bodies?.get(f) != null ? newestLastmod(bodies.get(f)!) : undefined
    return `  <sitemap>\n    <loc>${xml(`${PUBLIC_URL}/${f}`)}</loc>${lastmod ? `\n    <lastmod>${xml(lastmod)}</lastmod>` : ''}\n  </sitemap>`
  }).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</sitemapindex>\n`
}

// Splits a section that outgrew either ceiling, so the index gains
// `sitemap-accounts-2.xml` rather than the section losing its tail.
function paginate(section: Section, urls: SitemapUrl[]): Map<string, string> {
  const files = new Map<string, string>()
  let part: SitemapUrl[] = []
  let bytes = 0
  let index = 1
  const flush = () => {
    if (!part.length) return
    files.set(index === 1 ? `sitemap-${section}.xml` : `sitemap-${section}-${index}.xml`, renderUrlSet(part))
    part = []
    bytes = 0
    index++
  }
  for (const url of urls) {
    // Accumulated as the entries are added rather than by re-rendering the part
    // on every push: that is quadratic, and this runs over tens of thousands of
    // URLs. The per-entry cost is measured the way renderUrlSet writes it, and
    // ENTRY_OVERHEAD covers its fixed markup, so the running total is an upper
    // bound on the file — which is what a ceiling needs to be.
    const size = ENTRY_OVERHEAD + url.loc.length + (url.lastmod?.length ?? 0)
    if (part.length && (part.length >= MAX_URLS_PER_FILE || bytes + size > MAX_BYTES_PER_FILE - DOCUMENT_OVERHEAD)) flush()
    part.push(url)
    bytes += size
  }
  flush()
  if (!files.size) files.set(`sitemap-${section}.xml`, renderUrlSet([]))
  return files
}

// The hub pages, which exist regardless of what is on chain. Every one of them
// is a real route in explorer-ui/src/router.tsx.
const CORE_PATHS = [
  '/', '/activity', '/blocks', '/extrinsics', '/events', '/accounts', '/contracts', '/assets',
  '/governance', '/discussions', '/tags', '/tags/hydration', '/lists', '/omnipool', '/liquidity',
  '/hdx', '/hollar', '/intents', '/juicer', '/bil', ...BOND_FAMILIES.map(f => bondFamilyPath(f.key)), '/revenue', '/revenue/users', '/revenue/protocol', '/volume', '/oracles', '/security', '/mcp',
  // Each /security section is a page of its own (the router's SECURITY_SECTIONS).
  ...Object.keys(SECURITY_SECTIONS).map(s => `/security/${s}`),
]

// A pool worth a search result holds something: most of the chain's pools are
// unpriced dust, a page about nothing.
const SITEMAP_POOL_MIN_TVL_USD = 1_000

async function buildSections(): Promise<Map<string, string>> {
  const files = new Map<string, string>()
  for (const [name, urls] of Object.entries(await collect())) {
    for (const [file, body] of paginate(name as Section, urls)) files.set(file, body)
  }
  return files
}

async function collect(): Promise<Record<Section, SitemapUrl[]>> {
  const at = (path: string, lastmod?: string): SitemapUrl => ({ loc: `${PUBLIC_URL}${path}`, lastmod })
  const builtAt = new Date().toISOString()

  const core = CORE_PATHS.map(p => at(p))

  // Every asset the registry knows, including the ones with no price — the page
  // documents the asset either way. A priced asset's page states a price that
  // moves with every block, so it is dated by this build (the directory's prices
  // are at most minutes old); an unpriced one claims no date. The cross-chain
  // destinations are pages of their own (/asset/xc/<slug>). An entry another page
  // covers (assetFamilies.ts) is left out: a sitemap names canonical URLs only. A pool
  // share that leads its family is listed at its /pool page, whatever the pool holds.
  const priced = new Set((await getAssets().catch(() => [])).filter(a => a.price != null && !a.xcDestination).map(a => a.assetId))
  const assets = [
    ...allExplorerAssets().filter(a => [`/asset/${a.assetId}`, `/pool/${a.assetId}`].includes(assetPagePath(a.assetId))).map(a => at(assetPagePath(a.assetId), priced.has(a.assetId) ? builtAt : undefined)),
    ...XC_DESTINATIONS.map(d => at(`/asset/xc/${d.platform}`)),
  ]

  // Every pool holding at least SITEMAP_POOL_MIN_TVL_USD (XYK by its share token,
  // concentrated-liquidity pools by contract; the stableswaps are with the assets above), and every oracle
  // feed still in use.
  const index = await getPoolsIndex().catch(() => null)
  const pools = (index?.pools ?? [])
    .filter(p => p.tvlUsd != null && p.tvlUsd >= SITEMAP_POOL_MIN_TVL_USD)
    .flatMap(p => p.kind === 'uniswapv3' && p.address ? [at(`/pool/${p.address}`)] : p.kind === 'xyk' && p.poolId != null ? [at(`/pool/${p.poolId}`)] : [])
  const oracles = await getOraclesOverview().catch(() => null)
  pools.push(...(oracles?.feeds ?? []).filter(f => f.status !== 'retired').map(f => at(`/oracle/${f.feedId.split(':').map(encodeURIComponent).join(':')}`)))

  // System tags are code-defined; a public list's tags come from the list model
  // and are in the sitemap at the repo owner's explicit decision. A tag with no
  // members is a page about nothing, so it is left out.
  const tags = [
    ...allTags().filter(t => t.members.length > 0).map(t => at(`/tag/${t.tagId}`)),
    ...publicListTags().filter(t => t.memberCount > 0).map(t => at(`/tag/${t.tagId}`)),
    ...publicLists().map(l => at(`/list/${l.listId}`)),
  ]

  // Only referenda that actually have a titled record; the key is `pallet:index`.
  // Dated by their newest lifecycle event (the directory's own timestamp).
  const titles = await referendumTitles().catch(() => new Map<string, string>())
  const lastEvent = new Map((await getReferenda(Number.MAX_SAFE_INTEGER, 0).catch(() => [])).map(r => [`${r.pallet}:${r.index}`, w3c(r.timestamp)]))
  const governance = [...titles.keys()].flatMap(key => {
    const [pallet, index] = key.split(':')
    return (pallet === 'opengov' || pallet === 'democracy') && /^\d+$/.test(index ?? '')
      ? [at(`/referendum/${pallet}/${index}`, lastEvent.get(key))]
      : []
  })
  // Every visible discussion (a hidden one renders as a stub and is no page to
  // list), dated by its last activity — and every visible record of the
  // pre-OpenGov archive (a council motion, a tip, a treasury proposal…) that has
  // text of its own, each a page under /governance/<route>/<id>. A record with
  // none is the page template alone and is noindexed (isThinArchivePost).
  if (forumReady()) {
    governance.push(...listDiscussions({ offset: 0, limit: Number.MAX_SAFE_INTEGER }).rows.map(r => at(`/discussions/${r.postId}`, r.lastActivityAt)))
    const routeOfKind = new Map(Object.entries(SUBJECT_ROUTES).map(([route, s]) => [s.kind, { route, ...s }]))
    for (const kind of LISTED_POST_KINDS) {
      const subject = routeOfKind.get(kind)
      if (!subject) continue
      for (const r of listDiscussions({ kind, offset: 0, limit: Number.MAX_SAFE_INTEGER }).rows) {
        const id = r.postId.slice(subject.prefix.length + 1)
        const post = forumPost(r.postId)
        if (post && isThinArchivePost(post)) continue
        if (r.postId.startsWith(`${subject.prefix}:`) && subject.idRe.test(id)) governance.push(at(`/governance/${subject.route}/${id}`, r.lastActivityAt))
      }
    }
  }

  // The named or tagged accounts of the ranked head (see SITEMAP_ACCOUNT_LIMIT).
  // `lastBlock` is a block height, not a time, so no lastmod is claimed for these.
  const directory = await getAccounts(0, SITEMAP_ACCOUNT_LIMIT, 'value').catch(() => ({ rows: [] }))
  const accounts = directory.rows.flatMap(row => row.account && isSomeone(row.account) ? [at(`/account/${row.account.address}`)] : [])

  return { core, assets, pools, tags, governance, accounts }
}

/** An account that is someone: it carries a name (identity, profile, contract, system name) or a tag. */
export function isSomeone(a: { tag?: unknown; identity?: { display?: string | null } | null; profile?: { name?: string } | null; contractName?: string; displayName?: string }): boolean {
  return !!(a.tag || a.identity?.display || a.profile?.name || a.contractName || a.displayName)
}

let cache: Map<string, string> | null = null
let building = false

// Built in the background and served from memory, never built by a request. The
// account section reads the whole ranked directory, which is seconds of work on
// a cold cache; a crawler that asked for the sitemap and waited for that would
// time out, and a timed-out sitemap is reported to Search Console as a broken
// one. Until the first build lands the routes answer 503, which is a crawler's
// signal to come back rather than a claim that the sitemap is wrong.
async function rebuild(): Promise<void> {
  if (building) return
  building = true
  try {
    cache = await asJob('sitemap', buildSections)
  } catch (err) {
    // A stale sitemap still points at pages that exist, so the previous copy
    // stands rather than being cleared.
    console.error('[sitemap] rebuild failed:', err)
  } finally {
    building = false
  }
}

// robots.txt, written from the same two things the sitemap is: the canonical
// origin, and the one list of URL spaces crawlers are kept out of. Generated
// rather than shipped as a file so the Sitemap line follows the configured host
// instead of naming one host forever, and so a new activity slug closes itself
// the moment it is added to UNBOUNDED_PREFIXES.
const SESSION_ONLY = ['Disallow: /admin/', 'Disallow: /link-device']

export function robotsTxt(): string {
  const unbounded = [...UNBOUNDED_PREFIXES].map(prefix => `Disallow: /${prefix}/`)
  return [
    '# The entity pages - accounts, assets, tags, lists, referenda, pools and',
    '# every hub - are open, and the sitemap below advertises them.',
    '#',
    '# What is closed is the per-row history: one page per block, per extrinsic,',
    '# per event and per classified activity row is tens of millions of URLs that',
    '# exist and are worth serving to a reader, but that nobody searches for.',
    '# Google\'s guidance for a URL space this size is to keep crawlers out of it',
    '# rather than let it be crawled and dropped, so it is closed here and NOT',
    '# marked noindex: a disallowed URL is never fetched, so a noindex on it could',
    '# not be read, and shipping both is the one combination Google tells you not',
    '# to. Those pages still render a proper title and preview card - robots.txt',
    '# binds crawlers, and nearly every link preview is made by something that never',
    '# reads it. X is the exception (its own group below).',
    '',
    'User-agent: *',
    'Allow: /',
    '',
    ...unbounded,
    '',
    '# Session-only surfaces: a crawler carries no session, so these can only ever',
    '# be the logged-out teaser.',
    ...SESSION_ONLY,
    '',
    '# X draws the card of a shared link only if robots.txt lets Twitterbot read the',
    '# page and its picture, and it reads only pages somebody shared. A group naming a',
    '# crawler replaces `*` for it.',
    'User-agent: Twitterbot',
    ...SESSION_ONLY,
    'Allow: /',
    '',
    '# Exa\'s crawler renders every account page in a headless browser, so each',
    '# visit fires the page\'s whole set of per-account API reads, and it returns to',
    '# every account many times a day. Account pages are closed to it alone. A group',
    '# naming a crawler replaces `*` for it, so this one restates every rule above.',
    'User-agent: ExaSearchBot',
    'Disallow: /account/',
    ...unbounded,
    ...SESSION_ONLY,
    'Allow: /',
    '',
    `Sitemap: ${PUBLIC_URL}/sitemap.xml`,
    '',
  ].join('\n')
}

export async function sitemapRoutes(fastify: FastifyInstance): Promise<void> {
  // NOT at registration: the asset registry, the system tag index and the list
  // model are all loaded during startup, and a build that ran before them would
  // cache a sitemap containing the static hub pages and nothing else — for an
  // hour, and to a crawler that has no way to know it was early.
  const first = setTimeout(() => { void rebuild() }, FIRST_BUILD_DELAY_MS)
  first.unref()
  const timer = setInterval(() => { void rebuild() }, REBUILD_MS)
  timer.unref()
  fastify.addHook('onClose', async () => { clearTimeout(first); clearInterval(timer) })

  const send = (reply: FastifyReply, body: string) => reply
    .type('application/xml; charset=utf-8')
    // Set explicitly: the server-wide cache-control hook only stamps replies
    // that carry none, and its /explorer rule would not match this path anyway.
    .header('cache-control', 'public, max-age=3600')
    .send(body)

  fastify.get('/robots.txt', async (_req, reply) =>
    reply.type('text/plain; charset=utf-8').header('cache-control', 'public, max-age=3600').send(robotsTxt()))

  fastify.get('/sitemap.xml', async (_req, reply) => {
    if (!cache) { void rebuild(); return reply.status(503).send({ error: 'Sitemap not built yet' }) }
    return send(reply, renderIndex([...cache.keys()], cache))
  })

  fastify.get('/sitemap-:name.xml', async (req, reply) => {
    if (!cache) { void rebuild(); return reply.status(503).send({ error: 'Sitemap not built yet' }) }
    const { name } = req.params as { name: string }
    const body = cache.get(`sitemap-${name}.xml`)
    if (!body) return reply.status(404).send({ error: 'No such sitemap' })
    return send(reply, body)
  })
}

export const __testing = { collect, paginate, renderUrlSet, renderIndex, w3c, rebuild, CORE_PATHS, reset: () => { cache = null }, UNBOUNDED_PREFIXES }

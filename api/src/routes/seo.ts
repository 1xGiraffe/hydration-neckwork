import type { FastifyInstance, FastifyReply } from 'fastify'
import { BOND_FAMILIES, bondFamilyPath } from '../services/bonds.ts'
import { routePage, SUBJECT_ROUTES } from './routePages.ts'
import { pageApiReads } from './pageReads.ts'
import { ogImagePath, ogVersion, type OgCadence } from './ogImage.ts'
import { chunkPreloadLink } from './routePreloads.ts'
import { iconPreconnectLinks } from './pagePreconnects.ts'
import { accountRef, directoryKnowsAccount, knownIndexedRawHead, peekAssetsDirectory, resolveDisplayAccountId, xcDestinationBySlug } from '../services/explorerService.ts'
import { normalizeAddress, hydrationAddress, polkadotAddress } from '../services/addressIdentity.ts'
import { BOND_SALES, BOND_SALE_TRADES, BOND_SALE_TRADES_BY_EXTRINSIC, bondSaleTradeKey, displayDescriptor, knownExplorerAsset, allExplorerAssets, isStableswapShareToken } from '../services/explorerAssets.ts'
import { assetPagePath } from '../services/assetFamilies.ts'
import { getTag as getSystemTag, allTags } from '../services/tagService.ts'
import { publicTagById, publicListSummary } from '../services/userListService.ts'
import { referendumTitleFor, isGenericReferendumTitle, highestReferendumIndex } from '../services/referendumTitleService.ts'
import { getPlatformVolume } from '../services/volumeHistory.ts'
import { forumGeneration, forumPost, forumReady, forumThreadCounts, type ForumPostMeta } from '../services/forumStore.ts'
import { listDiscussions } from '../services/forumRead.ts'
import { referendumStatusSnapshot } from '../services/governanceService.ts'
import { pendingBestHeight } from '../services/pendingHeadService.ts'
import { peekHdxDashboard } from '../services/hdxService.ts'
import { peekPoolsIndex, type PoolListEntry } from '../services/poolService.ts'
import { peekCached } from '../services/cache.ts'
import { emojiNameFor } from '../services/omniwatchIdentity.ts'
import { v3PoolName, type V3Registry } from '../services/uniswapV3Service.ts'
import { PAGE_TITLES, SITE_NAME, accountTitle, shortAddress, assetTitle, blockTitle, documentTitle, eventTitle, extrinsicTitle, holdersTitle, journeyTitle, listTitle, poolTitle, postTitle, referendumTitle, rowTitle, securityTitle, tagTitle, xcDestinationTitle } from './pageTitles.ts'

// The explorer is a client-rendered SPA: nginx answers every page URL with one
// static index.html, and the real title only appears once React has run. That is
// fine for a reader and useless for everything that reads HTML without executing
// it — every link shared to Telegram, Slack, X or Discord previews as the same
// generic card, and a search engine has to spend a render pass before it learns
// what the page even is.
//
// This route answers those same page URLs with that same shell, with one thing
// changed: a <head> that describes the page. nginx proxies an allowlist of route
// shapes here and falls back to the static file if this is unavailable (see
// explorer-ui/nginx.conf), so the worst case is exactly today's behaviour.
//
// Every lookup below is an in-memory Map read — the asset registry, the system
// tag index, the resident list model, identities, the referendum titles. None of
// them touches ClickHouse, which is what makes it safe to put this in the path
// of every HTML request. The one figure-bearing page, /volume, reads a resident
// snapshot of the page's own cached payload (see volumeSnapshot below) — never
// awaited on the request path.

// The canonical origin every absolute URL here is built on — a sitemap <loc>
// and an og:url are invalid relative. Compose passes EXPLORER_PUBLIC_URL through
// as an empty string when it is unset, which `??` would accept as a value, so
// blank falls back to the default too.
export const PUBLIC_URL = (process.env.EXPLORER_PUBLIC_URL?.trim() || 'https://hydration-explorer.neckwork.net').replace(/\/+$/, '')
const DEFAULT_DESCRIPTION = 'Explore Hydration: accounts, assets, pools, governance and cross-chain activity, block by block.'

// The shell is read from the UI container rather than the filesystem: the api
// image does not carry the built bundle, and the bundle's asset hashes change on
// every UI deploy.
//
// Bundle-identity handshake: the UI image writes its entry chunk's hash into an
// nginx include at build time ($bundle_id, explorer-ui/Dockerfile), and every
// page request nginx proxies here carries it as X-Bundle-Id (seo_page.conf, which
// also keys its cache on it). A cached shell is served only while it references
// /assets/index-<id>.js — the bundle the nginx that asked is serving. A mismatch
// (a UI deploy since the shell was read) refetches at once, single-flight; if the
// container still answers with a different bundle (the old one during the swap),
// loadShell throws and the route answers 502, which nginx turns into its own
// static index.html (@spa) — never a shell whose chunks that nginx does not have.
// A matching shell is re-read in the background once it is a minute old (index.html
// can change under one entry id), and a mismatch is remembered for 1.5 s so a burst
// during the swap costs one fetch. Without the header (a direct request) the shell
// is re-read on the same short TTL.
const SHELL_URL = process.env.EXPLORER_SHELL_URL ?? 'http://hydration-neckwork-explorer-ui:80/index.html'
const SHELL_TTL_MS = 60_000
// A mismatch is remembered this long per bundle id, so a burst arriving while the
// UI container still serves the other bundle (the seconds of a swap) costs one
// fetch, not one per wave of requests.
const SHELL_MISMATCH_TTL_MS = 1_500
let shell: { html: string; at: number } | null = null
// The UI build's route-chunks.json (explorer-ui/vite.config.ts), read beside the
// shell: per lazily loaded page, the chunks its first render needs beyond the
// entry. Kept only while it names the entry the shell it came with loads.
const ROUTE_CHUNKS_URL = process.env.EXPLORER_ROUTE_CHUNKS_URL ?? SHELL_URL.replace(/index\.html$/, 'route-chunks.json')
export interface RouteChunks { entry: string; pages: Record<string, string[]> }
let routeChunks: RouteChunks | null = null
const CHUNK_FILE_RE = /^assets\/[A-Za-z0-9_.-]{1,120}\.(?:js|css)$/
const PAGE_NAME_RE = /^[A-Za-z0-9]{1,60}$/

// Anything malformed is dropped whole: a page without preloads is today's page.
export function parseRouteChunks(raw: unknown): RouteChunks | null {
  if (!raw || typeof raw !== 'object') return null
  const { entry, pages } = raw as { entry?: unknown; pages?: unknown }
  if (typeof entry !== 'string' || !/^assets\/index-[A-Za-z0-9_-]{4,64}\.js$/.test(entry)) return null
  if (!pages || typeof pages !== 'object') return null
  const out: Record<string, string[]> = Object.create(null)
  for (const [name, files] of Object.entries(pages as Record<string, unknown>)) {
    if (!PAGE_NAME_RE.test(name) || !Array.isArray(files) || files.length > 60) return null
    if (!files.every(f => typeof f === 'string' && CHUNK_FILE_RE.test(f))) return null
    out[name] = files as string[]
  }
  return { entry, pages: out }
}

async function fetchRouteChunks(): Promise<RouteChunks | null> {
  try {
    const res = await fetch(ROUTE_CHUNKS_URL, { signal: AbortSignal.timeout(2_000) })
    return res.ok ? parseRouteChunks(await res.json()) : null
  } catch {
    return null
  }
}

/** The route-chunk manifest, if the one held belongs to this shell. */
export function routeChunksFor(html: string): RouteChunks | null {
  return routeChunks && html.includes(`/${routeChunks.entry}`) ? routeChunks : null
}
let shellInflight: Promise<string> | null = null
let mismatch: { bundleId: string; until: number } | null = null

// The id nginx sends is the hash part of the entry chunk name (Vite's
// `index-<hash>.js`); anything else is ignored rather than spliced into a match.
const BUNDLE_ID_RE = /^[A-Za-z0-9_-]{4,64}$/
export function bundleIdFromHeader(value: unknown): string | null {
  const v = Array.isArray(value) ? value[0] : value
  return typeof v === 'string' && BUNDLE_ID_RE.test(v.trim()) ? v.trim() : null
}
export function shellMatchesBundle(html: string, bundleId: string): boolean {
  return html.includes(`/assets/index-${bundleId}.js`)
}

export class ShellBundleMismatch extends Error {}

function fetchShell(): Promise<string> {
  // One fetch at a time: a burst of page loads past the TTL (or right after a UI
  // deploy) must not become a burst of requests at the UI container.
  shellInflight ??= (async () => {
    try {
      const res = await fetch(SHELL_URL, { signal: AbortSignal.timeout(2_000) })
      if (!res.ok) throw new Error(`shell ${res.status}`)
      const html = await res.text()
      if (!html.includes('</head>')) throw new Error('shell has no head')
      const chunks = await fetchRouteChunks()
      routeChunks = chunks && html.includes(`/${chunks.entry}`) ? chunks : null
      shell = { html, at: Date.now() }
      return html
    } finally {
      shellInflight = null
    }
  })()
  return shellInflight
}

export async function loadShell(bundleId: string | null = null): Promise<string> {
  const now = Date.now()
  const fresh = shell != null && now - shell.at < SHELL_TTL_MS
  if (shell && bundleId && shellMatchesBundle(shell.html, bundleId)) {
    // The entry id matches, but index.html can still change under the same id (its
    // head, meta or a non-entry chunk): past the TTL it is re-read in the background,
    // single-flight, while the matching copy is served.
    if (!fresh) fetchShell().catch(err => console.error('[seo] background shell refresh failed:', err))
    return shell.html
  }
  if (shell && !bundleId && fresh) return shell.html
  if (bundleId && mismatch && mismatch.bundleId === bundleId && now < mismatch.until) {
    throw new ShellBundleMismatch(`shell does not reference /assets/index-${bundleId}.js (checked ${now - (mismatch.until - SHELL_MISMATCH_TTL_MS)} ms ago)`)
  }
  let html: string
  try {
    html = await fetchShell()
  } catch (err) {
    // A stale shell still renders the app correctly for the seconds it takes the
    // UI container to come back — but only if it is the bundle the asking nginx
    // serves. Otherwise (and on a cold start) the route answers 502 and nginx
    // serves its own static file.
    if (shell && (!bundleId || shellMatchesBundle(shell.html, bundleId))) {
      console.error('[seo] shell refresh failed, serving the last good copy:', err)
      return shell.html
    }
    throw err
  }
  if (bundleId && !shellMatchesBundle(html, bundleId)) {
    mismatch = { bundleId, until: Date.now() + SHELL_MISMATCH_TTL_MS }
    throw new ShellBundleMismatch(`shell does not reference /assets/index-${bundleId}.js`)
  }
  return html
}

// Injected values are page data — a tag's name, an account's identity, a
// referendum's title — and some of those are written by users. They land inside
// attributes, so every one of them is escaped, including the single quote.
const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
const esc = (s: string): string => s.replace(/[&<>"']/g, c => ESCAPES[c])

// Collapses to one line and trims to a length a search result actually shows,
// cutting at a word boundary so a description never ends mid-word.
function clamp(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  const cut = flat.slice(0, max - 1)
  const lastSpace = cut.lastIndexOf(' ')
  return `${(lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`
}

const num = (n: number): string => n.toLocaleString('en-US')
// Local copy of explorerService's own test for a genuine H160 display form; not
// exported there, and one regex is cheaper than widening that module's surface.
const EVM_RE = /^0x[0-9a-f]{40}$/

export interface PageMeta {
  title: string
  description: string
  // Whether this page's URL class is one robots.txt keeps crawlers out of —
  // the unbounded spaces, one page per block, per extrinsic, per event, per
  // activity row. It does NOT emit a robots meta tag: a disallowed URL is never
  // fetched, so a noindex on it could not be read anyway, and Google's own
  // guidance is to pick one mechanism per URL rather than both. It is carried
  // here so `sitemapExcluded` and explorer-ui/public/robots.txt are derived from
  // one list instead of drifting apart.
  //
  // The head is still rendered for these pages, because robots.txt binds
  // crawlers and nothing else: a transaction link pasted into Telegram, Slack or
  // X is unfurled by a fetcher that never reads it, and that preview is the
  // whole reason these routes are in the allowlist.
  crawlerExcluded?: boolean
  // The id in this URL names nothing: a malformed address, an asset the registry
  // does not have, a tag that is neither a system tag nor a public list's, a
  // referendum past the highest one that exists. The app answers 200 with its
  // "not found" panel — a SPA has no way to answer otherwise — so the page is a
  // soft 404, which Google counts against the site. `noindex` is the documented
  // remedy for exactly this, and it is safe to emit HERE because these routes
  // are not the ones robots.txt closes: a crawler reaches them, reads the tag,
  // and drops them. Only set where absence is KNOWN, never where a lookup was
  // merely unavailable — an empty registry must not noindex every asset.
  notFound?: boolean
  // The entity's key facts, as label/value pairs, rendered into the body as
  // plain HTML. Two jobs: everything that does not run JavaScript — Bing
  // unreliably, every AI crawler, every chat unfurler — otherwise receives an
  // empty <div id="root">, and an account's OTHER address forms are different
  // strings that appear nowhere else, so pasting one into a search engine
  // matches nothing.
  facts?: [string, string][]
  // The page's own heading in the server-rendered body, when it reads better than
  // the title (which is written for a search result). Absent: the title.
  heading?: string
  // A forum post's opening paragraphs as plain text (blank-line separated) — a
  // referendum's or a discussion's description — for the server-rendered body.
  bodyText?: string
  // Where the canonical should point when that is NOT this URL — two routes
  // rendering one page, or several views of it. Absent means "this URL".
  canonicalPath?: string
  // Trail for the BreadcrumbList, page itself excluded — [label, path] pairs.
  crumbs?: [string, string][]
  // A forum post's page is an article: its card carries og:type article and the
  // dates (ISO 8601) a reader's unfurler shows beside the title. Absent: a website.
  article?: { publishedTime: string; modifiedTime: string | null }
  // The page's own schema.org entity, as JSON-LD beside the breadcrumb: a
  // discussion is a DiscussionForumPosting, a referendum an Article. Plain data,
  // JSON-escaped where it is written.
  entity?: Record<string, unknown>
  // A page with no content of its own, kept out of the index with `noindex` (its
  // links are still followed) and never listed in the sitemap. Two kinds:
  // - an archive governance record with no text (isThinArchivePost);
  // - a well-formed address the chain has never shown: no name, no tag, and no row
  // in the account directory, which holds every account ever seen whether it
  // holds anything now or not. Any string of the right shape is a URL, so the
  // account pages are an unbounded space, and the page for an address nobody
  // ever used is empty — thin content a crawler should not spend on, and Google
  // judges a site by. Kept out of the index with `noindex` (its links are still
  // followed); an account that is someone, or that the directory knows, stays
  // indexable — a pasted address is how most readers search for one. Set only
  // where the ranking is in hand (directoryKnowsAccount): a cold cache says
  // nothing about the account.
  thin?: boolean
  // What a chat shows of a shared link, where that should differ from the search result:
  // og:title (never with the site's name, which unfurlers print beside it from
  // og:site_name) and og:description. Absent: the title and description above.
  share?: { title?: string; description?: string }
  // When the preview picture changes (ogImage.ts); absent: daily.
  picture?: OgCadence
  // A session-only surface that IS reachable logged out — the notification
  // centre and the API-token page, which a crawler only ever sees as the
  // logged-out teaser. Kept out of the index with a robots meta tag rather than
  // robots.txt, so the tag can be read; never listed in the sitemap.
  sessionOnly?: boolean
}

// Hub pages: fixed copy, no lookup. Keyed by the exact path.
const HUBS: Record<string, { title: string; description: string }> = {
  '/': { title: PAGE_TITLES['/'], description: DEFAULT_DESCRIPTION },
  '/activity': { title: PAGE_TITLES['/activity'], description: 'Everything that happens on Hydration, newest first: swaps, transfers, liquidity, lending, cross-chain transfers, staking and votes.' },
  '/blocks': { title: PAGE_TITLES['/blocks'], description: 'The newest Hydration blocks as they are produced: how many extrinsics and events each holds, its time and the collator that authored it.' },
  '/extrinsics': { title: PAGE_TITLES['/extrinsics'], description: 'Every extrinsic sent to Hydration, newest first: its call, who signed it, whether it succeeded and its fee. Filter by call, result or origin.' },
  '/events': { title: PAGE_TITLES['/events'], description: 'Every event the Hydration runtime emits, newest first, with its values and the extrinsic behind it. Filter by pallet and event name.' },
  '/accounts': { title: PAGE_TITLES['/accounts'], description: 'Every account on Hydration with its value, holdings, health factor, supplied and borrowed sums, trading volume and activity, sortable by each.' },
  '/contracts': { title: PAGE_TITLES['/contracts'], description: 'Every EVM contract deployed on Hydration: who deployed it and when, whether its source is verified, its value, transactions and logs.' },
  '/assets': { title: PAGE_TITLES['/assets'], description: 'Every asset on Hydration with its price, 24-hour and 7-day change, holders, 24-hour volume and the value held here, sortable by each.' },
  '/governance': { title: PAGE_TITLES['/governance'], description: 'What Hydration is deciding now: open referenda with their approval, support and time left, technical committee motions, treasury spending and voting records.' },
  '/discussions': { title: PAGE_TITLES['/discussions'], description: 'Ideas before they become referenda, and the debate around them: every thread of the Hydration governance forum, the most recently active first.' },
  '/tags': { title: PAGE_TITLES['/tags'], description: 'Hydration accounts by name: the built-in tags for exchanges, protocol pots, pools and treasuries, and public lists to subscribe to.' },
  '/tags/hydration': { title: PAGE_TITLES['/tags/hydration'], description: 'The protocol\u2019s own accounts: Omnipool, treasury, staking, money market and the pallet pots behind them.' },
  '/lists': { title: PAGE_TITLES['/lists'], description: 'Public lists of named Hydration accounts: who made each one, how many tags and accounts it holds, and how many people subscribe to it.' },
  '/omnipool': { title: PAGE_TITLES['/omnipool'], description: 'The Omnipool: one pool for every listed asset, each paired with H2O. Weights and caps, TVL, volume, fees to liquidity providers and APR.' },
  '/liquidity': { title: PAGE_TITLES['/liquidity'], description: 'Liquidity across the Omnipool, stableswap and XYK pools on Hydration, with each pool\u2019s TVL and 24-hour volume.' },
  '/hdx': { title: PAGE_TITLES['/hdx'], description: 'HDX, Hydration’s native token: price, supply and who holds it, staking and locks, upcoming unlocks and treasury buybacks.' },
  '/hollar': { title: PAGE_TITLES['/hollar'], description: 'HOLLAR, Hydration’s own stablecoin: its price against the $1 peg since launch, supply, holders, stability-module collateral and borrowing.' },
  '/juicer': { title: PAGE_TITLES['/juicer'], description: 'Juicer: deposit GETH or tBTC and earn in the same asset through a leveraged PRIME loop. APY, capacity, leverage, positions and withdrawals.' },
  '/bil': { title: PAGE_TITLES['/bil'], description: 'Brazilian Invoice Loans: HOLLAR lent on invoices at a fixed 18% APY for 60 days. NAV, capacity, maturity ladder, redemption queue and holders.' },
  // One hub per bond family (bonds.ts BOND_FAMILIES): /hollar-bonds, …
  ...Object.fromEntries(BOND_FAMILIES.map(f => [bondFamilyPath(f.key), { title: f.title, description: f.description }])),
  '/intents': { title: PAGE_TITLES['/intents'], description: 'Limit orders and DCA intents on Hydration, settled by the ICE solver: the open book, how fills are matched or routed, execution quality and top traders.' },
  '/revenue': { title: PAGE_TITLES['/revenue'], description: 'User Revenue, what people earn net of what they pay, and Protocol Revenue, what Hydration itself earns: live, by day, week, month and all time.' },
  '/revenue/users': { title: PAGE_TITLES['/revenue/users'], description: 'What people earn on Hydration, net of the interest and fees they pay: liquidity, lending, farming, yield-bearing tokens and staking, with top earners.' },
  '/revenue/protocol': { title: PAGE_TITLES['/revenue/protocol'], description: 'Where Hydration’s own income comes from: HOLLAR interest, trading fees, borrowing and liquidations, who pays the most, and what goes to stakers.' },
  '/volume': { title: PAGE_TITLES['/volume'], description: 'How much is traded on Hydration, day by day: every trade counted once, then split by venue, with the top pools, assets and traders.' },
  '/oracles': { title: PAGE_TITLES['/oracles'], description: 'The prices Hydration reads: money-market, stableswap peg, DIA, push and EMA feeds, who delivers them, how fresh they are and how far from the market.' },
  '/security': { title: PAGE_TITLES['/security'], description: 'What protects Hydration right now: how much of each limit is used, what is frozen or paused, whether bridged tokens are backed, and who holds each switch.' },
  '/mcp': { title: PAGE_TITLES['/mcp'], description: 'Connect Claude, Cursor or another AI agent to Hydration: one read-only MCP endpoint for accounts, prices, trades, pools and governance.' },
}

// Session-only pages a logged-out reader (and so a crawler) can still open.
// /admin/ and /link-device are closed in robots.txt instead and do not come
// through here — one mechanism per URL.
const SESSION_PAGES: Record<string, { title: string; description: string }> = {
  '/notifications': { title: PAGE_TITLES['/notifications'], description: 'Get told when an account moves, a price is crossed, a loan nears liquidation or a vote opens on Hydration, by browser push or on Telegram.' },
  '/api-tokens': { title: PAGE_TITLES['/api-tokens'], description: 'Create a token for the Hydration Data API: REST access to balances, trades, pools, prices and governance, from the first block to the last.' },
  // Personal: the referenda the reader's own accounts have not voted on, their votes and locks.
  '/governance/me': { title: PAGE_TITLES['/governance/me'], description: 'The referenda your accounts still have to vote on, how you voted, the HDX your votes lock and the day each lock ends.' },
  // The proposal wizard (it signs with a connected wallet).
  '/governance/propose': { title: PAGE_TITLES['/governance/propose'], description: 'Propose a Hydration referendum step by step: describe it, build the call, store its preimage, choose a track and submit it from your wallet.' },
  // The editor for a new forum discussion (signed in).
  '/discussions/new': { title: PAGE_TITLES['/discussions/new'], description: 'Write to the Hydration governance forum: an idea before it becomes a referendum, a question for the community, or a debate. Drafts stay in your browser.' },
}

const CRUMB_GOVERNANCE: [string, string] = ['Governance', '/governance']

/** A forum post's page head from the in-memory store: its title and excerpt, never a hidden item's text. */
// The author of a forum post as schema.org names a person: the account's best-known
// name (else its short address) and its page, or an imported author's legacy name.
function postAuthor(post: ForumPostMeta): Record<string, unknown> | null {
  if (post.authorAccountId) {
    const ref = accountRef(resolveDisplayAccountId(post.authorAccountId))
    const name = ref.profile?.name || ref.identity?.display || shortAddress(ref.address)
    return { '@type': 'Person', name, url: `${PUBLIC_URL}/account/${ref.address}` }
  }
  return post.authorLegacyName ? { '@type': 'Person', name: post.authorLegacyName } : null
}

const iso = (ms: number | null | undefined): string | undefined => (ms ? new Date(ms).toISOString() : undefined)

// Kept to what the page itself states: Google reads a DiscussionForumPosting's
// author, date and text, and counts its comments.
function postingEntity(post: ForumPostMeta, path: string, headline: string): Record<string, unknown> {
  const author = postAuthor(post)
  const comments = forumThreadCounts(post.postId)?.comments ?? 0
  return {
    '@type': 'DiscussionForumPosting',
    headline,
    url: `${PUBLIC_URL}${path}`,
    ...(author ? { author } : {}),
    ...(iso(post.createdAt) ? { datePublished: iso(post.createdAt) } : {}),
    ...(iso(post.editedAt) ? { dateModified: iso(post.editedAt) } : {}),
    text: post.excerpt.trim() || headline,
    interactionStatistic: { '@type': 'InteractionCounter', interactionType: 'https://schema.org/CommentAction', userInteractionCount: comments },
  }
}

/**
 * A record of the pre-OpenGov governance archive (a motion, a tip, a proposal…)
 * that carries no text of its own: its body is empty and its title is the
 * placeholder the archive gave it ("Tech. Comm. motion 462") or a tip's bare
 * reason ("Discussion #153", a link). Its page is the template and nothing else,
 * so it is kept out of the index and out of the sitemap (PageMeta.thin).
 */
export function isThinArchivePost(post: ForumPostMeta): boolean {
  return !post.bodyText?.trim()
}

function forumPageMeta(postId: string, fallbackTitle: string, about: string, crumbs: [string, string][], posting = false, archive = false): PageMeta {
  if (!forumReady()) return unknownYet(crumbs)
  const post = forumPost(postId)
  if (!post) return missing(crumbs)
  // A hidden or deleted item renders as a stub: no title or text of its own reaches the head.
  if (post.hidden || post.deleted) return { title: fallbackTitle, description: `${fallbackTitle} — hidden by moderation.`, notFound: true, crumbs }
  return {
    ...(archive && isThinArchivePost(post) ? { thin: true } : {}),
    title: postTitle(post.title, fallbackTitle),
    ...(post.bodyText ? { bodyText: post.bodyText } : {}),
    // The title stands beside it; a short opening is told what it opens.
    description: clamp(post.excerpt.trim().length >= 80 ? post.excerpt : `${post.excerpt.trim()} ${about}`),
    picture: 'text',
    crumbs,
    ...(post.createdAt ? { article: { publishedTime: new Date(post.createdAt).toISOString(), modifiedTime: post.editedAt ? new Date(post.editedAt).toISOString() : null } } : {}),
    ...(posting ? { entity: postingEntity(post, `/discussions/${postId}`, postTitle(post.title, fallbackTitle)) } : {}),
  }
}

// Each referendum's lifecycle word ('deciding', 'confirming', 'executed', …) for the
// share card, and its track, by the referendum directory's own rule over the same
// lifecycle summaries (referendumStatusSnapshot), which are read again only when a
// lifecycle event or an enactment landed — so a refresh while nothing moved is one
// mark read — by a refresh nothing awaits: the head is built synchronously from
// memory. Until the first copy lands a card simply carries no status.
let referendumStatuses: Map<string, string> | null = null
// Each OpenGov referendum's track, copied out of the same snapshot.
let referendumTracks: Map<string, string> = new Map()
let referendumStatusesAt = 0
const REFERENDUM_STATUS_MS = 60_000

export function refreshReferendumStatuses(now = Date.now()): void {
  if (now - referendumStatusesAt < REFERENDUM_STATUS_MS) return
  referendumStatusesAt = now
  referendumStatusSnapshot().then(({ statuses, tracks }) => {
    referendumStatuses = statuses
    referendumTracks = new Map([...tracks].map(([key, track]) => [key, track.name.replace(/_/g, ' ')] as [string, string]))
  }).catch(err => { console.error('[seo] referendum status snapshot failed:', err) })
}

/** For tests: install the status map directly (null clears it). */
export function setReferendumStatusesForTest(m: Map<string, string> | null): void {
  referendumStatuses = m
  referendumStatusesAt = m ? Date.now() : 0
}

// /volume's figures: the routed volume per window, the 24 hours' trades, and
// the 7 days' top pools and assets, exactly as the page's cards and tables
// state them. Copied out of getPlatformVolume's own cached payload — the one
// the page reads, so this never asks ClickHouse anything the page would not —
// by a refresh nothing awaits (refreshVolumeSnapshot). Until the first copy
// lands the page keeps its fixed copy, like every hub.
interface VolumeSnapshot {
  asOf: string | null
  d1: number; d7: number; d30: number
  trades1: number
  topPools: [string, number][]
  topAssets: [string, number][]
}
let volumeSnapshot: VolumeSnapshot | null = null
let volumeSnapshotAt = 0
const VOLUME_SNAPSHOT_MS = 300_000

export function refreshVolumeSnapshot(now = Date.now()): void {
  if (now - volumeSnapshotAt < VOLUME_SNAPSHOT_MS) return
  volumeSnapshotAt = now
  getPlatformVolume('30d').then(v => {
    if (!v) return
    volumeSnapshot = {
      asOf: v.asOf,
      d1: v.routed.d1.volumeUsd, d7: v.routed.d7.volumeUsd, d30: v.routed.d30.volumeUsd,
      trades1: v.routedTrades.d1,
      topPools: v.topPools.slice(0, 5).map(p => [p.name, p.volume7dUsd]),
      topAssets: v.topAssets.slice(0, 5).map(a => [a.asset.symbol, a.volume7dUsd]),
    }
  }).catch(err => { console.error('[seo] volume snapshot failed:', err) })
}

// The page's own USD scale ($2.58M, $412k, $950), so a figure reads the same here as on screen.
function usd(n: number): string {
  const a = Math.abs(n)
  const sig = (x: number) => String(parseFloat(x.toPrecision(3)))
  if (a >= 1e9) return `$${sig(n / 1e9)}B`
  if (a >= 1e6) return `$${sig(n / 1e6)}M`
  if (a >= 1e3) return `$${sig(n / 1e3)}k`
  return `$${Math.round(n)}`
}

// A price as the page's PriceUsd states it: no decimals from $1,000, one in the
// hundreds, two from $1, four below (three significant digits once that rounds to 0).
function priceUsd(n: number): string {
  const a = Math.abs(n)
  if (a >= 999.5) return `$${Math.round(n).toLocaleString('en-US')}`
  if (a >= 100) return `$${parseFloat(n.toFixed(1))}`
  if (a >= 1) return `$${n.toFixed(2)}`
  if (a >= 0.0001) return `$${n.toFixed(4)}`
  return `$${parseFloat(n.toPrecision(3))}`
}

// The current figures a page's own reads already computed, looked up in the caches
// those reads filled (peek only: a head never builds one). Absent: no figure.
const assetRowsById = new WeakMap<readonly unknown[], Map<number, NonNullable<ReturnType<typeof peekAssetsDirectory>>[number]>>()
function assetFigures(id: number) {
  const rows = peekAssetsDirectory()
  if (!rows) return null
  let byId = assetRowsById.get(rows)
  if (!byId) { byId = new Map(rows.filter(r => !r.xcDestination).map(r => [r.assetId, r])); assetRowsById.set(rows, byId) }
  return byId.get(id) ?? null
}

function poolEntry(match: (e: PoolListEntry) => boolean): PoolListEntry | null {
  return peekPoolsIndex()?.pools.find(match) ?? null
}

function volumeMeta(): PageMeta {
  const hub = HUBS['/volume']
  const s = volumeSnapshot
  if (!s) return { ...hub, crumbs: [CRUMB_HOME] }
  const ranked = (rows: [string, number][]) => rows.map(([name, v]) => `${name} ${usd(v)}`).join(', ')
  return {
    title: hub.title,
    description: clamp(`Trading volume on Hydration: ${usd(s.d1)} routed in the last 24 hours, ${usd(s.d7)} over 7 days and ${usd(s.d30)} over 30 days, by venue, pool and asset.`),
    facts: [
      ['Routed volume · 24H', usd(s.d1)],
      ['Routed volume · 7D', usd(s.d7)],
      ['Routed volume · 30D', usd(s.d30)],
      ['Trades · 24H', num(s.trades1)],
      ...(s.topPools.length ? [['Top pools · 7D', ranked(s.topPools)] as [string, string]] : []),
      ...(s.topAssets.length ? [['Top assets · 7D', ranked(s.topAssets)] as [string, string]] : []),
      ...(s.asOf ? [['Through', `${s.asOf.slice(0, 13).replace('T', ' ')}:00 UTC`] as [string, string]] : []),
    ],
    crumbs: [CRUMB_HOME],
  }
}

// /hdx's headline figures, from the dashboard the warm-up keeps built (peek only).
function hdxMeta(): PageMeta {
  const hub = HUBS['/hdx']
  const d = peekHdxDashboard()
  if (!d) return { ...hub, crumbs: [CRUMB_HOME] }
  const hdx = (n: number) => `${usd(n).slice(1)} HDX`
  const staked = d.locks.types.find(t => t.key === 'staking')?.totalHdx ?? null
  return {
    title: hub.title,
    description: clamp(`HDX, Hydration's native token: ${d.price != null ? `${priceUsd(d.price)}, ` : ''}${hdx(d.supply.totalHdx)} in existence across ${num(d.supply.holders)} holders${staked ? `, ${hdx(staked)} staked` : ''}. Who holds it, locks and buybacks.`),
    facts: [
      ...(d.price != null ? [['Price', priceUsd(d.price)] as [string, string]] : []),
      ['Supply', hdx(d.supply.totalHdx)],
      ['Holders', num(d.supply.holders)],
      ...(staked ? [['Staked', hdx(staked)] as [string, string]] : []),
    ],
    crumbs: [CRUMB_HOME],
  }
}

// Every fixed path this describes. nginx must route each one here — a path
// left out of its allowlist is served the bare static shell however good its
// copy is (/volume shipped that way); api/tests/seoHead.test.ts pins the two.
export const FIXED_PAGE_PATHS = [...Object.keys(HUBS), ...Object.keys(SESSION_PAGES)]

export const SECURITY_SECTIONS: Record<string, string> = {
  'cross-chain': 'Cross-chain', wormhole: 'Wormhole', omnipool: 'Omnipool',
  'money-market': 'Money market', freezes: 'Freezes', ledger: 'Ledger', guardians: 'Guardians',
}
const SECURITY_ABOUT: Record<string, string> = {
  'cross-chain': 'what caps the value entering and leaving the chain, and how much of each limit is used.',
  wormhole: 'whether every bridged token still has custody behind it, and what is in flight.',
  omnipool: 'what the pool allows in each block, and when a breaker turned a trade away.',
  'money-market': 'its solvency, bad debt and liquidations, and how much sits close to one.',
  freezes: 'which calls and assets are switched off right now, and since when.',
  ledger: 'every pause, freeze, lockdown and limit change on the record, newest first.',
  guardians: 'who can pause, freeze or change each limit, and what can never be paused.',
}

// One page per block, per extrinsic, per event, per activity row — tens of
// millions of URLs that exist, are worth serving, and that nobody searches for.
// robots.txt keeps crawlers out of them (see PageMeta.crawlerExcluded) and the
// sitemap never lists them. Exported so those two are written from this list
// rather than from a second copy of it.
export const UNBOUNDED_PREFIXES = new Set([
  'block', 'extrinsic', 'event', 'dca', 'intent', 'journey',
  'swap', 'transfer', 'cross-chain', 'cross-chain-swap', 'add-liquidity', 'remove-liquidity', 'create-pool', 'destroy-pool',
  'claim-rewards', 'claim-referral-rewards', 'collect-fees', 'rebalance', 'compound',
  'lend', 'withdraw', 'borrow', 'repay', 'liquidate', 'staking', 'vote',
  'otc-place', 'otc-pull', 'otc-fill', 'bond-issue', 'bond-redeem',
  'intent-place', 'intent-fill', 'intent-cancel', 'intent-expire', 'intent-dca-trade',
  'juicer-deposit', 'juicer-withdraw', 'juicer-unwind', 'juicer-settle', 'juicer-claim', 'juicer-claim-surplus', 'juicer-harvest', 'juicer-rebalance', 'juicer-delever', 'juicer-lever', 'juicer-unlever',
  'bil-deposit', 'bil-redeem', 'bil-cancel', 'bil-settle', 'bil-claim', 'bil-reinvest', 'bil-interest', 'bil-principal', 'bil-draw', 'bil-repay',
])

// The product's name for each activity family, keyed by its URL slug, with what
// that one row's page states. These are the words the explorer's own rows and
// tab titles use (explorer-ui's SLUG_LABEL, LIQ_LABELS, BOND_LABELS and
// intentLabel): a DCA, an OTC order and an ICE intent are written in capitals,
// a swap intent is a limit order, and an OTC cancellation is a pull. A title
// built by capitalising the slug spelled them "Dca", "Otc fill" and "Intent
// place", which is a product no one would recognise. Block, extrinsic, event,
// DCA and intent pages name themselves in their own branches.
export const ACTIVITY_PAGES: Record<string, { label: string; about: string }> = {
  swap: { label: 'Swap', about: 'the assets exchanged, the route it took, the price and the fee' },
  transfer: { label: 'Transfer', about: 'the asset, the amount, the sender and the recipient' },
  'cross-chain': { label: 'Cross-chain transfer', about: 'the asset and amount, the chain it came from or went to, and how it got there' },
  'cross-chain-swap': { label: 'Cross-chain swap', about: 'the asset sold on Hydration, the asset delivered on the other chain, who received it and how it got there' },
  'add-liquidity': { label: 'Add liquidity', about: 'the pool, the assets deposited and the shares received' },
  'remove-liquidity': { label: 'Remove liquidity', about: 'the pool, the shares redeemed and the assets withdrawn' },
  'create-pool': { label: 'Create pool', about: 'the pool created, its assets and its initial liquidity' },
  'destroy-pool': { label: 'Destroy pool', about: 'the pool removed and the liquidity it returned' },
  'claim-rewards': { label: 'Claim rewards', about: 'the rewards paid out, the position they came from and who received them' },
  'claim-referral-rewards': { label: 'Claim referral rewards', about: 'the referral rewards paid out and who received them' },
  'collect-fees': { label: 'Collect fees', about: 'the fees collected from a liquidity position and who received them' },
  rebalance: { label: 'Rebalance vault', about: 'the vault rebalanced and the liquidity it moved' },
  compound: { label: 'Compound', about: 'the vault whose positions\' fees were collected and reinvested, and the fees' },
  lend: { label: 'Supply', about: 'the money-market reserve supplied, the amount and the account' },
  withdraw: { label: 'Withdraw', about: 'the money-market reserve withdrawn from, the amount and the account' },
  borrow: { label: 'Borrow', about: 'the money-market reserve borrowed from, the amount and the account' },
  repay: { label: 'Repay', about: 'the money-market debt repaid, the amount and the account' },
  liquidate: { label: 'Liquidate', about: 'the position liquidated, the collateral taken, the debt covered and the liquidator' },
  staking: { label: 'Staking', about: 'the staking action, the amount of HDX and the account' },
  vote: { label: 'Vote', about: 'the referendum, the side, the conviction and the voter' },
  'otc-place': { label: 'OTC order placed', about: 'the OTC order placed, its assets, amounts and price' },
  'otc-pull': { label: 'OTC order pulled', about: 'the OTC order pulled and what it returned to its owner' },
  'otc-fill': { label: 'OTC order filled', about: 'the OTC order filled, the amounts exchanged and who filled it' },
  'bond-issue': { label: 'Bond issued', about: 'the bond issued, the amount and the account' },
  'bond-redeem': { label: 'Bond redeemed', about: 'the bond redeemed, the amount and the account' },
  'intent-place': { label: 'Limit order placed', about: 'the ICE intent placed, its assets, amounts and owner' },
  'intent-fill': { label: 'Limit order filled', about: 'the ICE intent filled, the amounts settled and the solver that filled it' },
  'intent-cancel': { label: 'Limit order cancelled', about: 'the ICE intent cancelled and what it returned to its owner' },
  'intent-expire': { label: 'Limit order expired', about: 'the ICE intent that expired and what it returned to its owner' },
  'intent-dca-trade': { label: 'DCA intent trade', about: 'one trade of a DCA intent: what it sold, what it bought and at what price' },
  'juicer-deposit': { label: 'Juicer deposit', about: 'the collateral deposited into the Juicer vault, the shares it minted and the depositor' },
  'juicer-withdraw': { label: 'Juicer withdrawal requested', about: 'the vault shares put into escrow, the request number and when its unwind can start' },
  'juicer-unwind': { label: 'Juicer withdrawal unwinding', about: 'the withdrawal whose unwind started and the collateral it is owed' },
  'juicer-settle': { label: 'Juicer withdrawal settled', about: 'the part of a withdrawal that settled and the collateral it released' },
  'juicer-claim': { label: 'Juicer withdrawal claimed', about: 'the settled collateral claimed and who received it' },
  'juicer-claim-surplus': { label: 'Juicer surplus claimed', about: 'the HOLLAR a finished withdrawal\'s later loop proceeds paid its owner' },
  'juicer-harvest': { label: 'Juicer harvest', about: 'the yield harvested from the PRIME loop and compounded into the vault, and the protocol share' },
  'juicer-rebalance': { label: 'Juicer rebalance', about: 'the vault\'s money-market LTV before and after, and the HOLLAR put into the PRIME loop' },
  'juicer-delever': { label: 'Juicer debt repaid', about: 'the PRIME loop\'s health factor before and after the keepers reduced its exposure' },
  'juicer-lever': { label: 'Juicer loop levered', about: 'the HOLLAR the PRIME loop borrowed and the ICE intent that swaps it into PRIME' },
  'juicer-unlever': { label: 'Juicer loop unlevered', about: 'the PRIME the loop withdrew and the ICE intent that swaps it back to HOLLAR to repay' },
  'bil-deposit': { label: 'BIL deposit', about: 'the HOLLAR deposited into the Brazilian Invoice Loans vault, the BIL it minted and the depositor' },
  'bil-redeem': { label: 'BIL redemption requested', about: 'the uBIL put into the redemption queue and the request number' },
  'bil-cancel': { label: 'BIL redemption cancelled', about: 'the unsettled uBIL a cancelled redemption request returned' },
  'bil-settle': { label: 'BIL redemption settled', about: 'the queued uBIL a settlement rate-locked and the HOLLAR it fixed for the request' },
  'bil-claim': { label: 'BIL redemption claimed', about: 'the settled HOLLAR claimed, the uBIL that claim burned, and who received it' },
  'bil-reinvest': { label: 'BIL reinvested', about: 'the HOLLAR the BIL vault reinvested in a new fixed-rate Decentral position' },
  'bil-interest': { label: 'Decentral interest received', about: 'the fixed interest a matured Decentral position paid the BIL vault' },
  'bil-principal': { label: 'Decentral principal returned', about: 'the principal a matured Decentral position returned to the BIL vault' },
  'bil-draw': { label: 'Decentral draw', about: 'the HOLLAR the Decentral borrower drew from the lending pool to finance invoice receivables' },
  'bil-repay': { label: 'Decentral repayment', about: 'the HOLLAR the Decentral borrower repaid into the lending pool' },
}

const BOND_ACT_PAGES: Record<string, { label: string; about: string }> = {
  Purchase: { label: 'Bond purchase', about: 'the bonds bought in the issuer’s sale, what was paid and the yield it locked in to maturity' },
  Rollover: { label: 'Bond rollover', about: 'the older bonds rolled into the new round, the rate and the yield it locked in' },
  SaleOpen: { label: 'Bond sale opened', about: 'the issuer’s sale of the bond, its size and price' },
  SaleClose: { label: 'Bond sale closed', about: 'the issuer’s sale withdrawn and the unsold bonds it returned' },
  SellBack: { label: 'Bond sold back', about: 'the bonds sold back into the issuer’s LBP sale and what they fetched' },
}
/**
 * The bond act an activity URL names (an OTC order's place / pull / fill, an LBP
 * swap), from the registry's sale read; null for any other row. An id is
 * `<block>-<extrinsic>` or `<block>-e<event>`.
 */
export function bondSaleActPage(slug: string, id: string): { label: string; about: string } | null {
  const m = /^(\d+)-(e?)(\d+)$/.exec(id)
  if (!m) return null
  const block = Number(m[1]), n = Number(m[3]), byEvent = m[2] === 'e'
  const at = (b: number, x: number | null, e: number | null) => b === block && (byEvent ? e === n : x === n)
  const sales = [...BOND_SALES.values()].flat()
  let act: string | null = null
  if (slug === 'swap') {
    // `<block>-e<event>` names the trade row's own event; `<block>-<extrinsic>` the
    // extrinsic's trade, a bond act when every fill in it is the same one.
    const hits = byEvent ? [BOND_SALE_TRADES.get(bondSaleTradeKey(block, n))].filter(h => h != null) : BOND_SALE_TRADES_BY_EXTRINSIC.get(`${block}:x${n}`) ?? []
    const acts = new Set(hits.map(h => (h.sale.fills[h.fill].side === 'sell' ? 'SellBack' : 'Purchase')))
    if (acts.size === 1) act = [...acts][0]
  } else if (slug === 'otc-fill') {
    const s = sales.find(x => x.venue === 'otc' && x.fills.some(f => at(f.block, f.extrinsicIndex, f.eventIndex)))
    if (s) act = s.kind === 'rollover' ? 'Rollover' : 'Purchase'
  } else if (slug === 'otc-place') {
    if (sales.some(x => x.venue === 'otc' && x.openedEvent && at(x.openedBlock, x.openedEvent.extrinsicIndex, x.openedEvent.eventIndex))) act = 'SaleOpen'
  } else if (slug === 'otc-pull') {
    if (sales.some(x => x.venue === 'otc' && x.closedBlock != null && x.closedEvent && at(x.closedBlock, x.closedEvent.extrinsicIndex, x.closedEvent.eventIndex))) act = 'SaleClose'
  }
  return act ? BOND_ACT_PAGES[act] : null
}

const CRUMB_HOME: [string, string] = ['Home', '/']
const CRUMB_ACTIVITY: [string, string] = ['Activity', '/activity']

// A page this recognises the shape of but cannot describe, because the index it
// would have read has not loaded. Deliberately NOT marked notFound: "absent from
// an empty index" is not evidence of absence, and marking it would noindex every
// asset, tag and referendum page on the site the moment a refresh failed.
const unknownYet = (crumbs: [string, string][]): PageMeta =>
  ({ title: SITE_NAME, description: DEFAULT_DESCRIPTION, crumbs })

// A page whose id is KNOWN to name nothing. See PageMeta.notFound.
const missing = (crumbs: [string, string][]): PageMeta =>
  ({ title: SITE_NAME, description: DEFAULT_DESCRIPTION, notFound: true, crumbs })

// Blocks past the newest known head that a page may still legitimately name: the
// indexer follows finality, a wallet links a block it just saw, and the pending
// head can trail a restart. Far below what a fabricated number overshoots by.
const HEAD_SLACK_BLOCKS = 1_000

/** Whether a block height is past the chain, as far as memory can tell (false when it cannot). */
export function beyondHead(height: number | null, head = Math.max(knownIndexedRawHead(), pendingBestHeight())): boolean {
  return height != null && head > 0 && height > head + HEAD_SLACK_BLOCKS
}

// The height of a `<height>-<index>` id (an extrinsic's or event's); null for a hash.
const heightOf = (id: string): number | null => (/^\d{1,15}-\d{1,6}$/.test(id) ? Number(id.split('-')[0]) : null)

// A tag's or list's own note where it says enough for a description, else the page's words with the note after them.
const noted = (note: string | null | undefined, words: string): string => clamp(note && note.trim().length >= 80 ? note : `${words} ${note ?? ''}`)

export function pageMeta(path: string): PageMeta {
  const clean = path.length > 1 ? path.replace(/\/+$/, '') : path
  if (clean === '/volume') return volumeMeta()
  if (clean === '/hdx') return hdxMeta()
  const session = SESSION_PAGES[clean]
  if (session) return { ...session, sessionOnly: true, crumbs: [CRUMB_HOME] }
  const hub = HUBS[clean]
  // The Revenue overview's two subpages sit under it in the trail.
  if (hub) {
    return {
      ...hub,
      crumbs: clean === '/' ? [] : clean.startsWith('/revenue/') ? [CRUMB_HOME, ['Revenue', '/revenue']]
        : clean.startsWith('/governance/') || clean === '/discussions' ? [CRUMB_HOME, CRUMB_GOVERNANCE] : [CRUMB_HOME],
    }
  }

  const parts = clean.replace(/^\//, '').split('/').filter(Boolean)
  const [head, a, b] = parts

  // A route whose id space is unbounded describes itself from the id alone —
  // no lookup, because there is nothing a Map could add to "block 14,871,261".
  // The one thing memory CAN say is that a height is beyond the chain: past the
  // newest head this process has seen (indexed or pending) by more than the
  // finality lag could explain. Unknown head (0): nothing is claimed.
  if (head === 'block' && a) {
    if (!/^\d{1,15}$/.test(a) || beyondHead(Number(a))) return missing([CRUMB_HOME, ['Blocks', '/blocks']])
    return { title: blockTitle(Number(a)), share: { title: `Block ${num(Number(a))}` }, description: `Hydration block ${num(Number(a))}: when it was produced and by whom, every extrinsic with its signer and result, and the events it emitted.`, crawlerExcluded: true, crumbs: [CRUMB_HOME, ['Blocks', '/blocks']] }
  }
  if (head === 'extrinsic' && a) {
    if (beyondHead(heightOf(a))) return missing([CRUMB_HOME, ['Extrinsics', '/extrinsics']])
    return { title: extrinsicTitle(a), description: `Hydration extrinsic ${a}: call, origin, signer, fee, result and the events it emitted.`, crawlerExcluded: true, crumbs: [CRUMB_HOME, ['Extrinsics', '/extrinsics']] }
  }
  if (head === 'event' && a) {
    if (beyondHead(heightOf(a))) return missing([CRUMB_HOME, ['Events', '/events']])
    return { title: eventTitle(a), description: `Hydration runtime event ${a}, with its decoded arguments and the extrinsic that emitted it.`, crawlerExcluded: true, crumbs: [CRUMB_HOME, ['Events', '/events']] }
  }

  // A DCA is a SCHEDULE, not a single fill: /dca/<id> is the schedule's page,
  // /dca/<height>-e<index> is one of its executions, and the extrinsic form
  // /dca/<height>-<index> is the scheduling extrinsic, which the app resolves to
  // the schedule it created. One word — "DCA 37917" — could not say which.
  if (head === 'dca' && a) {
    const crumbs: [string, string][] = [CRUMB_HOME, CRUMB_ACTIVITY]
    if (/^\d+$/.test(a)) {
      return { title: `DCA schedule #${a}`, description: `DCA schedule #${a} on Hydration — what it sells and buys, how often, its budget and progress, and every execution it has made.`, crawlerExcluded: true, crumbs }
    }
    if (/^\d+-e\d+$/.test(a)) {
      return { title: rowTitle('DCA execution', a), description: `DCA execution ${a} on Hydration — one execution of a DCA schedule: what it sold, what it bought, at what price, and the schedule it belongs to.`, crawlerExcluded: true, crumbs }
    }
    return { title: rowTitle('DCA order', a), description: `The DCA schedule Hydration extrinsic ${a} set up — what it sells and buys, how often, and its executions.`, crawlerExcluded: true, crumbs }
  }
  // An ICE intent's order page: a limit order or a DCA intent, addressed by its
  // u128 id. Which of the two it is takes a ClickHouse read this route does not
  // make, so the description names both.
  if (head === 'intent' && a) {
    // The low 64 bits of the id are the order's number, as its page shows it.
    const name = /^\d{1,39}$/.test(a) ? `ICE intent #${BigInt(a) & 0xffff_ffff_ffff_ffffn}` : `ICE intent ${a}`
    return { title: name, description: `${name} on Hydration: a limit order or DCA intent. What it asks for, how much has filled, who placed it and how the solver settled it.`, crawlerExcluded: true, crumbs: [CRUMB_HOME, CRUMB_ACTIVITY] }
  }

  // A cross-chain transfer by its message id, while it is still on its way.
  if (head === 'journey' && a) {
    return { title: journeyTitle(a), description: 'A cross-chain transfer to or from Hydration: where it was sent, the bridge it crosses, and how far it has got.', crawlerExcluded: true, crumbs: [CRUMB_HOME, CRUMB_ACTIVITY] }
  }

  if (head === 'account' && a) {
    const normalized = normalizeAddress(a)
    // Pure parsing, no index behind it, so this one is always knowable.
    if (!normalized) return missing([CRUMB_HOME, ['Accounts', '/accounts']])
    const ref = accountRef(resolveDisplayAccountId(normalized.accountId))
    const name = ref.contractName || ref.profile?.name || ref.identity?.display || ref.tag?.name || null
    const shown = ref.address
    // The title keeps the truncated address every explorer shows, and the client
    // sets the same string on hydration so the two never disagree. The full
    // address is what gets MATCHED, and it is already in the URL, the
    // description and the body below — a title is not where it has to live.
    //
    // One account answers to several strings that share no prefix — the Polkadot
    // SS58, the Hydration SS58, the 32-byte account id, and an H160 where there
    // is one — so each is stated rather than left to be derived.
    const forms: [string, string][] = []
    const evm = EVM_RE.test(shown) ? shown : null
    if (evm) forms.push(['EVM (H160)', evm])
    const polkadot = polkadotAddress(ref.accountId)
    const hydration = hydrationAddress(ref.accountId)
    for (const [label, value] of [['Polkadot (SS58)', polkadot], ['Hydration (SS58)', hydration], ['Account ID', ref.accountId]] as [string, string][]) {
      if (value && value !== evm) forms.push([label, value])
    }
    // A deployed contract's page is its source, ABI and calls before it is a
    // wallet's, so its copy says what it is rather than listing a wallet's tabs.
    const contract = ref.isContract === true
    const thin = !name && !contract && !ref.tag && !ref.displayName && directoryKnowsAccount(ref.accountId) === false
    return {
      ...(thin ? { thin: true } : {}),
      title: accountTitle(name, shown),
      description: contract
        ? `${name ?? 'EVM contract'} on Hydration (${shown}) — a deployed contract: its verified source, calls, events, balances and history.`
        : name
          ? `${name} on Hydration (${shown}) — balances, liquidity, lending, trading volume and history, and governance votes.`
          : `Hydration account ${shown} — balances, liquidity, lending, trading volume and history, and governance votes.`,
      // A chat's reader wants the name on the card, which for most accounts is their emoji's.
      share: {
        title: accountTitle(name ?? ref.emojiName ?? emojiNameFor(ref.emoji) ?? 'Account', shown),
        description: contract
          ? 'A contract on Hydration: its source, calls and events, what it holds and its value over time.'
          : 'What this Hydration account holds, lends, trades and votes on, and its value over time.',
      },
      facts: [...(name ? [['Name', name] as [string, string]] : []), ...forms],
      // One account answers at every one of those strings, so each URL names the
      // one form the app canonicalises to and the sitemap lists: the H160 of an EVM
      // account, else the Polkadot SS58.
      canonicalPath: `/account/${shown}`,
      crumbs: [CRUMB_HOME, ['Accounts', '/accounts']],
    }
  }

  // /asset/xc/<slug> — a cross-chain swap destination, an asset Hydration never
  // holds. The list is a constant in memory, so a slug it lacks is KNOWN to name
  // nothing; a slug that is an alias (the symbol, the name) canonicalises to the
  // platform key the app links by.
  if (head === 'asset' && a === 'xc' && b) {
    const xcCrumbs: [string, string][] = [CRUMB_HOME, ['Assets', '/assets']]
    const dest = xcDestinationBySlug(b)
    if (!dest) return missing(xcCrumbs)
    // "Zcash (ZEC) on Zcash" is a stutter: the chain is named only where it
    // adds something the asset's name did not already say.
    const where = dest.name === dest.chainName ? '' : ` on ${dest.chainName}`
    return {
      title: xcDestinationTitle(dest.symbol),
      share: { title: `Swap from Hydration into ${dest.symbol}` },
      description: `${dest.name} (${dest.symbol})${where} — a cross-chain swap destination reachable from Hydration: its reference price and the swaps that delivered it.`,
      facts: [['Symbol', dest.symbol], ['Name', dest.name], ['Chain', dest.chainName]],
      ...(b !== dest.platform ? { canonicalPath: `/asset/xc/${dest.platform}` } : {}),
      crumbs: xcCrumbs,
    }
  }

  if ((head === 'asset' || head === 'holders') && a && a !== 'xc') {
    const id = Number(a)
    const assetCrumbs: [string, string][] = [CRUMB_HOME, ['Assets', '/assets']]
    if (!(Number.isFinite(id) && knownExplorerAsset(id))) {
      // An empty registry means "cannot say", so absence is only claimed when
      // there is a loaded registry to be absent from. Either way this returns
      // rather than falling through — the catch-all below means "unknown URL",
      // which this is not.
      return allExplorerAssets().length > 0 ? missing(assetCrumbs) : unknownYet(assetCrumbs)
    }
    {
      const asset = displayDescriptor(id)
      const holders = head === 'holders'
      // An entry of a family (GIGAHDX, aDOT, a pool share) is a view of the family's page.
      const page = assetPagePath(id)
      const f = assetFigures(id)
      const figures: [string, string][] = f ? [
        ...(f.price != null ? [['Price', priceUsd(f.price)] as [string, string]] : []),
        ...(f.amountUsd != null ? [['Value held on Hydration', usd(f.amountUsd)] as [string, string]] : []),
        ...(f.holderCount != null ? [['Holders', num(f.holderCount)] as [string, string]] : []),
      ] : []
      const figureText = figures.length ? ` — ${figures.map(([k, v]) => k === 'Price' ? v : k === 'Holders' ? `${v} holders` : `${v} held`).join(', ')}` : ''
      return {
        ...(holders || page !== `/asset/${id}` ? { canonicalPath: page } : {}),
        heading: asset.name && asset.name !== asset.symbol ? `${asset.symbol} — ${asset.name}` : asset.symbol,
        // `name` is null for a registry entry that carries only a symbol.
        facts: [['Symbol', asset.symbol], ...(asset.name ? [['Name', asset.name] as [string, string]] : []), ['Asset ID', String(id)], ...figures] as [string, string][],
        // Without a name the symbol stands alone, never next to the word "null".
        title: holders ? holdersTitle(asset.symbol) : assetTitle(asset.symbol, asset.name),
        share: { title: holders ? `${asset.symbol} holders` : asset.name && asset.name !== asset.symbol ? `${asset.symbol} · ${asset.name}` : `${asset.symbol} on Hydration` },
        description: holders
          ? clamp(`Who holds ${asset.symbol}${asset.name && asset.name !== asset.symbol ? ` (${asset.name})` : ''} on Hydration${f?.holderCount ? `: ${num(f.holderCount)} ${f.holderCount === 1 ? 'account' : 'accounts'}` : ''}, largest first, with each one\u2019s balance, its value and its share of the total.`)
          : clamp(`${asset.name && asset.name !== asset.symbol ? `${asset.name} (${asset.symbol})` : asset.symbol} on Hydration${figureText}: price, volume, liquidity, holders, pools and recent trades.`),
        crumbs: [CRUMB_HOME, ['Assets', '/assets']],
      }
    }
  }

  if (head === 'tag' && a) {
    // A system tag and a public list's tag share this URL space; both resolve
    // from memory, and a private list's tag resolves to neither — it gets the
    // generic shell, exactly as its page shows a logged-out reader nothing.
    const system = getSystemTag(a)
    const listTag = system ? null : publicTagById(a)
    const tag = system ?? listTag
    if (tag) {
      const count = tag.members.length + (listTag?.foreign.length ?? 0)
      const note = 'note' in tag && tag.note ? tag.note : null
      const accounts = `${num(count)} ${count === 1 ? 'account' : 'accounts'}`
      return {
        title: tagTitle(tag.name, count),
        heading: tag.name,
        share: { title: `${tag.name} · ${accounts}` },
        facts: [['Tag', tag.name], ['Accounts', num(count)], ...(note ? [['Note', note] as [string, string]] : [])],
        description: noted(note, !tag.members.length ? `${tag.name} — ${accounts} on other chains.` : `${tag.name} on Hydration — ${accounts}, ${count === 1 ? 'with its' : 'their combined'} value over time, holdings, trading volume, activity and governance votes.`),
        crumbs: [CRUMB_HOME, ['Tags', '/tags']],
      }
    }
    // Either it does not exist, or it belongs to a private list — the page shows
    // a logged-out reader nothing either way, so it is never worth indexing.
    // Guarded on the index having loaded, for the same reason the asset branch
    // is: absent from an empty index is not absent.
    const tagCrumbs: [string, string][] = [CRUMB_HOME, ['Tags', '/tags']]
    return allTags().length > 0 ? missing(tagCrumbs) : unknownYet(tagCrumbs)
  }

  if (head === 'list' && a) {
    const list = publicListSummary(a)
    if (list) {
      return {
        title: listTitle(list.name),
        heading: list.name,
        description: noted(list.note, `${list.name} — a public account list on Hydration with ${num(list.tagCount)} ${list.tagCount === 1 ? 'tag' : 'tags'} across ${num(list.accountCount)} ${list.accountCount === 1 ? 'account' : 'accounts'}.`),
        crumbs: [CRUMB_HOME, ['Lists', '/lists']],
      }
    }
    // No guard: a list is public or it is not, and "no public lists exist" is a
    // real answer meaning every /list/ URL is unviewable to a crawler.
    return missing([CRUMB_HOME, ['Lists', '/lists']])
  }

  // A discussion: /discussions/<post id> (s<uid> for an imported one).
  if (head === 'discussions' && a && parts.length === 2) {
    const crumbs: [string, string][] = [CRUMB_HOME, CRUMB_GOVERNANCE, ['Discussions', '/discussions']]
    if (!/^[A-Za-z0-9]{1,40}$/.test(a)) return missing(crumbs)
    return forumPageMeta(a, 'Discussion', 'A discussion in the Hydration governance forum: the post, its comments and the accounts that wrote them.', crumbs, true)
  }

  if (head === 'governance' && a) {
    const route = parts.length === 4 ? `${parts[1]}/${parts[2]}` : parts.length === 3 ? parts[1] : ''
    const subject = Object.hasOwn(SUBJECT_ROUTES, route) ? SUBJECT_ROUTES[route] : undefined
    const id = parts[parts.length - 1]
    if (subject && id) {
      const crumbs: [string, string][] = [CRUMB_HOME, CRUMB_GOVERNANCE]
      if (!subject.idRe.test(id)) return missing(crumbs)
      return forumPageMeta(`${subject.prefix}:${id}`, `${subject.label} ${id.length > 20 ? `${id.slice(0, 10)}…` : `#${id}`}`, `${subject.label} in the archive of Hydration governance: what was proposed, by whom, and what was said about it.`, crumbs, false, true)
    }
  }

  if (head === 'referendum' && (a === 'opengov' || a === 'democracy') && b) {
    const index = Number(b)
    if (Number.isFinite(index)) {
      const label = a === 'opengov' ? 'OpenGov' : 'Democracy'
      const highest = highestReferendumIndex(a)
      // null = the titles have not loaded, so there is no range to be outside.
      // A referendum the chain has and the forum has not described yet is a page all the same.
      refreshReferendumStatuses()
      if (index < 0 || (highest != null && index > highest && !referendumStatuses?.has(`${a}:${index}`))) {
        return missing([CRUMB_HOME, ['Governance', '/governance']])
      }
      const title = referendumTitleFor(a, index)
      const named = title && !isGenericReferendumTitle(title) ? title : null
      // The description post's plain-text excerpt (hostile text, escaped by renderHead), when it is shown.
      const post = forumReady() ? forumPost(`${a}:${index}`) : null
      const shown = post && !post.hidden && !post.deleted ? post : null
      const excerpt = shown ? shown.excerpt.trim() : ''
      // The verdict leads the card's text, in the page's word, so a link shared mid-vote says where it stands.
      const status = referendumStatuses?.get(`${a}:${index}`) ?? null
      const word = status === 'executed' || status === 'passed' ? 'approved' : status === 'not passed' ? 'rejected' : status
      const verdict = word ? `${word.charAt(0).toUpperCase()}${word.slice(1)}. ` : ''
      const track = referendumTracks.get(`${a}:${index}`)
      return {
        title: referendumTitle(a, index, title),
        // `/referendum/opengov/0433` is the same referendum as `/…/433`.
        ...(b !== String(index) ? { canonicalPath: `/referendum/${a}/${index}` } : {}),
        share: { title: `${a === 'opengov' ? 'Referendum' : 'Democracy referendum'} #${index}${named ? `: ${named}` : ''}` },
        // Its status and its tally move while its text stands still.
        picture: 'text',
        description: clamp(excerpt.length >= 60 ? `${verdict}${excerpt}`
          : `${verdict}Hydration ${label} referendum #${index}${track ? ` on the ${track} track` : ''}: what it does, how each account voted, and the aye and nay votes behind it.`),
        heading: named ?? `${label} referendum #${index}`,
        entity: {
          '@type': 'Article',
          headline: referendumTitle(a, index, title),
          url: `${PUBLIC_URL}/referendum/${a}/${index}`,
          image: `${PUBLIC_URL}/og-image.png`,
          ...(shown && postAuthor(shown) ? { author: postAuthor(shown) } : {}),
          ...(iso(shown?.createdAt) ? { datePublished: iso(shown?.createdAt) } : {}),
          ...(iso(shown?.editedAt) ? { dateModified: iso(shown?.editedAt) } : {}),
          ...(excerpt ? { description: clamp(excerpt) } : {}),
        },
        ...(status ? {
          facts: [
            ['Referendum', `${label} #${index}`], ['Status', status],
            ...(track ? [['Track', track] as [string, string]] : []),
          ] as [string, string][],
        } : {}),
        ...(shown?.bodyText ? { bodyText: shown.bodyText } : {}),
        crumbs: [CRUMB_HOME, ['Governance', '/governance']],
      }
    }
  }

  // /oracle/<feed>: a DIA key (dia:<contract>:<KEY>, its slash arriving as a path
  // separator), an EMA pair (ema:<source>:<a>-<b>) or a feed contract. Described
  // from the id and the in-memory registry alone.
  if (head === 'oracle' && a) {
    const oracleCrumbs: [string, string][] = [CRUMB_HOME, ['Oracles', '/oracles']]
    const id = parts.slice(1).join('/')
    const dia = /^dia:(0x[0-9a-f]{40}):(.{1,64})$/i.exec(id)
    if (dia) {
      return { title: `${dia[2]} · DIA oracle`, description: `The DIA ${dia[2]} price feed on Hydration — every update, its cadence and staleness, who pushes it and which markets and pools read it.`, facts: [['DIA key', dia[2]], ['Contract', dia[1].toLowerCase()]], crumbs: oracleCrumbs }
    }
    const ema = /^ema:([a-z0-9]{1,8}):(\d{1,10})-(\d{1,10})$/.exec(id)
    if (ema) {
      const sym = (n: string) => knownExplorerAsset(Number(n)) ? displayDescriptor(Number(n)).symbol : `#${n}`
      const pair = `${sym(ema[3])}/${sym(ema[2])}`
      return { title: `${pair} · EMA oracle`, description: `The ${pair} EMA oracle pair on Hydration (source ${ema[1]}) — its Short and Day averages, its updates and what reads it.`, facts: [['Source', ema[1]], ['Pair', pair]], crumbs: oracleCrumbs }
    }
    if (EVM_RE.test(id.toLowerCase())) {
      return { ...(id !== id.toLowerCase() ? { canonicalPath: `/oracle/${id.toLowerCase()}` } : {}), title: `Oracle ${id.slice(0, 6)}…${id.slice(-4)}`, description: `Hydration oracle feed ${id.toLowerCase()} — its value over time, updates, cadence and the markets and pools that read it.`, facts: [['Contract', id.toLowerCase()]], crumbs: oracleCrumbs }
    }
    return missing(oracleCrumbs)
  }

  if (head === 'pool' && a) {
    const poolCrumbs: [string, string][] = [CRUMB_HOME, ['Liquidity', '/liquidity']]
    // A concentrated-liquidity pool is addressed by its contract address, which
    // the registry has no entry for; it gets the generic pool copy.
    if (EVM_RE.test(a.toLowerCase())) {
      const address = a.toLowerCase()
      // Named from the pool index, else the v3 registry, as either cache holds it.
      const entry = poolEntry(e => e.address === address)
      const registry = peekCached<V3Registry>('uniswap-v3:registry')
      const registered = registry?.pools.get(address)
      const name = entry?.name ?? (registered ? v3PoolName(registered) : null)
      const canonical = a !== address ? { canonicalPath: `/pool/${address}` } : {}
      // A loaded registry names every pool any factory announced: an address it
      // lacks is no pool. Without one, nothing is claimed.
      if (!name && registry && registry.pools.size > 0) return missing(poolCrumbs)
      if (!name) return { ...canonical, title: 'Pool', description: 'A Hydration concentrated-liquidity pool — its reserves, volume, fees and providers.', crumbs: poolCrumbs }
      return {
        ...canonical,
        title: poolTitle(name),
        share: { title: `${name} pool` },
        heading: `${name} pool`,
        description: clamp(`${name}, a concentrated-liquidity (Uniswap v3) pool on Hydration${entry?.tvlUsd != null ? ` holding ${usd(entry.tvlUsd)}` : ''} — its price range, liquidity, volume, fees and positions.`),
        facts: [['Pool', name], ['Contract', address], ...(entry?.tvlUsd != null ? [['TVL', usd(entry.tvlUsd)] as [string, string]] : [])],
        crumbs: poolCrumbs,
      }
    }
    // A stableswap pool or an XYK pair is addressed by its share token's id, and
    // the page titles itself as its pool does (GDOT for pool 690, "WUD / DOT" for an
    // XYK pair) — the pool index's name when a reader has had it built, else the
    // share token's display symbol. An XYK share token need not be in the explorer's
    // registry, so absence is claimed only when neither the loaded registry nor the
    // loaded pool index has the id; a registry token that is not a pool share is not
    // knowable from memory, so it keeps the generic copy rather than being missing.
    const id = /^\d+$/.test(a) ? Number(a) : NaN
    const entry = Number.isFinite(id) ? poolEntry(e => e.poolId === id && (e.kind === 'stableswap' || e.kind === 'xyk')) : null
    const registered = Number.isFinite(id) && knownExplorerAsset(id)
    if (!entry && !registered) {
      return allExplorerAssets().length > 0 && (peekPoolsIndex() != null || !Number.isFinite(id)) ? missing(poolCrumbs) : unknownYet(poolCrumbs)
    }
    const share = registered ? displayDescriptor(id) : null
    const poolName = entry?.name ?? share!.symbol
    // The on-chain name stays beside the product face (GDOT and 2-Pool-GDOT).
    const named = share?.name && share.name !== poolName ? `${poolName} (${share.name})` : poolName
    const kind = entry?.kind === 'xyk' ? 'an XYK pool' : isStableswapShareToken(id) ? 'a stableswap pool' : 'a liquidity pool'
    const page = isStableswapShareToken(id) && registered ? assetPagePath(id) : `/pool/${id}`
    return {
      ...(page !== `/pool/${id}` ? { canonicalPath: page } : {}),
      title: poolTitle(poolName),
      share: { title: `${poolName} pool` },
      heading: `${poolName} pool`,
      description: clamp(`${named}, ${kind} on Hydration${entry?.tvlUsd != null ? ` holding ${usd(entry.tvlUsd)}` : ''} — its reserves, volume, fees and the liquidity providers behind them.`),
      facts: [['Pool', poolName], ...(share?.name ? [['Name', share.name] as [string, string]] : []), ['Share token ID', String(id)], ...(entry?.tvlUsd != null ? [['TVL', usd(entry.tvlUsd)] as [string, string]] : [])],
      crumbs: poolCrumbs,
    }
  }

  if (head === 'security' && a && Object.hasOwn(SECURITY_SECTIONS, a)) {
    return {
      title: securityTitle(SECURITY_SECTIONS[a]),
      description: `${SECURITY_SECTIONS[a]} on Hydration’s security page: ${SECURITY_ABOUT[a]}`,
      crumbs: [CRUMB_HOME, ['Security', '/security']],
    }
  }

  // One activity row, named by its family's product word. Every slug in
  // UNBOUNDED_PREFIXES that is not handled above has an entry (pinned by test);
  // the capitalised slug is only the last resort for one that does not.
  if (head && UNBOUNDED_PREFIXES.has(head) && a) {
    // A bond's primary-sale act is titled as the bond act it is, as the page itself does
    // (its URL stays the venue's: an OTC fill, an LBP swap).
    const bond = bondSaleActPage(head, a)
    const page = bond ?? ACTIVITY_PAGES[head]
    const label = page?.label ?? head.replace(/-/g, ' ').replace(/^./, c => c.toUpperCase())
    const about = page?.about ?? 'what moved, between whom, and what it cost'
    return { title: rowTitle(label, a), description: `${label} ${a} on Hydration — ${about}.`, crawlerExcluded: true, crumbs: [CRUMB_HOME, CRUMB_ACTIVITY] }
  }

  // An URL shape this does not recognise at all. Every recognised shape above
  // returns on its own, including when its lookup was unavailable, so reaching
  // here really does mean there is no such page.
  return missing([CRUMB_HOME])
}

// The shell already carries a title and a static Open Graph set. Both are
// replaced wholesale rather than appended to — two og:title tags is not a page
// with a better title, it is a page whose title a crawler has to guess.
const MANAGED_TAG_RE = /[ \t]*<(?:title[^>]*>[\s\S]*?<\/title|meta[^>]*(?:name="(?:description|robots|twitter:[^"]*)"|property="(?:og|article):[^"]*")[^>]*\/?|link[^>]*rel="canonical"[^>]*\/?|link[^>]*\bdata-route\b[^>]*\/?)>\n?/g

// Blocks this far below the head are final and indexed, so a row in them is done moving.
const SETTLED_BLOCKS = 300
// A cross-chain row also moves while its transfer is on its way, up to a week.
const DELIVERED_BLOCKS = 302_400

/** The page a chat shows for this URL: two routes rendering one page are that page, but an
 *  asset's holders, whose canonical is the asset's page, are a preview of their own. */
function sharedPath(meta: PageMeta, path: string): string {
  const clean = path.replace(/\/+$/, '') || '/'
  return clean.startsWith('/holders/') ? clean : meta.canonicalPath || clean
}

/** The page's preview picture, by path; a page that names nothing has the site's own. */
export function pagePicture(meta: PageMeta, path: string, now = new Date(), head = Math.max(knownIndexedRawHead(), pendingBestHeight())): string {
  if (meta.notFound) return '/og-image.png'
  const clean = path.replace(/\/+$/, '') || '/', [first = '', id = ''] = clean.slice(1).split('/')
  const of = sharedPath(meta, path).split(/[?#]/)[0]
  // /dca/<height>-e<index> is one trade and settles; every other /dca is its schedule, which moves on.
  const height = first in ACTIVITY_PAGES || first === 'block' || first === 'extrinsic' || first === 'event' || (first === 'dca' && id.includes('-e')) ? /^(\d{1,15})(?:-|$)/.exec(id)?.[1] : undefined
  const settled = first === 'cross-chain' || first === 'cross-chain-swap' ? DELIVERED_BLOCKS : SETTLED_BLOCKS
  const moving = first === 'journey' || first === 'intent' || (first === 'extrinsic' && id.startsWith('0x'))
  const cadence = meta.picture ?? (moving ? 'hour' : height ? (head > 0 && head - Number(height) > settled ? 'fixed' : 'hour') : meta.article ? 'text' : 'day')
  return ogImagePath(of, ogVersion(cadence, now, `${meta.title}\n${meta.description}\n${(meta.facts ?? []).flat().join('\n')}`))
}

export function renderHead(meta: PageMeta, path: string): string {
  const canonical = `${PUBLIC_URL}${meta.canonicalPath ?? (path === '/' ? '/' : path)}`
  // The site name is a suffix, not a repetition: a title that already opens with
  // it (the home page) must not end with it too.
  const title = documentTitle(meta.title)
  const shareTitle = meta.share?.title ?? meta.title, shareText = meta.share?.description ?? meta.description
  const picture = `${PUBLIC_URL}${pagePicture(meta, path)}`
  const lines = [
    `<title>${esc(title)}</title>`,
    `<meta name="description" content="${esc(meta.description)}" />`,
    `<link rel="canonical" href="${esc(canonical)}" />`,
    // Soft-404 remedy, and only that: the URL spaces robots.txt closes never
    // reach a crawler at all, so they carry no robots tag (see PageMeta).
    // And for a session-only page a crawler can reach but only ever sees as
    // the logged-out teaser (see PageMeta.sessionOnly).
    // And for an address the chain has never shown (see PageMeta.thin).
    ...(meta.notFound || meta.sessionOnly || meta.thin ? ['<meta name="robots" content="noindex" />'] : []),
    `<meta property="og:title" content="${esc(shareTitle)}" />`,
    `<meta property="og:description" content="${esc(shareText)}" />`,
    `<meta property="og:url" content="${esc(`${PUBLIC_URL}${sharedPath(meta, path)}`)}" />`,
    `<meta property="og:type" content="${meta.article ? 'article' : 'website'}" />`,
    ...(meta.article
      ? [
        `<meta property="article:published_time" content="${esc(meta.article.publishedTime)}" />`,
        ...(meta.article.modifiedTime ? [`<meta property="article:modified_time" content="${esc(meta.article.modifiedTime)}" />`] : []),
      ]
      : []),
    `<meta property="og:site_name" content="${esc(SITE_NAME)}" />`,
    `<meta property="og:image" content="${esc(picture)}" />`,
    `<meta property="og:image:type" content="image/png" />`,
    `<meta property="og:image:width" content="1200" />`,
    `<meta property="og:image:height" content="630" />`,
    `<meta property="og:image:alt" content="${esc(shareTitle)}" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${esc(shareTitle)}" />`,
    `<meta name="twitter:description" content="${esc(shareText)}" />`,
    // X resolves twitter:image only as an absolute URL.
    `<meta name="twitter:image" content="${esc(picture)}" />`,
  ]
  const breadcrumb = breadcrumbJsonLd(meta, path)
  if (breadcrumb) lines.push(breadcrumb)
  if (meta.entity && !meta.notFound) lines.push(jsonLd({ '@context': 'https://schema.org', ...meta.entity }))
  // The only two site-level entities Google still does anything with: WebSite
  // decides the site NAME shown under a result, Organization feeds the knowledge
  // panel and logo. Home page only — on an inner page they would be a claim
  // about the wrong thing. Deliberately no SearchAction: the sitelinks search
  // box it drove was retired in November 2024.
  if (path === '/') lines.push(siteJsonLd())
  return lines.map(l => `    ${l}`).join('\n')
}

// A trail the page already draws for a reader, in the form a search result can
// use. JSON-LD goes in a script tag, so it is JSON-escaped rather than
// HTML-escaped, plus `<` so a name containing "</script" cannot close it.
function breadcrumbJsonLd(meta: PageMeta, path: string): string | null {
  if (!meta.crumbs?.length) return null
  const items = [...meta.crumbs.map(([name, to]) => ({ name, url: `${PUBLIC_URL}${to}` })), { name: meta.title, url: `${PUBLIC_URL}${meta.canonicalPath ?? path}` }]
  const data = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, i) => ({ '@type': 'ListItem', position: i + 1, name: item.name, item: item.url })),
  }
  return `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`
}

function jsonLd(data: unknown): string {
  return `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`
}

function siteJsonLd(): string {
  const data = [
    { '@context': 'https://schema.org', '@type': 'WebSite', name: SITE_NAME, url: `${PUBLIC_URL}/` },
    { '@context': 'https://schema.org', '@type': 'Organization', name: SITE_NAME, url: `${PUBLIC_URL}/`, logo: `${PUBLIC_URL}/icon-512.png` },
  ]
  return `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`
}

// The page, as plain HTML inside #root, for everything that reads a page without
// running it — Bing much of the time, every AI crawler and chat unfurler, and
// Google's first pass, which schedules its crawl from the links it finds in the
// raw HTML. Before this the raw HTML was an empty #root with not one <a href>.
//
// It states what the app states and links where the app links: the page's
// heading, its description, its key facts, a forum post's opening paragraphs,
// and the site's hubs, top assets and newest referenda and discussions — all
// read from the same in-memory indexes as the head, never from ClickHouse.
//
// The app replaces it: createRoot clears #root on its first commit (no hydration,
// so nothing has to match). global.css (.ssr) keeps it transparent for the first
// moment of a load, so a reader whose app mounts in time never sees it flash
// before the real page, while a reader without scripts, or on a link slow enough
// to need it, gets it in place.
const HUB_LINKS: [string, string][] = [
  ['Assets', '/assets'], ['Pools and liquidity', '/liquidity'], ['Omnipool', '/omnipool'], ['HDX', '/hdx'], ['HOLLAR', '/hollar'],
  ['Governance', '/governance'], ['Discussions', '/discussions'], ['Revenue', '/revenue'], ['Volume', '/volume'], ['Security', '/security'],
  ['Activity', '/activity'], ['Accounts', '/accounts'], ['Tags', '/tags'], ['Oracles', '/oracles'], ['Intents', '/intents'], ['Blocks', '/blocks'],
]
const LINKED_ASSETS = 12
const LINKED_REFERENDA = 8
const LINKED_DISCUSSIONS = 8
const SITE_LINKS_MS = 30_000

interface LinkSection { heading: string; links: [string, string][] }

// The asset directory's head, by value held — only once a reader has had the
// directory built (peekAssetsDirectory never loads it).
function topAssetLinks(): [string, string][] {
  const rows = peekAssetsDirectory() ?? []
  const byPage = new Map<string, string>()
  for (const r of rows) {
    if (byPage.size >= LINKED_ASSETS) break
    if (r.xcDestination || !knownExplorerAsset(r.assetId)) continue
    // One link per page: a family's largest entry names it.
    const page = assetPagePath(r.assetId)
    if (byPage.has(page)) continue
    const d = displayDescriptor(r.assetId)
    byPage.set(page, d.name && d.name !== d.symbol ? `${d.symbol} (${d.name})` : d.symbol)
  }
  return [...byPage].map(([page, label]) => [label, page])
}

// The newest OpenGov referenda the title map knows, newest first.
function latestReferendumLinks(): [string, string][] {
  const highest = highestReferendumIndex('opengov')
  if (highest == null) return []
  const out: [string, string][] = []
  for (let i = highest; i >= 0 && out.length < LINKED_REFERENDA; i--) {
    const title = referendumTitleFor('opengov', i)
    const named = title && !isGenericReferendumTitle(title) ? clamp(title, 90) : null
    out.push([named ? `#${i} ${named}` : `OpenGov referendum #${i}`, `/referendum/opengov/${i}`])
  }
  return out
}

function latestDiscussionLinks(): [string, string][] {
  if (!forumReady()) return []
  return listDiscussions({ offset: 0, limit: LINKED_DISCUSSIONS }).rows
    .map(r => [clamp(r.title.trim() || 'Discussion', 90), `/discussions/${r.postId}`])
}

// Rebuilt at most every SITE_LINKS_MS, and at once when the forum moves (a hidden
// title leaves the links as fast as it leaves the head) or the directory is rebuilt.
let siteLinks: { at: number; generation: string; assets: unknown; sections: LinkSection[] } | null = null

export function siteLinkSections(now = Date.now()): LinkSection[] {
  const generation = forumGeneration()
  const assets = peekAssetsDirectory()
  if (siteLinks && now - siteLinks.at < SITE_LINKS_MS && siteLinks.generation === generation && siteLinks.assets === assets) return siteLinks.sections
  const sections: LinkSection[] = [{ heading: 'Explore Hydration', links: HUB_LINKS }]
  for (const [heading, links] of [['Top assets', topAssetLinks()], ['Latest referenda', latestReferendumLinks()], ['Latest discussions', latestDiscussionLinks()]] as [string, [string, string][]][]) {
    if (links.length) sections.push({ heading, links })
  }
  siteLinks = { at: now, generation, assets, sections }
  return sections
}

const link = ([label, to]: [string, string]): string => `<a href="${esc(to)}">${esc(label)}</a>`

export function renderBody(meta: PageMeta): string {
  const notFound = meta.notFound === true
  const heading = notFound ? 'Page not found' : meta.heading ?? meta.title
  const lede = notFound ? 'There is no page at this address. The explorer’s main pages are linked below.' : meta.description
  const crumbs = notFound || !meta.crumbs?.length ? '' : `<nav class="crumbs" aria-label="Breadcrumb">${[...meta.crumbs.map(link), `<span aria-current="page">${esc(heading)}</span>`].join('<span class="sep">/</span>')}</nav>`
  const facts = !notFound && meta.facts?.length
    ? `<dl class="ssr-facts">${meta.facts.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>`
    : ''
  const text = !notFound && meta.bodyText
    ? `<div class="ssr-text">${meta.bodyText.split(/\n{2,}/).map(p => p.trim()).filter(Boolean).map(p => `<p>${esc(p)}</p>`).join('')}</div>`
    : ''
  const sections = siteLinkSections().map(s => `<section><h2>${esc(s.heading)}</h2><ul>${s.links.map(l => `<li>${link(l)}</li>`).join('')}</ul></section>`).join('')
  return [
    '<div class="ssr">',
    `<header class="topbar"><div class="wrap topbar-inner"><a class="brand" href="/"><span class="wm">Hydration</span> <span class="pr">explorer</span></a></div></header>`,
    `<main class="ssr-view"><div class="wrap">`,
    crumbs,
    `<div class="page-head"><h1 class="page-title">${esc(heading)}</h1></div>`,
    `<p class="ssr-lede">${esc(lede)}</p>`,
    facts,
    text,
    `<nav class="ssr-links" aria-label="Explore">${sections}</nav>`,
    '</div></main>',
    '</div>',
  ].join('')
}

// What a cold load of a page needs first, named in its head so the browser fetches
// it alongside the entry chunk rather than after the app has booted and routed:
// the connection to the icon host on pages that draw asset icons
// (pagePreconnects.ts), the page's own chunks (from route-chunks.json) and its main
// api reads (pageReads.ts: only reads whose URL the path alone decides, since the
// page HTML is cached per path, never per query string).
const BOND_FAMILY_KEYS = BOND_FAMILIES.map(f => f.key)

export function pagePreloads(path: string): { page: string | null; api: string[] } {
  const p = path.replace(/\/+$/, '') || '/'
  return { page: routePage(p, BOND_FAMILY_KEYS), api: pageApiReads(p) }
}

export function renderPreloads(path: string, chunks: RouteChunks | null): string[] {
  const { page, api } = pagePreloads(path)
  const files = page && chunks ? chunks.pages[page] ?? [] : []
  return [
    ...iconPreconnectLinks(page, path),
    ...files.map(f => chunkPreloadLink(f)),
    ...api.map(u => `<link rel="preload" as="fetch" crossorigin="anonymous" href="${esc(u)}" data-route />`),
  ]
}

export function renderPage(shellHtml: string, path: string, chunks: RouteChunks | null = null, meta: PageMeta = pageMeta(path)): string {
  const body = renderBody(meta)
  const stripped = shellHtml.replace(MANAGED_TAG_RE, '')
  // Function replacers: the head carries user-written text, and a string replacement
  // would expand any `$&`, `$'` or `` $` `` in it into pieces of the shell.
  // A page that is not found preloads nothing.
  const preloads = meta.notFound ? [] : renderPreloads(path, chunks)
  const head = [renderHead(meta, path), ...preloads.map(l => `    ${l}`)].join('\n')
  const withHead = stripped.replace('</head>', () => `${head}\n  </head>`)
  return withHead.replace('<div id="root"></div>', () => `<div id="root">${body}</div>`)
}

export async function seoRoutes(fastify: FastifyInstance): Promise<void> {
  // One copy shortly after boot, once the volume models are readable, so the
  // first crawler after a restart does not get (and nginx cache) the bare copy.
  const first = setTimeout(() => refreshVolumeSnapshot(), 60_000)
  first.unref()
  fastify.addHook('onClose', async () => { clearTimeout(first) })
  // nginx passes the original page path through; the query string is dropped on
  // purpose — ?tab=, ?page= and ?sort= are views of one page, and the canonical
  // this emits points at the bare path for exactly that reason.
  fastify.get('/seo/page/*', async (req, reply: FastifyReply) => {
    const wildcard = (req.params as { '*'?: string })['*'] ?? ''
    const path = `/${wildcard}`.replace(/\/{2,}/g, '/')
    // Fire-and-forget: this request renders whatever snapshot is resident.
    if (path.replace(/\/+$/, '') === '/volume') refreshVolumeSnapshot()
    let shellHtml: string
    try {
      shellHtml = await loadShell(bundleIdFromHeader(req.headers['x-bundle-id']))
    } catch (err) {
      // nginx turns this into the static shell (error_page … = @spa), so a
      // reader still gets the app; only the metadata is lost.
      if (err instanceof ShellBundleMismatch) console.warn('[seo] shell bundle mismatch, deferring to the static shell:', err.message)
      else console.error('[seo] no shell available:', err)
      return reply.status(502).send({ error: 'Shell unavailable' })
    }
    // A path nginx's page allowlist does not route (explorer-ui/nginx.conf, @unrouted)
    // is no page of the app's, whatever shape it has: rendered as missing.
    const meta = req.headers['x-page-unrouted'] === '1' ? missing([CRUMB_HOME]) : pageMeta(path)
    return reply
      // A page whose id names nothing answers 404 with the full page — the app's own
      // "not found" view and a noindex — so a crawler drops it instead of counting a
      // soft 404 against the site. nginx passes the status and the body on.
      .status(meta.notFound ? 404 : 200)
      .type('text/html; charset=utf-8')
      // The page HTML is revalidated on every load, like nginx's own index.html
      // (`expires -1`): it names the entry chunk, and a browser holding an old
      // copy after a UI deploy would ask for chunks that no longer exist. The
      // hashed /assets/ stay immutable. nginx keeps its own short, bundle-keyed
      // copy regardless (seo_page.conf ignores this header for its cache). The
      // server-wide cache-control hook only stamps replies that carry none.
      .header('cache-control', 'no-cache, must-revalidate')
      .send(renderPage(shellHtml, path, routeChunksFor(shellHtml), meta))
  })
}

export const __testing = {
  loadShellReset: () => { shell = null; shellInflight = null; mismatch = null; routeChunks = null },
  setVolumeSnapshot: (s: VolumeSnapshot | null) => { volumeSnapshot = s },
}

/* eslint-disable react-refresh/only-export-components -- router module exports hooks/helpers alongside <Link> */
import { useSyncExternalStore, useCallback } from 'react'
import { productOfToken } from './assetProducts'
import { bondFamilyUi } from './bondFamilies'
import { subjectFromParts, type SubjectRoute } from './governanceSubjects'
import { flushSync } from 'react-dom'
import type { MouseEvent, ReactNode, CSSProperties } from 'react'

// History-based router matching the Explorer.html design (/blocks, /block/:h,
// /extrinsic/:h-i, /account/:addr, …). Dependency-free, same philosophy as
// preis-ui (window events + a single store), but using the History API so URLs
// are clean (no `#`). Deep links work from static nginx via `try_files … /index.html`.

const ACTIVITY_SLUGS = ['swap', 'dca', 'transfer', 'cross-chain', 'cross-chain-swap', 'add-liquidity', 'remove-liquidity', 'create-pool', 'destroy-pool', 'claim-rewards', 'claim-referral-rewards', 'collect-fees', 'rebalance', 'compound', 'lend', 'withdraw', 'borrow', 'repay', 'liquidate', 'staking', 'vote', 'otc-place', 'otc-pull', 'otc-fill', 'bond-issue', 'bond-redeem', 'intent-place', 'intent-fill', 'intent-cancel', 'intent-expire', 'intent-dca-trade', 'juicer-deposit', 'juicer-withdraw', 'juicer-unwind', 'juicer-settle', 'juicer-claim', 'juicer-claim-surplus', 'juicer-harvest', 'juicer-rebalance', 'juicer-delever', 'juicer-lever', 'juicer-unlever', 'bil-deposit', 'bil-redeem', 'bil-cancel', 'bil-settle', 'bil-claim', 'bil-reinvest', 'bil-interest', 'bil-principal', 'bil-draw', 'bil-repay'] as const
export type ActivitySlug = typeof ACTIVITY_SLUGS[number]
// What names a cross-chain transfer besides its place in a block: an XCM topic, a
// Wormhole digest or a transaction's hash, or a Wormhole VAA id (chain/emitter/sequence).
const JOURNEY_ID_RE = /^(0x[0-9a-f]{64}|\d{1,5}\/[0-9a-f]{64}\/\d{1,20})$/
const crosschainId = (parts: readonly string[]): string | null => {
  const id = parts.join('/').toLowerCase()
  return JOURNEY_ID_RE.test(id) ? id : null
}
const ACTIVITY_ID_RE = /^\d+-(?:e)?\d+$/
// Activity feed tab that lists this slug's rows (crumbs + malformed-id fallback).
export const ACTIVITY_SLUG_TAB: Record<ActivitySlug, string> = {
  swap: 'trade', dca: 'trade', transfer: 'transfer', 'cross-chain': 'xcm', 'cross-chain-swap': 'trade',
  'add-liquidity': 'liquidity', 'remove-liquidity': 'liquidity', 'create-pool': 'liquidity', 'destroy-pool': 'liquidity', 'claim-rewards': 'all', 'claim-referral-rewards': 'liquidity',
  'collect-fees': 'liquidity', rebalance: 'liquidity', compound: 'liquidity',
  lend: 'mm', withdraw: 'mm', borrow: 'mm', repay: 'mm', liquidate: 'mm',
  staking: 'stake', vote: 'vote',
  // OTC folds under the Trade activity tab (rows keep their own otc-* slugs).
  'otc-place': 'trade', 'otc-pull': 'trade', 'otc-fill': 'trade',
  'bond-issue': 'bond', 'bond-redeem': 'bond',
  // Intents fold under Trade as OTC does — a limit order is a trade the chain has yet
  // to make (rows keep their own intent-* slugs).
  'intent-place': 'trade', 'intent-fill': 'trade', 'intent-cancel': 'trade', 'intent-expire': 'trade', 'intent-dca-trade': 'trade',
  'juicer-deposit': 'juicer', 'juicer-withdraw': 'juicer', 'juicer-unwind': 'juicer', 'juicer-settle': 'juicer', 'juicer-claim': 'juicer',
  'juicer-claim-surplus': 'juicer', 'juicer-harvest': 'juicer', 'juicer-rebalance': 'juicer', 'juicer-delever': 'juicer',
  'juicer-lever': 'juicer', 'juicer-unlever': 'juicer',
  'bil-deposit': 'bil', 'bil-redeem': 'bil', 'bil-cancel': 'bil', 'bil-settle': 'bil', 'bil-claim': 'bil',
  'bil-reinvest': 'bil', 'bil-interest': 'bil', 'bil-principal': 'bil', 'bil-draw': 'bil', 'bil-repay': 'bil',
}

// One section per part of the protocol, so a page never mixes two domains: the
// money market's solvency and the Omnipool's per-block limits are different
// questions and do not share a tab.
export const SECURITY_SECTIONS = ['cross-chain', 'wormhole', 'omnipool', 'money-market', 'freezes', 'ledger', 'guardians'] as const
export type SecuritySection = typeof SECURITY_SECTIONS[number]

export type Route =
  | { name: 'dashboard' }
  | { name: 'activity' }
  | { name: 'blocks' }
  | { name: 'block'; height: number }
  | { name: 'extrinsics' }
  | { name: 'extrinsic'; id: string } // "height-index"
  | { name: 'activity-detail'; slug: ActivitySlug; id: string } // "height-index"
  | { name: 'dca-schedule'; scheduleId: number }
  // An ICE intent's order page. The id is a u128 as a decimal string: it starts past
  // u64, so it is never a number, and it has no dash, so it is never an activity id.
  | { name: 'intent'; intentId: string }
  // A cross-chain transfer by its message id: the page of one still under way.
  | { name: 'journey'; id: string }
  | { name: 'referendum'; pallet: 'opengov' | 'democracy'; index: number }
  | { name: 'governance' }
  // The forum: the discussions list and one discussion (`s<uid>` for an imported one).
  | { name: 'discussions' }
  | { name: 'discussion'; id: string }
  | { name: 'discussionNew' }
  | { name: 'governanceModeration' }
  | { name: 'governanceMe' }
  | { name: 'governancePropose' }
  // An archive body's imported record: /governance/<route>/<id> (governanceSubjects.ts).
  | { name: 'governanceSubject'; subject: SubjectRoute; id: string }
  | { name: 'dca-execution'; height: number; eventIndex: number }
  | { name: 'dca-resolve'; height: number; index: number; kind: 'event' | 'extrinsic' }
  | { name: 'events' }
  | { name: 'event'; id: string } // "height-index"
  | { name: 'legacy'; to: string } // pre-consolidation URL, redirected to /activity
  | { name: 'accounts' }
  | { name: 'account'; address: string }
  | { name: 'contracts' }
  // A section is its own page, not a tab: switching is a path change, so it scrolls
  // to top and the back button steps through sections the way a reader expects.
  | { name: 'security'; section: SecuritySection | null }
  | { name: 'tags' }
  | { name: 'tags-hydration' }
  | { name: 'tag'; tagId: string }
  | { name: 'lists' }
  | { name: 'list'; listId: string }
  | { name: 'assets' }
  | { name: 'hdx' }
  | { name: 'hollar' }
  | { name: 'intents' }
  | { name: 'juicer' }
  | { name: 'bil' }
  | { name: 'bonds'; family: string }
  | { name: 'revenue' }
  | { name: 'revenueUsers' }
  | { name: 'revenueProtocol' }
  | { name: 'volume' }
  | { name: 'oracles' }
  // /oracle/<feed>: a feed contract (0x…), a DIA key (dia:<contract>:<KEY>, the key's slash
  // percent-encoded) or an EMA pair (ema:<source>:<a>-<b>).
  | { name: 'oracle'; feed: string }
  | { name: 'asset'; assetId: number }
  | { name: 'xcDestination'; slug: string }
  | { name: 'holders'; assetId: number }
  | { name: 'pool'; poolId: number }
  // /pool/<0x…40 hex> — a concentrated-liquidity pool, addressed by its contract.
  | { name: 'v3pool'; address: string }
  | { name: 'omnipool' }
  | { name: 'liquidity' }
  | { name: 'link-device' } // QR login handoff target; the code rides in the fragment
  // Alert channels, rules and inbox. Reachable logged out — that page is the
  // conversion surface every "Get notified" button points at.
  | { name: 'notifications' }
  // Data API token management (logged-in), and its admin surface (allowlist).
  | { name: 'api-tokens' }
  | { name: 'api-admin' }
  // Getting started with the MCP server — the developer-facing surface map.
  // It lives here, not on the MCP host, so there is one copy of it.
  | { name: 'mcp' }
  | { name: 'notfound'; path: string }

// Internal nav event the store listens to (pushState/replaceState don't fire
// popstate themselves, so navigate()/redirect() dispatch this).
const NAV_EVENT = 'explorer:navigation'

// The current location as `pathname?search` (no origin), kept in sync with the
// browser. This is what the store exposes and what parseRoute/useQuery consume.
function getLocation(): string {
  return window.location.pathname + window.location.search
}

export function parseRoute(loc: string): Route {
  const qIdx = loc.indexOf('?')
  const pathOnly = qIdx >= 0 ? loc.slice(0, qIdx) : loc
  let parts: string[]
  try {
    parts = pathOnly.replace(/^\//, '').split('/').filter(Boolean).map(decodeURIComponent)
  } catch {
    return { name: 'notfound', path: pathOnly }
  }
  if (parts.length === 0) return { name: 'dashboard' }
  // A bond family's page, /<family>-bonds (bondFamilies.ts: the HOLLAR and HDX bonds).
  const bondKey = /^([a-z0-9]+)-bonds$/.exec(parts[0] ?? '')?.[1]
  if (bondKey && bondFamilyUi(bondKey) && parts.length === 1) return { name: 'bonds', family: bondKey }
  switch (parts[0]) {
    case 'activity': return { name: 'activity' }
    // Consolidated top-level URLs redirect to the matching Activity tab.
    case 'blocks': return { name: 'blocks' }
    case 'block':
      return parts[1] && isSafeId(parts[1]) ? { name: 'block', height: Number(parts[1]) } : { name: 'blocks' }
    case 'extrinsics': return { name: 'extrinsics' }
    case 'extrinsic':
      return parts[1] ? { name: 'extrinsic', id: parts[1] } : { name: 'extrinsics' }
    // /tx/<hash|height-index> is the common shorthand other explorers use; it
    // canonicalizes to /extrinsic/<id>, which then resolves a hash to its
    // height-index form on load.
    case 'tx':
      return parts[1] ? { name: 'legacy', to: `/extrinsic/${encodeURIComponent(parts[1])}` } : { name: 'extrinsics' }
    case 'trade': // /trade/* URLs canonicalize to /swap or /dca after load
      return parts[1] && ACTIVITY_ID_RE.test(parts[1])
        ? { name: 'legacy', to: `/swap/${parts[1]}` }
        : { name: 'legacy', to: '/activity?tab=trade' }
    case 'events': return { name: 'events' }
    case 'event':
      return parts[1] ? { name: 'event', id: parts[1] } : { name: 'events' }
    case 'transfers': return { name: 'legacy', to: '/activity?tab=transfer' }
    case 'trades': return { name: 'legacy', to: '/activity?tab=trade' }
    case 'votes': return { name: 'legacy', to: '/activity?tab=vote' }
    case 'accounts': return { name: 'accounts' }
    case 'account':
      return parts[1] ? { name: 'account', address: parts[1] } : { name: 'accounts' }
    // A contract's detail page IS the account page (/account/0x…) — /contracts
    // is only the directory.
    case 'contracts': return { name: 'contracts' }
    case 'security': {
      const section = parts[1] as SecuritySection | undefined
      if (section && (SECURITY_SECTIONS as readonly string[]).includes(section)) return { name: 'security', section }
      return { name: 'security', section: null }
    }
    // /tags/hydration is the system-tag directory's own page; any other
    // /tags/* segment (there are none in product today) falls back to the hub.
    case 'tags': return parts[1] === 'hydration' ? { name: 'tags-hydration' } : { name: 'tags' }
    case 'tag':
      return parts[1] ? { name: 'tag', tagId: parts[1] } : { name: 'tags' }
    case 'lists': return { name: 'lists' }
    case 'list':
      return parts[1] ? { name: 'list', listId: parts[1] } : { name: 'lists' }
    case 'assets': return { name: 'assets' }
    // /referendum/<pallet>/<index>. The pallet is part of the identity: Hydration
    // voted through Democracy (0-206) and OpenGov (0-369) and both index from 0.
    case 'governance': {
      if (parts.length === 1) return { name: 'governance' }
      if (parts[1] === 'me' && parts.length === 2) return { name: 'governanceMe' }
      if (parts[1] === 'propose' && parts.length === 2) return { name: 'governancePropose' }
      if (parts[1] === 'moderation' && parts.length === 2) return { name: 'governanceModeration' }
      const subject = subjectFromParts(parts)
      return subject ? { name: 'governanceSubject', subject: subject.subject, id: subject.id } : { name: 'notfound', path: pathOnly }
    }
    case 'discussions':
      if (parts.length === 1) return { name: 'discussions' }
      if (parts.length === 2 && parts[1] === 'new') return { name: 'discussionNew' }
      return parts.length === 2 && /^[A-Za-z0-9]{1,40}$/.test(parts[1]) ? { name: 'discussion', id: parts[1] } : { name: 'notfound', path: pathOnly }
    // Subsquare's paths (hydration.subsquare.io), so a link written for it works with
    // the host swapped. nginx answers the same ones with a 301.
    case 'referenda':
      if (parts[1] && isSafeId(parts[1])) return { name: 'legacy', to: `/referendum/opengov/${parts[1]}` }
      return { name: 'legacy', to: '/governance?tab=referenda' }
    case 'posts':
      return parts[1] && isSafeId(parts[1]) ? { name: 'legacy', to: `/discussions/s${parts[1]}` } : { name: 'legacy', to: '/discussions' }
    case 'council':
      return parts[1] === 'motions' && parts[2] && isSafeId(parts[2]) ? { name: 'legacy', to: `/governance/motion/council/${parts[2]}` } : { name: 'legacy', to: '/governance?tab=archive' }
    case 'democracy': {
      if (parts[1] === 'referenda' && parts[2] && isSafeId(parts[2])) return { name: 'legacy', to: `/referendum/democracy/${parts[2]}` }
      if (parts[1] === 'proposals' && parts[2] && isSafeId(parts[2])) return { name: 'legacy', to: `/governance/democracy/proposal/${parts[2]}` }
      // An external is addressed by `<block>_<hash>` there and `<hash>@<block>` here.
      const external = parts[1] === 'externals' ? legacyHashAt(parts[2]) : null
      if (external) return { name: 'legacy', to: `/governance/democracy/external/${external}` }
      return { name: 'legacy', to: '/governance?tab=archive' }
    }
    case 'treasury': {
      if (parts[1] === 'proposals' && parts[2] && isSafeId(parts[2])) return { name: 'legacy', to: `/governance/treasury/proposal/${parts[2]}` }
      if (parts[1] === 'spends' && parts[2] && isSafeId(parts[2])) return { name: 'legacy', to: `/governance/treasury/spend/${parts[2]}` }
      if (parts[1] === 'tips') {
        const tip = legacyHashAt(parts[2])
        return { name: 'legacy', to: tip ? `/governance/tip/${tip}` : '/governance?tab=archive' }
      }
      return { name: 'notfound', path: pathOnly }
    }
    // A TC motion by its index; one spelled `<block>_<hash>` names no index, so it
    // lands on the committee's motion list.
    case 'techcomm':
    case 'tech-comm':
      return (parts[1] === 'proposals' || parts[1] === 'motions') && parts[2] && isSafeId(parts[2])
        ? { name: 'legacy', to: `/governance/motion/tc/${parts[2]}` }
        : { name: 'legacy', to: '/governance?tab=committee' }
    // An account page by address (a tab after it is dropped); a username has no page here.
    case 'user':
      return parts[1] && LEGACY_ADDRESS_RE.test(parts[1]) ? { name: 'legacy', to: `/account/${parts[1]}` } : { name: 'notfound', path: pathOnly }
    case 'referendum': {
      const pallet = parts[1] === 'democracy' ? 'democracy' : parts[1] === 'opengov' ? 'opengov' : null
      if (pallet && parts[2] && isSafeId(parts[2])) return { name: 'referendum', pallet, index: Number(parts[2]) }
      return { name: 'activity' }
    }
    // /intent/<u128>: its own case, deliberately not an ACTIVITY_SLUGS entry — the
    // bare integer fails ACTIVITY_ID_RE, so as a slug it would silently fall back to
    // the tab. A malformed id lands on /intents, where intents are listed.
    case 'intent':
      return parts[1] && /^\d{1,39}$/.test(parts[1])
        ? { name: 'intent', intentId: parts[1] }
        : { name: 'legacy', to: '/intents' }
    case 'hdx': return { name: 'hdx' }
    case 'hollar': return { name: 'hollar' }
    // The intent venue's page. /ice — the solver pallet's name — is an alias of
    // it, query string and all (nginx answers it 301 too).
    case 'intents': return { name: 'intents' }
    case 'ice': return { name: 'legacy', to: '/intents' + (qIdx >= 0 ? loc.slice(qIdx) : '') }
    // The Juicer strategy vaults (app.hydration.net/strategies/juicer).
    case 'juicer': return { name: 'juicer' }
    // Brazilian Invoice Loans (app.hydration.net/strategies/bil-vault).
    case 'bil': return { name: 'bil' }
    // /revenue is the overview of both rivers; each has its own breakdown page.
    case 'revenue':
      if (parts[1] === 'users') return { name: 'revenueUsers' }
      if (parts[1] === 'protocol') return { name: 'revenueProtocol' }
      return { name: 'revenue' }
    case 'volume': return { name: 'volume' }
    case 'oracles': return { name: 'oracles' }
    // A DIA key's slash may arrive decoded (/oracle/dia:0x…:DOT/USD): the rest of the path is the id.
    case 'oracle': return parts[1] ? { name: 'oracle', feed: parts.slice(1).join('/') } : { name: 'oracles' }
    case 'asset':
      // /asset/xc/<slug> — a cross-chain destination. It has no registry id, so
      // it is addressed by a slug under its own prefix rather than by a number.
      if (parts[1] === 'xc') return parts[2] && /^[a-z0-9-]{2,32}$/i.test(parts[2]) ? { name: 'xcDestination', slug: parts[2].toLowerCase() } : { name: 'assets' }
      return parts[1] && isSafeId(parts[1]) ? { name: 'asset', assetId: Number(parts[1]) } : { name: 'assets' }
    case 'holders':
      return parts[1] && isSafeId(parts[1]) ? { name: 'holders', assetId: Number(parts[1]) } : { name: 'assets' }
    // /pool/<shareAssetId> — stableswap pools and XYK pairs are both addressed
    // by their share/LP token id; the Omnipool has its own page.
    case 'pool':
      if (parts[1] && /^0x[0-9a-fA-F]{40}$/.test(parts[1])) return { name: 'v3pool', address: parts[1].toLowerCase() }
      return parts[1] && isSafeId(parts[1]) ? { name: 'pool', poolId: Number(parts[1]) } : { name: 'assets' }
    case 'omnipool': return { name: 'omnipool' }
    case 'liquidity': return { name: 'liquidity' }
    case 'link-device': return { name: 'link-device' }
    case 'notifications': return { name: 'notifications' }
    case 'api-tokens': return { name: 'api-tokens' }
    case 'mcp': return { name: 'mcp' }
    case 'admin': return parts[1] === 'api' ? { name: 'api-admin' } : { name: 'notfound', path: pathOnly }
    default:
      if ((ACTIVITY_SLUGS as readonly string[]).includes(parts[0])) {
        const slug = parts[0] as ActivitySlug
        // A DCA is a SCHEDULE, not a single fill: /dca/<scheduleId> is its page.
        if (slug === 'dca' && parts[1]) {
          if (/^\d+$/.test(parts[1])) return { name: 'dca-schedule', scheduleId: Number(parts[1]) }
          const m = /^(\d+)-(e)?(\d+)$/.exec(parts[1])
          // Event form (/dca/<height>-e<index>) is one execution's detail. The
          // extrinsic form is the scheduling extrinsic — it resolves to the
          // owning schedule via the API, falling back to the extrinsic page.
          if (m) return m[2]
            ? { name: 'dca-execution', height: Number(m[1]), eventIndex: Number(m[3]) }
            : { name: 'dca-resolve', height: Number(m[1]), index: Number(m[3]), kind: 'extrinsic' }
        }
        const transfer = slug === 'cross-chain' ? crosschainId(parts.slice(1)) : null
        if (transfer) return { name: 'journey', id: transfer }
        return parts[1] && ACTIVITY_ID_RE.test(parts[1])
          ? { name: 'activity-detail', slug, id: parts[1] }
          : { name: 'legacy', to: `/activity?tab=${ACTIVITY_SLUG_TAB[slug]}` }
      }
      return { name: 'notfound', path: pathOnly }
  }
}

/** SS58 of any prefix, or a 0x H160 / AccountId32 — what a Subsquare /user/ path carries. */
const LEGACY_ADDRESS_RE = /^(?:[1-9A-HJ-NP-Za-km-z]{40,50}|0x[0-9a-fA-F]{40}|0x[0-9a-fA-F]{64})$/

/** Subsquare's `<block>_<hash>` → this explorer's `<hash>@<block>` (null when malformed). */
function legacyHashAt(segment: string | undefined): string | null {
  const m = segment ? /^(\d{1,10})_(0x[0-9a-fA-F]{64})$/.exec(segment) : null
  return m ? `${m[2].toLowerCase()}@${Number(m[1])}` : null
}

function isSafeId(value: string): boolean {
  return /^(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value))
}

function subscribe(cb: () => void): () => void {
  window.addEventListener('popstate', cb)
  window.addEventListener(NAV_EVENT, cb)
  return () => {
    window.removeEventListener('popstate', cb)
    window.removeEventListener(NAV_EVENT, cb)
  }
}

// Normalise a target into an absolute clean path (`/activity`, `/account/x?…`).
function normalize(to: string): string {
  if (!to) return '/'
  return to.startsWith('/') ? to : '/' + to
}

// Crossing the "/" boundary swaps the hero search for the topbar search (they
// never coexist — see Dashboard/Topbar). Morph one into the other via a
// same-document view transition (the bars share a view-transition-name in
// global.css) on every viewport. Reduced motion, no browser support, and
// jsdom keep the instant swap.
export function shouldMorphSearch(fromPath: string, toPath: string): boolean {
  if ((fromPath === '/') === (toPath === '/')) return false
  if (typeof document.startViewTransition !== 'function') return false
  return !window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export function navigate(to: string): void {
  const next = normalize(to)
  if (getLocation() === next) return
  // Only scroll to top when the PATH changes (a real navigation). Query-only
  // changes — switching a tab, toggling a filter chip, paging — keep the current
  // scroll position so the controls don't jump out from under the cursor (#13).
  const prevPath = window.location.pathname
  const nextPath = next.split('?')[0]
  const commit = () => {
    window.history.pushState(null, '', next)
    window.dispatchEvent(new Event(NAV_EVENT))
    if (prevPath !== nextPath) window.scrollTo(0, 0)
  }
  // flushSync so the new page is in the DOM before the browser captures the
  // view transition's "new" snapshot.
  if (shouldMorphSearch(prevPath, nextPath)) document.startViewTransition(() => flushSync(commit))
  else commit()
}

// Replace the current history entry (used for canonicalizing URLs, e.g. a raw
// AccountId32 → its SS58/EVM form) so the back button isn't broken by the swap.
export function redirect(to: string): void {
  const next = normalize(to)
  if (getLocation() === next) return
  window.history.replaceState(null, '', next)
  window.dispatchEvent(new Event(NAV_EVENT))
}

// getSnapshot reads the URL directly (no cached copy): equal locations are
// equal strings, so it's loop-safe, and a navigation dispatched before a
// subscriber mounts (e.g. a redirect from a child's mount effect) can't be
// missed via a stale cache.
export function useRoute(): Route {
  const loc = useSyncExternalStore(subscribe, getLocation, () => '/')
  return parseRoute(loc)
}

// Generic deep-linkable query state, stored in the real query string
// (`/activity?tab=transfer&token=DOT&page=3`). Everything filterable/tabbable is
// kept here so links and the back button restore the exact view.
export function useQuery(): URLSearchParams {
  const loc = useSyncExternalStore(subscribe, getLocation, () => '/')
  return new URLSearchParams(loc.split('?')[1] ?? '')
}
export function setQuery(patch: Record<string, string | null | undefined>): void {
  const path = window.location.pathname
  const params = new URLSearchParams(window.location.search)
  for (const [k, v] of Object.entries(patch)) {
    if (v == null || v === '') params.delete(k)
    else params.set(k, v)
  }
  const q = params.toString()
  navigate(q ? `${path}?${q}` : path)
}
// Reactive single value + its setter (resets page unless the key IS page).
export function useQueryValue(key: string, fallback = ''): string {
  return useQuery().get(key) ?? fallback
}
// Deep-linked page number, stored in the query string (`/blocks?page=3`).
export function usePageParam(): number {
  const p = useQuery().get('page')
  if (!p || !isSafeId(p)) return 0
  const n = Number(p)
  return n > 0 ? n : 0
}
export function setPage(page: number): void {
  setQuery({ page: page > 0 ? String(page) : null })
}

/**
 * An asset's link as a chip shows it. On a product's own page, where a link to the
 * product's token (HDX on /hdx) would lead nowhere, it opens the token view instead.
 */
export function assetChipHref(assetId: number): string {
  const to = paths.asset(assetId)
  return typeof window !== 'undefined' && window.location.pathname === to && !to.startsWith('/asset/') ? `${to}?view=token` : to
}

export const paths = {
  dashboard: () => '/',
  activity: () => '/activity',
  blocks: () => '/blocks',
  block: (h: number | string) => `/block/${h}`,
  extrinsics: () => '/extrinsics',
  extrinsic: (id: string) => `/extrinsic/${id}`,
  extrinsicAt: (h: number, i: number) => `/extrinsic/${h}-${i}`,
  activityDetail: (slug: ActivitySlug, id: string) => `/${slug}/${id}`,
  dcaSchedule: (scheduleId: number) => `/dca/${scheduleId}`,
  // One execution attempt, addressed by its DCA.TradeExecuted / TradeFailed event.
  dcaExecution: (h: number, eventIndex: number) => `/dca/${h}-e${eventIndex}`,
  // An ICE intent's page (the order — every event of its life). The id is the u128 as
  // a decimal string, never a number.
  intent: (intentId: string) => `/intent/${intentId}`,
  journey: (id: string) => `/cross-chain/${id}`,
  referendum: (pallet: 'opengov' | 'democracy', index: number | string) => `/referendum/${pallet}/${index}`,
  governance: (tab?: string | null) => (tab ? `/governance?tab=${tab}` : '/governance'),
  discussions: () => '/discussions',
  discussion: (id: string) => `/discussions/${encodeURIComponent(id)}`,
  discussionNew: () => '/discussions/new',
  governanceModeration: () => '/governance/moderation',
  governanceMe: () => '/governance/me',
  governancePropose: () => '/governance/propose',
  events: () => '/events',
  event: (id: string) => `/event/${id}`,
  eventAt: (h: number, i: number) => `/event/${h}-${i}`,
  accounts: () => '/accounts',
  account: (addr: string) => `/account/${encodeURIComponent(addr)}`,
  contracts: () => '/contracts',
  security: (section?: SecuritySection | null) => (section ? `/security/${section}` : '/security'),
  tags: () => '/tags',
  tagsHydration: () => '/tags/hydration',
  tag: (tagId: string) => `/tag/${encodeURIComponent(tagId)}`,
  assets: () => '/assets',
  hdx: () => '/hdx',
  hollar: () => '/hollar',
  intents: () => '/intents',
  juicer: () => '/juicer',
  bil: () => '/bil',
  bonds: (family: string) => `/${family}-bonds`,
  revenue: () => '/revenue',
  revenueUsers: () => '/revenue/users',
  revenueProtocol: () => '/revenue/protocol',
  volume: () => '/volume',
  oracles: () => '/oracles',
  // Each segment of the id is encoded on its own, so `dia:0x…:DOT/USD` keeps its colons readable.
  oracle: (feed: string) => `/oracle/${feed.split(':').map(encodeURIComponent).join(':')}`,
  // A product's own token (HDX) is its page. Every other entry of a family is redirected
  // from here (assetFamilies.ts), so no caller needs to know the families.
  asset: (assetId: number) => productOfToken(assetId)?.path ?? `/asset/${assetId}`,
  // A cross-chain swap's destination — not a registry asset, so not an id route.
  xcDestination: (slug: string) => `/asset/xc/${encodeURIComponent(slug)}`,
  holders: (assetId: number) => `/holders/${assetId}`,
  pool: (poolId: number) => `/pool/${poolId}`,
  v3Pool: (address: string) => `/pool/${address.toLowerCase()}`,
  omnipool: () => '/omnipool',
  liquidity: () => '/liquidity',
  lists: () => '/lists',
  // `tag` opens the list's Tags view on that one tag's editor (the tag page's Edit).
  list: (id: string, tag?: string) => `/list/${encodeURIComponent(id)}${tag ? `?tag=${encodeURIComponent(tag)}` : ''}`,
  linkDevice: () => '/link-device',
  // The page's three tabs are query state (`?tab=alerts`), like every other
  // tabbed surface; the inbox is the default and carries no parameter.
  notifications: (tab?: 'alerts' | 'channels' | null) => (tab ? `/notifications?tab=${tab}` : '/notifications'),
  apiTokens: () => '/api-tokens',
  mcp: () => '/mcp',
  apiAdmin: () => '/admin/api',
}

// Intent prefetch: a link fetches its route's JS chunk when the reader shows
// intent — the pointer enters it, it takes focus, a finger lands on it — so the
// page can render on the click instead of a round trip after it. Only the chunk:
// no api read is prefetched, so nothing a page shows is fetched before it opens.
// App.tsx registers the prefetcher (it resolves a path through the same switch
// that renders it); this module cannot import App, which imports it.
// Repeated events on one link (hover, then focus, then the touch of a tap) are
// one intent, and each view loads its chunk once however often it is asked.
// Nothing is prefetched when the reader asked the browser to save data.
type RoutePrefetcher = (path: string) => void
let routePrefetcher: RoutePrefetcher | null = null
let lastPrefetched: string | null = null

export function setRoutePrefetcher(prefetcher: RoutePrefetcher | null): void {
  routePrefetcher = prefetcher
  lastPrefetched = null
}

interface DataSaverNavigator { connection?: { saveData?: boolean } }

export function prefetchRoute(path: string, nav: DataSaverNavigator | undefined = typeof navigator === 'undefined' ? undefined : navigator as DataSaverNavigator): void {
  if (!routePrefetcher || path === lastPrefetched || nav?.connection?.saveData) return
  lastPrefetched = path
  routePrefetcher(path)
}

export function Link({ to, children, className, title, ariaLabel, tabIndex, onClick, style, data }: { to: string; children: ReactNode; className?: string; title?: string; ariaLabel?: string; tabIndex?: number; onClick?: (e: MouseEvent) => void; style?: CSSProperties; data?: Record<string, string> }) {
  const href = normalize(to)
  const handle = useCallback((e: MouseEvent) => {
    onClick?.(e)
    if (e.defaultPrevented) return
    // Honour modifier / middle clicks (open in new tab/window) by letting the
    // browser do a full navigation. Otherwise it's a real SPA nav: stop the
    // default reload and push state. Reset scroll like the design, but only for
    // real navigations (path changes) — a same-page query-only link keeps the
    // scroll position, matching navigate()/setQuery (#13).
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
    e.preventDefault()
    navigate(href)
  }, [onClick, href])
  const intent = useCallback(() => prefetchRoute(href), [href])
  // `data` is spread verbatim so a caller can attach the data-* attributes the global
  // hover card reads, without this component knowing what they mean.
  return <a href={href} className={className} title={title} aria-label={ariaLabel} tabIndex={tabIndex} style={style} onClick={handle} onPointerEnter={intent} onFocus={intent} onTouchStart={intent} {...data}>{children}</a>
}

// Page titles, as the head renderer writes them into a page's HTML and as the app
// sets them once it has loaded. A search engine renders the app and indexes the
// title the app leaves behind, so the two must say the same thing: a page whose
// server title is "DOT — Polkadot · Hydration Explorer" and whose rendered title
// is "DOT $0.54" is two pages to a crawler, and neither is the one it ranks.
//
// Two byte-identical copies, because each image builds from its own directory:
// api/src/routes/pageTitles.ts (the head renderer) and explorer-ui/src/pageTitles.ts
// (the app). api/tests/pageTitles.test.ts pins them equal — change both or neither.
// Pure functions of the entity's own fields, no imports.

export const SITE_NAME = 'Hydration Explorer'

/**
 * The document title: the page's title with the site name after it — unless the
 * title already names Hydration ("… on Hydration", "Hydration referendum #433: …"),
 * where the suffix would only repeat it and push the words a result shows past
 * the cut.
 */
export function documentTitle(title: string): string {
  return /\bHydration\b/.test(title) ? title : `${title} · ${SITE_NAME}`
}

/** Collapses to one line and cuts at a word, so a title never ends mid-word. */
export function clampText(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  const cut = flat.slice(0, max - 1)
  const lastSpace = cut.lastIndexOf(' ')
  return `${(lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`
}

/** The fixed pages' titles, keyed by path (hubs and the session-only pages). */
export const PAGE_TITLES: Readonly<Record<string, string>> = {
  '/': `${SITE_NAME} — blocks, accounts, assets and governance`,
  '/activity': 'Activity',
  '/blocks': 'Blocks',
  '/extrinsics': 'Extrinsics',
  '/events': 'Events',
  '/accounts': 'Accounts',
  '/contracts': 'Contracts',
  '/assets': 'Assets',
  '/governance': 'Governance',
  '/discussions': 'Discussions',
  '/tags': 'Tags',
  '/tags/hydration': 'Hydration tags',
  '/lists': 'Lists',
  '/omnipool': 'Omnipool',
  '/liquidity': 'Liquidity',
  '/hdx': 'HDX price, supply and staking',
  '/hollar': 'HOLLAR stablecoin: supply, peg and collateral',
  '/juicer': 'Juicer',
  '/bil': 'Brazilian Invoice Loans',
  '/intents': 'Intents',
  '/revenue': 'Revenue',
  '/revenue/users': 'User Revenue',
  '/revenue/protocol': 'Protocol Revenue',
  '/volume': 'Volume',
  '/oracles': 'Oracles',
  '/security': 'Security',
  '/mcp': 'MCP server',
  '/notifications': 'Notifications',
  '/api-tokens': 'API tokens',
  '/governance/me': 'My governance',
  '/governance/propose': 'New proposal',
  '/discussions/new': 'Start a discussion',
}

/** The truncated address every explorer titles an account page with. */
export function shortAddress(address: string): string {
  return address.length > 16 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address
}

/** An account: its best-known name, if it has one, before its short address. */
export function accountTitle(name: string | null | undefined, address: string): string {
  const short = shortAddress(address)
  return name ? `${name} · ${short}` : `Hydration account ${short}`
}

/**
 * A registry asset, in the words its searchers use. `name` is null for an entry
 * that carries only a symbol, and a name that only repeats the symbol is left out.
 */
export function assetTitle(symbol: string, name: string | null | undefined): string {
  const named = name && name !== symbol ? `${symbol} (${name})` : symbol
  return `${named} price, liquidity and holders on Hydration`
}

export function holdersTitle(symbol: string): string {
  return `${symbol} holders`
}

/** A cross-chain swap destination (/asset/xc/<slug>). */
export function xcDestinationTitle(symbol: string): string {
  return `${symbol} · cross-chain`
}

/** A pool, by the name its page states (a stableswap share's symbol, an XYK pair, a v3 pool's pair and fee). */
export function poolTitle(name: string): string {
  return `${name} pool on Hydration`
}

/** A /security section, or the overview. */
export function securityTitle(section: string | null): string {
  return section ? `${section} · Security` : 'Security'
}

// Whether a referendum title says anything the index does not: the bare
// "Referendum #123" placeholder (a track in brackets ahead of it, or "Untitled")
// is no title. Only the bare template counts — "Referendum #123 — raise the fee"
// says something.
const PLACEHOLDER_TITLE_RE = /^(?:\[[^\]]*\]\s*)?(?:referend(?:um|a)|ref)\.?\s*#?\s*\d+\.?$/i
export function isPlaceholderReferendumTitle(title: string | null | undefined): boolean {
  const t = (title ?? '').trim()
  if (!t) return true
  if (/^untitled$/i.test(t)) return true
  return PLACEHOLDER_TITLE_RE.test(t)
}

/** A referendum, named by its description's title where it has a real one. */
export function referendumTitle(pallet: 'opengov' | 'democracy', index: number, title: string | null | undefined): string {
  const label = pallet === 'opengov' ? 'Hydration referendum' : 'Hydration Democracy referendum'
  const named = title && !isPlaceholderReferendumTitle(title) ? title.trim() : null
  return named ? `${label} #${index}: ${named}` : `${label} #${index}`
}

/** A forum post (a discussion, or an archive record's description). */
export function postTitle(title: string | null | undefined, fallback: string): string {
  return clampText(title?.trim() || fallback, 90)
}

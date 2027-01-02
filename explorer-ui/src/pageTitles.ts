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
  '/activity': 'Live activity on Hydration: swaps, transfers, lending',
  '/blocks': 'Hydration blocks: the latest and who produced them',
  '/extrinsics': 'Hydration extrinsics: calls, signers and results',
  '/events': 'Hydration runtime events by pallet and name',
  '/accounts': 'Hydration accounts: top holders by value',
  '/contracts': 'EVM contracts on Hydration',
  '/assets': 'Assets: prices, volume, TVL and holders',
  '/governance': 'Hydration governance: referenda, votes and treasury',
  '/discussions': 'Hydration governance forum: ideas and debate',
  '/tags': 'Account tags and public lists on Hydration',
  '/tags/hydration': 'Hydration tags: pools, treasuries and pots by name',
  '/lists': 'Public account lists on Hydration',
  '/omnipool': 'Omnipool: assets, weights, TVL and volume',
  '/liquidity': 'Liquidity pools: TVL, volume and APR',
  '/hdx': 'HDX price, supply and staking',
  '/hollar': 'HOLLAR stablecoin: supply, peg and collateral',
  '/juicer': 'Juicer: yield vaults for GETH and tBTC',
  '/bil': 'Brazilian Invoice Loans (BIL): fixed-rate HOLLAR yield',
  '/intents': 'Limit orders and DCA intents on Hydration',
  '/revenue': 'Hydration revenue: what users and the protocol earn',
  '/revenue/users': 'User Revenue: what people earn on Hydration',
  '/revenue/protocol': 'Protocol Revenue: what Hydration earns, by source',
  '/volume': 'Hydration trading volume by venue, pool and asset',
  '/oracles': 'Oracles: price feeds against the market',
  '/security': 'Hydration security: circuit breakers, limits and freezes',
  '/mcp': 'Hydration MCP server: live chain data for AI agents',
  '/notifications': 'Notifications: alerts for Hydration accounts and prices',
  '/api-tokens': 'API tokens for the Hydration Data API',
  '/governance/me': 'My governance: votes, locks and unlock dates',
  '/governance/propose': 'New proposal: submit a Hydration referendum',
  '/discussions/new': 'Start a discussion in the Hydration forum',
}

/** The truncated address every explorer titles an account page with. */
export function shortAddress(address: string): string {
  return address.length > 16 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address
}

/** A height as text: 18,447,455. */
const grouped = (digits: string): string => Number(digits).toLocaleString('en-US')

export function blockTitle(height: number): string {
  return `Hydration block ${height.toLocaleString('en-US')}`
}

/** An extrinsic by its place in its block, or by its hash. */
export function extrinsicTitle(id: string): string {
  const at = /^(\d{1,15})-(\d{1,9})$/.exec(id)
  return at ? `Extrinsic ${at[2]} in block ${grouped(at[1])}` : `Extrinsic ${shortAddress(id)}`
}

export function eventTitle(id: string): string {
  const at = /^(\d{1,15})-(\d{1,9})$/.exec(id)
  return at ? `Event ${at[2]} in block ${grouped(at[1])}` : `Event ${id}`
}

/** One activity row by its id: "18447455-e12" is event 12, "18447455-2" extrinsic 2. */
export function rowTitle(label: string, id: string): string {
  const at = /^(\d{1,15})-(e?)(\d{1,9})$/.exec(id)
  return at ? `${label} in block ${grouped(at[1])} · ${at[2] ? 'event' : 'extrinsic'} ${at[3]}` : `${label} ${id}`
}

/** A cross-chain transfer by its message: a Wormhole message's sequence, else both ends of its hash. */
export function journeyTitle(id: string): string {
  const seq = /^\d+\/[0-9a-f]{64}\/(\d+)$/i.exec(id)?.[1]
  return `Cross-chain transfer ${seq ? `#${seq}` : shortAddress(id)}`
}

/** An account: its best-known name, if it has one, before its short address. */
export function accountTitle(name: string | null | undefined, address: string): string {
  const short = shortAddress(address)
  return name ? `${name} · ${short}` : `Hydration account ${short}`
}

/** A tag: the accounts that go by its name ("Omnipool" alone is the pool's own page). */
export function tagTitle(name: string, accounts: number): string {
  return `${name} ${accounts === 1 ? 'account' : 'accounts'}${/\bHydration\b/.test(name) ? '' : ' on Hydration'}`
}

/** A public account list. */
export function listTitle(name: string): string {
  return `${name} · account list`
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
  return `${symbol} holders on Hydration`
}

/** A cross-chain swap destination (/asset/xc/<slug>). */
export function xcDestinationTitle(symbol: string): string {
  return `${symbol} cross-chain swaps from Hydration`
}

/** A pool, by the name its page states (a stableswap share's symbol, an XYK pair, a v3 pool's pair and fee). */
export function poolTitle(name: string): string {
  return `${name} pool on Hydration`
}

/** A /security section, or the overview. */
export function securityTitle(section: string | null): string {
  return section ? `${section} · Hydration security` : PAGE_TITLES['/security']!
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

/** A forum post (a discussion, or an archive record's description); a title that only counts it is `fallback`. */
export function postTitle(title: string | null | undefined, fallback: string): string {
  const t = title?.trim() ?? ''
  return clampText(!t || /^(?:untitled|(?:tech\. comm\.|council) motion \d+)$/i.test(t) ? fallback : t, 90)
}

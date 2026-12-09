// The connection a page's head opens ahead of time to the asset-icon host (seo.ts
// renderPreloads), so a cold load's first icons do not wait for DNS, TCP and TLS
// to a third party after the app has booted and its first read has answered.
//
// Only pages that request icons on a cold load name it: a page without icons makes
// no third-party connection, and a preconnect nothing uses is closed unused.
//
// A connection serves only requests of its own credentials mode, so the mode is
// per use. The explorer draws an icon with a plain `<img>` (explorer-ui
// components/ui.tsx CdnIcon: no-CORS, credentialed — a preconnect without
// `crossorigin`), and the pages that colour their charts from the icons also load
// them with `crossOrigin = 'anonymous'` (utils/iconColor.ts: a CORS request without
// credentials — a preconnect with `crossorigin`). A page that does both opens both.
//
// It imports nothing so the explorer's own tests can load it:
// explorer-ui/tests/page-preconnects.test.tsx checks the host against the icon URLs
// the explorer builds and every page name against its page files.

/** The origin every asset and chain icon is first requested from. */
export const ICON_ORIGIN = 'https://cdn.jsdelivr.net'

export type IconMode = 'img' | 'cors'

const IMG: readonly IconMode[] = ['img']
const CORS: readonly IconMode[] = ['cors']
const BOTH: readonly IconMode[] = ['img', 'cors']

/**
 * Per explorer page file (routePages.ts routePage), how its first view requests
 * icons. Measured on cold loads: the account overview, the dashboard, the block,
 * extrinsic and event lists and the governance pages request none.
 */
export const ICON_PAGES: Record<string, readonly IconMode[]> = {
  Activity: IMG, ActivityDetail: IMG, TradeDetail: IMG, DcaSchedule: IMG, DcaExecution: IMG,
  BlockDetail: IMG, ExtrinsicDetail: IMG, Accounts: IMG, Contracts: IMG, TagDetail: IMG,
  Assets: IMG, AssetDetail: IMG, XcDestination: IMG, Hdx: IMG, Juicer: IMG, Bil: IMG, Bonds: IMG,
  Volume: IMG, Oracles: IMG, OracleFeed: IMG, Intent: IMG,
  Omnipool: BOTH, Liquidity: BOTH, PoolDetail: BOTH, UniswapV3Pool: BOTH, Hollar: BOTH, Intents: BOTH,
  Revenue: CORS, RevenueUsers: CORS, RevenueProtocol: CORS,
}

/** The head links that open a page's icon connections; none for a page without icons. */
export function iconPreconnectLinks(page: string | null): string[] {
  const modes = page && Object.hasOwn(ICON_PAGES, page) ? ICON_PAGES[page] : []
  return modes.map(mode => mode === 'cors'
    ? `<link rel="preconnect" href="${ICON_ORIGIN}" crossorigin data-route />`
    : `<link rel="preconnect" href="${ICON_ORIGIN}" data-route />`)
}

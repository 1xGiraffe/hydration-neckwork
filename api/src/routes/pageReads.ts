// The api reads a page's first render makes whose URL the path alone decides, so
// the head renderer (seo.ts) can name them as <link rel="preload" as="fetch"> and a
// cold load starts them beside the entry chunk instead of after the app has booted,
// routed and, for a read that waits on another, received that one too.
//
// Each URL must be byte for byte the one the explorer requests on a fresh load
// (explorer-ui src/api/explorer.ts and src/api/volume.ts, with the arguments the
// page passes), or the preload is a wasted download beside the app's own. It imports
// nothing so the explorer's own tests can load it: explorer-ui/tests/page-reads.test.ts
// builds every URL here with the explorer's api client and the page's own arguments.
//
// Only reads that are on every fresh load of the path, whatever its query string
// (nginx caches the head per path) or the reader's storage: never a live read whose
// URL carries the pushed head or price generation (`h=`, `pg=`), never one whose
// arguments a tab, page or filter in the query string sets (the asset page's
// activity, the governance overview's clock and calendar), never one asked only when
// the content calls for it (the governance overview under a forum post), and never a
// per-account read (the edge holds those to the heavy-read rate).

const API = '/api/explorer'
/** A decimal id the explorer writes back unchanged (`String(Number(id))`). */
const ID = '(0|[1-9]\\d{0,14})'
const match = (re: string, path: string): RegExpExecArray | null => new RegExp(`^${re}$`).exec(path)

// explorer-ui hooks/useExplorerData.ts REFERENDUM_TOP_VOTERS, hooks/useGovernance.ts
// THREAD_PAGE (the thread's first page in its default order) and DISCUSSIONS_PAGE.
const REFERENDUM_TOP_VOTERS = 200
const THREAD_PAGE = 20
const DISCUSSIONS_PAGE = 20
// explorer-ui pages/PoolDetail.tsx: the pool's activity rows and LP ranking page.
const POOL_ACTIVITY_ROWS = 12
const POOL_LPS_PAGE = 10

const YIELDS = `${API}/yields`
const COUNTS = `${API}/counts`
const forumPost = (id: string): string => `${API}/forum/post/${encodeURIComponent(id)}`
const threadFirstPage = (key: string): string => `${API}/forum/thread/${encodeURIComponent(key)}?sort=old&limit=${THREAD_PAGE}`

/** Pages whose reads take no id. */
const FIXED: Record<string, readonly string[]> = {
  '/omnipool': [`${API}/omnipool`, `${API}/omnipool/volume`, YIELDS],
  '/liquidity': [`${API}/pools`, YIELDS],
  '/governance': [`${API}/governance`],
  '/discussions': [`${API}/forum/discussions?sort=active&limit=${DISCUSSIONS_PAGE}`],
  '/extrinsics': [`${API}/daily/extrinsics`, COUNTS, `${API}/filter-names`],
  '/blocks': [COUNTS],
}

/**
 * The api URLs to preload for a page path (trailing slash already stripped, no
 * query string), main read first; empty when none qualifies.
 */
export function pageApiReads(path: string): string[] {
  if (Object.hasOwn(FIXED, path)) return [...FIXED[path]]
  let m: RegExpExecArray | null
  if ((m = match('/referendum/(opengov|democracy)/(0|[1-9]\\d{0,9})', path))) {
    const [, pallet, index] = m
    const key = `${pallet}:${index}`
    return [
      `${API}/referendum/${pallet}/${index}?limit=${REFERENDUM_TOP_VOTERS}`, forumPost(key), threadFirstPage(key),
      `${API}/governance/clock`, `${API}/governance/convictions`,
      // Democracy referenda have no tally chart.
      ...(pallet === 'opengov' ? [`${API}/referendum/${pallet}/${index}/tally-history`] : []),
    ]
  }
  if (path !== '/discussions/new' && (m = match('/discussions/([A-Za-z0-9]{1,40})', path))) return [forumPost(m[1]), threadFirstPage(m[1])]
  if ((m = match(`/pool/${ID}`, path))) {
    const pool = `${API}/pool/${m[1]}`
    return [pool, `${pool}/volume`, YIELDS, `${pool}/lps?offset=0&limit=${POOL_LPS_PAGE}`, `${pool}/activity?limit=${POOL_ACTIVITY_ROWS}`]
  }
  // The asset detail itself is a live read (pg=); its volume section is not.
  if ((m = match(`/(?:asset|holders)/${ID}`, path))) return [`${API}/asset/${m[1]}/volume`]
  if ((m = match(`/block/${ID}`, path))) return [`${API}/block/${m[1]}`, `${API}/block/${m[1]}/activity`]
  if ((m = match(`/extrinsic/${ID}-${ID}`, path))) {
    const at = `${API}/extrinsic-at/${m[1]}/${m[2]}`
    return [at, `${at}/activity`]
  }
  return []
}

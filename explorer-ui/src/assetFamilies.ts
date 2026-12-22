import { ASSET_PRODUCTS, assetProductOf, type AssetProduct } from './assetProducts'
import { bondFamilyUi } from './bondFamilies'
import type { AssetFamily } from './types'
import type { Route } from './router'

// One economic asset can be several registry entries: a token, the pool whose share it
// wraps, a money-market receipt (api/src/services/assetFamilies.ts says which belong
// together). A family has ONE page, and this module decides what that page shows:
//
//   ?view=overview   the product's dashboard (/hdx, /bil, a bond family)
//   ?view=pool       the stableswap pool
//   ?view=token      one member's asset page; ?asset=<id> picks which
//
// The views are the ordinary pages (Hdx, PoolDetail, AssetDetail), so an asset outside
// any family takes the same path with nothing to choose from. Without `view` a page
// opens on its dashboard, a /pool page on the pool and an /asset page on the token,
// except that `tab` or `asset` (the asset page's own state) means the token.

export type FamilyView = 'overview' | 'token' | 'pool'

export interface FamilyPage {
  family: AssetFamily
  view: FamilyView
  /** The member shown in the token view. */
  memberId: number | null
  /** The families read has not settled: members may be missing or unnamed. */
  pending: boolean
}
export interface ResolvedRoute {
  route: Route
  /** Where this URL belongs instead; the route shown is the same either way. */
  redirect: string | null
  page: FamilyPage | null
  /** The URL asks for a view only the families read can name. */
  waiting?: boolean
}

function idOf(route: Route): number | null {
  return route.name === 'asset' || route.name === 'holders' ? route.assetId : route.name === 'pool' ? route.poolId : null
}
function productPathOf(route: Route): string | null {
  if (route.name === 'bonds') return `/${route.family}-bonds`
  return ASSET_PRODUCTS.find(p => p.id === route.name)?.path ?? null
}

/** Whether a route's page depends on the families at all. */
export const isFamilyRoute = (route: Route): boolean => idOf(route) != null || productPathOf(route) != null

// A product as the table alone knows it: its page and members, without the registry's
// symbols. Stands in until the families arrive, and if they never do.
function productFamily(p: AssetProduct): AssetFamily {
  return {
    path: p.path, title: p.title, product: p.id, leadId: p.isAsset ? p.members[0].assetId : null, poolId: null, related: [],
    members: p.members.map(m => ({ asset: { assetId: m.assetId, symbol: `${m.label} #${m.assetId}`, name: null, decimals: 0, parachainId: null }, label: '' })),
  }
}

const hasMember = (f: AssetFamily, id: number): boolean => f.members.some(m => m.asset.assetId === id)
const isPoolPage = (f: AssetFamily): boolean => f.path.startsWith('/pool/')

/** The view a family's page opens on. */
export const homeView = (f: AssetFamily): FamilyView => (f.product ? 'overview' : isPoolPage(f) ? 'pool' : 'token')

/** The URL of one view of a family's page; `rest` carries any further query state. */
export function familyHref(family: AssetFamily, view: FamilyView, memberId?: number | null, rest?: URLSearchParams): string {
  const params = new URLSearchParams()
  if (view === 'token' && memberId != null && memberId !== family.leadId) params.set('asset', String(memberId))
  else if (view !== homeView(family)) params.set('view', view)
  rest?.forEach((v, k) => { if (k !== 'view' && k !== 'asset') params.set(k, v) })
  const q = params.toString()
  return q ? `${family.path}?${q}` : family.path
}

const safeId = (v: string | null): number | null => (v != null && /^(0|[1-9]\d{0,14})$/.test(v) ? Number(v) : null)

/**
 * What to show for a route. `families` is undefined until the read settles, and an
 * empty list when it failed: every page then still works, as only itself.
 */
export function resolveFamilyRoute(route: Route, query: URLSearchParams, families: AssetFamily[] | undefined): ResolvedRoute {
  const plain: ResolvedRoute = { route, redirect: null, page: null }
  const id = idOf(route)
  const productPath = productPathOf(route)
  if (id == null && productPath == null) return plain

  const pending = families === undefined
  const asked = safeId(query.get('asset'))
  const product = id != null ? assetProductOf(id) : ASSET_PRODUCTS.find(p => p.path === productPath)
  const family = families?.find(f => (id != null ? hasMember(f, id) : f.path === productPath))
    ?? (product ? productFamily(product)
      // A bond family's rounds are the registry's to name; its page is known without them.
      : pending && route.name === 'bonds' ? { path: `/${route.family}-bonds`, title: bondFamilyUi(route.family)?.title ?? 'Bonds', product: 'bonds', leadId: null, poolId: null, members: [], related: [] }
        : null)

  if (!family) {
    // Still unknown: trust the URL, so a deep link reads the right entry from the start.
    if (!pending || route.name === 'holders') return plain
    if (route.name === 'asset' && query.get('view') === 'pool') return { ...plain, waiting: true }
    if (asked != null) return { ...plain, route: { name: 'asset', assetId: asked } }
    return route.name === 'pool' && query.get('view') === 'token' ? { ...plain, route: { name: 'asset', assetId: route.poolId } } : plain
  }

  const show = (view: FamilyView, member: number | null, redirect: string | null): ResolvedRoute => ({
    route: view === 'pool' && family.poolId != null ? { name: 'pool', poolId: family.poolId }
      // /holders/<id> stays itself until its redirect names the tab.
      : view === 'token' && member != null ? (redirect && route.name === 'holders' ? route : { name: 'asset', assetId: member })
        : id == null ? route : { name: family.product } as Route,
    redirect,
    page: { family, view, memberId: view === 'token' ? member : null, pending },
  })

  // An entry's own URL leads to the family's page, on the view that URL was about.
  if (id != null && family.path !== `/${route.name}/${id}`) {
    if (route.name === 'pool' && family.poolId !== id) return plain
    const rest = new URLSearchParams(query)
    if (route.name === 'holders' && !rest.get('tab')) rest.set('tab', 'holders')
    const view: FamilyView = route.name === 'pool' ? 'pool'
      // A bare link to a product's own token (HDX) is a link to the product, but bond
      // rounds and vault shares are not: their link names one of several.
      : id === family.leadId && family.product && rest.size === 0 ? 'overview' : 'token'
    return show(view, id, familyHref(family, view, id, rest))
  }

  const known = asked != null && (hasMember(family, asked) || (pending && !product))
  const memberId = known ? asked : family.leadId ?? family.members[0]?.asset.assetId ?? null
  const v = query.get('view')
  const view: FamilyView = v === 'token' || (v === 'overview' && family.product) || (v === 'pool' && family.poolId != null) ? v as FamilyView
    : known || query.get('tab') ? 'token' : homeView(family)
  return show(view, memberId, null)
}

export interface FamilyTab { id: string; label: string; note?: string; to: string; active: boolean }

/** The family page's tabs: dashboard, then the token, its pool and every other entry. */
export function familyTabs(page: FamilyPage, query: URLSearchParams): FamilyTab[] {
  const { family, view, memberId } = page
  // The asset page's tab (Holders, DCAs…) is kept from one member to the next.
  const tab = view === 'token' ? query.get('tab') : null
  const rest = tab ? new URLSearchParams({ tab }) : undefined
  const members: FamilyTab[] = family.members.map(m => ({
    id: String(m.asset.assetId), label: m.asset.symbol, note: m.label, to: familyHref(family, 'token', m.asset.assetId, rest),
    active: view === 'token' && memberId === m.asset.assetId,
  }))
  const pool: FamilyTab[] = family.poolId == null ? [] : [{ id: 'pool', label: 'Pool', to: familyHref(family, 'pool'), active: view === 'pool' }]
  return [
    ...(family.product ? [{ id: 'overview', label: 'Overview', to: familyHref(family, 'overview'), active: view === 'overview' }] : []),
    ...(isPoolPage(family) ? [...pool, ...members] : [...members.slice(0, 1), ...pool, ...members.slice(1)]),
  ]
}

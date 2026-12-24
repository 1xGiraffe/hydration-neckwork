/* eslint-disable react-refresh/only-export-components -- routeElement is exported for the prefetch test */
import { Suspense, useEffect, type ReactElement } from 'react'
import { isChunkLoadError, lazyView } from './lazyWithReload'
import { useDocumentTitle, useNoindex } from './hooks/useDocumentTitle'
import { isFamilyRoute, resolveFamilyRoute } from './assetFamilies'
import { useAssetFamilies } from './hooks/useExplorerData'
import { useRoute, useQuery, Link, paths, parseRoute, redirect, setRoutePrefetcher, type Route } from './router'
import { FamilyPageContext } from './components/AssetFamilyNav'
import { Topbar } from './components/Topbar'
import { HoverCards } from './components/HoverCard'
import { SectionBoundary } from './components/SectionBoundary'
import { useVoteHostWanted } from './vote/voteBus'

// Route-level chunks keep account analytics, HDX charts, and detail views out of
// the landing-page bundle. Each page still exposes a named export for tests.
// A page renders this skeleton itself while its chunk loads (lazyView), and the
// route's Suspense shows the same one for anything inside a page that suspends.
const PAGE_FALLBACK = <div className="wrap"><div className="skeleton" style={{ height: 160, marginTop: 32 }} /></div>
const Dashboard = lazyView(() => import('./pages/Dashboard').then(m => ({ default: m.Dashboard })), PAGE_FALLBACK)
const Activity = lazyView(() => import('./pages/Activity').then(m => ({ default: m.Activity })), PAGE_FALLBACK)
const Blocks = lazyView(() => import('./pages/Blocks').then(m => ({ default: m.Blocks })), PAGE_FALLBACK)
const BlockDetail = lazyView(() => import('./pages/BlockDetail').then(m => ({ default: m.BlockDetail })), PAGE_FALLBACK)
const Extrinsics = lazyView(() => import('./pages/Extrinsics').then(m => ({ default: m.Extrinsics })), PAGE_FALLBACK)
const ExtrinsicDetail = lazyView(() => import('./pages/ExtrinsicDetail').then(m => ({ default: m.ExtrinsicDetail })), PAGE_FALLBACK)
const TradeDetailPage = lazyView(() => import('./pages/TradeDetail').then(m => ({ default: m.TradeDetailPage })), PAGE_FALLBACK)
const DcaSchedule = lazyView(() => import('./pages/DcaSchedule').then(m => ({ default: m.DcaSchedule })), PAGE_FALLBACK)
const Intent = lazyView(() => import('./pages/Intent').then(m => ({ default: m.Intent })), PAGE_FALLBACK)
const Referendum = lazyView(() => import('./pages/Referendum').then(m => ({ default: m.Referendum })), PAGE_FALLBACK)
const Governance = lazyView(() => import('./pages/Governance').then(m => ({ default: m.Governance })), PAGE_FALLBACK)
const Discussions = lazyView(() => import('./pages/Discussions').then(m => ({ default: m.Discussions })), PAGE_FALLBACK)
const Discussion = lazyView(() => import('./pages/Forum').then(m => ({ default: m.Discussion })), PAGE_FALLBACK)
const NewDiscussion = lazyView(() => import('./pages/Forum').then(m => ({ default: m.NewDiscussion })), PAGE_FALLBACK)
const ForumModeration = lazyView(() => import('./pages/ForumModeration').then(m => ({ default: m.ForumModeration })), PAGE_FALLBACK)
const GovernanceSubject = lazyView(() => import('./pages/Forum').then(m => ({ default: m.GovernanceSubject })), PAGE_FALLBACK)
const GovernanceMe = lazyView(() => import('./pages/GovernanceMe').then(m => ({ default: m.GovernanceMe })), PAGE_FALLBACK)
const GovernancePropose = lazyView(() => import('./pages/GovernancePropose').then(m => ({ default: m.GovernancePropose })), PAGE_FALLBACK)
const DcaResolve = lazyView(() => import('./pages/DcaSchedule').then(m => ({ default: m.DcaResolve })), PAGE_FALLBACK)
const DcaExecution = lazyView(() => import('./pages/DcaExecution').then(m => ({ default: m.DcaExecution })), PAGE_FALLBACK)
const ActivityDetailPage = lazyView(() => import('./pages/ActivityDetail').then(m => ({ default: m.ActivityDetailPage })), PAGE_FALLBACK)
const Events = lazyView(() => import('./pages/Events').then(m => ({ default: m.Events })), PAGE_FALLBACK)
const EventDetail = lazyView(() => import('./pages/EventDetail').then(m => ({ default: m.EventDetail })), PAGE_FALLBACK)
const Accounts = lazyView(() => import('./pages/Accounts').then(m => ({ default: m.Accounts })), PAGE_FALLBACK)
const Account = lazyView(() => import('./pages/Account').then(m => ({ default: m.Account })), PAGE_FALLBACK)
const Contracts = lazyView(() => import('./pages/Contracts').then(m => ({ default: m.Contracts })), PAGE_FALLBACK)
const Security = lazyView(() => import('./pages/Security').then(m => ({ default: m.Security })), PAGE_FALLBACK)
const Tags = lazyView(() => import('./pages/Tags').then(m => ({ default: m.Tags })), PAGE_FALLBACK)
const TagsHydration = lazyView(() => import('./pages/Tags').then(m => ({ default: m.TagsHydration })), PAGE_FALLBACK)
const TagDetail = lazyView(() => import('./pages/TagDetail').then(m => ({ default: m.TagDetail })), PAGE_FALLBACK)
const Lists = lazyView(() => import('./pages/Lists').then(m => ({ default: m.Lists })), PAGE_FALLBACK)
const ListDetail = lazyView(() => import('./pages/ListDetail').then(m => ({ default: m.ListDetail })), PAGE_FALLBACK)
const Assets = lazyView(() => import('./pages/Assets').then(m => ({ default: m.Assets })), PAGE_FALLBACK)
const AssetDetail = lazyView(() => import('./pages/AssetDetail').then(m => ({ default: m.AssetDetail })), PAGE_FALLBACK)
const PoolDetail = lazyView(() => import('./pages/PoolDetail').then(m => ({ default: m.PoolDetail })), PAGE_FALLBACK)
const XcDestination = lazyView(() => import('./pages/XcDestination').then(m => ({ default: m.XcDestination })), PAGE_FALLBACK)
const UniswapV3Pool = lazyView(() => import('./pages/UniswapV3Pool').then(m => ({ default: m.UniswapV3Pool })), PAGE_FALLBACK)
const Omnipool = lazyView(() => import('./pages/Omnipool').then(m => ({ default: m.Omnipool })), PAGE_FALLBACK)
const Liquidity = lazyView(() => import('./pages/Liquidity').then(m => ({ default: m.Liquidity })), PAGE_FALLBACK)
const Hdx = lazyView(() => import('./pages/Hdx').then(m => ({ default: m.Hdx })), PAGE_FALLBACK)
const Revenue = lazyView(() => import('./pages/Revenue').then(m => ({ default: m.Revenue })), PAGE_FALLBACK)
const RevenueUsers = lazyView(() => import('./pages/RevenueUsers').then(m => ({ default: m.RevenueUsers })), PAGE_FALLBACK)
const RevenueProtocol = lazyView(() => import('./pages/RevenueProtocol').then(m => ({ default: m.RevenueProtocol })), PAGE_FALLBACK)
const Volume = lazyView(() => import('./pages/Volume').then(m => ({ default: m.Volume })), PAGE_FALLBACK)
const Oracles = lazyView(() => import('./pages/Oracles').then(m => ({ default: m.Oracles })), PAGE_FALLBACK)
const OracleFeed = lazyView(() => import('./pages/OracleFeed').then(m => ({ default: m.OracleFeed })), PAGE_FALLBACK)
const Journey = lazyView(() => import('./pages/Journey').then(m => ({ default: m.Journey })), PAGE_FALLBACK)
const Hollar = lazyView(() => import('./pages/Hollar').then(m => ({ default: m.Hollar })), PAGE_FALLBACK)
const Intents = lazyView(() => import('./pages/Intents').then(m => ({ default: m.Intents })), PAGE_FALLBACK)
const Juicer = lazyView(() => import('./pages/Juicer').then(m => ({ default: m.Juicer })), PAGE_FALLBACK)
const Bil = lazyView(() => import('./pages/Bil').then(m => ({ default: m.Bil })), PAGE_FALLBACK)
const Bonds = lazyView(() => import('./pages/Bonds').then(m => ({ default: m.Bonds })), PAGE_FALLBACK)
const LinkDevice = lazyView(() => import('./pages/LinkDevice').then(m => ({ default: m.LinkDevice })), PAGE_FALLBACK)
const Notifications = lazyView(() => import('./pages/Notifications').then(m => ({ default: m.Notifications })), PAGE_FALLBACK)
const ApiTokens = lazyView(() => import('./pages/ApiTokens').then(m => ({ default: m.ApiTokens })), PAGE_FALLBACK)
const ApiAdmin = lazyView(() => import('./pages/ApiAdmin').then(m => ({ default: m.ApiAdmin })), PAGE_FALLBACK)
const Mcp = lazyView(() => import('./pages/Mcp').then(m => ({ default: m.Mcp })), PAGE_FALLBACK)
// The voting sheets (wallets, composer, cart, unlock) and the chain client behind
// them load only once someone opens one, or returns with votes in the cart.
const VoteHost = lazyView(() => import('./vote/VoteHost'), null)

function VoteHostGate() {
  const wanted = useVoteHostWanted()
  if (!wanted) return null
  return <Suspense fallback={null}><VoteHost /></Suspense>
}

// Consolidated top-level URLs are replaced with the matching Activity tab.
function LegacyRedirect({ to }: { to: string }) {
  useEffect(() => redirect(to), [to])
  return null
}

// A URL that matched no route. The app has already answered 200 — a SPA cannot
// do otherwise — so the page says so to a crawler itself rather than becoming
// another soft 404 counted against the site.
function NotFound({ path }: { path: string }) {
  useNoindex(true)
  useDocumentTitle('Page not found')
  return (
    <div className="wrap"><div className="page-head"><h1 className="page-title">Page not found</h1></div>
      <div className="detail-card" style={{ padding: 32, textAlign: 'center', color: 'var(--text-medium)' }}>
        There is no page at <span className="mono" style={{ color: 'var(--text-high)' }}>{path}</span>.
        <div style={{ marginTop: 16 }}><Link className="hash" to={paths.dashboard()}>Go to the home page</Link></div>
      </div></div>
  )
}

// The element a route renders. Pure, so a link can ask which view a path would
// render (and prefetch its chunk) through the very switch that renders it.
export function routeElement(route: Route): ReactElement {
  switch (route.name) {
    case 'dashboard': return <Dashboard />
    case 'activity': return <Activity />
    case 'legacy': return <LegacyRedirect to={route.to} />
    case 'blocks': return <Blocks />
    case 'block': return <BlockDetail height={route.height} />
    case 'extrinsics': return <Extrinsics />
    case 'extrinsic': return <ExtrinsicDetail id={route.id} />
    case 'activity-detail':
      return route.slug === 'swap'
        ? <TradeDetailPage id={route.id} slug="swap" />
        : <ActivityDetailPage slug={route.slug} id={route.id} />
    case 'dca-schedule': return <DcaSchedule scheduleId={route.scheduleId} />
    case 'intent': return <Intent intentId={route.intentId} />
    case 'journey': return <Journey id={route.id} />
    case 'referendum': return <Referendum pallet={route.pallet} index={route.index} />
    case 'governance': return <Governance />
    case 'discussions': return <Discussions />
    case 'discussion': return <Discussion id={route.id} />
    case 'discussionNew': return <NewDiscussion />
    case 'governanceModeration': return <ForumModeration />
    case 'governanceSubject': return <GovernanceSubject subject={route.subject} id={route.id} />
    case 'governanceMe': return <GovernanceMe />
    case 'governancePropose': return <GovernancePropose />
    case 'dca-execution': return <DcaExecution height={route.height} eventIndex={route.eventIndex} />
    case 'dca-resolve': return <DcaResolve height={route.height} index={route.index} kind={route.kind} />
    case 'events': return <Events />
    case 'event': return <EventDetail id={route.id} />
    case 'accounts': return <Accounts />
    case 'account': return <Account address={route.address} />
    case 'contracts': return <Contracts />
    case 'security': return <Security section={route.section} />
    case 'tags': return <Tags />
    case 'tags-hydration': return <TagsHydration />
    case 'tag': return <TagDetail tagId={route.tagId} />
    case 'lists': return <Lists />
    case 'list': return <ListDetail listId={route.listId} />
    case 'assets': return <Assets />
    case 'hdx': return <Hdx />
    case 'revenue': return <Revenue />
    case 'revenueUsers': return <RevenueUsers />
    case 'revenueProtocol': return <RevenueProtocol />
    case 'volume': return <Volume />
    case 'oracles': return <Oracles />
    case 'oracle': return <OracleFeed feed={route.feed} />
    case 'hollar': return <Hollar />
    case 'intents': return <Intents />
    case 'juicer': return <Juicer />
    case 'bil': return <Bil />
    case 'bonds': return <Bonds family={route.family} />
    case 'asset': return <AssetDetail assetId={route.assetId} />
    case 'holders': return <AssetDetail assetId={route.assetId} initialTab="holders" />
    case 'pool': return <PoolDetail poolId={route.poolId} />
    case 'xcDestination': return <XcDestination slug={route.slug} />
    case 'v3pool': return <UniswapV3Pool address={route.address} />
    case 'omnipool': return <Omnipool />
    case 'liquidity': return <Liquidity />
    case 'link-device': return <LinkDevice />
    case 'notifications': return <Notifications />
    case 'api-tokens': return <ApiTokens />
    case 'api-admin': return <ApiAdmin />
    case 'mcp': return <Mcp />
    case 'notfound': return <NotFound path={route.path} />
  }
}

// Hovering or focusing a link fetches its page's chunk (router.tsx, Link). A
// redirect or the not-found card has no chunk of its own and is skipped.
setRoutePrefetcher(path => {
  const { route } = resolveFamilyRoute(parseRoute(path), new URLSearchParams(path.split('?')[1] ?? ''), undefined)
  const view = routeElement(route).type as { prefetch?: () => Promise<void> }
  if (typeof view.prefetch === 'function') void view.prefetch()
})

// The page of a route, resolved through its asset's family: which view of the family's
// one page the URL names, and the URL it belongs at (assetFamilies.ts).
function RoutedPage({ route }: { route: Route }) {
  const query = useQuery()
  const families = useAssetFamilies(isFamilyRoute(route))
  const resolved = resolveFamilyRoute(route, query, families.data?.families ?? (families.isFetched ? [] : undefined))
  const to = resolved.redirect
  useEffect(() => { if (to) redirect(to) }, [to])
  // A page that throws replaces only itself (the nav stays usable), and leaving it clears
  // the error: a family's views share a path, so the view is part of what was left. A
  // chunk-load failure still reaches the root's "new version" card.
  const view = resolved.page ? `${resolved.page.view}:${resolved.page.memberId ?? ''}` : ''
  return (
    <SectionBoundary label="This page" resetKey={`${window.location.pathname} ${view}`} passThrough={isChunkLoadError}>
      <Suspense fallback={PAGE_FALLBACK}>
        {resolved.waiting ? PAGE_FALLBACK
          : <FamilyPageContext.Provider value={resolved.page}>{routeElement(resolved.route)}</FamilyPageContext.Provider>}
      </Suspense>
    </SectionBoundary>
  )
}

export default function App() {
  const route = useRoute()

  // Keep the theme initialised (data-theme is bootstrapped in index.html).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === '/' && e.target instanceof HTMLElement && e.target.tagName !== 'INPUT' && e.target.tagName !== 'TEXTAREA') {
        e.preventDefault()
        const el = document.getElementById('heroSearchInput') || document.getElementById('topbarSearchInput')
        el?.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  return (
    <>
      <a className="skip-link" href="#view">Skip to content</a>
      <Topbar route={route} />
      <main id="view" tabIndex={-1}>
        <RoutedPage route={route} />
      </main>
      <HoverCards />
      <VoteHostGate />
    </>
  )
}

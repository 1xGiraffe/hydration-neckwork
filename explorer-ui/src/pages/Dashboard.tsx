import { useEffect, useState, type ReactNode } from 'react'
import { SearchBar } from '../components/SearchBar'
import { useDocumentTitle } from '../hooks/useDocumentTitle'
import { PAGE_TITLES } from '../pageTitles'
import { useAssets, useGovernanceReferenda, useStats } from '../hooks/useExplorerData'
import { useDiscussions } from '../hooks/useGovernance'
import { useNow } from '../hooks/useNow'
import { Link, paths } from '../router'
import { Ago, AssetIcon, Dash, F, Usd } from '../components/ui'

// The start page: the search first, then what the chain is doing and where to go —
// the head, the day's counts, the assets holding the most value, the newest
// referenda and discussions, and the hubs. Every read is one the hub pages already
// make (stats, the asset directory, the referenda list, the discussions list), all
// micro-cached by the edge; the three lists below the fold wait until they near
// the viewport, so the search and the head paint on their own.

const TOP_ASSETS = 8
const LATEST = 6

// The hubs, as the top bar groups them, each with what a reader finds there.
const HUBS: { to: string; label: string; note: string }[] = [
  { to: paths.assets(), label: 'Assets', note: 'prices, holders, TVL' },
  { to: paths.liquidity(), label: 'Liquidity', note: 'every pool and its TVL' },
  { to: paths.hdx(), label: 'HDX', note: 'price, supply, staking' },
  { to: paths.hollar(), label: 'HOLLAR', note: 'supply, peg, collateral' },
  { to: paths.governance(), label: 'Governance', note: 'referenda and votes' },
  { to: paths.discussions(), label: 'Discussions', note: 'the governance forum' },
  { to: paths.revenue(), label: 'Revenue', note: 'what users and the protocol earn' },
  { to: paths.volume(), label: 'Volume', note: 'trading by venue, pool, asset' },
  { to: paths.security(), label: 'Security', note: 'limits, breakers, oracles' },
  { to: paths.activity(), label: 'Activity', note: 'every classified action' },
  { to: paths.accounts(), label: 'Accounts', note: 'the directory, ranked' },
  { to: paths.blocks(), label: 'Blocks', note: 'the chain as it is produced' },
]

// Whether an element has come within a screen of the viewport — once, for good: a
// list that loaded stays loaded. Without IntersectionObserver it loads at once.
const OBSERVABLE = typeof IntersectionObserver !== 'undefined'

function useNearViewport(): [boolean, (el: HTMLElement | null) => void] {
  const [el, setEl] = useState<HTMLElement | null>(null)
  const [near, setNear] = useState(!OBSERVABLE)
  useEffect(() => {
    if (!el || near) return
    const observer = new IntersectionObserver(entries => { if (entries.some(e => e.isIntersecting)) setNear(true) }, { rootMargin: '400px 0px' })
    observer.observe(el)
    return () => observer.disconnect()
  }, [el, near])
  return [near, setEl]
}

function Panel({ title, more, children, anchor }: { title: string; more: { to: string; label: string }; children: ReactNode; anchor?: (el: HTMLElement | null) => void }) {
  return (
    <section className="panel home-panel" ref={anchor}>
      <div className="panel-head"><h2 className="t">{title}</h2><Link to={more.to}>{more.label} →</Link></div>
      {children}
    </section>
  )
}

function ListSkeleton({ rows }: { rows: number }) {
  return <ul className="home-list" aria-hidden="true">{Array.from({ length: rows }, (_, i) => <li key={i}><div className="skeleton" style={{ height: 18, width: `${70 - (i % 3) * 12}%` }} /></li>)}</ul>
}

function NetworkCards() {
  const { data } = useStats()
  const card = (k: string, v: ReactNode, s?: ReactNode) => (
    <div className="hdx-card">
      <div className="hk">{k}</div>
      <div className="hv">{data ? v : <span className="skeleton" style={{ display: 'inline-block', height: 18, width: 80 }} />}</div>
      {s && <div className="hs">{s}</div>}
    </div>
  )
  return (
    <div className="hdx-cards home-cards">
      {card('Latest block', data && <Link to={paths.block(data.headBlock)}>#{F.int(data.headBlock)}</Link>, data && <>finalized #{F.int(data.finalizedBlock)}</>)}
      {card('Extrinsics · 24H', data && F.int(data.extrinsics24h))}
      {card('Transfers · 24H', data && F.int(data.transfers24h))}
      {card('Active accounts · 24H', data && F.int(data.activeAccounts24h))}
      {card('HDX price', data && (data.hdxPrice != null ? F.priceUsd(data.hdxPrice) : <Dash />), <Link to={paths.hdx()}>HDX dashboard</Link>)}
    </div>
  )
}

function TopAssets() {
  const [near, anchor] = useNearViewport()
  const { data, isError } = useAssets(near)
  const rows = (data ?? []).filter(a => !a.xcDestination).slice(0, TOP_ASSETS)
  return (
    <Panel title="Top assets" more={{ to: paths.assets(), label: 'All assets' }} anchor={anchor}>
      {!data ? (isError ? <p className="home-empty">The asset directory is not available right now.</p> : <ListSkeleton rows={TOP_ASSETS} />) : (
        <ul className="home-list">
          {rows.map(a => (
            <li key={a.assetId}>
              <Link to={paths.asset(a.assetId)} className="home-asset">
                <AssetIcon assetId={a.assetId} iconAssetId={a.iconAssetId} iconAssetIds={a.iconAssetIds} symbol={a.symbol} size={24} parachainId={a.parachainId} origin={a.origin} />
                <span className="home-asset-name"><span className="home-strong">{a.symbol}</span>{a.name && a.name !== a.symbol && <span className="muted"> {a.name}</span>}</span>
              </Link>
              <span className="home-figure mono">{a.price != null ? F.priceUsd(a.price) : <Dash />}</span>
              <span className="home-figure mono muted" title="Value held on Hydration">{a.amountUsd != null ? <Usd v={a.amountUsd} /> : <Dash />}</span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  )
}

function trackWord(name: string | undefined): string | null {
  if (!name) return null
  const words = name.replace(/_/g, ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

function LatestReferenda({ now }: { now: number }) {
  const [near, anchor] = useNearViewport()
  const { data, isError } = useGovernanceReferenda('opengov', undefined, 0, near)
  const rows = (data?.rows ?? []).slice(0, LATEST)
  return (
    <Panel title="Latest referenda" more={{ to: paths.governance(), label: 'Governance' }} anchor={anchor}>
      {!data ? (isError ? <p className="home-empty">Referenda are not available right now.</p> : <ListSkeleton rows={LATEST} />) : (
        <ul className="home-list">
          {rows.map(r => (
            <li key={r.index} className="home-stack">
              <Link to={paths.referendum(r.pallet, r.index)} className="home-title"><span className="mono muted">#{r.index}</span> {r.title ?? `Referendum #${r.index}`}</Link>
              <span className="home-meta">{[r.status, trackWord(r.track?.name)].filter(Boolean).join(' · ')} · <Ago ts={r.timestamp} now={now} /></span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  )
}

function LatestDiscussions({ now }: { now: number }) {
  const [near, anchor] = useNearViewport()
  const { data, isError } = useDiscussions({ sort: 'new', enabled: near })
  const rows = (data?.pages[0]?.rows ?? []).slice(0, LATEST)
  return (
    <Panel title="Latest discussions" more={{ to: paths.discussions(), label: 'Discussions' }} anchor={anchor}>
      {!data ? (isError ? <p className="home-empty">The forum is still loading.</p> : <ListSkeleton rows={LATEST} />) : (
        <ul className="home-list">
          {rows.map(d => (
            <li key={d.postId} className="home-stack">
              <Link to={paths.discussion(d.postId)} className="home-title">{d.title || 'Untitled'}</Link>
              <span className="home-meta">started <Ago ts={d.createdAt} now={now} /> · {d.commentsCount} {d.commentsCount === 1 ? 'comment' : 'comments'}</span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  )
}

export function Dashboard() {
  useDocumentTitle(PAGE_TITLES['/'])
  const now = useNow(30_000)
  return (
    <>
      <section className="hero hero-search start">
        <div className="wrap">
          <h1 className="sr-only">Hydration explorer</h1>
          <SearchBar variant="hero" />
        </div>
      </section>
      <div className="wrap home">
        <NetworkCards />
        <div className="home-grid">
          <TopAssets />
          <LatestReferenda now={now} />
          <LatestDiscussions now={now} />
          <section className="panel home-panel">
            <div className="panel-head"><h2 className="t">Explore</h2></div>
            <ul className="home-hubs">
              {HUBS.map(h => (
                <li key={h.to}><Link to={h.to}><span className="home-strong">{h.label}</span><span className="muted">{h.note}</span></Link></li>
              ))}
            </ul>
          </section>
        </div>
      </div>
    </>
  )
}

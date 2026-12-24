import { useEffect, useState } from 'react'
import { lazyView } from '../lazyWithReload'
import { useActivityCount, useAsset, useAssetActivity, useAssetDcas, useAssetLimitOrders, useHolders, useMmMarkets, useStats } from '../hooks/useExplorerData'
import { WithNow } from '../hooks/useNow'
import { api } from '../api/explorer'
import { useYields } from '../hooks/usePositions'
import { AssetCrumbs, AssetFamilyNav, useFamilyPage } from '../components/AssetFamilyNav'
import { ReserveRate } from '../components/positions/ReserveRate'
import { useDocumentTitle } from '../hooks/useDocumentTitle'
import { assetTitle, holdersTitle } from '../pageTitles'
import { Link, paths, navigate, useQuery, useQueryValue, setQuery } from '../router'
import { Usd, Amt, PriceUsd, F, AssetChip, AssetIcon, AssetAmount, AddrPill, AssetDetailSkeleton, TableSkeleton, EmptyRow, rowNav, accountHref, TagGroupPill, ActivityChips, Pager, normalizeActivityType, normalizeActivityAction, Dash, LoadError, pendingRows } from '../components/ui'
import { ActiveDcaTable } from '../components/AccountSections'
import { bondDate } from '../components/positions/bondStatus'
import { bondFamilyUi } from '../bondFamilies'
import { AssetOrderBook } from '../components/AssetOrderBook'
import { AssetLiquidityTab } from '../components/AssetLiquidity'
import { AssetVolumeSection } from '../components/VolumeCharts'
import { FilterZone, useFilters } from '../components/Filters'
import { activityFilterFields } from '../components/activityFilters'
import { PriceChart, ema7 } from '../components/PriceChart'
import { seriesEndedOn } from '../components/performance'
import { ActivityTable, ChainBadge, HydrationBadge } from '../components/ActivityTable'
import { BellIcon } from '../components/NotifyButton'
import type { AlertPreset } from '../components/NewAlertDialog'
import { ASSET_ALERT_MIN_USD, assetRuleCount } from '../notificationKinds'
import { useNotificationMutation, useNotificationsOverview } from '../hooks/useNotifications'
import { userApi } from '../api/explorer'
import { useSession } from '../session'
import { requestConnect } from '../connectDialog'
import { stashPendingNotification } from '../pendingNotification'
import { offeredPages } from '../utils/activityPaging'
import type { AssetListItem, NotificationKind, NotificationRuleInput, WormholeAssetBridge } from '../types'

// The alert dialog is only reached by clicking one of the header's buttons, so it
// costs this page nothing until then — the same lazy mount the notifications page
// gives it.
const NewAlertDialog = lazyView(() => import('../components/NewAlertDialog').then(m => ({ default: m.NewAlertDialog })), null)

const PREIS_URL = (import.meta.env.VITE_PREIS_URL as string | undefined) || 'http://localhost:5173'
const PREIS_DEFAULT_QUOTE_ID = 10
const PREIS_STABLE_FALLBACK_QUOTE: Record<number, number> = { 10: 22, 22: 10 }

function preisPairUrl(assetId: number): string {
  const base = PREIS_URL.replace(/\/+$/, '')
  const quoteId = PREIS_STABLE_FALLBACK_QUOTE[assetId] ?? PREIS_DEFAULT_QUOTE_ID
  return `${base}/${assetId}-${quoteId}`
}

// How a strategy's share token is priced: its NAV (strategySharePrice.ts), not a market feed.
const VALUATION_NOTE: Record<number, string> = {
  55: 'The vault’s NAV in HOLLAR',
  550: 'The vault share BIL wraps 1:1, valued at its NAV in HOLLAR. Its TVL counts the same uBIL as BIL’s (most uBIL is supplied as BIL), so the two are the same money, never to be summed; its price history below is BIL’s BIL/HOLLAR pool series, as uBIL has no market of its own',
  5551: 'The vault’s exchange rate in its collateral',
  5552: 'The vault’s exchange rate in its collateral',
}

export function AssetDetail({ assetId, initialTab = 'activity' }: { assetId: number; initialTab?: 'holders' | 'activity' }) {
  const { data, isLoading, isError } = useAsset(assetId)
  // The head's own title (no live price: a crawler indexes what the app leaves).
  useDocumentTitle(data ? (initialTab === 'holders' ? holdersTitle(data.asset.symbol) : assetTitle(data.asset.symbol, data.asset.name)) : null)
  const q = useQuery()
  // On a product's page a missing `tab` means the dashboard, so the first tab is named there.
  const bareTab = useFamilyPage()?.family.product ? 'activity' : null
  const rawTab = q.get('tab')
  const tab = (rawTab === 'holders' || rawTab === 'activity' || rawTab === 'dcas' || rawTab === 'orders' || rawTab === 'liquidity' ? rawTab : initialTab) as 'holders' | 'activity' | 'dcas' | 'orders' | 'liquidity'
  const activityType = normalizeActivityType(useQueryValue('type', 'all'))
  // Activities filters — the same set as the global feed minus the token combo
  // (this page IS the token filter). `page` resets whenever a filter changes.
  const activityFilters = useFilters({ reservedKeys: ['tab', 'type', 'page', 'hpage'], pageKey: 'page', keys: ['action', 'from', 'to', 'min', 'minRevenue'] })
  const activityAction = normalizeActivityAction(activityType, activityFilters.values.action ?? '')
  const requestedPage = parseInt(q.get('page') ?? '', 10)
  const activityPage = Number.isFinite(requestedPage) && requestedPage > 0 ? requestedPage : 0
  const a = data?.asset
  const chCol = (c: number | null | undefined) => c == null ? 'var(--text-low)' : c >= 0 ? 'var(--green)' : 'var(--red)'
  // A series that stopped has no current average, and preis no longer lists the asset.
  const [openedAt] = useState(() => Date.now())
  const priceEnded = seriesEndedOn(data?.priceDates, openedAt) != null
  const emaNow = data && !priceEnded ? ema7(data.priceSeries) : null
  // The asset activity is fetched server-side, scoped to this asset over the full
  // block range (the global activity only carries the last ~100 rows, which never
  // include low-activity assets). The type chip filters server-side too, so rare
  // categories aren't starved by the row cap.
  const ACTIVITY_PAGE = 40
  const activity = useAssetActivity(assetId, activityType, activityPage * ACTIVITY_PAGE, activityAction || undefined, tab === 'activity',
    activityFilters.values.from, activityFilters.values.to, activityFilters.values.min || undefined,
    activityFilters.values.minRevenue || undefined)
  const assetActivity = activity.data ?? []
  // Asset activity is served by the global feed's endpoint under the same
  // per-category depth bound, so the › arrow has to stop where that bound does —
  // one page further is a refused request. Only `maxOffset` is read here: the total
  // that comes with it is the chain-wide feed's length, not this asset's.
  const activityBound = useActivityCount(activityType, activityFilters.values.from, activityFilters.values.to,
    { min: activityFilters.values.min || undefined, minRevenue: activityFilters.values.minRevenue || undefined },
    activityAction || undefined)
  const activityPages = offeredPages({ page: activityPage, rowsOnPage: assetActivity.length, maxOffset: activityBound.data?.maxOffset, pageSize: ACTIVITY_PAGE })
  // Holders are paginated server-side (no cap) — fetched only while the tab is open.
  const HOLDERS_PAGE = 50
  const hp = parseInt(q.get('hpage') ?? '', 10)
  const hpage = Number.isFinite(hp) && hp > 0 ? hp : 0
  const setHpage = (p: number) => setQuery({ hpage: p > 0 ? String(p) : null })
  const holders = useHolders(assetId, hpage * HOLDERS_PAGE, HOLDERS_PAGE, tab === 'holders')
  const holderRows = holders.data?.holders ?? []
  const holderCount = data?.holderCount ?? 0
  const holderPages = Math.max(1, Math.ceil((holders.data?.total ?? holderCount) / HOLDERS_PAGE))
  // Ongoing DCA orders trading this asset — fetched only while the tab is open.
  // Stats (head block, measured block time) feed the live "next trade" cells.
  const dcas = useAssetDcas(assetId, tab === 'dcas')
  const dcaBuys = dcas.data?.buys ?? []
  const dcaSells = dcas.data?.sells ?? []
  const { data: stats } = useStats(tab === 'dcas' && !!(dcaBuys.length || dcaSells.length))
  // Resting limit orders on this asset — its own tab, its own tab-scoped fetch.
  const book = useAssetLimitOrders(assetId, tab === 'orders')
  // A /hdx "N orders" deep link lands with ?side=buys|sells: scroll that section
  // into view once there are rows to scroll to. The path navigation has already
  // reset scroll to the top, so this fires at most once per landing; switching
  // tabs clears `side`, so a later return to the tab stays where the reader is.
  // Readiness needs BOTH payloads: the sections mount only once the asset detail
  // is in (the page-level skeleton gate), and the DCA rows can win that race.
  const side = q.get('side')
  const dcasReady = !!dcas.data && !!data
  useEffect(() => {
    if (tab !== 'dcas' || !dcasReady || (side !== 'buys' && side !== 'sells')) return
    document.getElementById(`dca-${side}`)?.scrollIntoView()
  }, [tab, side, dcasReady])

  return (
    <div className="wrap">
      <div className="page-head">
        <AssetCrumbs label={a?.symbol ?? String(assetId)} />
        <div className="detail-header">
          <h1 className="page-title">{a && <AssetIcon assetId={a.assetId} iconAssetId={a.iconAssetId} iconAssetIds={a.iconAssetIds} symbol={a.symbol} size={30} parachainId={a.parachainId} origin={a.origin} />} {a?.symbol ?? a?.name ?? `Asset`} <span className="sub muted">#{a?.assetId ?? assetId}</span></h1>
          {a && <AssetAlertActions asset={a} />}
        </div>
      </div>
      <AssetFamilyNav />

      {isError ? <div className="detail-card" style={{ padding: 32, textAlign: 'center', color: 'var(--text-medium)' }}>Asset not found</div>
        : isLoading || !data || !a ? <AssetDetailSkeleton /> : (
          <>
            <div className="detail-card"><div className="dl">
              <div className="dt">Asset ID</div><div className="dd num">#{a.assetId}</div>
              <div className="dt">Name</div><div className="dd">{a.name ?? a.symbol}</div>
              <div className="dt">Decimals</div><div className="dd num">{a.decimals}</div>
              <div className="dt">Price</div><div className="dd mono"><PriceUsd v={a.price} /> <span style={{ color: chCol(a.change24h), marginLeft: 8 }}>{F.pct(a.change24h)}</span>{emaNow != null && <span className="mono ema-tag">EMA7 <PriceUsd v={emaNow} /></span>}</div>
              <div className="dt">Holders</div><div className="dd num">{F.int(data.holderCount)}</div>
              <div className="dt">TVL</div><div className="dd mono"><Usd v={data.totalUsd} /></div>
              {data.bridge && <BridgeRow bridge={data.bridge} />}
              {VALUATION_NOTE[a.assetId] && <>
                <div className="dt">Valuation</div>
                <div className="dd muted">{VALUATION_NOTE[a.assetId]}</div>
              </>}
              <MoneyMarketRow assetId={a.assetId} listed={!!data.liquidations} />
              {/* A bond: what it redeems for and when, and how the price above is stated —
                  face from maturity, face discounted at its own issue yield before it. Its
                  price history below is the underlying's (face). */}
              {data.bond && (() => {
                const bond = data.bond
                const sym = bond.underlying.symbol
                const page = bond.family ? `${paths.bonds(bond.family)}${bond.round != null ? `#round-${bond.round}` : ''}` : null
                return <>
                  <div className="dt">Bond</div>
                  <div className="dd">
                    {page ? <Link to={page}>{bondFamilyUi(bond.family ?? '')?.title ?? `${sym} Bonds`}{bond.round != null ? ` · round ${bond.round}` : ''}</Link> : 'Bond'}
                    <div className="muted" style={{ marginTop: 2 }}>Redeems 1:1 for <AssetChip asset={bond.underlying} /> {bond.matured ? 'since' : 'from'} {bondDate(bond.maturityAt)}
                      {bond.matured ? ' — redeemable now, valued at face.'
                        : bond.saleOpen && bond.salePrice != null ? ` — valued at its sale’s price, ${bond.salePrice.toFixed(4)} ${sym} per bond (net of the fee), while the sale stands.`
                        : bond.valueFactor != null ? ` — valued at its sale’s price accreting to face by maturity: ${bond.valueFactor.toFixed(4)} ${sym} per bond today.`
                        : ' — no sale price to value it by before then, so it is unpriced.'} Its price history is {sym}’s × that rule.</div>
                  </div>
                </>
              })()}
              {/* Collateral seized from borrowers in the money market, over the
                  asset's full history. Present for every asset the market holds or
                  has held — a reserve that has never been liquidated reads $0. */}
              {data.liquidations && <>
                <div className="dt">Liquidated</div>
                <div className="dd mono"><Usd v={data.liquidations.total.valueUsd} />
                  <span className="muted" style={{ marginLeft: 8 }}><Amt raw={data.liquidations.total.amount} dec={data.liquidations.decimals} /> {a.symbol}</span>
                </div>
              </>}
            </div></div>

            {data.priceSeries.length > 1 && (
              <>
                <h2 className="sec-title" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>Price
                  {!priceEnded && <a className="ext-link" style={{ marginLeft: 'auto', textTransform: 'none', letterSpacing: 0 }} href={preisPairUrl(assetId)} target="_blank" rel="noopener">Open in preis ↗</a>}
                </h2>
                <PriceChart data={data.priceSeries} dates={data.priceDates} price={a.price} change24h={a.change24h} change7d={a.change7d}
                  liquidations={data.liquidations} asset={a} zoomKey="zp"
                  refine={(dates => dates && dates.length === data.priceSeries.length
                    ? async (fromSec: number, toSec: number, points: number) => {
                      // Base points are daily closes stamped at their interval start;
                      // pad `to` by a day so the last day's finer candles are included.
                      const from = fromSec, to = toSec + 86_400
                      if (!Number.isFinite(from) || !Number.isFinite(to)) return null
                      const w = await api.assetPrices(assetId, from, to, points)
                      return w.priceSeries.length > 1 ? { data: w.priceSeries, dates: w.priceDates } : null
                    }
                    : undefined)(data.priceDates)} />
              </>
            )}

            <AssetVolumeSection assetId={a.assetId} symbol={a.symbol} />

            <div className="tabs">
              <button className={tab === 'activity' ? 'active' : ''} onClick={() => initialTab === 'holders' ? navigate(paths.asset(assetId)) : setQuery({ tab: bareTab, page: null, hpage: null, side: null })}>Activities</button>
              <button className={tab === 'holders' ? 'active' : ''} onClick={() => setQuery({ tab: 'holders', page: null, hpage: null, side: null })}>Holders <span className="cnt">{F.int(data.holderCount)}</span></button>
              <button className={tab === 'liquidity' ? 'active' : ''} onClick={() => setQuery({ tab: 'liquidity', page: null, hpage: null, side: null })}>Liquidity {data.liquiditySourceCount != null && <span className="cnt">{F.int(data.liquiditySourceCount)}</span>}</button>
              <button className={tab === 'dcas' ? 'active' : ''} onClick={() => setQuery({ tab: 'dcas', page: null, hpage: null, side: null })}>DCAs <span className="cnt">{F.int(data.dcaCount)}</span></button>
              <button className={tab === 'orders' ? 'active' : ''} onClick={() => setQuery({ tab: 'orders', page: null, hpage: null, side: null })}>Limit orders {data.limitOrderCount != null && <span className="cnt">{F.int(data.limitOrderCount)}</span>}</button>
            </div>

            {tab === 'activity' && <>
              <ActivityChips value={activityType} onChange={v => setQuery({ type: v === 'all' ? null : v, action: null, page: null })} />
              <FilterZone fields={activityFilterFields(activityType, [], false)} values={{ ...activityFilters.values, action: activityAction }} onChange={activityFilters.onChange} onClear={activityFilters.onClear} />
              <WithNow>{now => <ActivityTable rows={assetActivity} now={now} live={activityPage === 0} anchorRef={activity.anchorRef} loading={activity.isFetching && !assetActivity.length} pending={activity.isPlaceholderData} pageSize={ACTIVITY_PAGE}
                error={activity.error} onRetry={() => { void activity.refetch() }} />}</WithNow>
              <Pager page={activityPage} hasNext={activityPages.hasNext} note={activityPages.note} onPage={p => setQuery({ page: p > 0 ? String(p) : null })} />
            </>}

            {tab === 'holders' && (
              <div className="panel"><table className="tbl">
                <thead><tr><th style={{ width: 50 }}>#</th><th>Holder</th><th className="r">Balance</th><th className="r">Value</th><th className="r">Share</th></tr></thead>
                <tbody {...pendingRows(holders.isPlaceholderData)}>
                  {holders.isLoading && !holderRows.length ? <TableSkeleton cols={5} rows={HOLDERS_PAGE} />
                    : holderRows.length ? holderRows.map((h, i) => (
                    // Semantic key (Accounts' rowKey idiom): a login can regroup
                    // a row from account to viewer-tag between polls, and an
                    // index key would then recycle the old row's DOM state.
                    <tr key={h.tag ? `tag:${h.tag.tagId}` : h.account ? `account:${h.account.accountId}` : `row:${i}`} {...(h.account ? rowNav(accountHref(h.account)) : {})}>
                      <td data-label="Rank" className="mono muted">{h.rank}</td>
                      <td data-label="Holder">{h.tag ? <TagGroupPill tag={h.tag} /> : h.account ? <AddrPill account={h.account} noCopy /> : <Dash />}</td>
                      <td data-label="Balance" className="r"><AssetAmount asset={a} raw={h.balance} /></td>
                      <td data-label="Value" className="r mono"><Usd v={h.valueUsd} /></td>
                      <td data-label="Share" className="r mono muted">{F.share(h.share ?? 0)}</td>
                    </tr>
                  )) : <EmptyRow cols={5}>No holders</EmptyRow>}
                </tbody>
              </table>
              <Pager page={hpage} totalPages={holderPages} onPage={setHpage} />
              </div>
            )}

            {tab === 'liquidity' && <AssetLiquidityTab asset={a} />}

            {/* The same table an account's active orders use, one section per
                side of THIS asset, each an anchor for the /hdx "N orders" links.
                Empty sections stay visible: "no ongoing sells" is an answer. */}
            {tab === 'dcas' && (
              dcas.isLoading && !dcas.data
                ? <div className="panel"><table className="tbl"><tbody><TableSkeleton cols={8} rows={6} /></tbody></table></div>
                : dcas.isError
                  ? <LoadError title="Couldn’t load the DCA orders" onRetry={() => { void dcas.refetch() }} />
                  : <WithNow>{now => <>
                    {/* scrollMarginTop keeps a scrolled-to section title clear of
                        the 61px sticky topbar. */}
                    <div id="dca-buys" style={{ scrollMarginTop: 74 }}>
                      <ActiveDcaTable dcas={dcaBuys} showOwner totals headBlock={stats?.headBlock ?? 0} headTime={stats?.headTime} now={now} blockSec={stats?.avgBlockSec}
                        title={<>Buys · {dcaBuys.length} <span style={{ color: 'var(--text-low)', textTransform: 'none', letterSpacing: 0 }}>· ongoing orders buying {a.symbol}</span></>}
                        emptyText={`No ongoing DCA orders buying ${a.symbol}`} />
                    </div>
                    <div id="dca-sells" style={{ scrollMarginTop: 74 }}>
                      <ActiveDcaTable dcas={dcaSells} showOwner totals headBlock={stats?.headBlock ?? 0} headTime={stats?.headTime} now={now} blockSec={stats?.avgBlockSec}
                        title={<>Sells · {dcaSells.length} <span style={{ color: 'var(--text-low)', textTransform: 'none', letterSpacing: 0 }}>· ongoing orders selling {a.symbol}</span></>}
                        emptyText={`No ongoing DCA orders selling ${a.symbol}`} />
                    </div>
                  </>}</WithNow>
            )}

            {/* Resting limit orders (unfilled swap intents) as a two-sided book.
                Unlike the DCA sections this one hides nothing when a side is
                empty: an empty ladder IS the book's answer. */}
            {tab === 'orders' && (
              book.isLoading && !book.data
                ? <div className="panel"><table className="tbl"><tbody><TableSkeleton cols={4} rows={6} /></tbody></table></div>
                : book.isError
                  ? <LoadError title="Couldn’t load the limit orders" onRetry={() => { void book.refetch() }} />
                  : <AssetOrderBook book={book.data ?? { bids: [], asks: [] }} asset={a} />
            )}
          </>
        )}
    </div>
  )
}

// What supplying the asset earns and borrowing it costs, per market that lists it.
// `listed` is what the asset detail already knows, so the row is there while rates load.
function MoneyMarketRow({ assetId, listed }: { assetId: number; listed: boolean }) {
  const yields = useYields()
  const rates = Object.entries(yields.data?.moneyMarket ?? {})
    .flatMap(([market, reserves]) => (reserves[String(assetId)] ? [{ market, y: reserves[String(assetId)] }] : []))
  const named = rates.length > 1
  const markets = useMmMarkets(named)
  if (!rates.length && !(listed && yields.isPending)) return null
  return <>
    <div className="dt">Money market</div>
    <div className="dd mm-rates">
      {!rates.length ? <span className="muted">…</span> : rates.map(({ market, y }) => (
        <span key={market}>
          {named && <span className="muted">{markets.data?.find(m => m.key === market)?.label ?? market}: </span>}
          <span className="muted">supply</span> <ReserveRate y={y} side="supply" loading={false} />
          {!!y.borrowApyPct && <><span className="muted">· borrow</span> <ReserveRate y={y} side="borrow" loading={false} /></>}
        </span>
      ))}
    </div>
  </>
}

/* ── the header's alert buttons ───────────────────────────────────────────── */

// The three alerts this page can prefill from what it already shows: a price
// threshold seeded from the live price, and a value floor on this token's trades
// and on its transfers.
//
// Each button OPENS the shared new-alert dialog with the token locked in and the
// fields filled, rather than creating a rule on the spot. That is the difference
// from NotifyButton (which every other surface still uses): here a second alert
// at another level is an ordinary thing to want — "$0.025 as well as $0.02" — so
// there is nothing for an exact-parameters toggle to be right about. Duplicates
// cost nothing anyway: the create is idempotent server-side, and the dialog says
// so in place when it happens.
//
// The subscribed state this surface DOES show is a count: how many alerts of that
// kind already watch this token, whatever their threshold, linking to where they
// are managed.
function AssetAlertActions({ asset }: { asset: AssetListItem }) {
  const session = useSession()
  const overview = useNotificationsOverview()
  const createRule = useNotificationMutation(userApi.createNotificationRule)
  const [preset, setPreset] = useState<AlertPreset | null>(null)
  const [open, setOpen] = useState(false)
  // Mounted separately from `open` so the lazy chunk is fetched on the first click
  // and the dialog's close animation still has a component to run on.
  const [mounted, setMounted] = useState(false)
  const rules = overview.data?.rules ?? []
  const lockAsset = { assetId: asset.assetId, symbol: asset.symbol, price: asset.price }

  const buttons: { label: string; title: string; preset: AlertPreset }[] = [
    // A price alert needs a price to be prefilled FROM; without a feed for this
    // token there is no meaningful default and the button would open on a blank.
    ...(asset.price != null ? [{
      label: 'Price alert',
      title: `Alert me when ${asset.symbol} crosses a price — now ${F.priceUsd(asset.price)}`,
      preset: {
        kind: 'price' as NotificationKind,
        label: 'Price alert',
        lockAsset,
        params: { price: asset.price, direction: 'above' },
        name: `${asset.symbol} price`,
      },
    }] : []),
    {
      label: 'Trade alert',
      title: `Alert me on ${asset.symbol} trades over ${F.usd(ASSET_ALERT_MIN_USD)}`,
      preset: {
        kind: 'large-trade' as NotificationKind,
        label: 'Trade alert',
        lockAsset,
        params: { minUsd: ASSET_ALERT_MIN_USD },
        name: `Large ${asset.symbol} trades`,
      },
    },
    {
      label: 'Transfer alert',
      title: `Alert me on ${asset.symbol} transfers over ${F.usd(ASSET_ALERT_MIN_USD)}`,
      preset: {
        kind: 'large-transfer' as NotificationKind,
        label: 'Transfer alert',
        lockAsset,
        params: { minUsd: ASSET_ALERT_MIN_USD },
        name: `Large ${asset.symbol} transfers`,
      },
    },
  ]

  return (
    <div className="notify-actions">
      {buttons.map(b => {
        const count = session ? assetRuleCount(rules, b.preset.kind, asset.assetId) : 0
        return (
          <span key={b.label} className="notify-wrap">
            <button
              type="button"
              className="btn sm notify-btn"
              title={b.title}
              onClick={() => { setPreset(b.preset); setMounted(true); setOpen(true) }}
            >
              <BellIcon /> {b.label}
            </button>
            {count > 0 && (
              <Link to={paths.notifications('alerts')} className="notify-count"
                title={`${count} ${b.label.toLowerCase()}${count === 1 ? '' : 's'} on ${asset.symbol} — manage`}
              >{F.int(count)}</Link>
            )}
          </span>
        )
      })}

      {mounted && preset && (
        <NewAlertDialog
          open={open}
          onOpenChange={setOpen}
          // The token is locked, so the dialog needs no token directory here.
          assets={[]}
          pending={createRule.isPending}
          preset={preset}
          submitLabel={session ? undefined : 'Sign in to save this alert'}
          onSubmit={async (input: NotificationRuleInput) => {
            // Logged out this is still a real save: the rule the dialog just
            // built is parked and the login dialog takes over, and the pending
            // handoff creates it once the wallet round trip finishes. A "log in
            // first" dead end would throw away the numbers just chosen.
            if (!session) {
              stashPendingNotification({ kind: input.kind, params: input.params, ...(input.name ? { name: input.name } : {}) })
              setOpen(false)
              requestConnect()
              return
            }
            const created = await createRule.mutateAsync([input])
            // Already had exactly this one: the dialog stays open and says so,
            // which is a gentler answer than a closed dialog that appears to
            // have made a duplicate.
            if (created.existing) return { existing: true }
            setOpen(false)
          }}
        />
      )}
    </div>
  )
}

// A Wormhole NTT asset's origin, said as the chains that hold its custody —
// "Ethereum + Robinhood (2 lockboxes)" — rather than as the one chain the
// registry location names: every lockbox backs the supply, and a holder exiting
// to a chain is paid out of that chain's lockbox alone. A peer that is not an
// L1 carries its own risk, which is said in one line under it. A peer whose
// role has not been read yet is named as such rather than left out.
export function BridgeRow({ bridge }: { bridge: WormholeAssetBridge }) {
  const lockboxes = bridge.peers.filter(p => p.role === 'lockbox')
  const spokes = bridge.peers.filter(p => p.role === 'spoke')
  const unread = bridge.peers.filter(p => p.role == null)
  const native = bridge.hydrationRole === 'lockbox'
  const boxes = native ? 1 + lockboxes.length : lockboxes.length
  const notes = [...new Set(bridge.peers.map(p => p.riskNote).filter((n): n is string => !!n))]
  return <>
    <div className="dt">Origin</div>
    <div className="dd asset-bridge">
      <span className="asset-bridge-chains">
        {native && <HydrationBadge />}
        {lockboxes.map(p => <ChainBadge key={p.chainId} chain={p.chainName} />)}
        <span>
          {native
            ? <>Native, locked on {['Hydration', ...lockboxes.map(p => p.chainName)].join(' + ')}</>
            : lockboxes.length ? lockboxes.map(p => p.chainName).join(' + ') : bridge.primaryChainName}
          {boxes > 1 && <span className="muted"> ({boxes} lockboxes)</span>}
        </span>
      </span>
      <span className="muted asset-bridge-sub">
        via Wormhole NTT{spokes.length > 0 && <> · minted on {spokes.map(p => p.chainName).join(' + ')}</>}
        {unread.length > 0 && <> · also linked to {unread.map(p => p.chainName).join(' + ')} (details not known yet)</>}
        {' · '}<Link className="sec-inline-link" to={paths.security('wormhole')}>see what backs it →</Link>
      </span>
      {notes.length > 0 && <span className="asset-bridge-risk">{notes.join('. ')}.</span>}
    </div>
  </>
}


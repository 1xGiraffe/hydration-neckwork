/* eslint-disable react-refresh/only-export-components -- page + its smol-filter helpers */
import { useActivity, useActivityCount, useDaily, useAssetFilterOptions, useMmMarkets } from '../hooks/useExplorerData'
import { WithNow } from '../hooks/useNow'
import { useDocumentTitle } from '../hooks/useDocumentTitle'
import { PAGE_TITLES } from '../pageTitles'
import { paths, usePageParam, setPage, useQueryValue, setQuery } from '../router'
import { Crumbs, F, DayBarChart, Pager, ActivityChips, normalizeActivityType, normalizeActivityAction } from '../components/ui'
import { ActivityTable } from '../components/ActivityTable'
import { InFlight } from '../components/InFlight'
import { FilterZone, useFilters } from '../components/Filters'
import { activityFilterFields, marketFilterField } from '../components/activityFilters'
import { categoryColor } from '../components/activityColors'
import { NotifyButton } from '../components/NotifyButton'
import { LARGE_VALUE_MIN_USD } from '../notificationKinds'
import type { PendingNotification } from '../pendingNotification'
import { offeredPages } from '../utils/activityPaging'

const PAGE = 25
const GLOBAL_SCOPE = {}
// "smol" threshold — same $10 line ActivityTable uses for the .dim row treatment.
export const SMOL_USD = 10

// Server-side min filter actually sent: an explicit "$ from" filter always wins;
// otherwise the smol toggle supplies the $10 floor (the server also drops
// rows with no USD value when min is set, matching the .dim rule).
export function effectiveMin(userMin: string | undefined, hideSmol: boolean): string | undefined {
  return userMin || (hideSmol ? String(SMOL_USD) : undefined)
}

// The smol preference resolves URL-first so a shared link shows exactly what
// its sender saw: hiding is the default, so only `?smol=show` exists — an
// absent param falls back to the persisted preference. Toggling writes both:
// the URL (param set or removed, with the pager reset since the row set
// changes) and the preference, which keeps the fallback consistent when the
// param is removed.
export function smolHiddenFrom(urlValue: string, storedHide: boolean): boolean {
  return urlValue === 'show' ? false : storedHide
}
function useHideSmol(): [boolean, () => void] {
  const urlValue = useQueryValue('smol', '')
  const storedHide = (() => {
    try { return localStorage.getItem('explorer-hide-smol') !== '0' } catch { return true }
  })()
  const hide = smolHiddenFrom(urlValue, storedHide)
  const toggle = () => {
    const nextHide = !hide
    try { localStorage.setItem('explorer-hide-smol', nextHide ? '1' : '0') } catch { /* ignore */ }
    setQuery({ smol: nextHide ? null : 'show', page: null })
  }
  return [hide, toggle]
}

// The word "smol" gets the same dim+strike treatment the rows it hides would get.
export function SmolToggle({ hiding, onToggle }: { hiding: boolean; onToggle: () => void }) {
  return (
    <button
      className={`smol-toggle${hiding ? ' hiding' : ''}`} onClick={onToggle} aria-pressed={hiding}
      title={hiding ? `Activity under $${SMOL_USD} or without a known price is hidden. Click to show it.` : `Activity under $${SMOL_USD} is shown. Click to hide it.`}
    >
      {hiding
        ? <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" /><line x1="1" y1="1" x2="23" y2="23" /></svg>
        : <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" /><circle cx="12" cy="12" r="3" /></svg>}
      <span className="smol-word">smol</span>
    </button>
  )
}
// Which of the feed's current filters an alert rule can actually express. A
// token plus a USD floor IS a large-trade rule on the trade tab and a
// large-transfer rule on the transfer one; everything else the filter zone
// offers (dates, an identity class, a per-category action) has no trigger kind
// behind it, and offering a "Notify" that quietly drops half the filter would
// promise alerts the reader never asked for. So: express it exactly, or hide.
// The `all` tab keeps the trade rule it has always produced — a narrowing the
// reader can see in the button's own copy, never a widening.
const NOTIFIABLE_TABS: Record<string, { kind: 'large-trade' | 'large-transfer' }> = {
  all: { kind: 'large-trade' },
  trade: { kind: 'large-trade' },
  transfer: { kind: 'large-transfer' },
}
export function notifiableFilters(type: string, token: string | undefined, min: string | undefined): PendingNotification | null {
  const tab = NOTIFIABLE_TABS[type]
  const assetId = Number(token)
  const minUsd = Number(min)
  if (!tab) return null
  if (!token || !Number.isInteger(assetId) || assetId < 0) return null
  if (!min || !Number.isFinite(minUsd) || minUsd < LARGE_VALUE_MIN_USD) return null
  // No name: the server already describes a rule exactly, and it is the side that
  // holds the asset registry — naming it here produced "on asset 1000625" where the
  // server says "on sUSDe", and a Title-cased name sitting in the same slot as a
  // lowercase summary made the list read inconsistently. One source, one wording.
  return { kind: tab.kind, params: { assetId, minUsd } }
}

export function Activity() {
  useDocumentTitle(PAGE_TITLES['/activity'])
  const page = usePageParam()
  const type = normalizeActivityType(useQueryValue('tab', 'all'))   // deep-linked active tab
  const action = normalizeActivityAction(type, useQueryValue('action', ''))   // per-type action filter
  // `smol` is a view preference with its own toggle, not a filter — reserved so
  // it never renders as a filter chip and "clear filters" leaves it alone.
  const { values: f, onChange, onClear, setDay } = useFilters({ reservedKeys: ['page', 'tab', 'smol'] })
  const [hideSmol, toggleSmol] = useHideSmol()
  // Failed attempts have no executed USD value, and neither does any row of an
  // asset the index cannot price (ZEC). Selecting either DCA action, or filtering
  // to an unpriced token, must therefore bypass the implicit "hide smol" floor,
  // while an explicit user-entered minimum remains authoritative.
  const tokenId = f.token && /^\d+$/.test(f.token) ? Number(f.token) : null
  const { data: tokenOptions } = useAssetFilterOptions()
  const tokenUnpriced = tokenId != null && tokenOptions?.some(a => a.assetId === tokenId && a.price === null) === true
  const activityMin = (action === 'dca' || action === 'dca-failed' || tokenUnpriced) && !f.min
    ? undefined
    : effectiveMin(f.min, hideSmol)
  // isPlaceholderData: these rows answer the PREVIOUS filter/tab/page, kept on screen
  // while the new one loads. A high "$ from" here takes tens of seconds, so without
  // marking them the feed reads as ignoring the filter (see pendingRows).
  // The market filter is the money-market tab's alone (the API refuses it on any
  // other type), so a `market` lingering in a hand-edited URL on another tab is
  // neither sent nor shown as an active filter.
  const market = type === 'mm' ? f.market || undefined : undefined
  const shownFilters = type === 'mm' ? f : Object.fromEntries(Object.entries(f).filter(([k]) => k !== 'market'))
  const markets = useMmMarkets(type === 'mm')
  const { data, isFetching, isPlaceholderData, error, refetch, anchorRef } = useActivity(PAGE, f.from, f.to, page * PAGE, type, { token: f.token, min: activityMin, minRevenue: f.minRevenue, identity: f.identity, market }, action || undefined)  // filters applied server-side
  // The pager's two bounds, under exactly the filters above: how many rows the feed
  // holds where the API can count it (the vote feed pages in SQL over one source, so
  // its length is that source's own count), and always how deep the API serves this
  // category. The categories assembled from several sources report no total, so they
  // get no page numbers — but their › arrow still stops at the servable depth
  // instead of walking a reader into a refused request.
  const { data: count } = useActivityCount(type, f.from, f.to, { token: f.token, min: activityMin, minRevenue: f.minRevenue, identity: f.identity, market }, action || undefined)
  // The daily histogram mirrors the active tab + action/token/market filters.
  const { data: daily } = useDaily('activity', { type, action: action || undefined, token: f.token || undefined, market })
  const assets = useAssetFilterOptions()

  const rows = data ?? []
  const pages = offeredPages({ page, rowsOnPage: rows.length, rowCount: count?.total, maxOffset: count?.maxOffset })
  // The user's OWN "$ from" only — the smol floor is a view preference, and
  // turning it into a $10 alert would be a rule nobody asked for.
  const notifiable = notifiableFilters(type, f.token, f.min)

  return (
    <div className="wrap">
      <div className="page-head">
        <Crumbs items={[{ label: 'Home', to: paths.dashboard() }, { label: 'Activity' }]} />
        <h1 className="page-title">Activity <span className="sub">what accounts do on Hydration</span></h1>
      </div>
      {/* The histogram wears whatever category is filtered, so the chart and the
          rows under it agree on what you are looking at. */}
      <DayBarChart data={daily ?? []} color={categoryColor(type)} label="Daily activity" selected={f.from === f.to ? f.from : undefined} onSelect={setDay} fmt={F.int} loading={!daily} />
      <ActivityChips value={type} onChange={v => setQuery({ tab: v === 'all' ? null : v, action: null, market: null, page: null })} />
      <FilterZone fields={activityFilterFields(type, assets.data ?? [], true, marketFilterField(markets.data, market))} values={shownFilters} onChange={onChange} onClear={onClear}
        extra={
          // One wrapper, not two siblings: .filter-head is a space-between
          // flex row, so a third child would push the smol toggle to the middle.
          <span className="filter-extra">
            <SmolToggle hiding={hideSmol} onToggle={toggleSmol} />
            {notifiable && <NotifyButton rule={notifiable} label="Notify"
              title={`Alert me on ${notifiable.kind === 'large-transfer' ? 'transfers' : 'trades'} matching these filters`} />}
          </span>
        } />
      <WithNow>{now => <>
        {type === 'xcm' && page === 0 && !action && !Object.values(f).some(Boolean) && <InFlight scope={GLOBAL_SCOPE} shown={rows} minUsd={hideSmol ? SMOL_USD : undefined} now={now} />}
        <ActivityTable rows={rows} now={now} live={page === 0} anchorRef={anchorRef} loading={isFetching && rows.length === 0} pending={isPlaceholderData} pageSize={PAGE} error={error} onRetry={() => { void refetch() }} />
      </>}</WithNow>
      <Pager page={page} totalPages={pages.totalPages} hasNext={pages.hasNext} note={pages.note} onPage={setPage} />
    </div>
  )
}

import {
  useAccountEvents,
  useAccountExtrinsics,
  useAccountActivity,
  useAccountActivityCounts,
  useAccountListCount,
  useAssetFilterOptions,
  useFilterNames,
  useMmMarkets,
  useTagActivityCounts,
  useTagEvents,
  useTagExtrinsics,
  useTagActivity,
  useTagListCount,
} from '../hooks/useExplorerData'
import {
  useListTagActivityCounts, useListTagListCount, useListTagActivity, useListTagExtrinsics, useListTagEvents,
} from '../hooks/useUser'
import { useNow } from '../hooks/useNow'
import { usePositionsPresence } from '../hooks/usePositions'
import { setQuery, useQuery, useQueryValue } from '../router'
import { FilterZone, useFilters } from './Filters'
import { EvRow, ExtRow } from './ActivityRows'
import { ActivityTable } from './ActivityTable'
import { InFlight } from './InFlight'
import { eventFilterFields, extrinsicFilterFields, activityFilterFields, marketFilterField } from './activityFilters'
import { EmptyRow, ErrorRow, Pager, ActivityChips, TableSkeleton, normalizeActivityAction, normalizeActivityType, pendingRows, LiveAnchor } from './ui'
import { PAGE_SIZE, activityListCount, eventListCount, extrinsicListCount, hasNextPage, pageCount, pagedRows } from '../utils/activityPaging'
import type { ListCountQuery } from '../api/explorer'

type ActivityScope =
  | { kind: 'account'; address: string }
  | { kind: 'tag'; tagId: string }
  | { kind: 'list-tag'; listId: string; tagId: string }

// Account, system-tag and list-tag detail pages expose the same activity
// controls. All three APIs are queried through disabled hooks here so one
// implementation owns their filtering, pagination, totals, and table layout.
//
// Which of the three lists shows is the PAGE's decision: Activity, Extrinsics
// and Events are first-level detail tabs (`?view=`), so the host passes the one
// its view selected rather than this component running a second tab bar.
//
// `markFeed` (an account or system tag page whose detail carries `activityMark`)
// makes the newest page refresh when the page sees that mark move instead of on a
// timer (hooks/useActivityMark.ts); without it the newest page polls.
export function ScopedActivity({ scope, tab, markFeed }: { scope: ActivityScope; tab: 'activity' | 'extrinsics' | 'events'; markFeed?: string }) {
  const accountAddress = scope.kind === 'account' ? scope.address : null
  const systemTagId = scope.kind === 'tag' ? scope.tagId : null
  const listId = scope.kind === 'list-tag' ? scope.listId : null
  const listTagId = scope.kind === 'list-tag' ? scope.tagId : null
  const now = useNow()
  const accountCounts = useAccountActivityCounts(accountAddress)
  const tagCounts = useTagActivityCounts(systemTagId)
  const listTagCounts = useListTagActivityCounts(listId, listTagId)
  const counts = scope.kind === 'account' ? accountCounts : scope.kind === 'tag' ? tagCounts : listTagCounts
  const activeTab = tab
  const activityType = normalizeActivityType(useQueryValue('type', 'all'))
  // `contract` is the account page's contract sub-tab key — reserved so a
  // lingering ?contract=read never reads as a filter value here.
  const filterOptions = { reservedKeys: ['page', 'tab', 'view', 'atab', 'type', 'apage', 'contract'], pageKey: 'apage' }
  // `market` is a filter of the money-market (Borrow) sub-tab alone; on every other
  // type it is left out of the keys, so a lingering value is neither sent nor shown.
  const activityFilters = useFilters({ ...filterOptions, keys: ['action', 'token', 'from', 'to', 'min', 'minRevenue', 'identity', ...(activityType === 'mm' ? ['market'] : [])] })
  const extrinsicFilters = useFilters({ ...filterOptions, keys: ['call', 'result', 'origin', 'from', 'to'] })
  const eventFilters = useFilters({ ...filterOptions, keys: ['event', 'from', 'to'] })
  const activityAction = normalizeActivityAction(activityType, activityFilters.values.action ?? '')
  const activityMarket = activityType === 'mm' ? activityFilters.values.market || undefined : undefined
  // The selector offers every configured market, narrowed to the ones this
  // account/tag's money-market feed has rows in (positions-presence, the same
  // cached probe the Borrow position tab reads), once that list is known.
  const wantMarkets = activeTab === 'activity' && activityType === 'mm'
  const markets = useMmMarkets(wantMarkets)
  const presence = usePositionsPresence(scope, wantMarkets)
  const marketField = marketFilterField(markets.data, activityMarket, presence.data?.mmActivityMarkets)
  const assets = useAssetFilterOptions()
  const names = useFilterNames()
  const query = useQuery()
  const requestedPage = Number.parseInt(query.get('apage') ?? '', 10)
  const page = Number.isFinite(requestedPage) && requestedPage > 0 ? requestedPage : 0
  const offset = page * PAGE_SIZE
  const minimumUsd = activityFilters.values.min || undefined

  // One exact total per list, under exactly the filters that list is showing —
  // the same builder that produces the rows counts them, so "Page N of M" and the
  // » jump land on real pages. Only the visible tab's total is requested; the
  // activity one walks the whole classified feed and is the page's costliest read.
  const activeCountQuery: ListCountQuery = activeTab === 'activity'
    ? activityListCount(activityType, activityAction, activityFilters.values)
    : activeTab === 'extrinsics'
      ? extrinsicListCount(extrinsicFilters.values)
      : eventListCount(eventFilters.values)
  const accountTotal = useAccountListCount(accountAddress, activeCountQuery)
  const tagTotal = useTagListCount(systemTagId, activeCountQuery)
  const listTagTotal = useListTagListCount(listId, listTagId, activeCountQuery)
  const count = (scope.kind === 'account' ? accountTotal : scope.kind === 'tag' ? tagTotal : listTagTotal).data
  const total = count?.total
  const totalPages = pageCount(total)
  // A total the API marked incomplete is exact for the pages it numbers, but the
  // feed runs past them — say so, rather than letting the last page read as the end
  // of the account's history. null (not undefined) is the rarer case of a feed whose
  // narrowest window would not assemble, which leaves the "of M" missing entirely.
  const countNote = total == null
    ? (count ? 'too much history to count exactly' : undefined)
    : count?.complete === false ? 'pick a date range to see older history' : undefined

  const commonActivityArgs = [
    activityType,
    offset,
    activityAction || undefined,
    activityFilters.values.from,
    activityFilters.values.to,
    {
      token: activityFilters.values.token,
      min: minimumUsd,
      minRevenue: activityFilters.values.minRevenue || undefined,
      identity: activityFilters.values.identity,
      market: activityMarket,
    },
  ] as const
  const accountActivity = useAccountActivity(activeTab === 'activity' ? accountAddress : null, ...commonActivityArgs, markFeed)
  const tagActivity = useTagActivity(activeTab === 'activity' ? systemTagId : null, ...commonActivityArgs, markFeed)
  const listTagActivity = useListTagActivity(listId, activeTab === 'activity' ? listTagId : null, ...commonActivityArgs)
  const activity = scope.kind === 'account' ? accountActivity : scope.kind === 'tag' ? tagActivity : listTagActivity
  const activityRows = activity.data ?? []
  const accountExtrinsics = useAccountExtrinsics(
    activeTab === 'extrinsics' ? accountAddress : null,
    offset,
    extrinsicFilters.values.from,
    extrinsicFilters.values.to,
    { call: extrinsicFilters.values.call, result: extrinsicFilters.values.result, origin: extrinsicFilters.values.origin },
    markFeed,
  )
  const tagExtrinsics = useTagExtrinsics(
    activeTab === 'extrinsics' ? systemTagId : null,
    offset,
    extrinsicFilters.values.from,
    extrinsicFilters.values.to,
    { call: extrinsicFilters.values.call, result: extrinsicFilters.values.result, origin: extrinsicFilters.values.origin },
    markFeed,
  )
  const listTagExtrinsics = useListTagExtrinsics(
    listId,
    activeTab === 'extrinsics' ? listTagId : null,
    offset,
    extrinsicFilters.values.from,
    extrinsicFilters.values.to,
    { call: extrinsicFilters.values.call, result: extrinsicFilters.values.result, origin: extrinsicFilters.values.origin },
  )
  const extrinsics = scope.kind === 'account' ? accountExtrinsics : scope.kind === 'tag' ? tagExtrinsics : listTagExtrinsics
  const accountEvents = useAccountEvents(
    activeTab === 'events' ? accountAddress : null,
    offset,
    eventFilters.values.from,
    eventFilters.values.to,
    { event: eventFilters.values.event },
    markFeed,
  )
  const tagEvents = useTagEvents(
    activeTab === 'events' ? systemTagId : null,
    offset,
    eventFilters.values.from,
    eventFilters.values.to,
    { event: eventFilters.values.event },
    markFeed,
  )
  const listTagEvents = useListTagEvents(
    listId,
    activeTab === 'events' ? listTagId : null,
    offset,
    eventFilters.values.from,
    eventFilters.values.to,
    { event: eventFilters.values.event },
  )
  const events = scope.kind === 'account' ? accountEvents : scope.kind === 'tag' ? tagEvents : listTagEvents
  // On-behalf rows (proxy/multisig) carry a real sender and an origin badge;
  // both columns appear only when the account has such history, so ordinary
  // accounts keep the compact layout. Count-driven (not row-presence) so it
  // stays stable across pages/filters and doesn't flash while the rows query
  // resolves before the slower counts query.
  const showOrigin = (counts.data?.extrinsicsOnBehalf ?? 0) > 0
  const showSigner = scope.kind === 'tag' || scope.kind === 'list-tag' || showOrigin
  const extrinsicColumns = 6 + (showSigner ? 1 : 0) + (showOrigin ? 1 : 0)

  const setActivityType = (value: string) => setQuery({ type: value === 'all' ? null : value, action: null, market: null, apage: null })
  const setPage = (nextPage: number) => setQuery({ apage: nextPage > 0 ? String(nextPage) : null })

  return (
    <>
      {activeTab === 'activity' && <>
        <FilterZone
          tabs={<ActivityChips value={activityType} onChange={setActivityType} />}
          fields={activityFilterFields(activityType, assets.data ?? [], true, marketField)}
          values={{ ...activityFilters.values, action: activityAction }}
          onChange={activityFilters.onChange}
          onClear={activityFilters.onClear}
        />
        {page === 0 && scope.kind !== 'list-tag' && (activityType === 'all' || activityType === 'xcm') && !Object.values(activityFilters.values).some(Boolean) && (
          <InFlight scope={scope.kind === 'account' ? { address: scope.address } : { tag: scope.tagId }} shown={activityRows} now={now} />
        )}
        <ActivityTable rows={activityRows} now={now} live={page === 0} anchorRef={activity.anchorRef} loading={activity.isFetching && !activity.data?.length} pending={activity.isPlaceholderData} pageSize={PAGE_SIZE}
          error={activity.error} onRetry={() => { void activity.refetch() }} />
        <Pager page={page} totalPages={totalPages} hasNext={hasNextPage(totalPages, page, pagedRows(activityRows))} note={countNote} onPage={setPage} />
      </>}

      {activeTab === 'extrinsics' && <>
        <FilterZone fields={extrinsicFilterFields(showOrigin, names.data?.calls)} values={extrinsicFilters.values} onChange={extrinsicFilters.onChange} onClear={extrinsicFilters.onClear} />
        <div className="panel"><LiveAnchor anchorRef={extrinsics.anchorRef} /><table className="tbl">
          <thead><tr><th>ID</th><th>Block</th><th>Call</th>{showSigner && <th>Sender</th>}{showOrigin && <th>Origin</th>}<th className="r">Result</th><th className="r">Time</th><th style={{ width: 34 }}></th></tr></thead>
          <tbody {...pendingRows(extrinsics.isPlaceholderData)}>
            {extrinsics.isFetching && !extrinsics.data?.length ? <TableSkeleton cols={extrinsicColumns} mobileCols={extrinsicColumns - 1} rows={PAGE_SIZE} />
              : extrinsics.error && !extrinsics.data?.length
                ? <ErrorRow cols={extrinsicColumns} title="Couldn’t load extrinsics" error={extrinsics.error} onRetry={() => { void extrinsics.refetch() }} />
                : !extrinsics.data?.length ? <EmptyRow cols={extrinsicColumns}>No extrinsics</EmptyRow>
                  : extrinsics.data.map(extrinsic => <ExtRow key={`${extrinsic.blockHeight}-${extrinsic.index}`} x={extrinsic} now={now} noSigner={!showSigner} showOrigin={showOrigin} senderLabel />)}
          </tbody>
        </table></div>
        <Pager page={page} totalPages={totalPages} hasNext={hasNextPage(totalPages, page, extrinsics.data?.length ?? 0)} note={countNote} onPage={setPage} />
      </>}

      {activeTab === 'events' && <>
        <FilterZone fields={eventFilterFields(names.data?.events)} values={eventFilters.values} onChange={eventFilters.onChange} onClear={eventFilters.onClear} />
        <div className="panel"><LiveAnchor anchorRef={events.anchorRef} /><table className="tbl">
          <thead><tr><th>ID</th><th>Block</th><th>Extrinsic</th><th>Event</th><th className="r">Time</th><th style={{ width: 34 }}></th></tr></thead>
          <tbody {...pendingRows(events.isPlaceholderData)}>
            {events.isFetching && !events.data?.length ? <TableSkeleton cols={6} mobileCols={5} rows={PAGE_SIZE} />
              : events.error && !events.data?.length
                ? <ErrorRow cols={6} title="Couldn’t load events" error={events.error} onRetry={() => { void events.refetch() }} />
                : !events.data?.length ? <EmptyRow cols={6}>No events</EmptyRow>
                  : events.data.map(event => <EvRow key={`${event.blockHeight}-${event.eventIndex}`} e={event} now={now} />)}
          </tbody>
        </table></div>
        <Pager page={page} totalPages={totalPages} hasNext={hasNextPage(totalPages, page, events.data?.length ?? 0)} note={countNote} onPage={setPage} />
      </>}
    </>
  )
}

import { useState } from 'react'
import { useQuery, useQueryClient, keepPreviousData } from '@tanstack/react-query'
import { overviewListPart, viaOverview } from './scopeOverview'
import { mergeBreakdownCatchup, mergeDashboardCatchup } from '../utils/userRevenueMerge'
import { api, positionsApi, userApi } from '../api/explorer'
import type { EventFilters, ExtrinsicFilters, ListCountQuery, ValueFilters } from '../api/explorer'
import { useHeadStream, BLOCK_STALE_MS, LIVE_MS } from '../live'
import { pushed } from '../pushRefetch'
import { detailWait } from '../queryRetry'
import { blockOf } from '../utils/activityIds'
import { journeyUnderWay } from '../utils/journey'
import { useHeldRows } from './useHeldRows'
import { markStamp, unfinishedInterval, watchUnfinished } from './useActivityMark'
import { getSession } from '../session'
import { tagMapStatus, hasUserTagMembers, useTagMapVersion } from '../userTags'
import type { AccountSort, ContractSort, DirectoryActivityCounts, ExplorerStats, RevenueRange, TagDetail, VolumeScope, WithdrawBreakdownQuery } from '../types'

// List/feed hooks honour the global Live toggle. When live, they poll on LIVE_MS;
// when paused, no refetch. The API's single-flight cache keeps DB load O(1) in
// the number of connected clients regardless of poll rate.
//
// Every newest-first feed below wraps its page-0 result in useHeldRows, which
// applies a poll's new rows only while the reader is at the top of the page —
// see that hook for why. The query key doubles as the list's identity there, so
// paging, tabbing or filtering is adopted at once while the same list standing
// still is held. Ranked directories (useAccounts, useHolders) are excluded: they
// serve a fixed-size page whose rows are replaced in rank order rather than
// pushed down by an insertion.
//
// Paged and tabbed lists carry `placeholderData: keepPreviousData` for the same
// reason the charts do: a tab switch, filter change or pager click changes the
// query key, and without it `data` drops to undefined mid-fetch, so the table
// empties to a skeleton and back — ~450ms of blank rows and a ~900px height jump
// under the reader's cursor. Consumers already distinguish "fetching" from "has
// no rows", so the outgoing page simply refreshes in place. Row-freshness
// highlighting is unaffected: useNewRows only flags additions when the new keys
// overlap the previous ones, which a page or filter change never does.

const DETAIL_POLL_MS = 15_000
const SLOW_POLL_MS = 60_000
// A directory page the server served before its rows' sparklines and icons were
// ready (`pending`) is rebuilt within seconds; re-read it at this pace until it is
// complete, then fall back to the query's own cadence.
const PENDING_PAGE_POLL_MS = 4_000
export function pendingPageInterval(otherwise: number | false) {
  return (query: { state: { data?: { pending?: boolean } } }): number | false =>
    query.state.data?.pending ? PENDING_PAGE_POLL_MS : otherwise
}

// `onPush` marks a query the SSE head channel already refreshes (a
// LIVE_PUSH_KEYS or FINAL_PUSH_KEYS feed): while the stream is healthy its interval polling
// pauses entirely, so requests happen only when a block actually lands. On
// stream loss (older browser, proxy hiccup, mocked test API) the interval
// resumes as the fallback. Its queryFn is wrapped in `pushed` (pushRefetch.ts).
export function useInterval(intervalMs = LIVE_MS, onPush = false): number | false {
  const streaming = useHeadStream()
  return onPush && streaming ? false : intervalMs
}

// A detail page's newest page of Activity, Extrinsics or Events. Given the page's
// mark feed (useActivityMarkRefresh: the scope's activity mark rides on its detail
// payload) it does not poll: the page invalidates it when the mark moves, so it is
// read again when a row landed for the scope, and once more shortly after an answer the
// api called unfinished. Without one it polls.
export function markDrivenPolling(offset: number, interval: number | false, markFeed?: string): { refetchInterval: number | false | typeof unfinishedInterval; meta?: { markFeed: string } } {
  if (offset !== 0) return { refetchInterval: false }
  return markFeed ? { refetchInterval: unfinishedInterval, meta: { markFeed } } : { refetchInterval: interval }
}

// The mark such a page is read for, evaluated when the request is built. A deeper page
// is not followed, so its URL stays plain.
const newestStamp = (offset: number, markFeed?: string) => (offset === 0 ? markStamp(markFeed) : undefined)

export function useStats(enabled = true) {
  const ri = useInterval(LIVE_MS, true)
  return useQuery({ queryKey: ['stats'], queryFn: pushed(({ signal }) => api.stats(signal)), enabled, refetchInterval: enabled ? ri : false, staleTime: 2000 })
}
// The stats a page about ONE block needs: whether the block is final and, for a block
// ahead of the head, the countdown. A final block stays final, so from then on the page
// stops following the head.
//
// Stats left over from an earlier page can prove a block final, but not that it still
// is not: the head may have passed it since. Unless they are recent they are withheld
// until the refetch has answered, as on a first load.
export function useBlockStats(height: number | null, enabled = true): ExplorerStats | undefined {
  const client = useQueryClient()
  const cached = client.getQueryState<ExplorerStats>(['stats'])
  const settled = height != null && height <= (cached?.data?.finalizedBlock ?? -1)
  const opened = () => {
    const at = client.getQueryState(['stats'])?.dataUpdatedAt ?? 0
    return { height, at, recent: Date.now() - at <= 2 * LIVE_MS }
  }
  const [start, setStart] = useState(opened)
  if (start.height !== height) setStart(opened())
  const { data, dataUpdatedAt } = useStats(enabled && height != null && !settled)
  if (settled) return cached?.data
  return start.recent || dataUpdatedAt > start.at ? data : undefined
}
export function useBlocks(limit = 25, offset = 0, enabled = true) {
  const ri = useInterval(LIVE_MS, true)
  const key = ['blocks', limit, offset]
  return useHeldRows(useQuery({ queryKey: key, queryFn: pushed(({ signal }) => api.blocks(limit, offset, signal)), enabled, refetchInterval: enabled && offset === 0 ? ri : false, staleTime: 5000, placeholderData: keepPreviousData }), key, offset === 0)
}
export function useExtrinsics(limit = 25, signedOnly = true, from?: string, to?: string, offset = 0, filters?: ExtrinsicFilters) {
  const ri = useInterval(LIVE_MS, true)
  const key = ['extrinsics', limit, signedOnly, from, to, offset, filters]
  return useHeldRows(useQuery({ queryKey: key, queryFn: pushed(({ signal }) => api.extrinsics(limit, signedOnly, from, to, offset, filters, signal)), refetchInterval: offset === 0 ? ri : false, staleTime: 2000, placeholderData: keepPreviousData }), key, offset === 0)
}
export function useEvents(limit = 25, from?: string, to?: string, offset = 0, filters?: EventFilters) {
  const ri = useInterval(LIVE_MS, true)
  const key = ['events', limit, from, to, offset, filters]
  return useHeldRows(useQuery({ queryKey: key, queryFn: pushed(({ signal }) => api.events(limit, from, to, offset, filters, signal)), refetchInterval: offset === 0 ? ri : false, staleTime: 2000, placeholderData: keepPreviousData }), key, offset === 0)
}
// Whether this request must go to the viewer's own endpoint: only the identity
// filter's answer depends on who is asking, and only when the viewer actually
// has tags — otherwise the shared, cached, public feed is the same answer for
// everyone and there is no reason to pay for a per-viewer entry.
function useViewerFeed(filters?: ValueFilters): { authed: boolean; accountId?: string; version: number } {
  const version = useTagMapVersion()
  const session = getSession()
  const authed = !!filters?.identity && !!session && tagMapStatus() === 'ready' && hasUserTagMembers()
  return { authed, accountId: session?.accountId, version }
}

export function useActivity(limit = 30, from?: string, to?: string, offset = 0, type = 'all', filters?: ValueFilters, action?: string) {
  const ri = useInterval(LIVE_MS, true)
  const viewer = useViewerFeed(filters)
  const key = viewer.authed
    ? ['activity', 'viewer', viewer.accountId, viewer.version, limit, from, to, offset, type, filters, action]
    : ['activity', limit, from, to, offset, type, filters, action]
  return useHeldRows(useQuery({
    queryKey: key,
    queryFn: pushed(async ({ signal }) => {
      if (!viewer.authed) return api.activity(limit, from, to, offset, type, filters, action, signal)
      // The viewer's tags are an enhancement to the filter, never a
      // requirement for the feed to render: a failed authed call falls back to
      // the page a logged-out reader would see rather than an error.
      try { return await userApi.activity(limit, from, to, offset, type, filters, action, signal) }
      catch (err) {
        // A real cancellation (unmount, params changed) propagates as an abort
        // rather than firing a second request for a page nobody is waiting for.
        if (signal?.aborted) throw err
        return api.activity(limit, from, to, offset, type, filters, action, signal)
      }
    }),
    refetchInterval: offset === 0 ? ri : false, staleTime: 2000, placeholderData: keepPreviousData,
  }), key, offset === 0)
}
// The Activity pager's bounds. Only the categories the feed pages in SQL from one
// source carry a real total; every category carries the servable depth. Never polls
// — a total that moved under the reader would renumber pages mid-walk.
export function useActivityCount(type = 'all', from?: string, to?: string, filters?: ValueFilters, action?: string) {
  const viewer = useViewerFeed(filters)
  return useQuery({
    queryKey: viewer.authed
      ? ['activity-count', 'viewer', viewer.accountId, viewer.version, type, from, to, filters, action]
      : ['activity-count', type, from, to, filters, action],
    queryFn: async ({ signal }) => {
      if (!viewer.authed) return api.activityCount(type, from, to, filters, action, signal)
      try { return await userApi.activityCount(type, from, to, filters, action, signal) }
      catch (err) {
        if (signal?.aborted) throw err
        return api.activityCount(type, from, to, filters, action, signal)
      }
    },
    staleTime: 120_000,
  })
}
export function useCounts() {
  return useQuery({ queryKey: ['counts'], queryFn: ({ signal }) => api.counts(signal), staleTime: 60_000 })
}
// While a detail response is still unfinalized (served from the api's pending
// layer), keep refetching briefly: the finalized row lands within ~40s carrying
// the corrected details (fee, author, decoded failure), and the refetch stops
// the moment the response stops saying `finalized: false`. Exported for tests.
export function pendingRefetchMs(data: unknown): number | false {
  return (data as { finalized?: boolean } | undefined)?.finalized === false ? 2_500 : false
}
// The same rule for a LIST response: an activity list served from the pending
// layer carries unfinalized rows, and the finalized classification replaces
// them (with the kinds that layer does not decode alongside) within ~40s.
export function pendingRowsRefetchMs(rows: unknown): number | false {
  return Array.isArray(rows) && rows.some(r => (r as { finalized?: boolean })?.finalized === false) ? 2_500 : false
}

export function useBlock(height: number | null) {
  return useQuery({ queryKey: ['block', height], queryFn: ({ signal }) => api.block(height as number, signal), enabled: height != null, staleTime: 60_000, refetchInterval: q => pendingRefetchMs(q.state.data), ...detailWait(height) })
}
export function useBlockActivity(height: number | null, enabled = true) {
  // A block above the finalized boundary is served from the pending layer,
  // whose rows are the basic ones (trades, transfers, money-market, outbound
  // XCM) — so keep asking until the finalized classifier's list replaces them.
  // The rows cannot say that themselves when the list is empty, or when the
  // reader followed a link to a kind this layer does not decode.
  const stats = useBlockStats(height, enabled)
  const beforeFinality = stats != null && height != null && height > stats.finalizedBlock
  return useQuery({
    queryKey: ['block-activity', height],
    queryFn: ({ signal }) => api.blockActivity(height as number, signal),
    enabled: height != null && enabled,
    staleTime: 60_000,
    refetchInterval: q => (beforeFinality ? 2_500 : pendingRowsRefetchMs(q.state.data)),
    ...detailWait(height),
  })
}
export function useExtrinsic(id: string | null) {
  return useQuery({
    queryKey: ['extrinsic', id],
    queryFn: ({ signal }) => {
      const m = /^(\d+)-(\d+)$/.exec(id as string)
      return m ? api.extrinsicAt(Number(m[1]), Number(m[2]), signal) : api.extrinsic(id as string, signal)
    },
    enabled: !!id,
    staleTime: 60_000,
    refetchInterval: q => pendingRefetchMs(q.state.data),
    ...detailWait(blockOf(id)),
  })
}
// Gas for one EVM transaction. Asked only for an `Ethereum.transact` extrinsic a
// reader actually opened, so it is one call per view rather than fan-out, and held
// for the hour a receipt stays immutable. Never retried: a node that cannot answer
// leaves the page's gas rows out, which is the honest rendering (see evmReceipt.ts).
export function useEvmReceipt(txHash: string | null | undefined) {
  return useQuery({
    queryKey: ['evm-receipt', txHash],
    queryFn: ({ signal }) => api.evmReceipt(txHash as string, signal),
    enabled: !!txHash,
    staleTime: 3_600_000,
    retry: false,
  })
}
// A DCA schedule and an ICE order are both PROGRESS pages: the reader sits on one
// to watch the percentage climb and the next fill land. Neither refreshed on its
// own — a staleTime only decides whether a refetch that is already happening goes
// to network, and with refetchOnWindowFocus off globally and neither key in
// LIVE_PUSH_KEYS, nothing ever triggered one. The page was whatever it was at
// first paint until the reader reloaded it.
//
// Polled rather than pushed: the api caches these reads for its own 8 s / 15 s, so
// refetching per block (~6 s) would return the same body two times in three. The
// interval is matched to the cache period instead, so a request that goes out can
// actually come back with something new.
//
// Only the FIRST page polls — a live refetch of page 3 of the fills would shuffle
// rows under the reader — and polling stops once the order can no longer change,
// the same rule the referendum page applies at its conclusion.
const DCA_LIVE_STATUSES = new Set(['active'])
const INTENT_LIVE_STATUSES = new Set(['open', 'partially-filled'])

export function useDcaSchedule(scheduleId: number, offset = 0) {
  return useQuery({
    queryKey: ['dca-schedule', scheduleId, offset],
    queryFn: ({ signal }) => api.dcaSchedule(scheduleId, offset, 25, signal),
    refetchInterval: query => (offset === 0 && DCA_LIVE_STATUSES.has(query.state.data?.status ?? 'active') ? 8000 : false),
    staleTime: 8000,
  })
}
export function useIntentOrder(intentId: string, offset = 0) {
  return useQuery({
    queryKey: ['intent-order', intentId, offset],
    queryFn: ({ signal }) => api.intentOrder(intentId, offset, 25, signal),
    refetchInterval: query => (offset === 0 && INTENT_LIVE_STATUSES.has(query.state.data?.status ?? 'open') ? DETAIL_POLL_MS : false),
    staleTime: 15_000,
  })
}
// A cross-chain transfer's own timeline, for the page of the activity it is. Read again for
// as long as a leg is still to come.
const JOURNEY_POLL_MS = 6_000
export function useJourney(id: string | null) {
  return useQuery({
    queryKey: ['journey', id],
    queryFn: ({ signal }) => api.journey(id as string, signal),
    enabled: id != null,
    staleTime: 5_000,
    refetchInterval: q => (q.state.data && journeyUnderWay(q.state.data.status) ? JOURNEY_POLL_MS : false),
  })
}
// A transfer by any id it has, read until our index holds it or it has nothing left to say.
export function useCrosschain(id: string) {
  return useQuery({
    queryKey: ['cross-chain', id],
    queryFn: ({ signal }) => api.crosschain(id, signal),
    staleTime: 5_000,
    refetchInterval: q => {
      const { journey: j, activity } = q.state.data ?? {}
      return j && !activity && (journeyUnderWay(j.status) || (j.status === 'delivered' && j.direction === 'in')) ? JOURNEY_POLL_MS : false
    },
  })
}
export function useJourneysUnderWay(scope: { address?: string; tag?: string }, enabled: boolean) {
  const ri = useInterval(JOURNEY_POLL_MS)
  return useQuery({ queryKey: ['journeys-under-way', scope.address ?? null, scope.tag ?? null], queryFn: ({ signal }) => api.journeysUnderWay(scope, 25, signal), enabled, refetchInterval: ri, staleTime: 3_000 })
}
export function useDcaExecution(height: number, eventIndex: number) {
  return useQuery({ queryKey: ['dca-execution', height, eventIndex], queryFn: ({ signal }) => api.dcaExecution(height, eventIndex, signal), staleTime: 60_000, ...detailWait(height) })
}
export function useExtrinsicActivity(id: string | null, enabled = true) {
  return useQuery({
    queryKey: ['extrinsic-activity', id],
    queryFn: ({ signal }) => {
      const m = /^(\d+)-(\d+)$/.exec(id as string)
      return m ? api.extrinsicAtActivity(Number(m[1]), Number(m[2]), signal) : api.extrinsicActivity(id as string, signal)
    },
    enabled: !!id && enabled,
    staleTime: 60_000,
    refetchInterval: q => pendingRowsRefetchMs(q.state.data),
    ...detailWait(blockOf(id)),
  })
}
export function useTrade(id: string | null) {
  return useQuery({
    queryKey: ['trade', id],
    queryFn: ({ signal }) => {
      const event = /^(\d+)-e(\d+)$/.exec(id as string)
      if (event) return api.tradeEvent(Number(event[1]), Number(event[2]), signal)
      const m = /^(\d+)-(\d+)$/.exec(id as string)
      return api.trade(Number(m![1]), Number(m![2]), signal)
    },
    enabled: !!id && /^\d+-(?:e)?\d+$/.test(id),
    staleTime: 60_000,
    refetchInterval: q => pendingRefetchMs(q.state.data),
    ...detailWait(blockOf(id)),
  })
}
export function useEventAt(id: string | null) {
  return useQuery({
    queryKey: ['event', id],
    queryFn: ({ signal }) => {
      const m = /^(\d+)-(\d+)$/.exec(id as string)
      return api.eventAt(Number(m![1]), Number(m![2]), signal)
    },
    enabled: !!id && /^\d+-\d+$/.test(id),
    staleTime: 60_000,
    ...detailWait(blockOf(id)),
  })
}
// The families move only when an asset, pool or bond is registered.
export function useAssetFamilies(enabled = true) {
  return useQuery({ queryKey: ['asset-families'], queryFn: ({ signal }) => api.assetFamilies(signal), staleTime: 10 * 60_000, enabled,
    // A failed read leaves pages as only themselves; ask again until it answers.
    refetchInterval: q => (q.state.data ? false : 60_000) })
}
export function useAsset(assetId: number | null) {
  return useQuery({ queryKey: ['asset', assetId], queryFn: ({ signal }) => api.asset(assetId as number, signal), enabled: assetId != null, refetchInterval: useInterval(30_000), staleTime: 20_000 })
}
// Folded under the viewer's own tags too when a session with a loaded,
// non-empty tag map is present — the same endpoint switch, gating, and
// fall-back-to-public-on-failure contract as useAccounts below (see its
// comment for why this reads getSession()/tagMapStatus() as plain values and
// why the key changes SHAPE between the two paths).
export function useHolders(assetId: number | null, offset: number, limit: number, enabled = true) {
  const ri = useInterval(30_000)
  const tagMapVersion = useTagMapVersion()
  const session = getSession()
  const authed = !!session && tagMapStatus() === 'ready' && hasUserTagMembers()
  return useQuery({
    queryKey: authed ? ['holders', 'viewer', session.accountId, tagMapVersion, assetId, offset, limit] : ['holders', assetId, offset, limit],
    queryFn: async ({ signal }) => {
      if (!authed) return api.holders(assetId as number, offset, limit, signal)
      try {
        return await userApi.holders(assetId as number, offset, limit, signal)
      } catch (err) {
        if (signal?.aborted) throw err
        return api.holders(assetId as number, offset, limit, signal)
      }
    },
    enabled: assetId != null && enabled, refetchInterval: offset === 0 ? ri : false, staleTime: 20_000, placeholderData: keepPreviousData,
  })
}
// The asset page's DCAs tab — fetched only while the tab is open, polled at the
// detail cadence so "next trade" plans stay current.
export function useAssetDcas(assetId: number | null, enabled = true) {
  const ri = useInterval(DETAIL_POLL_MS)
  return useQuery({ queryKey: ['asset-dcas', assetId], queryFn: ({ signal }) => api.assetDcas(assetId as number, signal), enabled: assetId != null && enabled, refetchInterval: enabled ? ri : false, staleTime: BLOCK_STALE_MS })
}
// A cross-chain destination's page. Its numbers move only when a swap settles
// (a handful a week), so the detail cadence is ample.
export function useXcDestination(slug: string | null) {
  return useQuery({ queryKey: ['xc-destination', slug], queryFn: ({ signal }) => api.xcDestination(slug as string, signal), enabled: !!slug, staleTime: 30_000 })
}
// The asset page's Limit orders tab — the resting book, on the same tab-scoped
// fetch and cadence as the DCAs tab: a fill can land in any block.
export function useAssetLimitOrders(assetId: number | null, enabled = true) {
  const ri = useInterval(DETAIL_POLL_MS)
  return useQuery({ queryKey: ['asset-limit-orders', assetId], queryFn: ({ signal }) => api.assetLimitOrders(assetId as number, signal), enabled: assetId != null && enabled, refetchInterval: enabled ? ri : false, staleTime: BLOCK_STALE_MS })
}
// A tag's members as directory rows — the same table /accounts renders, so a
// tag reads as the slice of the directory it is.
export function useTagMembers(tagId: string | null) {
  return useQuery({
    queryKey: ['tag-members', tagId],
    queryFn: ({ signal }) => api.tagMembers(tagId as string, signal),
    enabled: !!tagId,
    refetchInterval: pendingPageInterval(false),
    staleTime: 60_000,
  })
}

// Every pool, largest first. Snapshot-derived and cached server-side, so this
// follows the ordinary list cadence rather than the live feeds'.
export function usePools() {
  return useQuery({ queryKey: ['pools'], queryFn: ({ signal }) => api.pools(signal), staleTime: 60_000 })
}
// A pool page shows what happened in the POOL, which its share token's activity
// cannot answer (see the api's getPoolSwaps).
export function usePoolActivity(poolId: number | null, limit = 25) {
  const ri = useInterval(LIVE_MS, true)
  return useQuery({
    queryKey: ['pool-activity', poolId, limit],
    queryFn: pushed(({ signal }) => api.poolActivity(poolId as number, limit, signal)),
    enabled: poolId != null,
    staleTime: BLOCK_STALE_MS,
    refetchInterval: ri,
  })
}
// The asset-pinned activity feed. Every filter the page shows has to arrive here:
// the pager's bound is fetched under the same filter set, so a filter that reached
// only one of the two would size the pages for a list the rows never match.
export function useAssetActivity(assetId: number | null, type = 'all', offset = 0, action?: string, enabled = true, from?: string, to?: string, min?: string, minRevenue?: string, limit?: number) {
  const ri = useInterval(LIVE_MS, true)
  const key = ['asset-activity', assetId, type, offset, action, from, to, min, minRevenue, limit]
  return useHeldRows(useQuery({ queryKey: key, queryFn: pushed(({ signal }) => api.assetActivity(assetId as number, type, offset, limit, action, from, to, min, minRevenue, signal)), enabled: assetId != null && enabled, refetchInterval: enabled && offset === 0 ? ri : false, staleTime: BLOCK_STALE_MS, placeholderData: keepPreviousData }), key, offset === 0)
}
export function useAddress(address: string | null) {
  return useQuery({ queryKey: ['address', address], queryFn: pushed(({ signal }) => api.address(address as string, signal)), enabled: !!address, refetchInterval: useInterval(DETAIL_POLL_MS), staleTime: BLOCK_STALE_MS })
}
// Hover-card variant: the API omits LP/DCA/proxy/multisig so the preview loads fast.
export function useAddressSummary(address: string | null) {
  return useQuery({ queryKey: ['address-summary', address], queryFn: ({ signal }) => api.addressSummary(address as string, signal), enabled: !!address, staleTime: 30_000 })
}
// `seriesOnly` asks for the value series without the per-asset balance history —
// 98-99% of the payload, and only the Balances treemap reads it. The two shapes get
// their own cache keys: sharing one would let an Overview-first visit hand the
// treemap a response whose `balanceHistory` is empty by design.
export function useAddressHistory(address: string | null, seriesOnly = false) {
  return useQuery({
    queryKey: ['address-history', address, seriesOnly ? 'series' : 'full'],
    queryFn: ({ signal }) => (seriesOnly ? api.addressHistorySeries(address as string, signal) : api.addressHistory(address as string, signal)),
    enabled: !!address,
    staleTime: 120_000,
  })
}
export function useCloseAccounts(address: string | null, enabled = false) {
  return useQuery({
    queryKey: ['close-accounts', address],
    queryFn: ({ signal }) => api.closeAccounts(address as string, signal),
    enabled: !!address && enabled,
    staleTime: 30 * 60_000,
    gcTime: 60 * 60_000,
    retry: false,
  })
}
export function useTagCloseAccounts(tagId: string | null, enabled = false) {
  return useQuery({
    queryKey: ['tag-close-accounts', tagId],
    queryFn: ({ signal }) => api.tagCloseAccounts(tagId as string, signal),
    enabled: !!tagId && enabled,
    staleTime: 30 * 60_000,
    gcTime: 60 * 60_000,
    retry: false,
  })
}
export function useAccountActivity(address: string | null, type = 'all', offset = 0, action?: string, from?: string, to?: string, filters?: ValueFilters, markFeed?: string) {
  const ri = useInterval()
  const viewer = useViewerFeed(filters)
  const key = viewer.authed
    ? ['account-activity', 'viewer', viewer.accountId, viewer.version, address, type, offset, action, from, to, filters]
    : ['account-activity', address, type, offset, action, from, to, filters]
  return useHeldRows(useQuery({
    queryKey: key,
    queryFn: pushed(watchUnfinished(async ({ signal }) => {
      if (!viewer.authed) return api.accountActivity(address as string, type, offset, undefined, action, from, to, filters, signal, newestStamp(offset, markFeed))
      try { return await userApi.accountActivity(address as string, type, offset, undefined, action, from, to, filters, signal) }
      catch (err) {
        if (signal?.aborted) throw err
        return api.accountActivity(address as string, type, offset, undefined, action, from, to, filters, signal, newestStamp(offset, markFeed))
      }
    })),
    enabled: !!address, ...markDrivenPolling(offset, ri, markFeed), staleTime: BLOCK_STALE_MS, placeholderData: keepPreviousData,
  }), key, offset === 0)
}
export function useAccountExtrinsics(address: string | null, offset = 0, from?: string, to?: string, filters?: ExtrinsicFilters, markFeed?: string) {
  const ri = useInterval()
  const key = ['account-extrinsics', address, offset, from, to, filters]
  return useHeldRows(useQuery({ queryKey: key, queryFn: pushed(({ signal }) => api.accountExtrinsics(address as string, offset, undefined, from, to, filters, signal, newestStamp(offset, markFeed))), enabled: !!address, ...markDrivenPolling(offset, ri, markFeed), staleTime: BLOCK_STALE_MS, placeholderData: keepPreviousData }), key, offset === 0)
}
export function useAccountEvents(address: string | null, offset = 0, from?: string, to?: string, filters?: EventFilters, markFeed?: string) {
  const ri = useInterval()
  const key = ['account-events', address, offset, from, to, filters]
  return useHeldRows(useQuery({ queryKey: key, queryFn: pushed(({ signal }) => api.accountEvents(address as string, offset, undefined, from, to, filters, signal, newestStamp(offset, markFeed))), enabled: !!address, ...markDrivenPolling(offset, ri, markFeed), staleTime: BLOCK_STALE_MS, placeholderData: keepPreviousData }), key, offset === 0)
}
export function useAccountVotes(address: string | null, offset = 0, from?: string, to?: string, limit?: number) {
  const ri = useInterval()
  const key = ['account-votes', address, offset, from, to, ...(limit ? [limit] : [])]
  return useHeldRows(useQuery({ queryKey: key, queryFn: ({ signal }) => api.accountVotes(address as string, offset, limit, from, to, signal), enabled: !!address, refetchInterval: offset === 0 ? ri : false, staleTime: BLOCK_STALE_MS, placeholderData: keepPreviousData }), key, offset === 0)
}
// The /governance page. The overview holds the live cards, so it polls at the
// feed cadence while mounted, with the head stream up or not: no push refetches it,
// and the api rebuilds it once per block at most. The tables poll nothing — a motion
// or archive row changes rarely and a refresh is a click away.
export function useGovernanceOverview() {
  const ri = useInterval(LIVE_MS)
  return useQuery({ queryKey: ['governance'], queryFn: ({ signal }) => api.governance(signal), refetchInterval: ri, staleTime: 5_000 })
}
export function useGovernanceReferenda(pallet: 'opengov' | 'democracy', status?: string, offset = 0, enabled = true) {
  return useQuery({
    queryKey: ['governance-referenda', pallet, status ?? '', offset],
    queryFn: ({ signal }) => api.governanceReferenda(pallet, status, offset, 25, signal),
    enabled, staleTime: 30_000, placeholderData: keepPreviousData,
  })
}
export function useGovernanceMotions(body: 'tc' | 'council', offset = 0, enabled = true) {
  return useQuery({
    queryKey: ['governance-motions', body, offset],
    queryFn: ({ signal }) => api.governanceMotions(body, offset, 25, signal),
    enabled, staleTime: 30_000, placeholderData: keepPreviousData,
  })
}
export function useGovernanceTips(offset = 0, enabled = true) {
  return useQuery({
    queryKey: ['governance-tips', offset],
    queryFn: ({ signal }) => api.governanceTips(offset, 25, signal),
    enabled, staleTime: 60_000, placeholderData: keepPreviousData,
  })
}

// One referendum, polled while it is still running.
//
// A running referendum gains votes under the reader, and the whole page — tally,
// delegated residual, bubble map, votes table — is rebuilt from this one payload, so
// polling it is all any of them need. It stops at the conclusion rather than on a
// timer: a concluded referendum can never gain another vote, so there is nothing left
// to poll for. The API holds a running referendum for one block and a concluded one for
// a minute, so a poll here is not answered with the figures the last one already showed.
export const REFERENDUM_TOP_VOTERS = 200
export function useReferendum(pallet: 'opengov' | 'democracy', index: number) {
  return useQuery({
    queryKey: ['referendum', pallet, index],
    // The heaviest voters only: they draw the bubble map, and the votes table pages
    // through every voter on its own route (/votes) — #21 alone is 480 voters, 311 KB.
    queryFn: ({ signal }) => api.referendum(pallet, index, signal, REFERENDUM_TOP_VOTERS),
    refetchInterval: query => (query.state.data?.concludedAt ? false : DETAIL_POLL_MS),
    staleTime: BLOCK_STALE_MS,
  })
}
// The Protocol Revenue tab payload. Derived-table freshness (~2h tail), so no
// polling — a long staleTime keeps tab flips free.
export function useAccountRevenueBreakdown(address: string | null) {
  return useQuery({ queryKey: ['account-revenue-breakdown', address], queryFn: ({ signal }) => api.accountRevenueBreakdown(address as string, signal), enabled: !!address, staleTime: 300_000 })
}
export function useTagRevenueBreakdown(tagId: string | null) {
  return useQuery({ queryKey: ['tag-revenue-breakdown', tagId], queryFn: ({ signal }) => api.tagRevenueBreakdown(tagId as string, signal), enabled: !!tagId, staleTime: 300_000 })
}
// Lazy per-account / per-tag activity totals (extrinsic + event counts). The
// first hit can take a few seconds server-side, so no live polling and a long
// staleTime — badges simply appear once the count query resolves.
// On a page load the counts come from the account's overview (scopeOverview.ts).
export function useAccountActivityCounts(address: string | null) {
  const client = useQueryClient()
  const key = ['account-activity-counts', address]
  return useQuery({
    queryKey: key,
    queryFn: ({ signal }) => viaOverview(client, { kind: 'account', address: address as string }, key, o => o.counts,
      () => api.accountActivityCounts(address as string, signal)),
    enabled: !!address, staleTime: 600_000,
  })
}
// The exact length of one detail-page list under exactly the filters it shows —
// what its pager numbers pages from, and what the Activity tab badge reports.
// Walking a classified feed to its end is the expensive part of the page, so this
// never polls; the total appears (and the pager grows numbered pages) once it
// resolves. `total: null` means the list is too deep to count.
// The Activity and Governance badges' two totals come from the overview on a page load.
export function useAccountListCount(address: string | null, query: ListCountQuery | null) {
  const client = useQueryClient()
  const key = ['account-list-count', address, query]
  return useQuery({
    queryKey: key,
    queryFn: ({ signal }) => {
      const own = () => api.accountListCount(address as string, query as ListCountQuery, signal)
      const part = overviewListPart(query as ListCountQuery)
      return part ? viaOverview(client, { kind: 'account', address: address as string }, key, o => o.listCounts[part], own) : own()
    },
    enabled: !!address && !!query,
    staleTime: 120_000,
  })
}
export function useTagListCount(tagId: string | null, query: ListCountQuery | null) {
  const client = useQueryClient()
  const key = ['tag-list-count', tagId, query]
  return useQuery({
    queryKey: key,
    queryFn: ({ signal }) => {
      const own = () => api.tagListCount(tagId as string, query as ListCountQuery, signal)
      const part = overviewListPart(query as ListCountQuery)
      return part ? viaOverview(client, { kind: 'tag', tagId: tagId as string }, key, o => o.listCounts[part], own) : own()
    },
    enabled: !!tagId && !!query,
    staleTime: 120_000,
  })
}
// Value-history chart markers: the account/tag's largest transfers, swaps and
// liquidations. Server-cached top-N; no live polling — the set moves slowly.
export function useAddressValueEvents(address: string | null) {
  return useQuery({ queryKey: ['address-value-events', address], queryFn: ({ signal }) => api.accountValueEvents(address as string, undefined, undefined, signal), enabled: !!address, staleTime: 600_000 })
}
export function useTagValueEvents(tagId: string | null) {
  return useQuery({ queryKey: ['tag-value-events', tagId], queryFn: ({ signal }) => api.tagValueEvents(tagId as string, undefined, undefined, signal), enabled: !!tagId, staleTime: 600_000 })
}
// The Overview's Volume chart (account or tag); off until the header says the scope traded.
// A list tag is keyed by its list id too: the same tag id under the authed and the
// public surface (PUBLIC_LIST_TAG) are two addresses.
export function volumeHistoryKey(scope: VolumeScope | null): unknown[] {
  if (!scope) return ['volume-history', undefined, undefined]
  if (scope.kind === 'account') return ['volume-history', 'account', scope.address]
  if (scope.kind === 'tag') return ['volume-history', 'tag', scope.tagId]
  return ['volume-history', 'list-tag', scope.listId, scope.tagId]
}
export function useVolumeHistory(scope: VolumeScope | null, enabled = true) {
  return useQuery({
    queryKey: volumeHistoryKey(scope),
    queryFn: ({ signal }) => api.volumeHistory(scope as VolumeScope, undefined, signal),
    enabled: enabled && !!scope,
    staleTime: 120_000,
  })
}
export function useTagActivityCounts(tagId: string | null) {
  const client = useQueryClient()
  const key = ['tag-activity-counts', tagId]
  return useQuery({
    queryKey: key,
    queryFn: ({ signal }) => viaOverview(client, { kind: 'tag', tagId: tagId as string }, key, o => o.counts,
      () => api.tagActivityCounts(tagId as string, signal)),
    enabled: !!tagId, staleTime: 600_000,
  })
}
// A tag's detail in one of its two shapes: whole, or (`seriesOnly`) without the
// per-asset balance history. Each has its own cache entry, as in useAddressHistory, and
// only the asked one is read. While that one has no answer, or none but a failure, the
// other stands in for it, so going from one to the other never empties the page; an
// error counts only when there is nothing to show. `historyPending` says that the
// history was asked for and is not there yet.
export function useTagShape(tag: readonly (string | null)[], enabled: boolean, seriesOnly: boolean, read: (seriesOnly: boolean, signal: AbortSignal) => Promise<TagDetail>) {
  const shared = { refetchInterval: useInterval(DETAIL_POLL_MS), staleTime: BLOCK_STALE_MS }
  const shape = (name: 'series' | 'full') => ({
    queryKey: [...tag, name], queryFn: pushed(({ signal }) => read(name === 'series', signal)),
    enabled: enabled && seriesOnly === (name === 'series'), ...shared,
  })
  const series = useQuery(shape('series'))
  const full = useQuery(shape('full'))
  const [asked, other] = seriesOnly ? [series, full] : [full, series]
  const data = asked.data ?? other.data
  return { data, isLoading: !data && asked.isLoading, isError: !data && asked.isError, historyPending: !seriesOnly && !full.data }
}
export function useTag(tagId: string | null, seriesOnly = false) {
  return useTagShape(['tag', tagId], !!tagId, seriesOnly,
    (series, signal) => (series ? api.tagSeries(tagId as string, signal) : api.tag(tagId as string, signal)))
}
// Hover-card variant: the API skips the heavy portfolio-history reconstruction.
export function useTagSummary(tagId: string | null) {
  return useQuery({ queryKey: ['tag-summary', tagId], queryFn: ({ signal }) => api.tagSummary(tagId as string, signal), enabled: !!tagId, staleTime: 30_000 })
}
export function useTagActivity(tagId: string | null, type = 'all', offset = 0, action?: string, from?: string, to?: string, filters?: ValueFilters, markFeed?: string) {
  const ri = useInterval()
  const viewer = useViewerFeed(filters)
  const key = viewer.authed
    ? ['tag-activity', 'viewer', viewer.accountId, viewer.version, tagId, type, offset, action, from, to, filters]
    : ['tag-activity', tagId, type, offset, action, from, to, filters]
  return useHeldRows(useQuery({
    queryKey: key,
    queryFn: pushed(watchUnfinished(async ({ signal }) => {
      if (!viewer.authed) return api.tagActivity(tagId as string, type, offset, undefined, action, from, to, filters, signal, newestStamp(offset, markFeed))
      try { return await userApi.tagActivity(tagId as string, type, offset, undefined, action, from, to, filters, signal) }
      catch (err) {
        if (signal?.aborted) throw err
        return api.tagActivity(tagId as string, type, offset, undefined, action, from, to, filters, signal, newestStamp(offset, markFeed))
      }
    })),
    enabled: !!tagId, ...markDrivenPolling(offset, ri, markFeed), staleTime: BLOCK_STALE_MS, placeholderData: keepPreviousData,
  }), key, offset === 0)
}
export function useTagExtrinsics(tagId: string | null, offset = 0, from?: string, to?: string, filters?: ExtrinsicFilters, markFeed?: string) {
  const ri = useInterval()
  const key = ['tag-extrinsics', tagId, offset, from, to, filters]
  return useHeldRows(useQuery({ queryKey: key, queryFn: pushed(({ signal }) => api.tagExtrinsics(tagId as string, offset, undefined, from, to, filters, signal, newestStamp(offset, markFeed))), enabled: !!tagId, ...markDrivenPolling(offset, ri, markFeed), staleTime: BLOCK_STALE_MS, placeholderData: keepPreviousData }), key, offset === 0)
}
export function useTagEvents(tagId: string | null, offset = 0, from?: string, to?: string, filters?: EventFilters, markFeed?: string) {
  const ri = useInterval()
  const key = ['tag-events', tagId, offset, from, to, filters]
  return useHeldRows(useQuery({ queryKey: key, queryFn: pushed(({ signal }) => api.tagEvents(tagId as string, offset, undefined, from, to, filters, signal, newestStamp(offset, markFeed))), enabled: !!tagId, ...markDrivenPolling(offset, ri, markFeed), staleTime: BLOCK_STALE_MS, placeholderData: keepPreviousData }), key, offset === 0)
}
export function useTagVotes(tagId: string | null, offset = 0, from?: string, to?: string) {
  const ri = useInterval()
  const key = ['tag-votes', tagId, offset, from, to]
  return useHeldRows(useQuery({ queryKey: key, queryFn: ({ signal }) => api.tagVotes(tagId as string, offset, undefined, from, to, signal), enabled: !!tagId, refetchInterval: offset === 0 ? ri : false, staleTime: BLOCK_STALE_MS, placeholderData: keepPreviousData }), key, offset === 0)
}
// Grouped mode of the tag votes tab (one row per referendum) — a ranked page
// whose rows are replaced in place, so no useHeldRows (same reasoning as
// useAccounts/useHolders above the poll constants).
export function useTagVotesByReferendum(tagId: string | null, offset = 0, enabled = true) {
  const ri = useInterval()
  return useQuery({
    queryKey: ['tag-votes-by-ref', tagId, offset],
    queryFn: ({ signal }) => api.tagVotesByReferendum(tagId as string, offset, undefined, signal),
    enabled: !!tagId && enabled, refetchInterval: offset === 0 ? ri : false, staleTime: BLOCK_STALE_MS, placeholderData: keepPreviousData,
  })
}
// The full asset directory is 74 kB (19 kB brotli), 57% of it sparklines. Only the
// Assets page renders those, and it wants them fresh.
export function useAssets() {
  return useQuery({ queryKey: ['assets'], queryFn: ({ signal }) => api.assets(signal), refetchInterval: useInterval(SLOW_POLL_MS), staleTime: 30_000 })
}
// What an activity token filter needs: ids, symbols and names, in the directory's own
// order. Own cache key, because the projected rows carry no prices or sparklines and
// would leave the Assets page's table empty if the two shapes shared one entry. The
// list arrives with the page so a `?token=<id>` deep link can name its chip
// immediately, and it never polls — symbols do not move.
export function useAssetFilterOptions() {
  return useQuery({ queryKey: ['assets-filter'], queryFn: ({ signal }) => api.assetFilterOptions(signal), staleTime: 30_000 })
}
// The call/event name catalogue behind the name filters and the alert form's
// pallet/name pickers. Cached an hour by the API and never polled: the list moves
// only when a runtime upgrade adds or removes a name.
export function useMmMarkets(enabled = true) {
  // The deployment's market list moves only with its configuration.
  return useQuery({ queryKey: ['mm-markets'], queryFn: ({ signal }) => api.mmMarkets(signal), staleTime: 3_600_000, enabled })
}
export function useFilterNames() {
  return useQuery({ queryKey: ['filter-names'], queryFn: ({ signal }) => api.filterNames(signal), staleTime: 3_600_000 })
}
export function useHdxDashboard() {
  // A build published before its history landed (`historyPending`) is completed within
  // seconds on the api: ask again shortly rather than at the next stale time.
  return useQuery({ queryKey: ['hdx-dashboard'], queryFn: ({ signal }) => api.hdx(signal), staleTime: 120_000, refetchInterval: q => (q.state.data?.historyPending ? 4_000 : false) })
}
export function useRevenueDashboard(range: RevenueRange) {
  return useQuery({ queryKey: ['revenue-dashboard', range], queryFn: ({ signal }) => api.revenue(range, signal), staleTime: 60_000 })
}
// User Revenue: the folds publish about hourly, so a minute's staleness is free.
export function useUserRevenueSummary() {
  return useQuery({ queryKey: ['user-revenue-summary'], queryFn: ({ signal }) => api.userRevenueSummary(signal), staleTime: 60_000, refetchInterval: 300_000 })
}
export function useUserRevenueDashboard(range: RevenueRange) {
  return useQuery({ queryKey: ['user-revenue-dashboard', range], queryFn: ({ signal }) => api.userRevenue(range, signal), select: mergeDashboardCatchup, staleTime: 120_000 })
}
export function useAccountUserRevenue(address: string | null, range: RevenueRange) {
  return useQuery({ queryKey: ['account-user-revenue', address, range], queryFn: ({ signal }) => api.accountUserRevenue(address as string, range, signal), select: mergeBreakdownCatchup, enabled: !!address, staleTime: 300_000 })
}
export function useTagUserRevenue(tagId: string | null, range: RevenueRange) {
  return useQuery({ queryKey: ['tag-user-revenue', tagId, range], queryFn: ({ signal }) => api.tagUserRevenue(tagId as string, range, signal), select: mergeBreakdownCatchup, enabled: !!tagId, staleTime: 300_000 })
}
export function useStakerDistributions(range: RevenueRange) {
  return useQuery({ queryKey: ['revenue-stakers', range], queryFn: ({ signal }) => api.revenueStakers(range, signal), staleTime: 60_000 })
}
export function useHollarDashboard() {
  return useQuery({ queryKey: ['hollar-dashboard'], queryFn: ({ signal }) => api.hollar(signal), staleTime: 120_000 })
}
export function useIceDashboard() {
  return useQuery({ queryKey: ['ice-dashboard'], queryFn: ({ signal }) => api.ice(signal), staleTime: 120_000 })
}
// The Juicer page. Its current half is the API's 60 s pinned snapshot, so a
// matching poll keeps it within one refresh of the chain.
export function useJuicerDashboard() {
  return useQuery({ queryKey: ['juicer-dashboard'], queryFn: ({ signal }) => api.juicer(signal), refetchInterval: 60_000, staleTime: 30_000 })
}
// An account's Juicer positions and open withdrawal requests (the same snapshot).
export function useAccountJuicer(address: string | null) {
  return useQuery({ queryKey: ['account-juicer', address], queryFn: ({ signal }) => positionsApi.accountJuicer(address!, signal), enabled: !!address, staleTime: 30_000 })
}
// The Brazilian Invoice Loans page: its current half is the API's 60 s pinned snapshot.
export function useBilDashboard() {
  return useQuery({ queryKey: ['bil-dashboard'], queryFn: ({ signal }) => api.bil(signal), refetchInterval: 60_000, staleTime: 30_000 })
}
// An account's BIL position and open redemption requests (the same snapshot).
export function useAccountBil(address: string | null) {
  return useQuery({ queryKey: ['account-bil', address], queryFn: ({ signal }) => positionsApi.accountBil(address!, signal), enabled: !!address, staleTime: 30_000 })
}
// A bond family's page (/hollar-bonds): built from the API's bond-state snapshot.
export function useBondDashboard(family: string) {
  return useQuery({ queryKey: ['bond-dashboard', family], queryFn: ({ signal }) => api.bonds(family, signal), refetchInterval: 60_000, staleTime: 30_000 })
}
// An account's bonds across every family (the same snapshot).
export function useAccountBonds(address: string | null) {
  return useQuery({ queryKey: ['account-bonds', address], queryFn: ({ signal }) => positionsApi.accountBonds(address!, signal), enabled: !!address, staleTime: 30_000 })
}
// The Intents page's open book: polled like the asset page's order book, which
// reads the same loaders.
export function useOpenIntents() {
  const ri = useInterval(DETAIL_POLL_MS)
  return useQuery({ queryKey: ['open-intents'], queryFn: ({ signal }) => api.openIntents(signal), refetchInterval: ri, staleTime: BLOCK_STALE_MS })
}
// The circuit-breaker snapshot behind this refreshes every 60s on the API's
// coordinated node-full refresher, so a matching poll keeps the fuse fills and
// the egress meter within one refresh of the chain without ever out-running it.
export function useSecurityDashboard() {
  return useQuery({ queryKey: ['security-dashboard'], queryFn: ({ signal }) => api.security(signal), refetchInterval: 60_000, staleTime: 30_000 })
}
// The Technical Committee's members and thresholds, without the rest of the dashboard.
export function useTechCommittee() {
  return useQuery({ queryKey: ['security-committee'], queryFn: ({ signal }) => api.techCommittee(signal), refetchInterval: 60_000, staleTime: 30_000 })
}
// Wormhole backing detail. The custody snapshot behind it is rebuilt every 120s
// on the API's background refresher, so a 60s poll keeps the beams within one
// cycle of the origin chains without ever out-running the reader.
export function useWormholeBridge() {
  return useQuery({ queryKey: ['security-wormhole'], queryFn: ({ signal }) => api.securityWormhole(signal), refetchInterval: 60_000, staleTime: 30_000 })
}
// What makes up the withdraw limit's accumulator. The ledger behind it moves on the
// API's 60s refresher, so a 60s poll keeps it within a cycle; a page change keeps the
// previous rows on screen until the next arrive.
export function useWithdrawBreakdown(q: WithdrawBreakdownQuery) {
  return useQuery({
    queryKey: ['security-withdraw-limit', q.dir, q.kind, q.sort, q.offset, q.limit],
    queryFn: ({ signal }) => api.securityWithdrawLimit(q, signal),
    refetchInterval: (query) => (query.state.data?.status === 'building' ? 10_000 : 60_000),
    staleTime: 30_000,
    placeholderData: keepPreviousData,
  })
}
// Pool surfaces follow the dashboard shape: one query, no polling — pool
// history advances on a ~2h grid, so 120s staleness costs nothing.
export function useAssetLiquidity(assetId: number, enabled: boolean) {
  return useQuery({ queryKey: ['asset-liquidity', assetId], queryFn: ({ signal }) => api.assetLiquidity(assetId, signal), staleTime: 120_000, enabled })
}
export function useV3Pool(address: string) {
  return useQuery({ queryKey: ['v3-pool', address], queryFn: ({ signal }) => api.v3Pool(address, signal), staleTime: 30_000 })
}
export function useV3PoolHistory(address: string) {
  return useQuery({ queryKey: ['v3-pool-history', address], queryFn: ({ signal }) => api.v3PoolHistory(address, signal), staleTime: 60_000 })
}
export function useV3PoolLiquidity(address: string) {
  return useQuery({ queryKey: ['v3-pool-liquidity', address], queryFn: ({ signal }) => api.v3PoolLiquidity(address, signal), staleTime: 30_000 })
}
export function useV3PoolLps(address: string, offset: number, limit: number) {
  return useQuery({
    queryKey: ['v3-pool-lps', address, offset, limit],
    queryFn: ({ signal }) => api.v3PoolLps(address, offset, limit, signal),
    staleTime: 120_000, placeholderData: keepPreviousData,
  })
}
export function useV3PoolActivity(address: string, limit = 25) {
  const ri = useInterval()
  return useQuery({ queryKey: ['v3-pool-activity', address, limit], queryFn: ({ signal }) => api.v3PoolActivity(address, limit, signal), staleTime: BLOCK_STALE_MS, refetchInterval: ri })
}
export function usePoolDetail(poolId: number) {
  return useQuery({ queryKey: ['pool', poolId], queryFn: ({ signal }) => api.poolDetail(poolId, signal), staleTime: 120_000 })
}
export function usePoolLps(poolId: number, offset: number, limit: number) {
  // The LP rankings page server-side; the previous page is held on screen while
  // the next one answers (and marked pending), like every other paged table.
  return useQuery({
    queryKey: ['pool-lps', poolId, offset, limit],
    queryFn: ({ signal }) => api.poolLps(poolId, offset, limit, signal),
    staleTime: 120_000, placeholderData: keepPreviousData,
  })
}
export function useOmnipoolLps(assetId: number, offset: number, limit: number, enabled: boolean) {
  return useQuery({
    queryKey: ['omnipool-lps', assetId, offset, limit],
    queryFn: ({ signal }) => api.omnipoolLps(assetId, offset, limit, signal),
    staleTime: 120_000, enabled, placeholderData: keepPreviousData,
  })
}
export function useOmnipool() {
  return useQuery({ queryKey: ['omnipool'], queryFn: ({ signal }) => api.omnipool(signal), staleTime: 120_000 })
}
// The directory folds a viewer's OWN tags server-side too (exact values and
// ranks, not just the shared system-tag grouping) — but only once there's a
// session, its tag map has actually loaded ('ready', not still 'loading' or
// 'error'), and it has at least one member: a logged-out, still-loading, or
// tagless viewer gets nothing from the per-viewer endpoint the shared one
// doesn't already answer, so this reaches for it unconditionally rather than
// flashing unfolded rows first. The query key changes SHAPE (not just a value)
// between the two paths, so a viewer whose tag map finishes loading — or who
// adds their first tagged member — mid-session switches endpoints on its own;
// held-rows-through-a-key-change (below) keeps the outgoing rows on screen
// while the new endpoint answers, exactly as a page/sort change already does.
//
// Reads the session with `getSession()` rather than the `useSession()` hook:
// every session change already runs through useTagMapSync's effect, which
// calls setTagMap() on every branch (session gone, map loading, map in), so
// subscribing to `useTagMapVersion()` alone already re-renders this on login
// and logout too — and, like tagMapStatus()/hasUserTagMembers() beside it, a
// plain read stays exercisable from a static render (see accounts.test.tsx),
// where useSyncExternalStore's getServerSnapshot would otherwise pin
// useSession() to null regardless of what a test seeds.
export function useAccounts(offset = 0, limit = 50, sort: AccountSort = 'value') {
  const tagMapVersion = useTagMapVersion()
  const session = getSession()
  const authed = !!session && tagMapStatus() === 'ready' && hasUserTagMembers()
  return useQuery({
    queryKey: authed ? ['accounts', 'viewer', session.accountId, tagMapVersion, offset, limit, sort] : ['accounts', offset, limit, sort],
    queryFn: async ({ signal }) => {
      if (!authed) return api.accounts(offset, limit, sort, signal)
      // The per-viewer fold is a strict enhancement over the shared page,
      // never a requirement for the directory to render at all — a failure
      // (a cold rebuild that outran the proxy's timeout, a transient 5xx, a
      // fold past its server-side pair cap that still reached this far) must
      // fall back to exactly the page a logged-out visitor would see, never
      // an empty directory. A real cancellation (unmount, params changed)
      // still propagates as an abort rather than firing a second request.
      try {
        return await userApi.accounts(offset, limit, sort, signal)
      } catch (err) {
        if (signal?.aborted) throw err
        return api.accounts(offset, limit, sort, signal)
      }
    },
    refetchInterval: pendingPageInterval(useInterval(SLOW_POLL_MS)),
    staleTime: 20_000,
    placeholderData: keepPreviousData,
  })
}
// Ranked directory like useAccounts (fixed-size page, rows replaced in rank
// order): slow poll, held previous page, no per-viewer variant.
export function useContracts(offset = 0, limit = 50, sort: ContractSort = 'created') {
  return useQuery({
    queryKey: ['contracts', offset, limit, sort],
    queryFn: ({ signal }) => api.contracts(offset, limit, sort, signal),
    refetchInterval: useInterval(SLOW_POLL_MS),
    staleTime: 20_000,
    placeholderData: keepPreviousData,
  })
}
// Lazy verified-contract artifacts: fetched only when the Code/Read sub-tabs
// need them (extrinsic-bytes pattern), long-lived (they change only on
// re-verification), and a 404 for an unverified contract stays cheap.
export function useContractAbi(address: string | null | undefined, enabled = true) {
  return useQuery({
    queryKey: ['contract-abi', address],
    queryFn: ({ signal }) => api.contractAbi(address!, signal),
    staleTime: 3_600_000,
    retry: false,
    enabled: !!address && enabled,
  })
}
export function useContractSources(address: string | null | undefined, enabled = true) {
  return useQuery({
    queryKey: ['contract-sources', address],
    queryFn: ({ signal }) => api.contractSources(address!, signal),
    staleTime: 3_600_000,
    retry: false,
    enabled: !!address && enabled,
  })
}
// Contract-tab activity pages. The api holds these for 30s and the responses
// ride the /explorer/contract/ 300s cache-control, so there is nothing to poll;
// held previous pages keep the pager from collapsing while a page loads.
export function useContractTransactions(address: string | null | undefined, offset = 0, limit = 25) {
  return useQuery({
    queryKey: ['contract-txs', address, offset, limit],
    queryFn: ({ signal }) => api.contractTransactions(address!, offset, limit, signal),
    staleTime: 30_000,
    retry: false,
    enabled: !!address,
    placeholderData: keepPreviousData,
  })
}
export function useContractEvents(address: string | null | undefined, offset = 0, limit = 25) {
  return useQuery({
    queryKey: ['contract-events', address, offset, limit],
    queryFn: ({ signal }) => api.contractEvents(address!, offset, limit, signal),
    staleTime: 30_000,
    retry: false,
    enabled: !!address,
    placeholderData: keepPreviousData,
  })
}
export function useCompilerVersions(enabled = true) {
  return useQuery({
    queryKey: ['compiler-versions'],
    queryFn: ({ signal }) => api.compilerVersions(signal),
    staleTime: 3_600_000,
    retry: false,
    enabled,
  })
}
export function useDaily(scope: string, params?: { type?: string; action?: string; token?: string; market?: string }) {
  // keepPreviousData: switching the active tab/action changes the query key; without
  // it `data` drops to undefined mid-fetch and the chart collapses to a skeleton
  // (and back), flickering. Holding the previous series lets DayBarChart update the
  // bars in place — same frame, same height — while the new tab loads.
  return useQuery({ queryKey: ['daily', scope, params ?? null], queryFn: ({ signal }) => api.daily(scope, params, signal), staleTime: 300_000, placeholderData: keepPreviousData })
}
// Activity totals for directory rows the swept ranking has not counted (the
// API counts them a few at a time through the row's own page total; see
// /explorer/accounts/activity-counts). Asked for exactly the rows on screen,
// polled while any are still counting, and remembered here so paging back and
// forth never asks twice inside the server's own freshness window.
const DIRECTORY_ACTIVITY_TTL_MS = 30 * 60_000
const DIRECTORY_ACTIVITY_KEYS_MAX = 60
const DIRECTORY_ACTIVITY_POLLS_MAX = 60
// The remembered answers: expired ones are dropped and the map is capped (oldest
// first), so a long session paging through the directory cannot grow it without end.
const DIRECTORY_ACTIVITY_KNOWN_MAX = 2_000
const directoryActivityKnown = new Map<string, { value: DirectoryActivityCounts['counts'][string]; at: number }>()
// Asks made per row set (the query key), so polling can give up — and the cell say
// so — after DIRECTORY_ACTIVITY_POLLS_MAX; a retry restarts the budget. Capped at
// 200 row sets, least recently asked dropped first.
const directoryActivityPolls = new Map<string, number>()
const DIRECTORY_ACTIVITY_POLL_SETS_MAX = 200
/** Count one ask for a row set and return the asks made so far. Exported for tests. */
export function countDirectoryActivityPoll(pollKey: string): number {
  // Read before the delete: the delete only moves the key to the newest end of
  // the map so the cap drops the least recently asked row set.
  const asks = (directoryActivityPolls.get(pollKey) ?? 0) + 1
  directoryActivityPolls.delete(pollKey)
  directoryActivityPolls.set(pollKey, asks)
  while (directoryActivityPolls.size > DIRECTORY_ACTIVITY_POLL_SETS_MAX) directoryActivityPolls.delete(directoryActivityPolls.keys().next().value as string)
  return asks
}
/** Whether polling for a row set has spent its budget. Exported for tests. */
export function directoryActivityPollsSpent(pollKey: string): boolean {
  return (directoryActivityPolls.get(pollKey) ?? 0) >= DIRECTORY_ACTIVITY_POLLS_MAX
}
/** Restart a row set's polling budget (a retry). Exported for tests. */
export function resetDirectoryActivityPolls(pollKey: string): void {
  directoryActivityPolls.delete(pollKey)
}
function rememberDirectoryActivity(key: string, value: DirectoryActivityCounts['counts'][string]): void {
  const now = Date.now()
  directoryActivityKnown.delete(key)
  directoryActivityKnown.set(key, { value, at: now })
  for (const [k, hit] of directoryActivityKnown) {
    if (directoryActivityKnown.size <= DIRECTORY_ACTIVITY_KNOWN_MAX && now - hit.at <= DIRECTORY_ACTIVITY_TTL_MS) break
    directoryActivityKnown.delete(k)
  }
}
export function useDirectoryActivityCounts(keys: string[]) {
  const sorted = [...new Set(keys)].sort().slice(0, DIRECTORY_ACTIVITY_KEYS_MAX)
  const query = useQuery({
    queryKey: ['directory-activity-counts', sorted],
    enabled: sorted.length > 0,
    staleTime: 60_000,
    queryFn: async ({ signal }): Promise<DirectoryActivityCounts> => {
      countDirectoryActivityPoll(sorted.join(','))
      const known = (key: string) => {
        const hit = directoryActivityKnown.get(key)
        return hit && Date.now() - hit.at <= DIRECTORY_ACTIVITY_TTL_MS ? hit : null
      }
      const ask = sorted.filter(key => !known(key))
      let pending: string[] = []
      let failed: string[] = []
      if (ask.length) {
        const answer = await api.directoryActivityCounts(ask, signal)
        for (const [key, value] of Object.entries(answer.counts)) rememberDirectoryActivity(key, value)
        pending = answer.pending
        failed = answer.failed ?? []
      }
      const counts: DirectoryActivityCounts['counts'] = {}
      for (const key of sorted) { const hit = known(key); if (hit) counts[key] = hit.value }
      return { counts, pending, failed }
    },
    // The server answers what it knows after a short wait (~0.3 s), so this paces to
    // roughly one ask every 2.3 s while anything is still counting, and gives up
    // after a little over two minutes.
    refetchInterval: q => (q.state.data?.pending.length && !directoryActivityPollsSpent(sorted.join(',')) ? 2_000 : false),
  })
  // Once polling has given up, what is still pending is no longer "counting": it
  // is unavailable, like a failed count, and the cell offers a retry instead.
  const gaveUp = query.dataUpdatedAt > 0 && !query.isFetching && directoryActivityPollsSpent(sorted.join(','))
  const data = query.data
    ? { ...query.data, unavailable: [...(query.data.failed ?? []), ...(gaveUp ? query.data.pending : [])], pending: gaveUp ? [] : query.data.pending }
    : undefined
  // A retry restarts the polling budget for this row set, not just one more ask.
  const retry = () => { resetDirectoryActivityPolls(sorted.join(',')); void query.refetch() }
  return { ...query, data, retry }
}

export function useAccountsDaily() {
  return useQuery({ queryKey: ['accounts-daily'], queryFn: ({ signal }) => api.accountsDaily(signal), staleTime: 300_000 })
}
export function useTags() {
  return useQuery({ queryKey: ['tags'], queryFn: ({ signal }) => api.tags(signal), staleTime: 30_000 })
}

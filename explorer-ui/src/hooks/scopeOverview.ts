import type { QueryClient, QueryKey } from '@tanstack/react-query'
import { api } from '../api/explorer'
import type { ListCountQuery, OverviewPart, ScopeOverview } from '../api/explorer'
import { activityListCount, voteListCount } from '../utils/activityPaging'

// An account or system tag page opens with four small reads — the tab counts, the
// Activity and Governance badges' list totals, and positions-presence — that the
// api answers together as GET …/overview (its services/scopeOverview.ts). The four
// hooks keep their own query keys and their own routes; on a first load their
// queryFns take their part from ONE overview request instead (react-query dedupes
// the overview by key, so the four share it), and fall back to their own route
// for a part the overview answers `pending` (an exact count still running: the
// route joins that computation server-side) or `failed`, or when it cannot be read.
//
// The overview serves page loads, not refreshes: a part that already has data and
// went stale refetches from its own route, unless an overview is in flight or was
// read within OVERVIEW_REUSE_MS (the burst of one page load).

export type OverviewScope = { kind: 'account'; address: string } | { kind: 'tag'; tagId: string }

export const OVERVIEW_REUSE_MS = 15_000

export function overviewKey(scope: OverviewScope): QueryKey {
  return ['scope-overview', scope.kind, scope.kind === 'account' ? scope.address : scope.tagId]
}

function fetchOverview(scope: OverviewScope, signal?: AbortSignal): Promise<ScopeOverview> {
  return scope.kind === 'account' ? api.accountOverview(scope.address, signal) : api.tagOverview(scope.tagId, signal)
}

// The list totals the overview carries are exactly the two the page badges its
// tabs with; any other filter is its own read.
const sameQuery = (a: ListCountQuery, b: ListCountQuery): boolean => {
  const defined = (q: ListCountQuery) => JSON.stringify(Object.entries(q).filter(([, v]) => v !== undefined).sort(([x], [y]) => x.localeCompare(y)))
  return defined(a) === defined(b)
}
export function overviewListPart(query: ListCountQuery): 'activity' | 'votes' | null {
  if (sameQuery(query, activityListCount('all', '', {}))) return 'activity'
  if (sameQuery(query, voteListCount())) return 'votes'
  return null
}

/**
 * A part's value: from the scope's overview when this is a page load (the part
 * has no data yet, or an overview is in flight or fresh), else — and for a part
 * the overview could not answer — from `standalone`, the part's own route.
 */
export async function viaOverview<T>(
  client: QueryClient,
  scope: OverviewScope,
  partKey: QueryKey,
  pick: (overview: ScopeOverview) => OverviewPart<T>,
  standalone: () => Promise<T>,
): Promise<T> {
  const key = overviewKey(scope)
  const state = client.getQueryState(key)
  const inFlight = state?.fetchStatus === 'fetching'
  const fresh = !!state?.dataUpdatedAt && Date.now() - state.dataUpdatedAt < OVERVIEW_REUSE_MS
  if (inFlight || fresh || client.getQueryData(partKey) === undefined) {
    try {
      const overview = await client.fetchQuery({
        queryKey: key,
        queryFn: ({ signal }) => fetchOverview(scope, signal),
        staleTime: OVERVIEW_REUSE_MS,
        retry: false,
      })
      const part = pick(overview)
      if (part.state === 'ready') return part.value
    } catch {
      // An api without the route, or a failed overview: the part's own route answers.
    }
  }
  return standalone()
}

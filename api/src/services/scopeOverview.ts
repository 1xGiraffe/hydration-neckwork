// The detail page's first reads as one request (GET …/overview on an account, a
// system tag and a list tag): the tab counts, the two list totals that badge the
// Activity and Governance tabs, and positions-presence. Each part is the standalone
// route's own service call with the standalone route's own arguments, so it reads
// and fills the same cache entry under the same key; the overview only runs them
// concurrently and says, per part, whether it finished.
//
// A part still running when OVERVIEW_PART_BUDGET_MS has passed is answered as
// `pending`, never as a zero or an empty value: the page then asks that part's own
// route, which joins the computation already in flight (`cached` single-flights on
// the key) instead of starting a second one. A part that failed is `failed`, and the
// page asks its own route the same way, which reports the failure as it always did.
// The part keeps running after the response is sent, so the cache entry it fills is
// the one the follow-up request reads.

/**
 * How long the overview waits for its slowest part before answering it as pending.
 * Short on purpose: the page renders every ready part at once and asks a pending
 * part's own route, which joins the computation in flight, so a longer wait only
 * holds the parts that are already done behind the one that is not.
 */
export const OVERVIEW_PART_BUDGET_MS = 250

export type OverviewPart<T> =
  | { state: 'ready'; value: T }
  | { state: 'pending' }
  | { state: 'failed' }

/**
 * The part's value once it settles within `budgetMs`, else `pending`. A value of
 * null or undefined (the service's "not recognized") is `failed`: the standalone
 * route turns it into its 404, which the page should see from that route.
 */
export async function settleOverviewPart<T>(work: Promise<T | null | undefined>, budgetMs = OVERVIEW_PART_BUDGET_MS): Promise<OverviewPart<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<OverviewPart<T>>(resolve => {
    timer = setTimeout(() => resolve({ state: 'pending' }), budgetMs)
  })
  const settled = work.then(
    (value): OverviewPart<T> => (value == null ? { state: 'failed' } : { state: 'ready', value }),
    (): OverviewPart<T> => ({ state: 'failed' }),
  )
  try {
    return await Promise.race([settled, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/** The raw query strings the account and tag pages send for their two list badges. */
export const OVERVIEW_LIST_QUERIES = {
  activity: { tab: 'activity', type: 'all' },
  votes: { tab: 'votes' },
} as const

export interface ScopeOverview<C, L, P> {
  counts: OverviewPart<C>
  listCounts: { activity: OverviewPart<L>; votes: OverviewPart<L> }
  positionsPresence: OverviewPart<P>
}

/**
 * Whether every part is ready. An overview that is not is answered `no-store`: a
 * cached copy would replay its pending markers after the parts have landed.
 */
export function overviewComplete(o: ScopeOverview<unknown, unknown, unknown>): boolean {
  return [o.counts, o.listCounts.activity, o.listCounts.votes, o.positionsPresence].every(p => p.state === 'ready')
}

/** Runs the four parts concurrently and settles each against the same budget. */
export async function buildScopeOverview<C, L, P>(parts: {
  counts: () => Promise<C | null | undefined>
  activity: () => Promise<L | null | undefined>
  votes: () => Promise<L | null | undefined>
  presence: () => Promise<P | null | undefined>
}, budgetMs = OVERVIEW_PART_BUDGET_MS): Promise<ScopeOverview<C, L, P>> {
  // Started together, before any is awaited: the budget is one window for all four.
  const started = {
    counts: settleOverviewPart(Promise.resolve().then(parts.counts), budgetMs),
    activity: settleOverviewPart(Promise.resolve().then(parts.activity), budgetMs),
    votes: settleOverviewPart(Promise.resolve().then(parts.votes), budgetMs),
    presence: settleOverviewPart(Promise.resolve().then(parts.presence), budgetMs),
  }
  const [counts, activity, votes, positionsPresence] = await Promise.all([started.counts, started.activity, started.votes, started.presence])
  return { counts, listCounts: { activity, votes }, positionsPresence }
}

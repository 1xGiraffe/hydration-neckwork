import { beforeEach, describe, expect, it, vi } from 'vitest'
import { QueryClient } from '@tanstack/react-query'
import type { ScopeOverview } from '../src/api/explorer'

// An account or tag page's four first reads (counts, the two badge totals,
// positions-presence) come from ONE overview request on a page load, each part
// falling back to its own route when the overview cannot answer it.
const overview = vi.fn<(address: string) => Promise<ScopeOverview>>()
vi.mock('../src/api/explorer', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/api/explorer')>()
  return { ...actual, api: { ...actual.api, accountOverview: (address: string) => overview(address), tagOverview: () => Promise.reject(new Error('404')) } }
})
const { viaOverview, overviewListPart, OVERVIEW_REUSE_MS } = await import('../src/hooks/scopeOverview')
const { markDrivenPolling } = await import('../src/hooks/useExplorerData')
const { invalidateMarkFeed, markMoved, markFeedOf } = await import('../src/hooks/useActivityMark')
const { activityListCount, voteListCount, extrinsicListCount } = await import('../src/utils/activityPaging')

const ADDR = '1RHYMB7ZpUJozRkZPHZ1GJNg7G2ZUb7i4aZY7EEgfuL8kRG'
const COUNTS = { extrinsics: 4, extrinsicsOnBehalf: 1, events: 9, votes: 2 }
const PRESENCE = { orderHistory: 3, liquidityHistory: true, moneyMarketHistory: false }
const ready = <T>(value: T) => ({ state: 'ready' as const, value })

function fullOverview(): ScopeOverview {
  return {
    counts: ready(COUNTS),
    listCounts: { activity: ready({ total: 117, complete: true }), votes: ready({ total: 2, complete: true }) },
    positionsPresence: ready(PRESENCE),
  }
}

// The four hooks' queryFns, as the page runs them on a load (concurrently).
function loadParts(client: QueryClient, own: Record<string, () => Promise<unknown>>) {
  const scope = { kind: 'account' as const, address: ADDR }
  const part = (key: unknown[], pick: (o: ScopeOverview) => ScopeOverview[keyof ScopeOverview] | ScopeOverview['listCounts']['activity'], name: string) =>
    client.fetchQuery({ queryKey: key, queryFn: () => viaOverview(client, scope, key, pick as never, own[name] as () => Promise<unknown>) })
  return Promise.all([
    part(['account-activity-counts', ADDR], o => o.counts, 'counts'),
    part(['account-list-count', ADDR, activityListCount('all', '', {})], o => o.listCounts.activity, 'activity'),
    part(['account-list-count', ADDR, voteListCount()], o => o.listCounts.votes, 'votes'),
    part(['positions-presence', 'account', ADDR], o => o.positionsPresence, 'presence'),
  ])
}

describe('scope overview on a page load', () => {
  let own: Record<string, ReturnType<typeof vi.fn>>
  beforeEach(() => {
    overview.mockReset()
    own = { counts: vi.fn(async () => 'own counts'), activity: vi.fn(async () => 'own activity'), votes: vi.fn(async () => 'own votes'), presence: vi.fn(async () => 'own presence') }
  })

  it('answers all four parts from one overview request and none of their own routes', async () => {
    overview.mockResolvedValue(fullOverview())
    const client = new QueryClient()
    const values = await loadParts(client, own)
    expect(overview).toHaveBeenCalledTimes(1)
    for (const fn of Object.values(own)) expect(fn).not.toHaveBeenCalled()
    expect(values).toEqual([COUNTS, { total: 117, complete: true }, { total: 2, complete: true }, PRESENCE])
  })

  it('reads a pending or failed part from its own route, and only that part', async () => {
    overview.mockResolvedValue({ ...fullOverview(), listCounts: { activity: { state: 'pending' }, votes: { state: 'failed' } } })
    const values = await loadParts(new QueryClient(), own)
    expect(overview).toHaveBeenCalledTimes(1)
    expect(own.activity).toHaveBeenCalledTimes(1)
    expect(own.votes).toHaveBeenCalledTimes(1)
    expect(own.counts).not.toHaveBeenCalled()
    expect(own.presence).not.toHaveBeenCalled()
    expect(values[1]).toBe('own activity')
    expect(values[2]).toBe('own votes')
  })

  it('falls back to every part\'s own route when the overview cannot be read (an older api)', async () => {
    overview.mockRejectedValue(new Error('404'))
    const values = await loadParts(new QueryClient(), own)
    expect(values).toEqual(['own counts', 'own activity', 'own votes', 'own presence'])
  })

  it('refreshes a stale part from its own route, not with a whole overview', async () => {
    vi.useFakeTimers()
    try {
      overview.mockResolvedValue(fullOverview())
      const client = new QueryClient()
      await loadParts(client, own)
      vi.advanceTimersByTime(OVERVIEW_REUSE_MS + 1)
      const key = ['account-activity-counts', ADDR]
      const again = await client.fetchQuery({ queryKey: key, staleTime: 0, queryFn: () => viaOverview(client, { kind: 'account', address: ADDR }, key, o => o.counts, own.counts as () => Promise<never>) })
      expect(again).toBe('own counts')
      expect(overview).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('routes only the two badge totals through the overview', () => {
    expect(overviewListPart(activityListCount('all', '', {}))).toBe('activity')
    expect(overviewListPart(voteListCount())).toBe('votes')
    expect(overviewListPart(activityListCount('trade', '', {}))).toBeNull()
    expect(overviewListPart(activityListCount('all', '', { min: '10' }))).toBeNull()
    expect(overviewListPart(extrinsicListCount({}))).toBeNull()
  })
})

describe('activity mark refresh', () => {
  it('stops polling a newest page that has a mark feed, and keeps polling one without', () => {
    expect(markDrivenPolling(0, 6000, 'account:x')).toEqual({ refetchInterval: false, meta: { markFeed: 'account:x' } })
    expect(markDrivenPolling(0, 6000)).toEqual({ refetchInterval: 6000 })
    // A deeper page never polls, with or without one.
    expect(markDrivenPolling(25, 6000, 'account:x')).toEqual({ refetchInterval: false })
    expect(markDrivenPolling(25, 6000)).toEqual({ refetchInterval: false })
  })

  it('refetches only when the mark moves, never on the first mark or a repeat', () => {
    expect(markMoved(null, 'account:x', 10)).toBe(false)
    expect(markMoved({ feed: 'account:x', mark: 10 }, 'account:x', 10)).toBe(false)
    expect(markMoved({ feed: 'account:x', mark: 10 }, 'account:x', 11)).toBe(true)
    // Another scope's mark says nothing about this one.
    expect(markMoved({ feed: 'account:y', mark: 10 }, 'account:x', 11)).toBe(false)
  })

  it('invalidates exactly the feed\'s mark-driven lists', async () => {
    const client = new QueryClient()
    const feed = markFeedOf({ kind: 'account', address: ADDR })
    await client.fetchQuery({ queryKey: ['account-activity', ADDR, 'all', 0], queryFn: async () => [], meta: { markFeed: feed } })
    await client.fetchQuery({ queryKey: ['account-activity', ADDR, 'all', 25], queryFn: async () => [] })
    await client.fetchQuery({ queryKey: ['account-events', 'other', 0], queryFn: async () => [], meta: { markFeed: 'account:other' } })
    await invalidateMarkFeed(client, feed)
    const stale = client.getQueryCache().getAll().filter(q => q.state.isInvalidated).map(q => q.queryKey)
    expect(stale).toEqual([['account-activity', ADDR, 'all', 0]])
  })
})

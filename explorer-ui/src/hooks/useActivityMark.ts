import { useLayoutEffect, useRef } from 'react'
import { hashKey, useQueryClient, type Query, type QueryClient } from '@tanstack/react-query'
import { isUnfinishedPage } from '../api/explorer'
import { refetchBeside, type ReadContext } from '../pushRefetch'

// The account and tag detail payloads carry `activityMark`: the newest block any of
// the scope's activity sources holds a row for — the watermark the api keys the
// scope's activity pages by (getAddressActivityMark). The payload is already polled
// (every 15 s and on a pushed price generation), so the newest page of the open
// Activity, Extrinsics or Events list is read again when the mark moves, instead of
// every block: a quiet account's open tab costs no request at all.
//
// The reads carry the mark in their URL (`m=`, markStamp): the browser and the edge
// cache are keyed on it, so neither answers with a page from before the move. The api
// keys its own pages by the mark too. One read per move is then enough, except where the
// api builds the page while one of its sources is still catching up with the mark. It
// says so in the answer, and the list asks again after UNFINISHED_RECHECK_MS until an
// answer is finished. Each list waits from its own answer, so it does not matter when it
// was opened or how long the answer took.
export const UNFINISHED_RECHECK_MS = 5_000

/** The mark feed of a scope, the `meta.markFeed` its lists' newest pages carry. */
export function markFeedOf(scope: { kind: 'account'; address: string } | { kind: 'tag'; tagId: string }): string {
  return scope.kind === 'account' ? `account:${scope.address}` : `tag:${scope.tagId}`
}

// The mark of each followed feed: the same `m=` for every reader, so the edge cache
// shares one page per list and mark between them.
const marks = new Map<string, number>()

/** The `m=` a feed's newest pages are read with; undefined before a mark is known. */
export function markStamp(feed: string | undefined): string | undefined {
  const mark = feed ? marks.get(feed) : undefined
  return mark === undefined ? undefined : String(mark)
}

// The lists whose newest answer was unfinished. Kept beside the query rather than read
// off its data, which react-query replaces with the previous object when they are equal.
const unfinished = new WeakSet<Query>()

/** Wraps a mark-driven list's read to note whether its answer was finished. */
export function watchUnfinished<T>(read: (context: ReadContext) => Promise<T>): (context: ReadContext) => Promise<T> {
  return async context => {
    const page = await read(context)
    const query = context.client.getQueryCache().get(hashKey(context.queryKey))
    if (query) unfinished[isUnfinishedPage(page) ? 'add' : 'delete'](query)
    return page
  }
}

/** The `refetchInterval` of a mark-driven list. */
export function unfinishedInterval(query: Pick<Query, 'state'>): number | false {
  return unfinished.has(query as Query) ? UNFINISHED_RECHECK_MS : false
}

export interface MarkFollower { see(mark: number): void; stop(): void }

/** Follows one feed's mark, refetching its lists when it moves. */
export function followMark(client: QueryClient, feed: string): MarkFollower {
  return {
    see(mark) {
      if (marks.get(feed) === mark) return
      marks.set(feed, mark)
      void invalidateMarkFeed(client, feed)
    },
    stop() { marks.delete(feed) },
  }
}

/** Keeps the scope's mark-driven lists current with its mark while the page is open. */
export function useActivityMarkRefresh(feed: string | null, mark: number | null | undefined): void {
  const client = useQueryClient()
  const follower = useRef<MarkFollower | null>(null)
  // Layout effects, so the mark is known before the lists mounted with the page send their
  // first read: it then carries the mark, and learning it costs no second read.
  useLayoutEffect(() => {
    if (!feed) return
    const f = follower.current = followMark(client, feed)
    return () => { f.stop(); follower.current = null }
  }, [client, feed])
  useLayoutEffect(() => {
    if (typeof mark === 'number') follower.current?.see(mark)
  }, [client, feed, mark])
}

/**
 * Refetches (the active ones of) a feed's mark-driven lists. A busy scope's mark can move
 * faster than its list is read, so a running read is left to finish (pushRefetch.ts).
 */
export function invalidateMarkFeed(client: QueryClient, feed: string): Promise<void> {
  return refetchBeside(client, { predicate: q => (q.meta as { markFeed?: string } | undefined)?.markFeed === feed })
}

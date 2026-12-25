import { useEffect, useRef } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { liveHead } from '../live'

// The account and tag detail payloads carry `activityMark`: the newest block any of
// the scope's activity sources holds a row for — the watermark the api keys the
// scope's activity pages by (getAddressActivityMark). The payload is already polled
// (every 15 s and on a pushed price generation), so the newest page of the open
// Activity, Extrinsics or Events list is read again when the mark moves, instead of
// every block: a quiet account's open tab costs no request at all.
//
// One read per move is not enough. It can be answered with a page built before the
// move: by the browser or the edge cache, both keyed on the URL, or by the api, which
// holds an extrinsic or event page for 8 s and an activity page for a minute and may
// build it from the snapshot before the act while the new one loads. The mark then
// stands still and nothing asks again. So the reads carry the mark in their URL (`m=`,
// markStamp), which passes the URL caches, and each move is followed by a second and a
// third read placed just past the api's two holds. After those the list is quiet until
// the next move.
export const MARK_RECHECK_MS: readonly number[] = [10_000, 65_000]
// How far behind the head the first mark a page sees may lie and still be followed
// like a move: the page's own first read may have been answered from before it. Older
// marks are past every hold above, so opening a quiet account adds no request.
export const MARK_YOUNG_BLOCKS = 20

/** The mark feed of a scope, the `meta.markFeed` its lists' newest pages carry. */
export function markFeedOf(scope: { kind: 'account'; address: string } | { kind: 'tag'; tagId: string }): string {
  return scope.kind === 'account' ? `account:${scope.address}` : `tag:${scope.tagId}`
}

// The `m=` value of each followed feed: its mark, then `.1` and `.2` for the reads
// after it. Three values per mark at most, the same for every reader, so the edge
// cache holds that many pages per list and mark and shares them between readers.
const stamps = new Map<string, string>()

/** The `m=` a feed's newest pages are read with; undefined before a mark is known. */
export function markStamp(feed: string | undefined): string | undefined {
  return feed ? stamps.get(feed) : undefined
}

export interface MarkFollower { see(mark: number): void; stop(): void }

/** Follows one feed's mark, refetching its lists as described above. */
export function followMark(client: QueryClient, feed: string, head: () => number = liveHead): MarkFollower {
  let last: number | null = null
  let timers: ReturnType<typeof setTimeout>[] = []
  const clear = () => { timers.forEach(clearTimeout); timers = [] }
  return {
    see(mark) {
      if (mark === last) return
      const first = last === null
      last = mark
      clear()
      stamps.set(feed, String(mark))
      const at = head()
      if (first && at > 0 && at - mark > MARK_YOUNG_BLOCKS) return
      void invalidateMarkFeed(client, feed)
      timers = MARK_RECHECK_MS.map((ms, i) => setTimeout(() => {
        stamps.set(feed, `${mark}.${i + 1}`)
        // A read still running is left to finish: it is newer than what is shown.
        void invalidateMarkFeed(client, feed, false)
      }, ms))
    },
    stop() {
      clear()
      stamps.delete(feed)
    },
  }
}

/** Keeps the scope's mark-driven lists current with its mark while the page is open. */
export function useActivityMarkRefresh(feed: string | null, mark: number | null | undefined): void {
  const client = useQueryClient()
  const follower = useRef<MarkFollower | null>(null)
  useEffect(() => {
    if (!feed) return
    const f = follower.current = followMark(client, feed)
    return () => { f.stop(); follower.current = null }
  }, [client, feed])
  useEffect(() => {
    if (typeof mark === 'number') follower.current?.see(mark)
  }, [client, feed, mark])
}

/** Refetches (the active ones of) a feed's mark-driven lists. */
export function invalidateMarkFeed(client: QueryClient, feed: string, cancelRefetch = true): Promise<void> {
  return client.invalidateQueries({ predicate: q => (q.meta as { markFeed?: string } | undefined)?.markFeed === feed }, { cancelRefetch })
}

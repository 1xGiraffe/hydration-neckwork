import { useEffect, useRef } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'

// The account and tag detail payloads carry `activityMark`: the newest block any of
// the scope's activity sources holds a row for — the watermark the api keys the
// scope's activity pages by (getAddressActivityMark). The payload is already polled
// (every 15 s and on a pushed price generation), so the newest page of the open
// Activity, Extrinsics or Events list is read again exactly when the mark moves,
// instead of every block: a quiet account's open tab costs no request at all.

/** The mark feed of a scope, the `meta.markFeed` its lists' newest pages carry. */
export function markFeedOf(scope: { kind: 'account'; address: string } | { kind: 'tag'; tagId: string }): string {
  return scope.kind === 'account' ? `account:${scope.address}` : `tag:${scope.tagId}`
}

/**
 * Refetches the scope's mark-driven lists when its mark moves; nothing when it
 * stands still, and nothing on the first mark seen (the lists were just read).
 */
export function useActivityMarkRefresh(feed: string | null, mark: number | null | undefined): void {
  const client = useQueryClient()
  const last = useRef<SeenMark | null>(null)
  useEffect(() => {
    if (!feed || typeof mark !== 'number') return
    const prev = last.current
    last.current = { feed, mark }
    if (markMoved(prev, feed, mark)) void invalidateMarkFeed(client, feed)
  }, [client, feed, mark])
}

export interface SeenMark { feed: string; mark: number }

/** Whether a mark seen for `feed` moved since the one seen before it (same feed). */
export function markMoved(prev: SeenMark | null, feed: string, mark: number): boolean {
  return !!prev && prev.feed === feed && prev.mark !== mark
}

/** Refetches (the active ones of) a feed's mark-driven lists. */
export function invalidateMarkFeed(client: QueryClient, feed: string): Promise<void> {
  return client.invalidateQueries({ predicate: q => (q.meta as { markFeed?: string } | undefined)?.markFeed === feed })
}

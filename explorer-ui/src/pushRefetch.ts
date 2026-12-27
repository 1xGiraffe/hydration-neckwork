import { hashKey, type InvalidateQueryFilters, type QueryClient, type QueryFunctionContext } from '@tanstack/react-query'

// A pushed head refetches the live feeds, and pushes arrive every second or two. Where
// a read takes longer than that, replacing the running read on each push (react-query's
// own refetch) means no read ever lands and the feed stands still until the network or
// the chain slows down. The list of a busy account, read when its activity mark moves
// (useActivityMark.ts), has the same problem with a slow read.
//
// So a push starts the newest read beside the one that is running, and the running one
// is left to finish and shown when it lands, unless something newer landed first. At
// most two reads run per feed: while an earlier one is still being left to finish, the
// next push replaces the newer of the two. The feed therefore moves at least once per
// read time, and still ends on the newest head.
//
// A read stopped for any other reason (the page closed, a filter changed) stops both.

/** What a wrapped read is given of react-query's own context. */
export type ReadContext = Pick<QueryFunctionContext, 'client' | 'queryKey' | 'signal'>

interface Read { seq: number; stop: AbortController }
interface Feed { seq: number; landed: number; running: number; left: Read | null }
const feeds = new WeakMap<QueryClient, Map<string, Feed>>()
/** The reads (by the signal they were given) that still hold their request back. */
export const unsentReads = new WeakSet<AbortSignal>()
// Set while refetchBeside runs: react-query aborts the read it replaces synchronously.
let pushing = false

function feedsOf(client: QueryClient): Map<string, Feed> {
  let byKey = feeds.get(client)
  if (!byKey) feeds.set(client, byKey = new Map())
  return byKey
}

/** Wraps a pushed feed's queryFn so that refetchBeside can leave its running read to finish. */
export function pushed<T>(read: (context: ReadContext) => Promise<T>): (context: QueryFunctionContext) => Promise<T> {
  return async ({ client, queryKey, signal }) => {
    const byKey = feedsOf(client)
    const hash = hashKey(queryKey)
    const feed: Feed = byKey.get(hash) ?? { seq: 0, landed: 0, running: 0, left: null }
    byKey.set(hash, feed)
    feed.running++
    const own: Read = { seq: ++feed.seq, stop: new AbortController() }
    let replaced = false
    const onAbort = () => {
      // One that was not sent yet has nothing to finish: the newer read asks the same.
      if (pushing && !feed.left && !unsentReads.has(own.stop.signal)) {
        replaced = true
        feed.left = own
        return
      }
      own.stop.abort(signal.reason)
      if (!pushing) feed.left?.stop.abort(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      const data = await read({ client, queryKey, signal: own.stop.signal })
      if (!own.stop.signal.aborted && own.seq > feed.landed) {
        feed.landed = own.seq
        // The answer react-query no longer waits for; the newer read keeps running.
        if (replaced) client.setQueryData(queryKey, data)
        // Anything left behind is older than this.
        else feed.left?.stop.abort()
      }
      return data
    } finally {
      signal.removeEventListener('abort', onAbort)
      if (feed.left === own) feed.left = null
      if (--feed.running === 0) byKey.delete(hash)
    }
  }
}

/** Refetches the mounted queries a filter names, leaving the running read of a `pushed` one to finish. */
export function refetchBeside(client: QueryClient, filters: InvalidateQueryFilters): Promise<void> {
  pushing = true
  try {
    return client.invalidateQueries(filters)
  } finally {
    pushing = false
  }
}

/** Refetches the mounted feeds under each key prefix for a pushed head. */
export function pushRefetch(client: QueryClient, keys: readonly string[]): void {
  for (const key of keys) void refetchBeside(client, { queryKey: [key], refetchType: 'active' })
}

import { hashKey, type QueryClient, type QueryFunctionContext } from '@tanstack/react-query'

// A pushed head refetches the live feeds, and pushes arrive every second or two. Where
// a read takes longer than that, replacing the running read on each push (react-query's
// own refetch) means no read ever lands and the feed stands still until the network or
// the chain slows down.
//
// So a push starts the newest read beside the one that is running, and the running one
// is left to finish and shown when it lands, unless something newer landed first. At
// most two reads run per feed: while an earlier one is still being left to finish, the
// next push replaces the newer of the two. The feed therefore moves at least once per
// read time, and still ends on the newest head.
//
// A read stopped for any other reason (the page closed, a filter changed) stops both.

interface Read { seq: number; stop: AbortController }
interface Feed { seq: number; landed: number; running: number; left: Read | null }
const feeds = new WeakMap<QueryClient, Map<string, Feed>>()
// Set while pushRefetch runs: react-query aborts the read it replaces synchronously.
let pushing = false

function feedsOf(client: QueryClient): Map<string, Feed> {
  let byKey = feeds.get(client)
  if (!byKey) feeds.set(client, byKey = new Map())
  return byKey
}

/** Wraps a pushed feed's queryFn so that pushRefetch can leave its running read to finish. */
export function pushed<T>(read: (context: { signal: AbortSignal }) => Promise<T>): (context: QueryFunctionContext) => Promise<T> {
  return async ({ client, queryKey, signal }) => {
    const byKey = feedsOf(client)
    const hash = hashKey(queryKey)
    const feed: Feed = byKey.get(hash) ?? { seq: 0, landed: 0, running: 0, left: null }
    byKey.set(hash, feed)
    feed.running++
    const own: Read = { seq: ++feed.seq, stop: new AbortController() }
    let replaced = false
    const onAbort = () => {
      if (pushing && !feed.left) {
        replaced = true
        feed.left = own
        return
      }
      own.stop.abort(signal.reason)
      if (!pushing) feed.left?.stop.abort(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      const data = await read({ signal: own.stop.signal })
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

/** Refetches the mounted feeds under each key prefix for a pushed head. */
export function pushRefetch(client: QueryClient, keys: readonly string[]): void {
  pushing = true
  try {
    for (const key of keys) void client.invalidateQueries({ queryKey: [key], refetchType: 'active' })
  } finally {
    pushing = false
  }
}

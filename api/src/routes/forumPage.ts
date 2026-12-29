import type { FastifyReply } from 'fastify'

// What every route over the governance and forum snapshots shares: the cache rule, the
// page parameters and the answer while a snapshot loads.

// Forum reads answer `public, max-age=0, s-maxage=2`: inside the explorer's /api/
// micro-cache for at most two seconds, never in a browser — a reader's own write is
// visible on its next read (the write returns the new `generation`, and a `?g=` on the
// re-read is a key the micro-cache has not seen).
export const FORUM_CACHE = 'public, max-age=0, s-maxage=2'
export const MAX_LIMIT = 100

export function pageParams(q: Record<string, unknown>, defLimit = 25): { offset: number; limit: number } | null {
  const offset = q.cursor == null || q.cursor === '' ? 0 : Number(q.cursor)
  const limit = q.limit == null || q.limit === '' ? defLimit : Number(q.limit)
  if (!Number.isInteger(offset) || offset < 0 || offset > 1_000_000) return null
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) return null
  return { offset, limit }
}

// A route that answers from a background snapshot answers 503 until that snapshot
// has loaded — an empty answer would read as real ("no votes", "no discussions").
// Both load before listen; this covers a boot whose load failed until its refresh
// succeeds.
export function notReady(reply: FastifyReply, what: 'conviction-state' | 'forum'): FastifyReply {
  return reply.status(503).header('cache-control', 'no-store').header('retry-after', '10')
    .send({ error: what === 'forum' ? 'The forum store is still loading' : 'Governance vote state is still loading', reason: 'not-ready', snapshot: what })
}

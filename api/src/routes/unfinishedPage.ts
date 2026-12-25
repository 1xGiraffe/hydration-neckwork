import type { FastifyReply } from 'fastify'

/** Marks a list page that may lack a row of a moment ago: the reader asks again shortly. */
export const UNFINISHED_PAGE_HEADER = 'x-page-unfinished'

/**
 * The same for a response shared caches may hold. They keep it for a second rather than not
 * at all: the edge answers identical requests that wait on one read from its cache only.
 */
export function markUnfinishedShared(reply: FastifyReply): void {
  reply.header(UNFINISHED_PAGE_HEADER, '1').header('cache-control', 'public, max-age=1')
}

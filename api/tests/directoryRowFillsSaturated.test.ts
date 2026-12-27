import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { createBackgroundLane, deferRowFill, inDirectoryRebuildLane } from '../src/services/explorerService.ts'
import { withLogComment } from '../src/db/client.ts'
import { createLimiter, currentRequestLimiter, inQueryLane, registerRouteLogComment } from '../src/db/admission.ts'

const explorerService = readFileSync(new URL('../src/services/explorerService.ts', import.meta.url), 'utf8')

// A cold /accounts page defers its rows' sparklines and exact top assets to a
// bounded background lane. When that lane's queue is full, a refused fill used to
// be dropped: a build whose every fill was refused deferred nothing, so it read as
// complete and was persisted with the approximations in place of the real values.
describe('a saturated directory fill lane', () => {
  it('keeps a refused fill deferred until the queue drains, so the page stays partial', async () => {
    const lane = createBackgroundLane(1, 1)
    const gates: (() => void)[] = []
    const slow = () => new Promise<void>(resolve => { gates.push(resolve) })

    const deferred: Promise<void>[] = []
    deferRowFill(lane, deferred, 'a', slow)   // runs
    deferRowFill(lane, deferred, 'b', slow)   // queued (queue now full)
    deferRowFill(lane, deferred, 'c', slow)   // refused: queue full
    deferRowFill(lane, deferred, 'd', slow)   // refused
    // Every offer is tracked — none is silently dropped — so the build is partial.
    expect(deferred).toHaveLength(4)
    expect(lane.stats()).toEqual({ running: 1, queued: 1 })

    let settled = false
    void Promise.allSettled(deferred).then(() => { settled = true })
    await new Promise(r => setTimeout(r, 0))
    expect(settled).toBe(false)

    gates.shift()!()          // 'a' finishes, 'b' leaves the queue: drained
    await new Promise(r => setTimeout(r, 0))
    expect(lane.stats()).toEqual({ running: 1, queued: 0 })
    gates.shift()!()          // 'b' finishes
    await new Promise(r => setTimeout(r, 0))
    expect(settled).toBe(true)
  })

  // A fill belongs to no request: it is named by the lane's tag in the query log, never
  // by the route of the request whose offer pumped it, and takes no request slot.
  it('runs each fill as background work named by the lane', async () => {
    const lane = createBackgroundLane(2, 4, 'accounts:row-fill')
    const seen: Array<string | undefined> = []
    const fill = async () => { seen.push((withLogComment({ query: 'SELECT 1', clickhouse_settings: {} }).clickhouse_settings as { log_comment?: string }).log_comment) }
    const hooks: Array<(req: unknown, reply: unknown, done: () => void) => void> = []
    registerRouteLogComment({ addHook: (_: string, h: (req: unknown, reply: unknown, done: () => void) => void) => { hooks.push(h) } } as never, 'api')
    await new Promise<void>(resolve => hooks[0]({ method: 'GET', routeOptions: { url: '/explorer/accounts' } }, {}, () => {
      void inQueryLane(createLimiter(1, 1_000, 1), () => lane.offer('a', fill)!.then(resolve))
    }))
    expect(seen).toEqual(['accounts:row-fill'])
  })

  // The rebuild that follows a partial page outlives its request by minutes when fills
  // were refused: it takes neither the readers' slots nor the route's name.
  it('rebuilds a partial page on a lane of its own', async () => {
    const readers = createLimiter(1, 1_000, 1)
    const hooks: Array<(req: unknown, reply: unknown, done: () => void) => void> = []
    registerRouteLogComment({ addHook: (_: string, h: (req: unknown, reply: unknown, done: () => void) => void) => { hooks.push(h) } } as never, 'api')
    const seen = await new Promise<unknown>(resolve => hooks[0]({ method: 'GET', routeOptions: { url: '/explorer/accounts' } }, {}, () => {
      inQueryLane(readers, () => resolve(inDirectoryRebuildLane(() => ({
        lane: currentRequestLimiter(),
        comment: withLogComment({ query: 'SELECT 1', clickhouse_settings: {} }).clickhouse_settings as { log_comment?: string },
      }))))
    })) as { lane?: unknown; comment: { log_comment?: string } }
    expect(seen.lane).toBeDefined()
    expect(seen.lane).not.toBe(readers)
    expect(seen.comment.log_comment).toBe('accounts:page-rebuild')
    expect(explorerService).toMatch(/Promise\.allSettled\(deferred\)\.then\(\(\) => inDirectoryRebuildLane\(\(\) =>\s+cacheRefresh\(pageKey/)
  })

  it('resolves drained() at once when nothing is queued', async () => {
    const lane = createBackgroundLane(2, 4)
    await expect(lane.drained()).resolves.toBeUndefined()
  })

  it('persists a page only when nothing was deferred', () => {
    const at = explorerService.indexOf('async function accountsPage(')
    const body = explorerService.slice(at, explorerService.indexOf('\n}\n', at))
    const partial = body.indexOf('if (deferred?.length) {')
    const persist = body.indexOf('await persistAccountDirectorySnapshot(snapshotKey, page, stageAt)')
    expect(partial).toBeGreaterThan(-1)
    expect(persist).toBeGreaterThan(partial)
    expect(body.slice(partial, persist)).toContain('return page')
    // Both deferral sites go through deferRowFill; nothing offers to the lane directly.
    expect(explorerService.match(/directoryRowFills\.offer\(/g)).toBeNull()
    expect(explorerService.match(/deferRowFill\(directoryRowFills, deferred,/g)).toHaveLength(2)
  })
})

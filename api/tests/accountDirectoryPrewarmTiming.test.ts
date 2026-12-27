import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'

// The prewarm ranks by the account values two refreshes publish on the same interval.
// It must start from the generation of its own cycle, and a page it stores must be dated
// by its reads: one read before a generation landed is not current for it.
describe('the directory prewarm and the values it ranks', () => {
  beforeEach(() => { vi.resetModules() })
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

  const key = `0x${'1'.padStart(64, '0')}`
  const setup = async (onRanking: () => void = () => {}) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const state = { hold: false, queries: [] as string[], stored: [] as { computed_at: string }[] }
    const client = {
      query: async ({ query }: { query: string }) => {
        // The refresh reads before the prewarm asks for anything.
        if (state.hold) { await held; throw new Error('the refresh fails') }
        state.queries.push(query)
        if (query.includes('-- explorer:accounts-rank')) onRanking()
        const rows = query.includes('-- explorer:accounts-rank-sorts')
          ? [{ gkeys: [key], ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`at${i}`, [1]])) }] : []
        return { json: async () => rows, text: async () => '' }
      },
      insert: async ({ table, values }: { table: string; values: { computed_at: string }[] }) => {
        if (table.endsWith('account_directory_snapshots')) state.stored.push(...values)
      },
      command: async () => {}, close: async () => {},
    } as unknown as ClickHouseClient
    const service = await import('../src/services/explorerService.ts')
    service.initExplorerService(client)
    return { service, state, release }
  }
  const ranked = (queries: string[]): boolean => queries.some(q => q.includes('-- explorer:accounts-rank'))

  it('starts once the value refresh in flight has settled, a failed one included', async () => {
    const { service, state, release } = await setup()
    state.hold = true
    const refresh = service.refreshMoneyMarketAccountValues().catch(() => 'failed')
    await new Promise(resolve => setTimeout(resolve, 5))
    state.hold = false
    service.startAccountsPrewarm()
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(ranked(state.queries)).toBe(false)
    release()
    expect(await refresh).toBe('failed')
    await vi.waitFor(() => expect(ranked(state.queries)).toBe(true))
    service.stopExplorerBackgroundTasks()
  })

  it('does not wait without end for a refresh that hangs', async () => {
    vi.useFakeTimers()
    const { service, state } = await setup()
    state.hold = true
    void service.refreshMoneyMarketAccountValues().catch(() => {})
    await vi.advanceTimersByTimeAsync(5)
    state.hold = false
    service.startAccountsPrewarm()
    await vi.advanceTimersByTimeAsync(29_000)
    expect(ranked(state.queries)).toBe(false)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(ranked(state.queries)).toBe(true)
    service.stopExplorerBackgroundTasks()
  })

  it('dates a stored page by when its build began to read', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-01-01T00:00:00Z') })
    const { service, state } = await setup(() => vi.setSystemTime(Date.parse('2026-01-01T00:00:20Z')))
    service.startAccountsPrewarm()
    await vi.waitFor(() => expect(state.stored).toHaveLength(service.prewarmedAccountBlocks().length))
    service.stopExplorerBackgroundTasks()
    expect(new Set(state.stored.map(row => row.computed_at))).toEqual(new Set(['2026-01-01 00:00:00']))
  })
})

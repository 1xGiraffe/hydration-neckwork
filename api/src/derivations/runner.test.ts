import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClickHouseClient } from '../db/client.ts'
import { DEFAULT_POLL_SECONDS, JOBS, LIVE_POLL_MS, LiveSchedule, oneStatementAtATime, parsePollSeconds, runCycle, runLanes, type DerivationJob } from './runner.ts'
import { closedTo, liveMarks } from './liveSources.ts'

// A fake client only needs `close()` — the fake jobs below never touch the
// client argument, so no other ClickHouseClient method is exercised.
function makeFakeClient() {
  const close = vi.fn(async () => {})
  const asClient = { close } as unknown as ClickHouseClient
  return { close, asClient }
}

describe('runCycle', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('isolates job failures: one job throwing does not stop the others from running', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})

    const runB = vi.fn(async () => ({ model: 'b', rows: 5 }))
    const runC = vi.fn(async () => ({ model: 'c', rows: 7 }))
    const jobs: DerivationJob[] = [
      { model: 'a', run: vi.fn(async () => { throw new Error('boom') }) },
      { model: 'b', run: runB },
      { model: 'c', run: runC },
    ]
    const { asClient } = makeFakeClient()

    await runCycle({ jobs, loadAssets: vi.fn(async () => {}), makeClient: () => asClient })

    expect(runB).toHaveBeenCalledTimes(1)
    expect(runC).toHaveBeenCalledTimes(1)
  })

  it('closes the client after the cycle, even when a job throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})

    const jobs: DerivationJob[] = [
      { model: 'a', run: vi.fn(async () => { throw new Error('boom') }) },
    ]
    const { close, asClient } = makeFakeClient()

    await runCycle({ jobs, loadAssets: vi.fn(async () => {}), makeClient: () => asClient })

    expect(close).toHaveBeenCalledTimes(1)
  })

  it('still closes the client when the asset-registry load itself throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})

    const run = vi.fn(async () => ({ model: 'a', rows: 1 }))
    const jobs: DerivationJob[] = [{ model: 'a', run }]
    const { close, asClient } = makeFakeClient()

    await runCycle({
      jobs,
      loadAssets: vi.fn(async () => { throw new Error('registry down') }),
      makeClient: () => asClient,
    })

    expect(run).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('skips needsAssets jobs when the registry load fails, but runs the rest', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    // A registry-dependent job must not run against a failed/stale registry —
    // it would bake wrong valuations into partitions nothing re-marks stale.
    const runAtv = vi.fn(async () => ({ model: 'atv', rows: 1 }))
    const runOther = vi.fn(async () => ({ model: 'other', rows: 2 }))
    const jobs: DerivationJob[] = [
      { model: 'atv', run: runAtv, needsAssets: true },
      { model: 'other', run: runOther },
    ]
    const { asClient } = makeFakeClient()

    await runCycle({
      jobs,
      loadAssets: vi.fn(async () => { throw new Error('registry down') }),
      makeClient: () => asClient,
    })

    expect(runAtv).not.toHaveBeenCalled()
    expect(runOther).toHaveBeenCalledTimes(1)
    const summary = log.mock.calls.map(c => String(c[0])).find(l => l.includes('cycle complete'))
    expect(summary).toContain('atv=SKIPPED')
    expect(summary).toContain('other=2')
  })

  it('runs needsAssets jobs normally when the registry load succeeds', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})

    const runAtv = vi.fn(async () => ({ model: 'atv', rows: 3 }))
    const jobs: DerivationJob[] = [{ model: 'atv', run: runAtv, needsAssets: true }]
    const { asClient } = makeFakeClient()

    await runCycle({ jobs, loadAssets: vi.fn(async () => {}), makeClient: () => asClient })

    expect(runAtv).toHaveBeenCalledTimes(1)
  })
})

describe('parsePollSeconds', () => {
  it('defaults to a 120 s pause between cycles', () => {
    expect(DEFAULT_POLL_SECONDS).toBe(120)
  })

  it('falls back to the default for unset, empty, or malformed values', () => {
    expect(parsePollSeconds(undefined)).toBe(DEFAULT_POLL_SECONDS)
    expect(parsePollSeconds('')).toBe(DEFAULT_POLL_SECONDS)
    expect(parsePollSeconds('   ')).toBe(DEFAULT_POLL_SECONDS)
    expect(parsePollSeconds('not-a-number')).toBe(DEFAULT_POLL_SECONDS)
    expect(parsePollSeconds('NaN')).toBe(DEFAULT_POLL_SECONDS)
    expect(parsePollSeconds('Infinity')).toBe(DEFAULT_POLL_SECONDS)
    expect(parsePollSeconds('-5')).toBe(DEFAULT_POLL_SECONDS)
    expect(parsePollSeconds('0')).toBe(DEFAULT_POLL_SECONDS)
  })

  it('uses the parsed value for well-formed positive input', () => {
    expect(parsePollSeconds('120')).toBe(120)
    expect(parsePollSeconds('  45 ')).toBe(45)
  })
})

describe('runLanes', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  const cursor = { block: 0, time: 0 }
  /** Both lanes on fake time; `mark` is the live job's input. */
  function lanes(jobs: DerivationJob[], over: { loadAssets?: () => Promise<void>; pollMs?: number } = {}) {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const state = { mark: 'a', stop: false, readFails: false, closedTo: '2026-12-25 12:00:00' as string | undefined }
    const done = runLanes({
      jobs, pollMs: over.pollMs ?? 120_000,
      loadAssets: over.loadAssets ?? (async () => {}),
      makeClient: () => makeFakeClient().asClient,
      readCursor: async () => cursor,
      readSources: async () => {
        if (state.readFails) throw new Error('down')
        return { marks: new Map(jobs.filter(j => j.lane === 'live').map(j => [j.model, state.mark])), next: cursor, closedTo: state.closedTo }
      },
      stopped: () => state.stop,
    })
    const lines = () => log.mock.calls.map(c => String(c[0])).filter(l => l.includes('cycle complete:'))
    return { state, done, lines }
  }

  it('runs a live job as soon as its input moves, while a heavy job is still busy', async () => {
    const live = vi.fn(async () => ({ model: 'live', rows: 1 }))
    let finish: () => void = () => {}
    const heavy = vi.fn(() => new Promise<{ model: string; rows: number }>(resolve => { finish = () => resolve({ model: 'heavy', rows: 9 }) }))
    const { state, done, lines } = lanes([{ model: 'live', run: live, lane: 'live' }, { model: 'heavy', run: heavy }])
    await vi.advanceTimersByTimeAsync(0)
    expect(live).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MS * 3)
    expect(live).toHaveBeenCalledTimes(1)
    state.mark = 'b'
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MS)
    expect(live).toHaveBeenCalledTimes(2)
    // The health signal names every job, so it waits for the heavy lane's first cycle.
    expect(lines()).toEqual([])
    finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(lines()).toEqual(['[derivations] cycle complete: live=2 heavy=9'])
    state.stop = true
    await vi.advanceTimersByTimeAsync(240_000)
    await done
  })

  it('checks every live job in full at least every poll interval, its sources readable or not', async () => {
    const at: number[] = []
    const live = vi.fn(async () => { at.push(Date.now()); return { model: 'live', rows: 0 } })
    const { state, done } = lanes([{ model: 'live', run: live, lane: 'live' }])
    await vi.advanceTimersByTimeAsync(300_000)
    state.readFails = true
    await vi.advanceTimersByTimeAsync(600_000)
    for (let i = 1; i < at.length; i++) expect(at[i] - at[i - 1]).toBeLessThanOrEqual(120_000)
    expect(at.length).toBeGreaterThanOrEqual(8)
    state.stop = true
    await vi.advanceTimersByTimeAsync(240_000)
    await done
  })

  it('starts a heavy cycle when an hour closes, after the live jobs that hour moved, and pauses in full otherwise', async () => {
    const at: number[] = []
    const order: string[] = []
    let slow = 0
    const live = async () => { order.push('live'); return { model: 'live', rows: 0 } }
    const heavy = async () => { at.push(Date.now()); order.push('heavy'); await new Promise(r => setTimeout(r, slow)); return { model: 'heavy', rows: 0 } }
    const { state, done } = lanes([{ model: 'live', run: live, lane: 'live' }, { model: 'heavy', run: heavy }])
    const t0 = Date.now()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(at).toHaveLength(1)
    // An unreadable or still landing hour is not a closed one.
    state.closedTo = undefined
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MS)
    expect(at).toHaveLength(1)
    order.length = 0
    state.closedTo = '2026-12-25 13:00:00'
    state.mark = 'b'
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MS)
    expect(order).toEqual(['live', 'heavy'])
    expect(at[1] - t0).toBeLessThanOrEqual(30_000 + 2 * LIVE_POLL_MS)
    // The same hour does not wake it again: the next cycle is a whole pause away.
    slow = 20_000
    await vi.advanceTimersByTimeAsync(119_000)
    expect(at).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(at).toHaveLength(3)
    // Closing while a cycle runs, it is folded by the one right after.
    state.closedTo = '2026-12-25 14:00:00'
    await vi.advanceTimersByTimeAsync(20_000)
    expect(at).toHaveLength(4)
    expect(at[3] - at[2]).toBeLessThan(21_000)
    await vi.advanceTimersByTimeAsync(130_000)
    expect(at).toHaveLength(4)
    state.stop = true
    await vi.advanceTimersByTimeAsync(240_000)
    await done
  })

  it('never reloads the registry under a live job', async () => {
    let running = false
    let overlaps = 0
    let loads = 0
    const live = async () => {
      running = true
      await new Promise(r => setTimeout(r, 7_000))
      running = false
      return { model: 'live', rows: 0 }
    }
    const { state, done } = lanes([{ model: 'live', run: live, lane: 'live' }], {
      pollMs: 20_000,
      loadAssets: async () => { loads++; if (running) overlaps++; await new Promise(r => setTimeout(r, 500)); if (running) overlaps++ },
    })
    await vi.advanceTimersByTimeAsync(400_000)
    expect(loads).toBeGreaterThan(5)
    expect(overlaps).toBe(0)
    state.stop = true
    await vi.advanceTimersByTimeAsync(100_000)
    await done
  })

  it('skips a valued live job that waited for a reload which then failed', async () => {
    let loads = 0
    let down = false
    const ranWhileDown: string[] = []
    // Slow enough that reloads land between the lane's own jobs.
    const job = (model: string): DerivationJob => ({
      model, lane: 'live', needsAssets: true,
      run: async () => {
        if (down) ranWhileDown.push(model)
        await new Promise(resolve => setTimeout(resolve, 7_000))
        return { model, rows: 0 }
      },
    })
    const { state, done, lines } = lanes([job('v1'), job('v2'), job('v3')], {
      pollMs: 13_000,
      loadAssets: async () => {
        await new Promise(resolve => setTimeout(resolve, 500))
        if (++loads > 1) { down = true; throw new Error('registry down') }
      },
    })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(down).toBe(true)
    expect(ranWhileDown).toEqual([])
    expect(lines().at(-1)).toContain('v1=SKIPPED v2=SKIPPED v3=SKIPPED')
    state.stop = true
    await vi.advanceTimersByTimeAsync(120_000)
    await done
  })

  it('keeps a failure in the first line however often the job ran after it, and skips valued jobs in both lanes on a failed registry', async () => {
    let calls = 0
    const live = async () => { if (++calls === 1) throw new Error('boom'); return { model: 'live', rows: 1 } }
    let finish: () => void = () => {}
    const heavy = () => new Promise<{ model: string; rows: number }>(resolve => { finish = () => resolve({ model: 'heavy', rows: 1 }) })
    const valued = vi.fn(async () => ({ model: 'valued', rows: 1 }))
    const { state, done, lines } = lanes([
      { model: 'live', run: live, lane: 'live' }, { model: 'valued_live', run: valued, lane: 'live', needsAssets: true },
      { model: 'valued', run: valued, needsAssets: true }, { model: 'heavy', run: heavy },
    ], { loadAssets: async () => { throw new Error('registry down') } })
    await vi.advanceTimersByTimeAsync(0)
    state.mark = 'b'
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MS)
    expect(calls).toBe(2)
    finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(lines()).toEqual(['[derivations] cycle complete: live=FAILED valued_live=SKIPPED valued=SKIPPED heavy=1'])
    expect(valued).not.toHaveBeenCalled()
    state.stop = true
    await vi.advanceTimersByTimeAsync(240_000)
    finish()
    await vi.advanceTimersByTimeAsync(240_000)
    await done
  })
})

describe('LiveSchedule', () => {
  const job = (model: string): DerivationJob => ({ model, run: async () => ({ model, rows: 0 }), lane: 'live' })
  const names = (jobs: DerivationJob[]) => jobs.map(j => j.model)

  it('runs a job whose input cannot be computed yet only on a full check, and again once it can', () => {
    const s = new LiveSchedule([job('a'), job('b')], 120_000)
    expect(names(s.due(0, new Map([['a', '1']])))).toEqual(['a', 'b'])
    expect(names(s.due(5_000, new Map([['a', '1']])))).toEqual([])
    expect(names(s.due(10_000, new Map([['a', '1'], ['b', '1']])))).toEqual(['b'])
    expect(names(s.due(15_000, new Map([['a', '2'], ['b', '1']])))).toEqual(['a'])
    expect(names(s.due(115_000, new Map()))).toEqual(['a', 'b'])
  })

  it('rests as long as a slow pass took, but not into the next full check', () => {
    const s = new LiveSchedule([job('a')], 120_000)
    s.due(0, new Map())
    expect(s.rest(1_000, 1_000)).toBe(LIVE_POLL_MS)
    expect(s.rest(20_000, 20_000)).toBe(20_000)
    expect(s.rest(100_000, 100_000)).toBe(15_000)
    expect(s.rest(300_000, 300_000)).toBe(LIVE_POLL_MS)
  })
})

describe('liveMarks', () => {
  const row = {
    raw_head: 100, priced_head: 100, head_time: 1, trades_ingest: 't', trades_block: 99,
    v3_ingest: 'v', v3_rows: '1', v3_block: 98, hop_ingest: 'h', lp_ingest: 'l', lp_rows: '1', lp_block: 97,
    xcm_ingest: 'x', xcm_rows: '1', xcm_block: 96, shares_ingest: 's',
    legs_hour: '2026-12-25 12:00:00', raw_hour: '2026-12-25 12:00:00', raw_hour_block: 100, block_hour: '2026-12-25 11:00:00',
  }

  it('marks every job of the live lane', () => {
    expect([...liveMarks(row).keys()].sort()).toEqual(JOBS.filter(j => j.lane === 'live').map(j => j.model).sort())
  })

  it('marks nothing while a raw batch is landing, and no trade volume before its block is priced', () => {
    expect(liveMarks({ ...row, v3_block: 101 }).size).toBe(0)
    const unpriced = liveMarks({ ...row, priced_head: 98 })
    expect(unpriced.has('account_trade_volume')).toBe(false)
    expect(unpriced.has('uniswap_v3_legs')).toBe(true)
  })

  it('moves the valued folds with the older of the legs and the priced blocks', () => {
    expect(liveMarks(row).get('pool_volume_hourly')).toBe('2026-12-25 11:00:00')
    expect(liveMarks(row).get('pool_swap_hourly')).toBe('2026-12-25 12:00:00')
  })

  it('moves the hourly folds with the first raw block of an hour, once its batch has landed, not with its first swap', () => {
    const next = { ...row, raw_hour: '2026-12-25 13:00:00', block_hour: '2026-12-25 13:00:00' }
    expect(liveMarks(next).get('pool_swap_hourly')).toBe('2026-12-25 13:00:00')
    expect(liveMarks(next).get('pool_volume_hourly')).toBe('2026-12-25 13:00:00')
    const landing = liveMarks({ ...next, raw_hour_block: 101 })
    expect(landing.has('pool_swap_hourly')).toBe(false)
    expect(landing.has('pair_volume_5min')).toBe(false)
    expect(landing.has('account_trade_volume')).toBe(true)
  })
})

describe('closedTo', () => {
  const row = { raw_head: 100, raw_hour_block: 100, raw_hour: '2026-12-25 13:00:00', block_hour: '2026-12-25 13:00:00' }
  it('moves once raw and the priced blocks have both passed the hour and the batch has landed', () => {
    const now = Date.parse('2026-12-25T13:00:55Z')
    expect(closedTo(row, now)).toBe('2026-12-25 13:00:00')
    expect(closedTo({ ...row, block_hour: '2026-12-25 12:00:00' }, now)).toBe('2026-12-25 12:00:00')
    expect(closedTo({ ...row, raw_hour_block: 101 }, now)).toBeUndefined()
  })
  it('is unknown while the index is catching up', () => {
    expect(closedTo(row, Date.parse('2026-12-25T15:00:00Z'))).toBeUndefined()
  })
})

describe('oneStatementAtATime', () => {
  it('starts a statement only once the one before it is done, and carries on past a failed one', async () => {
    let active = 0
    let most = 0
    const fn = (fail: boolean) => async () => {
      most = Math.max(most, ++active)
      await new Promise(r => setTimeout(r, 1))
      active--
      if (fail) throw new Error('boom')
      return 'ok'
    }
    const client = oneStatementAtATime({ query: fn(false), command: fn(true), insert: fn(false) } as unknown as ClickHouseClient)
    const got = await Promise.allSettled([client.query({ query: '' }), client.command({ query: '' }), client.query({ query: '' }), client.insert({ table: '', values: [] })])
    expect(got.map(g => g.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'fulfilled'])
    expect(most).toBe(1)
  })
})

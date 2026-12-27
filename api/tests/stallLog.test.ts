import { afterEach, describe, expect, it, vi } from 'vitest'
vi.mock('node:perf_hooks', async importOriginal => ({
  ...await importOriginal<typeof import('node:perf_hooks')>(),
  monitorEventLoopDelay: () => ({ max: 400e6, percentile: () => 20e6, enable: () => {}, disable: () => {}, reset: () => {} }),
}))

import { createLimiter } from '../src/db/admission.ts'
import { startLoopDelayMonitor } from '../src/services/loopDelayMonitor.ts'
import { asJob, takeJobsAtWork } from '../src/services/runningJobs.ts'

describe('running jobs', () => {
  it('names a job while it runs and once after it ended, also when it failed', async () => {
    let finish!: () => void
    const job = asJob('claims', () => new Promise<void>(resolve => { finish = resolve }))
    expect(takeJobsAtWork()).toEqual(['claims'])
    expect(takeJobsAtWork()).toEqual(['claims'])
    finish()
    await job
    expect(takeJobsAtWork()).toEqual(['claims'])
    expect(takeJobsAtWork()).toEqual([])
    await expect(asJob('broken', async () => { throw new Error('no') })).rejects.toThrow('no')
    expect(takeJobsAtWork()).toEqual(['broken'])
  })
})

describe('the stall log', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

  it('names the jobs at work during the longest stall, not the ones around it', async () => {
    vi.useFakeTimers()
    let clock = 0
    vi.spyOn(performance, 'now').mockImplementation(() => clock)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const pass = async (ms: number) => { for (let t = 0; t < ms; t += 100) { clock += 100; await vi.advanceTimersByTimeAsync(100) } }
    const stop = startLoopDelayMonitor(createLimiter(1, 1, 1))
    try {
      await pass(1_000)
      const other = asJob('before', async () => { clock += 150 })
      await other
      await pass(1_000)
      await asJob('holder', async () => { clock += 400 })
      await pass(1_000)
      await asJob('after', async () => { clock += 150 })
      await pass(60_000)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(JSON.parse(String(warn.mock.calls[0][0]))).toMatchObject({ msg: 'event loop stalled', loopMaxMs: 400, jobs: ['holder'] })
    } finally { stop() }
  })
})

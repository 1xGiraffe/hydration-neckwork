import { afterEach, describe, expect, it, vi } from 'vitest'
import { runFirstReads } from '../src/services/firstReads.ts'
import { createLimiter, currentRequestLimiter, inQueryLane } from '../src/db/admission.ts'
import { ACTIVITY_FIRST_READS } from '../src/services/explorerService.ts'

afterEach(() => vi.restoreAllMocks())

describe('the first reads of a process', () => {
  it('run one after another, outside any request, past one that fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const log: string[] = []
    const read = (name: string, fails = false) => ({
      name,
      run: async () => {
        log.push(`${name} starts${currentRequestLimiter() ? ' in a request' : ''}`)
        await new Promise(resolve => setTimeout(resolve, 5))
        log.push(`${name} ends`)
        if (fails) throw new Error('refused')
      },
    })
    await inQueryLane(createLimiter(1, 1_000, 1), () => runFirstReads([read('a'), read('b', true), read('c')]))
    expect(log).toEqual(['a starts', 'a ends', 'b starts', 'b ends', 'c starts', 'c ends'])
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('are what an activity page would otherwise wait for', () => {
    expect(ACTIVITY_FIRST_READS.map(r => r.name)).toEqual(['trapped-arrivals', 'collective-votes', 'flash-minters'])
  })
})

import { describe, expect, it } from 'vitest'
import { concurrencyLimit } from '../../src/util/collections.ts'

describe('concurrencyLimit', () => {
  it('runs tasks in order, never more than the limit at once, and frees the slot of one that fails', async () => {
    const limit = concurrencyLimit(2)
    const started: number[] = []
    let running = 0
    let most = 0
    const results = await Promise.allSettled([0, 1, 2, 3, 4].map(n => limit(async () => {
      started.push(n)
      most = Math.max(most, ++running)
      await new Promise(resolve => setImmediate(resolve))
      running -= 1
      if (n === 1) throw new Error('refused')
      return n
    })))

    expect(started).toEqual([0, 1, 2, 3, 4])
    expect(most).toBe(2)
    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'fulfilled', 'fulfilled'])
  })
})

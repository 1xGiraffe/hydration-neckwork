import { describe, expect, it } from 'vitest'
import { sideBySide } from '../../src/util/collections.ts'

describe('sideBySide', () => {
  it('runs the lanes at once and throws the first lane\'s failure only when all have stopped', async () => {
    const log: string[] = []
    const lane = (name: string, turns: number, failure?: string) => async (): Promise<void> => {
      log.push(`${name} starts`)
      for (let turn = 0; turn < turns; turn++) await new Promise(resolve => setImmediate(resolve))
      log.push(`${name} stops`)
      if (failure != null) throw new Error(failure)
    }

    await expect(sideBySide(lane('a', 2, 'a failed'), lane('b', 1, 'b failed'), lane('c', 3))).rejects.toThrow('a failed')
    expect(log).toEqual(['a starts', 'b starts', 'c starts', 'b stops', 'a stops', 'c stops'])
    await expect(sideBySide(lane('a', 1), lane('b', 0))).resolves.toBeUndefined()
  })
})

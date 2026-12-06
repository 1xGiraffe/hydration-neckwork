// Runs tasks one at a time, in arrival order, with at most `maxWaiting` waiting
// behind the one that runs; a task offered beyond that is refused (null) rather
// than queued without bound.
export type SerialQueue = {
  // Tasks admitted and not finished: the running one plus those waiting.
  readonly size: number
  readonly full: boolean
  tryRun<T>(task: () => Promise<T>): Promise<T> | null
}

export function createSerialQueue(maxWaiting: number): SerialQueue {
  if (!Number.isInteger(maxWaiting) || maxWaiting < 0) throw new Error(`maxWaiting must be a non-negative integer, got ${maxWaiting}`)
  let tail: Promise<void> = Promise.resolve()
  let admitted = 0
  return {
    get size() { return admitted },
    get full() { return admitted >= maxWaiting + 1 },
    tryRun<T>(task: () => Promise<T>): Promise<T> | null {
      if (admitted >= maxWaiting + 1) return null
      admitted++
      const run = tail.then(task).finally(() => { admitted-- })
      // The chain never rejects, so a failed task does not skip the ones behind it.
      tail = run.then(() => undefined, () => undefined)
      return run
    },
  }
}

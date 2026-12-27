export function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size))
  return chunks
}

export async function forEachConcurrent<T>(items: T[], concurrency: number, handler: (item: T) => Promise<void>): Promise<void> {
  let nextIndex = 0
  const workerCount = Math.min(concurrency, items.length)
  async function worker(): Promise<void> {
    for (;;) {
      const index = nextIndex++
      if (index >= items.length) return
      await handler(items[index])
    }
  }
  await Promise.all(Array.from({ length: workerCount }, () => worker()))
}

/**
 * Runs the lanes at once and waits for all of them. A failure is thrown only once the other
 * lanes have stopped too, so nothing is still running when the caller handles it; of several
 * the first lane's is thrown.
 */
export async function sideBySide(...lanes: Array<() => Promise<void>>): Promise<void> {
  const settled = await Promise.allSettled(lanes.map(lane => lane()))
  const failed = settled.find(lane => lane.status === 'rejected')
  if (failed != null) throw failed.reason
}

/** Runs the tasks handed to it in order, at most `concurrency` at a time. */
export function concurrencyLimit(concurrency: number): <T>(task: () => Promise<T>) => Promise<T> {
  let running = 0
  const waiting: Array<() => void> = []
  return async task => {
    // A finishing task passes its slot straight to the next one, so `running` never dips.
    if (running >= concurrency) await new Promise<void>(resolve => { waiting.push(resolve) })
    else running += 1
    try {
      return await task()
    } finally {
      const next = waiting.shift()
      if (next) next()
      else running -= 1
    }
  }
}

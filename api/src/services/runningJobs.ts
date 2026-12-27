// The background jobs at work, by name, so the event-loop stall log can say what ran
// while the loop was held (loopDelayMonitor.ts). Names only: a job is named after what
// it refreshes, never after an account, a tag or a rule it works on.
const running = new Map<string, number>()
const endedSinceTaken = new Set<string>()

/** Runs `run` as a named background job. */
export async function asJob<T>(name: string, run: () => Promise<T>): Promise<T> {
  running.set(name, (running.get(name) ?? 0) + 1)
  try {
    return await run()
  } finally {
    const left = running.get(name)! - 1
    if (left) running.set(name, left)
    else running.delete(name)
    endedSinceTaken.add(name)
  }
}

/** The jobs running now or ended since the last call, in name order. */
export function takeJobsAtWork(): string[] {
  if (!running.size && !endedSinceTaken.size) return []
  const names = [...new Set([...running.keys(), ...endedSinceTaken])].sort()
  endedSinceTaken.clear()
  return names
}

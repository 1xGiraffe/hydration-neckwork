import { afterAll, beforeAll } from 'vitest'

/**
 * Runs every timer of at most `maxMs` on the next macrotask instead of after its
 * delay, for the rest of the file.
 *
 * The Wormhole snapshot spaces its Hydration RPC calls 100 ms apart, a courtesy
 * to a real node. Against a fake fetch that spacing is the whole cost of a
 * snapshot test (about 1.5 s each) and no assertion reads it. Collapsing it keeps
 * every await and every macrotask boundary, so ordering is unchanged; longer
 * timers (the request aborts, the confirmation pass) keep their real delay.
 */
export function collapseShortTimers(maxMs = 100): void {
  const real = globalThis.setTimeout
  beforeAll(() => {
    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
      real(fn, typeof ms === 'number' && ms > 0 && ms <= maxMs ? 0 : ms, ...args)) as typeof setTimeout
  })
  afterAll(() => { globalThis.setTimeout = real })
}

import { setImmediate as nextTurn } from 'node:timers/promises'

// Long passes over held rows, written as generators that yield after each row. Every
// request waits for the event loop, so a pass a background job makes gives it back every
// few milliseconds; the same pass can also be run whole. What such a pass reads must not
// change while it is under way: it takes its inputs as arguments and holds them.

const SLICE_MS = 15

/** Runs the pass to its end in one go. */
export function runWhole<T>(steps: Generator<void, T>): T {
  for (;;) {
    const step = steps.next()
    if (step.done) return step.value
  }
}

/** Runs the pass in slices of about `sliceMs`, with a turn of the event loop between them. */
export async function runInSlices<T>(steps: Generator<void, T>, sliceMs = SLICE_MS): Promise<T> {
  let until = performance.now() + sliceMs
  for (;;) {
    const step = steps.next()
    if (step.done) return step.value
    if (performance.now() < until) continue
    await nextTurn()
    until = performance.now() + sliceMs
  }
}

/** Longer than a request's slice: what waits for a job that uses giveTurn is another job, not a caller. */
const JOB_SLICE_MS = 50
let turnedAt = 0

/**
 * For an async loop over held rows, awaited once per row: gives the event loop a turn when
 * the last one given here is over `sliceMs` ago. An await alone gives none, since a promise
 * that is already settled continues before anything that waits for the loop.
 */
export async function giveTurn(sliceMs = JOB_SLICE_MS): Promise<void> {
  if (performance.now() - turnedAt < sliceMs) return
  await nextTurn()
  turnedAt = performance.now()
}

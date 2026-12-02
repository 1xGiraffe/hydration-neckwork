import { afterAll, vi } from 'vitest'

// Setup file of the `shared` project (see vitest.config.ts), whose workers run
// many test files in turn. It gives each file the state a process of its own
// would start with, as far as a file's own state reaches:
//
// - every evaluated source module is dropped, so the file's imports evaluate
//   afresh (caches, memos, init*Service clients). node_modules stay loaded;
//   vi.mock registrations belong to the file that made them and never leak;
// - after the file, its stubbed globals and env vars are undone, any direct
//   process.env write is reverted, fake timers are uninstalled, and every timer
//   or interval it left pending is cleared — in a process of its own it would
//   have died with the process, and here it could fire into the next file (and
//   call that file's fetch stub, say).
//
// State this cannot undo (a direct write to a global, a process listener) keeps
// a file in the `isolated` project instead.
vi.resetModules()

const env = { ...process.env }

const { setTimeout: realSetTimeout, setInterval: realSetInterval } = globalThis
const pending = new Set<ReturnType<typeof realSetTimeout>>()
globalThis.setTimeout = ((...args: Parameters<typeof realSetTimeout>) => {
  const timer = realSetTimeout(...args)
  pending.add(timer)
  return timer
}) as typeof setTimeout
globalThis.setInterval = ((...args: Parameters<typeof realSetInterval>) => {
  const timer = realSetInterval(...args)
  pending.add(timer)
  return timer
}) as typeof setInterval

afterAll(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key]
  Object.assign(process.env, env)
  for (const timer of pending) clearTimeout(timer)
  globalThis.setTimeout = realSetTimeout
  globalThis.setInterval = realSetInterval
})

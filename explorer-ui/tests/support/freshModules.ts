import { afterAll, vi } from 'vitest'

// Setup file of the `shared` project (see vitest.config.ts), whose workers run
// many test files in turn. Each file starts from freshly evaluated source modules
// (node_modules such as React stay loaded; vi.mock registrations are per file
// already), and its stubbed env vars, process.env writes and fake timers are
// undone after it. State this cannot undo keeps a file in the `isolated` project.
vi.resetModules()

const env = { ...process.env }
afterAll(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key]
  Object.assign(process.env, env)
})

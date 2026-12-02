import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, mergeConfig } from 'vitest/config'
import viteConfig from './vite.config'

// Most of a test file's cost is importing React and the page modules, so most
// files share a worker (`isolate: false` keeps node_modules loaded) and
// tests/support/freshModules.ts resets source modules, env and timers around
// each file. A file that touches state that reset cannot undo — anything on
// globalThis (window, fetch, storage stubs), a process listener, an interval —
// runs in a process of its own; this scan finds those, erring towards isolation.
const OWN_PROCESS = /vi\.stubGlobal\b|globalThis|\bglobal\.|process\.(on|once|chdir|exit)\b|setInterval/

const root = fileURLToPath(new URL('.', import.meta.url))
const ownProcess = readdirSync(join(root, 'tests'), { recursive: true, encoding: 'utf8' })
  .filter(file => /\.test\.tsx?$/.test(file))
  .map(file => `tests/${file.split('\\').join('/')}`)
  .filter(file => OWN_PROCESS.test(readFileSync(join(root, file), 'utf8')))

export default mergeConfig(viteConfig, defineConfig({
  test: {
    projects: [
      {
        extends: true,
        test: { name: 'shared', include: ['tests/**/*.test.{ts,tsx}'], exclude: ownProcess, isolate: false, setupFiles: ['tests/support/freshModules.ts'] },
      },
      // An empty include would fall back to every file, so the project exists
      // only while some file needs it.
      ...(ownProcess.length ? [{ extends: true as const, test: { name: 'isolated', include: ownProcess } }] : []),
    ],
  },
}))

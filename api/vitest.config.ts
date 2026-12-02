import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Most of a test file's cost here is importing, not testing: a file that touches
// explorerService.ts loads @polkadot/api and the rest of the service graph, and a
// process of its own per file repeats that hundreds of times. So most files share
// a worker: `isolate: false` keeps node_modules loaded between files, and
// tests/support/freshModules.ts resets the rest before and after each file —
// source modules (caches, init*Service clients, memos), vi.stubGlobal/vi.stubEnv
// stubs and process.env writes, fake timers, and timers left pending. vi.mock
// registrations are per file already.
//
// A file that touches state those resets cannot undo runs in a process of its
// own: a direct write to globalThis, a process listener. A new file that does
// either lands there automatically by this scan, which errs towards a process of
// its own (any mention of globalThis counts).
const OWN_PROCESS = /globalThis|\bglobal\.|process\.(on|once|chdir|exit)\b/;

const root = fileURLToPath(new URL('.', import.meta.url));
const testFiles = ['src', 'tests'].flatMap(dir =>
  readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })
    .filter(file => /\.test\.ts$/.test(file))
    .map(file => `${dir}/${file.split('\\').join('/')}`),
);
const ownProcess = testFiles.filter(file => OWN_PROCESS.test(readFileSync(join(root, file), 'utf8')));

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // The first test in each file to import explorerService.ts pays for compiling
    // it, which alone exceeds the 5s default and fails tests that then assert on a
    // pure function. The budget is for the import, not for the assertions.
    testTimeout: 20_000,
    projects: [
      {
        extends: true,
        test: { name: 'shared', include: ['{src,tests}/**/*.test.ts'], exclude: ownProcess, isolate: false, setupFiles: ['tests/support/freshModules.ts'] },
      },
      // An empty include would fall back to every file, so the project exists
      // only while some file needs it.
      ...(ownProcess.length ? [{ extends: true as const, test: { name: 'isolated', include: ownProcess } }] : []),
    ],
  },
});

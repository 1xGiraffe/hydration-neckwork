import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'vite'
import { afterAll, describe, expect, it } from 'vitest'
import { chunkPreloadLink } from '../../api/src/routes/routePreloads'
import viteConfig from '../vite.config'

// The api's head renderer names a page's route chunks in its <head>
// (api/src/routes/routePreloads.ts: the api image cannot import the UI). A preload
// is handed to the request it anticipates only when the two share a CORS mode;
// otherwise the browser warns that the preload went unused and downloads the file
// twice. The app requests those chunks through the preload helper Vite emits into
// the bundle, so a small app is built here with the explorer's own Vite and base,
// that helper is run against a stand-in document, and every link it inserts must
// be anticipated by a head link of the same kind and CORS mode.

type Mode = 'no-cors' | 'anonymous' | 'use-credentials'
// The HTML CORS settings attribute: absent is no CORS, `use-credentials` is that,
// and any other value (empty included) is anonymous.
const corsMode = (value: string | null): Mode => value === null ? 'no-cors' : value.toLowerCase() === 'use-credentials' ? 'use-credentials' : 'anonymous'

interface Inserted { rel: string; href: string; crossOrigin: string | null }

class StandInLink {
  rel = ''
  as = ''
  href = ''
  crossOrigin: string | null = null
  relList = { supports: (rel: string) => rel === 'modulepreload' }
  setAttribute(name: string, value: string): void {
    if (name.toLowerCase() === 'crossorigin') this.crossOrigin = value
  }
  // A stylesheet the helper inserts resolves on its load event.
  addEventListener(type: string, fn: (e: { type: string }) => void): void {
    if (type === 'load') queueMicrotask(() => fn({ type: 'load' }))
  }
  removeEventListener(): void {}
}

const dir = mkdtempSync(join(tmpdir(), 'route-preloads-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** Builds a two-page app and returns the links its helper inserts to load one page. */
async function linksTheAppInserts(): Promise<Inserted[]> {
  // `page` has its own stylesheet and shares a module with `other`, so loading it
  // takes both a stylesheet and a module beside its own chunk.
  writeFileSync(join(dir, 'shared.js'), 'export const shared = () => 1\n')
  writeFileSync(join(dir, 'page.css'), '.page { color: red }\n')
  writeFileSync(join(dir, 'page.js'), "import './page.css'\nimport { shared } from './shared.js'\nexport default shared\n")
  writeFileSync(join(dir, 'other.js'), "import { shared } from './shared.js'\nexport default shared\n")
  writeFileSync(join(dir, 'main.js'), "window.loaded = import('./page.js')\nwindow.other = () => import('./other.js')\n")
  const outDir = join(dir, 'dist')
  await build({
    root: dir,
    configFile: false,
    logLevel: 'silent',
    base: viteConfig.base,
    build: { outDir, minify: false, modulePreload: viteConfig.build?.modulePreload, rollupOptions: { input: join(dir, 'main.js') } },
  })
  const entry = readdirSync(join(outDir, 'assets')).find(f => /^main-.*\.js$/.test(f))
  if (!entry) throw new Error('no entry chunk')

  const inserted: Inserted[] = []
  const win = { loaded: null as Promise<unknown> | null, dispatchEvent: () => true }
  Object.assign(globalThis, {
    window: win,
    document: {
      querySelector: () => null,
      getElementsByTagName: () => [],
      createElement: () => new StandInLink(),
      head: { appendChild: (l: StandInLink) => { inserted.push({ rel: l.rel, href: l.href, crossOrigin: l.crossOrigin }) } },
    },
  })
  try {
    await import(/* @vite-ignore */ pathToFileURL(join(outDir, 'assets', entry)).href)
    await win.loaded
  } finally {
    Reflect.deleteProperty(globalThis, 'window')
    Reflect.deleteProperty(globalThis, 'document')
  }
  return inserted
}

describe('the head preloads a route chunk the way the app requests it', () => {
  it('matches the kind and CORS mode of every link the preload helper inserts', async () => {
    const inserted = await linksTheAppInserts()
    // The build must exercise both kinds, or the check below proves nothing.
    expect([...new Set(inserted.map(l => l.rel))].sort()).toEqual(['modulepreload', 'stylesheet'])
    for (const link of inserted) {
      const file = `assets/${basename(new URL(link.href).pathname)}`
      const head = chunkPreloadLink(file)
      const attr = /\scrossorigin(?:="([^"]*)")?[\s>/]/.exec(head)
      expect(head, file).toContain(link.rel === 'stylesheet' ? 'rel="preload" as="style"' : 'rel="modulepreload"')
      expect(corsMode(attr ? attr[1] ?? '' : null), head).toBe(corsMode(link.crossOrigin))
    }
  }, 30_000)
})

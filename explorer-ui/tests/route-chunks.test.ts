import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build, type PluginOption } from 'vite'
import { afterAll, describe, expect, it } from 'vitest'
import viteConfig from '../vite.config'

// route-chunks.json (vite.config.ts) names, per page, the chunks and stylesheets
// its first render needs beyond index.html, and the api's head renderer preloads
// them on a direct hit. A stylesheet a few pages share (tests/page-stylesheets.test.ts,
// SHARED_SHEETS) is emitted with the chunk those pages share rather than with
// either page's own, so each page must still name it: otherwise a direct hit
// renders before it arrives. A small app is built here with the explorer's own
// manifest plugin: two lazily loaded pages share a sheet, a third has its own.

const dir = mkdtempSync(join(tmpdir(), 'route-chunks-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

async function manifest(): Promise<{ entry: string; pages: Record<string, string[]> }> {
  mkdirSync(join(dir, 'src', 'pages'), { recursive: true })
  const file = (path: string, text: string) => writeFileSync(join(dir, 'src', path), text)
  file('shared.css', '.both { color: red }\n')
  file('own.css', '.own { color: blue }\n')
  for (const [page, sheet] of [['One', 'shared'], ['Two', 'shared'], ['Three', 'own']]) {
    file(`pages/${page}.tsx`, `import '../${sheet}.css'\nexport default function ${page}() { return document.title }\n`)
  }
  file('main.tsx', "Object.assign(window, { pages: [() => import('./pages/One'), () => import('./pages/Two'), () => import('./pages/Three')] })\n")
  const plugin = (viteConfig.plugins as PluginOption[]).flat().find(p => p && typeof p === 'object' && 'name' in p && p.name === 'route-chunks-manifest')
  expect(plugin).toBeTruthy()
  const outDir = join(dir, 'dist')
  await build({
    root: dir,
    configFile: false,
    logLevel: 'silent',
    plugins: [plugin],
    build: { outDir, minify: false, rollupOptions: { input: join(dir, 'src', 'main.tsx') } },
  })
  return JSON.parse(readFileSync(join(outDir, 'route-chunks.json'), 'utf8'))
}

describe('route-chunks.json', () => {
  it('names a stylesheet shared by several pages for each of them, and a page\'s own only for it', async () => {
    const { pages } = await manifest()
    const css = (page: string) => (pages[page] ?? []).filter(f => f.endsWith('.css'))
    expect(css('One')).toHaveLength(1)
    expect(css('Two')).toEqual(css('One'))
    expect(css('Three')).toHaveLength(1)
    expect(css('Three')).not.toEqual(css('One'))
    // The shared sheet's own chunk holds no script and is not written: naming it
    // would send every direct hit for a file that is not there.
    for (const file of Object.values(pages).flat()) expect(existsSync(join(dir, 'dist', file)), file).toBe(true)
  }, 30_000)
})

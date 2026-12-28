import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// The head renderer (api/src/routes/seo.ts, renderBody) ships each page's heading,
// facts, text and links inside #root. Two things keep that from ever showing beside
// the app or clashing with it, and both are pinned here.
const main = readFileSync(new URL('../src/main.tsx', import.meta.url), 'utf8')
const css = readFileSync(new URL('../src/styles/global.css', import.meta.url), 'utf8')

describe('the server-rendered page inside #root', () => {
  it('is replaced by a client render, never hydrated', () => {
    // createRoot clears the container on its first commit; hydrateRoot would try to
    // adopt markup the app never rendered and report a mismatch on every page.
    expect(main).toMatch(/createRoot\(document\.getElementById\('root'\)!\)\.render\(/)
    expect(main).not.toMatch(/hydrateRoot/)
  })

  it('stays hidden while the app is on its way, then appears in place', () => {
    const rule = /\.ssr \{([^}]*)\}/.exec(css)?.[1] ?? ''
    // A delay with backwards fill: hidden while the app mounts, shown (not removed)
    // for a reader whose app has not mounted by then.
    expect(rule).toMatch(/animation: ssrIn \d+ms [a-z-]+ \d+ms both;/)
    expect(css).toMatch(/@keyframes ssrIn \{ from \{ opacity: 0; visibility: hidden; \} \}/)
    // Reduced motion zeroes every delay with !important, so this one needs it too.
    expect(css).toMatch(/@media \(scripting: enabled\) \{ \.ssr \{ animation-delay: \d+s !important; \} \}/)
  })
})

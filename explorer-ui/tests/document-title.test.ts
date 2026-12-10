import { readFileSync, readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { documentTitle, PAGE_TITLES } from '../src/pageTitles'

// The rendered title is the one a search engine indexes, so the app sets the head
// renderer's title (pageTitles.ts, a copy of api/src/routes/pageTitles.ts) and never
// a second wording of its own.
const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8')
const pages = readdirSync(new URL('../src/pages/', import.meta.url)).filter(f => f.endsWith('.tsx')).map(f => [f, read(`../src/pages/${f}`)] as const)
const calls = pages.flatMap(([f, src]) => [...src.matchAll(/useDocumentTitle\(([^\n]*)\)\n/g)].map(m => [f, m[1]] as const))

describe('document titles', () => {
  it('are suffixed with the site name the way the head is', () => {
    expect(documentTitle('Assets')).toBe('Assets · Hydration Explorer')
    expect(documentTitle(PAGE_TITLES['/'])).toBe(PAGE_TITLES['/'])
  })

  it('never fall back to a bare default while loading, nor on leaving a page', () => {
    const hook = read('../src/hooks/useDocumentTitle.ts')
    const body = hook.slice(hook.indexOf('export function useDocumentTitle'), hook.indexOf('export function useNoindex'))
    expect(body).toMatch(/if \(title\) document\.title = documentTitle\(title\)/)
    expect(body).not.toMatch(/return \(\) =>/)
  })

  it('name a fixed page by its shared title, and carry no live figure', () => {
    expect(calls.length).toBeGreaterThan(40)
    for (const [file, arg] of calls) {
      expect(arg, file).not.toMatch(/priceUsd|F\.usd|\bprice\b/)
      // A literal is only for a page the head renderer never describes (admin surfaces).
      const literal = /^'([^']*)'$/.exec(arg.trim())?.[1]
      if (literal != null) expect(['API admin', 'Forum moderation'], `${file}: ${literal}`).toContain(literal)
    }
  })
})

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { assetIconCandidates, chainIconUrl, originChainIconUrl } from '../src/utils/iconUrls'

// Every chart page draws asset icons on its first view (the pair in the header,
// the market list), so the shell opens the icon host's connection while the app
// boots instead of after its first read has answered. A preconnect serves only
// requests to the same origin in the same credentials mode: the icons are plain
// <img> elements (no-CORS, credentialed), so the link carries no `crossorigin`
// (one that does opens a connection no icon uses). The api is same-origin
// (/api/), so its connection is the document's own and needs no hint.

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
const head = html.slice(0, html.indexOf('</head>'))
const preconnects = [...head.matchAll(/<link rel="preconnect"[^>]*>/g)].map(m => m[0])
const SRC = fileURLToPath(new URL('../src/', import.meta.url))
const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .filter(file => /\.tsx?$/.test(file))
  .map(file => readFileSync(join(SRC, file), 'utf8'))

describe('the icon preconnect', () => {
  it('names the origin every icon is requested from, once', () => {
    const origins = new Set([...assetIconCandidates(5), chainIconUrl(1000), originChainIconUrl({ ecosystem: 'ethereum', chainId: '1', assetId: null })]
      .map(url => new URL(url).origin))
    expect(origins.size).toBe(1)
    const [origin] = origins
    expect(preconnects).toEqual([`<link rel="preconnect" href="${origin}" />`])
  })

  it('matches the icons\' credentials mode: no crossorigin, as no icon is loaded over CORS', () => {
    expect(preconnects.join('')).not.toMatch(/crossorigin/i)
    for (const text of sources) expect(text).not.toMatch(/crossOrigin|crossorigin/)
  })

  it('opens no connection for the api, which is same-origin', () => {
    for (const text of sources) expect(text).not.toMatch(/fetch\(\s*['"`]https?:/)
  })
})

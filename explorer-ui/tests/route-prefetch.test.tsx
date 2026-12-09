import { describe, expect, it, vi } from 'vitest'
import { createElement, type ReactElement } from 'react'
import { renderToString } from 'react-dom/server'
import { lazyView } from '../src/lazyWithReload'
import { Link, parseRoute, prefetchRoute, setRoutePrefetcher, type Route } from '../src/router'
import { routeElement } from '../src/App'
import { rowNav } from '../src/components/ui'

// A route's chunk is fetched when the reader shows intent — a pointer entering a
// link, focus, a touch — rather than on the click, so the page can render on the
// click itself. JS only: no api read is prefetched.

const Page = ({ n }: { n: number }) => createElement('b', null, `page ${n}`)

describe('lazyView.prefetch', () => {
  it('loads the chunk once, and the view then renders without a fallback', async () => {
    const importer = vi.fn(() => Promise.resolve({ default: Page }))
    const View = lazyView(importer, 'loading')
    await Promise.all([View.prefetch(), View.prefetch()])
    await View.preload()
    expect(importer).toHaveBeenCalledTimes(1)
    expect(renderToString(createElement(View, { n: 1 }))).toBe('<b>page 1</b>')
  })

  it('swallows any failure and leaves the view to load on render', async () => {
    const importer = vi.fn()
      .mockImplementationOnce(() => Promise.reject(new Error('boom')))
      .mockImplementation(() => Promise.resolve({ default: Page }))
    const View = lazyView(importer, 'loading')
    await expect(View.prefetch()).resolves.toBeUndefined()
    expect(renderToString(createElement(View, { n: 2 }))).toBe('loading')
    await View.preload()
    expect(renderToString(createElement(View, { n: 2 }))).toBe('<b>page 2</b>')
    expect(importer).toHaveBeenCalledTimes(2)
  })

  it('never undoes a failure a real load already reported', async () => {
    let calls = 0
    const View = lazyView(() => (++calls === 1 ? Promise.reject(new Error('boom')) : Promise.resolve({ default: Page })), 'loading')
    await expect(View.preload()).rejects.toThrow('boom')
    await View.prefetch()
    expect(() => renderToString(createElement(View, { n: 3 }))).toThrow('boom')
  })
})

/** The props of the anchor a Link renders, so its handlers can be called without a DOM. */
function anchorOf(to: string): Record<string, (e?: unknown) => void> {
  let anchor: ReactElement | null = null
  function Probe() {
    anchor = Link({ to, children: 'go' }) as ReactElement
    return anchor
  }
  renderToString(createElement(Probe))
  return (anchor as unknown as ReactElement<Record<string, (e?: unknown) => void>>).props
}

describe('Link prefetches on intent', () => {
  it('starts exactly one load for hover, focus and touch together', async () => {
    const importer = vi.fn(() => Promise.resolve({ default: Page }))
    const View = lazyView(importer, 'loading')
    const prefetcher = vi.fn((path: string) => { if (parseRoute(path).name === 'assets') void View.prefetch() })
    setRoutePrefetcher(prefetcher)
    try {
      const a = anchorOf('/assets')
      a.onPointerEnter()
      a.onFocus()
      a.onTouchStart()
      a.onPointerEnter()
      expect(prefetcher).toHaveBeenCalledTimes(1)
      expect(prefetcher).toHaveBeenCalledWith('/assets')
      expect(importer).toHaveBeenCalledTimes(1)
      // Another link is its own intent; the same view still loads once.
      anchorOf('/blocks').onPointerEnter()
      anchorOf('/assets?page=2').onFocus()
      expect(prefetcher).toHaveBeenCalledTimes(3)
      expect(importer).toHaveBeenCalledTimes(1)
    } finally {
      setRoutePrefetcher(null)
    }
  })

  it('prefetches nothing when the reader asked to save data', () => {
    const prefetcher = vi.fn()
    setRoutePrefetcher(prefetcher)
    try {
      prefetchRoute('/hdx', { connection: { saveData: true } })
      expect(prefetcher).not.toHaveBeenCalled()
      prefetchRoute('/hdx', { connection: { saveData: false } })
      prefetchRoute('/hollar', {})
      expect(prefetcher.mock.calls).toEqual([['/hdx'], ['/hollar']])
    } finally {
      setRoutePrefetcher(null)
    }
  })
})

// A clickable table row (rowNav) opens its page with navigate() on a click, not
// through an anchor, so it shows the same intent a Link does and prefetches the
// same way: the chunk only, never the page's data.
describe('a navigating row prefetches on intent', () => {
  it('starts one load for hover, focus and touch, and navigates nowhere', () => {
    const prefetcher = vi.fn()
    setRoutePrefetcher(prefetcher)
    const before = typeof window === 'undefined' ? null : window.location.href
    try {
      const row = rowNav('/pool/102')
      row.onPointerEnter()
      row.onFocus()
      row.onTouchStart()
      expect(prefetcher.mock.calls).toEqual([['/pool/102']])
      rowNav('/account/7L53bUTBbfuj14UpdCNPwmgzzHSsrsTWBHX5pys32mVWM3C1').onPointerEnter()
      expect(prefetcher).toHaveBeenCalledTimes(2)
      if (before !== null) expect(window.location.href).toBe(before)
    } finally {
      setRoutePrefetcher(null)
    }
  })

  it('keeps the click and keyboard navigation it had', () => {
    const row = rowNav('/pool/102')
    expect(row.className).toBe('clickable')
    expect(row.tabIndex).toBe(0)
    expect(typeof row.onClick).toBe('function')
    expect(typeof row.onKeyDown).toBe('function')
  })
})

// Which chunk a path needs comes from the switch App renders, not from a second
// table (route-pages.test.ts pins that switch to the page files).
describe('the route a link names resolves to the view App renders', () => {
  const samples: Record<Route['name'], string | null> = {
    dashboard: '/', activity: '/activity', blocks: '/blocks', block: '/block/1', extrinsics: '/extrinsics',
    extrinsic: '/extrinsic/1-2', 'activity-detail': '/swap/1-2', 'dca-schedule': '/dca/7', intent: `/intent/${'1'.repeat(39)}`,
    referendum: '/referendum/opengov/1', governance: '/governance', discussions: '/discussions', discussion: '/discussions/42',
    discussionNew: '/discussions/new', governanceModeration: '/governance/moderation', governanceMe: '/governance/me',
    governancePropose: '/governance/propose', governanceSubject: '/governance/motion/tc/425', 'dca-execution': '/dca/1-e4',
    'dca-resolve': '/dca/1-4', events: '/events', event: '/event/1-5', accounts: '/accounts',
    account: '/account/7L53bUTBbfuj14UpdCNPwmgzzHSsrsTWBHX5pys32mVWM3C1', contracts: '/contracts', security: '/security',
    tags: '/tags', 'tags-hydration': '/tags/hydration', tag: '/tag/treasury', lists: '/lists', list: '/list/abc',
    assets: '/assets', hdx: '/hdx', hollar: '/hollar', intents: '/intents', juicer: '/juicer', bil: '/bil',
    bonds: '/hollar-bonds', revenue: '/revenue', revenueUsers: '/revenue/users', revenueProtocol: '/revenue/protocol',
    volume: '/volume', oracles: '/oracles', oracle: '/oracle/dia:0xabc:DOT/USD', asset: '/asset/5',
    xcDestination: '/asset/xc/polkadot', holders: '/holders/5', pool: '/pool/102', v3pool: `/pool/0x${'ab'.repeat(20)}`,
    omnipool: '/omnipool', liquidity: '/liquidity', 'link-device': '/link-device', notifications: '/notifications',
    'api-tokens': '/api-tokens', 'api-admin': '/admin/api', mcp: '/mcp',
    // A redirect and the not-found card have no chunk of their own.
    legacy: null, notfound: null,
  }

  it('gives every page route a view that can be prefetched', () => {
    for (const [kind, path] of Object.entries(samples)) {
      if (path === null) continue
      const route = parseRoute(path)
      expect(route.name, path).toBe(kind)
      const view = routeElement(route).type as { prefetch?: unknown }
      expect(typeof view.prefetch, path).toBe('function')
    }
    for (const path of ['/trade', '/nope']) {
      expect((routeElement(parseRoute(path)).type as { prefetch?: unknown }).prefetch, path).toBeUndefined()
    }
  })
})

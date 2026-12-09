import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'

// A hover or focus on a link prefetches the route's chunk (route-prefetch.test.tsx).
// On a tab opened before a deploy that chunk is gone, and the reload-once guard
// would reload the page under the reader, who has not clicked anything. A
// prefetch therefore swallows the failure without touching the guard, and the
// view stays unloaded, so the click that follows loads it again through the
// guard and recovers exactly as a navigation without a prefetch does.
//
// The guard reads window.sessionStorage and calls window.location.reload, so
// both are stood in before the module is loaded.

function memoryStorage() {
  const data = new Map<string, string>()
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value) },
    removeItem: (key: string) => { data.delete(key) },
    size: () => data.size,
  }
}

const storage = memoryStorage()
const reload = vi.fn()
vi.stubGlobal('window', { sessionStorage: storage, location: { reload } })

const { lazyView } = await import('../src/lazyWithReload')
const stale = () => new TypeError('Failed to fetch dynamically imported module: https://x/assets/Assets-old.js')
const settles = async (promise: Promise<unknown>) => {
  let settled = false
  promise.then(() => { settled = true }, () => { settled = true })
  await new Promise(resolve => setTimeout(resolve, 0))
  return settled
}

describe('a prefetch of a stale chunk', () => {
  it('neither reloads nor fails the view, and the next navigation recovers through the guard', async () => {
    const importer = vi.fn(() => Promise.reject(stale()))
    const View = lazyView(importer, 'loading')

    await expect(View.prefetch()).resolves.toBeUndefined()
    await View.prefetch()
    expect(importer).toHaveBeenCalledTimes(1)
    expect(reload).not.toHaveBeenCalled()
    expect(storage.size()).toBe(0)

    // The click: the view renders its fallback (not the failure) and loads again.
    expect(renderToString(createElement(View))).toBe('loading')
    expect(importer).toHaveBeenCalledTimes(2)
    expect(await settles(View.preload())).toBe(false)
    expect(reload).toHaveBeenCalledTimes(1)
    expect(storage.size()).toBe(1)
  })
})

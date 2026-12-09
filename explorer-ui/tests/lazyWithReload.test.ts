import { describe, expect, it, vi } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement, lazy, Suspense, type ReactNode } from 'react'
import { renderToString } from 'react-dom/server'
import { createChunkReloader, isChunkLoadError, lazyView } from '../src/lazyWithReload'

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial))
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value) },
    removeItem: (key: string) => { data.delete(key) },
    size: () => data.size,
  }
}

const chunkError = () => new TypeError('Failed to fetch dynamically imported module: https://x/assets/Account-abc.js')
const settles = async (promise: Promise<unknown>) => {
  let settled = false
  promise.then(() => { settled = true }, () => { settled = true })
  await new Promise(resolve => setTimeout(resolve, 0))
  return settled
}

describe('isChunkLoadError', () => {
  it('recognises each browser wording and ChunkLoadError', () => {
    expect(isChunkLoadError(chunkError())).toBe(true)
    expect(isChunkLoadError(new TypeError('error loading dynamically imported module: /assets/x.js'))).toBe(true)
    expect(isChunkLoadError(new TypeError('Importing a module script failed.'))).toBe(true)
    expect(isChunkLoadError(Object.assign(new Error('Loading chunk 3 failed.'), { name: 'ChunkLoadError' }))).toBe(true)
    expect(isChunkLoadError(new Error('Unable to preload CSS for /assets/x.css'))).toBe(true)
  })

  it('leaves ordinary errors alone', () => {
    expect(isChunkLoadError(new Error('boom'))).toBe(false)
    expect(isChunkLoadError(null)).toBe(false)
    expect(isChunkLoadError('Failed')).toBe(false)
  })
})

describe('createChunkReloader', () => {
  it('reloads once on a chunk failure and keeps the fallback up', async () => {
    const storage = memoryStorage()
    const reload = vi.fn()
    const load = createChunkReloader({ storage: () => storage, reload })
    const pending = load(() => Promise.reject(chunkError()))
    expect(await settles(pending)).toBe(false)
    expect(reload).toHaveBeenCalledTimes(1)
    expect(storage.size()).toBe(1)
  })

  it('rethrows instead of reloading again on a page booted by that reload', async () => {
    const storage = memoryStorage()
    createChunkReloader({ storage: () => storage, reload: vi.fn() })(() => Promise.reject(chunkError()))
    await Promise.resolve()

    const reload = vi.fn()
    const rebooted = createChunkReloader({ storage: () => storage, reload })
    // A sibling chunk loading fine clears the flag, yet must not re-arm this page.
    await expect(rebooted(() => Promise.resolve({ default: 'ok' }))).resolves.toEqual({ default: 'ok' })
    await expect(rebooted(() => Promise.reject(chunkError()))).rejects.toThrow('dynamically imported module')
    expect(reload).not.toHaveBeenCalled()
  })

  it('clears the flag after a successful load so a later page can reload again', async () => {
    const storage = memoryStorage({ 'chunk-load-reload': '1' })
    const load = createChunkReloader({ storage: () => storage, reload: vi.fn() })
    await load(() => Promise.resolve({ default: 'ok' }))
    expect(storage.size()).toBe(0)

    const reload = vi.fn()
    createChunkReloader({ storage: () => storage, reload })(() => Promise.reject(chunkError()))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('rethrows without reloading when storage is unavailable', async () => {
    const reload = vi.fn()
    const load = createChunkReloader({ storage: () => { throw new DOMException('denied', 'SecurityError') }, reload })
    await expect(load(() => Promise.reject(chunkError()))).rejects.toThrow('dynamically imported module')
    expect(reload).not.toHaveBeenCalled()
  })

  it('rethrows when the flag does not persist', async () => {
    const reload = vi.fn()
    const storage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
    const load = createChunkReloader({ storage: () => storage, reload })
    await expect(load(() => Promise.reject(chunkError()))).rejects.toThrow()
    expect(reload).not.toHaveBeenCalled()
  })

  it('passes non-chunk errors straight through', async () => {
    const reload = vi.fn()
    const load = createChunkReloader({ storage: () => memoryStorage(), reload })
    await expect(load(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom')
    expect(reload).not.toHaveBeenCalled()
  })
})

// Route chunks. React holds back the commit that replaces a SUSPENSE fallback
// until 300 ms after that fallback appeared, so a route that suspends on its
// first mount shows the skeleton for 300 ms however fast its chunk arrives. A
// lazyView never suspends: its fallback is its own output (the boundary around
// it completes, `<!--$-->`, where a suspended one is client-rendered, `<!--$!-->`),
// so the chunk's arrival is an ordinary update with nothing to throttle.
describe('lazyView', () => {
  function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>(r => { resolve = r })
    return { promise, resolve }
  }
  const Page = ({ n }: { n: number }) => createElement('b', null, `page ${n}`)
  const inBoundary = (node: ReactNode) => renderToString(createElement(Suspense, { fallback: 'suspended' }, node))

  it('shows its own fallback without suspending, and starts the import once', () => {
    const chunk = deferred<{ default: typeof Page }>()
    const importer = vi.fn(() => chunk.promise)
    const View = lazyView(importer, createElement('i', null, 'loading'))

    expect(inBoundary(createElement(View, { n: 1 }))).toBe('<!--$--><i>loading</i><!--/$-->')
    expect(inBoundary(createElement(View, { n: 1 }))).toBe('<!--$--><i>loading</i><!--/$-->')
    expect(importer).toHaveBeenCalledTimes(1)

    // The control: lazy() suspends to the boundary for the same pending chunk.
    const Lazy = lazy(() => deferred<{ default: typeof Page }>().promise)
    expect(inBoundary(createElement(Lazy, { n: 1 }))).toContain('<!--$!-->')
  })

  it('renders the page on the first render after the chunk arrives, and synchronously on every later mount', async () => {
    const chunk = deferred<{ default: typeof Page }>()
    const importer = vi.fn(() => chunk.promise)
    const View = lazyView(importer, 'loading')
    expect(inBoundary(createElement(View, { n: 1 }))).toContain('loading')

    chunk.resolve({ default: Page })
    await View.preload()
    expect(inBoundary(createElement(View, { n: 2 }))).toBe('<!--$--><b>page 2</b><!--/$-->')
    expect(inBoundary(createElement(View, { n: 3 }))).toBe('<!--$--><b>page 3</b><!--/$-->')
    expect(importer).toHaveBeenCalledTimes(1)
  })

  it('preloads once, before any render', async () => {
    const importer = vi.fn(() => Promise.resolve({ default: Page }))
    const View = lazyView(importer, 'loading')
    await Promise.all([View.preload(), View.preload()])
    expect(importer).toHaveBeenCalledTimes(1)
    expect(renderToString(createElement(View, { n: 4 }))).toBe('<b>page 4</b>')
  })

  it('rethrows a failed load on every render, to the boundaries lazy() reached', async () => {
    const View = lazyView(() => Promise.reject(new Error('boom')), 'loading')
    await expect(View.preload()).rejects.toThrow('boom')
    expect(() => renderToString(createElement(View))).toThrow('boom')
    expect(() => renderToString(createElement(View))).toThrow('boom')
  })

  // Without session storage (as here) the reload guard cannot hold, so a stale
  // chunk is rethrown — for the route's SectionBoundary to pass to the root.
  it('rethrows a chunk-load failure the reload guard does not take', async () => {
    const View = lazyView(() => Promise.reject(chunkError()), 'loading')
    renderToString(createElement(View))
    const error = await View.preload().then(() => null, (e: unknown) => e)
    expect(isChunkLoadError(error)).toBe(true)
    let thrown: unknown = null
    try { renderToString(createElement(View)) } catch (e) { thrown = e }
    expect(thrown).toBe(error)
  })
})

// A component that suspends on its chunk pays React's 300 ms fallback throttle on
// its first mount, however fast the chunk arrives — a dialog opens late, a chart
// tab shows its skeleton for 300 ms. Every lazily loaded component is a lazyView,
// which renders its own fallback instead.
describe('lazily loaded components', () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url))
  const files = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter(file => /\.tsx?$/.test(file))
    .map(file => ({ file, text: readFileSync(join(src, file), 'utf8') }))

  it('never suspend on their chunk', () => {
    const suspending = files
      .filter(({ text }) => /import\s*\{[^}]*\blazy\b[^}]*\}\s*from 'react'|React\.lazy\(|\blazyWithReload\(/.test(text))
      .map(({ file }) => file)
    expect(suspending).toEqual([])
    expect(files.filter(({ text }) => /=\s*lazyView\(/.test(text)).length).toBeGreaterThan(10)
  })
})

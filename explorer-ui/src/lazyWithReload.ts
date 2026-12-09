import { createElement, useSyncExternalStore, type ComponentProps, type ComponentType, type ReactNode } from 'react'

// Every lazily loaded component — a route, a dialog, a chart, a tab — goes
// through `lazyView` here. After a redeploy the content-hashed chunk names
// change, so a tab that was opened before it asks for files the new container
// no longer has, and the import rejects. The page then reloads ONCE to pick up
// the current shell and its chunk names.
//
// The loop guard is a sessionStorage flag set just before that reload. A page
// that boots with the flag already present is itself the product of a chunk
// reload, so every further chunk failure in that page's lifetime is rethrown to
// RootErrorBoundary (components/RootErrorBoundary.tsx, around <App /> in
// main.tsx), which shows "A new version is live — reload", instead of reloading
// again — even if a sibling chunk loaded fine meanwhile. A successful load
// clears the stored flag, so the NEXT page load (a reload or a fresh tab in the
// same session) gets its own one automatic reload for a later deploy; the page
// that booted from a reload never reloads itself again. Without usable storage
// the guard cannot hold, so the error is rethrown to the boundary rather than
// risking a reload loop. Non-chunk errors are always rethrown.

const RELOAD_FLAG = 'chunk-load-reload'

// Chrome, Firefox and Safari word a failed dynamic import differently; webpack
// names it ChunkLoadError; Vite's preload helper reports a missing CSS chunk.
const CHUNK_ERROR = /ChunkLoadError|Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS/i

export function isChunkLoadError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { name, message } = error as { name?: unknown; message?: unknown }
  return CHUNK_ERROR.test(`${String(name ?? '')} ${String(message ?? '')}`)
}

type FlagStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export interface ChunkReloadEnv {
  // Returns the storage, or throws when it is unavailable (privacy mode, a
  // sandboxed frame); every access below is guarded.
  storage: () => FlagStorage
  reload: () => void
}

export function createChunkReloader(env: ChunkReloadEnv) {
  let bootedFromReload: boolean
  try {
    bootedFromReload = env.storage().getItem(RELOAD_FLAG) !== null
  } catch {
    bootedFromReload = true
  }

  // Set the flag and report whether a reload is safe: only when this page was
  // not itself a chunk reload and the flag demonstrably persisted.
  function armReload(): boolean {
    if (bootedFromReload) return false
    try {
      const storage = env.storage()
      storage.setItem(RELOAD_FLAG, String(Date.now()))
      return storage.getItem(RELOAD_FLAG) !== null
    } catch {
      return false
    }
  }

  function clearFlag() {
    try {
      env.storage().removeItem(RELOAD_FLAG)
    } catch {
      // Nothing to clear without storage.
    }
  }

  // `reloadOnFailure: false` (a prefetch) rethrows every failure and leaves the
  // flag alone, so only a load the reader asked for can reload the page.
  return async function load<T>(importer: () => Promise<T>, { reloadOnFailure = true }: { reloadOnFailure?: boolean } = {}): Promise<T> {
    let mod: T
    try {
      mod = await importer()
    } catch (error) {
      if (!reloadOnFailure || !isChunkLoadError(error) || !armReload()) throw error
      env.reload()
      // Keep the fallback up while the browser navigates away.
      return new Promise<T>(() => {})
    }
    clearFlag()
    return mod
  }
}

const loadChunk = createChunkReloader({
  storage: () => window.sessionStorage,
  reload: () => window.location.reload(),
})

// A lazily loaded component that renders its own fallback instead of suspending.
//
// React holds back the commit that replaces a Suspense fallback until 300 ms
// after that fallback appeared (FALLBACK_THROTTLE_MS, any boundary). A lazy()
// component always suspends on its first mount — even a chunk already in the
// module cache resolves through a promise — so every first visit to a route
// showed the skeleton for 300 ms (and its first API request started only after
// it), and every first open of a lazy dialog or chart waited as long. Here the
// component reads its chunk from a store instead: the fallback is ordinary
// output, and the chunk's arrival is an ordinary (unthrottled) update.
//
// Once loaded, every later mount renders the component synchronously, with no
// fallback frame. A failed load stays failed for the page's lifetime and is
// thrown during render, as lazy() does, so the same boundaries see it (a route's
// chunk failure reaches RootErrorBoundary through the route's SectionBoundary).
// The reload-once guard is loadChunk's, unchanged: while the browser navigates
// away the fallback stays up. Anything inside that still suspends falls back to
// the nearest Suspense boundary.
//
// `preload()` starts the import (once) and resolves when the view can render.
// It reloads the tab on a stale-chunk failure exactly as a render would.
//
// `prefetch()` is the same import started on a hint (a link the pointer
// entered) rather than a request. It never rejects and never reloads: on a tab
// left open across a deploy the chunk is gone, and reloading the page under a
// reader who has only hovered a link would be wrong. A failed prefetch leaves
// the view unloaded and unfailed, so the render or preload that follows loads
// it again through the guard and recovers as if no prefetch had happened. It is
// tried once per page load; later calls return the first attempt.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- mirrors React.lazy's own constraint
export interface LazyView<T extends ComponentType<any>> {
  (props: ComponentProps<T>): ReactNode
  preload: () => Promise<void>
  prefetch: () => Promise<void>
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- mirrors React.lazy's own constraint
type ViewState<T extends ComponentType<any>> =
  | { status: 'pending' }
  | { status: 'loaded'; Component: T }
  | { status: 'failed'; error: unknown }

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- mirrors React.lazy's own constraint
export function lazyView<T extends ComponentType<any>>(
  importer: () => Promise<{ default: T }>,
  fallback: ReactNode,
): LazyView<T> {
  let state: ViewState<T> = { status: 'pending' }
  let pending: Promise<void> | null = null
  const listeners = new Set<() => void>()
  const settle = (next: ViewState<T>) => {
    state = next
    listeners.forEach(listener => listener())
  }
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  const snapshot = () => state
  const preload = (): Promise<void> => {
    if (!pending) {
      pending = loadChunk(importer).then(
        mod => { if (state.status !== 'loaded') settle({ status: 'loaded', Component: mod.default }) },
        (error: unknown) => {
          if (state.status !== 'loaded') settle({ status: 'failed', error })
          throw error
        },
      )
      // The failure is delivered through render; a caller that ignores the
      // returned promise must not also raise an unhandled rejection.
      pending.catch(() => {})
    }
    return pending
  }
  let prefetched: Promise<void> | null = null
  const prefetch = (): Promise<void> => {
    prefetched ??= pending
      // A real load is already under way; its outcome is the render's to report.
      ? pending.catch(() => {})
      : loadChunk(importer, { reloadOnFailure: false }).then(
        mod => {
          // A real load that failed meanwhile stays failed for the page's lifetime.
          if (state.status !== 'pending') return
          settle({ status: 'loaded', Component: mod.default })
          pending ??= Promise.resolve()
        },
        () => {},
      )
    return prefetched
  }

  function View(props: ComponentProps<T>): ReactNode {
    const current = useSyncExternalStore(subscribe, snapshot, snapshot)
    if (current.status === 'failed') throw current.error
    if (current.status === 'pending') {
      // Start the import while rendering, as lazy() does, rather than a frame later.
      void preload()
      return fallback
    }
    return createElement(current.Component, props)
  }
  View.preload = preload
  View.prefetch = prefetch
  return View
}

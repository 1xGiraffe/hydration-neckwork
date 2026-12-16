import { useEffect, useState } from 'react'

// A detail page's secondary reads (the value chart's markers, the strategy
// positions, the forum count) wait until the page's own reads are in and the
// browser has a quiet moment, so a page load starts with what it renders first.
// They still run on every load — the tabs they decide stay discoverable — just
// after, not beside, the reads the page needs to draw.

/** Upper bound on the wait for an idle moment once the page is ready. */
export const IDLE_GATE_TIMEOUT_MS = 1_500
// Without requestIdleCallback (Safari), one macrotask-ish beat after ready.
const FALLBACK_DELAY_MS = 200

type IdleWindow = Window & {
  requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
  cancelIdleCallback?: (id: number) => void
}

/**
 * True once `key` (the page's scope, null while it is unknown) has been ready
 * through one idle callback; false again for a new key. `ready` is when the
 * page's own first reads have landed.
 */
export function useIdleGate(key: string | null, ready: boolean): boolean {
  const [opened, setOpened] = useState<string | null>(null)
  useEffect(() => {
    if (!key || !ready || opened === key || typeof window === 'undefined') return
    const w = window as IdleWindow
    if (w.requestIdleCallback) {
      const id = w.requestIdleCallback(() => setOpened(key), { timeout: IDLE_GATE_TIMEOUT_MS })
      return () => w.cancelIdleCallback?.(id)
    }
    const timer = setTimeout(() => setOpened(key), FALLBACK_DELAY_MS)
    return () => clearTimeout(timer)
  }, [key, ready, opened])
  return !!key && opened === key
}

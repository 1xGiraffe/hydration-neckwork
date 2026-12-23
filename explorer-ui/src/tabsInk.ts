// Sliding active-tab indicator, app-wide, as a progressive enhancement. Every
// `.tabs` bar gets a `::before` ink line (see global.css) whose position is
// two CSS custom properties on the bar itself; this module only writes those
// two variables plus a `has-ink` class, so it never inserts DOM into
// React-owned children (an appended child made the reconciler and the
// MutationObserver fight — the page wedged) and never forces layout flushes.
// Without JS the per-button underline fallback still renders; under
// prefers-reduced-motion the ink renders too, just without sliding (the
// global reduced-motion CSS zeroes its transition).

// Underline bars and segmented pill bars share the mechanism; each bar's CSS
// decides what its ink looks like (a 2px line under .tabs, a full-height pill
// inside .seg-bar).
const BAR_SELECTOR = '.tabs, .seg-bar'

function activeButton(bar: HTMLElement): HTMLElement | null {
  for (const child of bar.children) {
    if (child instanceof HTMLElement && child.classList.contains('active')) return child
  }
  return null
}

function position(bar: HTMLElement, at: { left: number; width: number } | null): void {
  if (!at) {
    bar.classList.remove('has-ink')
    return
  }
  bar.style.setProperty('--ink-left', `${at.left}px`)
  bar.style.setProperty('--ink-width', `${at.width}px`)
  // First placement must not slide in from 0: enable the transition only after
  // the initial position has been committed in a separate frame.
  if (!bar.classList.contains('has-ink')) {
    bar.classList.add('has-ink')
    window.requestAnimationFrame(() => bar.classList.add('ink-live'))
  }
}

// Every bar is measured before any is written: a write between two reads makes the
// browser lay the page out again for the next one.
function positionAll(): void {
  const bars = [...document.querySelectorAll<HTMLElement>(BAR_SELECTOR)].map(bar => {
    const active = activeButton(bar)
    // offsetLeft is layout-relative (scroll-independent) and the ink renders
    // inside the scrollport, so a horizontally scrolled bar keeps it under its tab.
    return { bar, at: active && { left: active.offsetLeft, width: active.offsetWidth } }
  })
  for (const { bar, at } of bars) position(bar, at)
}

let scheduled = false
/** Coalesce bursts of mutations into one rAF pass — and never re-enter. */
function schedulePositionAll(): void {
  if (scheduled) return
  scheduled = true
  window.requestAnimationFrame(() => {
    scheduled = false
    positionAll()
  })
}

/** Idempotent app-level init (called once from main.tsx). */
export function initTabsInk(): void {
  if (typeof document === 'undefined') return

  // Class flips (active moving between buttons) and mounted/unmounted bars.
  // Our own writes are style/class on the BAR: the class additions happen at
  // most once per bar and re-adding an existing class emits no record, and
  // the rAF coalescing breaks any remaining feedback into one settled pass.
  const mutations = new MutationObserver(schedulePositionAll)
  mutations.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] })

  window.addEventListener('resize', schedulePositionAll, { passive: true })
  if (document.fonts?.ready) void document.fonts.ready.then(schedulePositionAll)

  schedulePositionAll()
}

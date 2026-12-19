import { useEffect } from 'react'

/** Toggles the chart controls (ChartControls.tsx) from anywhere on the page. Not a letter or digit:
    those open the pair picker as type-to-search. */
export const TOOLS_SHORTCUT = '.'

function isEditable(target: EventTarget | null): boolean {
  return target instanceof HTMLElement &&
    (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
}

/** Binds `TOOLS_SHORTCUT` to `onToggle`, except while typing or behind a dialog. */
export function useToolsShortcut(onToggle: () => void) {
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key !== TOOLS_SHORTCUT || event.defaultPrevented) return
      if (event.ctrlKey || event.metaKey || event.altKey) return
      if (isEditable(event.target) || document.querySelector('[role="dialog"]')) return
      event.preventDefault()
      onToggle()
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [onToggle])
}

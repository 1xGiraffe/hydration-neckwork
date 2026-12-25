import { useEffect } from 'react'
import { useIdleGate } from '../hooks/useIdleGate'
import { setQuery } from '../router'
import type { TabCodeOf } from './profileTabViews'
import { DetailTabs, type DetailTab } from './ui'

/** A profile page's tab bar: writes `?view=` and fetches the tabs' code ahead of the click. */
export function ProfileTabs({ tabs, active, codeOf }: { tabs: DetailTab[]; active: string; codeOf: TabCodeOf }) {
  const views = tabs.map(({ key }) => key).join(' ')
  const idle = useIdleGate(views, true)
  useEffect(() => {
    if (!idle) return
    let stopped = false
    // One after another, so each chunk's parse is its own short task.
    void (async () => {
      for (const view of views.split(' ')) {
        if (stopped) return
        await codeOf(view)?.prefetch()
      }
    })()
    return () => { stopped = true }
  }, [codeOf, views, idle])
  return (
    <DetailTabs tabs={tabs} active={active} onChange={view => setQuery({ view: view === 'overview' ? null : view })}
      onIntent={view => { void codeOf(view)?.prefetch() }} />
  )
}

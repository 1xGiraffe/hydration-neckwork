import { type ComponentType } from 'react'
import { lazyView } from '../lazyWithReload'
import { currentSeason, type Season } from './season'

// Resolved once per page load: the preview override is read (and persisted)
// from the first URL, and a season does not change under an open page.
let resolved: ReturnType<typeof currentSeason> | undefined
const season = () => (resolved === undefined ? (resolved = currentSeason()) : resolved)

// The decorations chunk, through the app's lazyView (it renders its fallback
// instead of suspending). A decoration that fails to load renders nothing: the
// importer swallows the error, so it never triggers the chunk reload the way a
// view does. The fallback holds the toggle's size (it shares the icon buttons'
// class) so the bar does not shift.
const Decor = lazyView(
  (): Promise<{ default: ComponentType<{ season: Season }> }> =>
    import('./Decor').catch(() => ({ default: () => null })),
  <span className="icon-btn season-toggle" aria-hidden="true" />,
)

// Seasonal decorations' mount point, in the top bar: renders the visitor's
// on/off toggle in place and draws the decorations into the bar. Outside a
// season this renders nothing and the decorations chunk is never requested.
export function SeasonalSlot() {
  const active = season()
  return active ? <Decor season={active} /> : null
}

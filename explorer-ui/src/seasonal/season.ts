// Seasonal decorations: which set, if any, a page shows. This module is in the
// main bundle and stays tiny: a date check plus the preview override. The
// decorations themselves load lazily (SeasonalSlot.tsx → Decor.tsx), so a page
// outside every season, or with seasons switched off, never fetches them.

export type Season = 'christmas' | 'newyear'

// Date-driven seasons for every visitor. While false, a set shows only to a
// browser that asked for it with `?season=christmas` / `?season=newyear`;
// everyone else gets nothing and the decorations chunk is never loaded.
export const AUTO_SEASONS = true

// Each season's range in the visitor's local calendar, inclusive, as
// [month 1-12, day]. A range never crosses a year boundary — a season that
// would is two entries. Adding a season is one row here plus its decoration
// component in Decor.tsx.
const SEASONS: ReadonlyArray<{ season: Season, from: [number, number], to: [number, number] }> = [
  { season: 'christmas', from: [12, 1], to: [12, 31] },
  { season: 'newyear', from: [1, 1], to: [1, 6] },
]

export function seasonFor(date: Date): Season | null {
  const md = (date.getMonth() + 1) * 100 + date.getDate()
  for (const { season, from, to } of SEASONS) {
    if (md >= from[0] * 100 + from[1] && md <= to[0] * 100 + to[1]) return season
  }
  return null
}

// The year a New Year set celebrates: the current one in January, the next one
// when the set is previewed earlier (December).
export function celebratedYear(date: Date): number {
  return date.getFullYear() + (date.getMonth() === 0 ? 0 : 1)
}

// The stored preview override: a forced set, or 'off'. No value means the date
// decides (when AUTO_SEASONS is on).
export type SeasonOverride = Season | 'off'

export const SEASON_PARAM = 'season'
export const SEASON_OVERRIDE_KEY = 'explorer-season'
// The visitor's own "hide decorations" choice, made with the toggle.
export const SEASON_DECOR_KEY = 'explorer-season-decor'

const isOverride = (v: string | null): v is SeasonOverride =>
  v === 'christmas' || v === 'newyear' || v === 'off'

// The override after applying a `?season=` value to the stored one: a set name
// or 'off' replaces it, 'auto' clears it, anything else leaves it as it was.
export function nextOverride(param: string | null, stored: string | null): SeasonOverride | null {
  if (param === 'auto') return null
  if (isOverride(param)) return param
  return isOverride(stored) ? stored : null
}

export function pickSeason(now: Date, override: SeasonOverride | null, auto: boolean): Season | null {
  if (override === 'off') return null
  if (override) return override
  return auto ? seasonFor(now) : null
}

function storage(): Storage | null {
  try { return window.localStorage } catch { return null }
}

// Resolves the page's season once, persisting a `?season=` preview override.
// The visitor's "hide" choice (SEASON_DECOR_KEY) is separate and still applies.
export function currentSeason(now = new Date()): Season | null {
  const store = storage()
  const param = new URLSearchParams(window.location.search).get(SEASON_PARAM)
  let stored: string | null = null
  try { stored = store?.getItem(SEASON_OVERRIDE_KEY) ?? null } catch { /* storage blocked */ }
  const override = nextOverride(param, stored)
  if (param !== null) {
    try {
      if (override) store?.setItem(SEASON_OVERRIDE_KEY, override)
      else store?.removeItem(SEASON_OVERRIDE_KEY)
    } catch { /* storage blocked: the override holds for this page only */ }
  }
  return pickSeason(now, override, AUTO_SEASONS)
}

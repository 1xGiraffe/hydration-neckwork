import { useEffect, useRef, useState, useSyncExternalStore, type ComponentType } from 'react'
import { createPortal } from 'react-dom'
import { celebratedYear, SEASON_DECOR_KEY, type Season } from './season'
import { Fireworks, PartyHat, SantaHat, Sleigh, Snowfall, SnowflakeIcon, SparkleIcon } from './art'
import { startYearSparks } from './yearSparks'
import './seasonal.css'

// Seasonal decorations (lazy chunk). Each season names its pieces: a hat on the
// top bar's logo mark, an ambient layer behind the top bar's content, and the
// icon of the visitor's on/off toggle. A new season is one more entry here,
// plus its date range in season.ts.
const DECOR: Record<Season, { Hat: ComponentType<{ year: number }>, Sky: ComponentType<{ paused: boolean }>, Icon: ComponentType }> = {
  christmas: { Hat: SantaHat, Sky: ChristmasSky, Icon: SnowflakeIcon },
  newyear: { Hat: PartyHat, Sky: Fireworks, Icon: SparkleIcon },
}

// The visitor's "hide decorations" choice, shared by every toggle on the page
// (top bar and mobile menu) and persisted.
const listeners = new Set<() => void>()
const readHidden = () => {
  try { return localStorage.getItem(SEASON_DECOR_KEY) === 'off' } catch { return false }
}
let hidden = readHidden()
const setHidden = (next: boolean) => {
  hidden = next
  try {
    if (next) localStorage.setItem(SEASON_DECOR_KEY, 'off')
    else localStorage.removeItem(SEASON_DECOR_KEY)
  } catch { /* storage blocked: the choice holds for this page */ }
  listeners.forEach(fn => fn())
}
const subscribeHidden = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }

const subscribeVisibility = (fn: () => void) => {
  document.addEventListener('visibilitychange', fn)
  return () => document.removeEventListener('visibilitychange', fn)
}
const REDUCED = '(prefers-reduced-motion: reduce)'
const subscribeReduced = (fn: () => void) => {
  const mq = window.matchMedia(REDUCED)
  mq.addEventListener('change', fn)
  return () => mq.removeEventListener('change', fn)
}

export default function Decor({ season, placement }: { season: Season, placement: 'topbar' | 'drawer' }) {
  const isHidden = useSyncExternalStore(subscribeHidden, () => hidden)
  const paused = useSyncExternalStore(subscribeVisibility, () => document.hidden)
  const reduced = useSyncExternalStore(subscribeReduced, () => window.matchMedia(REDUCED).matches)
  const [toggle, setToggle] = useState<HTMLButtonElement | null>(null)
  const { Hat, Sky, Icon } = DECOR[season]

  // The decorations draw into the top bar this toggle sits in: the hat into its
  // brand, the ambient layer into the bar itself (clipped to it, behind its
  // content). The bar's markup is static, so the portals never move.
  const bar = placement === 'topbar' ? toggle?.closest('.topbar') ?? null : null
  const brand = bar?.querySelector('.brand') ?? null

  // The numbers of the new year light up all over the page (yearSparks.ts), once per page.
  const sparks = season === 'newyear' && bar != null && !isHidden && !reduced
  useEffect(() => (sparks ? startYearSparks(celebratedYear(new Date())) : undefined), [sparks])

  const label = isHidden ? 'Show seasonal decorations' : 'Hide seasonal decorations'
  return (
    <>
      <button
        ref={setToggle}
        type="button"
        className={`theme-toggle season-toggle${isHidden ? ' is-off' : ''}`}
        onClick={() => setHidden(!isHidden)}
        aria-label={label}
        title={label}
      >
        <Icon />
      </button>
      {bar && !isHidden && (
        <>
          {brand && createPortal(
            <Hat year={celebratedYear(new Date())} />,
            brand,
          )}
          {!reduced && createPortal(
            <div className={`season-layer season-layer-${season}`} aria-hidden="true" data-paused={paused ? '' : undefined}>
              <Sky paused={paused} />
            </div>,
            bar,
          )}
        </>
      )}
    </>
  )
}

// The sleigh crosses the top bar once, a few seconds after the page loads, and
// again every few minutes while the tab is visible.
const FIRST_FLIGHT_MS = 8_000
const NEXT_FLIGHT_MS = 5 * 60_000

function ChristmasSky({ paused }: { paused: boolean }) {
  const [flying, setFlying] = useState(false)
  const flights = useRef(0)
  useEffect(() => {
    if (paused || flying) return
    const timer = window.setTimeout(() => {
      flights.current += 1
      setFlying(true)
    }, flights.current === 0 ? FIRST_FLIGHT_MS : NEXT_FLIGHT_MS)
    return () => window.clearTimeout(timer)
  }, [paused, flying])
  return (
    <>
      <Snowfall />
      {flying && (
        <div className="season-flight" onAnimationEnd={e => { if (e.target === e.currentTarget) setFlying(false) }}>
          <span className="season-sleigh"><Sleigh /></span>
        </div>
      )}
    </>
  )
}

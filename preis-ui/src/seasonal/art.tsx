import { type CSSProperties } from 'react'

// Seasonal artwork, drawn in the app's own idiom: small filled shapes where
// they sit on the filled logo mark (the hats), fine 1px-ish lines everywhere
// else, colored from the theme tokens in seasonal.css. Every piece here is
// decorative: the containers that hold it are aria-hidden and pointer-events
// none.

type Vars = CSSProperties & Record<`--${string}`, string>

// Straight rays around the origin, `n` of them from radius r0 to r1.
const rays = (n: number, r0: number, r1: number, turn = 0) =>
  Array.from({ length: n }, (_, i) => {
    const a = ((i / n) + turn) * Math.PI * 2
    const c = Math.cos(a), s = Math.sin(a)
    return `M${(c * r0).toFixed(2)} ${(s * r0).toFixed(2)}L${(c * r1).toFixed(2)} ${(s * r1).toFixed(2)}`
  }).join('')

const FLAKE_ARM = 'M0 -5V5M-1.5 -4L0 -2.7L1.5 -4M-1.5 4L0 2.7L1.5 4'

function Flake() {
  return (
    <svg viewBox="-6 -6 12 12" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round">
      <path d={FLAKE_ARM} />
      <path d={FLAKE_ARM} transform="rotate(60)" />
      <path d={FLAKE_ARM} transform="rotate(120)" />
    </svg>
  )
}

// Toggle icons, matching the 24px / 2-stroke line icons of the top bar.
export function SnowflakeIcon() {
  const arm = 'M12 2.5v19M9.4 4.4L12 6.6l2.6-2.2M9.4 19.6L12 17.4l2.6 2.2'
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={arm} />
      <path d={arm} transform="rotate(60 12 12)" />
      <path d={arm} transform="rotate(120 12 12)" />
    </svg>
  )
}

const SPARKLE = 'M12 2.5c.7 5 2.5 6.8 7.5 7.5-5 .7-6.8 2.5-7.5 7.5-.7-5-2.5-6.8-7.5-7.5 5-.7 6.8-2.5 7.5-7.5z'

export function SparkleIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
      <path d={SPARKLE} transform="translate(0 2)" />
      <path d="M19 3v3M17.5 4.5h3" strokeLinecap="round" />
    </svg>
  )
}

// The hats render their own positioned wrappers inside the top bar's brand.
// A santa hat that drops onto the logo mark and settles at a tilt.
export function SantaHat() {
  return (
    <span className="season-hat" aria-hidden="true">
    <svg viewBox="0 0 24 20">
      <path className="season-hat-body" d="M3.5 15.5C4 9.5 8 4.6 13.6 4.2c4-.3 6.8 2.2 7.4 6.2l-2.1.5c-.6-2-2-3-3.7-2.5-1.6.6-1.5 4 -.4 7.1z" />
      <rect className="season-hat-trim" x="2" y="13.6" width="14.6" height="4.6" rx="2.3" />
      <circle className="season-hat-trim" cx="20" cy="11.6" r="2.4" />
    </svg>
    </span>
  )
}

// A party hat for the New Year set, with the year it celebrates beside the
// wordmark.
export function PartyHat({ year }: { year: number }) {
  return (
    <>
      <span className="season-hat season-hat-newyear" aria-hidden="true">
      <svg viewBox="0 0 16 20">
        <path className="season-hat-body" d="M2.6 17.4L8.2 2.6l5.6 14.8c-3.6 1.3-7.6 1.3-11.2 0z" />
        <circle className="season-hat-trim" cx="7" cy="10.2" r="1" />
        <circle className="season-hat-trim" cx="9.8" cy="13.4" r="1" />
        <circle className="season-hat-trim" cx="6.2" cy="15.2" r="1" />
        <circle className="season-hat-pom" cx="8.2" cy="2.4" r="2" />
      </svg>
      </span>
      <span className="season-year" aria-hidden="true">{year}</span>
    </>
  )
}

// Snowfall: a dozen at most, each with its own column, size, pace and phase.
// [left %, size px, duration s, delay s, drift px, opacity]
const FLAKES: ReadonlyArray<readonly [number, number, number, number, number, number]> = [
  [4, 7, 13, 0, 10, 0.55],
  [13, 5, 16, 6, -8, 0.4],
  [24, 8, 14, 3, 12, 0.5],
  [36, 6, 17, 9, -10, 0.38],
  [47, 7, 15, 1.5, 8, 0.48],
  [58, 5, 18, 7.5, -12, 0.36],
  [67, 8, 13.5, 4.5, 10, 0.5],
  [77, 6, 16.5, 11, -6, 0.42],
  [86, 7, 14.5, 2.5, 9, 0.5],
  [95, 5, 17.5, 8, -9, 0.4],
]

export function Snowfall() {
  return (
    <>
      {FLAKES.map(([x, s, d, delay, drift, o]) => (
        <span
          key={x}
          className="season-flake"
          style={{ left: `${x}%`, width: s, height: s, '--d': `${d}s`, '--delay': `-${delay}s`, '--drift': `${drift}px`, '--o': String(o) } as Vars}
        >
          <Flake />
        </span>
      ))}
    </>
  )
}

// One reindeer drawing a sleigh, as a soft filled silhouette facing right.
export function Sleigh() {
  return (
    <svg viewBox="0 0 52 18" fill="currentColor" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
      {/* sleigh: runner, body, its rider and the reins */}
      <path d="M1 15.6h15.4c1.8 0 3-1 3.2-2.4" fill="none" strokeWidth="1" />
      <path d="M6 13.2v2.4M13 13.2v2.4" fill="none" strokeWidth="0.8" />
      <path d="M2.6 13.2L3.4 8.2h6.4l1.4 2.4h4c1 0 1.7-.6 1.9-1.6l.8.2c-.1 2.3-1.2 4-3.4 4z" strokeWidth="0.4" />
      <path d="M4.6 8.6c0-2.2 1.2-3.3 2.7-3.3s2.7 1.1 2.7 3.3z" stroke="none" />
      <circle cx="7.3" cy="3.9" r="1.35" stroke="none" />
      <path d="M6 3.2c.3-1.5 1.5-2.3 2.9-2l.9 1-1.5.1c-.5 0-.8.4-.9.9z" stroke="none" />
      <circle cx="10.1" cy="2.3" r="0.6" stroke="none" />
      <path d="M16.6 10.6C22 9.6 30 9.4 41 9.6" fill="none" strokeWidth="0.5" />
      {/* reindeer, mid-gallop */}
      <g transform="translate(25 0)">
        <ellipse cx="12" cy="10" rx="7" ry="2.9" stroke="none" />
        <path d="M16.6 8.6L19.6 3.8l2.2 1.1-2.6 5.6z" stroke="none" />
        <ellipse cx="22" cy="4.6" rx="2.6" ry="1.4" transform="rotate(12 22 4.6)" stroke="none" />
        <path d="M21 3.6L20.1 0.8M20.6 2.2l-1.8-.9M22 3.5l.9-2.7M22.5 2.1l1.6-.8" fill="none" strokeWidth="0.75" />
        <path d="M17 11.4l3.6 2.4 1.4 2.6M15.6 12l2.6 3.6M7.4 11.6L3.4 13.8M8.6 12.2L5 15.9" fill="none" strokeWidth="1.1" />
        <path d="M5.4 9.2L4 7.8" fill="none" strokeWidth="1.1" />
      </g>
    </svg>
  )
}

const BURST_OUTER = rays(12, 6.5, 12.5)
const BURST_INNER = rays(8, 2.6, 5, 1 / 16)

function Burst() {
  return (
    <svg viewBox="-16 -16 32 32" fill="none" strokeLinecap="round">
      <path className="season-burst-outer" d={BURST_OUTER} strokeWidth="1.1" />
      <path className="season-burst-inner" d={BURST_INNER} strokeWidth="1.1" />
    </svg>
  )
}

// Fireworks: three small bursts on long, offset cycles, so one blooms every
// few seconds and most of the time the bar is still.
// [left %, top px, size px, duration s, delay s, tone]
const BURSTS: ReadonlyArray<readonly [number, number, number, number, number, string]> = [
  [31, 4, 34, 17, 3, 'accent'],
  [63, 2, 30, 21, 9, 'amber'],
  [88, 6, 32, 19, 15, 'green'],
]

// [left %, top px, size px, duration s, delay s]
const SPARKLES: ReadonlyArray<readonly [number, number, number, number, number]> = [
  [9, 10, 7, 5.5, 0],
  [21, 38, 6, 6.5, 2],
  [45, 8, 6, 7, 4.5],
  [55, 40, 7, 6, 1],
  [76, 12, 6, 7.5, 3.5],
  [96, 36, 7, 6.5, 5.5],
]

export function Fireworks() {
  return (
    <>
      {BURSTS.map(([x, y, s, d, delay, tone]) => (
        <span
          key={x}
          className={`season-burst season-tone-${tone}`}
          style={{ left: `${x}%`, top: y, width: s, height: s, '--d': `${d}s`, '--delay': `${delay}s` } as Vars}
        >
          <Burst />
        </span>
      ))}
      {SPARKLES.map(([x, y, s, d, delay]) => (
        <span
          key={x}
          className="season-sparkle"
          style={{ left: `${x}%`, top: y, width: s, height: s, '--d': `${d}s`, '--delay': `-${delay}s` } as Vars}
        >
          <svg viewBox="4 2 16 16" fill="currentColor"><path d={SPARKLE} /></svg>
        </span>
      ))}
    </>
  )
}

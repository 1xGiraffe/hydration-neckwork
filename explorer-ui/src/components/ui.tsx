/* eslint-disable react-refresh/only-export-components -- shared atoms + formatters module */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, FocusEvent as ReactFocusEvent, ReactNode, KeyboardEvent, MouseEvent, PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { Link, paths, assetChipHref, navigate, prefetchRoute } from '../router'
import type { AccountRef, AssetOrigin, AssetRef, FailureReason, FeePayment } from '../types'
import { parseUtcTimestamp, tsDate, tsDateTime, utcDay } from '../utils/time'
import { useMediaQuery } from '../hooks/useMediaQuery'
import { voteSideLabel } from '../utils/voteRows'
import { textOfArg } from '../utils/bytesText'
import { BIL_ACTION_FILTERS, BOND_LABELS, CAT, JUICER_LABELS, LIQ_LABELS, MM_LABELS, OTC_LABELS, intentLabel } from './activityColors'
import { ZoomReset, ZoomSelection, bracketToView, fracOfTime, useChartZoom, useZoomRefine } from './chartZoom'
import type { RefinedSeries } from './chartZoom'
import { resolveTag, useTagMapVersion } from '../userTags'
import type { ResolvedTag } from '../userTags'
import { useTagScope } from './tagScopeContext'

/* ============ shared formatters ============ */
// One formatter per shape: `toLocaleString` with options builds a new one on every
// call, about 40 times the cost of formatting with one that exists. Made on first use,
// because the first one a page makes also loads the number rules, which can wait until
// after the first paint.
const formatter = (options?: Intl.NumberFormatOptions) => {
  let f: Intl.NumberFormat | undefined
  return (v: number) => (f ??= new Intl.NumberFormat('en-US', options)).format(v)
}
const fmtInt = formatter()
const fmtWhole = formatter({ maximumFractionDigits: 0 })
const fmtMax2 = formatter({ maximumFractionDigits: 2 })
const fmtCents = formatter({ minimumFractionDigits: 2, maximumFractionDigits: 2 })
const fmtSubDollar = formatter({ minimumFractionDigits: 2, maximumFractionDigits: 6 })
const fmtSig15 = formatter({ maximumSignificantDigits: 15 })
const SUBSCRIPT = '₀₁₂₃₄₅₆₇₈₉'
const subscript = (n: number) => String(n).split('').map(d => SUBSCRIPT[+d]).join('')

// Subscript-zero notation for very small prices (CoinGecko / DexTools style):
//   0.0000007191 → "0.0₅7191"  (1 shown zero + 5 collapsed zeros)
function tinyPrice(price: number): string {
  const leadingZeros = -Math.floor(Math.log10(price)) - 1
  const factor = 10 ** (leadingZeros + 4)
  let sig = String(Math.round(price * factor))
  // Rounding can bump us up a power of 10 (9.9999e-7 → "10000"); fall back to plain.
  if (sig.length !== 4) return price.toFixed(leadingZeros + 4).replace(/\.?0+$/, '')
  sig = sig.replace(/0+$/, '') || '0'
  return '0.0' + subscript(leadingZeros - 1) + sig
}

// Graduated price precision, mirroring preis-ui's formatPrice (without the $ prefix).
function priceStr(price: number): string {
  if (price <= 0) return '0'
  // One decimal in the hundreds, none when it is zero ($800, not $800.0); a value that
  // rounds up to 1,000 takes the thousands form ($1,000, not $1000.0).
  if (price >= 999.95) return fmtWhole(price)
  if (price >= 100) return price.toFixed(1).replace(/\.0$/, '')
  if (price >= 1) return price.toFixed(2)
  if (price >= 0.01) return price.toFixed(4)
  if (price >= 0.001) return price.toPrecision(4).replace(/\.?0+$/, '')
  return tinyPrice(price)
}

// Collapse large magnitudes (≥ 1e6) into M/B/T/Q suffixes: 44.1B, 1.2T.
// Beyond quadrillion, fall back to scientific notation (e.g. 1.05e+18).
const BIG_UNITS = ['M', 'B', 'T', 'Q']
// ~3 significant digits: 4.87 · 40 · 112 · 537 (trailing zeros trimmed).
const sig3 = (n: number) => (n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2)).replace(/\.0+$|(\.\d*[1-9])0+$/, '$1')
// Round to 3 significant digits BEFORE picking a unit tier, so a value in the
// carry band tiers up (999.6M → "1B") instead of rendering as "1000M".
const round3 = (n: number) => Number(n.toPrecision(3))
function compact(v: number): string {
  let n = round3(v / 1e6)
  let u = 0
  while (n >= 1000 && u < BIG_UNITS.length - 1) { n /= 1000; u++ }
  if (n >= 1000) return v.toExponential(2)
  return sig3(n) + BIG_UNITS[u]
}

// Spread into every input in the explorer. Nothing here is a credential — the
// only identity is a wallet — so a password manager has nothing to offer, and its
// overlay actively obstructs the fields that matter (addresses, amounts, hex).
// autoComplete alone is widely ignored by managers, hence the vendor opt-outs:
// data-1p-ignore (1Password), data-lpignore (LastPass), data-bwignore
// (Bitwarden), data-form-type (Dashlane). Autocorrect and spellcheck go too;
// they only ever mangle an address.
export const noAutofill = {
  autoComplete: 'off',
  autoCorrect: 'off',
  autoCapitalize: 'off',
  spellCheck: false,
  'data-1p-ignore': '',
  'data-lpignore': 'true',
  'data-bwignore': 'true',
  'data-form-type': 'other',
} as const

// The explorer-wide rough display scale for rounded numbers: ~3 significant
// digits with k/M/B/T/Q compaction — 500 · 537 · 4.87k · 40k · 112k · 4.59M.
// Values below 1 keep ~3 significant decimals (0.12 · 0.0034), and very small
// fractions collapse into the subscript-zero price notation (0.0₅7191) so
// high-decimal assets stay readable. Precision belongs in F.exact (tooltips,
// detail surfaces).
export function compactAmount(v: number): string {
  if (!Number.isFinite(v)) return '—'
  const sign = v < 0 ? '-' : ''
  const a = Math.abs(v)
  if (a === 0) return '0'
  // Tier on the rounded value so 999.6k reads "1M", not "1000k" (round3 stays
  // off the sub-1 paths — tinyPrice needs the unrounded fraction).
  const r = a >= 1 ? round3(a) : a
  if (r >= 1e6) return sign + compact(r)
  if (r >= 1000) return sign + sig3(r / 1000) + 'k'
  if (r >= 1) return sign + sig3(r)
  if (a >= 0.001) return sign + parseFloat(a.toPrecision(3)).toString()
  return sign + tinyPrice(a)
}
function compactCount(v: number): string {
  if (!Number.isFinite(v)) return '0'
  const abs = Math.abs(v)
  if (abs >= 1e6) return compact(v)
  if (abs >= 1e3) return (v / 1e3).toFixed(1).replace(/\.0$/, '') + 'k'
  return fmtInt(Math.round(v))
}
export const F = {
  int: (n: number) => fmtInt(Number.isFinite(n) ? n : 0),
  count: compactCount,
  shortHash: (h?: string | null) => !h ? '—' : h.length > 18 ? h.slice(0, 8) + '…' + h.slice(-6) : h,
  shortAddr: (a?: string | null) => !a ? '—' : a.length > 14 ? a.slice(0, 6) + '…' + a.slice(-5) : a,
  // Rough display amount (see compactAmount). Reach for F.exact only where a
  // surface exists to show precision (tooltips, copyable detail values).
  amount: (raw: string | null | undefined, dec: number) => {
    if (raw == null || raw === '') return '—'
    return compactAmount(Number(raw) / 10 ** dec)
  },
  // Full-precision counterpart for tooltips/detail: grouped, decimals kept.
  exact: (raw: string | null | undefined, dec: number) => {
    if (raw == null || raw === '') return '—'
    const v = Number(raw) / 10 ** dec
    if (!Number.isFinite(v)) return '—'
    if (v >= 1e3) return fmtMax2(v)
    if (v === 0) return '0'
    if (v >= 1) return v.toFixed(4)
    return v.toFixed(6)
  },
  num: (raw: string | null | undefined, dec: number): number => {
    if (raw == null || raw === '') return 0
    const v = Number(raw) / 10 ** dec
    return Number.isFinite(v) ? v : 0
  },
  // The EXACT amount by string math on the raw integer — no digit is ever rounded
  // away (routing through Number would lose precision past 2^53, and 128-bit
  // amounts exist). Grouped for reading; hover/copy surfaces only.
  preciseAmount: (raw: string | null | undefined, dec: number): string => {
    const plain = F.preciseAmountPlain(raw, dec)
    if (plain === '—') return plain
    const neg = plain.startsWith('-')
    const [int, frac] = (neg ? plain.slice(1) : plain).split('.')
    const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
    return (neg ? '-' : '') + grouped + (frac ? '.' + frac : '')
  },
  // Ungrouped counterpart for the clipboard: a plain parseable number string.
  preciseAmountPlain: (raw: string | null | undefined, dec: number): string => {
    if (raw == null || raw === '' || !/^-?\d+$/.test(raw)) return '—'
    const neg = raw.startsWith('-')
    const digits = (neg ? raw.slice(1) : raw).padStart(dec + 1, '0')
    const int = digits.slice(0, digits.length - dec) || '0'
    const frac = dec > 0 ? digits.slice(digits.length - dec).replace(/0+$/, '') : ''
    return (neg ? '-' : '') + int + (frac ? '.' + frac : '')
  },
  usd: (v: number | null | undefined) => {
    if (v == null || !Number.isFinite(v)) return '—'
    // Signed values render "-$1.2k", not "$-1200.00" (price-move markers carry
    // a signed delta; debt-heavy nets can dip below zero).
    const sign = v < 0 ? '-' : ''
    const a = Math.abs(v)
    // Tier on the rounded value so $999.6k reads "$1M", not "$1000k".
    const r = a >= 100 ? round3(a) : a
    if (r >= 1e6) return sign + '$' + compact(r)
    if (r >= 1e3) return sign + '$' + sig3(r / 1e3) + 'k'
    if (r >= 100) return sign + '$' + r.toFixed(0)
    return sign + '$' + a.toFixed(2)
  },
  priceUsd: (v: number | null | undefined) => {
    if (v == null || !Number.isFinite(v)) return '—'
    return '$' + priceStr(v)
  },
  pct: (v: number | null | undefined) => {
    if (v == null || !Number.isFinite(v)) return '—'
    const p = v * 100
    return (p >= 0 ? '+' : '') + p.toFixed(2) + '%'
  },
  // An unsigned share of a whole ("62.9%"), for a part measured against its own
  // total — gas used against the gas limit. Not F.pct, which signs its output for
  // price CHANGES: "+62.9%" would read as a movement rather than a fraction.
  share: (v: number | null | undefined) => {
    if (v == null || !Number.isFinite(v)) return '—'
    return (v * 100).toFixed(1) + '%'
  },
  /** The same rendering for a value the API already expresses in percent (0–100). */
  sharePct: (v: number | null | undefined) => {
    if (v == null || !Number.isFinite(v)) return '—'
    return v.toFixed(1) + '%'
  },
  ago: (ts: string, now = Date.now()) => {
    const t = parseUtcTimestamp(ts); if (!Number.isFinite(t)) return '—'
    const s = Math.max(0, Math.floor((now - t) / 1000))
    if (s < 60) return s + 's ago'
    const m = Math.floor(s / 60); if (m < 60) return m + 'm ' + (s % 60) + 's ago'
    const h = Math.floor(m / 60); if (h < 24) return h + 'h ' + (m % 60) + 'm ago'
    const d = Math.floor(h / 24); return d + 'd ' + (h % 24) + 'h ago'
  },
  // The same elapsed time said as a DURATION rather than a moment. A pool row's
  // clock starts when this node first saw the transaction; the block row that
  // replaces it counts from when the chain executed it, which is later by
  // however long it waited. Both are true, and phrasing them identically made
  // the age appear to jump backwards at inclusion — so the pool row says how
  // long it has been waiting, and only the block row says how long ago.
  waiting: (ts: string, now = Date.now()) => {
    const t = parseUtcTimestamp(ts); if (!Number.isFinite(t)) return '—'
    const s = Math.max(0, Math.floor((now - t) / 1000))
    if (s < 60) return s + 's'
    const m = Math.floor(s / 60); if (m < 60) return m + 'm ' + (s % 60) + 's'
    const h = Math.floor(m / 60); return h + 'h ' + (m % 60) + 'm'
  },
  datetime: (ts: string) => {
    const t = parseUtcTimestamp(ts); if (!Number.isFinite(t)) return ts
    const d = new Date(t)
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
    const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
    const p = (n: number) => String(n).padStart(2, '0')
    return `${days[d.getUTCDay()]} ${p(d.getUTCDate())} ${mon[d.getUTCMonth()]} ${d.getUTCFullYear()} · ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC`
  },
}

// The chart's time axis: parsed timestamps and [t0, span], but ONLY when every
// point has a parseable, non-decreasing date with a positive overall span. Null
// tells the caller to fall back to index spacing. viewFractions (the line) and
// the event markers both key off this one guard so they always share an x axis.
function timeAxisSpan(n: number, dates?: string[]): { ts: number[]; t0: number; span: number } | null {
  if (!dates || dates.length !== n) return null
  const ts = dates.map(parseUtcTimestamp)
  const span = ts[n - 1] - ts[0]
  if (!(span > 0)) return null
  for (let i = 0; i < n; i++) if (!Number.isFinite(ts[i]) || (i > 0 && ts[i] < ts[i - 1])) return null
  return { ts, t0: ts[0], span }
}

/**
 * Per-point x fraction (0..1) across an explicit time DOMAIN — the zoom window, not the
 * drawn data's extent. Those differ whenever a refined series does not start and
 * end exactly on the window's edges, and drawing the line on one domain while
 * placing the selection shade on the other is precisely the mismatch that put
 * earlier drag labels a bucket off. One domain, one answer.
 */
function viewFractions(n: number, dates: string[] | undefined, view: { from: number; to: number }): number[] {
  const axis = timeAxisSpan(n, dates)
  if (!axis) return Array.from({ length: n }, (_, i) => (n > 1 ? i / (n - 1) : 0))
  const span = view.to - view.from
  if (!(span > 0)) return axis.ts.map(() => 0)
  return axis.ts.map(t => (t / 1000 - view.from) / span)
}

/* ============ reveal the rounded figure, then copy it ============ */

// See first, copy second. Every display number in the explorer is rounded to
// the shared rough scale (compactAmount), so "4.45k" is never the value — it is
// a reading of it. Hovering the figure (or a first tap, where hover doesn't
// exist) reveals what was rounded away in a chip anchored to it, with a "click
// to copy" hint; only a click made WHILE the chip is showing copies, and the
// chip confirms in place ("Copied ✓").
//
// The chip is portaled to <body> in viewport coordinates so a 25-digit figure
// escapes whatever clips its host (treemap tiles, ellipsised cells, the table's
// own overflow), and pointer-events:none keeps the click on the figure itself,
// which stops propagation — most of these numbers sit inside a clickable row, a
// tile button or a card link, and a copy must never navigate or toggle.
//
// `data-no-hover` suppresses the global hover card while the pointer rests on
// the figure (HoverCard checks the target's ancestors), so an amount inside an
// activity row reveals its value instead of opening a 360px card on top of it.
function ExactChip({ rect, full, done }: { rect: DOMRect; full: string; done: boolean }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number; below: boolean } | null>(null)
  // Measured, not estimated: the chip is as wide as the figure it carries, and a
  // fixed clamp either detaches a right-edge number's chip on a 390px screen or
  // lets a long one run off the left. Flips below its anchor when there is no
  // room above, so a figure in the first rows never hides behind the sticky topbar.
  useLayoutEffect(() => {
    const n = ref.current
    if (!n) return
    const w = n.offsetWidth, h = n.offsetHeight
    const half = Math.min(w / 2, window.innerWidth / 2 - 12)
    const below = rect.top - h - 7 < 8
    setPos({
      left: Math.round(Math.min(Math.max(rect.left + rect.width / 2, half + 12), window.innerWidth - half - 12)),
      top: Math.round(below ? rect.bottom + 7 : rect.top - 7),
      below,
    })
  }, [rect, full, done])
  return createPortal(
    <span
      ref={ref}
      className={'exact-tip' + (pos?.below ? ' below' : '')}
      role="status"
      style={{ left: pos?.left ?? rect.left, top: pos?.top ?? rect.top, visibility: pos ? undefined : 'hidden' }}
    >
      {done ? 'Copied ✓' : <>{full}<span className="exact-hint">click to copy</span></>}
    </span>,
    document.body,
  )
}

export function CopyValue({ full, plain, children }: { full: string; plain: string; children: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null)
  const hovering = useRef(false)
  const [rect, setRect] = useState<DOMRect | null>(null) // non-null = chip open
  const [done, setDone] = useState(false)
  const open = () => setRect(ref.current?.getBoundingClientRect() ?? null)
  const close = () => { setRect(null); setDone(false) }
  // The chip is placed in viewport coordinates and does not track its anchor, so
  // a scroll (or a resize) dismisses it rather than leaving it stranded — these
  // figures live in long tables, unlike the treemap this pattern started in.
  useEffect(() => {
    if (!rect) return
    const off = () => { hovering.current = false; close() }
    window.addEventListener('scroll', off, true)
    window.addEventListener('resize', off)
    return () => { window.removeEventListener('scroll', off, true); window.removeEventListener('resize', off) }
  }, [rect])
  return (
    <span
      ref={ref}
      className="copyamt"
      data-no-hover=""
      onMouseEnter={() => { hovering.current = true; open() }}
      onMouseLeave={() => { hovering.current = false; close() }}
      onClick={e => {
        e.stopPropagation(); e.preventDefault()
        if (!rect) return open() // touch: the first tap reveals, never copies
        void navigator.clipboard?.writeText(plain)
        setDone(true)
        // A hover keeps the chip (mouseleave will close it); a tap has no leave
        // event, so the confirmation dismisses itself.
        setTimeout(() => { if (hovering.current) setDone(false); else close() }, 1400)
      }}
    >
      {children}
      {rect && <ExactChip rect={rect} full={full} done={done} />}
    </span>
  )
}

// Every rendered figure carries the affordance, including one the rough scale
// happened not to round: a reader cannot tell "100" the rounding from "100" the
// value by looking, so the only way the reveal means anything is if it is always
// there. A number that is already whole simply confirms itself and copies.
//
// A token amount, revealing every digit of the raw integer on hover. String math
// throughout (F.preciseAmount) — a 128-bit amount routed through Number would
// lose the digits this exists to show. A `raw` that is not an integer string (a
// few call sites pass String(someFloat) with decimals 0) has no raw precision to
// promise, so it falls through to the float path.
export function Amt({ raw, dec }: { raw?: string | null; dec: number }) {
  if (raw == null || raw === '') return <>—</>
  const plain = F.preciseAmountPlain(raw, dec)
  if (plain === '—') return <Num v={F.num(raw, dec)} />
  return <CopyValue full={F.preciseAmount(raw, dec)} plain={plain}>{F.amount(raw, dec)}</CopyValue>
}

// The same figure at full display precision, for a DETAIL page — where a list
// shows "500.0" a detail page shows "500.0131", and both should widen to every
// digit behind them on hover and copy on a second click. Detail pages were
// printing F.exact into a bare span, so the one screen a reader opens *to get a
// number off* was the screen they could not take it from.
export function ExactAmt({ raw, dec }: { raw?: string | null; dec: number }) {
  if (raw == null || raw === '') return <>—</>
  const plain = F.preciseAmountPlain(raw, dec)
  if (plain === '—') return <>{F.exact(raw, dec)}</>
  return <CopyValue full={F.preciseAmount(raw, dec)} plain={plain}>{F.exact(raw, dec)}</CopyValue>
}

// A price, which priceStr rounds to a readable number of significant digits —
// so the figure on screen is not the figure behind it, and a reader comparing
// against another venue needs the one behind it.
export function PriceUsd({ v }: { v?: number | null }) {
  if (v == null || !Number.isFinite(v)) return <>—</>
  return <CopyValue full={'$' + v} plain={String(v)}>{F.priceUsd(v)}</CopyValue>
}

// A USD figure. Unlike Amt this can only promise the UN-COMPACTED number, never
// an exact one: the API sends USD as a float it has already valued and rounded,
// so there is no exact source behind "$40k" — the chip widens it to "$40,127.44"
// and copies that, and says nothing about digits nobody has.
function usdFull(v: number): string {
  const a = Math.abs(v)
  return (v < 0 ? '-$' : '$') + (a < 1 ? fmtSubDollar : fmtCents)(a)
}
export function Usd({ v }: { v?: number | null }) {
  if (v == null || !Number.isFinite(v)) return <>—</>
  const full = usdFull(v)
  return <CopyValue full={full} plain={full.replace(/[$,]/g, '')}>{F.usd(v)}</CopyValue>
}

// A plain (already-scaled) quantity — the HDX-denominated dashboards and the
// compact counters, whose API fields are numbers with no raw integer behind them.
// Same promise as Usd: un-compacted, not exact.
// `digits` shows that many significant digits instead of the rough scale — for a
// price or rate, where the rough scale's "1" for 1.003 claims an exact parity the
// order does not state.
export function Num({ v, suffix = '', digits }: { v?: number | null; suffix?: string; digits?: number }) {
  if (v == null || !Number.isFinite(v)) return <>—</>
  // Significant digits, not decimal places: these fields span 201,000,000 HDX and
  // a sub-cent dust balance, and a fixed decimal count reads one of them as "0".
  // Fifteen is what a double actually carries — asking for more prints its noise.
  const full = fmtSig15(v)
  const shown = digits != null ? v.toLocaleString('en-US', { maximumSignificantDigits: digits }) : compactAmount(v)
  // The unit stays outside the copied text — a pasted "1,234.5 HDX" is not a number.
  return <><CopyValue full={full + suffix} plain={String(v)}>{shown}</CopyValue>{suffix}</>
}

// Relative time ("3m ago") that reveals the absolute UTC timestamp on hover.
// Used anywhere a time is shown relative (activity, tables, activity rows).
export function Ago({ ts, now }: { ts: string; now: number }) {
  return <span title={F.datetime(ts)}>{F.ago(ts, now)}</span>
}

// How long a transaction has been sitting in the pool, for rows that have no
// block time yet (see F.waiting for why this is not phrased as "ago").
export function Waiting({ ts, now }: { ts: string; now: number }) {
  return <span title={`Waiting to enter a block since ${F.datetime(ts)}`}>waiting {F.waiting(ts, now)}</span>
}

// When something happened, on any surface that shows a single moment: the
// relative time, linked to what caused it — the extrinsic when there was one,
// else the block, because a block hook (a referendum concluding, a DCA the
// scheduler ran, an XCM arrival) is not an extrinsic. Either target reaches the
// block, so a detail page carrying a moment needs no block row of its own.
export interface Moment {
  blockHeight: number
  extrinsicIndex: number | null
  timestamp: string
}

export function MomentLink({ at, now }: { at: Moment; now: number }) {
  const to = at.extrinsicIndex != null ? paths.extrinsic(`${at.blockHeight}-${at.extrinsicIndex}`) : paths.block(at.blockHeight)
  return <Link to={to} className="hash"><Ago ts={at.timestamp} now={now} /></Link>
}

// Uniform null/empty placeholder for table cells. Always monospace: a bare
// `.muted` dash inherits the cell's font, and the sans-serif em dash glyph is
// visibly wider than the mono one — same character, looks like two symbols.
export function Dash() {
  return <span className="mono muted">—</span>
}

// Explorer-wide amount convention: leading asset icon, then symbol, then the
// amount — the activity-flow "trade leg" reading order. `formatted` overrides
// the default raw-amount formatting for pre-formatted values.
// `link={false}` for hosts that are themselves links (a nested <a> is invalid
// and browsers reparent it).
export function AssetAmount({ asset, raw, formatted, link = true }: { asset: AssetRef; raw?: string | null; formatted?: string; link?: boolean }) {
  // A raw amount reveals its every digit on hover (Amt); a `formatted` one was
  // rounded by the caller from a float it no longer has, so it stays plain text.
  return <span className="trade-leg"><AssetChip asset={asset} link={link} /> <span className="mono">{formatted ?? <Amt raw={raw} dec={asset.decimals} />}</span></span>
}

// The native asset, for the surfaces that render an amount the chain denominates
// in HDX without naming an asset alongside it (a transaction fee, a tip).
export const NATIVE_ASSET: AssetRef = { assetId: 0, iconAssetId: 0, symbol: 'HDX', name: 'Hydration', decimals: 12, parachainId: null }

// A transaction fee, in the asset it was actually charged in.
//
// The chain computes every fee in HDX, but an account can nominate any accepted
// currency to pay in (EVM accounts default to WETH) — so for roughly a fifth of
// fee-paying extrinsics the HDX figure names an asset that never left the
// account. When the API resolved what was really debited (`payment`), that is
// the whole truth of the row and replaces the HDX number; `hdxRaw` carries the
// ordinary HDX-paying case.
//
// Either way it renders as the explorer's amount convention — icon, ticker, then
// the figure — so a fee reads the same whichever asset paid it, and the one that
// is not HDX is legible as such at a glance rather than by its magnitude. A
// converted fee can be small enough to round away entirely, which is what the
// figure's own hover chip (AssetAmount → Amt) exists to show; a native `title`
// here would open a second tooltip over it.
// Whether the extrinsic actually tipped, in whichever asset paid. Surfaces that
// curate their rows (an activity, a swap, a hover card) spend a line on the tip
// only when there is one — most transactions carry none, so an unconditional
// "Tip 0" would be noise, and the extrinsic's own page states it either way.
export function hasTip(payment?: FeePayment | null, hdxTipRaw?: string | null): boolean {
  const raw = payment ? payment.tipAmount : hdxTipRaw
  return raw != null && raw !== '' && !/^0*$/.test(raw)
}

// Whether EVM gas was charged BESIDE the fee (a Dispatcher.dispatch_evm_call, a
// batch of EVM calls) — a second charge the account paid, in its own asset,
// that the fee row does not contain. Shown as its own "EVM gas" line wherever
// the fee is; an Ethereum.transact has no such line, its gas IS the fee row.
export function hasGas(payment?: FeePayment | null): boolean {
  return payment?.gas != null && !/^0*$/.test(payment.gas.amount)
}

export function FeeAmount({ payment, hdxRaw, part = 'fee', link = true }: {
  payment?: FeePayment | null
  hdxRaw?: string | null
  part?: 'fee' | 'tip' | 'gas'
  link?: boolean
}) {
  if (part === 'gas') {
    if (!payment?.gas) return <Dash />
    return <AssetAmount asset={payment.gas.asset} raw={payment.gas.amount} link={link} />
  }
  const asset = payment?.asset ?? NATIVE_ASSET
  // A tip is zero only when there was an HDX figure saying so. An EVM
  // transaction has none — its priority fee is bundled into the gas charge and
  // cannot be separated — so the tip there is unknown, not zero.
  const raw = payment
    ? (part === 'tip' ? payment.tipAmount ?? (hdxRaw != null ? '0' : null) : payment.amount)
    : hdxRaw
  if (raw == null || raw === '') return <Dash />
  return <AssetAmount asset={asset} raw={raw} link={link} />
}

// Short address with the final three characters highlighted.
export function ShortAddr({ addr, full }: { addr: string; full?: boolean }) {
  // A NEAR account can be a name (`alice.near`): short enough to show whole.
  if (addr.length <= 20) return <>{addr}</>
  const head = addr.startsWith('0x') ? addr.slice(0, 6) : addr.slice(0, 4)
  const tail = addr.slice(-5)
  // Everything up to the last three characters carries the colour, and those
  // three the higher contrast — the shape a pill has always had (.addr-pill .a
  // is this same --sky, with .last3 overriding its tail), applied to a bare
  // address too. Inheriting whatever colour surrounds it, a 48-char SS58 in a
  // card header would read as one undifferentiated run of mono.
  const short = <><span className="addr-head">{head}…{tail.slice(0, 2)}</span><span className="last3">{tail.slice(-3)}</span></>
  if (!full) return short
  // `full` renders both forms; ≤720px CSS swaps in the middle-ellipsis one so a
  // 42/48-char EVM/SS58 address never wraps the header (Copy keeps the full value).
  return <>
    <span className="addr-full"><span className="addr-head">{addr.slice(0, -3)}</span><span className="last3">{addr.slice(-3)}</span></span>
    <span className="addr-short">{short}</span>
  </>
}

/* ============ asset logo gradient ============ */
const ASSET_COLORS: Record<string, [string, string]> = {
  HDX: ['#e53e76', '#b454da'], DOT: ['#2C89E9', '#95caff'], USDT: ['#74C742', '#45AC1F'],
  USDC: ['#2C89E9', '#1f5cab'], HOLLAR: ['#b3cf92', '#74C742'], DAI: ['#F7BF06', '#e3ae00'],
  WBTC: ['#F7BF06', '#e3ae00'], iBTC: ['#F7BF06', '#e3ae00'], tBTC: ['#F7BF06', '#e3ae00'], WETH: ['#6e7588', '#a8afc0'],
  vDOT: ['#cc6ef4', '#dfb1f3'], GDOT: ['#2C89E9', '#95caff'], aDOT: ['#cc6ef4', '#dfb1f3'], GLMR: ['#74C742', '#45AC1F'],
  ASTR: ['#ff6868', '#d83b3b'], CFG: ['#dfb1f3', '#cc6ef4'],
}
const PALETTE: [string, string][] = [['#e53e76', '#b454da'], ['#2C89E9', '#95caff'], ['#74C742', '#45AC1F'], ['#cc6ef4', '#dfb1f3'], ['#F7BF06', '#e3ae00'], ['#ff6868', '#d83b3b'], ['#6e7588', '#a8afc0'], ['#b3cf92', '#74C742']]
// Aave aTokens (aUSDC, aUSDT, aEURC…) wrap an underlying token — color them as the
// underlying (aUSDC reads like USDC) rather than hashing the wrapped symbol to a
// distinct color. A curated entry for the aToken itself (e.g. aDOT) still wins.
function underlyingColorSymbol(symbol: string): string {
  return /^a[A-Z]/.test(symbol) ? symbol.slice(1) : symbol
}
function assetGradient(symbol: string): [string, string] {
  if (ASSET_COLORS[symbol]) return ASSET_COLORS[symbol]
  const base = underlyingColorSymbol(symbol)
  if (ASSET_COLORS[base]) return ASSET_COLORS[base]
  let h = 0; for (let i = 0; i < base.length; i++) h = (h + base.charCodeAt(i)) % PALETTE.length
  return PALETTE[h]
}

// A single brand-ish color per asset — the curated color for known tokens, else a
// deterministic palette pick by symbol. Used as the treemap tile fallback when a
// logo's dominant color can't be sampled (see utils/iconColor).
export function assetBrandColor(symbol: string): string {
  return assetGradient(symbol)[0]
}
function AssetLogo({ symbol, size = 20 }: { symbol: string; size?: number }) {
  const [c1, c2] = assetGradient(symbol)
  return <span className="asset-logo" style={{ width: size, height: size, fontSize: size * 0.4, background: `linear-gradient(135deg,${c1},${c2})` }}>{symbol.slice(0, 3)}</span>
}

// Real token icon from the Galactic Council asset-metadata CDN (same source as
// preis-ui), with a gradient-letter fallback on load error.
const ICON_CDN = 'https://cdn.jsdelivr.net/gh/galacticcouncil/intergalactic-asset-metadata@master/v2/polkadot/2034/assets'
function iconUrl(id: number, ext: 'svg' | 'png'): string { return `${ICON_CDN}/${id}/icon.${ext}` }
const METADATA_CDN = 'https://cdn.jsdelivr.net/gh/galacticcouncil/intergalactic-asset-metadata@master/v2'
function originAssetIconUrl(origin: AssetOrigin, ext: 'svg' | 'png'): string | null {
  if (!origin.assetId) return null
  const assetKey = origin.ecosystem === 'ethereum' ? origin.assetId.toLowerCase() : origin.assetId
  return `${METADATA_CDN}/${origin.ecosystem}/${origin.chainId}/assets/${assetKey}/icon.${ext}`
}
export function originChainIconUrl(origin: AssetOrigin): string {
  return `${METADATA_CDN}/${origin.ecosystem}/${origin.chainId}/icon.svg`
}
// jsDelivr can fail a single file it has not mirrored (Acala's chain icon answered
// "Failed to fetch … from GitHub" while every other chain's loaded), so the badge
// falls back to the same file straight from the repository.
const METADATA_RAW = 'https://raw.githubusercontent.com/galacticcouncil/intergalactic-asset-metadata/master/v2'
function originChainIconUrls(origin: AssetOrigin): string[] {
  return [originChainIconUrl(origin), `${METADATA_RAW}/${origin.ecosystem}/${origin.chainId}/icon.svg`]
}

// Hollar-wrapped stablecoins (HUSDC, HUSDT, …) have no icon of their own. preis-ui
// renders them as a composite half-icon: left = HOLLAR (222), right = the wrapped
// underlying (HUSDC → USDC). [leftId, rightId] — mirrors preis-ui COMPOSITE_ICONS.
const COMPOSITE_ICONS: Record<number, [number, number]> = {
  1110: [222, 22],      // HUSDC = HOLLAR + USDC
  1111: [222, 10],      // HUSDT = HOLLAR + USDT
  1112: [222, 1112],    // HUSDS = HOLLAR + USDS (no icon yet → letter half)
  1113: [222, 1000625], // HUSDe = HOLLAR + sUSDe
  4444: [222, 44],      // HEURC = HOLLAR + EURC
}
// Avoid noisy browser-level blocked requests for assets whose CDN icon format is
// known from the current Hydration registry. Missing icons go straight to the
// local gradient fallback; PNG-only icons skip the missing SVG request.
const PNG_ICON_IDS = new Set([
  4, 20, 35, 36, 38, 39, 43, 1000085, 1000189, 1000794, 1000796, 1000809,
  1000286, 1000324, 1000365, 1000397, 1000479, 1000512, 1000524, 1000779,
])
// Assets the CDN genuinely holds nothing for, so a request would only 404. Pool
// share tokens are NOT here any more: one with a single dominant asset borrows its
// icon (the API's iconAssetId), and a multi-asset one draws as a cluster of its
// members (iconAssetIds) — neither asks the CDN for the share id itself.
// stHDX (670) left the set when the CDN gained its icon — the GIGAHDX artwork, byte
// for byte the same file as 67's (checked 2026-10-05: 670 svg 200; every id below
// still 404 on svg and png).
const NO_CDN_ICON_IDS = new Set([
  29, 37, 45, 1112, 1000198, 1000444, 1000746, 1000766, 1000767, 1001034, 1001168,
])
function initialIconMode(srcId: number): 'svg' | 'png' | 'fail' {
  if (NO_CDN_ICON_IDS.has(srcId)) return 'fail'
  if (PNG_ICON_IDS.has(srcId)) return 'png'
  return 'svg'
}

// Composite (Hollar-wrapped) and locally-known-missing assets have no single CDN
// icon to sample a color from — callers should skip them and use a fallback color
// rather than firing a request that only 404s.
export function iconIsSampleable(assetId: number): boolean {
  return !(assetId in COMPOSITE_ICONS) && !NO_CDN_ICON_IDS.has(assetId)
}

// A single CDN <img> with the svg→png→letter fallback chain. The load state is
// reset whenever the resolved icon id changes (a row's AssetIcon is reused across
// re-renders while the underlying asset changes after a data fetch — without the
// reset its `mode` stays stale at 'fail'/'png' and the new asset never re-attempts
// svg, so the icon only appears after a manual refresh).
export function assetIconCandidates(srcId: number, origin?: AssetOrigin | null): string[] {
  const out: string[] = []
  // Like Hydration UI, globally-consensused assets use their canonical origin
  // contract icon. Keep the local Hydration icon as a fallback for incomplete
  // external metadata. Polkadot-origin assets continue using the curated local
  // icon and get only an origin-chain badge.
  // Any ecosystem but Polkadot's is addressed by its own chain and asset key in
  // the shared metadata CDN, and the path shape is the same for all of them
  // (`<ecosystem>/<chain>/assets/<key>/icon.svg`) — so this is keyed on "not the
  // local curated set" rather than on Ethereum by name. That is what lets a
  // cross-chain destination (NEAR, Zcash) carry an icon without a code change per
  // chain: it arrives as an origin like every other foreign asset.
  if (origin && origin.ecosystem !== 'polkadot') {
    for (const ext of ['svg', 'png'] as const) {
      const url = originAssetIconUrl(origin, ext)
      if (url) out.push(url)
    }
  }
  const initial = initialIconMode(srcId)
  if (initial === 'svg') out.push(iconUrl(srcId, 'svg'), iconUrl(srcId, 'png'))
  else if (initial === 'png') out.push(iconUrl(srcId, 'png'))
  return out
}

// Icon URLs that already failed in this page session. The metadata CDN serves each
// icon in one format only (PRIME's Solana-origin icon is PNG-only), so without this
// every row of a feed re-asked the missing SVG and showed a blank icon until its own
// error arrived — 41 failed requests on one asset page. One failure now settles it
// for every later icon of that asset.
const FAILED_ICON_URLS = new Set<string>()

function CdnIcon({ srcId, symbol, size, clip, origin }: { srcId: number; symbol: string; size: number; clip?: 'left' | 'right'; origin?: AssetOrigin | null }) {
  const candidates = assetIconCandidates(srcId, origin).filter(url => !FAILED_ICON_URLS.has(url))
  const sourceKey = `${srcId}:${origin?.ecosystem ?? ''}:${origin?.chainId ?? ''}:${origin?.assetId ?? ''}`
  const [fallback, setFallback] = useState<{ key: string; index: number }>({ key: sourceKey, index: 0 })
  const index = fallback.key === sourceKey ? fallback.index : 0
  const src = candidates[index]
  if (!src) {
    return clip ? null : <AssetLogo symbol={symbol} size={size} />
  }
  const style: React.CSSProperties = clip
    ? { position: 'absolute', top: 0, left: 0, width: size, height: size, borderRadius: '50%', objectFit: 'cover', clipPath: clip === 'left' ? 'inset(0 50% 0 0)' : 'inset(0 0 0 50%)' }
    : { width: size, height: size, borderRadius: '50%', objectFit: 'cover' }
  return <img
    className="asset-logo"
    style={style}
    src={src}
    alt=""
    loading="lazy"
    onError={() => {
      FAILED_ICON_URLS.add(src)
      // The failed URL has just left `candidates`, so the next one already sits at
      // this index; the index only advances while the list cannot shrink under it.
      setFallback(current => ({ key: sourceKey, index: current.key === sourceKey ? current.index : 0 }))
    }}
  />
}

export function AssetIcon({ assetId, iconAssetId, iconAssetIds, symbol, size = 20, parachainId, origin }: { assetId: number; iconAssetId?: number; iconAssetIds?: number[]; symbol: string; size?: number; parachainId?: number | null; origin?: AssetOrigin | null }) {
  // Some assets ship only .svg, others only .png — try svg, then png, then the
  // gradient-letter fallback (same chain as preis-ui). Hollar-wrapped tokens render
  // as a composite half/half icon; aTokens use the icon ID resolved by the API.
  // Keyed on the RESOLVED icon id, so a share token over a Hollar-wrapped stable
  // (2-Pool-HUSDC → HUSDC) inherits the composite instead of falling to the letter.
  const srcId = iconAssetId ?? assetId
  // A pool share token is drawn as its members — the pool IS them, and a multi-asset
  // pool has no single icon it could honestly borrow. Capped at three: past that the
  // circles stop being tellable apart at the sizes these render in.
  const members = iconAssetIds && iconAssetIds.length > 1 ? iconAssetIds.slice(0, 3) : null
  const composite = COMPOSITE_ICONS[srcId] ?? COMPOSITE_ICONS[assetId]
  const chainOrigin = origin ?? (parachainId != null ? { ecosystem: 'polkadot', chainId: String(parachainId), assetId: null } : null)
  const badgeKey = chainOrigin ? `${chainOrigin.ecosystem}:${chainOrigin.chainId}` : ''
  const [badgeFailure, setBadgeFailure] = useState<{ key: string; failures: number }>({ key: badgeKey, failures: 0 })
  const badgeUrls = chainOrigin ? originChainIconUrls(chainOrigin) : []
  const badgeSrc = badgeUrls[badgeFailure.key === badgeKey ? badgeFailure.failures : 0]
  const memberSize = Math.round(size * (members?.length === 3 ? 0.58 : 0.68))
  const body = members ? (
      <span className="asset-logo icon-stack" style={{ display: 'inline-flex', height: size, alignItems: 'center', ['--stack-overlap' as string]: `${-Math.round(memberSize * 0.34)}px` }}>
        {members.map((m, i) => <CdnIcon key={`${m}:${i}`} srcId={m} symbol={symbol} size={memberSize} />)}
      </span>
    ) : composite ? (
      <span className="asset-logo" style={{ position: 'relative', width: size, height: size, borderRadius: '50%', overflow: 'hidden', display: 'inline-block', background: assetGradient(symbol)[0] }}>
        <CdnIcon srcId={composite[0]} symbol={symbol} size={size} clip="left" />
        <CdnIcon srcId={composite[1]} symbol={symbol} size={size} clip="right" />
      </span>
    ) : <CdnIcon srcId={srcId} symbol={symbol} size={size} origin={origin} />
  // A cluster is legitimately wider than one icon, so the box grows with it rather
  // than the members being shrunk to fit — at 20px, three icons squeezed into one
  // icon's width are 8px each and tell nothing apart.
  return <span style={{ position: 'relative', width: members ? undefined : size, height: size, flexShrink: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', verticalAlign: 'middle', lineHeight: 0 }}>
    {body}
    {badgeSrc && <img
      src={badgeSrc} alt="" aria-hidden="true"
      onError={() => setBadgeFailure(current => ({ key: badgeKey, failures: (current.key === badgeKey ? current.failures : 0) + 1 }))}
      style={{ position: 'absolute', right: -2, bottom: -2, width: Math.max(10, Math.round(size * 0.42)), height: Math.max(10, Math.round(size * 0.42)), borderRadius: '50%', border: '1px solid var(--bg)', background: 'var(--bg)', objectFit: 'cover' }}
    />}
  </span>
}

export function AssetChip({ asset, link = true }: { asset: AssetRef; link?: boolean }) {
  const body = <><AssetIcon assetId={asset.assetId} iconAssetId={asset.iconAssetId} iconAssetIds={asset.iconAssetIds} symbol={asset.symbol} parachainId={asset.parachainId} origin={asset.origin} /> {asset.symbol}</>
  return link
    // The id travels beside the link for the hover card: a product's token links to /hdx, which names none.
    ? <Link to={assetChipHref(asset.assetId)} className="asset-chip" data={{ 'data-asset-id': String(asset.assetId) }}>{body}</Link>
    : <span className="asset-chip">{body}</span>
}

// A compact cluster of top-holding token icons shown after an account/tag value.
// Display-only: each icon carries a value tooltip and the cluster opts out of the
// global hover card so sweeping across a dense row never fires a stray preview.
// An account's largest holdings, as one stack. `others` is how many further
// holdings worth more than $10 the stack does not show — the same threshold the
// shown ones pass, so the count means "there is this much more of the same
// kind", not "there are dust balances too".
export function TokenIconRow({ assets, size = 16, others = 0 }: { assets: { asset: AssetRef; valueUsd?: number | null }[]; size?: number; others?: number }) {
  if (!assets.length) return null
  return (
    <span className="token-icons icon-stack" data-no-hover>
      {assets.map(({ asset, valueUsd }) => (
        <span key={asset.assetId} className="token-icons-item" title={valueUsd != null ? `${asset.symbol} — ${F.usd(valueUsd)}` : asset.symbol}>
          <AssetIcon assetId={asset.assetId} iconAssetId={asset.iconAssetId} iconAssetIds={asset.iconAssetIds} symbol={asset.symbol} size={size} parachainId={asset.parachainId} origin={asset.origin} />
        </span>
      ))}
      {others > 0 && (
        <span className="stack-more" title={`${others} more ${others === 1 ? 'holding' : 'holdings'} worth over $10`}>+{others}</span>
      )}
    </span>
  )
}

/* ============ account / module / label pill ============ */
const EMOJI_POOL = ['🦊', '🦉', '🦝', '🦌', '🦢', '🐺', '🦅', '🦜', '🐢', '🐝', '🦋', '🐞', '🦂', '🦓', '🦒', '🦔', '🦇', '🐡', '🦈', '🦭', '🦦', '🐌', '🦗', '🦚', '🦩', '🐿️', '🦫', '🐬', '🦏', '🦛', '🐊', '🦣', '🦤', '🦃', '🦙', '🦥']
function emojiFor(seed: string): string {
  let h = 0; for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0
  return EMOJI_POOL[h % EMOJI_POOL.length]
}

// Spell out the snakewatch identity emoji (e.g. 🦈 → "Shark") for account titles.
const EMOJI_NAMES: Record<string, string> = {
  '🐵': 'Monkey', '🐒': 'Monkey', '🦍': 'Gorilla', '🦧': 'Orangutan', '🐶': 'Dog', '🐕': 'Dog', '🦮': 'Guide Dog', '🐕‍🦺': 'Service Dog', '🐩': 'Poodle', '🐺': 'Wolf', '🦊': 'Fox', '🦝': 'Raccoon',
  '🐱': 'Cat', '🐈': 'Cat', '🐈‍⬛': 'Black Cat', '🦁': 'Lion', '🐯': 'Tiger', '🐅': 'Tiger', '🐆': 'Leopard', '🐴': 'Horse', '🐎': 'Horse', '🦄': 'Unicorn', '🦓': 'Zebra', '🦌': 'Deer',
  '🐮': 'Cow', '🐂': 'Ox', '🐃': 'Buffalo', '🐄': 'Cow', '🐷': 'Pig', '🐖': 'Pig', '🐗': 'Boar', '🐽': 'Pig', '🐏': 'Ram', '🐑': 'Sheep', '🐐': 'Goat', '🐪': 'Camel',
  '🐫': 'Camel', '🦙': 'Llama', '🦒': 'Giraffe', '🐘': 'Elephant', '🦏': 'Rhino', '🦛': 'Hippo', '🐭': 'Mouse', '🐁': 'Mouse', '🐀': 'Rat', '🐹': 'Hamster', '🐰': 'Rabbit', '🐇': 'Rabbit',
  '🐿': 'Chipmunk', '🦔': 'Hedgehog', '🦇': 'Bat', '🐻': 'Bear', '🐻‍❄️': 'Polar Bear', '🐨': 'Koala', '🐼': 'Panda', '🦥': 'Sloth', '🦦': 'Otter', '🦨': 'Skunk', '🦘': 'Kangaroo', '🦡': 'Badger',
  '🐾': 'Paws', '🦃': 'Turkey', '🐔': 'Chicken', '🐓': 'Rooster', '🐣': 'Chick', '🐤': 'Chick', '🐥': 'Chick', '🐦': 'Bird', '🐧': 'Penguin', '🕊': 'Dove', '🦅': 'Eagle', '🦆': 'Duck',
  '🦢': 'Swan', '🦉': 'Owl', '🦩': 'Flamingo', '🦚': 'Peacock', '🦜': 'Parrot', '🐸': 'Frog', '🐊': 'Crocodile', '🐢': 'Turtle', '🦎': 'Lizard', '🐍': 'Snake', '🐲': 'Dragon', '🐉': 'Dragon',
  '🦕': 'Sauropod', '🦖': 'T-Rex', '🐬': 'Dolphin', '🐟': 'Fish', '🐠': 'Fish', '🐡': 'Pufferfish', '🦈': 'Shark', '🐙': 'Octopus', '🐚': 'Shell', '🐌': 'Snail', '🦋': 'Butterfly', '🐛': 'Bug',
  '🐜': 'Ant', '🐝': 'Bee', '🐞': 'Ladybug', '🦗': 'Cricket', '🕷': 'Spider', '🦂': 'Scorpion', '🦟': 'Mosquito', '🦠': 'Microbe', '💐': 'Bouquet', '🌸': 'Blossom', '💮': 'Flower', '🏵': 'Rosette',
  '🌹': 'Rose', '🥀': 'Wilted Rose', '🌺': 'Hibiscus', '🌻': 'Sunflower', '🌼': 'Daisy', '🌷': 'Tulip', '🌱': 'Seedling', '🌲': 'Evergreen', '🌳': 'Tree', '🌴': 'Palm Tree', '🌵': 'Cactus', '🌾': 'Rice',
  '🌿': 'Herb', '☘': 'Shamrock', '🍀': 'Clover', '🍁': 'Maple Leaf', '🍂': 'Fallen Leaf', '🍃': 'Leaf', '🍄': 'Mushroom', '🦔️': 'Hedgehog',
}
export function emojiName(emoji?: string | null): string | null {
  if (!emoji) return null
  return EMOJI_NAMES[emoji] ?? EMOJI_NAMES[emoji.replace(/️/g, '')] ?? null
}

// On <img> error, hide the image and reveal its emoji-glyph fallback sibling
// (mirrors preis-ui's showIconFallback so a dead avatar URL degrades gracefully).
export function showIconFallback(e: React.SyntheticEvent<HTMLImageElement>) {
  e.currentTarget.style.display = 'none'
  const fb = e.currentTarget.nextElementSibling
  if (fb instanceof HTMLElement) fb.style.display = ''
}

// The account's omniwatch/snakewatch identity icon. Same fallback chain as
// preis-ui's OmniwatchIcon: self-authored profile avatar (wallet-login) →
// custom image (e.g. a Discord avatar) → emoji glyph → deterministic
// gradient-letter emoji. `className` styles the emoji <span>; `imgClass`
// styles the rounded image when an avatar/emojiUrl is present. The image is
// decorative (alt=""): the account's name or address always sits beside it.
export function AccountEmoji({ account, className = 'emoji id', imgClass = 'emoji-img', title }: {
  account: { emoji?: string; emojiName?: string; emojiUrl?: string; accountId: string; profile?: { avatarVersion: number } | null }
  className?: string
  imgClass?: string
  title?: string
}) {
  const glyph = account.emoji || emojiFor(account.accountId)
  const name = account.emojiName ?? emojiName(glyph) ?? undefined
  if (account.profile && account.profile.avatarVersion > 0) {
    return (
      <span className={className} style={{ padding: 0, overflow: 'hidden' }} title={title ?? name}>
        <img className={imgClass} src={`/api/explorer/profile-avatar/${encodeURIComponent(account.accountId)}?v=${account.profile.avatarVersion}`} alt="" onError={showIconFallback} />
        <span className="icon-fallback" style={{ display: 'none' }}>{glyph}</span>
      </span>
    )
  }
  if (account.emojiUrl) {
    return (
      <span className={className} style={{ padding: 0, overflow: 'hidden' }} title={title ?? name}>
        <img className={imgClass} src={account.emojiUrl} alt="" title={name} onError={showIconFallback} />
        <span className="icon-fallback" style={{ display: 'none' }}>{glyph}</span>
      </span>
    )
  }
  return <span className={className} title={title ?? name}>{glyph}</span>
}
export function healthFactorDisplay(hf: string): { label: string; cls: string } {
  if (hf === 'unknown') return { label: '—', cls: '' }
  if (hf === 'inf') return { label: 'No debt', cls: '' }
  const v = Number(hf) / 1e18
  if (!Number.isFinite(v)) return { label: '—', cls: '' }
  return { label: v.toFixed(2), cls: v < 1.1 ? 'hf-bad' : v < 1.6 ? 'hf-warn' : 'hf-ok' }
}
export function moduleName(accountId: string): string | null {
  if (!accountId.startsWith('0x6d6f646c')) return null
  const hex = accountId.slice(10)
  let s = ''
  for (let i = 0; i + 1 < hex.length; i += 2) {
    const code = parseInt(hex.slice(i, i + 2), 16)
    if (code >= 32 && code <= 126) s += String.fromCharCode(code); else break
  }
  return s.replace(/[^\x20-\x7e]+$/, '').trim() || null
}

// EVM accounts deep-link by their H160 (clean 0x…40 hex), others by accountId.
export function accountHref(account: AccountRef): string {
  // Always link to the human address — EVM 0x for EVM accounts, Polkadot SS58 for
  // substrate — never the raw public-key hex. getAddress resolves both forms.
  return paths.account(account.address)
}

// A tag's icon: an <img> when the icon is a URL/path (starts with / or http),
// otherwise the value is treated as an emoji glyph.
//
// The container carries no colour of its own: a tag icon wears the same quiet
// circle as an account's avatar emoji, so a row of pills reads as one kind of
// thing. `className` is how a surface with its own icon chrome (the hover card's
// .hc-emoji, the 60px profile avatar) opts into that chrome instead.
export function TagIcon({ icon, title, className = 'emoji id' }: { icon: string; title?: string; className?: string }) {
  const isImg = icon.startsWith('/') || icon.startsWith('http')
  if (isImg) {
    // .emoji-img fills whatever container the class provides, exactly as an
    // account's avatar image does, so the two are never sized differently.
    return <span className={className} style={{ padding: 0, overflow: 'hidden' }} title={title}>
      <img className="emoji-img" src={icon} alt="" loading="lazy" />
    </span>
  }
  return <span className={className} title={title}>{icon || '🏷️'}</span>
}

export function TagGroupPill({ tag }: { tag: { tagId: string; name: string; color: string; icon: string; memberCount: number } }) {
  // The member count is a SIBLING of the name, not nested in it: a pill in a
  // tight cell truncates its name span (see the .addr-pill ellipsis rules), and
  // the count — like the ·xyz member suffix — must outlive that truncation.
  return (
    <Link to={paths.tag(tag.tagId)} className="addr-pill" title={`${tag.name}: all accounts with this tag`}>
      <TagIcon icon={tag.icon} title={tag.name} />
      <span className="tag" style={{ color: tag.color }}>{tag.name}</span>
      {tag.memberCount > 1 ? <span className="tag-member-suffix mono">·{tag.memberCount}</span> : null}
    </Link>
  )
}

// A tag standing in for ONE specific account (AddrPill/ExternalAccountPill's
// resolved label, or a member row wearing its own tag) is ambiguous once that
// tag has more than one member — every one of them would render the exact same
// pill. The last three characters of THIS pill's own address, muted and mono
// like ShortAddr's highlighted tail, says which member it is without spelling
// out the whole address. A tag with ≤1 member (or no known member count, e.g. an
// old cached row) never needs it — it can only ever mean the one account shown.
// Aggregate/member-list surfaces (TagGroupPill, tag member rows) show a member
// COUNT instead and are not affected.
export function tagMemberSuffix(tag: Pick<ResolvedTag, 'memberCount'>, address: string): ReactNode {
  if (!tag.memberCount || tag.memberCount <= 1) return null
  return <span className="tag-member-suffix mono">·{address.slice(-3)}</span>
}

// A resolved tag (system OR user-list) as the primary label: the group's icon
// + name, linking to the tag's combined view (system) or the aggregate page
// (user) — so a viewer's own organization is one click from any pill wearing it.
// `noMemberSuffix` drops the `·xyz` disambiguator (Account.tsx's own
// associations row — the page already names this exact account above, so the
// suffix would be redundant noise, and system tags there carry no
// `memberCount` at all, which would make it inconsistent between a user tag
// and a system tag shown side by side).
// `to` overrides where the pill leads. A tagged account normally opens the group,
// which is what a reader wants from a feed row — but a surface whose whole subject is
// one specific account (close accounts) would lose that account by navigating to its
// group, so it keeps the label and redirects the link.
// `noFocus` (here and on AddrPill) takes the link out of the tab order — for
// pills inside an aria-hidden region (the revenue river's stage), where a tab
// stop would land keyboard focus on content assistive tech cannot see.
export function UserTagPill({ tag, address, noCopy, noMemberSuffix, noFocus, to, isContract }: { tag: ResolvedTag; address: string; noCopy?: boolean; noMemberSuffix?: boolean; noFocus?: boolean; to?: string; isContract?: boolean }) {
  return (
    <span className="addr-wrap">
      <Link to={to ?? paths.tag(tag.id)} tabIndex={noFocus ? -1 : undefined} className="addr-pill" title={to ? `${tag.name}: open account ${address}` : tag.kind === 'user' ? `${tag.name}, from your list “${tag.listName}”` : `${tag.name}: all accounts with this tag`}>
        <TagIcon icon={tag.icon} title={tag.name} />
        <span className="tag" style={tag.color ? { color: tag.color } : undefined}>{tag.name}</span>
        {!noMemberSuffix && tagMemberSuffix(tag, address)}
        <ContractGlyph show={isContract} />
      </Link>
      {!noCopy && <Copy text={address} />}
    </span>
  )
}

// Subtle "this address holds code" marker inside account pills — its own child
// so it survives every label branch (tag pill, module, profile, identity, bare
// address). Non-interactive by design: the global button reset would swallow a
// nested control, and the account page's Contract card is one click away anyway.
export function ContractGlyph({ show }: { show?: boolean }) {
  if (!show) return null
  return <span className="contract-glyph mono" title="Smart contract">{'</>'}</span>
}

// A tag member on another chain: its address, opened in that chain's explorer.
export function ForeignPill({ account }: { account: AccountRef }) {
  const body = <><AccountEmoji account={account} /><span className="a mono"><ShortAddr addr={account.address} /></span></>
  const chain = account.foreign?.chain
  return account.foreign?.url
    ? <a className="addr-pill ext-account" href={account.foreign.url} target="_blank" rel="noopener" title={`${account.address} on ${chain}`} data-no-hover="true">{body}<span className="ext-site">{chain}</span></a>
    : <span className="addr-pill" title={account.address}>{body}</span>
}

export function AddrPill({ account, full, noCopy, noTag, noFocus, tagToAccount }: { account: AccountRef; full?: boolean; noCopy?: boolean; noTag?: boolean; noFocus?: boolean; tagToAccount?: boolean }) {
  useTagMapVersion()   // re-render when the viewer's tag map changes
  // Inside the tag already (its page, or a member's page): the member opens itself.
  const tagScope = useTagScope()
  // See UserTagPill: -1 keeps aria-hidden hosts (the revenue river) out of the tab order.
  const tabIndex = noFocus ? -1 : undefined
  // Priority-resolved tag (the viewer's own lists, in priority order, with
  // the system directory as a slot in that order) is the primary label, matching
  // the Accounts list. `noTag` skips this on tag member lists, where the page
  // context already supplies the group and each row should show the member itself.
  // `tagToAccount` keeps the name but points the link at the account — for a surface
  // that is about this one account rather than the company it keeps. The same
  // happens inside a TagScope of the pill's own tag.
  const resolved = noTag ? null : resolveTag(account)
  // A system account with its own name inside a generic system tag (the Bonds pot in
  // Pallet Pot) wears the tag's face under its own name and opens the account itself.
  if (resolved && resolved.kind === 'system' && account.displayName) {
    return <UserTagPill tag={{ ...resolved, name: account.displayName, memberCount: undefined }} address={account.address} noCopy={noCopy} noFocus={noFocus} to={accountHref(account)} isContract={account.isContract} />
  }
  if (resolved) return <UserTagPill tag={resolved} address={account.address} noCopy={noCopy} noFocus={noFocus} to={tagToAccount || tagScope.has(resolved.id) ? accountHref(account) : undefined} isContract={account.isContract} />
  const mod = moduleName(account.accountId)
  if (mod) {
    return (
      <span className="addr-wrap">
        <Link to={accountHref(account)} tabIndex={tabIndex} className="addr-pill" title={account.address}>
          <span className="emoji">⚙️</span><span className="a">{mod}</span>
          <ContractGlyph show={account.isContract} />
        </Link>
      </span>
    )
  }
  // Self-set profile name: above on-chain identity (the owner signed for it),
  // below tags. Distinct class, and NEVER the ✓ mark — that stays exclusive
  // to registrar-verified identities.
  if (account.profile?.name) {
    return (
      <span className="addr-wrap">
        <Link to={accountHref(account)} tabIndex={tabIndex} className="addr-pill" title={account.address}>
          <AccountEmoji account={account} title="profile" />
          <span className="tag profile-name">{account.profile.name}</span>
          <ContractGlyph show={account.isContract} />
        </Link>
        {!noCopy && <Copy text={account.address} />}
      </span>
    )
  }
  // On-chain identity (Identity.IdentityOf): show the display name (with a small
  // ✓ when judged Reasonable/KnownGood) instead of the shortened address.
  const identity = account.identity
  if (identity?.display) {
    return (
      <span className="addr-wrap">
        <Link to={accountHref(account)} tabIndex={tabIndex} className="addr-pill" title={account.address}>
          <AccountEmoji account={account} title="identity" />
          <span className="tag">{identity.display}</span>
          {identity.verified && <span className="id-verified" title="Verified identity">✓</span>}
          <ContractGlyph show={account.isContract} />
        </Link>
        {!noCopy && <Copy text={account.address} />}
      </span>
    )
  }
  // A verified contract's own name, in the slot the bare address would take —
  // the reason a pill exists is to say WHAT this is, and "GhoToken" says more
  // than 0x531a…f99a. It sits below identity and profile deliberately: those
  // name the actor, this names the code. Never the ✓ (registrar-verified
  // identities only), and always with the address tail, because contract names
  // are not unique — sixteen addresses on this chain are called ERC1967Proxy,
  // and without the suffix every one of them would render the same pill (the
  // same reasoning as tagMemberSuffix above).
  if (account.contractName) {
    return (
      <span className="addr-wrap">
        <Link to={accountHref(account)} tabIndex={tabIndex} className="addr-pill" title={`${account.contractName} — ${account.address}`}>
          <AccountEmoji account={account} title="identity" />
          <span className="tag">{account.contractName}</span>
          <span className="tag-member-suffix mono">·{account.address.slice(-3)}</span>
          <ContractGlyph show={account.isContract} />
        </Link>
        {!noCopy && <Copy text={account.address} />}
      </span>
    )
  }
  return (
    <span className="addr-wrap">
      <Link to={accountHref(account)} tabIndex={tabIndex} className="addr-pill" title={account.address}>
        <AccountEmoji account={account} title="identity" />
        <span className="a mono"><ShortAddr addr={account.address} full={full} /></span>
        <ContractGlyph show={account.isContract} />
      </Link>
      {!noCopy && <Copy text={account.address} />}
    </span>
  )
}

/* ============ call / badges / copy ============ */
export function CallPill({ name }: { name: string }) {
  const [pallet, method = ''] = name.split('.')
  return (
    <span className={`call ${pallet.toLowerCase()}`} title={name}>
      <span className="pallet">{pallet}</span><span className="dot">.</span><span className="method">{method}</span>
    </span>
  )
}
// A `.dl` row (dt + dd) for a decoded dispatch-error reason. The label and its
// docs stack in a column wrapper so they share a left edge — the parent `.dd`
// is a centered flex row, which would otherwise place them side by side.
export function FailureReasonRow({ reason, label = 'Failure reason' }: { reason: FailureReason; label?: string }) {
  return <>
    <div className="dt">{label}</div>
    <div className="dd"><div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
      <span className="mono">{reason.label}</span>
      {reason.docs && <span className="muted">{reason.docs}</span>}
    </div></div>
  </>
}

// The venue one hop of a route trades through. Only Stableswap names a pool, so
// the id is appended only where there is one. Shared by the trade hovercard's route
// and the DCA schedule's planned route so a venue never reads two ways.
// `to` links the badge to the venue's pool page (nested links stay clickable
// inside rowNav rows, same as every other pill).
// The pool page a venue hop resolves to: the Omnipool has its own page, a
// named pool id (stableswap share asset / XYK LP token) has /pool/:id, and
// anything else (OTC, AAVE, HSM…) has no pool page.
export function poolHref(pool: string, poolId?: number | null, poolAddress?: string | null): string | undefined {
  if (pool === 'Omnipool') return paths.omnipool()
  // A concentrated-liquidity pool is its contract, not a share token.
  if (poolAddress) return paths.v3Pool(poolAddress)
  return poolId != null ? paths.pool(poolId) : undefined
}
export function PoolBadge({ pool, poolId, to }: { pool: string; poolId?: number | null; to?: string }) {
  const style = { background: 'color-mix(in srgb, var(--cat-liquidity) 15%, transparent)', color: 'var(--cat-liquidity)' } as const
  const label = <>{pool}{poolId != null ? ` #${poolId}` : ''}</>
  if (to) return <Link to={to} className="badge" style={style}>{label}</Link>
  return <span className="badge" style={style}>{label}</span>
}

// The result of a transaction NOBODY has executed yet. A dry run establishes
// what would happen against current state — informative (22 of 22 predictions
// matched the chain in an overnight sample) but not a fact, and sometimes not
// available at all. So a pool row wears a dashed badge that says "projected",
// and an unjudged one says nothing rather than showing a green tick for an
// outcome nothing established.
// Why the runtime will never include a pool transaction, in the reader's terms.
// `Payment` is the one seen in the wild — a transaction whose account cannot cover
// the fee validates Ok (so the node keeps and gossips it) and only fails when a
// block tries to apply it, which is exactly why the dry run alone reads it as
// "would succeed."
function unincludableText(reason: string | null | undefined): string {
  switch (reason) {
    case 'Payment': return 'the account cannot pay the transaction fee'
    case 'Stale': return 'another transaction already took its place (same nonce)'
    case 'BadProof': return 'the signature is not valid'
    case 'ExhaustsResources': return 'it is too large for a block'
    case 'AncientBirthBlock': return 'it has expired'
    default: return 'Hydration does not accept it'
  }
}

// The result of a pool transaction, told honestly: whether it can enter a block at
// all comes first, and only then what its call would do. A `rejected` transaction
// is never listed in a feed — it reaches this badge on its own detail page — so
// the point here is to replace the dry run's misleading "would succeed" with the
// reason it is stuck. `queued` waits on an earlier nonce; otherwise the dry-run
// projection stands.
export function MempoolResultBadge({ includability, reason, projected, compact }: {
  includability?: 'includable' | 'queued' | 'rejected' | 'unknown'
  reason?: string | null
  projected?: 'ok' | 'fail' | 'unknown'
  compact?: boolean
}) {
  if (includability === 'rejected') {
    return (
      <span className={`badge projected fail${compact ? ' badge-icon' : ''}`} title={`This transaction cannot enter a block: ${unincludableText(reason)}.`}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
        {compact ? null : 'Cannot be included'}
      </span>
    )
  }
  if (includability === 'queued') {
    return (
      <span className={`badge pending${compact ? ' badge-icon' : ''}`} title="An earlier transaction from this account must go through first">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>
        {compact ? null : 'Waiting for an earlier transaction'}
      </span>
    )
  }
  return <ProjectedBadge verdict={projected ?? 'unknown'} compact={compact} />
}

function ProjectedBadge({ verdict, compact }: { verdict: 'ok' | 'fail' | 'unknown'; compact?: boolean }) {
  if (verdict === 'unknown') {
    return <span className="badge projected unknown" title="The result is unknown until the transaction is in a block">?</span>
  }
  const ok = verdict === 'ok'
  const title = ok
    ? 'A test run succeeded, but it has not really run yet'
    : 'A test run failed. The real result can still be different.'
  return (
    <span className={`badge projected ${ok ? 'ok' : 'fail'}`} title={title}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3">
        {ok ? <polyline points="20 6 9 17 4 12" /> : <><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></>}
      </svg>
      {compact ? null : (ok ? 'Would succeed' : 'Would fail')}
    </span>
  )
}

export function StatusBadge({ ok, reason, compact }: { ok: boolean; reason?: string; compact?: boolean }) {
  if (compact) {
    const title = ok ? 'Success' : (reason || 'Failed')
    const label = ok ? 'Success' : 'Failed'
    return ok
      ? <span className="badge ok badge-icon" title={title} aria-label={label}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"><polyline points="20 6 9 17 4 12" /></svg></span>
      : <span className="badge fail badge-icon" title={title} aria-label={label}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg></span>
  }
  return ok
    ? <span className="badge ok"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"><polyline points="20 6 9 17 4 12" /></svg>Success</span>
    : <span className="badge fail" title={reason || undefined}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>Failed</span>
}
// Aye and nay are valence, so they take the green and the red; the split kinds back
// both sides at once (or neither), which is no valence at all, so they keep the vote
// category's own lavender. The words come from the one shared mapping.
export function VoteSideBadge({ side }: { side: string | null | undefined }) {
  const label = voteSideLabel(side)
  const col = label === 'AYE' ? CAT.aye : label === 'NAY' ? CAT.nay : CAT.vote
  const text = label === 'AYE' ? 'var(--green-text)' : label === 'NAY' ? 'var(--red-text)' : col
  return <span className="pill-badge" style={{ color: text, background: `color-mix(in srgb, ${col} 15%, transparent)` }}>{label}</span>
}
export function FinalizedBadge({ finalized }: { finalized: boolean }) {
  return finalized
    ? <span className="badge finalized"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><path d="M9 12l2 2 4-4" /><circle cx="12" cy="12" r="9" /></svg>Finalized</span>
    : <span className="badge pending"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>Pending</span>
}
// Icon-only copy button. The clipboard gives no feedback of its own, so the
// icon flips to a green check for a moment — the same acknowledgement
// CopyTextButton gives, without the label. A re-click while confirmed just
// re-copies and restarts the confirmation window.
export function Copy({ text }: { text: string }) {
  const [done, setDone] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  return (
    <button
      className={`copy${done ? ' done' : ''}`}
      title={done ? 'Copied' : 'Copy'}
      aria-label={done ? 'Copied' : `Copy ${text.length > 16 ? `${text.slice(0, 6)}…${text.slice(-4)}` : text}`}
      onClick={(e) => {
        e.stopPropagation(); e.preventDefault()
        void navigator.clipboard?.writeText(text)
        setDone(true)
        window.clearTimeout(timer.current)
        timer.current = window.setTimeout(() => setDone(false), 1400)
      }}
    >
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        {done
          ? <path d="M20 6L9 17l-5-5" />
          : <><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></>}
      </svg>
    </button>
  )
}

// A labelled copy button, for values worth taking away whole: an encoded call, a JSON
// document. Confirms in place so a click is visibly acknowledged (the clipboard gives no
// other feedback).
export function CopyTextButton({ label, text }: { label: string; text: string }) {
  const [done, setDone] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  return (
    <button
      type="button"
      className={`copy-text-btn${done ? ' done' : ''}`}
      title={`Copy ${label}`}
      onClick={e => {
        e.stopPropagation(); e.preventDefault()
        void navigator.clipboard?.writeText(text)
        setDone(true)
        window.clearTimeout(timer.current)
        timer.current = window.setTimeout(() => setDone(false), 1200)
      }}
    >
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        {done
          ? <path d="M20 6L9 17l-5-5" />
          : <><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></>}
      </svg>
      {done ? 'copied' : label}
    </button>
  )
}

/* ============ charts ============ */
// How far along something is, as a ring: a DCA schedule's spent budget today.
// One geometry, one moving number — the dash length — so the ring reads the same
// at 26px in a table cell and at 72px on a detail page. `pct` null draws the
// track alone, which is what an open-ended schedule has to show: it is running,
// it has no end to be a fraction of.
export function ProgressRing({ pct, size = 46, stroke = 5, color = CAT.tradeDca, label, title }: {
  pct: number | null
  size?: number
  stroke?: number
  color?: string
  label?: ReactNode      // centre text; omit for the small in-table ring
  title?: string
}) {
  const r = (44 - stroke) / 2
  const circumference = 2 * Math.PI * r
  const filled = pct == null ? 0 : Math.max(0, Math.min(100, pct)) / 100
  return (
    <span className="prog-ring" style={{ width: size, height: size }} title={title}>
      <svg viewBox="0 0 44 44" aria-hidden="true">
        <circle className="pr-track" cx="22" cy="22" r={r} strokeWidth={stroke} fill="none" />
        {filled > 0 && <circle
          cx="22" cy="22" r={r} stroke={color} strokeWidth={stroke} fill="none" strokeLinecap="round"
          strokeDasharray={`${(circumference * filled).toFixed(2)} ${circumference.toFixed(2)}`}
          transform="rotate(-90 22 22)"
        />}
      </svg>
      {label != null && <span className="pr-label">{label}</span>}
    </span>
  )
}

export function Sparkline({ data, w = 110, h = 30, change7d }: { data: number[]; w?: number; h?: number; change7d?: number | null }) {
  const id = useId()
  if (!data || data.length < 2) return <Dash />
  const min = Math.min(...data), max = Math.max(...data)
  const sx = w / (data.length - 1), sy = (v: number) => h - 3 - ((v - min) / ((max - min) || 1)) * (h - 6)
  const line = data.map((v, i) => `${i ? 'L' : 'M'} ${(i * sx).toFixed(1)} ${sy(v).toFixed(1)}`).join(' ')
  // Fill the area down to the baseline so it matches the preis-ui sparkline: a
  // gradient that fades from the line colour to transparent at the bottom.
  const area = `${line} L ${((data.length - 1) * sx).toFixed(1)} ${h} L 0 ${h} Z`
  // Up/down semantics mirror preis-ui: prefer the 7D change when supplied
  // (green ≥0 / red <0 / neutral gray when null), else derive from first→last.
  const dir = change7d === undefined ? (data[data.length - 1] >= data[0] ? 1 : -1) : change7d === null ? 0 : change7d >= 0 ? 1 : -1
  const col = dir === 0 ? 'var(--text-low)' : dir > 0 ? 'var(--green)' : 'var(--red)'
  const fillOpacity = dir === 0 ? 0.3 : dir > 0 ? 0.45 : 0.4
  const gid = `spark-${id}`
  return (
    <svg className="spark" viewBox={`0 0 ${w} ${h}`} width={w} height={h} preserveAspectRatio="none">
      <defs>
        <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={col} stopOpacity={fillOpacity} />
          <stop offset="100%" stopColor={col} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#${gid})`} stroke="none" />
      {/* preserveAspectRatio="none" lets a caller stretch this to any box (the
          accounts card gives it the phone's full width); a non-scaling stroke
          keeps the line 1.5px there instead of smearing with the x scale. */}
      <path d={line} fill="none" stroke={col} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

// Crosshair tooltip clamped inside its chart wrap: `left` is re-measured after
// every render so an edge hover can't stick out of the card, which made the
// whole page horizontally scrollable on phones. The clamp has to be measured in
// pixels — a percentage bound cannot know the tooltip's own width, and a wide
// card (date + every band + a total) then overhangs a 390px screen.
// `className` selects the tooltip's own styling: the price charts' single-line
// `apx-tip`, or the dashboard charts' stacked `hdx-tip` (HdxCharts).
export function ChartTip({ xPct, className = 'apx-tip', top, children }: {
  xPct: number; className?: string; top?: number; children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current, wrap = el?.parentElement
    if (!el || !wrap) return
    const half = el.offsetWidth / 2, w = wrap.clientWidth
    const x = w <= half * 2 ? w / 2 : Math.min(Math.max(xPct / 100 * w, half), w - half)
    el.style.left = `${x}px`
  })
  return <div className={className} ref={ref} style={top != null ? { top } : undefined}>{children}</div>
}

/* ============ chart event markers ============ */
// One flagged event on an AreaChart: positioned by `ts` on the same time axis
// the crosshair uses, colored by `kind`, navigating to `href` on click. `tip`
// is the single-marker hover card; clusters list label/value rows instead,
// each carrying the marker's compact `detail` (traded pair / token amount) so
// aggregation never hides the asset context.
export interface ChartMarker { ts: string; kind: string; label: string; valueUsd: number; href: string | null; tip: ReactNode; detail?: ReactNode }

// kind → the same category color the row badge for that activity wears, so a
// marker on the value chart and the row it links to are recognisably one thing.
// Transfers in and out share the movement grey — the label carries the direction,
// and an outgoing transfer is not a bad outcome, just an outgoing one.
const CHART_MARKER_COLORS: Record<string, string> = {
  'transfer-in': CAT.transfer,
  'transfer-out': CAT.transfer,
  swap: CAT.trade,
  liquidity: CAT.liquidity,
  liquidation: CAT.bad,
  dca: CAT.tradeDca,
  'cross-chain': CAT.xcm,
  price: 'var(--text-low)', // neutral: a market move, not an on-chain event
  other: 'var(--text-low)',
}
function markerColor(kind: string): string { return CHART_MARKER_COLORS[kind] ?? 'var(--text-low)' }

export interface ChartMarkerCluster { frac: number; items: ChartMarker[] }

// Group markers that would land within `threshold` of the chart width of a
// cluster's leftmost member into one flag (rendered with a ×N cap), so near-
// coincident events never stack into an unreadable pile. Anchoring on the first
// member bounds each cluster's width — chaining on neighbors would let a run of
// closely spaced events collapse months into one flag. Out-of-range events are
// dropped (a whisker of slack absorbs cache skew at the span's edges); items
// are value-sorted so a cluster's largest event drives its color and click.
function clusterChartMarkers(markers: ChartMarker[], t0: number, span: number, threshold = 0.015): ChartMarkerCluster[] {
  const pts = markers
    .map(m => ({ m, frac: (parseUtcTimestamp(m.ts) - t0) / span }))
    .filter(p => Number.isFinite(p.frac) && p.frac >= -0.01 && p.frac <= 1.01)
    .map(p => ({ m: p.m, frac: Math.min(1, Math.max(0, p.frac)) }))
    .sort((a, b) => a.frac - b.frac)
  const groups: { fracs: number[]; items: ChartMarker[] }[] = []
  for (const p of pts) {
    const last = groups[groups.length - 1]
    if (last && p.frac - last.fracs[0] < threshold) { last.fracs.push(p.frac); last.items.push(p.m) }
    else groups.push({ fracs: [p.frac], items: [p.m] })
  }
  return groups.map(g => ({
    frac: g.fracs.reduce((s, f) => s + f, 0) / g.fracs.length,
    items: [...g.items].sort((a, b) => b.valueUsd - a.valueUsd),
  }))
}

// One marker flag: a subtle dashed drop-line + a cap at the top. With a mouse the
// cap navigates and hover opens the tooltip; on touch (no hover, and a link cap
// would navigate before the tip is ever seen) tapping the cap TOGGLES the tip,
// which carries the link(s). A cluster's tooltip lists every event as its own link.
function ChartMarkerFlag({ cluster, open, onOpen, onClose }: {
  cluster: ChartMarkerCluster; open: boolean; onOpen: () => void; onClose: () => void
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const tipRef = useRef<HTMLDivElement>(null)
  const coarse = useMediaQuery('(hover: none)')
  useLayoutEffect(() => {
    const el = tipRef.current
    const wrap = el?.closest('.apx-wrap') as HTMLElement | null
    if (!el || !wrap) return
    // Same edge-clamping as ChartTip, expressed as a shift from the marker's x
    // (the marker's own box is a zero-width column at the event's time).
    const half = el.offsetWidth / 2, w = wrap.clientWidth, x = cluster.frac * w
    const shift = (w <= half * 2 ? w / 2 : Math.min(Math.max(x, half), w - half)) - x
    el.style.transform = `translateX(calc(-50% + ${shift.toFixed(1)}px))`
  })
  // Touch: dismiss the open tip when the next tap lands outside this marker.
  useEffect(() => {
    if (!open || !coarse) return
    const onDown = (e: Event) => { if (!rootRef.current?.contains(e.target as Node)) onClose() }
    document.addEventListener('pointerdown', onDown)
    return () => document.removeEventListener('pointerdown', onDown)
  }, [open, coarse, onClose])
  const top = cluster.items[0]
  const count = cluster.items.length
  const capLabel = count > 1 ? `×${count}` : null
  // aria-label, not title: the custom tip already opens on hover/focus, and a
  // native title tooltip would pop up overlapping it.
  const title = count > 1 ? `${count} events` : `${top.label} · ${F.usd(top.valueUsd)}`
  const capCls = `apx-mark-cap${capLabel ? ' multi' : ''}`
  // Keep the tip open while focus moves between its links; close on focus-out.
  const onBlur = (e: ReactFocusEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onClose()
  }
  return (
    <div ref={rootRef} data-no-hover className={`apx-mark${open ? ' open' : ''}`} style={{ left: `${(cluster.frac * 100).toFixed(3)}%`, '--mk': markerColor(top.kind) } as CSSProperties}
      onMouseEnter={coarse ? undefined : onOpen} onMouseLeave={coarse ? undefined : onClose}
      onFocus={coarse ? undefined : onOpen} onBlur={coarse ? undefined : onBlur}>
      <span className="apx-mark-line" aria-hidden="true" />
      {coarse
        ? <button type="button" className={capCls} aria-label={title} aria-expanded={open} onClick={() => (open ? onClose() : onOpen())}>{capLabel}</button>
        : top.href
          ? <Link className={capCls} to={top.href} ariaLabel={title}>{capLabel}</Link>
          : <span className={capCls} aria-label={title} tabIndex={0}>{capLabel}</span>}
      {open && (
        <div className="apx-mark-tip" ref={tipRef}>
          {count > 1
            ? cluster.items.map((m, i) => {
              const row = <>
                <span className="t-d">{tsDate(m.ts)}</span>
                <span className="t-k" style={{ color: markerColor(m.kind) }}>{m.label}</span>
                {m.detail && <span className="t-a">{m.detail}</span>}
                <span className="t-p">{F.usd(m.valueUsd)}</span>
              </>
              return m.href
                ? <Link key={i} className="apx-mark-row" to={m.href}>{row}</Link>
                : <div key={i} className="apx-mark-row">{row}</div>
            })
            : <>{top.tip}{coarse && top.href && <Link className="apx-mark-go" to={top.href}>View activity →</Link>}</>}
        </div>
      )}
    </div>
  )
}

// The flags of a chart's markers over a time domain [t0, t0 + span] (ms): clustered,
// one open at a time. `style` insets the layer to a chart's plot area (a y-axis
// gutter); `onOpenChange` lets the chart hide its own crosshair tip while a marker
// tip is open, since the two would overlap at the top edge. Key it by its domain
// so a zoom (a new domain) starts with every tip closed.
export function ChartMarkerLayer({ markers, t0, span, style, className, onOpenChange }: {
  markers: ChartMarker[]; t0: number; span: number; style?: CSSProperties
  /** Extra class on the layer: `lane` centres the caps in a strip under the plot (MultiLineChart's markerLane). */
  className?: string
  onOpenChange?: (open: boolean) => void
}) {
  const [openMark, setOpenMark] = useState<number | null>(null)
  const narrow = useMediaQuery('(max-width: 720px)')
  const clusters = useMemo(() => (span > 0 ? clusterChartMarkers(markers, t0, span, narrow ? 0.045 : 0.015) : []), [markers, t0, span, narrow])
  useEffect(() => { onOpenChange?.(openMark != null) }, [openMark, onOpenChange])
  if (!clusters.length) return null
  return (
    <div className={className ? `apx-marks ${className}` : 'apx-marks'} style={style}>
      {clusters.map((c, i) => (
        <ChartMarkerFlag key={`${c.frac}:${c.items.length}`} cluster={c} open={openMark === i}
          onOpen={() => setOpenMark(i)} onClose={() => setOpenMark(cur => (cur === i ? null : cur))} />
      ))}
    </div>
  )
}

// Area/line chart with an optional target line and a crosshair tooltip on hover.
// `dates` (parallel to `data`) makes the tooltip show the point's date; `valueFmt`
// formats the displayed value (default F.usd, used by the portfolio charts).
// `markers` flags notable events on the same time axis (see ChartMarker).
// The viewBox is fixed and the svg is stretched to its container (height `h`).
const W = 820, padT = 14, padB = 14
export function AreaChart({ data, h = 190, target, color, floor, dates, valueFmt = F.usd, markers, refine, zoomKey, label, overlay, bars }: {
  data: number[]; h?: number; target?: number; color?: string; floor?: number
  /** Draw each point as a bar covering its bucket (up to the next point) instead
   *  of a line — for a FLOW (volume per bucket) rather than a level. Same hover,
   *  zoom and refine as the line; the baseline is 0. */
  bars?: boolean
  dates?: string[]; valueFmt?: (v: number) => string; markers?: ChartMarker[]
  /** Names `data` in the crosshair tooltip; only shown when an overlay makes the
   *  two curves ambiguous. */
  label?: string
  /** A second line on the same dates and the same y-scale (e.g. a portfolio's
   *  ex-HDX value beside its total). Drawn as a bare line — no fill, so the
   *  primary's area gradient stays readable — and dropped whenever its length
   *  stops matching `data`, since an overlay on a different point set would
   *  invite exactly the comparison it would then get wrong. */
  overlay?: { data: number[]; label: string; color?: string }
  /** Zoom refinement loader: a finer series for base-index window [lo, hi]. */
  refine?: (fromSec: number, toSec: number, points: number) => Promise<RefinedSeries | null>
  /** Query-param name persisting the zoom window (back-navigable, shareable). */
  zoomKey?: string
}) {
  const wrapRef = useRef<HTMLDivElement>(null)
  // The area gradient's element id. Unique per instance, so two charts on one
  // page cannot collide and take each other's fill.
  const gid = `area-${useId()}`
  const [hover, setHover] = useState<{ idx: number; xPct: number; yPct: number; val: string; ovVal: string | null; date: string } | null>(null)
  const [markOpen, setMarkOpen] = useState(false)
  // On phones 1.5% of the chart is a few px — caps would collide, so cluster
  // wider there. Same breakpoint as the stylesheet's table→card switch.
  const narrow = useMediaQuery('(max-width: 720px)')
  // The BASE series' point times in unix SECONDS — the unit the zoom window,
  // the URL and the windowed endpoints all speak. (parseUtcTimestamp returns
  // milliseconds; handing those to the zoom put the window 55,000 years out.)
  // Null when the dates are not a usable axis, which is the same guard the
  // line's x positions key on.
  const baseTimes = useMemo(() => {
    if (!data || !timeAxisSpan(data.length, dates)) return null
    return dates!.map(d => Math.floor(parseUtcTimestamp(d) / 1000))
  }, [data, dates])
  // Gesture zoom: the plot spans the whole wrapper, so the plot fraction is the
  // wrapper fraction. A window change drops hover/marker state that indexes the
  // outgoing slice.
  // The window is absolute time, so the zoom needs only the series' point times
  // — no fraction↔index mapping, and nothing to reconcile when a refined series
  // is drawn on a different extent than the slice it replaced.
  const zoom = useChartZoom(
    baseTimes ?? [],
    e => {
      const r = wrapRef.current?.getBoundingClientRect()
      return r?.width ? Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) : 0
    },
    () => setHover(null),
    zoomKey,
  )
  // Everything below sees only the zoom window; the axes, markers and tooltip
  // recompute for it through the exact code paths the full view uses. When a
  // refinement loader answered for this window, its finer series substitutes
  // for the coarse slice — same span, more points.
  const refined = useZoomRefine(zoom, refine, narrow ? 90 : 180)
  // The view's bounds, memoized: `zoom.view` is rebuilt every render, so a memo
  // depending on the object would recompute the whole curve on every clock tick.
  // The bounds must be a dependency all the same — a drag that narrows the window
  // without changing which base points bracket it leaves the slice identical, and
  // the line would stay drawn on the outgoing domain while the shade moved on.
  const view = useMemo(() => ({ from: zoom.view.from, to: zoom.view.to }), [zoom.view.from, zoom.view.to])
  const slicedData = useMemo(() => (zoom.zoomed ? data.slice(zoom.lo, zoom.hi + 1) : data), [data, zoom.zoomed, zoom.lo, zoom.hi])
  const slicedDates = useMemo(() => (zoom.zoomed && dates ? dates.slice(zoom.lo, zoom.hi + 1) : dates), [dates, zoom.zoomed, zoom.lo, zoom.hi])
  // The overlay is sliced on the SAME base indices as the primary — it is declared
  // to be on the same dates, so anything else would silently shear the two curves.
  const overlayData = overlay?.data
  const slicedOverlay = useMemo(
    () => (zoom.zoomed && overlayData ? overlayData.slice(zoom.lo, zoom.hi + 1) : overlayData),
    [overlayData, zoom.zoomed, zoom.lo, zoom.hi])
  const rawVData = refined?.data ?? slicedData
  const rawVDates = refined?.dates ?? slicedDates
  // A refined window replaces BOTH curves or neither (useZoomRefine rejects a
  // half-refined payload), so taking the overlay from the same `refined` object
  // keeps them on one grid.
  const rawVOverlay = refined ? refined.overlay : slicedOverlay
  // Clip to the window so the line spans it exactly: a point outside would draw
  // past the axis, and a coarse slice holding only a couple of interior points
  // would cover part of the width until the refined series lands.
  const { vData, vOverlay, vDates } = useMemo(() => {
    const asIs = { vData: rawVData, vOverlay: rawVOverlay, vDates: rawVDates }
    if (!zoom.zoomed || !rawVDates || rawVDates.length !== rawVData.length) return asIs
    const times = rawVDates.map(d => Math.floor(parseUtcTimestamp(d) / 1000))
    if (!times.every(Number.isFinite)) return asIs
    // Both curves go through ONE bracketToView call, so the window can never keep
    // a different point set for each.
    const paired = rawVOverlay != null && rawVOverlay.length === rawVData.length
    const clipped = bracketToView(times, view, paired ? [rawVData, rawVOverlay!] : [rawVData])
    if (clipped.times.length < 2) return asIs
    return {
      vData: clipped.series[0].map(v => v ?? 0),
      vOverlay: paired ? clipped.series[1].map(v => v ?? 0) : undefined,
      vDates: clipped.times.map(t => new Date(t * 1000).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '')),
    }
  }, [rawVData, rawVOverlay, rawVDates, zoom.zoomed, view])

  // Pure geometry over the series. Every portfolio and balance chart in the app is
  // one of these, and the pages holding them re-render once a second on the shared
  // clock, so rebuilding the path strings in render meant recomputing the whole
  // curve every tick and on every crosshair move.
  const geom = useMemo(() => {
    if (!vData || vData.length < 2) return null
    // Both curves are the same unit, so they share one y-scale — drawing a second
    // value line on its own scale would make the gap between them meaningless.
    const ov = vOverlay && vOverlay.length === vData.length ? vOverlay : null
    // `floor` pins the baseline (e.g. 0) so small values don't glue to the bottom.
    const min = floor != null ? floor : Math.min(...vData, ...(ov ?? []), target ?? Infinity), max = Math.max(...vData, ...(ov ?? []), target ?? -Infinity)
    // X positions are proportional to TIME when a parseable date accompanies every
    // point (portfolio/balance history buckets cover unequal time spans, so index
    // spacing would distort the shape); index spacing is the fallback.
    const xFrac = viewFractions(vData.length, vDates, view)
    // Span the full width edge-to-edge so the line matches the hover crosshair, which
    // maps 0..100% across the container. A horizontal inset would leave the first/last
    // points hoverable (value shown) but with no line drawn at that x.
    const sx = (i: number) => xFrac[i] * W
    const sy = (v: number) => padT + (1 - (v - min) / ((max - min) || 1)) * (h - padT - padB)
    const line = vData.map((v, i) => `${i ? 'L' : 'M'} ${sx(i).toFixed(1)} ${sy(v).toFixed(1)}`).join(' ')
    const area = `${line} L ${sx(vData.length - 1).toFixed(1)} ${h - padB} L ${sx(0).toFixed(1)} ${h - padB} Z`
    const overlayLine = ov ? ov.map((v, i) => `${i ? 'L' : 'M'} ${sx(i).toFixed(1)} ${sy(v).toFixed(1)}`).join(' ') : null
    const up = vData[vData.length - 1] >= vData[0]
    // Bars: each point's bucket runs to the next point (the last one as wide as its
    // predecessor), with a hairline gap so neighbours stay distinct. The time axis
    // ends AT the last point, so the bars are laid on it narrowed by the last
    // bucket's width — otherwise the last bar would spill past the plot's edge.
    const barRects = bars ? (() => {
      const n = vData.length
      const lastW = n > 1 ? sx(n - 1) - sx(n - 2) : W
      const k = W / (W + Math.max(0, lastW))
      return vData.map((v, i) => {
        const x0 = sx(i) * k
        const x1 = i + 1 < n ? sx(i + 1) * k : W
        const gap = Math.min(1.5, (x1 - x0) * 0.2)
        return { x: x0 + gap / 2, w: Math.max(0.5, x1 - x0 - gap), y: sy(v), v }
      })
    })() : null
    return { xFrac, sy, line, area, overlayLine, ov, barRects, col: color ?? (up ? 'var(--green)' : 'var(--red)') }
  }, [vData, vOverlay, vDates, target, floor, h, color, view, bars])

  // Markers key off the EXACT axis the line uses (timeAxisSpan is the same guard
  // as viewFractions): render only when the line is time-proportional, so a flag
  // never drifts off a curve that fell back to index spacing.
  const markAxis = useMemo(() => (markers?.length ? timeAxisSpan(vData?.length ?? 0, vDates) : null), [markers, vData, vDates])

  if (!geom) return <div className="muted" style={{ padding: '24px 0', fontFamily: "'GeistMono', ui-monospace, monospace", fontSize: 12 }}>Not enough history.</div>
  const { xFrac, sy, line, area, overlayLine, ov, barRects, col } = geom
  const ovCol = overlay?.color ?? 'var(--text-low)'
  // Points closer than half a day label with their time, not just the date.
  const viewSpanMs = vDates && vDates.length > 1 ? parseUtcTimestamp(vDates[vDates.length - 1]) - parseUtcTimestamp(vDates[0]) : NaN
  const subDaily = Number.isFinite(viewSpanMs) && viewSpanMs > 0 && viewSpanMs / (vData.length - 1) < 43_200_000

  function onMove(e: ReactPointerEvent) {
    if (zoom.selecting || zoom.pinching) return
    const wrap = wrapRef.current; if (!wrap) return
    const r = wrap.getBoundingClientRect(); if (!r.width) return
    const frac = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width))
    // Snap to the point nearest the cursor in x-space (time-aware when dates drive x).
    let i = 0
    if (barRects) {
      // A bar is hovered anywhere across its width: the last bar starting at or before the cursor.
      for (let k = 1; k < barRects.length; k++) if (barRects[k].x / W <= frac) i = k
    } else {
      for (let k = 1; k < xFrac.length; k++) if (Math.abs(xFrac[k] - frac) < Math.abs(xFrac[i] - frac)) i = k
    }
    const ts = vDates?.[i]
    setHover({
      idx: i,
      // A bar's crosshair sits on its middle, not its left edge.
      xPct: (barRects ? (barRects[i].x + barRects[i].w / 2) / W : xFrac[i]) * 100, yPct: sy(vData[i]) / h * 100, val: valueFmt(vData[i]),
      ovVal: ov ? valueFmt(ov[i]) : null,
      date: ts ? (subDaily ? tsDateTime(ts) : tsDate(ts)) : '',
    })
  }

  return (
    // Pointer events cover mouse + touch: pointerdown makes the point appear the
    // moment a finger lands, touch-action: pan-y (.apx-wrap) keeps horizontal drags
    // scrubbing instead of scrolling, and only a mouse leaving clears the hover —
    // a lifted finger fires pointerleave too, but the tapped point should stick.
    // A mouse DRAG selects a zoom window and a two-finger pinch zooms on touch
    // (chartZoom.tsx); double-click resets.
    <div className="apx-wrap" ref={wrapRef} data-zoom-key={zoomKey}
      onPointerDown={e => { zoom.onPointerDown(e); onMove(e) }}
      onPointerMove={e => { zoom.onPointerMove(e); onMove(e) }}
      onPointerUp={zoom.onPointerUp} onPointerCancel={zoom.onPointerCancel} onDoubleClick={zoom.onDoubleClick}
      onPointerLeave={e => { if (e.pointerType === 'mouse') setHover(null) }}>
      <svg className="apx-chart" viewBox={`0 0 ${W} ${h}`} preserveAspectRatio="none">
        <defs><linearGradient id={gid} x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor={col} stopOpacity="0.26" /><stop offset="100%" stopColor={col} stopOpacity="0" /></linearGradient></defs>
        {barRects
          ? barRects.map((b, i) => <rect key={i} x={b.x.toFixed(2)} y={b.y.toFixed(1)} width={b.w.toFixed(2)} height={Math.max(0, h - padB - b.y).toFixed(1)} fill={col} opacity={hover && hover.idx !== i ? 0.55 : 1} />)
          : <path className="chart-area" d={area} fill={`url(#${gid})`} />}
        {target != null && <line x1={0} x2={W} y1={sy(target).toFixed(1)} y2={sy(target).toFixed(1)} stroke="var(--text-low)" strokeDasharray="3 4" strokeOpacity="0.6" vectorEffect="non-scaling-stroke" />}
        {!barRects && <path className="chart-line" d={line} fill="none" stroke={col} strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />}
        {/* The overlay is a bare line above the primary's fill — no area of its own,
            which would muddy both. Thinner and unfilled so the total still reads as
            the headline curve. */}
        {overlayLine && <path className="chart-line" d={overlayLine} fill="none" stroke={ovCol} strokeWidth="1.5" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />}
      </svg>
      {markers && markAxis && <ChartMarkerLayer key={`${markAxis.t0}:${markAxis.span}`} markers={markers} t0={markAxis.t0} span={markAxis.span} onOpenChange={setMarkOpen} />}
      {hover && !zoom.selecting && <div className="apx-cross"><div className="apx-vline" style={{ left: `${hover.xPct}%` }} /><div className="apx-dot" style={{ left: `${hover.xPct}%`, top: `${hover.yPct}%` }} /></div>}
      {/* The crosshair value tip yields while a marker tip is open — the two
          would otherwise overlap at the top edge. */}
      {hover && !zoom.selecting && !markOpen && (
        <ChartTip xPct={hover.xPct}>
          {hover.date && <span className="t-d">{hover.date}</span>}
          {/* With two curves the tooltip has to say which value is which — an
              unlabelled pair of dollar figures is the ambiguity the labels exist
              to remove. A single-series chart keeps its bare value. */}
          {hover.ovVal != null && label && <span className="t-k">{label}</span>}
          <span className="t-p">{hover.val}</span>
          {hover.ovVal != null && <>
            <span className="t-k" style={{ color: ovCol }}>{overlay?.label}</span>
            <span className="t-p" style={{ color: ovCol }}>{hover.ovVal}</span>
          </>}
        </ChartTip>
      )}
      {zoom.preview && (() => {
        // The shade IS the window a lift commits, placed on the view's own time
        // domain — so it tracks the cursor continuously instead of snapping to
        // whatever the base series' step happens to be.
        const pw = zoom.preview
        const pct = (t: number) => fracOfTime(zoom.view, t) * 100
        const label = `${utcDay(pw.from)} – ${utcDay(pw.to)}`
        return <ZoomSelection aPct={pct(pw.from)} bPct={pct(pw.to)} label={label} />
      })()}
      {zoom.zoomed && !zoom.sel && <ZoomReset onReset={zoom.reset} />}
    </div>
  )
}

// Daily activity bar chart with click-to-filter-by-day.
// Skeleton bar heights (percent) for the loading placeholder — deterministic so
// the shimmer doesn't reshuffle across renders.
const DAY_SK_BARS = Array.from({ length: 44 }, (_, i) => 24 + Math.round(38 * Math.abs(Math.sin(i * 0.7)) + 22 * Math.abs(Math.sin(i * 0.23))))
// Loading placeholder for the responsive (.day-chart) charts, whose svg height is
// derived from its viewBox and scales with container width. `ratio` is the svg's
// viewBox width/height, so the placeholder occupies the exact same height the chart
// will — a fixed-px skeleton would leave a gap that jumps when data resolves.
// Without a ratio it is the fixed-height chart of a list page (.day-chart-low).
export function DayChartSkeleton({ ratio }: { ratio?: number }) {
  return (
    <div className={`day-chart day-chart-sk${ratio == null ? ' day-chart-low' : ''}`} aria-hidden="true" style={ratio == null ? undefined : { aspectRatio: String(ratio) }}>
      {DAY_SK_BARS.map((v, i) => <span key={i} className="day-sk-bar" style={{ height: `${v}%`, animationDelay: `${(i % 6) * 80}ms` }} />)}
    </div>
  )
}
export function DayBarChart({ data, color = 'var(--accent)', fmt = (v: number) => String(Math.round(v)), label, selected, onSelect, loading }: {
  data: { date: string; value: number }[]; color?: string; fmt?: (v: number) => string; label?: string; selected?: string | null; onSelect?: (d: string | null) => void; loading?: boolean
}) {
  const W = 860, H = 120, padX = 2, padB = 2, padT = 8
  // On phones only the most recent 30 days render — the full window makes each
  // bar a ~3px sliver that can't be tapped to filter. Same breakpoint as the
  // stylesheet's table→card switch.
  const narrow = useMediaQuery('(max-width: 720px)')
  const days = narrow && data && data.length > 30 ? data.slice(-30) : data
  const has = !!(days && days.length)
  const max = has ? Math.max(...days.map(d => d.value), 1) : 1
  const bw = has ? (W - 2 * padX) / days.length : 0
  const avg = has ? days.reduce((a, b) => a + b.value, 0) / days.length : 0
  // Always render the .pf-card frame, including while data loads, so the chart
  // updates in place without remounting its container.
  // The bars stretch to the fixed .day-chart-low height the loading placeholder shares,
  // so the card is as high loading as loaded at every width — no height jump when the
  // daily query refetches (e.g. on a tab switch).
  return (
    <>
      {label && <div className="sec-title">{label} <span style={{ color: 'var(--text-low)', textTransform: 'none', letterSpacing: 0 }}>· click a day to filter{selected ? <> · <span style={{ color: 'var(--accent)' }}>{selected}</span></> : ''}</span></div>}
      <div className="pf-card">
        {loading && !has ? (
          <DayChartSkeleton />
        ) : (
          <svg className="day-chart day-chart-low" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
            {has && days.map((d, i) => {
              const bh = (d.value / max) * (H - padT - padB), x = padX + i * bw, y = H - padB - bh, on = selected === d.date
              return <rect key={d.date} className={`day-bar${on ? ' on' : ''}`} style={{ fill: color }} x={x.toFixed(1)} y={y.toFixed(1)} width={(bw - 2).toFixed(1)} height={Math.max(1, bh).toFixed(1)} rx="2" onClick={() => onSelect?.(on ? null : d.date)}><title>{`${d.date} · ${fmt(d.value)}`}</title></rect>
            })}
          </svg>
        )}
        <div className="bal-xaxis" style={{ justifyContent: 'center' }}><span>{has ? `avg ${F.count(avg)}/day` : '…'}</span></div>
      </div>
    </>
  )
}

/* ============ params table (typed key/value with address resolution) ============ */
function looksHash(v: string): boolean { return /^0x[0-9a-f]{8,}$/i.test(v) }
function looksAddr(v: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(v) || /^0x[0-9a-fA-F]{64}$/.test(v) || /^[1-9A-HJ-NP-Za-km-z]{46,50}$/.test(v)
}
export function ParamsTable({ args }: { args: Record<string, unknown> }) {
  const entries = Object.entries(args).filter(([k]) => !k.startsWith('_'))
  if (!entries.length) return <div className="json muted">No call parameters</div>
  return (
    <div className="kv-params">
      {entries.map(([k, v]) => {
        let type: string, body: ReactNode
        if (v !== null && typeof v === 'object') { type = Array.isArray(v) ? 'array' : 'object'; body = <span style={{ color: 'var(--text-medium)' }}>{JSON.stringify(v)}</span> }
        else if (typeof v === 'number') { type = 'u32'; body = F.int(v) }
        else if (typeof v === 'boolean') { type = 'bool'; body = String(v) }
        else {
          const s = String(v)
          const words = k !== 'remark' && looksAddr(s) ? null : textOfArg(k, s)
          if (words != null) { type = 'text'; body = <><div className="bytes-text">{words}</div><div className="wrap-anywhere bytes-raw">{s}</div></> }
          else if (looksAddr(s)) { type = 'address'; body = <Link className="hash" to={paths.account(s)}>{F.shortAddr(s)}</Link> }
          else if (looksHash(s)) { type = 'hash'; body = <span className="wrap-anywhere">{s}</span> }
          else { type = 'string'; body = s }
        }
        return <div className="kv-row" key={k}><div className="kk">{k}<span className="ty">{type}</span></div><div className="vv">{body}</div></div>
      })}
    </div>
  )
}

/* ============ JSON viewer ============ */
// The values shown here are whatever a call's arguments or a contract's ABI hold,
// so the view is built from React elements over a tokenized string — never markup.
// An object key (with its colon) and every bracket are coloured; values, commas and
// whitespace stay plain text. A string is one token, so a bracket or `":` inside
// one is never coloured.
export interface JsonToken { cls: 'key' | 'punc' | null; text: string }
export function jsonTokens(json: string): JsonToken[] {
  const out: JsonToken[] = []
  const plain = (text: string) => {
    const last = out[out.length - 1]
    if (last && last.cls === null) last.text += text
    else out.push({ cls: null, text })
  }
  let i = 0
  while (i < json.length) {
    const ch = json[i]
    if (ch === '"') {
      let j = i + 1
      while (j < json.length && json[j] !== '"') j += json[j] === '\\' ? 2 : 1
      const str = json.slice(i, j + 1)
      if (json[j + 1] === ':') {
        out.push({ cls: 'key', text: str }, { cls: 'punc', text: ':' })
        i = j + 2
      } else {
        plain(str)
        i = j + 1
      }
    } else if (ch === '{' || ch === '}' || ch === '[' || ch === ']') {
      out.push({ cls: 'punc', text: ch })
      i++
    } else {
      plain(ch)
      i++
    }
  }
  return out
}
export function JsonView({ value }: { value: unknown }) {
  let json: string
  try { json = JSON.stringify(value, null, 2) } catch { json = String(value) }
  return <div className="json">{jsonTokens(json ?? 'null').map((t, i) => t.cls ? <span key={i} className={t.cls}>{t.text}</span> : t.text)}</div>
}

/* ============ layout helpers ============ */
export function Crumbs({ items }: { items: { label: string; to?: string }[] }) {
  return (
    <nav className="crumbs" aria-label="Breadcrumb">
      {items.map((it, i) => (
        <span key={i} style={{ display: 'contents' }}>
          {i > 0 && <span className="sep" aria-hidden="true">/</span>}
          {it.to ? <Link to={it.to}>{it.label}</Link> : <span aria-current={i === items.length - 1 ? 'page' : undefined}>{it.label}</span>}
        </span>
      ))}
    </nav>
  )
}
// Top-level tab bar for detail pages (Account/Tag). Reuses the shared .tabs
// styling; `count` renders the small muted counter used elsewhere.
// `countAtLeast` marks a count that covers only part of its list (an activity feed
// too deep to walk to its end), so the badge reads "210k+" instead of implying the
// list stops there.
// `badge` is a whole node rather than a number, for a tab whose counter belongs
// to a system that already has its own pill (the notifications inbox reuses the
// topbar's `invite-badge`); `dot` is the unnumbered "there is something to look
// at here" mark, for a tab whose attention has no count behind it.
export interface DetailTab { key: string; label: string; count?: number; countAtLeast?: boolean; badge?: ReactNode; dot?: boolean; title?: string }
// `onIntent` hears a tab the pointer or the focus has reached, before any click.
export function DetailTabs({ tabs, active, onChange, onIntent }: { tabs: DetailTab[]; active: string; onChange: (key: string) => void; onIntent?: (key: string) => void }) {
  // A deep-linked tab (?view=strategies) sits off-screen in the scrolling strip on a
  // phone: bring the active one into view, horizontally only, never the page.
  const activeRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    const el = activeRef.current
    const strip = el?.parentElement
    if (!el || !strip || strip.scrollWidth <= strip.clientWidth) return
    const left = el.offsetLeft - (strip.clientWidth - el.offsetWidth) / 2
    strip.scrollTo({ left: Math.max(0, left), behavior: 'auto' })
  }, [active, tabs.length])
  return (
    <div className="tabs detail-tabs">
      {tabs.map(t => (
        <button key={t.key} ref={active === t.key ? activeRef : undefined} className={active === t.key ? 'active' : ''} title={t.title} onClick={() => onChange(t.key)}
          onPointerEnter={onIntent && (() => onIntent(t.key))} onFocus={onIntent && (() => onIntent(t.key))}>
          {t.label}{t.count != null ? <span className="cnt">{F.int(t.count)}{t.countAtLeast ? '+' : ''}</span> : null}
          {t.badge}
          {t.dot ? <span className="tab-dot" aria-hidden="true" /> : null}
        </button>
      ))}
    </div>
  )
}
/**
 * A detail page whose block has not reached the index yet (see queryRetry.ts).
 * The action exists on chain; the explorer serves FINALIZED blocks, which trail
 * the chain head by about a minute, so a link followed straight from a wallet
 * arrives early. Saying that beats a "not found" (wrong) and an endless
 * skeleton (mute), and the query behind it keeps asking — the page fills itself
 * in with no reload.
 */
export function AwaitingBlockCard({ height }: { height?: number | null }) {
  return (
    <div className="detail-card awaiting-block" role="status">
      <span className="ab-dot" aria-hidden="true" />
      <span className="ab-text">
        <span className="ab-title">Waiting for {height != null ? <>block <span className="mono">{F.int(height)}</span></> : 'this block'}</span>
        <span className="ab-sub">Blocks appear here once they are final, about a minute after they are made. This page updates by itself.</span>
      </span>
    </div>
  )
}

export function SkeletonRows({ rows = 8 }: { rows?: number }) {
  const labels = ['42%', '34%', '48%', '40%', '55%', '36%', '46%', '32%']
  const values = ['28%', '46%', '72%', '38%', '56%', '64%', '34%', '52%']
  return (
    <div className="dl dl-skeleton" aria-hidden="true">
      {Array.from({ length: rows }).map((_, i) => (
        <span key={i} style={{ display: 'contents' }}>
          <div className="dt"><span className="sk-bar" style={{ width: labels[i % labels.length] }} /></div>
          <div className="dd">
            <span className="sk-bar" style={{ width: values[i % values.length], animationDelay: `${(i % 5) * 90}ms` }} />
            {i % 3 === 0 && <span className="sk-pill" style={{ animationDelay: `${((i + 2) % 5) * 90}ms` }} />}
          </div>
        </span>
      ))}
    </div>
  )
}
// The left edge of a row that just arrived, drawn in its first cell (`.row-edge`).
export const RowEdge = () => <i className="row-edge" aria-hidden="true" />
// Props for a table body still showing the PREVIOUS query's rows.
//
// The list hooks carry `placeholderData: keepPreviousData`, so a filter, tab or
// pager change keeps the outgoing rows on screen instead of emptying the table —
// that is what removed the ~900px height jump under the reader's cursor. But it
// also means `rows.length === 0` can no longer happen while a new key loads, so
// every `isFetching && !rows.length` skeleton gate became unreachable for exactly
// the changes a reader makes deliberately: the old rows sat there with no
// indication, reading as the answer to a filter they do not answer. On the global
// activity feed, where a high `$ from` takes tens of seconds, that is
// indistinguishable from the filter being ignored.
//
// So the rows stay (no height jump) but are marked pending: dimmed, and aria-busy
// for anything not reading pixels. Held rows are never presented as an answer.
export function pendingRows(pending?: boolean): { className?: string; 'aria-busy'?: true } {
  return pending ? { className: 'rows-pending', 'aria-busy': true } : {}
}
// Marks the top edge of a live list, directly above its table. useHeldRows observes
// this to decide whether the reader can still see where an arrival lands, and so
// whether a poll's new rows are applied or held (see that hook). Zero-height and
// aria-hidden: it is a measurement point, not content. A list that renders none —
// every non-live table — simply never holds.
export function LiveAnchor({ anchorRef }: { anchorRef?: (el: HTMLElement | null) => void }) {
  return anchorRef ? <span ref={anchorRef} className="live-anchor" aria-hidden="true" /> : null
}
// Skeleton <tr> rows for a table body — keeps the header and column grid in place
// while data loads (instead of a lone centered "Loading…"). Bar widths vary per
// cell for a natural shimmer. Below 720px a loaded row is a stacked card of one
// labelled line per column, so the placeholder keeps its cells there and draws
// the same stack (see the mobile skeleton block in global.css).
// A paged list passes its page size: eight rows standing in for twenty-five made
// the panel grow ~900px when the data landed, which is a scroll jump under the
// reader and most of the layout shift on /blocks.
// `mobileCols` is how many of those lines the phone card actually draws, for the
// tables whose trailing column is hidden there (the expand toggle) or whose empty
// cells collapse (the accounts directory); the rest are hidden like the real ones.
export function TableSkeleton({ cols, rows = 8, mobileCols = cols }: { cols: number; rows?: number; mobileCols?: number }) {
  const widths = ['58%', '42%', '70%', '36%', '52%', '48%', '64%', '40%']
  return <>{Array.from({ length: rows }).map((_, r) => (
    <tr className="sk-tr" key={r}>
      {Array.from({ length: cols }).map((_, c) => (
        <td key={c} className={c >= mobileCols ? 'col-hide-mobile' : undefined}><span className="sk-bar" style={{ width: widths[(r * cols + c) % widths.length], animationDelay: `${((r + c) % 6) * 80}ms` }} /></td>
      ))}
    </tr>
  ))}</>
}
// Stands in for a profile page's tab while its code loads (components/profileTabViews.ts).
export function ProfileTabSkeleton() {
  return <div className="panel" aria-hidden="true"><table className="tbl"><tbody><TableSkeleton cols={5} rows={10} /></tbody></table></div>
}
// Shimmer placeholder for a chart card body while its series loads — avoids the
// degenerate flat-line / 1-1-0-axis render of an empty chart during the fetch.
// The shimmer plot both chart placeholders draw. In ChartSkeleton it stretches to
// fill the reserved box; in ChartCardSkeleton it is pinned to the height of the
// `.apx-chart` it stands in for.
function ChartSkPlot() {
  const bars = [36, 54, 44, 68, 58, 76, 48, 64, 42, 72, 56, 46]
  return (
    <div className="chart-sk-plot">
      {bars.map((v, i) => <span key={i} className="chart-sk-bar" style={{ height: `${v}%`, animationDelay: `${(i % 6) * 80}ms` }} />)}
    </div>
  )
}
// Reserves a fixed-height box for a chart whose loaded card has its own bespoke
// shape (the /hdx and /hollar sections, where each card holds a differently sized
// column/mirrored/stacked chart). Where the loaded card is the standard
// `.pf-card` + `.apx-chart` pair, use ChartCardSkeleton instead — it needs no
// number and stays correct across breakpoints.
export function ChartSkeleton({ h = 120 }: { h?: number }) {
  return (
    <div className="chart-skeleton" style={{ height: h }} aria-hidden="true">
      <div className="chart-sk-head">
        <span className="sk-bar chart-sk-now" />
        <span className="chart-sk-metrics">
          <span className="sk-bar" />
          <span className="sk-bar" />
          <span className="sk-bar" />
        </span>
      </div>
      <ChartSkPlot />
    </div>
  )
}
// Reserves a standard chart card by building it out of the loaded card's own
// chrome — `.pf-card`, `.pf-head`, and a plot as tall as the fixed 220px
// `.apx-chart` — instead of a pixel height. The head's height follows its font and
// its figures wrap below 720px, so any single constant is right at one viewport
// and wrong at the other — this card measures 328px at 1440 and 378px at 390.
// Describing the head instead matches at both by construction, the way
// TabsSkeleton already does for the tab bar. `metrics` is
// how many figures trail the headline — one is drawn as the inline `.pf-chg` the
// single-figure cards use, several as the stacked `.perf-row` — and `legend`
// covers the cards that close with a `.bal-legend` row. `headClass` carries the
// loaded head's own modifier: `.pf-head-asset` top-aligns its figures where the
// default baseline alignment drops them ~17px lower, and that difference is
// visible at both viewports.
export function ChartCardSkeleton({ metrics = 0, legend = false, headClass = '', className = '' }: { metrics?: number; legend?: boolean; headClass?: string; className?: string }) {
  return (
    <div className={['pf-card chart-card-skeleton', className].filter(Boolean).join(' ')} aria-hidden="true">
      <div className={['pf-head', headClass].filter(Boolean).join(' ')}>
        <div className="pf-now"><span className="sk-bar" /></div>
        {metrics === 1 && <div className="pf-chg"><span className="sk-bar" /></div>}
        {metrics > 1 && (
          <div className="perf-row">
            {Array.from({ length: metrics }).map((_, i) => (
              <span key={i} className="perf">
                <span className="pk"><span className="sk-bar" /></span>
                <span className="pv"><span className="sk-bar" /></span>
              </span>
            ))}
          </div>
        )}
      </div>
      <ChartSkPlot />
      {/* PriceChart pins its legend to 10px rather than the token's 14px. */}
      {legend && (
        <div className="bal-legend" style={{ marginTop: 10 }}>
          <span><span className="sk-bar" /></span>
          <span><span className="sk-bar" /></span>
        </div>
      )}
    </div>
  )
}
// Real tab buttons carrying a shimmer instead of a label, so the placeholder is
// exactly as tall as the loaded bar at every breakpoint — the tab font shrinks on
// phones, and a hardcoded height was 2px out there and shifted the page.
function TabsSkeleton({ tabs = 4 }: { tabs?: number }) {
  const widths = ['52px', '66px', '48px', '72px']
  return (
    <div className="tabs tabs-skeleton" aria-hidden="true">
      {Array.from({ length: tabs }).map((_, i) => (
        <button key={i} type="button" disabled tabIndex={-1}>
          <span className="sk-bar" style={{ width: widths[i % widths.length], animationDelay: `${(i % 4) * 80}ms` }} />
        </button>
      ))}
    </div>
  )
}
export function ProfilePageSkeleton() {
  return (
    <>
      <div className="acct-head acct-head-skeleton" aria-hidden="true">
        <span className="sk-avatar" />
        <div className="acct-meta">
          <span className="sk-bar sk-name" />
          <span className="sk-bar sk-address" />
          <span className="sk-bar sk-hint" />
        </div>
        <div className="acct-bal">
          <span className="sk-bar sk-bal-label" />
          <span className="sk-bar sk-bal-value" />
        </div>
      </div>
      <TabsSkeleton tabs={4} />
      <div className="sec-title sec-title-skeleton" aria-hidden="true"><span className="sk-bar" /></div>
      {/* Matches PortfolioChart: a headline value and the 24H/7D/30D/12M row. */}
      <ChartCardSkeleton metrics={4} />
    </>
  )
}
// The page-level stand-in for ActivityTable's own loading state, for the moment
// before the detail payload that decides whether the table mounts at all. It
// cannot reuse ActivityTable (that component imports this module), so its header
// has to track ActivityTable's column set by hand — Protocol revenue included.
function ActivityPanelSkeleton({ rows = 6, noActor = false }: { rows?: number; noActor?: boolean }) {
  const cols = noActor ? 5 : 6
  return (
    <div className="panel">
      <table className="tbl">
        <thead><tr><th>Type</th>{!noActor && <th>Account</th>}<th>Activity</th><th className="r" title="Protocol Revenue: what Hydration earned from this transaction">P. Revenue</th><th className="r">Value</th><th className="r">Time</th></tr></thead>
        <tbody><TableSkeleton cols={cols} rows={rows} /></tbody>
      </table>
    </div>
  )
}
export function AssetDetailSkeleton() {
  return (
    <>
      <div className="detail-card"><SkeletonRows rows={6} /></div>
      <div className="sec-title sec-title-skeleton" aria-hidden="true"><span className="sk-bar" /></div>
      {/* Matches PriceChart: the price, its performance row, and the Price/EMA7
          legend under the plot. The old 336px constant was right at 1440 and 52px
          short at 390, where the performance row wraps. */}
      <ChartCardSkeleton metrics={4} legend headClass="pf-head-asset" />
      <TabsSkeleton tabs={2} />
      <div className="activity-chips activity-chips-skeleton" aria-hidden="true">
        <span className="sk-bar" style={{ width: '100%' }} />
      </div>
      <ActivityPanelSkeleton rows={5} />
    </>
  )
}
export function ExpandedRowSkeleton() {
  const kv = ['42%', '70%', '36%', '58%']
  return (
    <div className="exp exp-skeleton" aria-hidden="true">
      <div className="exp-cols">
        <div>
          <div className="exp-h"><span className="sk-bar" /></div>
          <div className="exp-kv exp-kv-skeleton">
            {kv.map((w, i) => <span key={i} className="sk-bar" style={{ width: w, animationDelay: `${(i % 4) * 90}ms` }} />)}
          </div>
        </div>
        <div>
          <div className="exp-h"><span className="sk-bar" /></div>
          <div className="exp-evs exp-evs-skeleton">
            {Array.from({ length: 5 }).map((_, i) => <span key={i} className="sk-pill" style={{ width: 92 + (i % 2) * 28, animationDelay: `${(i % 5) * 90}ms` }} />)}
          </div>
        </div>
      </div>
      <span className="sk-bar exp-link-skeleton" />
    </div>
  )
}
export function EmptyRow({ cols, children }: { cols: number; children: ReactNode }) {
  return <tr><td colSpan={cols} style={{ textAlign: 'center', padding: 32, color: 'var(--text-low)' }}>{children}</td></tr>
}
// A failed list request is not an empty list. The API's own message is shown
// when it carries one — a too-broad activity window is a "narrow your filters"
// signal, not a transient failure — so the row stays distinguishable from the
// "No activity" state a successful empty response renders.
export function ErrorRow({ cols, title, error, onRetry }: { cols: number; title: string; error: unknown; onRetry?: () => void }) {
  const detail = error instanceof Error && error.name === 'ApiError' && error.message ? error.message : 'The request failed.'
  return (
    <tr><td colSpan={cols} className="table-error" role="alert">
      <strong>{title}</strong>
      <span>{detail}</span>
      {onRetry && <button type="button" onClick={onRetry}>Try again</button>}
    </td></tr>
  )
}
// The card-sized twin of ErrorRow, for a section or page whose query failed
// before it had anything to draw: the headline names what did not load, and a
// Try again button refetches it where the caller can.
export function LoadError({ title, onRetry, card = 'detail-card' }: { title: string; onRetry?: () => void; card?: string }) {
  return (
    <div className={`${card} load-error`} role="alert">
      <strong>{title}</strong>
      {onRetry && <button type="button" onClick={onRetry}>Try again</button>}
    </div>
  )
}
// Deep-linkable pager. Lists are newest-first, so higher pages go further back
// toward the very first block. With `totalPages` it numbers real pages and offers
// a Last jump; without one it numbers only up to the current page and lets
// `hasNext` drive the › arrow, so no page is offered before it is known to hold
// rows. `note` states WHY a total is missing when the caller knows.
export function Pager({ page, hasNext, totalPages, note, onPage }: { page: number; hasNext?: boolean; totalPages?: number; note?: string; onPage: (p: number) => void }) {
  const [jump, setJump] = useState('')
  const last = totalPages != null ? totalPages - 1 : undefined
  const canNext = hasNext ?? (last != null ? page < last : true)
  const maxButtons = 5
  const windowStart = last != null ? Math.max(0, Math.min(page - 2, Math.max(0, last - maxButtons + 1))) : Math.max(0, page - 2)
  // Without a known page count a full page means "there may be more" (the › arrow,
  // driven by hasNext), not "there are two more pages". Speculative page+N buttons
  // produced phantom trailing pages that rendered empty when the data ended on a
  // page boundary.
  const windowEnd = last != null ? Math.min(last, windowStart + maxButtons - 1) : page
  const numbered: number[] = []
  for (let n = windowStart; n <= windowEnd; n++) numbered.push(n)
  // hasNext stays authoritative one page past a known last page: a total is only as
  // fresh as its cache, and a newest-first list that has grown since must not
  // dead-end before its new last page.
  const go = (n: number) => { if (n >= 0 && (last == null || n <= last || (n === page + 1 && canNext))) onPage(n) }
  // A deep link can still name a page the list does not reach (an old bookmark, a
  // hand-edited number). Saying "Page 27 of 26" would read as a contradiction, so
  // name the position instead; the numbered buttons already only offer real pages.
  const info = last != null && page > last
    ? `Page ${(page + 1).toLocaleString('en-US')} · past the last page (${(last + 1).toLocaleString('en-US')})`
    : `Page ${(page + 1).toLocaleString('en-US')}${last != null ? ` of ${(last + 1).toLocaleString('en-US')}` : ''}`
  return (
    <div className="pager">
      <div className="info">{info}{note && <> · {note}</>}</div>
      <div className="btns">
        <button onClick={() => go(0)} disabled={page === 0} title="First" aria-label="First page">«</button>
        <button onClick={() => go(page - 1)} disabled={page === 0} title="Previous" aria-label="Previous page">‹</button>
        {numbered.map(n => <button key={n} className={n === page ? 'on' : ''} onClick={() => go(n)} aria-label={`Page ${n + 1}`} aria-current={n === page ? 'page' : undefined}>{n + 1}</button>)}
        <button onClick={() => go(page + 1)} disabled={!canNext} title="Next" aria-label="Next page">›</button>
        {/* Enabled from a page PAST the last one too — that is where a stale deep link
            lands, and » is the way back to real rows. */}
        {last != null && <button onClick={() => go(last)} disabled={page === last} title="Last" aria-label="Last page">»</button>}
        <form onSubmit={e => { e.preventDefault(); const n = parseInt(jump, 10); if (Number.isFinite(n) && n >= 1) go(n - 1); setJump('') }}>
          <input {...noAutofill} className="pager-jump" placeholder="Go to…" value={jump} onChange={e => setJump(e.target.value)} inputMode="numeric" aria-label="Go to page" />
        </form>
      </div>
    </div>
  )
}
// A clickable table row: a click on blank row space or Enter opens `to`. It
// navigates with navigate() rather than through an anchor, so it prefetches its
// page's chunk on intent itself, exactly as a Link does (router.tsx prefetchRoute:
// the chunk only, no api read).
export function rowNav(to: string) {
  const intent = () => prefetchRoute(to)
  return {
    className: 'clickable',
    tabIndex: 0,
    onPointerEnter: intent,
    onFocus: intent,
    onTouchStart: intent,
    onClick: (e: MouseEvent<HTMLElement>) => {
      // Let nested interactive elements (account/asset links, the copy button) own
      // their click — navigate to the row's target only when the click lands on
      // blank row space. So clicking an AddrPill in a activity row goes to that
      // account, not the row's extrinsic.
      if ((e.target as HTMLElement).closest('a, button')) return
      navigate(to)
    },
    onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
      if (e.key !== 'Enter' || e.target !== e.currentTarget) return
      e.preventDefault()
      navigate(to)
    },
  }
}

// Shared activity type-filter chips (Activity page, account & asset detail). The chip
// value maps to the backend activity `type` filter; 'all' is the unfiltered feed.
const ACTIVITY_CHIPS: { v: string; label: string }[] = [
  { v: 'all', label: 'All' }, { v: 'trade', label: 'Trade' }, { v: 'mm', label: 'Borrow' }, { v: 'liquidity', label: 'Liquidity' },
  { v: 'transfer', label: 'Transfer' }, { v: 'xcm', label: 'Cross-chain' }, { v: 'stake', label: 'Stake' }, { v: 'bond', label: 'Bond' }, { v: 'juicer', label: 'Juicer' }, { v: 'bil', label: 'BIL' }, { v: 'vote', label: 'Vote' },
]
const ACTIVITY_CHIP_VALUES = new Set(ACTIVITY_CHIPS.map(c => c.v))
export function normalizeActivityType(value: string): string {
  if (value === 'dca') return 'trade'   // dca is surfaced under the Trade feed (server does the same)
  if (value === 'otc') return 'trade'   // otc is surfaced under the Trade feed (server does the same)
  if (value === 'intent') return 'trade'   // intents too: a limit order is a trade the chain has yet to make
  if (value === 'xcswap') return 'trade'   // a cross-chain swap is a swap whose other half lands elsewhere
  return ACTIVITY_CHIP_VALUES.has(value) ? value : 'all'
}

// Per-category action filters (server matches these against row fields).
export const ACTIVITY_ACTIONS: Record<string, { v: string; label: string }[]> = {
  // Labels mirror the badges the activity table renders for each row, so the
  // filter names exactly what it filters — the renamed ones read from the badge's
  // own map rather than restating it. OTC (place/pull/fill) and ICE intents are
  // folded in here alongside swap/dca — their rows keep their own badges/slugs/
  // detail pages, only the Trade categorization changes. The intent values are
  // slugs (intent-fill covers partial fills too); their labels are the badge's own.
  trade: [
    { v: 'swap', label: 'Swap' }, { v: 'dca', label: 'DCA' }, { v: 'dca-failed', label: 'Failed DCA' },
    { v: 'otc-place', label: OTC_LABELS.Place }, { v: 'otc-pull', label: OTC_LABELS.Pull }, { v: 'otc-fill', label: OTC_LABELS.Fill },
    { v: 'intent-place', label: intentLabel('swap', 'Place') }, { v: 'intent-fill', label: intentLabel('swap', 'Fill') }, { v: 'intent-cancel', label: intentLabel('swap', 'Cancel') }, { v: 'intent-expire', label: intentLabel('swap', 'Expire') },
    { v: 'intent-dca-trade', label: intentLabel('dca', 'DcaTrade') },
    // Swapping OUT of Hydration to another chain. An action under Trade rather
    // than a chip of its own, because the chip named "Cross-chain" is XCM —
    // moving an asset to another chain, not selling into one.
    { v: 'xcswap', label: 'Cross-chain swap' },
  ],
  xcm: [{ v: 'out', label: 'Outgoing' }, { v: 'in', label: 'Incoming' }],
  liquidity: [{ v: 'Add', label: 'Add liquidity' }, { v: 'Remove', label: 'Remove liquidity' }, { v: 'Create', label: 'Create pool' }, { v: 'Destroy', label: 'Destroy pool' }, { v: 'Claim', label: LIQ_LABELS.Claim }, { v: 'ClaimReferral', label: LIQ_LABELS.ClaimReferral }, { v: 'CollectFees', label: LIQ_LABELS.CollectFees }, { v: 'Rebalance', label: LIQ_LABELS.Rebalance }, { v: 'Compound', label: LIQ_LABELS.Compound }],
  mm: [{ v: 'Supply', label: MM_LABELS.Supply }, { v: 'Withdraw', label: 'Withdraw' }, { v: 'Borrow', label: 'Borrow' }, { v: 'Repay', label: 'Repay' }, { v: 'LiquidationCall', label: MM_LABELS.LiquidationCall }, { v: 'ClaimRewards', label: MM_LABELS.ClaimRewards }],
  // Staking values ARE their labels — the server sends the action as a word, not a
  // runtime event name — so there is no mapping here to keep in step.
  stake: [{ v: 'Stake', label: 'Stake' }, { v: 'Add stake', label: 'Add stake' }, { v: 'Unstake', label: 'Unstake' }, { v: 'Force unstake', label: 'Force unstake' }, { v: 'Staking reward', label: 'Staking reward' }, { v: 'GIGAHDX Stake', label: 'GIGAHDX Stake' }, { v: 'GIGAHDX Unstake', label: 'GIGAHDX Unstake' }, { v: 'GIGAHDX Cancel Unstake', label: 'GIGAHDX Cancel Unstake' }, { v: 'GIGAHDX Unlock', label: 'GIGAHDX Unlock' }, { v: 'GIGAHDX Migrate', label: 'GIGAHDX Migrate' }, { v: 'GIGAHDX Yield', label: 'GIGAHDX Yield' }, { v: 'GIGAHDX Reward', label: 'GIGAHDX Reward' }, { v: 'Collator payout', label: 'Collator payout' }],
  // Bond values are the server's action words too; the labels are the badges'.
  // A primary sale's acts are bond rows too (OTC rows the Bond filter admits).
  bond: (['Purchase', 'Rollover', 'SellBack', 'Redeem', 'Issue', 'SaleOpen', 'SaleClose'] as const).map(v => ({ v, label: BOND_LABELS[v] })),
  // Juicer values are the server's action slugs; the labels are the badges'.
  juicer: [
    { v: 'juicer-deposit', label: JUICER_LABELS.Deposit }, { v: 'juicer-withdraw', label: JUICER_LABELS.Withdraw },
    { v: 'juicer-unwind', label: JUICER_LABELS.Unwind }, { v: 'juicer-settle', label: JUICER_LABELS.Settle },
    { v: 'juicer-claim', label: JUICER_LABELS.Claim }, { v: 'juicer-claim-surplus', label: JUICER_LABELS.ClaimSurplus },
    { v: 'juicer-harvest', label: JUICER_LABELS.Harvest }, { v: 'juicer-rebalance', label: JUICER_LABELS.Rebalance },
    { v: 'juicer-delever', label: JUICER_LABELS.Delever },
    { v: 'juicer-lever', label: JUICER_LABELS.Lever }, { v: 'juicer-unlever', label: JUICER_LABELS.Unlever },
  ],
  // BIL values are the server's action slugs; the labels are the badges'.
  bil: BIL_ACTION_FILTERS,
  // The value is the chain's own term; the label is how this app writes that side —
  // taken from the same mapping the badges use, so the two cannot diverge.
  vote: [{ v: 'Aye', label: voteSideLabel('Aye') }, { v: 'Nay', label: voteSideLabel('Nay') }],
}
// Clamp a deep-linked action to the active type's known actions ('' = all).
export function normalizeActivityAction(type: string, action: string): string {
  return ACTIVITY_ACTIONS[type]?.some(a => a.v === action) ? action : ''
}
export function ActivityChips({ value, onChange, action, onAction }: {
  value: string; onChange: (v: string) => void; action?: string; onAction?: (v: string) => void
}) {
  const active = normalizeActivityType(value)
  const actions = ACTIVITY_ACTIONS[active]
  // The tabs scroll sideways where they do not fit, so the chosen one is brought into
  // view: a shared link can open on a tab that starts outside it.
  const bar = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const show = () => {
      const el = bar.current
      const tab = el?.querySelector<HTMLElement>('.seg-btn.active')
      if (el && tab && el.scrollWidth > el.clientWidth) el.scrollTo({ left: tab.offsetLeft - (el.clientWidth - tab.offsetWidth) / 2 })
    }
    show()
    // The tabs grow when the web font replaces the fallback.
    if (document.fonts?.status === 'loading') void document.fonts.ready.then(show)
  }, [active])
  return (
    <div className="activity-chips">
      {/* The accent pill glides between the tabs (tabsInk writes --ink-left/--ink-width). */}
      <div className="seg-bar" ref={bar} role="group" aria-label="Activity type">
        {ACTIVITY_CHIPS.map(c => <button key={c.v} type="button" aria-pressed={active === c.v} className={`seg-btn${active === c.v ? ' active' : ''}`} onClick={() => onChange(c.v)}>{c.label}</button>)}
      </div>
      {actions && onAction && (
        <select className="activity-action" value={normalizeActivityAction(active, action ?? '')} onChange={e => onAction(e.target.value)} aria-label="Action filter">
          <option value="">All actions</option>
          {actions.map(a => <option key={a.v} value={a.v}>{a.label}</option>)}
        </select>
      )}
    </div>
  )
}

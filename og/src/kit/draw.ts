import './fonts.ts'
import { createCanvas, Path2D, type Canvas, type Image, type SKRSContext2D } from '@napi-rs/canvas'
import { change, stamp } from './format.ts'
import { F, H, PAD, T, W, type Font } from './theme.ts'

export type G = SKRSContext2D
export interface Card { canvas: Canvas; g: G }
export interface TextOptions { align?: 'left' | 'right' | 'center'; max?: number; track?: number; minSize?: number }

// The logo's path (explorer-ui/public/favicon.svg), on its 20-unit square.
const LOGO = new Path2D('M18.0532 11.3604C18.2827 11.1319 18.5778 10.8381 18.8718 10.5463C19.5265 9.89543 19.5265 8.83853 18.8718 8.18664L18.1782 7.49598C15.6959 9.96786 11.982 10.4637 9.00484 8.98646C11.017 9.35678 13.1028 9.06807 14.951 8.0785C16.1876 7.41641 16.4222 5.74741 15.4295 4.75886L11.3366 0.683262C10.4217 -0.227754 8.93928 -0.227754 8.02542 0.683262L3.61392 5.07613C6.51941 3.84682 10.0089 4.4171 12.3714 6.78594C8.76716 5.04349 4.30136 5.66171 1.3088 8.64164C1.07931 8.87016 0.78323 9.16499 0.490223 9.45676C-0.163408 10.1086 -0.163408 11.1645 0.490223 11.8154L1.18279 12.505C3.66515 10.0332 7.37896 9.53735 10.3562 11.0146C8.34404 10.6442 6.25816 10.933 4.40996 11.9225C3.17339 12.5846 2.93878 14.2536 3.93152 15.2422L8.0244 19.3178C8.93928 20.2288 10.4217 20.2288 11.3356 19.3178L15.7471 14.9249C12.8416 16.1542 9.35215 15.5839 6.98965 13.2151C10.5938 14.9575 15.0596 14.3393 18.0522 11.3594L18.0532 11.3604Z')

const setFont = (g: G, font: Font, size: number) => { g.font = `${size}px ${F[font]}, ${F.body}, ${F.emoji}` }
export function measure(g: G, s: string, font: Font, size: number, track = 0): number {
  setFont(g, font, size); g.letterSpacing = `${track}px`; const w = g.measureText(s).width; g.letterSpacing = '0px'; return w
}
const chars = new Intl.Segmenter('en', { granularity: 'grapheme' })
/** Cut to a width, never through an emoji or an accented letter. */
export function fit(g: G, s: string, font: Font, size: number, max: number): string {
  if (measure(g, s, font, size) <= max) return s
  const parts = [...chars.segment(s)].map(p => p.segment); let lo = 0, hi = parts.length
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (measure(g, `${parts.slice(0, m).join('').trimEnd()}…`, font, size) <= max) lo = m; else hi = m - 1 }
  return `${parts.slice(0, lo).join('').trimEnd()}…`
}
/** Text on its baseline; returns its width. With `max` it first shrinks to `minSize`, then is cut. */
export function text(g: G, s: string, x: number, y: number, font: Font, size: number, color: string, o: TextOptions = {}): number {
  let px = size
  if (o.max && o.minSize) while (px > o.minSize && measure(g, s, font, px, o.track) > o.max) px -= 2
  const t = o.max ? fit(g, s, font, px, o.max) : s
  setFont(g, font, px); g.letterSpacing = `${o.track ?? 0}px`; const w = g.measureText(t).width
  g.fillStyle = color; g.textAlign = 'left'; g.textBaseline = 'alphabetic'
  g.fillText(t, o.align === 'right' ? x - w : o.align === 'center' ? x - w / 2 : x, y); g.letterSpacing = '0px'
  return w
}
/** Lines of at most `max` px; the last of `lines` is cut. */
export function wrap(g: G, s: string, font: Font, size: number, max: number, lines: number): string[] {
  const out: string[] = []; let cur = ''
  for (const word of s.trim().split(/\s+/)) { const next = cur ? `${cur} ${word}` : word; if (!cur || measure(g, next, font, size) <= max) cur = next; else { out.push(cur); cur = word } }
  out.push(cur)
  const kept = out.length > lines ? [...out.slice(0, lines - 1), `${out.slice(lines - 1).join(' ')}`] : out
  return kept.map(l => fit(g, l, font, size, max))
}
// A number in copy with its sign and unit ("$50k", "24H", "2h", "2026-08-25"); not the digits of a name (H2O, v3, 2-Pool).
const NUMBER = /(?<![\p{L}\d.])([#$−+<>~≥]*\d(?:[\d.,:-]*\d)?(?:[%×]|[kMBdhmsHDW](?!\p{L}))?(?![\p{L}\d]|-\p{L}))/u
/** Copy split into its words and, at the odd places, its numbers. */
export const numbers = (s: string): string[] => s.split(NUMBER)
const pieces = (s: string, font: Font) => numbers(s).map((p, i) => [p, i % 2 ? (font === 'bodyMedium' ? 'monoBold' : 'mono') : font] as const).filter(([p]) => p)
const across = (g: G, s: string, size: number, font: Font) => pieces(s, font).reduce((w, [p, f]) => w + measure(g, p, f, size), 0)
/** A line of copy with its numbers in the mono face, shrunk and cut as text() does; returns its width. */
export function words(g: G, s: string, x: number, y: number, size: number, color: string, o: { font?: Font; align?: 'left' | 'right' | 'center'; max?: number; minSize?: number } = {}): number {
  const { font = 'body', max = Infinity, minSize = size } = o; let px = size; while (px > minSize && across(g, s, px, font) > max) px -= 1
  const w = across(g, s, px, font); if (w > max) return text(g, s, x, y, font, px, color, { align: o.align, max })
  let at = o.align === 'right' ? x - w : o.align === 'center' ? x - w / 2 : x; for (const [p, f] of pieces(s, font)) at += text(g, p, at, y, f, px, color); return w
}
export function box(g: G, x: number, y: number, w: number, h: number, r: number | number[], fill?: string, stroke?: string, lineWidth = 2): void {
  g.beginPath(); g.roundRect(x, y, w, h, r); if (fill) { g.fillStyle = fill; g.fill() } if (stroke) { g.strokeStyle = stroke; g.lineWidth = lineWidth; g.stroke() }
}

/** Cards drawn without a part that came too late: sent, never stored, so the next reader gets the whole card. */
export const unfinished = new WeakSet<Canvas>()

export type Site = 'explorer' | 'preis'
/** An empty card: the ground, the wordmark of its site and when it was drawn. */
export function frame(site: Site, asOf?: string | number | Date | null): Card {
  const canvas = createCanvas(W, H), g = canvas.getContext('2d')
  g.fillStyle = T.bg; g.fillRect(0, 0, W, H)
  g.save(); g.translate(PAD, 40); g.scale(1.75, 1.75); g.fillStyle = T.accent; g.fill(LOGO); g.restore()
  const w = text(g, 'Hydration', 102, 70, 'title', 34, T.high)
  g.save(); g.translate(102 + w + 14, 70); g.transform(1, 0, -.2, 1, 0, 0); text(g, site, 0, 0, 'titleLight', 34, T.accent); g.restore()
  if (asOf != null) text(g, stamp(asOf), W - PAD, 68, 'mono', 21, T.low, { align: 'right' })
  return { canvas, g }
}

export interface HeadOptions { title: string; sub?: string | null; value?: string | null; valueNote?: string | null; valueColor?: string; image?: Image | Canvas | null; emoji?: string | null; round?: boolean }
/** The card's top row: picture, title with a line under it, and the one figure on the right. Ends at y 264. */
export function head(g: G, o: HeadOptions): { x: number; titleMax: number } {
  const picture = !!(o.image || o.emoji), x = picture ? 232 : PAD
  if (o.emoji) avatar(g, o.emoji, 130, 190, 74, o.round !== false)
  else if (o.image) g.drawImage(o.image, PAD, 116, 148, 148)
  const vw = o.value ? measure(g, o.value, 'monoBold', 72) : 0, titleMax = W - PAD - x - (vw ? vw + 40 : 0)
  text(g, o.title, x, 184, 'title', 72, T.high, { max: titleMax, minSize: 44 })
  const nw = o.valueNote ? words(g, o.valueNote, W - PAD, 234, 30, o.valueColor ?? T.mid, { font: 'bodyMedium', align: 'right' }) + 40 : 0
  if (o.sub) words(g, o.sub, x + 2, 234, 30, T.mid, { max: W - PAD - x - nw })
  if (o.value) text(g, o.value, W - PAD, 184, 'monoBold', 72, T.high, { align: 'right' })
  return { x, titleMax }
}
/** An emoji on its white disc (or, for a tag, its rounded square). */
export function avatar(g: G, emoji: string, cx: number, cy: number, r: number, round = true): void {
  box(g, cx - r, cy - r, r * 2, r * 2, round ? r : r * .54, T.card, T.line)
  const size = r * 1.22; setFont(g, 'emoji', size); g.textBaseline = 'alphabetic'
  const m = g.measureText(emoji); g.fillStyle = T.high; g.textAlign = 'left'
  // Centred on the glyph's own ink, not on its advance and line box.
  g.fillText(emoji, cx - (m.actualBoundingBoxRight - m.actualBoundingBoxLeft) / 2, cy + (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2)
}
/** An address in the link colour with its last three characters in ink, as the explorer sets it. */
export function address(g: G, a: string, x: number, y: number, size = 30): number {
  const s = a.length > 20 ? `${a.slice(0, 8)}…${a.slice(-8)}` : a, w = text(g, s.slice(0, -3), x, y, 'mono', size, T.sky)
  return w + text(g, s.slice(-3), x + w, y, 'mono', size, T.high)
}
export const changeColor = (f: number | null | undefined): string => (f == null || !Number.isFinite(f) || f === 0 ? T.mid : f < 0 ? T.redText : T.greenText)
/** "+3.1% 24H" and its colour, for head()'s valueNote and valueColor; nothing when unknown. */
export const changeNote = (f: number | null | undefined, over: string): { valueNote?: string; valueColor?: string } =>
  (f == null || !Number.isFinite(f) ? {} : { valueNote: `${change(f)} ${over}`, valueColor: changeColor(f) })

export interface Plot { x?: number; y?: number; w?: number; h?: number; base?: number; color?: string; zero?: boolean; /** The scale's ends, over the values' own. */ range?: [number, number]; lineWidth?: number; dot?: boolean }
/** A filled line, by default across the whole card and down to its lower edge. */
export function area(g: G, values: readonly number[], o: Plot = {}): void {
  const ys = values.filter(Number.isFinite); if (ys.length < 2) return
  const { x = 0, y = 300, w = W - 8, h = 210, base = H, color = T.green, zero = true, lineWidth = 4, dot = true } = o
  const lo = o.range?.[0] ?? (zero ? Math.min(0, ...ys) : Math.min(...ys)), hi = o.range?.[1] ?? Math.max(...ys), X = (i: number) => x + i / (ys.length - 1) * w, Y = (v: number) => (hi === lo ? y + h / 2 : y + h - (v - lo) / (hi - lo) * h)
  const line = () => { g.beginPath(); ys.forEach((v, i) => (i ? g.lineTo(X(i), Y(v)) : g.moveTo(X(i), Y(v)))) }
  // Across the whole card the ground runs on to its edge, beyond the room kept for the dot.
  const end = o.x == null && o.w == null ? W : x + w
  line(); g.lineTo(end, Y(ys.at(-1)!)); g.lineTo(end, base); g.lineTo(x, base); g.closePath()
  const f = g.createLinearGradient(0, y, 0, base); f.addColorStop(0, `${color}55`); f.addColorStop(1, `${color}06`); g.fillStyle = f; g.fill()
  line(); g.lineTo(end, Y(ys.at(-1)!)); g.strokeStyle = color; g.lineWidth = lineWidth; g.lineJoin = 'round'; g.stroke()
  if (dot) { g.beginPath(); g.arc(X(ys.length - 1), Y(ys.at(-1)!), 8, 0, 7); g.fillStyle = color; g.fill(); g.strokeStyle = T.bg; g.lineWidth = 3; g.stroke() }
}
/** Bars on a baseline; `strong` marks the newest ones. */
export function bars(g: G, values: readonly number[], o: Plot & { strong?: number } = {}): void {
  const { x = PAD, y = 290, w = W - 2 * PAD, h = 300, color = T.accent, strong = 0 } = o, top = Math.max(...values, 0), step = w / Math.max(1, values.length), gap = Math.min(4, step * .25)
  if (top > 0) values.forEach((v, i) => { const bh = Math.max(v > 0 ? 2 : 0, v / top * h); if (bh) box(g, x + i * step, y + h - bh, step - gap, bh, [Math.min(5, bh, step / 3), Math.min(5, bh, step / 3), 0, 0], i >= values.length - strong ? color : `${color}66`) })
  g.fillStyle = T.line; g.fillRect(x, y + h, w, 2)
}
export type Stat = [label: string, value: string, color?: string]
/** Up to four labelled figures along the lower edge, on a veil when they sit on a chart. */
export function stats(g: G, items: readonly Stat[], o: { x?: number; y?: number; gap?: number; veil?: boolean } = {}): void {
  const { x = PAD, y = 560, gap = 52, veil = true } = o
  const widths = items.map(([k, v]) => Math.max(measure(g, k.toUpperCase(), 'mono', 20, 1.5), measure(g, v, 'monoBold', 32))), total = widths.reduce((a, b) => a + b + gap, -gap)
  if (veil && items.length) { g.globalAlpha = .86; box(g, x - 16, y - 32, total + 32, 84, 16, T.bg); g.globalAlpha = 1 }
  let at = x; items.forEach(([k, v, color], i) => { text(g, k.toUpperCase(), at, y, 'mono', 20, T.low, { track: 1.5 }); text(g, v, at, y + 38, 'monoBold', 32, color ?? T.high); at += widths[i]! + gap })
}
/** A small state label ("EXECUTED"); returns its width. */
export function pill(g: G, s: string, x: number, y: number, color: string, ink: string = color): number {
  const w = measure(g, s.toUpperCase(), 'monoBold', 24, 1) + 36; box(g, x, y, w, 44, 22, `${color}2b`); text(g, s.toUpperCase(), x + 18, y + 31, 'monoBold', 24, ink, { track: 1 }); return w
}

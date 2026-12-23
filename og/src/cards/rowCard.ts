// The card of one activity row: what was exchanged, what went from whom to whom, or a vote.
import type { Canvas } from '@napi-rs/canvas'
import { box, measure, text, wrap, type G } from '../kit/draw.ts'
import { usd } from '../kit/format.ts'
import { assetIcon } from '../kit/icons.ts'
import { drawFace, drawPerson, personFace, personWidth } from '../kit/people.ts'
import { PAD, T, W } from '../kit/theme.ts'
import { arrow, chainIcon, foot, opening, run, runFit, sum, token } from './activityParts.ts'
import type { Asset, End, Leg, Picture, Told } from './activityRows.ts'

export interface Hop { pool: string; assetIn: Asset; assetOut: Asset }
const CY = 256, R = 66, LEFT = PAD + R, RIGHT = W - PAD - R, X1 = LEFT + R + 26, X2 = RIGHT - R - 26, MID = W / 2

/** One side of an exchange: its amount and token under the icon. */
function side(g: G, leg: Leg, x: number, align: 'left' | 'right', max: number): void {
  const figure = leg.raw == null ? null : `${leg.least ? '≥' : ''}${sum(leg.raw, leg.asset)}`
  if (figure) text(g, figure, x, 392, 'monoBold', 66, T.high, { align, max, minSize: 40 })
  text(g, `${leg.asset.symbol}${leg.note ? ` ${leg.note}` : ''}`, x, figure ? 440 : 392, 'bodyMedium', figure ? 34 : 54, figure ? T.mid : T.high, { align, max, minSize: figure ? 26 : 34 })
}
async function exchange(g: G, p: Extract<Picture, { kind: 'exchange' }>, color: string, route: readonly Hop[]): Promise<void> {
  const middle = route.slice(0, -1).map(h => h.assetOut), shown = middle.length > 6 ? [] : middle
  const [a, b, ...between] = await Promise.all([p.from.asset, p.to.asset, ...shown].map(x => assetIcon(x)))
  token(g, a!, LEFT, CY, R); token(g, b!, RIGHT, CY, R)
  if (p.joint === 'arrow') {
    arrow(g, X1, X2, CY, p.dashed ? T.low : color, { dashed: p.dashed })
    // The venues over the line, the tokens the route went through on it.
    const span = (X2 - X1) / Math.max(1, route.length), r = 26
    shown.forEach((_, i) => { const x = X1 + (i + 1) * span; box(g, x - r - 7, CY - r - 7, 2 * r + 14, 2 * r + 14, r + 7, T.bg); token(g, between[i]!, x, CY, r) })
    const names = route.map(h => h.pool), wide = Math.max(0, ...names.map(n => measure(g, n, 'mono', 21)))
    if (names.length && shown.length === middle.length && wide < span - 14) names.forEach((n, i) => text(g, n, X1 + (i + .5) * span, CY - 40, 'mono', 21, T.low, { align: 'center' }))
  } else if (p.joint === 'plus') { box(g, MID - 23, CY - 4, 46, 8, 4, color); box(g, MID - 4, CY - 23, 8, 46, 4, color) } else {
    g.fillStyle = T.line; g.fillRect(X1, CY - 1, X2 - X1, 3); const w = measure(g, 'for', 'titleLight', 44); box(g, MID - w / 2 - 22, CY - 30, w + 44, 60, 10, T.bg); text(g, 'for', MID, CY + 13, 'titleLight', 44, color, { align: 'center' })
  }
  // The longer side may take more than its half.
  const wa = Math.max(p.from.raw == null ? 0 : measure(g, sum(p.from.raw, p.from.asset), 'monoBold', 66), measure(g, p.from.asset.symbol, 'bodyMedium', 34)), half = Math.min(700, Math.max(380, wa)), all = W - 2 * PAD - 48
  side(g, p.from, PAD, 'left', half); side(g, p.to, W - PAD, 'right', all - half)
}
async function end(g: G, e: End, left: boolean): Promise<void> {
  const cx = left ? LEFT : RIGHT, x = left ? PAD : W - PAD, align = left ? 'left' : 'right', max = 500
  if ('person' in e) { drawFace(g, await personFace(e.person), cx, CY, R); drawPerson(g, e.person, x, 388, 40, max, align) }
  else if ('place' in e) { drawFace(g, { emoji: e.place.emoji, image: null, photo: false, round: false }, cx, CY, R); text(g, e.place.name, x, 388, 'bodyMedium', 40, T.high, { align, max }) }
  else {
    token(g, await chainIcon(e.at), cx, CY, R); text(g, e.at.chain, x, 388, 'title', 42, T.high, { align, max })
    const p = e.at.account; if (!p) return
    if (!p.emoji) { drawPerson(g, p, x, 436, 30, max, align); return }
    const f = await personFace(p)
    if (left) { drawFace(g, f, x + 19, 426, 19); drawPerson(g, p, x + 50, 436, 30, max - 50) } else { const w = personWidth(g, p, 30, max - 50); drawPerson(g, p, x, 436, 30, max - 50, 'right'); drawFace(g, f, x - w - 31, 426, 19) }
  }
}
export interface Step { chain: string; ok: boolean; at: string }
async function flow(g: G, p: Extract<Picture, { kind: 'flow' }>, color: string, hops: readonly Step[] = []): Promise<void> {
  const icons = await Promise.all(p.legs.map(l => assetIcon(l.asset)))
  await Promise.all([end(g, p.from, true), end(g, p.to, false)])
  const way = p.way ?? 'done', y = CY + 34
  if (way === 'done') arrow(g, X1, X2, y, color)
  else {
    // As far as it got in full, the rest of the way in dots.
    arrow(g, X1, MID, y, way === 'failed' ? T.red : color, { head: false }); arrow(g, MID + 16, X2, y, T.lowest, { dashed: true })
    if (way === 'failed') { box(g, MID - 22, y - 22, 44, 44, 22, T.red); g.strokeStyle = T.card; g.lineWidth = 6; g.lineCap = 'round'; g.beginPath(); g.moveTo(MID - 8, y - 8); g.lineTo(MID + 8, y + 8); g.moveTo(MID + 8, y - 8); g.lineTo(MID - 8, y + 8); g.stroke(); g.lineCap = 'butt' }
    else { box(g, MID - 24, y - 24, 48, 48, 24, `${T.accent}33`); box(g, MID - 13, y - 13, 26, 26, 13, T.accent) }
  }
  const passed = hops.slice(1, -1).slice(0, 3)
  if (way === 'done') for (const [i, h] of passed.entries()) { const x = X1 + (X2 - X1) * (i + 1) / (passed.length + 1); box(g, x - 30, y - 30, 60, 60, 30, T.bg); token(g, await chainIcon({ chain: h.chain }), x, y, 24) }
  // What moved, over the line.
  const leg = p.legs[0]!, figure = leg.raw == null ? [] : [{ s: sum(leg.raw, leg.asset), font: 'monoBold' as const, size: 62, color: T.high }], r = 28, max = X2 - X1 - 2 * r - 18
  const parts = [...figure, { s: leg.asset.symbol, font: 'bodyMedium' as const, size: 40, color: T.mid }]
  const { w } = runFit(g, parts, max)
  token(g, icons[0]!, MID - (w + 2 * r + 16) / 2 + r, CY - 38, r); run(g, parts, MID - (w + 2 * r + 16) / 2 + 2 * r + 16, CY - 18, max)
}
function vote(g: G, p: Extract<Picture, { kind: 'vote' }>): void {
  const color = p.side === 'Aye' ? T.green : p.side === 'Nay' ? T.red : T.vote
  box(g, PAD, 190, 270, 262, 40, color); text(g, p.side, PAD + 135, 345, 'title', 96, T.card, { align: 'center', max: 226, minSize: 44 })
  const x = PAD + 310, max = W - PAD - x, numbered = p.ref != null && p.subject !== `Referendum #${p.ref}`
  const size = measure(g, p.subject, 'title', 60) > max * 1.9 ? 48 : 60, lines = wrap(g, p.subject, 'title', size, max, 3)
  // Centred on the ballot's height.
  const top = 321 - (lines.length * size * 1.14 + (numbered ? 44 : 0)) / 2
  if (numbered) text(g, `Referendum #${p.ref}`, x, top + 24, 'mono', 28, T.low)
  lines.forEach((l, i) => text(g, l, x, top + (numbered ? 44 : 0) + size * .86 + i * size * 1.14, 'title', size, T.high))
}

/** One activity row on its card. */
export async function rowCard(t: Told, more: { route?: readonly Hop[]; steps?: readonly Step[]; note?: string } = {}): Promise<Canvas> {
  const { canvas, g } = opening(t.at, { ...t, note: more.note ?? t.note })
  if (t.picture.kind === 'exchange') await exchange(g, t.picture, t.color, more.route ?? [])
  else if (t.picture.kind === 'flow') await flow(g, t.picture, t.color, more.steps)
  else if (t.picture.kind === 'vote') vote(g, t.picture)
  else wrap(g, t.label, 'title', 104, W - 2 * PAD, 2).forEach((l, i) => text(g, l, PAD, 310 + i * 108, 'title', 104, T.high))
  // In a flow both sides are drawn with their names; elsewhere the foot names the account.
  const named = t.picture.kind === 'flow'
  foot(g, { who: !named && t.who ? { person: t.who, face: await personFace(t.who), role: t.role } : null, stats: t.stats, big: t.value != null ? { label: 'VALUE', value: usd(t.value) } : null })
  return canvas
}

// The chain itself: a block, an extrinsic, an event, and the lists of each.
import type { Canvas } from '@napi-rs/canvas'
import { box, frame, head, measure, stats, text, words, type G, type Stat } from '../kit/draw.ts'
import { count, day, plain, usd } from '../kit/format.ts'
import { assetIcon } from '../kit/icons.ts'
import { drawFace, drawPerson, personFace, type Person } from '../kit/people.ts'
import { displayAddress } from '../kit/ss58.ts'
import { PAD, T, W } from '../kit/theme.ts'
import type { Route } from '../routes.ts'
import { get } from '../upstream.ts'
import { arrow, foot, opening, palletColor, run, sum, token, type Run } from './activityParts.ts'
import { badge, success, tell, type Asset, type Row, type State } from './activityRows.ts'

interface Extrinsic { blockHeight: number; index: number; timestamp: string; signer: Person | null; success: boolean; callName: string; fee: string | null; finalized?: boolean; mempool?: boolean }
interface Event { eventIndex: number; extrinsicIndex: number | null; name: string }
interface Block { height: number; timestamp: string; author: Person | null; extrinsicCount: number; eventCount: number; finalized?: boolean; extrinsics: Extrinsic[]; events: Event[]; eventsShown?: number }
const unsettled: State = { word: 'Not final yet', color: T.amber, ink: T.amberText }
const split = (name: string): [string, string] => { const i = name.indexOf('.'); return i < 0 ? [name, ''] : [name.slice(0, i), name.slice(i + 1)] }

/** Small squares in rows, one per event, no wider than `w` and no taller than `h`. */
function marks(g: G, colors: readonly string[], x: number, y: number, w: number, h: number, most: number, middle = false): void {
  if (!colors.length) return
  let size = most; const gap = (s: number) => Math.max(2, s * .3), per = (s: number) => Math.max(1, Math.floor((w + gap(s)) / (s + gap(s))))
  while (size > 4 && Math.ceil(colors.length / per(size)) * (size + gap(size)) - gap(size) > h) size--
  const step = size + gap(size), n = per(size), across = colors.length >= n && n > 1 ? (w - size) / (n - 1) : step, room = n * Math.floor((h + gap(size)) / step)
  if (middle) y += Math.max(0, h - Math.ceil(Math.min(room, colors.length) / n) * step + gap(size)) / 2
  colors.slice(0, room).forEach((c, i) => box(g, x + i % n * across, y + Math.floor(i / n) * step, size, size, size * .25, c))
}

async function block([height = '']: string[]): Promise<Canvas> {
  const b = await get<Block>(`/explorer/block/${height}`), { canvas, g } = opening(b.timestamp, { label: 'Block', color: T.neutral, state: b.finalized === false ? unsettled : null })
  text(g, count(b.height), PAD, 240, 'monoBold', 80, T.high)
  // The block as a box on its chain, with a compartment per extrinsic and its events inside.
  const top = 272, h = 184, bottom = top + h
  g.fillStyle = T.lowest; g.fillRect(0, top + h / 2 - 3, PAD, 6); g.fillRect(W - PAD, top + h / 2 - 3, PAD, 6)
  box(g, -60, top + 16, 84, h - 32, 20, T.soft, T.line); box(g, W - 24, top + 16, 84, h - 32, 20, T.soft, T.line)
  box(g, PAD, top, W - 2 * PAD, h, 26, T.card, T.line)
  const all = b.extrinsics, known = (b.eventsShown ?? b.events.length) >= b.eventCount, inner = W - 2 * PAD - 32, pad = 10
  const events = (i: number | null): string[] => b.events.filter(e => e.extrinsicIndex === i).map(e => palletColor(e.name))
  if (all.length && all.length <= 8) {
    // What people sent gets the room; what the author puts into every block is narrow.
    const weights = all.map(x => (x.signer || all.every(y => !y.signer) ? 1 : 0)), narrow = 54, wide = (inner - pad * (all.length - 1) - narrow * weights.filter(w => !w).length) / Math.max(1, weights.filter(Boolean).length)
    let x = PAD + 16
    all.forEach((e, i) => {
      const w = weights[i] ? wide : narrow, color = e.success ? palletColor(e.callName) : T.red, [pallet, method] = split(e.callName)
      box(g, x, top + 16, w, h - 32, 14, `${color}1f`); g.save(); g.beginPath(); g.roundRect(x, top + 16, w, h - 32, 14); g.clip(); g.fillStyle = color; g.fillRect(x, top + 16, w, 6); g.restore()
      if (w > 110) { text(g, pallet, x + 14, top + 52, 'monoBold', 22, color, { max: w - 24, minSize: 18 }); text(g, method, x + 14, top + 82, 'mono', 22, T.mid, { max: w - 24, minSize: 16 }) }
      if (known) marks(g, events(e.index), x + 14, top + (w > 110 ? 98 : 36), w - 28, bottom - 30 - top - (w > 110 ? 98 : 36), w > 110 ? 46 : 16)
      x += w + pad
    })
  } else marks(g, all.map(x => (x.success ? palletColor(x.callName) : T.red)), PAD + 24, top + 24, W - 2 * PAD - 48, h - 48, 96, true)
  foot(g, { who: b.author ? { person: b.author, face: await personFace(b.author), role: 'Author' } : null, stats: [['Extrinsics', count(b.extrinsicCount)], ['Events', count(b.eventCount)]] })
  return canvas
}

interface Fee { asset: Asset; amount: string }
interface ExtrinsicFull extends Extrinsic { events: Event[]; errorReason: { label: string } | null; innerErrorReason?: { label: string }; feePayment?: Fee }
const HDX: Asset = { assetId: 0, symbol: 'HDX', decimals: 12 }
/** The names that come most often, with how often. */
export function commonest(names: readonly string[], most: number): [string, number][] {
  const n = new Map<string, number>(); for (const s of names) n.set(s, (n.get(s) ?? 0) + 1)
  return [...n].sort((a, b) => b[1] - a[1]).slice(0, most)
}
function legend(g: G, items: readonly [string, number][], color: (s: string) => string, y: number): void {
  let x = PAD
  for (const [s, n] of items) {
    const figure = `${s} ${count(n)}`, w = measure(g, figure, 'mono', 24); if (x + 30 + w > W - PAD) break
    box(g, x, y - 18, 18, 18, 5, color(s)); text(g, s, x + 30, y, 'mono', 24, T.mid); text(g, count(n), x + 30 + w, y, 'monoBold', 24, T.high, { align: 'right' }); x += w + 66
  }
}
async function extrinsic(path: string): Promise<Canvas> {
  const x = await get<ExtrinsicFull>(path), [pallet, method] = split(x.callName), color = palletColor(x.callName), reason = x.success ? x.innerErrorReason?.label : x.errorReason?.label
  const { canvas, g } = opening(x.timestamp, { label: pallet, color, state: x.mempool ? { word: 'In the pool', color: T.amber, ink: T.amberText } : x.finalized === false ? unsettled : success(x.success) })
  text(g, method, PAD, 238, 'title', 76, T.high, { max: W - 2 * PAD, minSize: 40 })
  words(g, x.mempool ? 'Extrinsic not in a block yet' : `Extrinsic ${x.index} in block ${count(x.blockHeight)}`, PAD, 288, 30, T.mid)
  marks(g, x.events.map(e => palletColor(e.name)), PAD, 320, W - 2 * PAD, reason ? 60 : 88, 60)
  if (reason) { const w = Math.min(W - 2 * PAD, measure(g, reason, 'monoBold', 28) + 40); box(g, PAD, 404, w, 52, 14, `${T.red}22`); text(g, reason, PAD + 20, 440, 'monoBold', 28, T.redText, { max: w - 40 }) } else legend(g, commonest(x.events.map(e => split(e.name)[0]), 5), palletColor, 452)
  const fee = x.feePayment ?? (x.fee != null ? { asset: HDX, amount: x.fee } : null), extra: Stat[] = [['Events', count(x.events.length)]]
  if (fee) extra.unshift(['Fee', `${sum(fee.amount, fee.asset)} ${fee.asset.symbol}`])
  foot(g, { who: x.signer ? { person: x.signer, face: await personFace(x.signer), role: 'Signer' } : null, stats: x.signer ? extra : [['Origin', 'Block author'], ...extra] })
  return canvas
}

interface EventFull extends Event { blockHeight: number; timestamp: string; args: unknown; evmDecoded?: { name: string; params: { name: string; value: unknown }[] }; extrinsic: Extrinsic | null }
/** What an event carries, one line per value: nested ones by their path ("vote.balance"), accounts by their address. */
export function argLines(args: unknown, most: number): [string, string][] {
  const out: [string, string][] = []
  // 32 bytes are an account, unless their name says they are a hash or a log's data.
  const show = (key: string, v: unknown): string => (/(topics|data|hash|id)$/i.test(key) ? String(v) : displayAddress(String(v)))
  const walk = (key: string, v: unknown): void => {
    if (out.length >= most || v == null) return
    if (Array.isArray(v) && v.every(i => typeof i !== 'object')) { if (v.length) out.push([key, v.map(i => show(key, i)).join(', ')]) } else if (typeof v === 'object') for (const [k, i] of Object.entries(v)) { if (!k.startsWith('_')) walk(key && !Array.isArray(v) ? `${key}.${k}` : Array.isArray(v) ? key : k, i) } else out.push([key || 'value', show(key, v)])
  }
  walk('', args)
  return out
}
async function event([height = '', index = '']: string[]): Promise<Canvas> {
  const [e, b] = await Promise.all([get<EventFull>(`/explorer/event/${height}/${index}`), get<Block>(`/explorer/block/${height}`)]), [pallet, name] = split(e.name), color = palletColor(e.name)
  const { canvas, g } = opening(e.timestamp, { label: pallet, color, note: e.evmDecoded ? name : undefined, state: b.finalized === false ? unsettled : null })
  text(g, e.evmDecoded?.name ?? name, PAD, 238, 'title', 76, T.high, { max: W - 2 * PAD, minSize: 40 })
  const lines = argLines(e.evmDecoded ? Object.fromEntries(e.evmDecoded.params.map(p => [p.name, p.value])) : e.args, 3), kw = Math.min(330, Math.max(0, ...lines.map(([k]) => measure(g, k, 'body', 28))) + 28)
  lines.forEach(([k, v], i) => {
    const y = 296 + i * 44; text(g, k, PAD, y, 'body', 28, T.mid, { max: kw - 16 })
    const s = plain(v) || '—', address = /^0x[0-9a-f]{40}$|^1[1-9A-HJ-NP-Za-km-z]{45,48}$/i.test(s)
    if (address) drawPerson(g, { address: s }, PAD + kw, y, 30, W - 2 * PAD - kw); else text(g, s, PAD + kw, y, 'mono', 30, T.high, { max: W - 2 * PAD - kw })
  })
  if (!lines.length) text(g, 'Carries no values', PAD, 296, 'body', 30, T.mid)
  // Where in its block it was emitted: all of the block's events in a row, this one raised.
  const n = Math.max(b.eventCount, e.eventIndex + 1), bar = Math.max(1.5, (W - 2 * PAD) / n * .7), step = n > 1 ? (W - 2 * PAD - bar) / (n - 1) : 0, y = 448
  for (let i = 0; i < n; i++) { const c = b.events[i]?.name, x = PAD + i * step; if (i !== e.eventIndex) { g.globalAlpha = .45; g.fillStyle = c ? palletColor(c) : T.lowest; g.fillRect(x, y, bar, 14); g.globalAlpha = 1 } }
  const w = Math.max(10, bar), at = Math.min(W - PAD - w, Math.max(PAD, PAD + e.eventIndex * step + (bar - w) / 2)); box(g, at - 3, y - 25, w + 6, 42, 6, T.bg); box(g, at, y - 22, w, 36, 4, color)
  const signer = e.extrinsic?.signer, more: Stat[] = [['Event', `#${e.eventIndex}`], ['Block', count(e.blockHeight)], ['Events in it', count(b.eventCount)]]
  foot(g, { who: signer ? { person: signer, face: await personFace(signer), role: 'Signer' } : null, stats: signer ? more : [...more, ['Raised by', e.extrinsic ? e.extrinsic.callName : 'The chain itself']] })
  return canvas
}

/** The newest row of every kind first, then the newest of the rest; in the order of the feed. */
export function varied(rows: readonly Row[], most: number): Row[] {
  const seen = new Set<string>(), first = rows.filter(r => { const k = badge(r).label; if (seen.has(k)) return false; seen.add(k); return true }).slice(0, most)
  const take = new Set([...first, ...rows.filter(r => !first.includes(r)).slice(0, most - first.length)])
  return rows.filter(r => take.has(r))
}
async function activity(_p: string[], now: Date): Promise<Canvas> {
  // The page's own first read: every kind, dust hidden.
  const rows = varied((await get<Row[]>('/explorer/activity?limit=25&offset=0&type=all&min=10')).filter(r => !r.mempool), 5), { canvas, g } = frame('explorer', now)
  text(g, 'Activity', PAD, 172, 'title', 64, T.high); text(g, 'just now on Hydration', PAD + measure(g, 'Activity', 'title', 64) + 20, 172, 'titleLight', 36, T.low)
  for (const [i, r] of rows.entries()) {
    const y = 212 + i * 77, t = tell(r), p = t.picture, base = y + 49, mid = y + 38.5
    if (i % 2 === 0) box(g, PAD - 20, y, W - 2 * PAD + 40, 77, 18, T.soft)
    text(g, t.label, PAD, base, 'bodyMedium', 30, t.color === T.neutral ? T.mid : t.color, { max: 280, minSize: 24 })
    const value = usd(t.value), vw = t.value == null ? 0 : text(g, value, W - PAD, base, 'monoBold', 34, T.high, { align: 'right' }), left = PAD + 304, room = W - PAD - left - vw - 32
    if (p.kind === 'exchange' || p.kind === 'flow') {
      const legs = p.kind === 'exchange' ? [p.from, p.to] : p.legs.slice(0, 1), arts = await Promise.all(legs.map(l => assetIcon(l.asset))); let x = left
      const share = p.kind === 'exchange' ? (room - 60) / 2 : room * .56
      for (const [j, l] of legs.entries()) {
        if (j) { arrow(g, x + 8, x + 44, mid, T.low); x += 60 }
        token(g, arts[j]!, x + 20, mid, 20); const parts: Run[] = [...(l.raw == null ? [] : [{ s: `${l.least ? '≥' : ''}${sum(l.raw, l.asset)}`, font: 'monoBold' as const, size: 32, color: T.high }]), { s: l.asset.symbol, font: 'body', size: 28, color: T.mid }]
        x += 52 + run(g, parts, x + 52, base, share - 52, 9) + 8
      }
      if (p.kind === 'flow' && r.type === 'transfer' && 'person' in p.to && left + room - x > 200) { arrow(g, x + 8, x + 44, mid, T.low); drawFace(g, await personFace(p.to.person), x + 82, mid, 20); drawPerson(g, p.to.person, x + 112, base, 28, left + room - x - 112) } else if (p.kind === 'flow' && !('person' in p.to && 'person' in p.from)) {
        const other = [p.from, p.to].find(e => 'at' in e ? e.at.chain !== 'Hydration' : 'place' in e), s = !other ? '' : 'at' in other ? `${other === p.to ? 'to' : 'from'} ${other.at.chain}` : 'place' in other ? other.place.name : ''
        if (left + room - x > 90) text(g, s, x + 8, base, 'body', 28, T.low, { max: left + room - x - 8 })
      }
    } else if (p.kind === 'vote') text(g, `${p.side} · ${p.subject}`, left, base, 'body', 30, T.high, { max: room })
    else if (r.who) drawPerson(g, r.who, left, base, 30, room)
  }
  if (!rows.length) text(g, 'Nothing in the last few minutes', PAD, 360, 'body', 34, T.mid)
  return canvas
}

async function blocks(_p: string[], now: Date): Promise<Canvas> {
  const [all, s] = await Promise.all([get<Block[]>('/explorer/blocks?limit=40&offset=0'), get<{ avgBlockSec: number; finalizedBlock: number }>('/explorer/stats')]), newest = all[0], shown = all.slice().reverse()
  const { canvas, g } = frame('explorer', now)
  head(g, { title: 'Blocks', sub: 'The latest blocks, a square for each extrinsic', value: newest ? count(newest.height) : null, valueNote: newest ? 'newest' : null })
  // A column per block, as high as it has extrinsics; one block that is far fuller than the rest is cut.
  const base = 512, step = (W - 2 * PAD) / Math.max(1, shown.length), size = Math.min(30, step * .8), row = size * 1.25, most = Math.floor(226 / row)
  shown.forEach((b, i) => { for (let n = 0; n < Math.min(b.extrinsicCount, most); n++) box(g, PAD + i * step + (step - size) / 2, base - (n + 1) * row, size, size, size * .25, b.finalized === false ? T.lowest : n < 2 ? `${T.sky}66` : T.sky) })
  g.fillStyle = T.line; g.fillRect(PAD, base, W - 2 * PAD, 2)
  foot0(g, [['Block time', `${s.avgBlockSec.toFixed(1)} s`], ['Finalized', count(s.finalizedBlock)]])
  return canvas
}
/** Small figures at the lower edge of a list's card. */
const foot0 = (g: G, items: readonly Stat[]): void => stats(g, items, { y: 548, veil: false })

interface Day { date: string; value: number }
/** The page's own "avg N/day" over the days it charts. */
const perDay = (days: readonly Day[]): { value: string | null; valueNote: string } => ({ value: days.length ? count(days.reduce((s, d) => s + d.value, 0) / days.length) : null, valueNote: 'a day' })
async function extrinsics(_p: string[], now: Date): Promise<Canvas> {
  const days = await get<Day[]>('/explorer/daily/extrinsics'), { canvas, g } = frame('explorer', now)
  head(g, { title: 'Extrinsics', sub: 'Signed calls to Hydration, day by day', ...perDay(days) })
  dayBars(g, days.map(d => [{ v: d.value, color: T.sky }]), 290, 262); ends(g, days, 590)
  return canvas
}
const ends = (g: G, days: readonly Day[], y: number): void => { if (days.length > 1) { text(g, day(days[0]!.date), PAD, y, 'mono', 22, T.low); text(g, day(days.at(-1)!.date), W - PAD, y, 'mono', 22, T.low, { align: 'right' }) } }
/** A column per day, its parts on top of each other. */
function dayBars(g: G, days: readonly { v: number; color: string }[][], y: number, h: number): void {
  const top = Math.max(0, ...days.map(d => d.reduce((s, p) => s + p.v, 0))), step = (W - 2 * PAD) / Math.max(1, days.length), w = step * .76
  if (top > 0) days.forEach((d, i) => { let at = y + h; const all = d.reduce((s, p) => s + p.v, 0), x = PAD + i * step + (step - w) / 2; g.save(); g.beginPath(); g.roundRect(x, y + h - all / top * h, w, Math.max(2, all / top * h), [Math.min(6, w / 3), Math.min(6, w / 3), 0, 0]); g.clip(); for (const p of d) { const ph = p.v / top * h; g.fillStyle = p.color; g.fillRect(x, at - ph, w, ph + .5); at -= ph } g.restore() })
  g.fillStyle = T.line; g.fillRect(PAD, y + h, W - 2 * PAD, 2)
}
async function events(_p: string[], now: Date): Promise<Canvas> {
  const [rows, days] = await Promise.all([get<(Event & { mempool?: boolean })[]>('/explorer/events?limit=100&offset=0'), get<Day[]>('/explorer/daily/events')]), { canvas, g } = frame('explorer', now), shown = rows.filter(r => !r.mempool)
  head(g, { title: 'Events', sub: `The last ${count(shown.length)} things the chain reported, by pallet`, ...perDay(days) })
  marks(g, shown.map(e => palletColor(e.name)), PAD, 300, W - 2 * PAD, 220, 44)
  legend(g, commonest(shown.map(e => split(e.name)[0]), 5), palletColor, 580)
  return canvas
}
interface Ice { traders: number; openOrders: { total: number }; fillsPerDay: { fills: number; usd: number }[] }
async function intents(_p: string[], now: Date): Promise<Canvas> {
  const d = await get<Ice>('/explorer/ice'), { canvas, g } = frame('explorer', now), add = (k: 'usd' | 'fills') => d.fillsPerDay.reduce((s, x) => s + x[k], 0)
  head(g, { title: 'Intents', sub: 'Limit orders and DCA, settled by a solver', value: usd(add('usd')), valueNote: '30D' })
  dayBars(g, d.fillsPerDay.map(x => [{ v: x.usd, color: T.intent }]), 280, 226)
  foot0(g, [['Open orders', count(d.openOrders.total)], ['Fills', count(add('fills'))], ['Traders', count(d.traders)]])
  return canvas
}

export const chainRoutes: Route[] = [
  { site: 'explorer', path: /^\/block\/(0|[1-9]\d{0,14})$/, label: ([h]) => ({ title: `Block ${count(Number(h))}`, sub: 'Its extrinsics, its events and who produced it' }), draw: block },
  { site: 'explorer', path: /^\/extrinsic\/(\d{1,15})-(\d{1,9})$/, label: ([h, i]) => ({ title: `Extrinsic ${i} in block ${count(Number(h))}`, sub: 'Its call, its signer, its result and the events it raised' }), draw: ([h, i]) => extrinsic(`/explorer/extrinsic-at/${h}/${i}`) },
  { site: 'explorer', path: /^\/extrinsic\/(0x[0-9a-fA-F]{64})$/, label: ([h]) => ({ title: `Extrinsic ${h!.slice(0, 6)}…${h!.slice(-4)}`, sub: 'Its call, its signer, its result and the events it raised' }), draw: ([h]) => extrinsic(`/explorer/extrinsic/${h}`) },
  { site: 'explorer', path: /^\/event\/(\d{1,15})-(\d{1,9})$/, label: ([h, i]) => ({ title: `Event ${i} in block ${count(Number(h))}`, sub: 'What it says and the extrinsic that raised it' }), draw: event },
  { site: 'explorer', path: /^\/activity$/, label: () => ({ title: 'Activity on Hydration', sub: 'Swaps, transfers, lending, staking and votes as they happen' }), draw: activity },
  { site: 'explorer', path: /^\/blocks$/, label: () => ({ title: 'The newest Hydration blocks', sub: 'Their extrinsics, their events and who produced them' }), draw: blocks },
  { site: 'explorer', path: /^\/extrinsics$/, label: () => ({ title: 'Extrinsics on Hydration', sub: 'Every transaction with its call, signer, result and fee' }), draw: extrinsics },
  { site: 'explorer', path: /^\/events$/, label: () => ({ title: 'Events on Hydration', sub: 'What the chain reported, by pallet and name' }), draw: events },
  { site: 'explorer', path: /^\/intents$/, label: () => ({ title: 'Limit orders and DCA', sub: 'Intents on Hydration: the open book and what the solver filled' }), draw: intents },
]

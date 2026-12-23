// The orders that fill over time: a DCA schedule, one of its trades, and an ICE intent.
import type { Canvas } from '@napi-rs/canvas'
import { words, type Stat } from '../kit/draw.ts'
import { count, price, usd } from '../kit/format.ts'
import { assetIcon } from '../kit/icons.ts'
import { personFace, type Person } from '../kit/people.ts'
import { PAD, T, W } from '../kit/theme.ts'
import type { Route } from '../routes.ts'
import { get, NotFound } from '../upstream.ts'
import { arrow, foot, line, opening, ring, run, runFit, sum, token, type Run } from './activityParts.ts'
import { duration, intentLabel, orderState, tell, type Asset, type Row, type State } from './activityRows.ts'
import { rowCard } from './rowCard.ts'

interface Achieved { perOutUsd: number | null; perInUsd: number | null }
interface Schedule {
  scheduleId: number; who: Person | null; createdAt: { timestamp: string }; assetIn: Asset; assetOut: Asset; direction: string; amountPer: string; totalAmount: string; budgetUsd: number | null; period: number; periodSeconds: number | null
  fundingBalance: string | null; fundingShare?: string | null; status: string; statusAt: string | null; executions: { count: number; totalIn: string; totalOut: string }; achievedUsd?: Achieved | null
}
interface Order {
  order: { seq: number; kind: 'swap' | 'dca'; amountIn: string; amountOut: string; budget: string | null; period: number; timestamp: string }; owner: Person | null; assetIn: Asset; assetOut: Asset; status: string
  filledIn: string; filledOut: string; fillsTotal: number; fills: { timestamp: string }[]; achievedUsd?: Achieved | null; dca: { remainingBudget: string | null } | null
}
/** A share of a whole of raw units, 0 to 1; null without a whole. */
export function share(part: string | bigint, whole: string | bigint): number | null {
  const w = BigInt(whole); if (w <= 0n) return null
  return Math.min(1, Number(BigInt(part) * 10_000n / w) / 10_000)
}
/** How far an order has got, as its page's ring says: of its budget, or of what it spent and its owner can still fund. */
export function scheduleProgress(d: Pick<Schedule, 'totalAmount' | 'fundingBalance' | 'fundingShare' | 'executions'>): number | null {
  if (BigInt(d.totalAmount) > 0n) return share(d.executions.totalIn, d.totalAmount)
  const funds = d.fundingShare ?? d.fundingBalance
  return funds == null ? null : share(d.executions.totalIn, BigInt(d.executions.totalIn) + BigInt(funds))
}
export function intentProgress(d: Pick<Order, 'order' | 'filledIn' | 'dca'>): number | null {
  if (d.order.kind === 'swap') return share(d.filledIn, d.order.amountIn)
  if (d.order.budget == null) return null
  const left = d.dca?.remainingBudget
  return share(left != null ? BigInt(d.order.budget) - BigInt(left) : d.filledIn, d.order.budget)
}
const X = 338, ROOM = W - PAD - X
interface Sheet { label: string; color: string; note: string; state: State | null; at: string | Date; share: number | null; times: number; from: { asset: Asset; raw: string | null }; to: { asset: Asset; raw: string | null; least?: boolean }; how: string; stats: Stat[]; who: Person | null; big: { label: string; value: string } | null }
async function sheet(o: Sheet): Promise<Canvas> {
  const [a, b] = await Promise.all([assetIcon(o.from.asset), assetIcon(o.to.asset)]), { canvas, g } = opening(o.at, o)
  ring(g, PAD + 118, 322, 106, o.share, o.share != null ? `${Math.round(o.share * 100)}%` : `${count(o.times)}×`, o.color)
  const leg = (l: { asset: Asset; raw: string | null; least?: boolean }): Run[] => [...(l.raw != null ? [{ s: `${l.least ? '≥' : ''}${sum(l.raw, l.asset)}`, font: 'monoBold' as const, size: 50, color: T.high }] : []), { s: l.asset.symbol, font: 'bodyMedium' as const, size: l.raw != null ? 36 : 48, color: l.raw != null ? T.mid : T.high }]
  // Both sides on one line where they fit at a readable size, else one under the other.
  const r = 30, side = (l: Run[], im: Canvas, x: number, y: number, max: number): number => { token(g, im, x + r, y - 16, r); return 2 * r + 16 + run(g, l, x + 2 * r + 16, y, max - 2 * r - 16) }
  const from = leg(o.from), to = leg(o.to), wide = runFit(g, from, 1e4).w + runFit(g, to, 1e4).w + 4 * r + 32 + 110 <= ROOM
  if (wide) { const w = side(from, a, X, 258, ROOM); arrow(g, X + w + 22, X + w + 84, 242, o.color); side(to, b, X + w + 110, 258, ROOM - w - 110) } else { side(from, a, X, 232, ROOM); arrow(g, X + 2, X + 60, 292, o.color); side(to, b, X + 84, 308, ROOM - 84) }
  words(g, o.how, X, wide ? 318 : 362, 30, T.mid, { max: ROOM })
  line(g, o.stats, X, wide ? 384 : 408)
  foot(g, { who: o.who ? { person: o.who, face: await personFace(o.who), role: 'Owner' } : null, big: o.big })
  return canvas
}
/** The order's average price in dollars, the side its page names first. */
function average(a: Achieved | null | undefined, from: Asset, to: Asset): Sheet['big'] {
  if (!a) return null
  const [v, s] = (achievedSoldFirst(a) && a.perInUsd != null) || a.perOutUsd == null ? [a.perInUsd, from.symbol] : [a.perOutUsd, to.symbol]
  return v == null ? null : { label: `AVG PRICE OF ${s}`, value: `$${price(v)}` }
}
const nearDollar = (v: number | null): boolean => v != null && v > .97 && v < 1.03
export const achievedSoldFirst = (a: Achieved): boolean => nearDollar(a.perOutUsd) && !nearDollar(a.perInUsd)

async function schedule(id: string, now: Date): Promise<Canvas> {
  const d = await get<Schedule>(`/explorer/dca/${id}?offset=0&limit=25`), buy = d.direction === 'Buy', over = d.status !== 'active'
  return sheet({
    label: 'DCA schedule', color: T.trade, note: `#${id}`, state: orderState(d.status), at: over ? d.statusAt ?? d.createdAt.timestamp : now, share: scheduleProgress(d), times: d.executions.count,
    from: { asset: d.assetIn, raw: buy ? null : d.amountPer }, to: { asset: d.assetOut, raw: buy ? d.amountPer : null },
    how: `per trade, every ${d.periodSeconds ? duration(d.periodSeconds) : `${count(d.period)} blocks`}`,
    stats: [['Trades', count(d.executions.count)], ['Spent', `${sum(d.executions.totalIn, d.assetIn)} ${d.assetIn.symbol}`], ['Received', `${sum(d.executions.totalOut, d.assetOut)} ${d.assetOut.symbol}`]],
    who: d.who, big: d.budgetUsd != null && d.totalAmount !== '0' ? { label: 'BUDGET', value: usd(d.budgetUsd) } : average(d.achievedUsd, d.assetIn, d.assetOut),
  })
}
interface Execution { status: 'executed' | 'failed'; scheduleId: number; who: Person | null; blockHeight: number; timestamp: string; eventIndex: number; assetIn: Asset; assetOut: Asset; amountIn: string | null; amountOut: string | null; valueUsd: number | null }
async function dcaAt([height = '', e = '', index = '']: string[], now: Date): Promise<Canvas> {
  if (e) {
    // An event that is no execution belongs to a schedule, as an extrinsic does.
    const d = await get<Execution>(`/explorer/dca/exec/${height}/${index}`).catch((x: unknown) => { if (x instanceof NotFound) return null; throw x })
    if (d) { const t = tell({ ...d, type: 'dca', dca: true, extrinsicIndex: null, dcaStatus: d.status === 'failed' ? 'failed' : undefined } as Row); return rowCard({ ...t, label: 'DCA trade', role: 'Owner', stats: [...t.stats, ['Schedule', `#${d.scheduleId}`]] }) }
  }
  const { scheduleId } = await get<{ scheduleId: number }>(`/explorer/dca-at/${height}/${index}?kind=${e ? 'event' : 'extrinsic'}`)
  return schedule(String(scheduleId), now)
}
async function intent([id = '']: string[], now: Date): Promise<Canvas> {
  const d = await get<Order>(`/explorer/intent/${id}?offset=0&limit=25`), { order: o } = d, dca = o.kind === 'dca', live = d.status === 'open' || d.status === 'partially-filled'
  return sheet({
    label: intentLabel(o.kind), color: T.intent, note: `#${o.seq}`, state: orderState(d.status), at: live ? now : d.fills[0]?.timestamp ?? o.timestamp, share: intentProgress(d), times: d.fillsTotal,
    from: { asset: d.assetIn, raw: dca ? o.budget ?? o.amountIn : o.amountIn }, to: { asset: d.assetOut, raw: dca ? null : o.amountOut, least: true },
    how: dca ? `${o.budget == null ? 'per trade' : 'in slices'}${o.period > 0 ? `, one every ${count(o.period)} blocks` : ''}` : 'filled at this price or better',
    stats: [[dca ? 'Trades' : 'Fills', count(d.fillsTotal)], [dca ? 'Spent' : 'Sold', `${sum(d.filledIn, d.assetIn)} ${d.assetIn.symbol}`], ['Received', `${sum(d.filledOut, d.assetOut)} ${d.assetOut.symbol}`]],
    who: d.owner, big: average(d.achievedUsd, d.assetIn, d.assetOut),
  })
}
/** An intent's short number: the low 64 bits of its id. */
export const intentNumber = (id: string): string => (BigInt(id) & 0xffff_ffff_ffff_ffffn).toString()
export const orderRoutes: Route[] = [
  { site: 'explorer', path: /^\/dca\/(\d{1,12})$/, label: ([id]) => ({ title: `DCA schedule #${id}`, sub: 'What it sells and buys, how often and how far it has got' }), draw: ([id], now) => schedule(id!, now) },
  { site: 'explorer', path: /^\/dca\/(\d{1,15})-(e?)(\d{1,9})$/, label: ([h]) => ({ title: `DCA trade in block ${count(Number(h))}`, sub: 'What it sold, what it bought and at what price' }), draw: dcaAt },
  { site: 'explorer', path: /^\/intent\/(\d{1,39})$/, label: ([id]) => ({ title: `Order #${intentNumber(id!)}`, sub: 'A limit order or DCA on Hydration: what it asks for and how much has filled' }), draw: intent },
]

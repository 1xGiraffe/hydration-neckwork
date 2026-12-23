import type { Canvas, Image } from '@napi-rs/canvas'
import { box, changeColor, frame, text, words } from '../kit/draw.ts'
import { change, day, price, stamp } from '../kit/format.ts'
import { tokenIcon } from '../kit/icons.ts'
import { PAD, T, W } from '../kit/theme.ts'
import type { Route } from '../routes.ts'
import { get, NotFound } from '../upstream.ts'

interface Asset { assetId: number; symbol: string; name: string | null; isUsdPegged: boolean }
interface Candle { intervalStart: number; open: number; high: number; low: number; close: number; volumeTotal: number }
const SECONDS: Record<string, number> = { '5min': 300, '15min': 900, '30min': 1800, '1h': 3600, '4h': 14_400, '1d': 86_400, '1w': 604_800, '1M': 2_592_000 }
const NAMES: Record<string, string> = { '5min': '5 minute', '15min': '15 minute', '30min': '30 minute', '1h': '1 hour', '4h': '4 hour', '1d': 'Daily', '1w': 'Weekly', '1M': 'Monthly' }
const COUNT = 64, DEFAULT = '1h'

const clock = (seconds: number): string => stamp(seconds * 1000).slice(-9)
/** The change over a day, or over the whole chart when one candle is longer than that or the chart is shorter. */
export function moved(candles: readonly Candle[], interval: string): { change: number; over: string } | null {
  const last = candles.at(-1); if (!last) return null
  const back = SECONDS[interval]! < 86_400 ? candles.findLast(c => c.intervalStart <= last.intervalStart - 86_400) : undefined
  const from = back ? back.close : candles[0]!.open
  if (!(from > 0)) return null
  const start = candles[0]!.intervalStart, short = last.intervalStart - start < 86_400
  return { change: last.close / from - 1, over: back ? '24H' : `since ${short ? clock(start) : day(start * 1000)}` }
}

async function chart([base = '0', quote = '10', every = DEFAULT]: string[], now: Date): Promise<Canvas> {
  const interval = every || DEFAULT, sec = SECONDS[interval]
  const assets = await get<Asset[]>('/assets'), a = assets.find(x => x.assetId === Number(base)), q = assets.find(x => x.assetId === Number(quote))
  if (!a || !q || !sec) throw new NotFound(`${base}-${quote}`)
  // The window is cut to the interval, so cards drawn within one share the api's answer.
  const to = Math.ceil(now.getTime() / 1000 / sec) * sec, from = to - sec * (COUNT + 2)
  const [all, icon, small] = await Promise.all([get<Candle[]>(`/candles?baseId=${a.assetId}&quoteId=${q.assetId}&interval=${interval}&from=${from}&to=${to}`), tokenIcon(a.assetId), q.isUsdPegged ? null : tokenIcon(q.assetId)])
  const candles = all.slice(-COUNT), { canvas, g } = frame('preis', now), last = candles.at(-1)

  // Some artwork is square.
  const round = (im: Image, x: number, y: number, d: number) => { g.save(); g.beginPath(); g.arc(x + d / 2, y + d / 2, d / 2, 0, 7); g.clip(); g.drawImage(im, x, y, d, d); g.restore() }
  if (icon) round(icon, PAD, 112, 84)
  if (icon && small) { box(g, 120, 146, 60, 60, 30, T.bg); round(small, 126, 152, 48) }
  const x = icon ? (small ? 196 : 162) : PAD, figure = last ? price(last.close) : '', fw = figure ? text(g, figure, W - PAD, 162, 'monoBold', 64, T.high, { align: 'right' }) : 0
  const w = text(g, a.symbol, x, 186, 'title', 88, T.high, { max: Math.max(200, W - PAD - x - fw - 220), minSize: 46 })
  // A dollar token as the quote is the dollar, here as on the page.
  text(g, `/ ${q.isUsdPegged ? 'USD' : q.symbol}`, x + w + 18, 186, 'titleLight', 44, T.low, { max: W - PAD - x - w - 18 - fw - 30, minSize: 26 })
  const m = moved(candles, interval); if (m) words(g, `${change(m.change)} ${m.over}`, W - PAD, 206, 28, changeColor(m.change), { font: 'bodyMedium', align: 'right' })
  if (!candles.length) { text(g, 'No trades in this window yet', PAD, 400, 'body', 34, T.mid); return canvas }

  const top = 246, height = 262, width = W - 2 * PAD, step = width / COUNT, left = PAD + (COUNT - candles.length) * step
  const lo = Math.min(...candles.map(c => c.low)), hi = Math.max(...candles.map(c => c.high)), Y = (v: number) => (hi > lo ? top + height - (v - lo) / (hi - lo) * height : top + height / 2)
  g.fillStyle = T.hair; for (let i = 0; i < 4; i++) g.fillRect(PAD, Math.round(top + i * height / 3), width, 1.5)
  const most = Math.max(...candles.map(c => c.volumeTotal || 0))
  candles.forEach((c, i) => {
    const cx = left + (i + .5) * step; g.fillStyle = c.close >= c.open ? T.green : T.red
    if (most > 0 && c.volumeTotal > 0) { g.globalAlpha = .35; const h = Math.max(1.5, c.volumeTotal / most * 54); g.fillRect(cx - step * .39, 582 - h, step * .78, h); g.globalAlpha = 1 }
    g.fillRect(cx - 1.25, Y(c.high), 2.5, Math.max(1, Y(c.low) - Y(c.high)))
    g.fillRect(cx - step * .36, Math.min(Y(c.open), Y(c.close)), step * .72, Math.max(2.5, Math.abs(Y(c.open) - Y(c.close))))
  })
  text(g, `${NAMES[interval]} candles`, PAD, 610, 'mono', 20, T.low)
  text(g, `from ${(sec < 86_400 ? stamp : day)(candles[0]!.intervalStart * 1000)}`, W - PAD, 610, 'mono', 20, T.low, { align: 'right' })
  return canvas
}

const label = (): { title: string; sub: string } => ({ title: 'Hydration price chart', sub: 'Live price, candles and volume, indexed from the chain' })
export const preisRoutes: Route[] = [
  { site: 'preis', path: /^\/$/, label, draw: (_p, now) => chart(['0', '10', DEFAULT], now) },
  { site: 'preis', path: /^\/(0|[1-9]\d*)-(0|[1-9]\d*)(?:\/([a-zA-Z0-9]+))?$/, label, draw: chart },
]

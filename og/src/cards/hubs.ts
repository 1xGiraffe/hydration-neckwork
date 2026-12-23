// The site's own pages: home, volume, revenue, and the tools around the data.
import type { Canvas } from '@napi-rs/canvas'
import { box, changeNote, frame, head, measure, stats, text, words, type G } from '../kit/draw.ts'
import { count, day, price, usd } from '../kit/format.ts'
import { PAD, T, W } from '../kit/theme.ts'
import type { Route } from '../routes.ts'
import { get } from '../upstream.ts'
import { alpha, keys, line, mix, sum, type Box } from '../kit/shapes.ts'
import { securityRoutes } from './security.ts'

type Named = readonly [label: string, color: string]
// Venue and revenue colours are the explorer's light ones (components/volumeColors.ts, revenueColors.ts), in its stacking order.
const VENUES: Record<string, Named> = { omnipool: ['Omnipool', '#2a78d6'], stableswap: ['Stableswap', '#eb6834'], xyk: ['XYK', '#1baf7a'], otc: ['OTC', '#eda100'], uniswapv3: ['Uniswap v3', '#e87ba4'], hsm: ['HSM', '#008300'], lbp: ['LBP', '#4a3aa7'] }
const PROTOCOL: Record<string, Named> = {
  network_fee: ['Network fees', T.accent], ice_matched_fee: ['ICE matched fee', '#9F86FF'], asset_reserve: ['Borrow interest share', T.borrow], omnipool_protocol_fee: ['H2O protocol fee', '#0c2f86'], pepl_liquidation_profit: ['Liquidator profit', '#7c1d0f'],
  omnipool_asset_fee: ['Omnipool trade fees', '#2a78d6'], liquidation_penalty: ['Liquidation penalty', '#e0700f'], uniswap_v3_fee: ['Uniswap v3 pool fees', '#93158e'], hsm_revenue: ['HSM revenue', '#008300'], hollar_borrow: ['HOLLAR interest', '#b3cf92'], xcm_execution_fee: ['XCM execution fees', T.xcm], juicer_protocol_fee: ['Juicer fees', T.juicer],
}
const USERS: Record<string, Named> = {
  lp_fee_omnipool: ['Omnipool LP fees', '#2a78d6'], mm_incentives: ['Lending incentives', '#d19f72'], lp_fee_uniswap_v3: ['Uniswap v3 LP fees', '#93158e'], gigahdx_yield: ['GIGAHDX yield', '#000000'], staking_legacy: ['HDX staking', '#5e3fc0'], lp_fee_xyk: ['XYK LP fees', '#1baf7a'], gigahdx_voting: ['GIGAHDX voting', '#d992fe'], referral_commissions: ['Referrer commissions', '#6b6f7a'],
  token_accrual_catchup: ['Token accrual, dated back', '#8bb3bd'], lp_fee_stableswap: ['Stableswap LP fees', '#eb6834'], token_accrual: ['Token accrual', '#45a4f6'], mm_supply_interest: ['Lending interest', T.borrow], farm_rewards: ['Farm rewards', '#16929a'],
  lp_exit_fee: ['LP exit fees', '#0d3297'], mm_borrow_interest_hollar: ['HOLLAR interest', '#b3cf92'], mm_borrow_interest: ['Borrow interest', '#402804'], staking_forfeit: ['Staking forfeits', '#541e63'],
}
const known = (names: Record<string, Named>, k: string): Named => names[k] ?? [k.replace(/_/g, ' '), T.neutral]
const ranked = (names: Record<string, Named>, ks: string[]): string[] => { const order = Object.keys(names), at = (k: string) => { const i = order.indexOf(k); return i < 0 ? order.length : i }; return ks.sort((a, b) => at(a) - at(b)) }

/** Stacked columns on a baseline: `parts[k][i]` is part k of column i. `up` false draws them hanging. */
export function stack(g: G, parts: readonly (readonly number[])[], colors: readonly string[], b: Box, top: number, up = true): void {
  const n = Math.max(1, ...parts.map(p => p.length)), step = b.w / n, gap = Math.min(5, step * .2)
  for (let i = 0; i < n; i++) { let at = 0; parts.forEach((p, k) => { const h = top > 0 ? Math.abs(p[i] ?? 0) / top * b.h : 0; if (h < .4) return; g.fillStyle = colors[k]!; g.fillRect(b.x + i * step, up ? b.y + b.h - at - h : b.y + at, step - gap, Math.max(1, h - (h > 5 ? 1.5 : 0))); at += h }) }
}
const tallest = (parts: readonly (readonly number[])[]) => Math.max(0, ...(parts[0] ?? []).map((_, i) => sum(parts.map(p => Math.abs(p[i] ?? 0)))))

/* ---- Volume ---- */
interface Period { volumeUsd: number; changePct: number | null }
interface Volume { routed: Record<'d1' | 'd7' | 'd30', Period>; chart: { buckets: string[]; series: Record<string, number[]> } }
const readVolume = () => get<Volume>('/explorer/volume?range=30d')
const pctChange = (p: Period) => (p.changePct == null ? null : p.changePct / 100)
/** The venues of the chart (its other series are totals), as the page stacks them. */
const venues = (v: Volume) => Object.keys(VENUES).filter(k => v.chart.series[k]?.some(x => x > 0)).map(k => ({ name: VENUES[k]!, values: v.chart.series[k]! }))
const days = (g: G, buckets: readonly (string | number)[], x: number, w: number, y: number) => { const n = buckets.length; for (let i = 3; i < n - 2; i += 8) text(g, day(buckets[i]!).replace(/ \d{4}$/, ''), x + (i + .5) * w / n, y, 'mono', 22, T.low, { align: 'center' }) }
async function volume(now: Date): Promise<Canvas> {
  const v = await readVolume(), { canvas, g } = frame('explorer', now), vs = venues(v), parts = vs.map(x => x.values), b = { x: PAD, y: 290, w: W - 2 * PAD + 5, h: 228 }
  head(g, { title: 'Volume', sub: 'Trading on Hydration, per day and venue', value: usd(v.routed.d1.volumeUsd), ...changeNote(pctChange(v.routed.d1), '24H') })
  stack(g, parts, vs.map(x => x.name[1]), b, tallest(parts)); line(g, PAD, b.y + b.h, W - PAD, b.y + b.h, T.lowest); days(g, v.chart.buckets, b.x, b.w, 550)
  keys(g, vs.filter(x => sum(x.values) / sum(parts.flat()) > .001).slice(0, 4).map(x => [x.name[1], x.name[0]]), PAD, 602, { size: 22 })
  let x = W - PAD; for (const [k, p] of [['30D', v.routed.d30], ['7D', v.routed.d7]] as const) { x -= text(g, usd(p.volumeUsd), x, 602, 'monoBold', 26, T.high, { align: 'right' }) + 10; x -= text(g, k, x, 602, 'mono', 22, T.low, { align: 'right' }) + 30 }
  return canvas
}

/* ---- Home: a field to search from, and the chain behind it ---- */
interface Stats { headBlock: number; activeAccounts24h: number; extrinsics24h: number; transfers24h: number; hdxPrice: number | null }
async function home(now: Date): Promise<Canvas> {
  const [s, v] = await Promise.all([get<Stats>('/explorer/stats'), readVolume()]), { canvas, g } = frame('explorer', now), vs = venues(v), parts = vs.map(x => x.values), b = { x: 0, y: 436, w: W + 6, h: 194 }
  stack(g, parts, vs.map(x => mix(x.name[1], T.bg, .5)), b, tallest(parts))
  text(g, 'Look up anything on Hydration', PAD, 172, 'title', 70, T.high, { max: W - 2 * PAD, minSize: 50 })
  box(g, PAD, 208, W - 2 * PAD, 92, 24, T.card, T.line, 3); g.beginPath(); g.arc(104, 250, 15, 0, 7); g.moveTo(115, 261); g.lineTo(126, 272); g.strokeStyle = T.accent; g.lineWidth = 5; g.lineCap = 'round'; g.stroke(); g.lineCap = 'butt'
  text(g, 'Account, asset, block, hash or tag', 150, 265, 'body', 32, T.low)
  stats(g, [['Newest block', count(s.headBlock)], ['Volume 24H', usd(v.routed.d1.volumeUsd)], ['Accounts 24H', count(s.activeAccounts24h)], ['HDX', s.hdxPrice == null ? '—' : `$${price(s.hdxPrice)}`]], { y: 358, veil: false })
  words(g, 'Trading, 30D', W - PAD, 396, 24, T.low, { align: 'right' })
  return canvas
}

/* ---- Revenue: two rivers, never added together ---- */
type Totals = Record<'day' | 'week' | 'month' | 'allTime', number>
interface Protocol { totals: Totals; breakdown: { stream: string; usd: number }[]; history: { series: { stream: string; points: { t: number; usd: number }[] }[] } }
interface Users { totals: Totals; breakdown: { stream: string; earned: number }[]; history: { series: { stream: string; points: { t: number; earned: number; paid: number }[] }[] } }
const readProtocol = () => get<Protocol>('/explorer/revenue?range=30d'), readUsers = () => get<Users>('/explorer/revenue/users?range=30d')
/** Sources running together into one stream, each as wide as its share. */
function river(g: G, sources: readonly { name: Named; v: number }[], b: Box): void {
  const all = sum(sources.map(s => s.v)); if (!(all > 0)) return
  const big = [...sources].sort((x, y) => y.v - x.v), gap = 13, trunk = b.h * .56, shown = big.slice(0, 6), rest = sum(big.slice(6).map(s => s.v)), list = rest > 0 ? [...shown, { name: ['Others', T.neutral] as Named, v: rest }] : shown
  const width = list.map(s => s.v / sum(list.map(x => x.v)) * trunk), spread = Math.min(b.h, trunk + gap * (list.length - 1) * 1.6), slack = (spread - trunk) / Math.max(1, list.length - 1), bend = b.x + b.w * .72
  let from = b.y + (b.h - spread) / 2, to = b.y + (b.h - trunk) / 2
  list.forEach((s, i) => {
    const w = width[i]!, mid = (b.x + bend) / 2
    g.beginPath(); g.moveTo(b.x, from); g.bezierCurveTo(mid, from, mid, to, bend, to); g.lineTo(b.x + b.w, to); g.lineTo(b.x + b.w, to + w); g.lineTo(bend, to + w); g.bezierCurveTo(mid, to + w, mid, from + w, b.x, from + w); g.closePath(); g.fillStyle = mix(s.name[1], T.bg, .12); g.fill()
    from += w + slack; to += w
  })
}
async function revenue(now: Date): Promise<Canvas> {
  const [p, u] = await Promise.all([readProtocol(), readUsers()]), { canvas, g } = frame('explorer', now)
  text(g, 'Revenue', PAD, 178, 'title', 76, T.high); words(g, '30D', W - PAD, 178, 28, T.mid, { align: 'right' })
  const side = (x: number, title: string, total: number, sources: { name: Named; v: number }[]) => {
    const w = (W - 2 * PAD - 48) / 2; text(g, title, x, 236, 'body', 30, T.mid); text(g, usd(total), x, 298, 'monoBold', 58, T.high); river(g, sources, { x, y: 318, w, h: 232 })
    let at = x, y = 582; for (const s of [...sources].sort((a, b) => b.v - a.v).slice(0, 2)) at = keys(g, [[s.name[1], s.name[0]]], at, y, { size: 22 }) + 24
  }
  side(PAD, 'Users earned, net', u.totals.month, u.breakdown.filter(s => s.earned > 0).map(s => ({ name: known(USERS, s.stream), v: s.earned })))
  side(PAD + (W - 2 * PAD + 48) / 2, 'The protocol earned', p.totals.month, p.breakdown.filter(s => s.usd > 0).map(s => ({ name: known(PROTOCOL, s.stream), v: s.usd })))
  return canvas
}
/** One value per day and stream, in the page's stacking order; a day without a point is nothing. */
export function perDay<P extends { t: number }>(series: readonly { stream: string; points: P[] }[], names: Record<string, Named>, value: (p: P) => number): { times: number[]; streams: string[]; parts: number[][] } {
  const times = [...new Set(series.flatMap(s => s.points.map(p => p.t)))].sort((a, b) => a - b), by = new Map(series.map(s => [s.stream, new Map(s.points.map(p => [p.t, value(p)]))])), streams = ranked(names, series.map(s => s.stream)).filter(s => [...by.get(s)!.values()].some(v => v !== 0))
  return { times, streams, parts: streams.map(s => times.map(t => by.get(s)!.get(t) ?? 0)) }
}
const largest = (d: { streams: string[]; parts: number[][] }, names: Record<string, Named>, n: number) => d.streams.map((s, i) => ({ s, v: sum(d.parts[i]!.map(Math.abs)) })).sort((a, b) => b.v - a.v).slice(0, n).map(({ s }) => { const [label, color] = known(names, s); return [color, label] as [string, string] })
const beside = (g: G, t: Totals) => { let x = W - PAD; for (const [k, v] of [['All time', t.allTime], ['7D', t.week], ['24H', t.day]] as const) { x -= text(g, usd(v), x, 234, 'monoBold', 26, T.high, { align: 'right' }) + 10; x -= text(g, k, x, 234, 'mono', 22, T.low, { align: 'right' }) + 28 } }
async function protocol(now: Date): Promise<Canvas> {
  const p = await readProtocol(), { canvas, g } = frame('explorer', now), d = perDay(p.history.series, PROTOCOL, x => x.usd), b = { x: PAD, y: 280, w: W - 2 * PAD + 5, h: 240 }
  head(g, { title: 'Protocol Revenue', value: usd(p.totals.month) }); words(g, 'What Hydration earns, 30D', PAD + 2, 234, 28, T.mid); beside(g, p.totals)
  stack(g, d.parts, d.streams.map(s => known(PROTOCOL, s)[1]), b, tallest(d.parts)); line(g, PAD, b.y + b.h, W - PAD, b.y + b.h, T.lowest); days(g, d.times.map(t => t * 1000), b.x, b.w, 552); keys(g, largest(d, PROTOCOL, 4), PAD, 602, { size: 22 })
  return canvas
}
async function users(now: Date): Promise<Canvas> {
  const u = await readUsers(), { canvas, g } = frame('explorer', now), up = perDay(u.history.series, USERS, x => x.earned), down = perDay(u.history.series, USERS, x => x.paid), a = tallest(up.parts), z = tallest(down.parts), room = 292, h = room * a / (a + z || 1), b = { x: PAD, y: 270, w: W - 2 * PAD + 5, h }
  head(g, { title: 'User Revenue', value: usd(u.totals.month) }); words(g, 'What people earn, net, 30D', PAD + 2, 234, 28, T.mid); beside(g, u.totals)
  stack(g, up.parts, up.streams.map(s => known(USERS, s)[1]), b, a); stack(g, down.parts, down.streams.map(s => mix(known(USERS, s)[1], T.bg, .35)), { ...b, y: b.y + h + 2, h: room - h }, z, false); line(g, PAD, b.y + h + 1, W - PAD, b.y + h + 1, T.high)
  text(g, 'earned', PAD, b.y + h - 60, 'bodyMedium', 24, T.high); text(g, 'paid', PAD, b.y + h + 60, 'bodyMedium', 24, T.high)
  keys(g, largest(up, USERS, 4), PAD, 602, { size: 22 })
  return canvas
}

/* ---- The tools: what each one looks like in use ---- */
const pane = (g: G, x: number, y: number, w: number, h: number) => { g.save(); g.shadowColor = 'rgba(36,14,50,0.16)'; g.shadowBlur = 24; g.shadowOffsetY = 8; box(g, x, y, w, h, 20, T.card); g.restore(); box(g, x, y, w, h, 20, undefined, T.line) }
/** One exchange, quoted from the replies the page shows. */
function mcp(): Canvas {
  const { canvas, g } = frame('explorer'), q = 'What is HDX worth, and how widely is it held?'
  text(g, 'Hydration for AI agents', PAD, 178, 'title', 72, T.high); text(g, 'An MCP server with live chain data', PAD + 2, 226, 'body', 30, T.mid)
  const w = measure(g, q, 'body', 30) + 56; box(g, W - PAD - w, 262, w, 68, [24, 24, 6, 24], T.accent); text(g, q, W - PAD - w + 28, 306, 'body', 30, T.card)
  text(g, 'get_asset', PAD, 366, 'monoBold', 26, T.accentText); text(g, '{ asset: "HDX" }', PAD + measure(g, 'get_asset ', 'monoBold', 26), 366, 'mono', 26, T.low)
  pane(g, PAD, 390, 800, 190); text(g, 'HDX', PAD + 32, 436, 'monoBold', 28, T.high); text(g, '18 Sep 2026', PAD + 768, 436, 'mono', 22, T.low, { align: 'right' })
  ;[['Price', '$0.0₁7817'], ['24H', '+5.26%'], ['Holders', '60,620']].forEach(([k, v], i) => { text(g, `${k}:`, PAD + 32, 480 + i * 38, 'mono', 26, T.low); text(g, v!, PAD + 200, 480 + i * 38, 'monoBold', 26, i === 1 ? T.greenText : T.high) })
  return canvas
}
function notifications(): Canvas {
  const { canvas, g } = frame('explorer')
  text(g, 'Get told the', PAD, 214, 'title', 66, T.high); text(g, 'moment it', PAD, 284, 'title', 66, T.high); text(g, 'happens', PAD, 354, 'title', 66, T.high)
  text(g, 'Alerts for what you watch', PAD, 412, 'body', 30, T.mid); text(g, 'on Hydration', PAD, 452, 'body', 30, T.mid)
  let x = PAD; for (const s of ['Browser', 'Telegram']) { const w = measure(g, s, 'mono', 24) + 40; box(g, x, 500, w, 48, 24, T.card, T.line); text(g, s, x + 20, 532, 'mono', 24, T.mid); x += w + 14 }
  // What people watch, in the page's own words.
  const list = [['Tell me when the treasury moves', 'Account activity over $50k on one address', T.stake], ['Warn me before I get liquidated', 'Health factor below 1.1 on my position', T.accent], ['Ping me when HDX crosses my price', 'Price alert, above or below, on any token', T.sky]] as const
  list.forEach(([want, how, color], i) => {
    const w = 610, h = 128, bx = W - PAD - w, by = 126 + i * 158; pane(g, bx, by, w, h); box(g, bx + 24, by + 30, 68, 68, 20, alpha(color, .14))
    // A bell.
    g.save(); g.translate(bx + 58, by + 64); g.fillStyle = color; g.beginPath(); g.moveTo(-18, 10); g.quadraticCurveTo(-12, 4, -12, -6); g.arc(0, -6, 12, Math.PI, 0); g.quadraticCurveTo(12, 4, 18, 10); g.closePath(); g.fill(); g.beginPath(); g.arc(0, 13, 5, 0, Math.PI); g.fill(); g.restore()
    text(g, want, bx + 114, by + 56, 'bodyMedium', 28, T.high, { max: w - 138, minSize: 22 }); words(g, how, bx + 114, by + 94, 23, T.mid)
  })
  return canvas
}
function apiTokens(): Canvas {
  const { canvas, g } = frame('explorer')
  text(g, 'API tokens', PAD, 178, 'title', 76, T.high); text(g, 'Balances, trades, pools and governance as plain REST', PAD + 2, 230, 'body', 30, T.mid)
  // A key whose teeth are the token.
  g.save(); g.translate(PAD + 92, 356); g.strokeStyle = T.accent; g.lineWidth = 22; g.beginPath(); g.arc(0, 0, 60, 0, 7); g.stroke(); g.fillStyle = T.accent; g.fillRect(68, -13, W - 2 * PAD - 160, 26)
  ;[34, 52, 26, 46, 34, 58, 30].forEach((h, i) => g.fillRect(W - 2 * PAD - 130 - i * 34, 12, 20, h)); g.restore()
  box(g, PAD + 210, 318, 430, 76, 38, T.card, T.accent, 4); text(g, 'hdd_', PAD + 242, 367, 'monoBold', 34, T.high); for (let i = 0; i < 12; i++) { g.beginPath(); g.arc(PAD + 344 + i * 22, 356, 6, 0, 7); g.fillStyle = T.low; g.fill() }
  pane(g, PAD, 460, W - 2 * PAD, 118); text(g, 'GET', PAD + 32, 508, 'monoBold', 26, T.accentText); text(g, '/v1/accounts/{address}/balances', PAD + 96, 508, 'mono', 26, T.high); text(g, 'Authorization: Bearer hdd_…', PAD + 32, 550, 'mono', 26, T.low)
  return canvas
}

const page = (path: string, title: string, sub: string, draw: (now: Date) => Canvas | Promise<Canvas>): Route => ({ site: 'explorer', path: new RegExp(`^${path}$`), label: () => ({ title, sub }), draw: async (_p, now) => draw(now) })
export const hubRoutes: Route[] = [
  page('/', 'Look up anything on Hydration', 'Accounts, assets, blocks, trades and votes', home),
  page('/volume', 'Volume', 'Trading on Hydration, per day and venue', volume),
  page('/revenue', 'Revenue', 'What Hydration’s users and the protocol earn', revenue),
  page('/revenue/users', 'User Revenue', 'What people earn on Hydration, by source', users),
  page('/revenue/protocol', 'Protocol Revenue', 'What Hydration itself earns, by source', protocol),
  ...securityRoutes,
  page('/mcp', 'Hydration for AI agents', 'An MCP server with live chain data', mcp),
  page('/notifications', 'Notifications', 'Alerts for what you watch on Hydration', notifications),
  page('/api-tokens', 'API tokens', 'Balances, trades, pools and governance as plain REST', apiTokens),
]

// /security: how full the limits are, and one card for each of its sections, all from the page's one answer.
import type { Canvas } from '@napi-rs/canvas'
import { box, frame, head, stats, text, words, type G, type HeadOptions, type Stat } from '../kit/draw.ts'
import { count, day, month, usd } from '../kit/format.ts'
import { assetIcon, type IconAsset } from '../kit/icons.ts'
import { drawFace, drawPerson, personFace, personWidth, type Person } from '../kit/people.ts'
import { PAD, T, W } from '../kit/theme.ts'
import type { Route } from '../routes.ts'
import { get } from '../upstream.ts'
import { alpha, dot, keys, line } from '../kit/shapes.ts'

interface Market { label: string; role: string; borrowers: number; debtUsd: number; collateralUsd: number; badDebtCount: number; badDebtUsd: number }
export interface SafetyEvent { blockTimestamp: string; kind: string; label: string }
interface Security {
  withdraw: { usedUsd: number | null; limitUsd: number | null; usagePct: number | null }
  fuses: { lockedCount: number; rows: { asset: IconAsset; usagePct: number | null }[] }
  perBlock: { defaultTradePct: number; defaultAddPct: number; defaultRemovePct: number; peakWindowDays: number; rows: { asset: IconAsset; peakPressurePct: number | null }[] }
  trips: { enforcementTotal: number }
  freezes: { paused: { pallet: string; call: string; pausedAtTimestamp: string | null }[]; omnipool: unknown[]; stableswap: unknown[]; delisted: unknown[] }
  risk: { markets: Market[]; liquidations: { month: number; total: number } }
  timeline: SafetyEvent[]
  guardians: { techCommittee: { members: Person[]; size: number; majority: number; superMajority: number } }
  runtime: { specVersion: number | null }
  wormhole: { assets: number; lockedUsd: number | null; issuanceUsd: number | null; inflightCount: number | null; worstStatus: string; indexBehind?: boolean; lockboxCount?: number } | null
}
const FULL = W - 2 * PAD
const load = (p: number) => (p >= 75 ? T.red : p >= 50 ? T.amber : T.green), small = (p: number) => `${p < 1 && p > 0 ? '<1' : Math.round(p)}%`
interface Fill { asset: IconAsset; pct: number }
const fullest = (rows: readonly { asset: IconAsset; pct: number | null }[]): Fill[] => rows.filter((r): r is Fill => r.pct != null).sort((a, b) => b.pct - a.pct).slice(0, 8)
/** A tile per token, filled as far as its limit is used. */
async function tiles(g: G, fills: readonly Fill[], y: number, h: number): Promise<void> {
  const icons = await Promise.all(fills.map(f => assetIcon(f.asset, false))), step = (FULL + 16) / 8, tile = step - 16
  fills.forEach((f, i) => {
    const x = PAD + i * step, p = Math.min(100, f.pct); box(g, x, y, tile, h, 16, T.card, T.line)
    g.save(); g.beginPath(); g.roundRect(x, y, tile, h, 16); g.clip(); g.fillStyle = alpha(load(p), .32); g.fillRect(x, y + h * (1 - p / 100), tile, h); g.fillStyle = load(p); g.fillRect(x, y + h - Math.max(4, h * p / 100), tile, 4); g.restore()
    g.drawImage(icons[i]!, x + tile / 2 - 27, y + 16, 54, 54); text(g, f.asset.symbol, x + tile / 2, y + 104, 'bodyMedium', 22, T.high, { align: 'center', max: tile - 12, minSize: 16 }); text(g, small(p), x + tile / 2, y + 140, 'monoBold', 26, T.high, { align: 'center' })
  })
}
async function limits(g: G, d: Security, title: string): Promise<void> {
  const w = d.withdraw; text(g, title, PAD, 178, 'title', 76, T.high, { max: 560, minSize: 48 })
  // The one budget for everything that leaves the chain.
  words(g, 'Leaving the chain, 6H', W - PAD, 142, 24, T.mid, { align: 'right' })
  const of = text(g, ` of ${usd(w.limitUsd)}`, W - PAD, 184, 'mono', 30, T.low, { align: 'right' }); text(g, usd(w.usedUsd), W - PAD - of, 184, 'monoBold', 40, T.high, { align: 'right' })
  box(g, PAD, 212, FULL, 34, 17, T.card, T.line)
  if (w.usagePct != null) { g.save(); g.beginPath(); g.roundRect(PAD, 212, FULL, 34, 17); g.clip(); g.fillStyle = load(w.usagePct); g.fillRect(PAD, 212, FULL * Math.min(1, w.usagePct / 100), 34); g.restore() }
  for (const q of [.25, .5, .75]) line(g, PAD + FULL * q, 212, PAD + FULL * q, 246, T.line)
  text(g, 'Arriving, per token', PAD, 300, 'body', 24, T.mid); words(g, 'used of its limit, 24H', W - PAD, 300, 24, T.mid, { align: 'right' })
  await tiles(g, fullest(d.fuses.rows.map(f => ({ asset: f.asset, pct: f.usagePct }))), 318, 190)
  foot(g, [['Tokens locked', count(d.fuses.lockedCount)], ['Calls paused', count(d.freezes.paused.length)], ['Blocked by a limit', count(d.trips.enforcementTotal)]])
}
const foot = (g: G, items: readonly Stat[]): void => stats(g, items, { y: 554, veil: false })
/** The page's verdict on what stands behind the bridged tokens. */
export function backing(w: { worstStatus: string; indexBehind?: boolean }): [word: string, color: string] {
  return w.worstStatus === 'deficit' ? ['Not fully backed', T.redText] : w.worstStatus === 'attention' ? ['Small shortfall', T.amberText] : w.worstStatus === 'unverified' && w.indexBehind ? ['Index behind', T.mid] : /^(unverified|unconfigured)$/.test(w.worstStatus) ? ['Unverified', T.mid] : ['Fully backed', T.greenText]
}
function wormhole(g: G, d: Security): void {
  const w = d.wormhole; if (!w) { text(g, 'Its custody has not been read yet', PAD, 420, 'body', 36, T.mid); return }
  const both = [['Locked on the chains they came from', w.lockedUsd, T.sky], ['Issued on Hydration', w.issuanceUsd, T.accent]] as const, most = Math.max(...both.map(b => b[1] ?? 0))
  both.forEach(([name, v, color], i) => {
    const y = 296 + i * 112; text(g, name, PAD, y + 20, 'body', 28, T.mid); text(g, usd(v), W - PAD, y + 22, 'monoBold', 34, T.high, { align: 'right' })
    box(g, PAD, y + 38, FULL, 44, 14, T.hair); if (v && most > 0) box(g, PAD, y + 38, Math.max(14, FULL * v / most), 44, 14, color)
  })
  const [word, color] = backing(w); foot(g, [['Backing', word, color], ['Tokens', count(w.assets)], ...(w.lockboxCount ? [['Lockboxes', count(w.lockboxCount)] as Stat] : []), ...(w.inflightCount != null ? [['In flight', count(w.inflightCount)] as Stat] : [])])
}
async function omnipool(g: G, d: Security): Promise<void> {
  const p = d.perBlock; await tiles(g, fullest(p.rows.map(r => ({ asset: r.asset, pct: r.peakPressurePct }))), 288, 214)
  foot(g, [['Trades per block', `${p.defaultTradePct}%`], ['Adding', `${p.defaultAddPct}%`], ['Removing', `${p.defaultRemovePct}%`], ['Blocked by a limit', count(d.trips.enforcementTotal)]])
}
/** Less is dust, as on the page (BAD_DEBT_DUST_USD in explorer-ui/src/pages/Security.tsx). */
const DUST_USD = 5
function market(g: G, d: Security): void {
  const ms = d.risk.markets.slice(0, 3), most = Math.max(...ms.map(m => m.collateralUsd)), main = ms.find(m => m.role === 'primary') ?? ms[0], x = 300
  ms.forEach((m, i) => {
    const y = 290 + i * 64, w = W - PAD - x - 280, end = most > 0 ? w * m.collateralUsd / most : 0; text(g, m.label, PAD, y + 28, 'bodyMedium', 30, T.high, { max: x - PAD - 20, minSize: 22 })
    text(g, `${usd(m.debtUsd)} of ${usd(m.collateralUsd)}`, x + end + 20, y + 27, 'monoBold', 24, T.high)
    if (most > 0) { box(g, x, y, Math.max(4, end), 38, 8, `${T.sky}55`); box(g, x, y, Math.max(4, w * m.debtUsd / most), 38, 8, T.accent) }
  })
  keys(g, [[T.accent, 'Borrowed'], [`${T.sky}55`, 'Collateral behind it']], x, 498, { size: 22 })
  const bad = main && main.badDebtCount > 0 && main.badDebtUsd >= DUST_USD
  foot(g, [...(main ? [['Borrowers', count(main.borrowers)] as Stat, ['Bad debt', bad ? usd(main.badDebtUsd) : 'None', bad ? T.redText : T.greenText] as Stat] : []), ['Liquidations, 30D', count(d.risk.liquidations.month)]])
}
function freezes(g: G, d: Security): void {
  const f = d.freezes, w = (FULL - 32) / 2, open = (n: number): string => (n ? `${count(n)} restricted` : 'All open')
  f.paused.slice(0, 8).forEach((p, i) => {
    const x = PAD + i % 2 * (w + 32), y = 284 + Math.floor(i / 2) * 58; box(g, x, y, w, 48, 14, T.card, T.line); dot(g, x + 24, y + 24, 7, T.amber)
    const on = p.pausedAtTimestamp ? text(g, month(p.pausedAtTimestamp), x + w - 18, y + 32, 'mono', 20, T.low, { align: 'right' }) : 0
    text(g, `${p.pallet}.${p.call}`, x + 44, y + 32, 'mono', 22, T.high, { max: w - 80 - on, minSize: 17 })
  })
  if (!f.paused.length) text(g, 'No call is paused', PAD, 400, 'body', 36, T.mid)
  foot(g, [['Omnipool', open(f.omnipool.length)], ['Stablepools', open(f.stableswap.length)], ['Wound down', count(f.delisted.length)]])
}
const TONE: Record<string, string> = { lockdown: T.red, freeze: T.red, pause: T.amber, queued: T.amber, 'lockdown-lifted': T.green, unfreeze: T.green, unpause: T.green, released: T.green, limit: T.sky, democracy: T.lavender }
/** The newest actions, those of one kind at one moment as one. */
export function together(events: readonly SafetyEvent[], most: number): (SafetyEvent & { more: number })[] {
  const out: (SafetyEvent & { more: number })[] = []
  for (const e of events) { const last = out.at(-1); if (last && last.kind === e.kind && last.blockTimestamp === e.blockTimestamp) last.more++; else if (out.length === most) break; else out.push({ ...e, more: 0 }) }
  return out
}
function ledger(g: G, d: Security): void {
  together(d.timeline, 5).forEach((e, i) => {
    const y = 318 + i * 62; if (i) line(g, PAD, y - 40, W - PAD, y - 40, T.line); dot(g, PAD + 9, y - 9, 9, TONE[e.kind] ?? T.low)
    const on = text(g, day(e.blockTimestamp), W - PAD, y, 'mono', 24, T.low, { align: 'right' }), more = e.more ? words(g, `and ${count(e.more)} more`, W - PAD - on - 28, y, 26, T.mid, { align: 'right' }) + 28 : 0
    text(g, e.label, PAD + 36, y, 'bodyMedium', 29, T.high, { max: FULL - 36 - on - more - 28, minSize: 24 })
  })
}
async function guardians(g: G, d: Security): Promise<void> {
  const c = d.guardians.techCommittee, who = c.members.slice(0, 7), r = 62, step = who.length > 1 ? (FULL - 2 * r) / (who.length - 1) : 0, faces = await Promise.all(who.map(personFace))
  who.forEach((p, i) => { const x = PAD + r + i * step, w = personWidth(g, p, 26, 140); drawFace(g, faces[i]!, x, 370, r); drawPerson(g, p, Math.min(W - PAD - w, Math.max(PAD, x - w / 2)), 476, 26, 140) })
  if (!who.length) text(g, 'Its members have not been read yet', PAD, 400, 'body', 36, T.mid)
  foot(g, [['Opening XCM channels', `${c.superMajority} of ${c.size}`], ...(d.runtime.specVersion ? [['Runtime', `${d.runtime.specVersion}`] as Stat] : []), ['Calls paused', count(d.freezes.paused.length)]])
}

interface Section { title: string; top?: (d: Security) => Omit<HeadOptions, 'title'>; draw: (g: G, d: Security, title: string) => void | Promise<void> }
const SECTIONS: Record<string, Section> = {
  '': { title: 'Security', draw: limits }, 'cross-chain': { title: 'Cross-chain limits', draw: limits },
  wormhole: { title: 'Wormhole backing', top: () => ({ sub: 'What stands behind the tokens bridged over Wormhole' }), draw: wormhole },
  omnipool: { title: 'Omnipool limits', top: ({ perBlock: p }) => ({ sub: `The busiest block in ${p.peakWindowDays} days, against what a block allows`, value: p.rows.length ? `${Math.max(...p.rows.map(r => r.peakPressurePct ?? 0)).toFixed(1)}%` : null }), draw: omnipool },
  'money-market': { title: 'Money market risk', top: () => ({ sub: 'What is borrowed, against the collateral behind it' }), draw: market },
  freezes: { title: 'Freezes', top: d => ({ sub: 'What is switched off right now', value: count(d.freezes.paused.length), valueNote: d.freezes.paused.length === 1 ? 'call paused' : 'calls paused' }), draw: freezes },
  ledger: { title: 'Safety ledger', top: d => ({ sub: 'Every safety action on the record', value: count(d.timeline.length), valueNote: 'actions' }), draw: ledger },
  guardians: { title: 'Guardians', top: ({ guardians: { techCommittee: c } }) => ({ sub: 'The technical committee, who can pause and freeze at once', ...(c.size ? { value: `${c.majority} of ${c.size}`, valueNote: 'to act' } : {}) }), draw: guardians },
}
export const securityRoutes: Route[] = [{
  site: 'explorer', path: /^\/security(?:\/(cross-chain|wormhole|omnipool|money-market|freezes|ledger|guardians))?$/, label: ([s]) => ({ title: SECTIONS[s ?? '']!.title, sub: 'Hydration’s circuit breakers, limits and freezes' }),
  draw: async ([s], now): Promise<Canvas> => {
    const { title, top, draw } = SECTIONS[s ?? '']!, d = await get<Security>('/explorer/security'), { canvas, g } = frame('explorer', now)
    if (top) head(g, { title, ...top(d) }); await draw(g, d, title); return canvas
  },
}]

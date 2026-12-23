import { createCanvas, type Canvas } from '@napi-rs/canvas'
import { area, avatar, box, changeNote, frame, head, measure, stats, text, words, type G, type Stat } from '../kit/draw.ts'
import { amount, big, count, day, month, price, shortAddress, usd, utc } from '../kit/format.ts'
import { assetIcon, picture, type IconAsset } from '../kit/icons.ts'
import { PAD, T, W } from '../kit/theme.ts'
import type { Route } from '../routes.ts'
import { get, NotFound, seg } from '../upstream.ts'

interface Ref extends IconAsset { name: string | null; decimals: number }
const WIDE = W - 2 * PAD, RIGHT = W - PAD, DAY = 86_400_000
const pct = (n: number | null | undefined, digits = 2): string => (n == null || !Number.isFinite(n) ? '—' : `${n.toFixed(digits)}%`)
const signed = (n: number, digits = 2): string => `${n < 0 ? '−' : '+'}${Math.abs(n).toFixed(digits)}`
/** A share of a whole, given in percent; under a tenth it is no zero. */
export const share = (p: number | null | undefined): string => (p == null || !Number.isFinite(p) ? '—' : p > 0 && p < .1 ? '<0.1%' : `${p.toFixed(1)}%`)
const dollars = (n: number | null | undefined): string => (n == null ? '—' : `$${n >= 10 && n < 1000 ? n.toFixed(2) : price(n)}`)
/** A move too small to show has no sign and no colour. */
const moved = (f: number | null | undefined) => changeNote(f != null && Math.abs(f) < 5e-5 ? 0 : f, '24H')
/** Raw units in short: 44.5, 843k, 3.29M. */
const short = (raw: string | null | undefined, decimals: number): string => { if (raw == null) return '—'; const n = Number(raw) / 10 ** decimals; return n < 100 ? String(Number(n.toPrecision(3))) : big(n) }

// ── Token colours: the dominant colour of the token's own icon, as the explorer's charts take it (explorer-ui/src/utils/iconColor.ts) ──
type Rgb = [number, number, number]
const hex = (c: Rgb): string => `#${c.map(v => Math.round(v).toString(16).padStart(2, '0')).join('')}`
const rgb = (s: string): Rgb => [1, 3, 5].map(i => parseInt(s.slice(i, i + 2), 16)) as Rgb
export function dominant(px: Uint8ClampedArray): string {
  type Pile = { c: Rgb; n: number; score: number }
  const pile = (): Pile => ({ c: [0, 0, 0], n: 0, score: 0 }), vivid = new Map<number, Pile>(), grey = pile()
  for (let i = 0; i < px.length; i += 4) {
    const r = px[i]!, g = px[i + 1]!, b = px[i + 2]!, hi = Math.max(r, g, b), lo = Math.min(r, g, b), key = r >> 3 << 10 | g >> 3 << 5 | b >> 3
    // See-through, near black and near white pixels are the logo's ground.
    if (px[i + 3]! < 128 || hi < 30 || lo > 232) continue
    let into = grey; if (hi - lo >= 40) { into = vivid.get(key) ?? pile(); vivid.set(key, into) }
    into.c[0] += r; into.c[1] += g; into.c[2] += b; into.n++; into.score += .4 + (hi - lo) / 255
  }
  const best = [...vivid.values()].sort((a, b) => b.score - a.score)[0] ?? (grey.n ? grey : null)
  return best ? hex(best.c.map(v => v / best.n) as Rgb) : T.neutral
}
const luminance = (s: string): number => { const [r, g, b] = rgb(s).map(v => { const c = v / 255; return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4 }) as Rgb; return .2126 * r + .7152 * g + .0722 * b }
const shade = (s: string, f: number): string => hex(rgb(s).map(v => (f < 0 ? v * (1 + f) : v + (255 - v) * f)) as Rgb)
/** A colour that still reads as a line or bar on the card's ground. */
export function onGround(s: string): string { let c = s; for (let i = 0; i < 12 && .9 / (luminance(c) + .05) < 1.9; i++) c = shade(c, -.08); return c }
const inkOn = (s: string): string => (luminance(s) > .3 ? T.high : T.card)

interface Token { ref: Ref; icon: Canvas; color: string }
/** Each token with its picture and colour; two that look alike get two shades. */
async function tokens(refs: readonly Ref[], badge = true): Promise<Token[]> {
  const icons = await Promise.all(refs.map(r => assetIcon(r, badge))), taken: string[] = []
  return refs.map((ref, i) => {
    const s = createCanvas(24, 24), g = s.getContext('2d'); g.drawImage(icons[i]!, 0, 0, 24, 24)
    const own = dominant(g.getImageData(0, 0, 24, 24).data), near = (c: string) => taken.some(t => Math.hypot(...rgb(t).map((v, k) => v - rgb(c)[k]!)) < 48)
    const color = [0, .28, -.28, .5, -.5].map(f => (f ? shade(own, f) : own)).find(c => !near(c)) ?? own
    taken.push(color); return { ref, icon: icons[i]!, color }
  })
}
/** Up to four tokens in one round-icon space. */
function cluster(ts: readonly Token[]): Canvas {
  if (ts.length === 1) return ts[0]!.icon
  const c = createCanvas(296, 296), g = c.getContext('2d'), n = Math.min(4, ts.length), d = n === 2 ? 190 : n === 3 ? 164 : 142, e = 296 - d
  const at = n === 2 ? [[0, 0], [e, e]] : n === 3 ? [[e / 2, 0], [0, e], [e, e]] : [[0, 0], [e, 0], [0, e], [e, e]]
  ts.slice(0, n).forEach((t, i) => { const [x, y] = at[i] as [number, number]; g.beginPath(); g.arc(x + d / 2, y + d / 2, d / 2 + 5, 0, 7); g.fillStyle = T.bg; g.fill(); g.drawImage(t.icon, x, y, d, d) })
  return c
}
function row(g: G, icons: readonly Canvas[], x: number, y: number, d: number): number {
  const step = d * .68
  icons.forEach((im, i) => { const at = x + i * step; if (i) { g.beginPath(); g.arc(at + d / 2, y + d / 2, d / 2 + 3, 0, 7); g.fillStyle = T.bg; g.fill() } g.drawImage(im, at, y, d, d) })
  return icons.length ? d + (icons.length - 1) * step : 0
}

export interface Tile { x: number; y: number; w: number; h: number }
/** A squarified treemap: a tile for each weight, given largest first. */
export function treemap(weights: readonly number[], x: number, y: number, w: number, h: number): Tile[] {
  const total = weights.reduce((a, b) => a + b, 0), out: Tile[] = []; if (!(total > 0)) return out
  const unit = w * h / total; let i = 0
  while (i < weights.length) {
    const tall = w >= h, side = tall ? h : w, worst = (row: readonly number[]) => { const s = row.reduce((a, b) => a + b, 0) * unit; return Math.max(...row.map(v => { const a = v * unit, t = s / side, l = a / t; return Math.max(t / l, l / t) })) }
    let n = 1; while (i + n < weights.length && worst(weights.slice(i, i + n + 1)) <= worst(weights.slice(i, i + n))) n++
    const line = weights.slice(i, i + n), t = line.reduce((a, b) => a + b, 0) * unit / side; let at = 0
    for (const v of line) { const l = v * unit / t; out.push(tall ? { x, y: y + at, w: t, h: l } : { x: x + at, y, w: l, h: t }); at += l }
    if (tall) { x += t; w -= t } else { y += t; h -= t }
    i += n
  }
  return out
}
/** Tokens as a treemap of their shares, each tile with what fits in it. */
function drawTiles(g: G, ts: readonly Token[], shares: readonly number[], x: number, y: number, w: number, h: number): void {
  treemap(shares, x, y, w, h).forEach((r, i) => {
    const t = ts[i]!, tw = r.w - 6, th = r.h - 6; if (tw < 6 || th < 6) return
    box(g, r.x + 3, r.y + 3, tw, th, Math.min(16, tw / 4, th / 4), t.color)
    const ink = inkOn(t.color), s = share(shares[i]), name = t.ref.symbol, left = r.x + 21
    if (tw >= 120 && th >= 120 && (tw >= 190 || th >= 200)) {
      // The name stands beside the icon where there is room, else under it.
      const wide = Math.min(84, th * .42, tw - 36), beside = tw - wide - 50, fits = measure(g, name, 'title', 30) <= beside, d = fits ? wide : Math.min(wide, th - 145); disc(g, t.icon, left, r.y + 21, d)
      if (fits) text(g, name, left + d + 14, r.y + 21 + d / 2 + 12, 'title', 36, ink, { max: beside, minSize: 30 }); else text(g, name, left, r.y + 21 + d + 44, 'title', 34, ink, { max: tw - 36, minSize: 20 })
      text(g, s, left, r.y + r.h - 24, 'monoBold', Math.min(52, th * .3, (tw - 36) / 3.1), ink)
    } else if (tw >= 74 && th >= 92) {
      const d = Math.min(56, tw - 24, th - 56); disc(g, t.icon, r.x + r.w / 2 - d / 2, r.y + (r.h - d - 34) / 2, d)
      text(g, s, r.x + r.w / 2, r.y + (r.h + d) / 2 + 14, 'monoBold', 22, ink, { align: 'center' })
    } else { const d = Math.min(56, Math.min(tw, th) - 10); if (d >= 12) disc(g, t.icon, r.x + r.w / 2 - d / 2, r.y + r.h / 2 - d / 2, d) }
  })
}
function disc(g: G, im: Canvas, x: number, y: number, d: number): void { g.beginPath(); g.arc(x + d / 2, y + d / 2, d / 2 + 3, 0, 7); g.fillStyle = T.card; g.fill(); g.drawImage(im, x, y, d, d) }
const say = (g: G, s: string, y = 420): void => { text(g, s, PAD, y, 'body', 36, T.mid, { max: WIDE }) }

// ── Assets ──
interface Listed extends Ref { price: number | null; change24h: number | null; amountUsd: number | null; volume24hUsd?: number | null; holderCount?: number | null; xcDestination?: unknown }
export interface Bubble { x: number; y: number; r: number }
/** Circles packed around the middle of a box, largest first; one that finds no room is left out (null). */
export function pack(radii: readonly number[], w: number, h: number, gap = 5): (Bubble | null)[] {
  const put: Bubble[] = [], spots: [number, number][] = []
  for (let x = 0; x <= w; x += 7) for (let y = 0; y <= h; y += 7) spots.push([x, y])
  const far = ([x, y]: [number, number]) => ((x - w / 2) / w) ** 2 + ((y - h / 2) / h) ** 2; spots.sort((a, b) => far(a) - far(b))
  return radii.map(r => {
    const s = spots.find(([x, y]) => x >= r && x <= w - r && y >= r && y <= h - r && put.every(p => (p.x - x) ** 2 + (p.y - y) ** 2 >= (p.r + r + gap) ** 2))
    if (!s) return null
    const b = { x: s[0], y: s[1], r }; put.push(b); return b
  })
}
async function assetsCard(_p: string[], now: Date): Promise<Canvas> {
  const all = await get<Listed[]>('/explorer/assets'), { canvas, g } = frame('explorer', now)
  head(g, { title: 'Assets', sub: 'Every token on Hydration, by the value held here', value: count(all.length), valueNote: 'tokens' })
  // A token and the forms that borrow its artwork share one circle.
  const seen = new Set<number>(), top = all.filter(a => (a.amountUsd ?? 0) > 0 && !a.xcDestination).sort((a, b) => b.amountUsd! - a.amountUsd!)
    .filter(a => { const k = a.iconAssetId ?? a.assetId; if (seen.has(k) || a.iconAssetIds?.length) return false; seen.add(k); return true }).slice(0, 34)
  const sum = top.reduce((s, a) => s + a.amountUsd!, 0), scale = Math.sqrt(WIDE * 320 * .74 / Math.PI / (sum || 1))
  const at = pack(top.map(a => Math.min(118, Math.max(17, Math.sqrt(a.amountUsd!) * scale))), WIDE, 324), ts = await tokens(top, false)
  at.forEach((b, i) => { if (b) { const x = PAD + b.x, y = 272 + b.y; g.beginPath(); g.arc(x, y, b.r, 0, 7); g.fillStyle = T.card; g.fill(); g.drawImage(ts[i]!.icon, x - b.r, y - b.r, b.r * 2, b.r * 2) } })
  return canvas
}

interface Detail { asset: Ref & { price: number | null; change24h: number | null }; holderCount: number; totalUsd: number | null; priceSeries: number[]; priceDates: string[]; liquiditySourceCount: number }
/** The scale of a price line: from zero when it moved a lot, and never so tight that a stablecoin looks wild. */
export function priceRange(values: readonly number[]): [number, number] {
  const lo = Math.min(...values), hi = Math.max(...values)
  if (hi > lo * 1.6) return [0, hi]
  const mid = (hi + lo) / 2, room = Math.max(hi - lo, hi * .1); return [mid - room * .56, mid + room * .5]
}
/** Before the chain was: a bucket with no real date. */
const FIRST_DAY = Date.UTC(2021, 0, 1)
async function assetCard([id = '']: string[], now: Date): Promise<Canvas> {
  const [d, all] = await Promise.all([get<Detail>(`/explorer/asset/${id}`), get<Listed[]>('/explorer/assets').catch(() => [] as Listed[])]), a = d.asset
  // The api answers any number; one nobody holds, trades or named is no asset.
  if (a.symbol === `#${id}` && !d.holderCount && a.price == null && !d.liquiditySourceCount) throw new NotFound(id)
  const [t] = await tokens([a]), { canvas, g } = frame('explorer', now), points = d.priceSeries.flatMap((v, i) => (Number.isFinite(v) && v > 0 && utc(d.priceDates[i]!).getTime() > FIRST_DAY ? [{ v, day: d.priceDates[i]! }] : [])), series = points.map(p => p.v), volume = all.find(x => x.assetId === a.assetId)?.volume24hUsd
  const line = series.length > 1, items: Stat[] = [
    ...(a.price != null && d.totalUsd != null ? [['TVL', usd(d.totalUsd)] as Stat] : []), ['Holders', count(d.holderCount)],
    ...(volume != null && a.price != null ? [['24H volume', usd(volume)] as Stat] : []), ...(line ? [['Chart since', month(points[0]!.day)] as Stat] : []),
  ]
  if (!line) {
    // Nothing to chart: the token itself is the picture.
    g.drawImage(t!.icon, 772, 178, 372, 372)
    text(g, a.symbol, PAD, 300, 'title', 116, T.high, { max: 680, minSize: 52 })
    text(g, a.name ?? `Asset #${a.assetId}`, PAD, 362, 'body', 34, T.mid, { max: 680 })
    text(g, a.price != null ? dollars(a.price) : 'No market price', PAD, 440, a.price != null ? 'monoBold' : 'body', a.price != null ? 56 : 34, a.price != null ? T.high : T.low)
    stats(g, items, { veil: false, y: 540 }); return canvas
  }
  area(g, series, { y: 306, h: 196, color: onGround(t!.color), range: priceRange(series) })
  head(g, { title: a.symbol, sub: a.name ?? `Asset #${a.assetId}`, value: a.price != null ? dollars(a.price) : null, ...(a.price != null ? moved(a.change24h) : { valueNote: 'No market price' }), image: t!.icon })
  stats(g, items)
  return canvas
}

interface Xc { destination: Ref & { chainName: string; platform: string }; referencePrice: number | null; referenceSource: string | null; swapCount: number; settledCount: number; soldUsd: number | null; recipientCount: number; firstAt: string | null; soldAssets: { asset: Ref; swaps: number; valueUsd: number | null }[] }
async function xcCard([slug = '']: string[], now: Date): Promise<Canvas> {
  const d = await get<Xc>(`/explorer/xc-destination/${seg(slug.toLowerCase())}`), to = d.destination, { canvas, g } = frame('explorer', now)
  const from = d.soldAssets.filter(a => (a.valueUsd ?? 0) > 0).slice(0, 5), [[t], ts] = await Promise.all([tokens([{ ...to, assetId: -1, iconAssetId: null }], false), tokens(from.map(a => a.asset), false)])
  head(g, { title: to.symbol, sub: to.name === to.chainName ? 'Swap out of Hydration, delivered on its own chain' : `Swap out of Hydration, delivered on ${to.chainName}`, value: d.referencePrice != null ? dollars(d.referencePrice) : null, valueNote: d.referencePrice != null && d.referenceSource ? `on ${d.referenceSource.replace(/^./, c => c.toUpperCase())}` : null, image: t!.icon })
  if (!from.length) say(g, `No swaps into ${to.symbol} yet`)
  else {
    // What was sold on the left flows into the one asset on the right, by value.
    const top = 292, h = 212, gap = 12, sum = from.reduce((s, a) => s + a.valueUsd!, 0), room = h - gap * (from.length - 1), least = 30, extra = room - least * from.length
    let y = top, into = top + 20; const all = h - 40, x0 = PAD + 190, x1 = 980, color = onGround(t!.color)
    from.forEach((a, i) => {
      const th = least + extra * a.valueUsd! / sum, oh = all * a.valueUsd! / sum, m = (x0 + x1) / 2
      g.beginPath(); g.moveTo(x0, y); g.bezierCurveTo(m, y, m, into, x1, into); g.lineTo(x1, into + oh); g.bezierCurveTo(m, into + oh, m, y + th, x0, y + th); g.closePath()
      const f = g.createLinearGradient(x0, 0, x1, 0); f.addColorStop(0, `${onGround(ts[i]!.color)}cc`); f.addColorStop(1, `${color}aa`); g.fillStyle = f; g.fill()
      const s = 34; g.drawImage(ts[i]!.icon, PAD, y + th / 2 - s / 2, s, s); text(g, a.asset.symbol, PAD + 48, y + th / 2 + 10, 'bodyMedium', 28, T.high, { max: 130, minSize: 20 })
      y += th + gap; into += oh
    })
    box(g, x1, top + 20, 10, all, 5, color); g.drawImage(t!.icon, 1012, top + h / 2 - 66, 132, 132)
  }
  stats(g, [['Swaps', count(d.swapCount)], ['Sold from Hydration', usd(d.soldUsd)], ['Recipients', count(d.recipientCount)], ...(d.firstAt ? [['First swap', day(d.firstAt)] as Stat] : [])], { veil: false, y: 556 })
  return canvas
}

interface Account { address: string; emoji?: string | null; displayName?: string | null; tag?: { name: string; icon?: string | null } | null; identity?: { display?: string | null } | null; profile?: { name?: string | null } | null; contractName?: string | null }
interface Holders { asset: Ref; holders: { rank: number; account: Account | null; tag: { name: string; icon?: string | null; memberCount: number } | null; share: number | null }[]; holderCount: number }
/** How the explorer names a holder: its tag, its own name, its identity, else its address. */
export function holder(h: { account: Account | null; tag: { name: string; icon?: string | null } | null }): { name: string; icon: string; plain: boolean } {
  const a = h.account, tag = h.tag ?? a?.tag, name = (h.tag ? null : a?.displayName) || tag?.name || a?.profile?.name || a?.identity?.display || a?.contractName
  return { name: name || shortAddress(a?.address ?? ''), icon: tag?.icon || a?.emoji || '👤', plain: !name }
}
async function holdersCard([id = '']: string[], now: Date): Promise<Canvas> {
  const d = await get<Holders>(`/explorer/holders/${id}?limit=6`), a = d.asset
  if (a.symbol === `#${id}` && !d.holders.length) throw new NotFound(id)
  const [t] = await tokens([a]), { canvas, g } = frame('explorer', now), rows = d.holders.slice(0, 6), color = onGround(t!.color)
  head(g, { title: `${a.symbol} holders`, sub: 'The largest, by their share of all of it', value: count(d.holderCount), valueNote: d.holderCount === 1 ? 'account' : 'accounts', image: t!.icon })
  if (!rows.length) { say(g, 'Nobody holds it now'); return canvas }
  const top = Math.max(...rows.map(h => h.share ?? 0)), x = 470, w = 530
  const faces = await Promise.all(rows.map(h => { const i = holder(h).icon; return i.startsWith('https:') ? picture(i) : null }))
  rows.forEach((h, i) => {
    const y = 316 + i * 52, who = holder(h)
    if (faces[i]) g.drawImage(faces[i]!, PAD, y - 20, 40, 40); else avatar(g, who.icon.startsWith('https:') ? '👤' : who.icon, PAD + 20, y, 20, !h.tag)
    text(g, who.name, PAD + 56, y + 10, who.plain ? 'mono' : 'bodyMedium', who.plain ? 26 : 28, who.plain ? T.sky : T.high, { max: x - PAD - 80 })
    box(g, x, y - 16, w, 32, 8, T.hair); if (top > 0 && h.share) box(g, x, y - 16, Math.max(6, w * h.share / top), 32, 8, color)
    text(g, share(h.share == null ? null : h.share * 100), RIGHT, y + 10, 'monoBold', 28, T.high, { align: 'right' })
  })
  return canvas
}

// ── Pools ──
interface Leg { asset: Ref; amount: string; usd: number | null; sharePct: number | null }
interface Pool { kind: 'omnipool' | 'stableswap' | 'xyk' | 'uniswapv3'; poolId: number | null; address?: string; name: string; tvlUsd: number | null; sharePct: number | null; composition: Leg[]; volume24hUsd: number | null; volume7dUsd: number | null }
interface Pools { totalTvlUsd: number | null; pools: Pool[] }
interface V3 { price: number | null; tick: number | null; token0: Ref; token1: Ref; segments: { tickLower: number; tickUpper: number; liquidity: string }[]; ranges: { tickLower: number; tickUpper: number; ownerKind: string }[] }
const VENUE = { omnipool: 'Omnipool', stableswap: 'Stableswap pool', xyk: 'XYK pool', uniswapv3: 'Uniswap v3 pool, liquidity by price' }

async function poolCard([key = '']: string[], now: Date): Promise<Canvas> {
  const address = /^0x/i.test(key) ? key.toLowerCase() : null
  const [index, v3] = await Promise.all([get<Pools>('/explorer/pools'), address ? get<V3>(`/explorer/pool/v3/${address}/liquidity`).catch(() => null) : null])
  let p = index.pools.find(x => (address ? x.address === address : x.poolId === Number(key) && x.kind !== 'uniswapv3'))
  if (!p) {
    // A pool that is gone, or an empty one, is not listed; its own page still tells it.
    const d = await get<{ kind: Pool['kind']; name: string; tvlUsd: number | null; assets: Leg[] }>(address ? `/explorer/pool/v3/${address}` : `/explorer/pool/${key}`)
    p = { ...d, poolId: null, sharePct: null, composition: d.assets, volume24hUsd: null, volume7dUsd: null }
  }
  const legs = p.composition, ts = await tokens(legs.map(l => l.asset)), { canvas, g } = frame('explorer', now), shares = legs.map(l => l.sharePct ?? 0)
  head(g, { title: p.name, sub: VENUE[p.kind], value: usd(p.tvlUsd), valueNote: 'TVL', image: cluster(ts) })
  if (v3?.tick != null && v3.segments.length) depth(g, v3, ts)
  else if (p.tvlUsd != null && shares.some(s => s > 0)) {
    const order = shares.map((s, i) => [s, i] as const).filter(([s]) => s > 0).sort((a, b) => b[0] - a[0])
    drawTiles(g, order.map(([, i]) => ts[i]!), order.map(([s]) => s), PAD - 3, 292, WIDE + 6, 212)
  } else legs.slice(0, 4).forEach((l, i, all) => {
    // Unpriced: what it holds, without a share.
    const w = (WIDE - 16 * (all.length - 1)) / all.length, x = PAD + i * (w + 16); box(g, x, 296, w, 204, 20, T.card, T.line); g.drawImage(ts[i]!.icon, x + 24, 320, 72, 72)
    text(g, l.asset.symbol, x + 112, 368, 'title', 36, T.high, { max: w - 150, minSize: 22 }); text(g, amount(l.amount, l.asset.decimals), x + 24, 464, 'monoBold', 40, T.high, { max: w - 60, minSize: 24 })
  })
  stats(g, [['24H volume', usd(p.volume24hUsd)], ['7D volume', usd(p.volume7dUsd)], ['Of all liquidity', share(p.sharePct)]], { veil: false, y: 556 })
  return canvas
}
/** A v3 pool's liquidity along the price, as its page slices it: what a falling price sells below, what a rising one sells above. */
function depth(g: G, d: V3, ts: readonly Token[]): void {
  const vault = d.ranges.filter(r => r.ownerKind === 'vault'), on = vault.length ? vault : d.segments, tick = d.tick!, n = 64, x = PAD, y = 300, h = 172
  const a = Math.min(...on.map(r => r.tickLower), tick), b = Math.max(...on.map(r => r.tickUpper), tick), from = a - (b - a) * .15, to = b + (b - a) * .15, step = (to - from) / n, w = WIDE / n
  const at = Array.from({ length: n }, (_, i) => { const mid = from + (i + .5) * step; return Number(d.segments.find(s => s.tickLower <= mid && mid < s.tickUpper)?.liquidity ?? 0) }), top = Math.max(...at)
  const [c0, c1] = ts.map(t => onGround(t.color)) as [string, string]
  at.forEach((v, i) => { if (v > 0 && top > 0) { const bh = Math.max(4, v / top * h); box(g, x + i * w, y + h - bh, w - 3, bh, [4, 4, 0, 0], from + (i + .5) * step > tick ? c0 : c1) } })
  g.fillStyle = T.line; g.fillRect(x, y + h, WIDE, 2)
  const px = x + (tick - from) / (to - from) * WIDE; g.fillStyle = T.high; g.fillRect(px - 1.5, y - 10, 3, h + 12)
  // The label keeps clear of the words at both ends.
  const s = `1 ${d.token0.symbol} = ${price(d.price)} ${d.token1.symbol}`, half = measure(g, s, 'monoBold', 24) / 2
  text(g, s, Math.min(RIGHT - 170 - half, Math.max(PAD + 170 + half, px)), y + h + 34, 'monoBold', 24, T.high, { align: 'center' })
  text(g, 'price falls', PAD, y + h + 34, 'body', 24, T.low); text(g, 'price rises', RIGHT, y + h + 34, 'body', 24, T.low, { align: 'right' })
}
async function omnipoolCard(_p: string[], now: Date): Promise<Canvas> {
  const p = (await get<Pools>('/explorer/pools')).pools.find(x => x.kind === 'omnipool'); if (!p) throw new Error('no Omnipool in the pool index')
  const legs = p.composition.filter(l => (l.sharePct ?? 0) > 0).sort((a, b) => b.sharePct! - a.sharePct!), { canvas, g } = frame('explorer', now)
  head(g, { title: 'Omnipool', sub: `${count(p.composition.length)} assets in one pool, each traded through H2O`, value: usd(p.tvlUsd), valueNote: 'TVL' })
  drawTiles(g, await tokens(legs.map(l => l.asset), false), legs.map(l => l.sharePct!), PAD - 3, 268, WIDE + 6, 330)
  return canvas
}
/** Pools below this are the page's folded tail (explorer-ui/src/pages/Liquidity.tsx). */
const DUST_USD = 100
async function liquidityCard(_p: string[], now: Date): Promise<Canvas> {
  const d = await get<Pools>('/explorer/pools'), held = d.pools.filter(p => (p.tvlUsd ?? 0) >= DUST_USD).sort((a, b) => b.tvlUsd! - a.tvlUsd!), { canvas, g } = frame('explorer', now)
  head(g, { title: 'Liquidity', sub: `Pooled across ${count(held.length)} pools`, value: usd(d.totalTvlUsd), valueNote: 'TVL' })
  const rows = held.slice(0, 6), top = rows[0]?.tvlUsd ?? 1, x = 500, w = 470, twice = (p: Pool) => p.poolId != null && rows.filter(q => q.name === p.name).length > 1
  await Promise.all(rows.map(async (p, i) => {
    const ts = await tokens(p.composition.map(l => l.asset), false), y = 302 + i * 54, iw = row(g, ts.slice(0, 3).map(t => t.icon), PAD, y - 21, 42)
    text(g, twice(p) ? `${p.name} #${p.poolId}` : p.name, PAD + iw + 16, y + 10, 'bodyMedium', 28, T.high, { max: x - PAD - iw - 36, minSize: 22 })
    const full = Math.max(8, w * p.tvlUsd! / top), sum = p.composition.reduce((s, l) => s + (l.usd ?? 0), 0); let at = x
    g.save(); g.beginPath(); g.roundRect(x, y - 17, full, 34, 8); g.clip()
    p.composition.forEach((l, k) => { const lw = sum > 0 ? full * (l.usd ?? 0) / sum : 0; g.fillStyle = ts[k]!.color; g.fillRect(at, y - 17, Math.max(0, lw - (lw > 6 ? 2 : 0)), 34); at += lw }); g.restore()
    text(g, usd(p.tvlUsd), RIGHT, y + 10, 'monoBold', 28, T.high, { align: 'right' })
  }))
  return canvas
}

// ── Products ──
const HDX: Ref = { assetId: 0, symbol: 'HDX', name: 'Hydration', decimals: 12 }, HOLLAR: Ref = { assetId: 222, symbol: 'HOLLAR', name: 'Hydrated Dollar', decimals: 18 }
interface HdxPage { price: number | null; change24h: number | null; supply: { totalHdx: number; protocolHdx: number; userHdx: number; holders: number }; locks: { totalLockedHdx: number; lockedPctOfUser: number } }
async function hdxCard(_p: string[], now: Date): Promise<Canvas> {
  const [d, a, icon] = await Promise.all([get<HdxPage>('/explorer/hdx'), get<Detail>('/explorer/asset/0').catch(() => null), assetIcon(HDX)]), { canvas, g } = frame('explorer', now), s = d.supply, locked = d.locks.totalLockedHdx
  if (a) area(g, a.priceSeries, { y: 296, h: 140, base: 446, color: T.accent })
  head(g, { title: 'HDX', sub: `The price, and who holds all ${big(s.totalHdx)} of it`, value: d.price != null ? dollars(d.price) : null, ...moved(d.change24h), image: icon })
  // The whole supply as one bar: what users hold, the part of it they have locked, and what the protocol holds.
  const y = 474, light = `${T.accent}73`, held = WIDE * s.userHdx / s.totalHdx, tied = WIDE * locked / s.totalHdx
  g.save(); g.beginPath(); g.roundRect(PAD, y, WIDE, 44, 12); g.clip()
  for (const [x, w, color] of [[0, WIDE, T.neutral], [0, held + 3, T.bg], [0, held, light], [0, tied, T.accent]] as const) { g.fillStyle = color; g.fillRect(PAD + x, y, w, 44) } g.restore()
  for (const [x, name, value, color] of [[PAD, 'Users hold', big(s.userHdx), light], [PAD + 260, `of it locked, ${pct(d.locks.lockedPctOfUser, 1)}`, big(locked), T.accent], [Math.max(PAD + 600, PAD + held + 3), 'Protocol holds', big(s.protocolHdx), T.neutral]] as const) {
    g.beginPath(); g.arc(x + 9, y + 74, 9, 0, 7); g.fillStyle = color; g.fill(); text(g, name, x + 28, y + 83, 'body', 26, T.mid); text(g, value, x, y + 122, 'monoBold', 34, T.high)
  }
  return canvas
}

interface HollarPage { price: number | null; pegDeviationBps: number | null; supply: { total: number; holders: number }; trends: { weeks: string[]; peg: { close: (number | null)[]; low: (number | null)[]; high: (number | null)[] }; pegStats: { uptime25Pct: number; maxAbsDevBps: number } | null } }
async function hollarCard(_p: string[], now: Date): Promise<Canvas> {
  const [d, icon] = await Promise.all([get<HollarPage>('/explorer/hollar'), assetIcon(HOLLAR)]), { canvas, g } = frame('explorer', now), { close, low, high } = d.trends.peg, st = d.trends.pegStats, dev = d.pegDeviationBps
  head(g, { title: 'HOLLAR', sub: 'Hydration’s own dollar, against its peg', value: d.price != null ? `$${d.price.toFixed(4)}` : null, valueNote: dev != null ? `${signed(dev, 1)} bps from $1` : null, image: icon })
  const real = [...low, ...high, ...close].filter((v): v is number => v != null)
  if (close.length > 1 && real.length) {
    const lo = Math.min(...real, 1), hi = Math.max(...real, 1), x = PAD + 100, w = WIDE - 100, y = 294, h = 214, X = (i: number) => x + i / (close.length - 1) * w, Y = (v: number) => y + h - (v - lo) / (hi - lo) * h
    const band = close.map((_, i) => i).filter(i => low[i] != null && high[i] != null)
    g.beginPath(); band.forEach((i, k) => (k ? g.lineTo(X(i), Y(high[i]!)) : g.moveTo(X(i), Y(high[i]!)))); band.toReversed().forEach(i => g.lineTo(X(i), Y(low[i]!))); g.closePath(); g.fillStyle = '#b3cf92aa'; g.fill()
    g.setLineDash([10, 8]); g.beginPath(); g.moveTo(x, Y(1)); g.lineTo(RIGHT, Y(1)); g.strokeStyle = T.low; g.lineWidth = 2; g.stroke(); g.setLineDash([])
    g.beginPath(); let pen = false; close.forEach((v, i) => { if (v == null) { pen = false; return } if (pen) g.lineTo(X(i), Y(v)); else g.moveTo(X(i), Y(v)); pen = true }); g.strokeStyle = T.high; g.lineWidth = 4; g.lineJoin = 'round'; g.stroke()
    text(g, '$1', PAD, Y(1) + 8, 'monoBold', 24, T.high); if (Y(lo) - Y(1) > 40) text(g, `$${lo.toFixed(3)}`, PAD, Y(lo) + 6, 'mono', 24, T.low)
  }
  stats(g, [['Supply', big(d.supply.total)], ['Holders', count(d.supply.holders)], ...(st ? [['Days within 25 bps', pct(st.uptime25Pct, 1)] as Stat, ['Furthest', `${Math.round(st.maxAbsDevBps)} bps`] as Stat] : [])], { veil: false, y: 556 })
  return canvas
}

interface Vault { shareAsset: Ref; collateral: Ref; status: string; tvl: string | null; cap: string | null; apyPct: number | null; holders: number | null }
interface JuicerPage { vaults: Vault[]; loop: { leverage: number | null } | null; totals: { tvlUsd: number | null; depositors: number } }
async function juicerCard(_p: string[], now: Date): Promise<Canvas> {
  const d = await get<JuicerPage>('/explorer/juicer'), { canvas, g } = frame('explorer', now), vs = d.vaults.slice(0, 3)
  const [icons, hollar, prime] = await Promise.all([Promise.all(vs.map(v => assetIcon(v.collateral, false))), assetIcon(HOLLAR), assetIcon({ assetId: 43, symbol: 'PRIME' })])
  const rates = d.vaults.map(v => v.apyPct).filter((v): v is number => v != null), lo = Math.min(...rates), hi = Math.max(...rates)
  head(g, { title: 'Juicer', sub: 'Deposit an asset and earn in that asset', value: rates.length ? (pct(lo) === pct(hi) ? pct(lo) : `${lo.toFixed(1)}–${hi.toFixed(1)}%`) : null, valueNote: rates.length ? 'estimated APY' : null, emoji: '🧃' })
  vs.forEach((v, i) => {
    const y = 300 + i * (vs.length > 2 ? 72 : 108), w = 590, used = v.tvl != null && v.cap && v.cap !== '0' ? Math.min(1, Number(v.tvl) / Number(v.cap)) : null, full = v.status === 'full'
    g.drawImage(icons[i]!, PAD, y, 64, 64); text(g, v.collateral.symbol, PAD + 82, y + 28, 'title', 32, T.high)
    text(g, full ? `${short(v.tvl, v.collateral.decimals)}, full` : `${short(v.tvl, v.collateral.decimals)}${v.cap ? ` of ${short(v.cap, v.collateral.decimals)}` : ''}`, PAD + 82 + w - 82, y + 26, 'monoBold', 26, full ? T.amberText : T.high, { align: 'right', max: 380 })
    box(g, PAD + 82, y + 42, w - 82, 20, 10, T.hair); if (used) box(g, PAD + 82, y + 42, Math.max(20, (w - 82) * used), 20, 10, T.juicer)
  })
  // The loop: HOLLAR borrowed, PRIME bought and supplied, again.
  const cx = 930, cy = 428, r = 116
  for (const [a, b] of [[Math.PI + .42, Math.PI * 2 - .42], [.42, Math.PI - .42]] as const) {
    g.beginPath(); g.arc(cx, cy, r, a, b); g.strokeStyle = T.accent; g.lineWidth = 7; g.lineCap = 'round'; g.stroke(); g.lineCap = 'butt'
    const ex = cx + Math.cos(b) * r, ey = cy + Math.sin(b) * r; g.save(); g.translate(ex, ey); g.rotate(b + Math.PI / 2); g.beginPath(); g.moveTo(14, 0); g.lineTo(-8, -14); g.lineTo(-8, 14); g.closePath(); g.fillStyle = T.accent; g.fill(); g.restore()
  }
  g.drawImage(hollar, cx - r - 38, cy - 38, 76, 76); g.drawImage(prime, cx + r - 38, cy - 38, 76, 76)
  if (d.loop?.leverage != null) { text(g, `${d.loop.leverage.toFixed(2)}×`, cx, cy + 8, 'monoBold', 34, T.high, { align: 'center' }); text(g, 'leverage', cx, cy + 38, 'body', 22, T.mid, { align: 'center' }) }
  stats(g, [['TVL', usd(d.totals.tvlUsd)], ['Holders', count(d.vaults.reduce((s, v) => s + (v.holders ?? 0), 0))], ['Vaults open', `${d.vaults.filter(v => v.status === 'open').length} of ${d.vaults.length}`]], { veil: false, y: 556 })
  return canvas
}

interface BilPage { bilAsset: Ref; exchangeRate: string | null; tvlUsd: number | null; apyPct: number | null; termDays: number | null; holders: number | null; ladder: { positions: number; payout: string; buckets: { day: string; payout: string }[] } | null }
async function bilCard(_p: string[], now: Date): Promise<Canvas> {
  const d = await get<BilPage>('/explorer/bil'), { canvas, g } = frame('explorer', now), days = d.ladder?.buckets ?? []
  head(g, { title: 'Brazilian Invoice Loans', sub: `HOLLAR lent on invoices for ${d.termDays ?? 60} days at a fixed rate`, value: pct(d.apyPct), valueNote: 'fixed APY', image: await assetIcon(d.bilAsset) })
  if (days.length) {
    const at = days.map(b => utc(b.day).getTime()), first = Math.min(utc(now).getTime(), at[0]!), span = Math.max(DAY * 14, at.at(-1)! - first), most = Math.max(...days.map(b => Number(b.payout))), y = 300, h = 178, bw = Math.min(26, WIDE / (span / DAY + 1) - 3)
    days.forEach((b, i) => { const bh = Math.max(4, Number(b.payout) / most * h); box(g, PAD + (at[i]! - first) / span * (WIDE - bw), y + h - bh, bw, bh, [Math.min(5, bh), Math.min(5, bh), 0, 0], T.bil) })
    g.fillStyle = T.line; g.fillRect(PAD, y + h, WIDE, 2)
    text(g, 'today', PAD, y + h + 30, 'body', 24, T.low); text(g, day(days.at(-1)!.day), RIGHT, y + h + 30, 'mono', 22, T.low, { align: 'right' })
    text(g, `${big(Number(BigInt(d.ladder!.payout) / 10n ** 18n))} HOLLAR due from ${count(d.ladder!.positions)} loans, by the day they mature`, W / 2, y + h + 30, 'body', 24, T.mid, { align: 'center', max: 800 })
  } else say(g, 'The maturity ladder is unavailable right now')
  stats(g, [['TVL', usd(d.tvlUsd)], ['HOLLAR per BIL', d.exchangeRate ? (Number(BigInt(d.exchangeRate) / 10n ** 12n) / 1e6).toFixed(4) : '—'], ['Holders', count(d.holders)], ...(days[0] ? [['Next maturity', day(days[0].day)] as Stat] : [])], { veil: false, y: 562 })
  return canvas
}

interface Round { round: number; status: string; createdAt: string; maturityAt: string; fixedYieldPct: number | null; discountPct: number | null; salePrice: number | null; sales: { openedAt: string; kind: string; lbp: unknown }[] }
interface BondPage { family: { title: string }; underlying: Ref; rounds: Round[]; totals: { issued: string; redeemed: string; outstanding: string; publicOutstanding: string | null } }
/** The round a family's page leads with: the newest one still running, else the newest. */
export const leading = <R extends { status: string }>(rounds: readonly R[]): R | undefined => rounds.findLast(r => r.status === 'selling' || r.status === 'active') ?? rounds.at(-1)
async function bondsCard([family = '']: string[], now: Date): Promise<Canvas> {
  const d = await get<BondPage>(`/explorer/bonds/${family}`), { canvas, g } = frame('explorer', now), [t] = await tokens([d.underlying]), sym = d.underlying.symbol, dec = d.underlying.decimals, r = leading(d.rounds), color = onGround(t!.color), lbp = !!r?.sales.some(s => s.lbp)
  head(g, { title: d.family.title, sub: 'Bought below face, paid back 1:1', value: r ? (lbp ? pct(r.discountPct) : pct(r.fixedYieldPct, 4)) : null, valueNote: r ? `round ${r.round} ${lbp ? 'discount' : 'fixed yield'}` : null, image: t!.icon })
  const drawn = d.rounds.filter(x => x.salePrice != null && x.salePrice < 1).slice(-3)
  if (drawn.length) {
    // Each round from the price its buyers paid up to face at maturity, on one price scale.
    const lo = Math.min(...drawn.map(x => x.salePrice!)), gap = 40, w = (WIDE - gap * (drawn.length - 1)) / drawn.length, top = 326, bottom = 462, Y = (v: number) => bottom - (v - lo) / (1 - lo) * (bottom - top - 0) * .82
    const par = Y(1); g.setLineDash([10, 8]); g.beginPath(); g.moveTo(PAD, par); g.lineTo(RIGHT, par); g.strokeStyle = T.low; g.lineWidth = 2; g.stroke(); g.setLineDash([]); text(g, `1 ${sym}`, PAD, par - 14, 'monoBold', 24, T.high)
    drawn.forEach((x, i) => {
      const ax = PAD + i * (w + gap), ay = Y(x.salePrice!), bx = ax + w; g.beginPath(); g.moveTo(ax, ay); g.lineTo(bx, par); g.lineTo(bx, bottom + 14); g.lineTo(ax, bottom + 14); g.closePath(); g.fillStyle = `${color}33`; g.fill()
      g.beginPath(); g.moveTo(ax + 8, ay); g.lineTo(bx - 8, par); g.strokeStyle = color; g.lineWidth = 6; g.stroke()
      for (const [cx, cy] of [[ax + 9, ay], [bx - 9, par]] as const) { g.beginPath(); g.arc(cx, cy, 10, 0, 7); g.fillStyle = color; g.fill(); g.strokeStyle = T.bg; g.lineWidth = 3; g.stroke() }
      const due = text(g, day(x.maturityAt), bx, 506, 'mono', 22, T.low, { align: 'right' }); words(g, `Round ${x.round} at ${x.salePrice!.toFixed(4)}`, ax, 506, 25, T.high, { font: 'bodyMedium', max: w - due - 16, minSize: 18 })
    })
  } else say(g, d.rounds.length ? 'No round has been sold yet' : 'No round has been issued yet')
  const raw = (v: string | null) => short(v, dec)
  stats(g, [[`Issued, ${sym}`, raw(d.totals.issued)], ['Redeemed', raw(d.totals.redeemed)], ['Still owed', raw(d.totals.publicOutstanding ?? d.totals.outstanding)], ...(r ? [[utc(r.maturityAt) > now ? 'Matures' : 'Matured', day(r.maturityAt)] as Stat] : [])], { veil: false, y: 552 })
  return canvas
}

// ── Oracles ──
interface Reserve { asset: Ref; deviationPct: number | null; source: { kind: string } }
interface OraclesPage { kpis: { liveFeeds: number; staleFeeds: number; updates24h: number; largestDeviation: { asset: Ref; deviationPct: number } | null }; markets: { key: string; reserves: Reserve[] }[] }
/** The reserves furthest from the market, one row per asset, in the order of their deviation. */
export function furthest(markets: OraclesPage['markets'], n: number): Reserve[] {
  const by = new Map<number, Reserve>(), size = (r: Reserve) => Math.abs(r.deviationPct!)
  for (const r of markets.flatMap(m => m.reserves)) if (r.deviationPct != null && r.source.kind !== 'fixed' && (!by.has(r.asset.assetId) || size(by.get(r.asset.assetId)!) < size(r))) by.set(r.asset.assetId, r)
  return [...by.values()].sort((a, b) => size(b) - size(a)).slice(0, n).sort((a, b) => a.deviationPct! - b.deviationPct!)
}
async function oraclesCard(_p: string[], now: Date): Promise<Canvas> {
  const d = await get<OraclesPage>('/explorer/oracles'), { canvas, g } = frame('explorer', now), rows = furthest(d.markets, 20), k = d.kpis, most = k.largestDeviation
  head(g, { title: 'Oracles', sub: 'How far each price Hydration reads sits from the market', value: count(k.liveFeeds), valueNote: 'live feeds' })
  if (rows.length) {
    const icons = await Promise.all(rows.map(r => assetIcon(r.asset, false))), left = PAD + 84, w = (RIGHT - left) / rows.length, up = Math.max(0, ...rows.map(r => r.deviationPct!)), down = Math.max(0, ...rows.map(r => -r.deviationPct!)), top = 322, bottom = 446, zero = top + (bottom - top) * up / Math.max(.5, up + down), Y = (v: number) => zero - v / Math.max(.5, up + down) * (bottom - top), size = Math.min(46, w - 4)
    g.fillStyle = T.lowest; g.fillRect(left, zero - 1, RIGHT - left, 2)
    text(g, '0%', left - 18, zero + 8, 'monoBold', 24, T.high, { align: 'right' })
    rows.forEach((r, i) => { const x = left + (i + .5) * w, y = Y(r.deviationPct!); if (Math.abs(y - zero) > 3) { g.fillStyle = T.accent; g.fillRect(x - 2.5, Math.min(y, zero), 5, Math.abs(y - zero)) } g.beginPath(); g.arc(x, y, size / 2 + 2, 0, 7); g.fillStyle = T.bg; g.fill(); g.drawImage(icons[i]!, x - size / 2, y - size / 2, size, size) })
    for (const i of [0, rows.length - 1]) { const v = rows[i]!.deviationPct!, x = left + (i + .5) * w; if (Math.abs(v) >= .5) text(g, `${rows[i]!.asset.symbol} ${signed(v)}%`, i ? x + size / 2 : x - size / 2, Y(v) + (v > 0 ? -size / 2 - 12 : size / 2 + 32), 'monoBold', 26, T.high, { align: i ? 'right' : 'left' }) }
  } else say(g, 'No market to compare with right now')
  stats(g, [['Updates 24H', count(k.updates24h)], ['Stale in use', count(k.staleFeeds)], ...(most ? [['Largest gap', `${most.asset.symbol} ${signed(most.deviationPct)}%`] as Stat] : [])], { veil: false, y: 556 })
  return canvas
}

interface Source { label: string; kind: string; value: string | null; components?: Source[] }
interface Feed { feedId: string; kind: 'dia' | 'push' | 'ema' | 'source'; label: string; provider: string | null; latestValue: string | null; ageSec: number | null; status: string; cadence: { updates24h: number; medianIntervalSec: number | null } | null; allTimeUpdates: number | null; firstUpdateAt: string | null; consumers: { kind: string; asset?: Ref }[]; subject: { asset: Ref; quote: Ref | null } | null; source: Source | null; ema: { sourceLabel: string; assetA: Ref; assetB: Ref } | null; chart: { buckets: string[]; series: { key: string; label: string; values: (number | null)[] }[] } | null }
const STATUS: Record<string, string> = { live: 'Live', stale: 'Stale', retired: 'Retired', static: 'Never updated', fixed: 'Constant' }
const KIND: Record<string, string> = { dia: 'DIA oracle', push: 'Push feed', ema: 'EMA oracle', composite: 'Composite oracle', computed: 'Computed on call', fixed: 'Fixed value', unknown: 'Oracle' }
export const span = (sec: number | null | undefined): string => (sec == null ? '—' : sec < 90 ? `${Math.round(sec)}s` : sec < 5400 ? `${Math.round(sec / 60)}m` : sec < 129_600 ? `${Math.round(sec / 3600)}h` : `${Math.round(sec / 86_400)}d`)
const drawable = (f: Feed): boolean => !!f.chart?.series.some(s => s.values.filter(v => v != null).length > 1)
export function oracleKey(key: string): { title: string; sub: string } {
  const dia = /^dia:0x[0-9a-f]{40}:(.{1,64})$/i.exec(key), ema = /^ema:([a-z0-9]{1,8}):/.exec(key)
  return dia ? { title: `${dia[1]} oracle`, sub: 'DIA price feed on Hydration' } : ema ? { title: 'EMA oracle', sub: 'A trading pair’s moving average on Hydration' } : { title: `Oracle ${shortAddress(key)}`, sub: 'A price feed on Hydration' }
}
async function oracleCard([key = '']: string[], now: Date): Promise<Canvas> {
  const path = `/explorer/oracle/${seg(key)}`; let f = await get<Feed>(`${path}?range=30d`)
  // A feed with nothing in the page's 30 days shows its whole life.
  if (!drawable(f) && f.chart) f = await get<Feed>(`${path}?range=all`)
  // An adapter has no name of its own: it is called after the one token it prices.
  const priced = f.source?.components?.length && f.consumers.length === 1 ? f.consumers[0]!.asset : undefined
  const refs = priced ? [priced] : f.ema ? [f.ema.assetB, f.ema.assetA] : f.subject ? [f.subject.asset, ...(f.subject.quote ? [f.subject.quote] : [])] : [], ts = await tokens(refs, false), { canvas, g } = frame('explorer', now)
  const value = f.latestValue == null ? null : Number(f.latestValue), isUsd = /\/\s*USD$/i.test(f.label), kind = f.kind === 'source' ? f.source?.kind ?? 'unknown' : f.kind
  head(g, { title: priced ? `${priced.symbol} oracle` : f.ema ? `${f.ema.assetB.symbol}/${f.ema.assetA.symbol}` : f.label, sub: `${KIND[kind] ?? 'Oracle'}${f.ema ? `, ${f.ema.sourceLabel}` : f.provider && f.provider !== 'DIA' ? `, ${f.provider}` : ''}`, value: value != null ? (isUsd ? dollars(value) : price(value)) : null, valueNote: STATUS[f.status] ?? null, valueColor: f.status === 'stale' ? T.amberText : T.mid, image: ts.length ? cluster(ts) : null })
  if (drawable(f)) {
    const lines = f.chart!.series.filter(s => s.values.some(v => v != null)), all = lines.flatMap(s => s.values.filter((v): v is number => v != null)), lo0 = Math.min(...all), hi0 = Math.max(...all), pad = Math.max((hi0 - lo0) * .06, Math.abs(hi0) * 1e-4), lo = lo0 - pad, hi = hi0 + pad
    const n = f.chart!.buckets.length, x = PAD, w = WIDE, y = 330, h = 168, X = (i: number) => x + i / Math.max(1, n - 1) * w, Y = (v: number) => y + h - (v - lo) / (hi - lo) * h
    for (const [k, s] of [...lines.entries()].reverse()) {
      g.beginPath(); let pen = false; s.values.forEach((v, i) => { if (v == null) return; if (pen) g.lineTo(X(i), Y(v)); else g.moveTo(X(i), Y(v)); pen = true })
      g.strokeStyle = k ? T.sky : T.accent; g.lineWidth = k ? 3 : 5; g.lineJoin = 'round'; if (k) g.setLineDash([9, 7]); g.stroke(); g.setLineDash([])
    }
    let at = PAD; if (lines.length > 1) lines.forEach((s, k) => { g.fillStyle = k ? T.sky : T.accent; g.fillRect(at, 299, 28, k ? 3 : 5); at += 40; at += text(g, s.label, at, 308, 'body', 25, T.mid) + 36 })
    words(g, `chart since ${day(f.chart!.buckets[0]!)}`, RIGHT, 308, 24, T.low, { align: 'right' })
  } else if (f.source?.components?.length) {
    // An adapter is what it multiplies.
    const cs = f.source.components.slice(0, 3), w = (WIDE - (cs.length - 1) * 64) / cs.length
    cs.forEach((c, i) => { const x = PAD + i * (w + 64); box(g, x, 300, w, 196, 20, T.card, T.line); if (i) text(g, '×', x - 32, 416, 'mono', 48, T.accent, { align: 'center' }); text(g, KIND[c.kind] ?? 'Oracle', x + 28, 348, 'body', 24, T.low); text(g, c.label, x + 28, 398, 'title', 36, T.high, { max: w - 56, minSize: 22 }); text(g, c.value == null ? '—' : price(Number(c.value)), x + 28, 462, 'monoBold', 38, T.high, { max: w - 56, minSize: 22 }) })
  } else say(g, f.status === 'fixed' || kind === 'fixed' ? 'This oracle answers one value, set in its contract' : f.allTimeUpdates === 1 ? 'Written once and not updated since' : 'No history to draw yet')
  stats(g, [...(f.cadence && f.status !== 'static' ? [['Updates 24H', count(f.cadence.updates24h)] as Stat, ['Usual interval', span(f.cadence.medianIntervalSec)] as Stat] : []), ['Read by', f.consumers.length ? `${count(f.consumers.length)} ${f.consumers.length === 1 ? 'place' : 'places'}` : 'nothing'], ...(f.firstUpdateAt ? [['First update', month(f.firstUpdateAt)] as Stat] : [])], { veil: false, y: 556 })
  return canvas
}

const ID = '(0|[1-9]\\d{0,14})', fixed = (path: string, title: string, sub: string, draw: Route['draw']): Route => ({ site: 'explorer', path: new RegExp(`^${path}$`), label: () => ({ title, sub }), draw })
export const assetRoutes: Route[] = [
  fixed('/assets', 'Assets', 'Every token on Hydration: price, volume, liquidity and holders', assetsCard),
  { site: 'explorer', path: /^\/asset\/xc\/([A-Za-z0-9-]{2,32})$/, label: ([s = '']) => ({ title: `Swap into ${s.toUpperCase()}`, sub: 'From Hydration, delivered on its own chain' }), draw: xcCard },
  { site: 'explorer', path: new RegExp(`^/asset/${ID}$`), label: ([id]) => ({ title: `Asset #${id}`, sub: 'Price, liquidity and holders on Hydration' }), draw: assetCard },
  { site: 'explorer', path: new RegExp(`^/holders/${ID}$`), label: ([id]) => ({ title: `Holders of asset #${id}`, sub: 'Who holds it on Hydration, largest first' }), draw: holdersCard },
  { site: 'explorer', path: new RegExp(`^/pool/(0x[0-9a-fA-F]{40}|${ID.slice(1, -1)})$`), label: ([key = '']) => ({ title: `Pool ${key.startsWith('0x') ? shortAddress(key) : `#${key}`}`, sub: 'Reserves, volume and liquidity on Hydration' }), draw: poolCard },
  fixed('/omnipool', 'Omnipool', 'Every asset in one pool, each traded through H2O', omnipoolCard),
  fixed('/liquidity', 'Liquidity', 'Every pool on Hydration, largest first', liquidityCard),
  fixed('/hdx', 'HDX', 'Price, supply and staking', hdxCard),
  fixed('/hollar', 'HOLLAR', 'Hydration’s own dollar: supply, peg and collateral', hollarCard),
  fixed('/juicer', 'Juicer', 'Deposit an asset, earn in it through a PRIME loop', juicerCard),
  fixed('/bil', 'Brazilian Invoice Loans', 'HOLLAR lent on invoices at a fixed rate', bilCard),
  { site: 'explorer', path: /^\/([a-z0-9]{1,16})-bonds$/, label: ([f = '']) => ({ title: `${f.toUpperCase()} Bonds`, sub: `Bought below face, redeemed 1:1 for ${f.toUpperCase()}` }), draw: bondsCard },
  fixed('/oracles', 'Oracles', 'The prices Hydration reads, and how far they sit from the market', oraclesCard),
  { site: 'explorer', path: /^\/oracle\/([!-~]{1,200})$/, label: ([k = '']) => oracleKey(k), draw: oracleCard },
]

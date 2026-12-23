// The pieces the activity and chain cards are put together from: the card's first line, its
// foot, chains, and the line that joins two sides.
import { createCanvas, type Canvas } from '@napi-rs/canvas'
import { frame, measure, pill, text, words, type Card, type G, type Stat } from '../kit/draw.ts'
import { amount } from '../kit/format.ts'
import { picture } from '../kit/icons.ts'
import { drawFace, drawPerson, type Face, type Person } from '../kit/people.ts'
import { F, PAD, T, W, type Font } from '../kit/theme.ts'
import type { Asset, Chain, State } from './activityRows.ts'

/** The frame with what this is on the left ("SWAP via Router") and how it stands on the right. */
export function opening(at: string | Date | null, o: { label: string; color: string; note?: string; state?: State | null }): Card {
  const card = frame('explorer', at), { g } = card, x = PAD + pill(g, o.label, PAD, 112, o.color, o.color === T.neutral ? T.mid : o.color === T.red ? T.redText : o.color) + 18
  const sw = o.state ? measure(g, o.state.word.toUpperCase(), 'monoBold', 24, 1) + 36 : 0
  if (o.state) pill(g, o.state.word, W - PAD - sw, 112, o.state.color, o.state.ink)
  if (o.note) words(g, o.note, x, 143, 28, T.mid, { max: W - PAD - sw - 24 - x })
  return card
}
const label = (g: G, s: string, x: number, y: number) => text(g, s.toUpperCase(), x, y, 'mono', 20, T.low, { track: 1.5 })
/** The card's foot: who, up to three small figures, and the one large figure on the right. */
export function foot(g: G, o: { who?: { person: Person; face: Face; role: string } | null; stats?: readonly Stat[]; /** Its label as it stands: a token keeps its own case. */ big?: { label: string; value: string } | null }): void {
  g.fillStyle = T.line; g.fillRect(PAD, 484, W - 2 * PAD, 2)
  const bw = o.big ? Math.max(measure(g, o.big.value, 'monoBold', 56), measure(g, o.big.label, 'mono', 20, 1.5)) + 40 : 0, end = W - PAD - bw
  if (o.big) { text(g, o.big.label, W - PAD, 528, 'mono', 20, T.low, { track: 1.5, align: 'right' }); text(g, o.big.value, W - PAD, 582, 'monoBold', 56, T.high, { align: 'right' }) }
  const stats = (o.stats ?? []).map(([k, v, c]) => ({ k, v, c, w: Math.max(measure(g, k.toUpperCase(), 'mono', 20, 1.5), measure(g, v, 'monoBold', 32)) }))
  let x = PAD
  if (o.who) {
    // The name gives way to the figures, down to a readable width; then the last figures go.
    const least = 330; while (stats.length && x + least + stats.reduce((s, i) => s + i.w + 44, 0) > end) stats.pop()
    const room = end - x - 58 - stats.reduce((s, i) => s + i.w + 44, 0)
    label(g, o.who.role, x, 528); drawFace(g, o.who.face, x + 22, 567, 22)
    x += Math.max(58 + drawPerson(g, o.who.person, x + 58, 578, 32, Math.min(room, 560)), measure(g, o.who.role.toUpperCase(), 'mono', 20, 1.5)) + 44
  }
  for (const s of stats) { if (x + s.w > end) break; label(g, s.k, x, 528); text(g, s.v, x, 578, 'monoBold', 32, s.c ?? T.high); x += s.w + 44 }
}

// A chain by its folder in the metadata repository; one without artwork is drawn by its first letters.
const CHAINS: Record<string, string> = { Polkadot: 'polkadot/0', AssetHub: 'polkadot/1000', Hydration: 'polkadot/2034', Ethereum: 'ethereum/1', Base: 'ethereum/8453', Solana: 'solana/101', NEAR: 'near/near', Zcash: 'zcash/zec' }
const SIZE = 296
export async function chainIcon(c: Chain): Promise<Canvas> {
  const canvas = createCanvas(SIZE, SIZE), g = canvas.getContext('2d'), at = CHAINS[c.chain] ?? (c.parachainId != null ? `polkadot/${c.parachainId}` : null), base = at && `https://cdn.jsdelivr.net/gh/galacticcouncil/intergalactic-asset-metadata@master/v2/${at}/icon`
  const im = base ? await picture(`${base}.svg`) ?? await picture(`${base}.png`) : null
  g.beginPath(); g.arc(SIZE / 2, SIZE / 2, SIZE / 2, 0, 7); g.clip(); g.fillStyle = im ? T.card : T.xcm; g.fillRect(0, 0, SIZE, SIZE)
  if (im) { const s = SIZE / Math.min(im.width, im.height); g.drawImage(im, (SIZE - im.width * s) / 2, (SIZE - im.height * s) / 2, im.width * s, im.height * s) } else {
    g.font = `100px ${F.title}`; g.fillStyle = T.card; g.textAlign = 'center'; g.fillText(/^[A-Z]/.test(c.chain) && c.chain !== 'Unknown chain' && c.chain !== 'Another chain' ? c.chain.slice(0, 2) : '?', SIZE / 2, SIZE / 2 + 34)
  }
  return canvas
}

/** An arrow from x1 to x2; a dashed one is what has not happened (yet). */
export function arrow(g: G, x1: number, x2: number, y: number, color: string, o: { dashed?: boolean; head?: boolean } = {}): void {
  g.strokeStyle = color; g.lineWidth = 5; g.lineCap = 'round'; g.lineJoin = 'round'
  g.setLineDash(o.dashed ? [2, 14] : []); g.beginPath(); g.moveTo(x1, y); g.lineTo(x2 - (o.dashed ? 14 : 2), y); g.stroke(); g.setLineDash([])
  if (o.head !== false) { g.beginPath(); g.moveTo(x2 - 18, y - 16); g.lineTo(x2, y); g.lineTo(x2 - 18, y + 16); g.stroke() }
  g.lineCap = 'butt'
}
export const sum = (raw: string | null | undefined, a: Asset): string => amount(raw, a.decimals)

export interface Run { s: string; font: Font; size: number; color: string }
/** How much several pieces of text must shrink to stand on one line of `max` px, and how wide they are then. */
export function runFit(g: G, parts: readonly Run[], max: number, gap = 12): { k: number; w: number } {
  let k = 1; const width = () => parts.reduce((w, p) => w + measure(g, p.s, p.font, p.size * k) + gap * k, -gap * k)
  while (k > .5 && width() > max) k -= .04
  return { k, w: Math.min(width(), max) }
}
/** Several pieces of text on one line; what still does not fit is cut. */
export function run(g: G, parts: readonly Run[], x: number, y: number, max: number, gap = 12): number {
  const { k, w } = runFit(g, parts, max, gap); let at = x
  for (const p of parts) at += text(g, p.s, at, y, p.font, p.size * k, p.color, { max: Math.max(20, x + w - at + 1) }) + gap * k
  return w
}
/** A row of figures in small type with their labels above, from `x`. */
export function line(g: G, items: readonly Stat[], x: number, y: number, gap = 48): void {
  for (const [k, v, c] of items) { label(g, k, x, y); text(g, v, x, y + 40, 'monoBold', 34, c ?? T.high); x += Math.max(measure(g, k.toUpperCase(), 'mono', 20, 1.5), measure(g, v, 'monoBold', 34)) + gap }
}
/** How far along, with `inside` in the middle; an order without an end has an even ring. */
export function ring(g: G, cx: number, cy: number, r: number, share: number | null, inside: string, color: string): void {
  g.lineWidth = 24; g.strokeStyle = share == null ? `${color}55` : T.line; g.beginPath(); g.arc(cx, cy, r, 0, 7); g.stroke()
  if (share != null && share > 0) { g.strokeStyle = color; g.lineCap = 'round'; g.beginPath(); g.arc(cx, cy, r, -Math.PI / 2, -Math.PI / 2 + Math.min(share, 1) * Math.PI * 2 - (share >= 1 ? 0 : .001)); g.stroke(); g.lineCap = 'butt' }
  let size = 54; while (size > 28 && measure(g, inside, 'monoBold', size) > r * 1.6) size -= 2
  text(g, inside, cx, cy + size * .35, 'monoBold', size, T.high, { align: 'center', max: r * 1.6 })
}

/** A pallet's colour: the explorer's call labels', with one more for each family they leave plain. */
export function palletColor(name: string): string {
  const p = name.split('.')[0]!.toLowerCase()
  if (/^(omnipool|omnipoolliquiditymining|omnipoolwarehouselm)$/.test(p)) return T.accent
  if (/^(tokens|balances|currencies|multitransactionpayment|assetregistry)$/.test(p)) return T.sky
  if (/^(xtokens|polkadotxcm|xcmpqueue|messagequeue|cumulusxcm|parachainsystem)$/.test(p)) return T.xcm
  if (/staking|collator|session/.test(p)) return T.stake
  if (/^(router|routeexecutor|dca|otc|broadcast|xyk|lbp|amm)$/.test(p)) return T.amberText
  if (/^(stableswap|stableswaplm|liquidation|hsm)$/.test(p)) return T.liquidity
  if (/^(evm|ethereum|evmaccounts|dispatcher)$/.test(p)) return T.lavender
  if (/^(ice|intent|lazyexecutor)$/.test(p)) return T.intent
  if (/voting|referenda|democracy|council|committee|treasury|preimage/.test(p)) return T.vote
  if (/oracle/.test(p)) return T.amber
  return T.neutral
}
/** A small round token beside text. */
export const token = (g: G, im: Canvas, cx: number, cy: number, r: number): void => { g.drawImage(im, cx - r, cy - r, r * 2, r * 2) }

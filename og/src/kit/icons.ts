// Token, chain and avatar pictures, read once and kept. The hosts are the ones the explorer's
// own CSP lets a page load images from; nothing else is ever fetched.
import { createCanvas, loadImage, type Canvas, type Image } from '@napi-rs/canvas'
import { readFile } from 'node:fs/promises'
import { API } from '../upstream.ts'
import { F, T } from './theme.ts'

const HOSTS = new Set(['cdn.jsdelivr.net', 'raw.githubusercontent.com', 'cdn.discordapp.com'])
const TOKENS = 'https://cdn.jsdelivr.net/gh/galacticcouncil/intergalactic-asset-metadata@master/v2/polkadot/2034/assets'
const MAX_BYTES = 1_000_000, KEEP = 600, MISS_MS = 10 * 60_000
const kept = new Map<string, { at: number; image: Promise<Image | null> }>()

// The site's own pictures: a tag icon the explorer ships (a copy lives in tag-icons/), and a
// profile picture, which the api serves under the path the page asks for it.
const TAG_ICON_RE = /^\/tag-icons\/([a-z0-9-]+\.jpg)$/, AVATAR_RE = /^\/api(\/explorer\/profile-avatar\/0x[0-9a-f]{64}(?:\?v=\d+)?)$/

async function read(url: string): Promise<Image | null> {
  const shipped = TAG_ICON_RE.exec(url)?.[1]; if (shipped) return loadImage(await readFile(new URL(`./tag-icons/${shipped}`, import.meta.url)))
  const avatar = AVATAR_RE.exec(url)?.[1], u = new URL(avatar ? API + avatar : url)
  if (!avatar && (u.protocol !== 'https:' || !HOSTS.has(u.hostname))) return null
  // The api names Discord's emoji at the 32 px of a table row.
  if (u.hostname === 'cdn.discordapp.com') u.searchParams.set('size', '256')
  const res = await fetch(u, { signal: AbortSignal.timeout(2_000), redirect: 'error' })
  if (!res.ok || Number(res.headers.get('content-length') ?? 0) > MAX_BYTES) { await res.body?.cancel(); return null }
  const bytes = Buffer.from(await res.arrayBuffer())
  return bytes.length > MAX_BYTES ? null : loadImage(bytes)
}
/** A picture from an allowed host, or null: a card is drawn without it. */
export function picture(url: string | null | undefined): Promise<Image | null> {
  if (!url) return Promise.resolve(null)
  const have = kept.get(url); if (have) return have.image
  const image = read(url).catch(() => null)
  kept.set(url, { at: Date.now(), image })
  // A miss is asked again later; the oldest pictures make room.
  void image.then(i => { if (!i) setTimeout(() => kept.delete(url), MISS_MS).unref() })
  if (kept.size > KEEP) kept.delete(kept.keys().next().value!)
  return image
}
/** A token's icon by the api's `iconAssetId`, SVG first, as the explorer asks for it. */
export const tokenIcon = async (id: number | null | undefined): Promise<Image | null> =>
  (id == null ? null : await picture(`${TOKENS}/${id}/icon.svg`) ?? await picture(`${TOKENS}/${id}/icon.png`))

export interface IconAsset { assetId: number; iconAssetId?: number | null; iconAssetIds?: number[] | null; symbol: string; parachainId?: number | null; origin?: { ecosystem: string; chainId: string; assetId: string | null } | null }
const METADATA = 'https://cdn.jsdelivr.net/gh/galacticcouncil/intergalactic-asset-metadata@master/v2'
// Hollar-wrapped tokens are half HOLLAR, half what they wrap (explorer-ui's COMPOSITE_ICONS).
const HALVES: Record<number, [number, number]> = { 1110: [222, 22], 1111: [222, 10], 1112: [222, 1112], 1113: [222, 1000625], 4444: [222, 44] }
const LETTER_GROUNDS = [T.accent, T.sky, T.greenText, T.lavender, T.trade, T.liquidity, T.neutral]
const SIZE = 296
/** A token's round picture by the explorer's own rules (its origin's artwork, a wrapper's two halves, a pool share's members, the chain's badge); letters when it has none. */
export async function assetIcon(a: IconAsset, badge = true): Promise<Canvas> {
  const c = createCanvas(SIZE, SIZE), g = c.getContext('2d'), id = a.iconAssetId ?? a.assetId
  const disc = (im: Image | null, x: number, y: number, d: number, half?: 0 | 1) => {
    g.save(); g.beginPath(); g.arc(x + d / 2, y + d / 2, d / 2, 0, 7); g.clip()
    if (half != null) { g.beginPath(); g.rect(x + half * d / 2, y, d / 2, d); g.clip() }
    if (im) { const s = d / Math.min(im.width, im.height); g.drawImage(im, x + (d - im.width * s) / 2, y + (d - im.height * s) / 2, im.width * s, im.height * s) } else {
      let h = 0; for (const ch of a.symbol) h += ch.codePointAt(0)!
      g.fillStyle = LETTER_GROUNDS[h % LETTER_GROUNDS.length]!; g.fillRect(x, y, d, d)
      if (half == null) {
        const s = [...new Intl.Segmenter('en').segment(a.symbol.replace(/^#/, ''))].slice(0, 3).map(p => p.segment).join('')
        g.font = `${d * .3}px ${F.monoBold}, ${F.emoji}`; g.fillStyle = T.card; g.textAlign = 'center'; g.textBaseline = 'alphabetic'; g.fillText(s, x + d / 2, y + d * .605)
      }
    }
    g.restore()
  }
  const members = a.iconAssetIds && a.iconAssetIds.length > 1 ? a.iconAssetIds.slice(0, 3) : null, halves = HALVES[id] ?? HALVES[a.assetId]
  if (members) {
    const d = members.length === 3 ? SIZE * .56 : SIZE * .66, end = SIZE - d
    const at = members.length === 3 ? [[end / 2, 0], [0, end], [end, end]] : [[0, 0], [end, end]]
    for (const [i, im] of (await Promise.all(members.map(tokenIcon))).entries()) disc(im, at[i]![0]!, at[i]![1]!, d)
  } else if (halves) for (const [i, im] of (await Promise.all(halves.map(tokenIcon))).entries()) disc(im, 0, 0, SIZE, i as 0 | 1)
  else {
    const o = a.origin, key = o && o.ecosystem !== 'polkadot' && o.assetId ? `${METADATA}/${o.ecosystem}/${o.chainId}/assets/${o.ecosystem === 'ethereum' ? o.assetId.toLowerCase() : o.assetId}` : null
    disc((key ? await picture(`${key}/icon.svg`) ?? await picture(`${key}/icon.png`) : null) ?? (id >= 0 ? await tokenIcon(id) : null), 0, 0, SIZE)
  }
  const chain = a.origin ?? (a.parachainId != null ? { ecosystem: 'polkadot', chainId: String(a.parachainId) } : null)
  const mark = badge && chain ? await picture(`${METADATA}/${chain.ecosystem}/${chain.chainId}/icon.svg`) : null
  if (mark) { const d = SIZE * .36, at = SIZE - d - 8; g.beginPath(); g.arc(at + d / 2, at + d / 2, d / 2 + 8, 0, 7); g.fillStyle = T.bg; g.fill(); disc(mark, at, at, d) }
  return c
}

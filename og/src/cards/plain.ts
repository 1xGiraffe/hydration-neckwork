import type { Canvas } from '@napi-rs/canvas'
import { frame, text, wrap } from '../kit/draw.ts'
import { PAD, T, W } from '../kit/theme.ts'

/** The page in words: drawn when its data is late or could not be read. */
export function labelCard(host: 'explorer' | 'preis', { title, sub }: { title: string; sub?: string }): Canvas {
  const { canvas, g } = frame(host), lines = wrap(g, title, 'title', 92, W - 2 * PAD, 3), y = 372 - (lines.length - 1) * 52
  lines.forEach((l, i) => text(g, l, PAD, y + i * 104, 'title', 92, T.high))
  if (sub) wrap(g, sub, 'body', 34, W - 2 * PAD, 2).forEach((l, i) => text(g, l, PAD + 2, y + lines.length * 104 - 34 + i * 46, 'body', 34, T.mid))
  return canvas
}
/** The site's own card, for an address that names no page. */
export const siteCard = (host: 'explorer' | 'preis'): Canvas => (host === 'preis'
  ? labelCard(host, { title: 'Price charts', sub: 'Every Hydration trading pair, indexed from the chain' })
  : labelCard(host, { title: 'Explore Hydration', sub: 'Accounts, assets, pools, governance and cross-chain activity' }))

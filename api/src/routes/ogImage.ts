// The address of a page's link-preview picture (og/, served by both UIs' nginx as
// /og/<page path>.png). Facebook and others keep a picture for as long as its address
// stays the same, so the address carries a version that moves when the picture should;
// the picture under one address is then cached for a month.
import { createHash } from 'node:crypto'

/** Raised when the cards' design changes, so every page's picture is drawn and fetched anew. */
export const OG_DESIGN = 2

/**
 * When a page's picture changes:
 * - `day`: the default, for figures that move;
 * - `hour`: price charts, a transfer under way, a row too fresh to be final;
 * - `fixed`: a finished row or an old block, which never changes;
 * - `text`: a forum page, daily and whenever its title, status or excerpt does.
 */
export type OgCadence = 'day' | 'hour' | 'fixed' | 'text'

export function ogVersion(cadence: OgCadence, now: Date, text = ''): string {
  const iso = now.toISOString(), day = iso.slice(0, 10).replaceAll('-', '')
  const when = cadence === 'fixed' ? 'f' : cadence === 'hour' ? `${day}${iso.slice(11, 13)}`
    : cadence === 'text' ? `${day}-${createHash('sha256').update(text).digest('hex').slice(0, 8)}` : day
  return `${OG_DESIGN}.${when}`
}

/** `/` is `/og/index.png`. The path is a page's own, already free of a trailing slash. */
export function ogImagePath(path: string, version: string): string {
  const p = path === '/' ? '/index' : path.split('/').map(s => encodeURIComponent(s).replace(/%40/g, '@')).join('/')
  return `/og${p}.png?v=${version}`
}

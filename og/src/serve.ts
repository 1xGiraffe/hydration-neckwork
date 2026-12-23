import type { Canvas } from '@napi-rs/canvas'
import { labelCard, siteCard } from './cards/plain.ts'
import { unfinished } from './kit/draw.ts'
import { routeFor, type Route } from './routes.ts'
import type { Store } from './store.ts'
import { NotFound } from './upstream.ts'

export const DAY_MS = 86_400_000
const KEEP_MS = 30 * DAY_MS
// A preview fetcher gives up within a few seconds; the card in words goes out before that.
const WAIT_MS = 2_500
// The version a page's head puts in the picture's address (api/src/routes/ogImage.ts).
const VERSION_RE = /^\d{1,3}\.[0-9a-z-]{1,32}$/
const PATH_RE = /^\/[A-Za-z0-9._~:@,;=+!*()/-]{0,300}$/

export interface Answer { png: Buffer; maxAge: number; immutable: boolean; kind: 'stored' | 'drawn' | 'late' | 'site' }
export interface Options { store: Store; waitMs?: number; find?: typeof routeFor; concurrency?: number }

interface Drawn { png: Buffer; whole: boolean }

export function cards({ store, waitMs = WAIT_MS, find = routeFor, concurrency = 4 }: Options) {
  const drawing = new Map<string, Promise<Drawn>>(), queue: (() => void)[] = []; let running = 0
  // Encoding runs off the event loop; a few at a time keeps memory and CPU level.
  async function encode(canvas: Canvas): Promise<Buffer> {
    if (running >= concurrency) await new Promise<void>(go => queue.push(go))
    running++
    try { return await canvas.encode('png') } finally { running--; queue.shift()?.() }
  }
  const short = async (canvas: Canvas, kind: 'late' | 'site'): Promise<Answer> => ({ png: await encode(canvas), maxAge: 300, immutable: false, kind })
  function draw(key: string, route: Route, params: string[]): Promise<Drawn> {
    let p = drawing.get(key)
    if (!p) {
      p = (async () => { const canvas = await route.draw(params, new Date()), whole = !unfinished.has(canvas), png = await encode(canvas); if (whole) await store.write(key, png); return { png, whole } })()
      drawing.set(key, p); void p.catch(() => {}).then(() => drawing.delete(key))
    }
    return p
  }
  /** The picture of one page. Always answers with a card: at worst the site's own. */
  return async function card(host: 'explorer' | 'preis', path: string, version: string | null): Promise<Answer> {
    const found = PATH_RE.test(path) ? find(host, path) : null
    if (!found) return short(siteCard(host), 'site')
    const { route, params } = found, versioned = !!version && VERSION_RE.test(version), keepMs = route.keepMs ?? KEEP_MS, key = `${host}${path}|${versioned ? version : ''}`
    const full = (png: Buffer, kind: 'stored' | 'drawn'): Answer => ({ png, kind, maxAge: Math.round((versioned ? keepMs : 300_000) / 1000), immutable: versioned && keepMs === KEEP_MS })
    const have = await store.read(key, versioned ? keepMs : 300_000); if (have) return full(have, 'stored')
    let timer: NodeJS.Timeout | undefined
    try {
      // Late work goes on and is stored, so the next reader gets the full card.
      const drawn = await Promise.race([draw(key, route, params), new Promise<null>(r => { timer = setTimeout(() => r(null), waitMs) })])
      if (!drawn) return short(labelCard(host, route.label(params)), 'late')
      return drawn.whole ? full(drawn.png, 'drawn') : { png: drawn.png, maxAge: 300, immutable: false, kind: 'late' }
    } catch (e) {
      if (e instanceof NotFound) return short(siteCard(host), 'site')
      console.error(`[og] ${host}${path}:`, e instanceof Error ? e.message : e)
      return short(labelCard(host, route.label(params)), 'late')
    } finally { clearTimeout(timer) }
  }
}

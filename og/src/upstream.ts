// The explorer api, read the way a page reads it, so a card's figures are the page's.
export const API = (process.env.EXPLORER_API_URL ?? 'http://hydration-neckwork-api:3000').replace(/\/+$/, '')
const TIMEOUT_MS = 20_000, KEEP_MS = 60_000, KEEP = 60

export class NotFound extends Error {}
const kept = new Map<string, { at: number; body: Promise<unknown> }>()

/** One api answer as JSON. A 400 or 404 is NotFound: the page names nothing. */
export function get<R>(path: string): Promise<R> {
  const have = kept.get(path); if (have && Date.now() - have.at < KEEP_MS) return have.body as Promise<R>
  const body = (async () => {
    const res = await fetch(API + path, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: 'application/json' } })
    if (res.status === 404 || res.status === 400) { await res.body?.cancel(); throw new NotFound(path) }
    if (!res.ok) { await res.body?.cancel(); throw new Error(`${path} answered ${res.status}`) }
    return res.json() as Promise<unknown>
  })()
  kept.delete(path); kept.set(path, { at: Date.now(), body })
  body.catch(() => { if (kept.get(path)?.body === body) kept.delete(path) })
  if (kept.size > KEEP) kept.delete(kept.keys().next().value!)
  return body as Promise<R>
}
export const seg = encodeURIComponent
/** The answer if it comes within `ms`, else null: for a figure the card can do without. */
export function within<R>(answer: Promise<R>, ms: number): Promise<R | null> {
  let timer: NodeJS.Timeout | undefined
  return Promise.race([answer, new Promise<null>(r => { timer = setTimeout(() => r(null), ms) })]).finally(() => clearTimeout(timer))
}

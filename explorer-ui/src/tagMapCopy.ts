import { getSession, onAccountLeft } from './session'
import type { TagMapResponse } from './types'

// The signed-in account's last tag map, kept in this browser. The map of a large list
// weighs hundreds of kilobytes, is read on every page load and rarely changes, so the
// read names the copy it holds and the api answers 304 while that is still the map.
//
// The copy is never shown unconfirmed: only a 304 to this very read hands it out, so a
// tag renamed or removed elsewhere cannot appear under its old name. It belongs to one
// account, is dropped when that account leaves (sign-out, another account, a 401), and
// is written only while the session that read it is still the current one. The read
// bypasses the browser's own HTTP cache, which would keep a second copy out of reach.
//
// Storage that is missing, full or blocked leaves the plain full read.
const CACHE = 'tag-map'
const KEY = '/user-tag-map'

interface Copy { etag: string; body: () => Promise<TagMapResponse> }

async function heldCopy(accountId: string): Promise<Copy | null> {
  try {
    const kept = await (await caches.open(CACHE)).match(KEY)
    const etag = kept?.headers.get('etag')
    return kept && etag && kept.headers.get('x-account') === accountId ? { etag, body: () => kept.json() as Promise<TagMapResponse> } : null
  } catch { return null }
}

/** Drops the copy, whoever's it is. */
export async function dropTagMapCopy(): Promise<void> {
  try { await caches.delete(CACHE) } catch { /* no storage, so no copy */ }
}
onAccountLeft(() => { void dropTagMapCopy() })

async function keepCopy(token: string, accountId: string, etag: string, text: string): Promise<void> {
  const current = () => getSession()?.token === token
  if (!current()) return
  try {
    await (await caches.open(CACHE)).put(KEY, new Response(text, { headers: { etag, 'x-account': accountId } }))
  } catch { return void dropTagMapCopy() }
  // Signed out while it was being written: the drop may have run before the write.
  if (!current()) await dropTagMapCopy()
}

/** Reads the tag map through `request`, which sends the given headers and answers 200 or, to an If-None-Match, 304. */
export async function readTagMap(request: (headers: Record<string, string>) => Promise<Response>): Promise<TagMapResponse> {
  const session = getSession()
  const held = session && await heldCopy(session.accountId)
  let response = await request(held ? { 'if-none-match': held.etag } : {})
  if (held && response.status === 304) {
    try { return await held.body() } catch { response = await request({}) }
  }
  const text = await response.text()
  const map = JSON.parse(text) as TagMapResponse
  const etag = response.headers.get('etag')
  if (session && etag) void keepCopy(session.token, session.accountId, etag, text)
  return map
}

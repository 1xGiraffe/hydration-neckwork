import { useSyncExternalStore } from 'react'
import { useTagMapVersion, userTagById } from './userTags'
import type { Hit } from './searchMix'
import type { SearchResult } from './types'

// The items last opened from the search, newest first, offered again when the search
// bar is entered empty. What a reader looks up is their own business: the list stays
// in this browser's localStorage and is never sent anywhere.

export const RECENT_SEARCHES_KEY = 'explorer-recent-searches:v1'
export const RECENT_SEARCHES_MAX = 8

// One of the viewer's own tags is kept by its ids alone and read from the tag map when
// shown, so its private name is never written here and nothing of it shows signed out.
interface OwnTagRef { type: 'user-tag'; listId: string; tagId: string }
type Entry = SearchResult | OwnTagRef

const TYPES: ReadonlySet<string> = new Set<SearchResult['type']>([
  'block', 'extrinsic', 'address', 'asset', 'tag', 'referendum', 'pool', 'xcDestination', 'intent', 'discussion', 'spend', 'crosschain',
])
// These carry a name or a pair in `desc`; everywhere else it is a state that moves on.
const LASTING_DESC: ReadonlySet<string> = new Set<SearchResult['type']>(['asset', 'xcDestination', 'intent', 'crosschain'])

const text = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 && v.length <= 512 ? v : undefined)

// What names and draws an item, without what changes after it was opened (a TVL, a
// status, a comment count). Also the check on what was read back; null = not an entry.
function lasting(hit: unknown): Entry | null {
  if (!hit || typeof hit !== 'object') return null
  const h = hit as Partial<Record<keyof SearchResult | 'listId' | 'tagId', unknown>>
  const type = text(h.type)
  if (type === 'user-tag') {
    const listId = text(h.listId), tagId = text(h.tagId)
    return listId && tagId ? { type, listId, tagId } : null
  }
  const value = text(h.value)
  if (!type || !TYPES.has(type) || !value) return null
  const asset = h.asset as SearchResult['asset'] | null
  const identity = h.identity as SearchResult['identity']
  const entry: SearchResult = {
    type: type as SearchResult['type'], value,
    label: text(h.label), desc: LASTING_DESC.has(type) ? text(h.desc) : undefined,
    emoji: text(h.emoji), emojiName: text(h.emojiName), emojiUrl: text(h.emojiUrl), icon: text(h.icon), color: text(h.color),
    asset: asset && typeof asset === 'object' && Number.isInteger(asset.assetId) && text(asset.symbol) ? asset : undefined,
    identity: identity && typeof identity === 'object' && text(identity.display) ? identity : undefined,
    pallet: h.pallet === 'opengov' || h.pallet === 'democracy' ? h.pallet : undefined,
    index: Number.isInteger(h.index) ? h.index as number : undefined,
    poolKind: text(h.poolKind) as SearchResult['poolKind'],
  }
  // Drops the fields this kind of item does not have.
  return JSON.parse(JSON.stringify(entry)) as SearchResult
}

/** What makes two hits the same item, whichever text found them. */
export function hitKey(h: Hit | Entry): string {
  return h.type === 'user-tag' ? `user-tag:${h.listId}:${h.tagId}` : `${h.type}:${h.value}`
}

function parse(raw: string | null): Entry[] {
  try {
    const v = raw ? JSON.parse(raw) as unknown : []
    return Array.isArray(v) ? v.map(lasting).filter(e => e !== null).slice(0, RECENT_SEARCHES_MAX) : []
  } catch { return [] }
}
function readStored(): string | null {
  try { return localStorage.getItem(RECENT_SEARCHES_KEY) } catch { return null }
}

let entries: Entry[] = parse(readStored())
const listeners = new Set<() => void>()

function write(next: Entry[]): void {
  entries = next
  try {
    if (next.length) localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(next))
    else localStorage.removeItem(RECENT_SEARCHES_KEY)
  } catch { /* private window: kept for this tab only */ }
  listeners.forEach(l => l())
}

/** Puts an opened item on top; one already listed moves up. */
export function rememberSearch(hit: Hit): void {
  const entry = lasting(hit)
  if (!entry) return
  const key = hitKey(entry)
  write([entry, ...entries.filter(e => hitKey(e) !== key)].slice(0, RECENT_SEARCHES_MAX))
}
export function forgetSearch(key: string): void { write(entries.filter(e => hitKey(e) !== key)) }
export function forgetAllSearches(): void { write([]) }

// The list as it can be shown now: the viewer's own tags only while their map holds them.
function shown(list: readonly Entry[]): Hit[] {
  return list.flatMap((e): Hit[] => {
    if (e.type !== 'user-tag') return [e]
    const tag = userTagById(e.listId, e.tagId)
    return tag ? [{ type: 'user-tag', rank: 0, ...tag }] : []
  })
}
export function recentSearches(): Hit[] { return shown(entries) }

export function useRecentSearches(): Hit[] {
  useTagMapVersion()
  return shown(useSyncExternalStore(
    cb => {
      listeners.add(cb)
      // Another tab of the explorer changed the list; key is null when all storage was cleared.
      const onStorage = (e: StorageEvent) => {
        if (e.key !== RECENT_SEARCHES_KEY && e.key !== null) return
        entries = parse(readStored())
        listeners.forEach(l => l())
      }
      window.addEventListener('storage', onStorage)
      return () => { listeners.delete(cb); window.removeEventListener('storage', onStorage) }
    },
    () => entries,
    () => entries,
  ))
}

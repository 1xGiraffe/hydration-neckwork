import type { SearchResult } from './types'
import { RANK } from './searchNames'
import { allAssociations, type UserTagSearchHit } from './userTags'

// A viewer's own list tag, resolved client-side (see userTags.searchUserTags)
// rather than through the shared, anonymous /explorer/search — that endpoint is
// cached across every viewer and cannot know a private tag's name. Carries its
// own `type` so it merges into the same rendered list as a server SearchResult
// without pretending to be one.
export type UserTagHit = { type: 'user-tag' } & UserTagSearchHit
export type Hit = SearchResult | UserTagHit

// A tag the viewer named, or follows, is more likely meant than a stranger's equally
// good match: worth a step, but less than the lead of an exact name.
const OWN_TAG_LEAD = 5
// So one kind cannot fill the list: each further five of a kind stand back a little
// behind the other kinds, and so does a name already shown this often.
const KIND_RUN = 5
const KIND_RUN_STEP = 8
const SAME_NAME = 3
const SAME_NAME_STEP = 10
const MAX_HITS = 40

const nameOf = (hit: Hit): string =>
  (hit.type === 'user-tag' ? hit.name : hit.type === 'address' ? hit.identity?.display ?? '' : hit.label ?? '').toLowerCase()

/** The viewer's own tags and the server's hits as one list, best first. */
export function mixSearchHits(ownTags: UserTagSearchHit[], server: SearchResult[]): Hit[] {
  const rankOf = (hit: Hit): number => (hit.type === 'user-tag' ? hit.rank - OWN_TAG_LEAD : hit.rank ?? RANK.other)
  const matched = server.some(hit => rankOf(hit) < RANK.inside)
  const hits: Hit[] = [
    // A guess at a typing error stands only where nothing matched as written.
    ...ownTags.filter(tag => !matched || tag.rank < RANK.typo).map(tag => ({ type: 'user-tag' as const, ...tag })),
    ...server,
  ]
  const kinds = new Map<string, number>(), names = new Map<string, number>()
  const count = (map: Map<string, number>, key: string): number => {
    const n = map.get(key) ?? 0
    map.set(key, n + 1)
    return n
  }
  const placed = hits
    .map(hit => ({ hit, rank: rankOf(hit) }))
    .sort((a, b) => a.rank - b.rank)
    .map(({ hit, rank }) => {
      // What the text names outright (a height, an address) never stands back.
      if (rank <= RANK.lookup) return { hit, rank }
      const name = nameOf(hit)
      if (name && count(names, `${hit.type}:${name}`) >= SAME_NAME) return { hit, rank: rank + SAME_NAME_STEP }
      return { hit, rank: rank + Math.floor(count(kinds, hit.type) / KIND_RUN) * KIND_RUN_STEP }
    })
    .sort((a, b) => a.rank - b.rank)
    .map(({ hit }) => hit)
  // An account whose own tag stands above it is found through that tag already.
  const shownTags = new Set<string>()
  return placed.filter(hit => {
    if (hit.type === 'user-tag') { shownTags.add(hit.tagId); return true }
    if (hit.type !== 'address' || (hit.rank ?? 0) <= RANK.lookup) return true
    return !allAssociations({ accountId: hit.value, tag: null }).some(tag => shownTags.has(tag.id))
  }).slice(0, MAX_HITS)
}

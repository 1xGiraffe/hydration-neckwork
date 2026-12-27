import type { SearchResult } from './explorerService.ts'
import { RANK, nameRank } from './searchNames.ts'

// Between two names that match equally well, the kind a reader more likely means.
// Small beside the steps of RANK, so a better match of any kind stays ahead.
const KIND_STEP: Partial<Record<SearchResult['type'], number>> = {
  asset: 0, tag: 1, pool: 2, xcDestination: 2, address: 2, referendum: 4, discussion: 5,
}
const UNVERIFIED_STEP = 1

const better = (a: number | null, b: number | null): number | null => (a == null ? b : b == null ? a : Math.min(a, b))

function matchRank(hit: SearchResult, query: string, isSymbol: boolean): number {
  const label = hit.label ? nameRank(hit.label, query) : null
  switch (hit.type) {
    case 'asset': {
      // aDOT, vDOT and GDOT are DOT in another form, so for a text that is a symbol
      // itself they come next. The descriptive name follows the symbol.
      const end = isSymbol && hit.label?.toLowerCase().endsWith(query.toLowerCase()) ? RANK.exactFolded + 2 : null
      const name = hit.desc ? nameRank(hit.desc, query) : null
      return better(better(label, end), name == null ? null : name + 3) ?? RANK.inside
    }
    case 'xcDestination':
      return better(label, nameRank(hit.asset?.name ?? '', query)) ?? RANK.inside
    case 'pool':
      // In TVL order whatever part of the name matched: a reader typing "DOT" means
      // the big pool. Only a full name goes first.
      return label != null && label <= RANK.exactFolded ? label : RANK.word
    case 'address': {
      const name = hit.identity?.display ? nameRank(hit.identity.display, query) : null
      if (name != null) return name + (hit.identity!.verified ? 0 : UNVERIFIED_STEP)
      // By its avatar's name or the last characters of its address.
      const said = query.toLowerCase().split(/\s+/)
      const code = said.find(w => w.length >= 3 && hit.label?.toLowerCase().endsWith(w))
      if (said.length > 1 && code) return RANK.exact
      return code && hit.label!.endsWith(query) ? RANK.inside + 2 : RANK.other
    }
    default: return label ?? RANK.other
  }
}

/** Best first across every kind; hits of one rank keep the order they were found in. */
export function rankSearchHits(query: string, hits: SearchResult[]): SearchResult[] {
  const isSymbol = hits.some(hit => hit.type === 'asset' && hit.label && nameRank(hit.label, query) === RANK.exact)
  return hits
    .map(hit => ({ ...hit, rank: hit.rank ?? matchRank(hit, query, isSymbol) + (KIND_STEP[hit.type] ?? 0) }))
    .sort((a, b) => a.rank - b.rank)
}

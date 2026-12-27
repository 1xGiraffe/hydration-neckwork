// How well a name answers a search, on one scale for every kind of thing the
// explorer finds. Lower is better. explorer-ui/src/searchNames.ts is a copy of
// this file: the browser ranks the viewer's own tags with it, whose names the
// server's shared search never sees (explorer-ui/tests/search-names.test.ts
// holds the two together).

export const RANK = {
  /** The text IS the thing: a height, a hash, an address, an index. */
  lookup: -10,
  exact: 0,
  /** The same name but for punctuation, accents or an emoji. */
  exactFolded: 2,
  /** Starts with the text, and a word ends there. */
  prefixWord: 8,
  prefix: 10,
  /** The text starts a later word. */
  word: 14,
  /** Every word of the text starts some word of the name, in any order. */
  words: 16,
  /** Equal or starting alike once the spaces are left out. */
  joined: 18,
  inside: 24,
  /** Plus the number of letters that differ. */
  typo: 32,
  /** Found by something other than its name. */
  other: 40,
} as const

const folded = new Map<string, string>()
const FOLDED_MAX = 50_000

/** Case, accents, punctuation and emoji removed; words separated by one space. */
export function foldName(text: string): string {
  const hit = folded.get(text)
  if (hit !== undefined) return hit
  const out = text.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  if (folded.size >= FOLDED_MAX) folded.clear()
  folded.set(text, out)
  return out
}

/** The rank of `name` for `query`, or null when it does not match. */
export function nameRank(name: string, query: string): number | null {
  const plainName = name.normalize('NFKC').trim().toLowerCase(), plainQuery = query.normalize('NFKC').trim().toLowerCase()
  if (!plainName || !plainQuery) return null
  if (plainName === plainQuery) return RANK.exact
  const n = foldName(name), q = foldName(query)
  if (!q || !n) return plainName.includes(plainQuery) ? RANK.inside : null
  if (n === q) return RANK.exactFolded
  if (n.startsWith(q)) return n[q.length] === ' ' ? RANK.prefixWord : RANK.prefix
  if (n.includes(` ${q}`)) return RANK.word
  const nameWords = n.split(' '), queryWords = q.split(' ')
  if (queryWords.length > 1 && queryWords.every(w => nameWords.some(x => x.startsWith(w)))) return RANK.words
  const joined = q.replaceAll(' ', '')
  if (joined.length >= 4 && n.replaceAll(' ', '').startsWith(joined)) return RANK.joined
  return n.includes(q) ? RANK.inside : null
}

// Letters that must change to turn `a` into `b`: one replaced, added, left out or
// swapped with its neighbour counts one. Gives up above `max`.
function edits(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1
  let before: number[] = [], last = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(last[j] + 1, row[j - 1] + 1, last[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j], before[j - 2] + 1)
    }
    before = last
    last = row
  }
  return last[b.length]
}

/** Shorter words than this must be spelled right, and so must every number. */
const TYPO_MIN_WORD = 4

/**
 * The rank of `name` for a `query` with a typing error, or null. Every word of the
 * query must be found; one letter may be wrong in a word of up to seven, two in a
 * longer one. For use when nothing matched as written.
 */
export function typoRank(name: string, query: string): number | null {
  const nameWords = foldName(name).split(' '), queryWords = foldName(query).split(' ')
  let total = 0
  for (const w of queryWords) {
    const max = w.length < TYPO_MIN_WORD || /\p{N}/u.test(w) ? 0 : w.length < 8 ? 1 : 2
    let best = max + 1
    for (const x of nameWords) {
      if (x.startsWith(w)) { best = 0; break }
      // The start of a longer word counts too, as it does without a typing error.
      if (max) best = Math.min(best, edits(w, x, max), x.length > w.length ? edits(w, x.slice(0, w.length), max) : best)
    }
    if (best > max) return null
    total += best
  }
  return total ? RANK.typo + total : null
}

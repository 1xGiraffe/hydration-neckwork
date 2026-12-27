import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { RANK, nameRank, typoRank } from '../src/searchNames'

describe('how well a name answers a search', () => {
  it('is the same code in the browser and on the server', () => {
    const file = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
    expect(file('../src/searchNames.ts')).toBe(file('../../api/src/services/searchNames.ts'))
  })

  it('orders exact, start, word start, all words, inside', () => {
    const names = ['Parity', '“PARITY”', 'Parity Data', 'paritytest.dot', 'Kian (Parity)', 'disparity']
    expect(names.map(n => nameRank(n, 'parity'))).toEqual([RANK.exact, RANK.exactFolded, RANK.prefixWord, RANK.prefix, RANK.word, RANK.inside])
    expect(nameRank('Kian (Parity)', 'parity kian')).toBe(RANK.words)
    expect(nameRank('Kraken', 'parity')).toBeNull()
  })

  it('looks past accents, quotes, punctuation and missing spaces', () => {
    expect(nameRank('"EMILY"', 'emily')).toBe(RANK.exactFolded)
    expect(nameRank('Bastian Köcher (Parity)', 'kocher')).toBe(RANK.word)
    expect(nameRank('Hydration Team #3', 'hydration team 3')).toBe(RANK.exactFolded)
    expect(nameRank('Hydration Team #3', 'hydrationteam')).toBe(RANK.joined)
    expect(nameRank('DOT / MYTH', 'dot/myth')).toBe(RANK.exactFolded)
    expect(nameRank('ＨＤＸ', 'hdx')).toBe(RANK.exact)
  })

  it('compares names without a letter in them as written', () => {
    expect(nameRank('🐋🐋', '🐋')).toBe(RANK.inside)
    expect(nameRank('Kraken', '#')).toBeNull()
    expect(nameRank('', 'x')).toBeNull()
    expect(nameRank('x', '  ')).toBeNull()
  })

  it('finds a name with a typing error, but not a different name', () => {
    expect(typoRank('Hydration Team #3', 'hydrstion team')).toBe(RANK.typo + 1)
    expect(typoRank('"EMILY"', 'emliy')).toBe(RANK.typo + 1)
    expect(typoRank('Treasury', 'traesury')).toBe(RANK.typo + 1)
    expect(typoRank('Kraken', 'broken')).toBeNull()
    expect(typoRank('Hydration Team #3', 'hydrstion team 4')).toBeNull()
    expect(typoRank('abc', 'abd')).toBeNull()
  })
})

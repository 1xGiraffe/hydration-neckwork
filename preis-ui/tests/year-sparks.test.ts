import { describe, expect, it } from 'vitest'
import { EFFECTS, nextEffect, findYear } from '../src/seasonal/yearSparks'

/** The text with every place found in brackets. */
const marked = (text: string, year = 2027) =>
  findYear(text, year).reduceRight((out, m) => `${out.slice(0, m.at)}[${m.text}]${out.slice(m.at + m.text.length)}`, text)

describe('findYear', () => {
  it('finds the year and its short form, alone or inside a longer number', () => {
    const cases = [
      '1 Jan [2027]', '[27] secs ago', '[27]h', '[27]%', '[2,027] HDX', '1.[27]M', '10[27]', '$[27].41', '0.[27] ETH', '#5[27]',
      '18,799,0[27]', '187792[27]', '14:[27]:03', '+[27]', 'Q1 [2027].', '3.4 of 1[27]k',
    ]
    for (const c of cases) expect(marked(c.replace(/[[\]]/g, ''))).toBe(c)
  })

  it('takes one place per number, the whole year first', () => {
    expect(marked('2027-01-27')).toBe('[2027]-01-27')
    expect(marked('0.2727')).toBe('0.[27]27')
    expect(marked('27 of 127')).toBe('[27] of 1[27]')
  })

  it('leaves addresses, hashes and digits split by a separator alone', () => {
    for (const text of ['0x27ab', '7L53bU…27kQ', '27ab9…4c', '1Zbw27', '18,802,714', '2.7']) expect(marked(text)).toBe(text)
  })

  it('follows the year it is given', () => {
    expect(marked('1.28M of 2028, not 27', 2028)).toBe('1.[28]M of [2028], not 27')
  })
})

describe('nextEffect', () => {
  it('can pick every effect, and never the one just shown', () => {
    const names = Object.keys(EFFECTS)
    expect(names).toHaveLength(10)
    expect(new Set(names.map((_, i) => nextEffect(null, () => (i + 0.5) / names.length)))).toEqual(new Set(names))
    for (const last of names) for (const r of [0, 0.5, 0.999, 1]) expect(nextEffect(last, () => r)).not.toBe(last)
  })
})

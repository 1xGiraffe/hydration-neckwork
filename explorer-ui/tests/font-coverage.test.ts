import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { brotliDecompressSync } from 'node:zlib'

// Every face is split into parts with complementary `unicode-range`s
// (scripts/subset-fonts.py). A character in none of them, or in a range whose file
// lacks it, silently falls back to a system font, so the ranges, the files and the
// source face are held to each other here.
const FONTS = new URL('../public/fonts/', import.meta.url)
const SOURCES = new URL('../../fonts-src/', import.meta.url)
const STYLES = new URL('../src/styles/', import.meta.url)
const css = readFileSync(new URL('global.css', STYLES), 'utf8')

/** The codepoints a woff2 file maps to a glyph (its format 4 and 12 cmap subtables). */
function covered(file: URL): Set<number> {
  const woff = readFileSync(file)
  const tables = woff.readUInt16BE(12)
  let at = 48
  const base128 = () => {
    let value = 0
    for (;;) { const byte = woff[at++]; value = value * 128 + (byte & 0x7f); if (!(byte & 0x80)) return value }
  }
  let offset = 0, cmapAt = -1
  for (let i = 0; i < tables; i++) {
    const flags = woff[at++], known = flags & 0x3f
    // 0 is `cmap` in the format's table of known tags; 10 and 11 are `glyf` and `loca`,
    // the two that are stored transformed at version 0.
    if (known === 0x3f) at += 4
    const length = base128(), version = flags >> 6
    const stored = (known === 10 || known === 11 ? version === 0 : version !== 0) ? base128() : length
    if (known === 0) cmapAt = offset
    offset += stored
  }
  const cmap = brotliDecompressSync(woff.subarray(at, at + woff.readUInt32BE(20))).subarray(cmapAt)
  const out = new Set<number>()
  for (let i = 0; i < cmap.readUInt16BE(2); i++) {
    const sub = cmap.subarray(cmap.readUInt32BE(4 + i * 8 + 4)), format = sub.readUInt16BE(0)
    if (format === 12) {
      for (let g = 0; g < sub.readUInt32BE(12); g++) {
        for (let c = sub.readUInt32BE(16 + g * 12); c <= sub.readUInt32BE(20 + g * 12); c++) out.add(c)
      }
    } else if (format === 4) {
      const size = sub.readUInt16BE(6), segments = size / 2
      const word = (row: number, seg: number) => sub.readUInt16BE(14 + (row ? 2 : 0) + row * size + seg * 2)
      for (let s = 0; s < segments; s++) {
        const end = word(0, s), start = word(1, s), delta = word(2, s), range = word(3, s)
        for (let c = start; c <= end && c !== 0xffff; c++) {
          // A range offset counts from its own field; 0 there means "no glyph" before the delta.
          const glyph = range === 0 ? c : sub.readUInt16BE(16 + 3 * size + s * 2 + range + (c - start) * 2)
          if ((range === 0 || glyph !== 0) && ((glyph + delta) & 0xffff) !== 0) out.add(c)
        }
      }
    }
  }
  return out
}

function ranged(value: string): Set<number> {
  const out = new Set<number>()
  for (const part of value.split(',')) {
    const [from, to = from] = part.trim().slice(2).split('-').map(hex => parseInt(hex, 16))
    for (let c = from; c <= to; c++) out.add(c)
  }
  return out
}
const sorted = (set: Set<number>) => [...set].sort((a, b) => a - b).map(c => c.toString(16))

const declared = [...css.matchAll(/@font-face \{ font-family: '(\w+)'; src: url\('\/fonts\/(\w+)-(\w+)\.woff2'\) format\('woff2'\); font-weight: (\d+);[^}]*unicode-range: ([^;]+); \}/g)]
  .map(([, family, face, part, weight, range]) => ({ family, face, part, weight, range: ranged(range) }))
const faces = [...new Set(declared.map(d => d.face))]

describe('split web faces', () => {
  it('declares every shipped file once, in three families of three weights', () => {
    expect(declared.map(d => `${d.face}-${d.part}.woff2`).sort()).toEqual(readdirSync(FONTS).sort())
    expect(new Set(declared.map(d => `${d.family} ${d.weight}`)).size).toBe(9)
    expect(faces).toHaveLength(9)
  })

  it.each(faces)('%s: the parts hold exactly their ranges, share nothing and add up to the source face', face => {
    const parts = declared.filter(d => d.face === face)
    for (const { part, range } of parts) {
      expect(sorted(covered(new URL(`${face}-${part}.woff2`, FONTS))), part).toEqual(sorted(range))
    }
    const all = parts.flatMap(d => [...d.range])
    expect(new Set(all).size).toBe(all.length)
    expect(sorted(new Set(all))).toEqual(sorted(covered(new URL(`${face}.woff2`, SOURCES))))
  })

  // `-latin` drops the features no browser applies unasked, so a stylesheet that asks
  // for another one needs it added to CORE_FEATURES in the script first.
  it('styles ask for no OpenType feature the `-latin` part lacks', () => {
    for (const name of readdirSync(STYLES).filter(file => file.endsWith('.css'))) {
      const text = readFileSync(new URL(name, STYLES), 'utf8')
      expect(text, name).not.toContain('font-feature-settings')
      for (const [, value] of text.matchAll(/font-variant[\w-]*:\s*([^;}]+)/g)) expect(value.trim(), name).toBe('tabular-nums')
    }
  })
})

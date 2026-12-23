import { afterEach, describe, expect, it } from 'vitest'
import {
  accountIcon,
  accountIdHex,
  applySnakewatchEmojiSource,
  clearSnakewatchEmojiSourceForTest,
  hydrationAddress,
  parseSnakewatchEmojiSource,
  parseSuffixEmojiQuery,
  polkadotAddress,
  shortAccount,
} from '../src/services/omniwatchIdentity.ts'
import { base58Decode, base58Encode } from '../src/services/chainPrimitives.ts'

afterEach(() => {
  clearSnakewatchEmojiSourceForTest()
})

describe('omniwatch identity helpers', () => {
  it('encodes 32-byte account ids as Polkadot SS58 addresses', () => {
    expect(polkadotAddress('0x0000000000000000000000000000000000000000000000000000000000000000'))
      .toBe('111111111111111111111111111111111HC1')
    expect(polkadotAddress('0x6d6f646c70792f74727372790000000000000000000000000000000000000000'))
      .toBe('13UVJyLnbVp9RBZYFwFGyDvVd1y27Tt8tkntv6Q7JVPhFsTB')
  })

  it('encodes base58 exactly, whatever the length and leading zeros', () => {
    const reference = (bytes: Uint8Array): string => {
      const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
      let n = 0n
      for (const b of bytes) n = n * 256n + BigInt(b)
      let out = ''
      while (n > 0n) { out = alphabet[Number(n % 58n)] + out; n /= 58n }
      for (const b of bytes) { if (b !== 0) break; out = '1' + out }
      return out || '1'
    }
    for (let length = 0; length <= 70; length++) {
      for (const fill of [0, 1, 57, 58, 255, -1]) {
        for (const zeros of [0, 1, 3]) {
          const bytes = Uint8Array.from({ length }, (_, i) => i < zeros ? 0 : fill < 0 ? (i * 73 + length * 31) % 256 : fill)
          expect(base58Encode(bytes)).toBe(reference(bytes))
          if (length) expect(base58Decode(base58Encode(bytes))).toEqual(bytes)
        }
      }
    }
  })

  it('gives an account one icon and one address in whatever form it is written', () => {
    const address = '7LxFHadXE2giKvJsi7ybcvjriXjazAtGwBE1ptnUxLWDv4uy' // a built-in override
    const hex = accountIdHex(address)!
    for (const form of [address, hex, hex.toUpperCase().replace('0X', '0x'), hex.slice(2), polkadotAddress(hex)]) {
      expect(accountIcon(form)).toEqual({ emoji: '🍄' })
      expect(hydrationAddress(form)).toBe(address)
    }
    applySnakewatchEmojiSource(`const emojis = ['A', 'B'];\nconst degens = { '${polkadotAddress(hex)}': 'X' };`)
    expect(accountIcon(hex)).toEqual({ emoji: 'X' })
    expect(accountIcon(address)).toEqual({ emoji: 'X' })
    expect(hydrationAddress('not an account')).toBe('not an account')
  })

  it('uses the SS58 address for short labels', () => {
    const address = '13UVJyLnbVp9RBZYFwFGyDvVd1y27Tt8tkntv6Q7JVPhFsTB'
    expect(shortAccount(address)).toBe('sTB')
  })

  it('honors Snakewatch custom emoji overrides where renderable', () => {
    expect(accountIcon('7Hsq5RH9xUtPWFZMGXtoVWNd4CEjpJWsidf7bcGwNwdxp9Ha')).toEqual({ emoji: '🍺' })
    expect(accountIcon('7JnnrDVoGrXA68TuQMVasG8TD8D2iagjmBA3bSEYyBHphbvy')).toEqual({ emoji: '🌴' })
  })

  it('preserves Discord custom emoji metadata until image urls are supplied', () => {
    expect(accountIcon('7MsLP8yfa4dzCAyBX5jxDk2UR7DEATQYNcfpMxgnRDWx6Xin')).toMatchObject({
      emojiName: 'buffdoge',
      emojiUrl: 'https://cdn.discordapp.com/emojis/989553819539103764.webp?size=32',
    })
    expect(accountIcon('7KATdGae91uodYHAhxuA7Re7ijGTDAFFa9ykVhUhJf9kEAR5')).toMatchObject({
      emojiName: 'HOLLAR',
      emojiUrl: 'https://cdn.discordapp.com/emojis/1419786409664970834.webp?size=32',
    })
    expect(accountIcon('7KQx4f7yU3hqZHfvDVnSfe6mpgAT8Pxyr67LXHV6nsbZo3Tm')).toMatchObject({
      emojiName: 'polkadot',
      emojiUrl: 'https://cdn.discordapp.com/emojis/1064520790978080818.webp?size=32',
    })
  })

  it('matches overrides by Hydration address while displaying Polkadot address', () => {
    const rawAccount = '0xbcf96ceba85fb928b544872bec7e62d3490a439a16b7879578708bb711791f0e'

    expect(hydrationAddress(rawAccount)).toBe('7MsLP8yfa4dzCAyBX5jxDk2UR7DEATQYNcfpMxgnRDWx6Xin')
    expect(polkadotAddress(rawAccount)).toBe('15Gn6dsGMjYCMUUxTYKTRyGhhYChhujkVMmYbuApFM4ENGfx')
    expect(accountIcon(rawAccount)).toMatchObject({
      emojiName: 'buffdoge',
      emojiUrl: 'https://cdn.discordapp.com/emojis/989553819539103764.webp?size=32',
    })
  })

  it('matches Snakewatch fallback emoji generation', () => {
    expect(accountIcon('16VM29LrX9SFma5e3aTVTdTPvnbEQjEp8xBXUVC73J8xpDAe')).toEqual({ emoji: '🐮' })
  })

  it('parses and applies maintained Snakewatch emojify source', () => {
    const source = `
      const emojis = ['🍎', '🍌'];
      const degens = {
        '7MsLP8yfa4dzCAyBX5jxDk2UR7DEATQYNcfpMxgnRDWx6Xin': '<:fresh:123456789012345678>',
        '7Hsq5RH9xUtPWFZMGXtoVWNd4CEjpJWsidf7bcGwNwdxp9Ha': '🍸',
      };
    `

    const parsed = parseSnakewatchEmojiSource(source)
    expect(parsed.emojis).toEqual(['🍎', '🍌'])
    expect(parsed.degensByHydrationAddress.size).toBe(2)

    applySnakewatchEmojiSource(source)
    expect(accountIcon('7MsLP8yfa4dzCAyBX5jxDk2UR7DEATQYNcfpMxgnRDWx6Xin')).toMatchObject({
      emojiName: 'fresh',
      emojiUrl: 'https://cdn.discordapp.com/emojis/123456789012345678.webp?size=32',
    })
    expect(accountIcon('7Hsq5RH9xUtPWFZMGXtoVWNd4CEjpJWsidf7bcGwNwdxp9Ha')).toEqual({ emoji: '🍸' })
  })
})

describe('parseSuffixEmojiQuery — combined "3-letter code + emoji name" queries', () => {
  it('parses "pmo pig" as suffix pmo + the pig glyphs', () => {
    const combos = parseSuffixEmojiQuery('pmo pig')
    expect(combos).toHaveLength(1)
    expect(combos[0].suffix).toBe('pmo')
    expect(combos[0].glyphs).toContain('🐷')
    expect(combos[0].glyphs).toContain('🐽')
  })

  it('accepts either token order', () => {
    const combos = parseSuffixEmojiQuery('pig pmo')
    expect(combos).toHaveLength(1)
    expect(combos[0].suffix).toBe('pmo')
    expect(combos[0].glyphs).toContain('🐷')
  })

  it('keeps both readings when both tokens are emoji names', () => {
    const combos = parseSuffixEmojiQuery('cat dog')
    expect(combos.map(c => c.suffix).sort()).toEqual(['cat', 'dog'])
  })

  it('rejects single tokens, 3+ tokens, and non-matching pairs', () => {
    expect(parseSuffixEmojiQuery('pig')).toEqual([])
    expect(parseSuffixEmojiQuery('a b c')).toEqual([])
    expect(parseSuffixEmojiQuery('x7K zzzzz')).toEqual([])
    expect(parseSuffixEmojiQuery('toolongcode pig')).toEqual([])
  })
})

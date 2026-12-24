import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { accountIcon, accountLabel, accountText, moduleName, shortAddress } from '../src/utils/account'
import type { AccountRef } from '../src/types'

const ADDRESS = '1Zbw4T3wW3S3oUZJY4oWzU3mH2p1qJc7dVx9nQk5rT8iSEX'
const base: AccountRef = { account: ADDRESS, accountId: '0x' + 'a1'.repeat(32), emoji: '🦊' }
const tag = { id: 'exchange', name: 'Exchange', color: '#7b6cf6', icon: '/tag-icons/kraken.jpg', memberCount: 7 }
const identity = { display: 'alice', verified: true }
const profile = { name: 'Alice', avatarVersion: 2 }

describe('account names', () => {
  it('follows the explorer’s order: tag, module, profile, identity, contract, address', () => {
    const all: AccountRef = { ...base, tag, profile, identity, contractName: 'Token' }
    expect(accountLabel(all)).toMatchObject({ kind: 'tag', text: 'Exchange', color: '#7b6cf6', tail: 'SEX' })
    expect(accountLabel({ ...all, tag: undefined })).toMatchObject({ kind: 'profile', text: 'Alice' })
    expect(accountLabel({ ...all, tag: undefined, profile: undefined })).toMatchObject({ kind: 'identity', text: 'alice', verified: true })
    expect(accountLabel({ ...base, contractName: 'Token' })).toMatchObject({ kind: 'contract', text: 'Token', tail: 'SEX' })
    expect(accountLabel(base)).toEqual({ kind: 'address', text: '1Zbw…8i', tail: 'SEX' })
  })

  it('says which member a shared tag means, and only then', () => {
    expect(accountText({ ...base, tag })).toBe('Exchange ·SEX')
    expect(accountText({ ...base, tag: { ...tag, memberCount: 1 } })).toBe('Exchange')
    expect(accountText({ ...base, tag, displayName: 'Bonds Pot' })).toBe('Bonds Pot')
  })

  it('reads a pallet account’s name out of its id', () => {
    const id = '0x' + Buffer.from('modlpy/trsry').toString('hex').padEnd(64, '0')
    expect(moduleName(id)).toBe('py/trsry')
    expect(accountLabel({ ...base, accountId: id })).toMatchObject({ kind: 'module', text: 'py/trsry' })
    expect(moduleName(base.accountId!)).toBeNull()
  })

  it('shortens both address forms as the explorer does', () => {
    expect(shortAddress('0x1234567890abcdef1234567890abcdef12345678')).toEqual({ head: '0x1234…45', tail: '678' })
    expect(shortAddress(ADDRESS)).toEqual({ head: '1Zbw…8i', tail: 'SEX' })
  })

  it('names an account from an older api that sends only the emoji', () => {
    expect(accountText({ account: ADDRESS, emoji: '🦊' })).toBe('1Zbw…8iSEX')
    expect(accountIcon({ account: ADDRESS, emoji: '🦊' })).toEqual({ src: null, glyph: '🦊' })
  })
})

describe('account pictures', () => {
  it('prefers the tag’s, then the owner’s own, then the known icon, then the emoji', () => {
    expect(accountIcon({ ...base, tag, profile }).src).toBe('/tag-icons/kraken.jpg')
    expect(accountIcon({ ...base, tag: { ...tag, icon: '🏦' } })).toEqual({ src: null, glyph: '🏦' })
    expect(accountIcon({ ...base, profile, emojiUrl: 'https://cdn.discordapp.com/emojis/1.webp' }).src).toBe(`/api/explorer/profile-avatar/${base.accountId}?v=2`)
    expect(accountIcon({ ...base, emojiUrl: 'https://cdn.discordapp.com/emojis/1.webp' }).src).toBe('https://cdn.discordapp.com/emojis/1.webp')
    expect(accountIcon(base)).toEqual({ src: null, glyph: '🦊' })
  })

  it('can load them: the site ships the explorer’s tag pictures and proxies the owners’', () => {
    const at = (p: string) => readFileSync(new URL(p, import.meta.url))
    expect(at('../public/tag-icons/kraken.jpg').equals(at('../../explorer-ui/public/tag-icons/kraken.jpg'))).toBe(true)
    expect(at('../nginx.conf').toString()).toContain('location ~ "^/api/explorer/profile-avatar/0x[0-9a-f]{64}$"')
  })
})

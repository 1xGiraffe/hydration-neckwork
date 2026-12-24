import type { AccountRef } from '../types'

/**
 * How an account is named, in the explorer's own order (AddrPill in
 * explorer-ui/src/components/ui.tsx): its tag, a pallet account's module name, the
 * name its owner set, its on-chain identity, a verified contract's name, else the
 * short address. The two apps must name an account alike, so change both together.
 */
export interface AccountLabel {
  kind: 'tag' | 'module' | 'profile' | 'identity' | 'contract' | 'address'
  text: string
  /** The address tail that says WHICH account a shared name means. */
  tail?: string
  color?: string
  verified?: boolean
}

const MODULE_PREFIX = '0x6d6f646c' // "modl"

/** The readable id of a pallet account ("modl" + ascii), or null. */
export function moduleName(accountId: string): string | null {
  if (!accountId.startsWith(MODULE_PREFIX)) return null
  let s = ''
  for (let i = MODULE_PREFIX.length; i + 1 < accountId.length; i += 2) {
    const code = parseInt(accountId.slice(i, i + 2), 16)
    if (!(code >= 32 && code <= 126)) break
    s += String.fromCharCode(code)
  }
  return s.trim() || null
}

/** An address as the explorer shortens it; the last three characters stand apart. */
export function shortAddress(address: string): { head: string; tail: string } {
  const lead = address.startsWith('0x') ? address.slice(0, 6) : address.slice(0, 4)
  return { head: `${lead}…${address.slice(-5, -3)}`, tail: address.slice(-3) }
}

export function accountLabel(a: AccountRef): AccountLabel {
  const tail = a.account.slice(-3)
  if (a.tag) {
    // A system account with its own name inside a generic tag wears the tag's face.
    if (a.displayName) return { kind: 'tag', text: a.displayName, color: a.tag.color }
    return { kind: 'tag', text: a.tag.name, color: a.tag.color, ...((a.tag.memberCount ?? 0) > 1 ? { tail } : {}) }
  }
  // An older api sends no account id: every name below it is absent too.
  const mod = a.accountId ? moduleName(a.accountId) : null
  if (mod) return { kind: 'module', text: mod }
  if (a.profile?.name) return { kind: 'profile', text: a.profile.name }
  if (a.identity?.display) return { kind: 'identity', text: a.identity.display, verified: a.identity.verified }
  if (a.contractName) return { kind: 'contract', text: a.contractName, tail }
  const short = shortAddress(a.account)
  return { kind: 'address', text: short.head, tail: short.tail }
}

/** One line of plain text, for tooltips and accessible names. */
export function accountText(a: AccountRef): string {
  const l = accountLabel(a)
  return l.kind === 'address' ? `${l.text}${l.tail}` : l.tail ? `${l.text} ·${l.tail}` : l.text
}

/** The account's picture: a url, or a glyph when there is none (also the image's fallback). */
export function accountIcon(a: AccountRef): { src: string | null; glyph: string } {
  if (a.tag?.icon) {
    const image = a.tag.icon.startsWith('/') || a.tag.icon.startsWith('http')
    return image ? { src: a.tag.icon, glyph: a.emoji } : { src: null, glyph: a.tag.icon }
  }
  if (a.tag) return { src: null, glyph: '🏷️' }
  if (a.accountId && moduleName(a.accountId)) return { src: null, glyph: '⚙️' }
  if (a.accountId && a.profile && a.profile.avatarVersion > 0) {
    return { src: `/api/explorer/profile-avatar/${encodeURIComponent(a.accountId)}?v=${a.profile.avatarVersion}`, glyph: a.emoji }
  }
  return { src: a.emojiUrl ?? null, glyph: a.emoji }
}

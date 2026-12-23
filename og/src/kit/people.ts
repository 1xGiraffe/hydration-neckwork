// An account as the explorer's address pills name and picture it (explorer-ui's AddrPill):
// its tag, its own name, its identity, its contract's name, else its address.
import type { Image } from '@napi-rs/canvas'
import { avatar, box, fit, measure, text, type G } from './draw.ts'
import { plain, shortAddress } from './format.ts'
import { picture } from './icons.ts'
import { T } from './theme.ts'

export interface Person {
  accountId?: string; address: string; emoji?: string; emojiUrl?: string; contractName?: string; displayName?: string
  tag?: { name: string; icon: string; memberCount?: number } | null; identity?: { display: string } | null; profile?: { name: string; avatarVersion: number } | null
  /** A far end with no single address, in words. */
  label?: string
}
/** A pallet's own account by the name in its id ("modlpy/trsry"); null for any other. */
export function palletName(accountId: string | undefined): string | null {
  if (!accountId || !isPallet(accountId)) return null
  return /^[\x20-\x7e]+/.exec(Buffer.from(accountId.slice(10), 'hex').toString('latin1'))?.[0].trim() || null
}
/** The name shown, or null for an account shown by its address. */
export function personName(p: Person): string | null {
  const tail = `·${p.address.slice(-3)}`
  if (p.label) return plain(p.label) || null
  if (p.tag) return plain(p.displayName) || (plain(p.tag.name) ? plain(p.tag.name) + ((p.tag.memberCount ?? 0) > 1 ? tail : '') : null)
  return palletName(p.accountId) ?? (plain(p.profile?.name) || plain(p.identity?.display) || (plain(p.contractName) ? plain(p.contractName) + tail : null))
}
export interface Face { emoji: string; image: Image | null; photo: boolean; round: boolean }
export async function tagFace(icon: string): Promise<Face> {
  const url = /^(?:\/|https?:)/.test(icon)
  return { emoji: url || !icon ? '🏷️' : icon, image: url ? await picture(icon) : null, photo: url && !icon.includes('/emojis/') && !icon.endsWith('.svg'), round: false }
}
/** A pallet's own account ("modl…"), which the explorer shows with a gear. */
export const isPallet = (accountId: string | undefined): boolean => !!accountId?.startsWith('0x6d6f646c')
export const personFace = (p: Person): Promise<Face> => (p.tag ? tagFace(p.tag.icon) : accountFace(p))
/** The account's own picture, whatever tag it carries. */
export async function accountFace(p: Pick<Person, 'accountId' | 'emoji' | 'emojiUrl' | 'profile'>): Promise<Face> {
  if (isPallet(p.accountId)) return { emoji: '⚙️', image: null, photo: false, round: true }
  const photo = (p.profile?.avatarVersion ?? 0) > 0
  return { emoji: p.emoji || '👤', image: await picture(photo ? `/api/explorer/profile-avatar/${p.accountId}?v=${p.profile!.avatarVersion}` : p.emojiUrl), photo, round: true }
}
/** The account's picture on its disc; a tag's on its rounded square. */
export function drawFace(g: G, f: Face, cx: number, cy: number, r: number): void {
  if (!f.image) return avatar(g, f.emoji, cx, cy, r, f.round)
  const radius = f.round ? r : r * .54, { width: w, height: h } = f.image, scale = f.photo ? Math.max(r * 2 / w, r * 2 / h) : Math.min(r * 1.24 / w, r * 1.24 / h)
  box(g, cx - r, cy - r, r * 2, r * 2, radius, T.card)
  g.save(); g.beginPath(); g.roundRect(cx - r, cy - r, r * 2, r * 2, radius); g.clip(); g.drawImage(f.image, cx - w * scale / 2, cy - h * scale / 2, w * scale, h * scale); g.restore()
  box(g, cx - r, cy - r, r * 2, r * 2, radius, undefined, T.line)
}
/** What stands for the account in `max` px: its name, or its address as far as it fits. */
function shown(g: G, p: Person, size: number, max: number): { s: string; address: boolean; w: number } {
  const name = personName(p); if (name) { const s = fit(g, name, 'bodyMedium', size, max); return { s, address: false, w: measure(g, s, 'bodyMedium', size) } }
  // A name of another chain ("someone.near") is whole or cut at its end, never in the middle.
  const known = /^0x[0-9a-f]{40}$|^[1-9A-HJ-NP-Za-km-z]{32,64}$|^(?:0x)?[0-9a-f]{64}$/i.test(p.address), long = known ? `${p.address.slice(0, 8)}…${p.address.slice(-8)}` : p.address
  const s = fit(g, known && measure(g, long, 'mono', size) > max ? shortAddress(p.address) : long, 'mono', size, max)
  return { s, address: true, w: measure(g, s, 'mono', size) }
}
export const personWidth = (g: G, p: Person, size: number, max: number): number => shown(g, p, size, max).w
/** The account's name, or its address in the address colours, within `max`; returns its width. */
export function drawPerson(g: G, p: Person, x: number, y: number, size: number, max: number, align: 'left' | 'right' = 'left'): number {
  const t = shown(g, p, size, max), at = align === 'right' ? x - t.w : x
  if (!t.address) return text(g, t.s, at, y, 'bodyMedium', size, T.high)
  const w = text(g, t.s.slice(0, -3), at, y, 'mono', size, T.sky)
  return w + text(g, t.s.slice(-3), at + w, y, 'mono', size, T.high)
}

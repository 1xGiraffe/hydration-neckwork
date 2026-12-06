import type { ClickHouseClient } from '../db/client.ts'
import { ImageError, sanitizeImage } from './imageSanitize.ts'

// User profiles: a display name and an avatar the account owner sets after
// wallet login. Names live in an in-memory map (plugged into accountRef like
// identities); avatar blobs stay in ClickHouse (user_avatars) and are streamed
// by /explorer/profile-avatar/:accountId — the columnar split means the name
// map never loads image bytes, and a name rewrite never needs the blob.
export interface UserProfile { name: string; avatarVersion: number }

export class UserDataError extends Error {
  status: number
  constructor(status: number, message: string) { super(message); this.name = 'UserDataError'; this.status = status }
}

export const MAX_NAME_LEN = 48
export const MAX_AVATAR_BYTES = 64 * 1024

let client: ClickHouseClient
const byAccount = new Map<string, UserProfile>()
// The persisted avatar_version column, kept separately from UserProfile.avatarVersion
// above. This map is the monotonic high-water mark — it only ever grows, on a
// NEW upload — while byAccount's avatarVersion is presence-adjusted (0 when no
// avatar currently exists; see loadUserProfiles). Splitting the two lets clear→
// re-upload always mint a version strictly greater than any version previously
// served, without a schema change: avatar URLs are `?v=<version>` cached
// `immutable`, so reusing a version after a clear would make every viewer's
// browser keep showing the OLD image forever.
const avatarCounter = new Map<string, number>()

export function initUserProfileService(c: ClickHouseClient): void { client = c; byAccount.clear(); avatarCounter.clear() }

export async function loadUserProfiles(): Promise<void> {
  const [profileRes, avatarRes] = await Promise.all([
    client.query({
      query: `SELECT account_id, display_name, avatar_version
              FROM price_data.user_profiles FINAL WHERE deleted = 0`,
      format: 'JSONEachRow',
    }),
    // Presence is authoritative from user_avatars itself, not from avatar_version
    // being nonzero — the counter can be positive with no live avatar (cleared).
    client.query({
      query: `SELECT account_id FROM price_data.user_avatars FINAL WHERE deleted = 0`,
      format: 'JSONEachRow',
    }),
  ])
  const present = new Set<string>()
  for (const r of await avatarRes.json<{ account_id: string }>()) present.add(r.account_id.toLowerCase())
  byAccount.clear()
  avatarCounter.clear()
  for (const r of await profileRes.json<{ account_id: string; display_name: string; avatar_version: number }>()) {
    const acc = r.account_id.toLowerCase()
    const counter = Number(r.avatar_version ?? 0)
    avatarCounter.set(acc, counter)
    byAccount.set(acc, { name: r.display_name ?? '', avatarVersion: present.has(acc) ? counter : 0 })
  }
}

export function profileForAccount(accountId: string): UserProfile | null {
  const p = byAccount.get(accountId.toLowerCase())
  return p && (p.name !== '' || p.avatarVersion > 0) ? p : null
}

// Always persists the CURRENT counter (never the presence-adjusted avatarVersion),
// so a rename or clear can never roll avatar_version backwards on the next load.
async function persistProfile(accountId: string, name: string): Promise<void> {
  await client.insert({
    table: 'price_data.user_profiles',
    values: [{ account_id: accountId, display_name: name, avatar_version: avatarCounter.get(accountId) ?? 0, deleted: 0 }],
    format: 'JSONEachRow',
  })
}

// A display name is shown beside the account on public pages, so it must read
// as what it says. Compatibility forms fold to their plain letters (NFKC); control
// and format characters go — bidi overrides and isolates, zero-width spaces, soft
// hyphens — except the zero-width joiner and non-joiner (emoji sequences, and
// scripts such as Persian and the Indic ones, spell with them) and the tag
// characters emoji flags are built from; any run of spacing becomes one space,
// and a stack of more than three combining marks on one letter is cut to three.
const NAME_DROPPED = /[\p{Cc}\p{Cs}\p{Co}]|(?![\u200c\u200d\u{e0020}-\u{e007f}])\p{Cf}/gu
export function normalizeDisplayName(name: string): string {
  return name.normalize('NFKC')
    .replace(NAME_DROPPED, '')
    .replace(/[\p{Z}\s]+/gu, ' ')
    .replace(/(\p{M}{3})\p{M}+/gu, '$1')
    .trim()
}

export async function setProfileName(accountId: string, name: string): Promise<UserProfile> {
  const trimmed = normalizeDisplayName(name)
  if (trimmed.length > MAX_NAME_LEN) throw new UserDataError(422, `Display name is limited to ${MAX_NAME_LEN} characters`)
  const acc = accountId.toLowerCase()
  const next: UserProfile = { name: trimmed, avatarVersion: byAccount.get(acc)?.avatarVersion ?? 0 }
  byAccount.set(acc, next)
  await persistProfile(acc, trimmed)
  return next
}

// The explorer crops and re-encodes a picture to 128×128 before upload; the
// server never decodes pixels. It walks the container (imageSanitize.ts), keeps
// only the image data — no EXIF, GPS or text chunks — and refuses an animation or
// a header declaring more than MAX_AVATAR_SIDE on a side, so what a viewer's
// browser decodes stays small. Served back with an image/* type and nosniff, to be
// rendered via <img>.
export const MAX_AVATAR_SIDE = 512
const AVATAR_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])

export function sanitizeAvatar(buf: Buffer): Buffer | null {
  if (!validateAvatarBytes(buf)) return null
  try {
    const img = sanitizeImage(buf)
    if (!AVATAR_TYPES.has(img.mime) || img.animated || img.width > MAX_AVATAR_SIDE || img.height > MAX_AVATAR_SIDE) return null
    return Buffer.from(img.bytes)
  } catch (err) {
    if (err instanceof ImageError) return null
    throw err
  }
}

// Magic-byte + size check, the first gate before the structural walk above.
export function validateAvatarBytes(buf: Buffer): string | null {
  if (buf.length === 0 || buf.length > MAX_AVATAR_BYTES) return null
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  return null
}

export async function setProfileAvatar(accountId: string, base64: string): Promise<UserProfile> {
  let bytes: Buffer
  try { bytes = Buffer.from(base64, 'base64') } catch { throw new UserDataError(422, 'Avatar is not valid base64') }
  const clean = sanitizeAvatar(bytes)
  if (!clean) throw new UserDataError(422, `Avatar must be a still webp, png, or jpeg of at most 64 KiB and ${MAX_AVATAR_SIDE}×${MAX_AVATAR_SIDE} pixels`)
  const acc = accountId.toLowerCase()
  const prev = byAccount.get(acc) ?? { name: '', avatarVersion: 0 }
  // Bump the monotonic counter, not prev.avatarVersion — after a clear the
  // latter reads 0 while the counter (and every previously served ?v=) is
  // higher, and reusing an old version would serve stale bytes from an
  // immutably-cached URL.
  const nextCounter = (avatarCounter.get(acc) ?? 0) + 1
  const next: UserProfile = { name: prev.name, avatarVersion: nextCounter }
  // The VERSION goes first, then the image. A version ahead of its blob costs
  // nothing — the URL is new, so it is re-fetched and answers with whatever is
  // stored. The other order is what the split counter exists to prevent: if the
  // version write failed (or the process restarted between the two), the NEW
  // bytes sat live under the OLD ?v=, and that URL is served `immutable` — every
  // browser that had already fetched it would show the old image forever.
  avatarCounter.set(acc, nextCounter)
  await persistProfile(acc, prev.name)
  await client.insert({ table: 'price_data.user_avatars', values: [{ account_id: acc, image: clean.toString('base64'), deleted: 0 }], format: 'JSONEachRow' })
  byAccount.set(acc, next)
  return next
}

export async function clearProfileAvatar(accountId: string): Promise<UserProfile> {
  const acc = accountId.toLowerCase()
  const prev = byAccount.get(acc) ?? { name: '', avatarVersion: 0 }
  const next: UserProfile = { name: prev.name, avatarVersion: 0 }
  await client.insert({ table: 'price_data.user_avatars', values: [{ account_id: acc, image: '', deleted: 1 }], format: 'JSONEachRow' })
  byAccount.set(acc, next)
  // avatarCounter is left untouched — it only grows on a new upload
  // (setProfileAvatar), so persistProfile below still writes the un-reset
  // counter into avatar_version, and the next upload continues past it.
  await persistProfile(acc, prev.name)
  return next
}

export async function getProfileAvatar(accountId: string): Promise<{ bytes: Buffer; contentType: string } | null> {
  const acc = accountId.toLowerCase()
  if ((byAccount.get(acc)?.avatarVersion ?? 0) === 0) return null   // cheap negative path, no DB hit
  const res = await client.query({
    query: `SELECT image FROM price_data.user_avatars FINAL WHERE account_id = {acc:String} AND deleted = 0 LIMIT 1`,
    query_params: { acc },
    format: 'JSONEachRow',
  })
  const rows = await res.json<{ image: string }>()
  if (!rows.length || !rows[0].image) return null
  const bytes = Buffer.from(rows[0].image, 'base64')
  const contentType = validateAvatarBytes(bytes)
  return contentType ? { bytes, contentType } : null
}

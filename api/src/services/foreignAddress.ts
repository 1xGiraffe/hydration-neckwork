import { accountIcon } from './omniwatchIdentity.ts'
import { base58Decode, base58Encode } from './chainPrimitives.ts'
import { base58Check, nearAccountUrl } from './nearBridge.ts'
import type { AccountRef } from './explorerService.ts'

// An address on a chain without Hydration accounts, as a user tag holds it: the chain's
// name in front of the address in that chain's own form: `solana:<base58>`, `sui:0x<64 hex>`,
// `near:<account name>` or `zcash:<transparent address>`. The name is part of the id because
// the address alone does not say its chain: a Sui address and a raw AccountId32 are both 0x
// and 64 hex digits.
export type ForeignChain = 'solana' | 'sui' | 'near' | 'zcash'
/** `seed` is what the address's icon is drawn from, the same as on its cross-chain pill. */
export interface ForeignAddress { chain: ForeignChain; id: string; address: string; seed: string }

const CHAINS: Record<ForeignChain, { name: string; url: (address: string) => string }> = {
  solana: { name: 'Solana', url: a => `https://orbmarkets.io/address/${encodeURIComponent(a)}` },
  sui: { name: 'Sui', url: a => `https://suiscan.xyz/mainnet/account/${encodeURIComponent(a)}` },
  near: { name: 'NEAR', url: nearAccountUrl },
  zcash: { name: 'Zcash', url: a => `https://blockchair.com/zcash/address/${encodeURIComponent(a)}` },
}
const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString('hex')}`

function solana(text: string): ForeignAddress | null {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text)) return null
  const bytes = base58Decode(text)
  return bytes?.length === 32 ? { chain: 'solana', id: `solana:${text}`, address: text, seed: hex(bytes) } : null
}
function sui(text: string): ForeignAddress | null {
  const address = text.toLowerCase()
  return /^0x[0-9a-f]{64}$/.test(address) ? { chain: 'sui', id: `sui:${address}`, address, seed: address } : null
}
// A NEAR account is a name (`alice.near`) or the 64 hex digits of its key, without 0x.
function near(text: string): ForeignAddress | null {
  const address = text.toLowerCase()
  return address.length >= 2 && address.length <= 64 && /^[a-z0-9]+([-_.][a-z0-9]+)*$/.test(address)
    ? { chain: 'near', id: `near:${address}`, address, seed: address } : null
}
// A transparent Zcash address: t1 or t3, with a checksum. A shielded one is never named by a
// transfer, so there would be nothing for it to match.
function zcash(text: string): ForeignAddress | null {
  if (!/^t[13][1-9A-HJ-NP-Za-km-z]{33}$/.test(text)) return null
  const bytes = base58Decode(text)
  return bytes?.length === 26 && base58Check(bytes.subarray(0, 22)) === text ? { chain: 'zcash', id: `zcash:${text}`, address: text, seed: text } : null
}
const READ: Record<ForeignChain, (text: string) => ForeignAddress | null> = { solana, sui, near, zcash }

/**
 * The foreign address a text names, or null. Recognised bare: a Solana address (base58 of
 * exactly 32 bytes, which no SS58 is), a Zcash one, and a NEAR account that ends in .near or
 * .tg or is 64 hex digits without 0x; any other NEAR name needs its `near:` prefix. So does
 * a Sui address its `sui:` here; a bare one is told from a raw AccountId32 by what Hydration
 * knows of it (`bareSuiAddresses`).
 */
export function parseForeignAddress(input: string): ForeignAddress | null {
  const text = input.trim()
  const named = /^(solana|sui|near|zcash):(.*)$/is.exec(text)
  if (named) return READ[named[1].toLowerCase() as ForeignChain](named[2])
  return solana(text) ?? zcash(text) ?? (/\.(near|tg)$|^[0-9a-f]{64}$/i.test(text) ? near(text) : null)
}

/** Whether a stored tag member is an address on another chain rather than a Hydration account. */
export const isForeignMember = (id: string): boolean => /^(solana|sui|near|zcash):/.test(id)

/** The tag member id of a 32-byte account on Solana or Sui, as a cross-chain transfer names it. */
export function foreignMemberId(chain: 'solana' | 'sui', bytes: string): string {
  return chain === 'sui' ? `sui:${bytes.toLowerCase()}` : `solana:${base58Encode(Buffer.from(bytes.slice(2), 'hex'))}`
}

export interface ForeignAccountRef extends AccountRef { foreign: { chain: string; url: string } }

/** A foreign tag member as a display ref: its own address and explorer, the icon its cross-chain pill has. */
export function foreignMemberRef(id: string): ForeignAccountRef {
  const at = parseForeignAddress(id)
  const chain = at ? CHAINS[at.chain] : null
  const address = at?.address ?? id
  const icon = accountIcon(at?.seed ?? id)
  return {
    accountId: id, address, emoji: icon.emoji, emojiName: icon.emojiName, emojiUrl: icon.emojiUrl,
    tag: null, identity: null, profile: null,
    foreign: { chain: chain?.name ?? '', url: chain?.url(address) ?? '' },
  }
}

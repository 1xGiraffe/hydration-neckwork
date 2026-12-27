import { accountIcon } from './omniwatchIdentity.ts'
import { base58Decode, base58Encode } from './chainPrimitives.ts'
import type { AccountRef } from './explorerService.ts'

// An address on a chain without Hydration accounts, as a user tag holds it: the chain's
// name in front of the address in that chain's own form, `solana:<base58>` or
// `sui:0x<64 hex>`. The name is part of the id because the address alone does not say its
// chain: a Sui address and a raw AccountId32 are both 0x and 64 hex digits.
export type ForeignChain = 'solana' | 'sui'
export interface ForeignAddress { chain: ForeignChain; id: string; address: string; bytes: string }

const CHAINS: Record<ForeignChain, { name: string; url: (address: string) => string }> = {
  solana: { name: 'Solana', url: a => `https://orbmarkets.io/address/${encodeURIComponent(a)}` },
  sui: { name: 'Sui', url: a => `https://suiscan.xyz/mainnet/account/${encodeURIComponent(a)}` },
}
const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString('hex')}`

function solana(text: string): ForeignAddress | null {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text)) return null
  const bytes = base58Decode(text)
  return bytes?.length === 32 ? { chain: 'solana', id: `solana:${text}`, address: text, bytes: hex(bytes) } : null
}
function sui(text: string): ForeignAddress | null {
  const address = text.toLowerCase()
  return /^0x[0-9a-f]{64}$/.test(address) ? { chain: 'sui', id: `sui:${address}`, address, bytes: address } : null
}

/**
 * The foreign address a text names, or null. A Solana address is recognised bare: base58 of
 * exactly 32 bytes, which no SS58 is. A Sui address needs its `sui:` prefix here; a bare one
 * is told from a raw AccountId32 by what Hydration knows of it (`bareSuiAddresses`).
 */
export function parseForeignAddress(input: string): ForeignAddress | null {
  const text = input.trim()
  const named = /^(solana|sui):(.*)$/is.exec(text)
  if (!named) return solana(text)
  return named[1].toLowerCase() === 'sui' ? sui(named[2]) : solana(named[2])
}

/** Whether a stored tag member is an address on another chain rather than a Hydration account. */
export const isForeignMember = (id: string): boolean => id.startsWith('solana:') || id.startsWith('sui:')

/** The tag member id of a 32-byte account on Solana or Sui, as a cross-chain transfer names it. */
export function foreignMemberId(chain: ForeignChain, bytes: string): string {
  return chain === 'sui' ? `sui:${bytes.toLowerCase()}` : `solana:${base58Encode(Buffer.from(bytes.slice(2), 'hex'))}`
}

export interface ForeignAccountRef extends AccountRef { foreign: { chain: string; url: string } }

/** A foreign tag member as a display ref: its own address and explorer, the icon its cross-chain pill has. */
export function foreignMemberRef(id: string): ForeignAccountRef {
  const at = parseForeignAddress(id)
  const chain = at ? CHAINS[at.chain] : null
  const address = at?.address ?? id
  const icon = accountIcon(at?.bytes ?? id)
  return {
    accountId: id, address, emoji: icon.emoji, emojiName: icon.emojiName, emojiUrl: icon.emojiUrl,
    tag: null, identity: null, profile: null,
    foreign: { chain: chain?.name ?? '', url: chain?.url(address) ?? '' },
  }
}

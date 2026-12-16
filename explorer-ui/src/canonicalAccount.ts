// Whether an account URL already names the account in the form the api answers
// as canonical (`evmAddress ?? ss58Polkadot` of its detail), decided from the
// string alone, so the account page can start its per-account reads beside the
// detail instead of after it. It must never say yes to a spelling the detail then
// redirects: the page would read every tab twice, once per spelling.
//
// The api's rules (api/src/services/addressIdentity.ts `normalizeAddress`, and
// `resolveRelatedAccounts` in explorerService.ts):
// - a 32-byte account whose bytes are "ETH\0" + H160 + 8 zero bytes is the EVM
//   form of that H160, shown as the H160 (or, for a module/sovereign truncation,
//   as the real account): never its SS58;
// - any other 32-byte account is shown as its Polkadot SS58 (prefix 0);
// - an H160 is re-anchored to a substrate account when an `EVMAccounts.Bound`
//   binding or a tagged derived account owns it, which only the api knows: no H160
//   is provably canonical here.
// So the one provable case is a valid prefix-0 SS58 of a non-EVM account. Base58
// spells a byte string one way only, so a valid one is its own re-encoding.
//
// Pure and dependency-free: the account page must not pull the SS58 library
// (dedot) into its chunk for one checksum.
//
// The other way to know is to have been told: a detail the page already holds
// (the one for the spelling it redirected from) names the canonical form, which
// the api answers with the same one, so the redirect's target can keep the reads
// the first spelling started (`canonicalNamedByDetail`). Only that fact carries
// over, not the detail: it echoes the spelling asked for (`input`), so the target
// still reads its own. (The two imports below are types only.)

import type { QueryClient } from '@tanstack/react-query'
import type { AddressDetail } from './types'

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
// "SS58PRE", hashed in front of the payload for the checksum.
const SS58_CONTEXT = [0x53, 0x53, 0x35, 0x38, 0x50, 0x52, 0x45]
const ETH_MARKER = [0x45, 0x54, 0x48, 0x00]

function base58Decode(value: string): Uint8Array | null {
  let n = 0n
  for (const c of value) {
    const i = BASE58.indexOf(c)
    if (i < 0) return null
    n = n * 58n + BigInt(i)
  }
  const digits: number[] = []
  while (n > 0n) { digits.unshift(Number(n % 256n)); n /= 256n }
  let leading = 0
  for (const c of value) { if (c !== '1') break; leading++ }
  return new Uint8Array([...new Array<number>(leading).fill(0), ...digits])
}

const MASK = (1n << 64n) - 1n
const IV = [
  0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
]
const SIGMA = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
  [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
  [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
  [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
  [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
]
const rotr = (x: bigint, n: bigint): bigint => ((x >> n) | (x << (64n - n))) & MASK

/** BLAKE2b-512 (RFC 7693, unkeyed) of a message of at most one 128-byte block. */
export function blake2b512SingleBlock(message: Uint8Array): Uint8Array {
  if (message.length > 128) throw new RangeError('one block at most')
  const m: bigint[] = []
  for (let w = 0; w < 16; w++) {
    let word = 0n
    for (let b = 7; b >= 0; b--) word = (word << 8n) | BigInt(message[w * 8 + b] ?? 0)
    m.push(word)
  }
  const h = [...IV]
  h[0] ^= 0x01010040n   // digest length 64, no key, fanout and depth 1
  const v = [...h, ...IV]
  v[12] ^= BigInt(message.length)
  v[14] ^= MASK          // the last block
  const g = (a: number, b: number, c: number, d: number, x: bigint, y: bigint) => {
    v[a] = (v[a] + v[b] + x) & MASK; v[d] = rotr(v[d] ^ v[a], 32n)
    v[c] = (v[c] + v[d]) & MASK;     v[b] = rotr(v[b] ^ v[c], 24n)
    v[a] = (v[a] + v[b] + y) & MASK; v[d] = rotr(v[d] ^ v[a], 16n)
    v[c] = (v[c] + v[d]) & MASK;     v[b] = rotr(v[b] ^ v[c], 63n)
  }
  for (let r = 0; r < 12; r++) {
    const s = SIGMA[r % 10]
    g(0, 4, 8, 12, m[s[0]], m[s[1]]); g(1, 5, 9, 13, m[s[2]], m[s[3]])
    g(2, 6, 10, 14, m[s[4]], m[s[5]]); g(3, 7, 11, 15, m[s[6]], m[s[7]])
    g(0, 5, 10, 15, m[s[8]], m[s[9]]); g(1, 6, 11, 12, m[s[10]], m[s[11]])
    g(2, 7, 8, 13, m[s[12]], m[s[13]]); g(3, 4, 9, 14, m[s[14]], m[s[15]])
  }
  const out = new Uint8Array(64)
  for (let i = 0; i < 8; i++) {
    let word = h[i] ^ v[i] ^ v[i + 8]
    for (let b = 0; b < 8; b++) { out[i * 8 + b] = Number(word & 0xffn); word >>= 8n }
  }
  return out
}

/**
 * The address itself when it is provably the canonical spelling the account's
 * detail will answer with (a valid prefix-0 SS58 of a non-EVM account), else null:
 * every other spelling (another prefix, an EVM account's SS58, any H160, a raw
 * account id, anything invalid) waits for the detail to say.
 */
export function provenCanonicalAddress(address: string): string | null {
  // Prefix 0 is a leading zero byte, so it is the one SS58 starting with "1" (an
  // account starting with zero bytes spells more of them, and runs shorter).
  if (!/^1[1-9A-HJ-NP-Za-km-z]{1,50}$/.test(address)) return null
  const bytes = base58Decode(address)
  if (!bytes || bytes.length !== 35 || bytes[0] !== 0) return null
  const checksum = blake2b512SingleBlock(new Uint8Array([...SS58_CONTEXT, ...bytes.subarray(0, 33)]))
  if (checksum[0] !== bytes[33] || checksum[1] !== bytes[34]) return null
  const account = bytes.subarray(1, 33)
  const evmForm = ETH_MARKER.every((b, i) => account[i] === b) && account.subarray(24).every(b => b === 0)
  return evmForm ? null : address
}

function base58Encode(bytes: Uint8Array): string {
  let n = 0n
  for (const b of bytes) n = n * 256n + BigInt(b)
  let out = ''
  while (n > 0n) { out = BASE58[Number(n % 58n)] + out; n /= 58n }
  for (const b of bytes) { if (b !== 0) break; out = '1' + out }
  return out
}

/** The Polkadot (prefix 0) SS58 of a 32-byte account. */
function polkadotSs58(account: Uint8Array): string {
  const payload = new Uint8Array([0, ...account])
  const checksum = blake2b512SingleBlock(new Uint8Array([...SS58_CONTEXT, ...payload]))
  return base58Encode(new Uint8Array([...payload, checksum[0], checksum[1]]))
}

// The api's SS58 decode (omniwatchIdentity ss58AccountIdBytes): any prefix, one byte
// below 64 and two from there, a 32-byte payload and a valid checksum.
function ss58AccountBytes(value: string): Uint8Array | null {
  if (!/^[1-9A-HJ-NP-Za-km-z]{1,60}$/.test(value)) return null
  const decoded = base58Decode(value)
  if (!decoded || decoded.length < 35) return null
  const prefixLength = decoded[0] < 64 ? 1 : 2
  if (decoded.length !== prefixLength + 32 + 2) return null
  const checksum = blake2b512SingleBlock(new Uint8Array([...SS58_CONTEXT, ...decoded.subarray(0, prefixLength + 32)]))
  if (checksum[0] !== decoded[prefixLength + 32] || checksum[1] !== decoded[prefixLength + 33]) return null
  return decoded.subarray(prefixLength, prefixLength + 32)
}

function hexBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

// A module, sibling or parachain account truncated to 20 bytes (addressIdentity
// RESERVED_H160_PREFIXES): its real account is those bytes and 12 zero bytes.
const RESERVED_H160_HEADS = ['modl', 'sibl', 'para'].map(s => [...s].map(c => c.charCodeAt(0)))
function reservedAccountOf(h160: Uint8Array): Uint8Array | null {
  if (!RESERVED_H160_HEADS.some(head => head.every((b, i) => h160[i] === b))) return null
  const out = new Uint8Array(32)
  out.set(h160)
  return out
}

/**
 * The canonical spelling of an account (`evmAddress ?? ss58Polkadot` of its detail)
 * when the string alone decides it, else null. Every account the api reads as a
 * SUBSTRATE account is decided: any SS58 (any prefix) or raw account id of a non-EVM
 * account, and a module/sovereign truncation however it is spelled (an H160, or the
 * EVM form of one), all canonical as the Polkadot SS58 of the 32-byte account. An
 * EVM account (an H160, or the ETH-marker form) is not: a binding or a tagged
 * derived account can re-anchor it, which only the api knows. The account page
 * redirects a decided spelling before reading anything, so a non-canonical URL
 * costs no detail read under the spelling it leaves.
 */
export function derivedCanonicalAddress(address: string): string | null {
  if (/^0x[0-9a-fA-F]{40}$/.test(address)) {
    const reserved = reservedAccountOf(hexBytes(address.slice(2)))
    return reserved ? polkadotSs58(reserved) : null
  }
  const account = /^(0x)?[0-9a-fA-F]{64}$/.test(address) ? hexBytes(address.slice(address.length - 64)) : ss58AccountBytes(address)
  if (!account) return null
  const evmForm = ETH_MARKER.every((b, i) => account[i] === b) && account.subarray(24).every(b => b === 0)
  if (evmForm) {
    const reserved = reservedAccountOf(account.subarray(4, 24))
    return reserved ? polkadotSs58(reserved) : null
  }
  return polkadotSs58(account)
}

/**
 * Seeds the detail an alias spelling's read returned under the canonical spelling
 * the page is about to redirect to, so the target renders from it instead of
 * reading it again. The api answers every spelling of an account with the same
 * detail (it is cached by account id); only `input` echoes the spelling asked.
 * A canonical key that already holds a detail is left as it is.
 */
export function seedCanonicalDetail(client: QueryClient, detail: AddressDetail): void {
  const canonical = detail.evmAddress ?? detail.ss58Polkadot
  if (!canonical || client.getQueryData(['address', canonical]) !== undefined) return
  client.setQueryData<AddressDetail>(['address', canonical], { ...detail, input: canonical })
}

/**
 * The address itself when an address detail in the cache (`['address', <any
 * spelling>]`, the full detail, never a hover summary) names it as its account's
 * canonical form, else null. This is the server's word, so it covers what the
 * string cannot prove: an H160, or any spelling a binding re-anchors.
 */
export function canonicalNamedByDetail(client: QueryClient, address: string): string | null {
  const named = client.getQueriesData<AddressDetail>({ queryKey: ['address'] })
    .some(([key, detail]) => key.length === 2 && !!detail && (detail.evmAddress ?? detail.ss58Polkadot) === address)
  return named ? address : null
}

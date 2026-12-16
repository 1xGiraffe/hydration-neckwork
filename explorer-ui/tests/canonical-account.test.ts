import { describe, expect, it } from 'vitest'
import { blake2AsU8a, encodeAddress } from 'dedot/utils'
import { normalizeAddress } from '../../api/src/services/addressIdentity'
import { QueryClient } from '@tanstack/react-query'
import { blake2b512SingleBlock, derivedCanonicalAddress, provenCanonicalAddress, seedCanonicalDetail } from '../src/canonicalAccount'
import type { AddressDetail } from '../src/types'

// The account page starts its per-account reads from the URL only when the URL is
// already the spelling the api's detail answers as canonical; any other spelling
// is redirected by the page once the detail arrives, and reading it early would
// read every tab twice. The decision must therefore agree with the api's own
// normalisation (api/src/services/addressIdentity.ts, imported here: the api image
// cannot import the UI) on every spelling of every kind of account.

const hex = (bytes: Uint8Array): string => '0x' + [...bytes].map(b => b.toString(16).padStart(2, '0')).join('')
const ascii = (s: string): number[] => [...s].map(c => c.charCodeAt(0))

// A deterministic byte stream (xorshift), so the cases are the same on every run.
function bytesFrom(seed: number, length: number): Uint8Array {
  let x = seed || 1
  const out = new Uint8Array(length)
  for (let i = 0; i < length; i++) {
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5
    out[i] = x & 0xff
  }
  return out
}

const account = (head: number[], fill = 0): Uint8Array => {
  const out = new Uint8Array(32).fill(fill)
  out.set(head)
  return out
}
const evmForm = (h160: Uint8Array): Uint8Array => account([...ascii('ETH'), 0, ...h160])

// Kinds of 32-byte account the api treats differently.
const ACCOUNTS: Record<string, Uint8Array> = {
  'omnipool pallet account': account(ascii('modlomnipool')),
  'treasury pallet account': account(ascii('modlpy/trsry')),
  'sibling parachain sovereign account': account([...ascii('sibl'), 0xd0, 0x07]),
  'all-zero account': new Uint8Array(32),
  'account with leading zero bytes': account([0, 0, 0, 7], 0x11),
  'EVM account (ETH marker, H160, zero tail)': evmForm(bytesFrom(7, 20)),
  'EVM form of a pallet account': evmForm(account(ascii('modlomnipool')).subarray(0, 20)),
  'ETH marker with a non-zero tail (an ordinary account)': account([...ascii('ETH'), 0], 0x22),
  ...Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`random account ${i}`, bytesFrom(1000 + i, 32)])),
}

function spellings(bytes: Uint8Array): Record<string, string> {
  const polkadot = encodeAddress(bytes, 0)
  // One base58 character changed: a valid shape whose checksum no longer holds.
  const typo = polkadot.slice(0, 20) + (polkadot[20] === 'z' ? 'y' : 'z') + polkadot.slice(21)
  const h160 = hex(bytes.subarray(0, 20))
  return {
    'polkadot ss58': polkadot,
    'hydration ss58': encodeAddress(bytes, 63),
    'generic ss58': encodeAddress(bytes, 42),
    'polkadot ss58 with a typo': typo,
    'raw account id': hex(bytes),
    'h160 lowercase': h160,
    'h160 uppercase hex': '0x' + h160.slice(2).toUpperCase(),
  }
}

describe('provenCanonicalAddress', () => {
  it('agrees with the api on every spelling of every kind of account', () => {
    for (const [kind, bytes] of Object.entries(ACCOUNTS)) {
      for (const [spelling, address] of Object.entries(spellings(bytes))) {
        const norm = normalizeAddress(address)
        // H160s are never provable from the string: a bound or tagged-derived one is
        // re-anchored to its substrate account by the api's alias directory.
        const apiCanonical = norm && norm.kind === 'substrate' && !/^0x[0-9a-fA-F]{40}$/.test(address) ? norm.ss58Polkadot : null
        const expected = apiCanonical === address ? address : null
        expect(provenCanonicalAddress(address), `${kind}, ${spelling}`).toBe(expected)
      }
    }
  })

  it('takes the polkadot ss58 of an ordinary account and nothing an evm account or another prefix spells', () => {
    const omnipool = encodeAddress(ACCOUNTS['omnipool pallet account'], 0)
    expect(provenCanonicalAddress(omnipool)).toBe(omnipool)
    // The SS58 of an EVM-derived account: its canonical form is the H160.
    const evm = ACCOUNTS['EVM account (ETH marker, H160, zero tail)']
    expect(normalizeAddress(encodeAddress(evm, 0))?.evmAddress).toBe(hex(evm.subarray(4, 24)))
    expect(provenCanonicalAddress(encodeAddress(evm, 0))).toBeNull()
    expect(provenCanonicalAddress(hex(evm.subarray(4, 24)))).toBeNull()
    expect(provenCanonicalAddress(encodeAddress(ACCOUNTS['omnipool pallet account'], 63))).toBeNull()
    for (const junk of ['', '1', '1'.repeat(48), 'not an address', `${omnipool} `]) expect(provenCanonicalAddress(junk)).toBeNull()
  })
})

// The account page redirects a spelling whose canonical form the string decides
// BEFORE reading anything, so that decision must be the api's on every spelling: a
// wrong one would send the reader to another account's page.
describe('derivedCanonicalAddress', () => {
  it('names exactly the canonical form the api answers for every substrate account, and nothing for an EVM one', () => {
    for (const [kind, bytes] of Object.entries(ACCOUNTS)) {
      for (const [spelling, address] of Object.entries(spellings(bytes))) {
        const norm = normalizeAddress(address)
        // A substrate account is canonical as its Polkadot SS58 whatever spelled it; an
        // EVM one may be re-anchored by a binding the string cannot see.
        const expected = norm && norm.kind === 'substrate' ? norm.ss58Polkadot : null
        expect(derivedCanonicalAddress(address), `${kind}, ${spelling}`).toBe(expected)
      }
    }
  })

  it('decides the other spellings the api accepts: a bare account id, a two-byte prefix, a truncated module account', () => {
    const omnipool = ACCOUNTS['omnipool pallet account']
    const canonical = encodeAddress(omnipool, 0)
    expect(derivedCanonicalAddress(hex(omnipool).slice(2))).toBe(canonical)
    expect(normalizeAddress(hex(omnipool).slice(2))?.ss58Polkadot).toBe(canonical)
    const twoBytePrefix = encodeAddress(ACCOUNTS['random account 3'], 1284)
    expect(derivedCanonicalAddress(twoBytePrefix)).toBe(normalizeAddress(twoBytePrefix)?.ss58Polkadot)
    // The H160 the runtime truncates the Omnipool's account to is that account.
    expect(derivedCanonicalAddress(hex(omnipool.subarray(0, 20)))).toBe(canonical)
    for (const junk of ['', '0x', '0x' + '1'.repeat(63), 'not an address', `${canonical} `]) expect(derivedCanonicalAddress(junk)).toBeNull()
  })

  it('agrees with provenCanonicalAddress where the URL already is the canonical form', () => {
    for (const bytes of Object.values(ACCOUNTS)) {
      for (const address of Object.values(spellings(bytes))) {
        const derived = derivedCanonicalAddress(address)
        expect(provenCanonicalAddress(address)).toBe(derived === address ? address : null)
      }
    }
  })
})

describe('seedCanonicalDetail', () => {
  const detail = { input: '0xalias', evmAddress: null, ss58Polkadot: '1canonical', accountId: '0x01' } as unknown as AddressDetail
  it('files an alias spelling\'s detail under the canonical spelling the page redirects to', () => {
    const client = new QueryClient()
    seedCanonicalDetail(client, detail)
    expect(client.getQueryData(['address', '1canonical'])).toEqual({ ...detail, input: '1canonical' })
  })
  it('never replaces a detail the canonical key already holds', () => {
    const client = new QueryClient()
    const own = { ...detail, input: '1canonical', portfolioUsd: 7 }
    client.setQueryData(['address', '1canonical'], own)
    seedCanonicalDetail(client, detail)
    expect(client.getQueryData(['address', '1canonical'])).toBe(own)
  })
})

describe('blake2b512SingleBlock', () => {
  it('matches the reference BLAKE2b-512 for every one-block length', () => {
    for (let length = 0; length <= 128; length++) {
      const message = bytesFrom(length + 1, length)
      expect(hex(blake2b512SingleBlock(message)), `length ${length}`).toBe(hex(blake2AsU8a(message, 512)))
    }
  })
})

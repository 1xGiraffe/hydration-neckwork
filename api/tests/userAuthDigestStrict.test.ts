import { beforeAll, describe, expect, it } from 'vitest'
import {
  blake2AsU8a, cryptoWaitReady, ed25519PairFromSeed, ed25519Sign, encodeAddress, ethereumEncode,
  randomAsU8a, secp256k1PairFromSeed, secp256k1Sign, sr25519PairFromSeed, sr25519Sign,
} from '@polkadot/util-crypto'
import { stringToU8a, u8aConcat, u8aToHex, u8aWrapBytes } from '@polkadot/util'
import { buildLoginMessage, createChallenge, resetUserAuthForTests, verifySignedLogin, HYDRATION_EVM_CHAIN_ID } from '../src/services/userAuthService.ts'

beforeAll(async () => { await cryptoWaitReady() })

const statement = (address: string) => buildLoginMessage('explorer.example.org', address, address, 'a'.repeat(32), '2026-12-01T10:00:00.000Z', '2026-12-01T10:15:00.000Z')

describe('the login digest is accepted only as the exact signed value', () => {
  it('accepts a bare digest signature and refuses one over <Bytes>digest</Bytes>', () => {
    const ed = ed25519PairFromSeed(randomAsU8a(32))
    const sr = sr25519PairFromSeed(randomAsU8a(32))
    for (const [address, signWith] of [
      [encodeAddress(ed.publicKey, 0), (m: Uint8Array) => ed25519Sign(m, ed)],
      [encodeAddress(sr.publicKey, 0), (m: Uint8Array) => sr25519Sign(m, sr)],
    ] as const) {
      const msg = statement(address)
      const digest = blake2AsU8a(u8aWrapBytes(msg), 256)
      const prefix = new Uint8Array([address === encodeAddress(ed.publicKey, 0) ? 0 : 1])
      expect(verifySignedLogin(msg, address, u8aToHex(u8aConcat(prefix, signWith(digest)))), 'bare digest').toBe(true)
      expect(verifySignedLogin(msg, address, u8aToHex(signWith(digest))), 'bare digest, no prefix').toBe(true)
      expect(verifySignedLogin(msg, address, u8aToHex(u8aConcat(prefix, signWith(u8aWrapBytes(digest))))), 'wrapped digest').toBe(false)
      expect(verifySignedLogin(msg, address, u8aToHex(signWith(u8aWrapBytes(stringToU8a(msg))))), 'readable statement').toBe(true)
    }
  })
})

describe('an EVM login challenge is a Sign-In with Ethereum message', () => {
  it('names the domain, the checksummed address, the uri, the chain and the nonce in order', () => {
    resetUserAuthForTests()
    const pair = secp256k1PairFromSeed(randomAsU8a(32))
    const address = ethereumEncode(pair.publicKey)
    const challenge = createChallenge('explorer.example.org', address.toLowerCase())!
    const lines = challenge.message.split('\n')
    expect(lines[0]).toBe('explorer.example.org wants you to sign in with your Ethereum account:')
    expect(lines[1]).toBe(address)
    expect(lines[2]).toBe('')
    expect(lines[3]).toMatch(/^[\x20-\x7e]+$/)
    expect(lines.slice(4)).toEqual([
      '',
      'URI: https://explorer.example.org',
      'Version: 1',
      `Chain ID: ${HYDRATION_EVM_CHAIN_ID}`,
      `Nonce: ${challenge.nonce}`,
      expect.stringMatching(/^Issued At: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
      expect.stringMatching(/^Expiration Time: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
    ])
    const bytes = stringToU8a(challenge.message)
    const sig = secp256k1Sign(u8aConcat(stringToU8a(`\x19Ethereum Signed Message:\n${bytes.length}`), bytes), pair, 'keccak')
    expect(verifySignedLogin(challenge.message, address.toLowerCase(), u8aToHex(sig))).toBe(true)
  })

  it('keeps the readable statement for a substrate address', () => {
    resetUserAuthForTests()
    const pair = sr25519PairFromSeed(randomAsU8a(32))
    const challenge = createChallenge('explorer.example.org', encodeAddress(pair.publicKey, 0))!
    expect(challenge.message.split('\n')[0]).toBe('explorer.example.org wants you to sign in')
  })
})

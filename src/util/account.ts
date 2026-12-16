import { u8aConcat, stringToU8a } from '@polkadot/util'
import { blake2AsU8a } from '@polkadot/util-crypto'

// Substrate PalletId to AccountId32 derivation using AccountIdConversion trait.
// Concatenates "modl" prefix (4 bytes) + palletId (8 bytes) + zero-pad to 32 bytes.
// Returns raw concatenation directly -- into_account_truncating does NOT hash.
export function derivePalletAccount(palletId: string): Uint8Array {
  const palletIdBytes = stringToU8a(palletId)
  if (palletIdBytes.length !== 8) {
    throw new Error(`PalletId must be exactly 8 bytes, got ${palletIdBytes.length}`)
  }

  const prefix = stringToU8a('modl')
  const zeroPadding = new Uint8Array(20)
  const preimage = u8aConcat(prefix, palletIdBytes, zeroPadding)

  return preimage
}

let cachedOmnipoolAccount: Uint8Array | null = null

export function deriveOmnipoolAccount(): Uint8Array {
  if (cachedOmnipoolAccount === null) {
    cachedOmnipoolAccount = derivePalletAccount('omnipool')
  }
  return cachedOmnipoolAccount
}

// Stableswap pool accounts use blake2_256(POOL_IDENTIFIER + poolId_u32_LE)
// where POOL_IDENTIFIER = b"sts" (from pallet_stableswap::POOL_IDENTIFIER)
export function deriveStableswapPoolAccount(poolId: number): Uint8Array {
  const identifier = stringToU8a('sts')
  const poolIdBytes = new Uint8Array(4)
  new DataView(poolIdBytes.buffer).setUint32(0, poolId, true)

  return blake2AsU8a(u8aConcat(identifier, poolIdBytes), 256)
}

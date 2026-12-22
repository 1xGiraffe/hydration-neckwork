// The far leg of an intent-placed cross-chain swap, as the order contract packs it
// (clickhouse/schema/029_xcswap_v2.sql). Everything the destination needs is in here, so
// what the swap was for is on chain and needs no quote service to say it.
//
//   u8  version (1)
//   20  owner
//   32  salt
//   u16 u8 u128 u128   settlement parameters, not shown anywhere
//   u64 deadline, epoch seconds
//   u8  recipient kind
//   20  refund address on Ethereum
//   u8 length + destination asset, in NEAR Intents' naming
//   u8 length + recipient, in the destination chain's own notation

export interface XcswapTerms {
  owner: string
  /** Epoch seconds; an order not swapped by then is refunded. */
  deadline: number
  refundTo: string
  /** NEAR Intents asset id, e.g. `nep141:zec.omft.near`. */
  destinationAsset: string
  recipient: string
}

const DEADLINE_AT = 1 + 20 + 32 + 2 + 1 + 16 + 16
const REFUND_AT = DEADLINE_AT + 8 + 1
const STRINGS_AT = REFUND_AT + 20

/** The terms, or null for bytes that are not version 1 or do not add up. */
export function decodeXcswapTerms(terms: string): XcswapTerms | null {
  const hex = terms.replace(/^0x/, '')
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(hex)) return null
  const bytes = Buffer.from(hex, 'hex')
  if (bytes[0] !== 1 || bytes.length < STRINGS_AT + 2) return null
  const text = (at: number): { value: string; next: number } | null => {
    const length = bytes[at]
    const end = at + 1 + (length ?? 0)
    if (!length || end > bytes.length) return null
    const value = bytes.subarray(at + 1, end).toString('utf8')
    // Asset ids and addresses are printable ASCII; anything else is a layout we do not know.
    return /^[\x21-\x7e]+$/.test(value) ? { value, next: end } : null
  }
  const asset = text(STRINGS_AT)
  const recipient = asset ? text(asset.next) : null
  if (!asset || !recipient) return null
  const deadline = bytes.readBigUInt64BE(DEADLINE_AT)
  if (deadline > BigInt(Number.MAX_SAFE_INTEGER)) return null
  return {
    owner: `0x${bytes.subarray(1, 21).toString('hex')}`,
    deadline: Number(deadline),
    refundTo: `0x${bytes.subarray(REFUND_AT, STRINGS_AT).toString('hex')}`,
    destinationAsset: asset.value,
    recipient: recipient.value,
  }
}

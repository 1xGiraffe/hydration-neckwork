import { createHash } from 'node:crypto'

const DIGITS = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
/** A 32-byte account id as the explorer writes it: its EVM address, or its Polkadot address; any other text as it is. */
export function displayAddress(id: string): string {
  if (!/^0x[0-9a-f]{64}$/i.test(id)) return id
  if (/^0x45544800[0-9a-f]{40}0{16}$/i.test(id)) return `0x${id.slice(10, 50)}`
  const body = Buffer.concat([Buffer.of(0), Buffer.from(id.slice(2), 'hex')])
  const bytes = Buffer.concat([body, createHash('blake2b512').update('SS58PRE').update(body).digest().subarray(0, 2)])
  let n = BigInt(`0x${bytes.toString('hex')}`), s = ''
  while (n > 0n) { s = DIGITS[Number(n % 58n)] + s; n /= 58n }
  for (const b of bytes) { if (b) break; s = `1${s}` }
  return s
}

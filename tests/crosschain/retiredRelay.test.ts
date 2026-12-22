import { describe, expect, it } from 'vitest'
import { matchFills, relayMessage, RETIRED_RELAY, type RelayFill, type RelayMessage } from '../../src/crosschain/retiredRelay.js'

const word = (v: string): string => v.padStart(64, '0')
const recipient = '455448008f6b274e80d0dc7a5274ea9696dadcef73b4515d0000000000000000'
const TOKEN = '60a3e35cc302bfa44cb288bc5a4f316fdb1adb42'

function signed(sequence: number, atSeconds: number, amount: bigint): string {
  const body = Buffer.concat([Buffer.alloc(51), Buffer.from(word(TOKEN) + word(amount.toString(16)) + recipient + word('3d4b'), 'hex')])
  body.writeUInt32BE(atSeconds, 0)
  body.writeUInt16BE(RETIRED_RELAY.chain, 8)
  Buffer.from(RETIRED_RELAY.emitter, 'hex').copy(body, 10)
  body.writeBigUInt64BE(BigInt(sequence), 42)
  const head = Buffer.from([1, 0, 0, 0, 5, 1])
  return Buffer.concat([head, Buffer.alloc(66), body]).toString('base64')
}
const message = (sequence: number, atSeconds: number, amount = 100_000n): RelayMessage => relayMessage({ vaa: signed(sequence, atSeconds, amount), txHash: 'ab'.repeat(32) })!
const fill = (height: number, atSeconds: number, amount = '100000'): RelayFill =>
  ({ height, eventIndex: 59, timeMs: atSeconds * 1000, token: '0x' + TOKEN, amount, recipient: '0x' + recipient, assetId: 44 })

describe('the relay route through Moonbeam', () => {
  it('reads token, amount and recipient from the signed message', () => {
    expect(message(2, 1_000)).toMatchObject({ id: `30/${RETIRED_RELAY.emitter}/2`, token: '0x' + TOKEN, amount: '100000', recipient: '0x' + recipient, txHash: '0x' + 'ab'.repeat(32) })
    expect(relayMessage({ vaa: 'AQ==', txHash: 'ab'.repeat(32) })).toBeNull()
  })

  it('gives each delivery its own earlier message, oldest first', () => {
    const matched = matchFills([fill(20, 5_000), fill(10, 3_000), fill(30, 9_000, '7')], [message(3, 2_500), message(2, 2_000), message(4, 6_000)])
    expect(matched.map(m => [m.fill.height, m.message.vaa.sequence])).toEqual([[10, '2'], [20, '3']])
  })
})

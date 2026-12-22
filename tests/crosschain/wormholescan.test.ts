import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { Transceivers } from '../../src/crosschain/transceivers.js'
import { messageFacts, operationFacts, signatureFacts } from '../../src/crosschain/wormholescan.js'

const operation = JSON.parse(readFileSync(new URL('./fixtures/wormholeOperation.json', import.meta.url), 'utf8')) as {
  id: string; vaa: { raw: string }; sourceChain: { timestamp: string; transaction: { txHash: string } }
}

const [, emitter] = operation.id.split('/')
const peers = new Transceivers(new Map([[2, [emitter]]]))

// A chain whose transfers are listed by emitter (NEAR) answers with bare signed messages.
describe('a message listed by its emitter', () => {
  const message = { id: operation.id, vaa: operation.vaa.raw, timestamp: operation.sourceChain.timestamp, txHash: operation.sourceChain.transaction.txHash }

  it('states the same send and the same signatures the operation does', () => {
    const [sent, vaa, ...rest] = messageFacts(message, peers)
    expect(rest).toEqual([])
    const [fromOperation, vaaOfOperation] = operationFacts(operation, peers)
    expect({ ...sent, detail: null }).toEqual({ ...fromOperation, detail: null })
    expect(vaa).toEqual(vaaOfOperation)
  })
  it('is nothing when its id is not the one it signed, or it is not a VAA', () => {
    expect(messageFacts({ ...message, id: `${message.id}1` }, peers)).toEqual([])
    expect(messageFacts({ ...message, vaa: 'AAAA' }, peers)).toEqual([])
    expect(messageFacts({}, peers)).toEqual([])
  })
})

describe('what an answer may not claim', () => {
  it('is no transfer from a contract Hydration has no route with, however well signed', () => {
    expect(operationFacts(operation, new Transceivers())).toEqual([])
    expect(operationFacts(operation, new Transceivers(new Map([[30, [emitter]]])))).toEqual([])
  })
  it('takes the time the guardians signed where the stated one is far from it', () => {
    const [sent, vaa] = operationFacts({ ...operation, sourceChain: { ...operation.sourceChain, timestamp: '2290-01-01T00:00:00Z' } }, peers)
    expect(sent.blockTimeMs).toBe(vaa.blockTimeMs)
  })
  it('counts each guardian once and never more than there are', () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ guardianAddr: `0x${(i % 30).toString(16).padStart(40, '0')}` }))
    expect(signatureFacts(operation.id, many, 1)).toHaveLength(19)
  })
  it('keeps no account text that is not an account', () => {
    const [sent] = operationFacts({ ...operation, sourceChain: { ...operation.sourceChain, from: 'x'.repeat(10_000) } }, peers)
    expect(sent.detail).not.toHaveProperty('senderNative')
  })
})

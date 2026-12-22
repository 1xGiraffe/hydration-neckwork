import type { Runtime } from '@subsquid/substrate-runtime'
import { describe, expect, it } from 'vitest'
import { outboundFacts, type DecodedEvent, type SubstrateBlock } from '../../src/crosschain/substrate.js'

const X = (...value: unknown[]) => ({ __kind: `X${value.length}`, value })
const sender = '0x' + '11'.repeat(32), recipient = '0x' + '22'.repeat(32)
const topic = '0x' + 'aa'.repeat(32), hash = '0x' + 'bb'.repeat(32)
const deposit = { __kind: 'DepositAsset', assets: {}, beneficiary: { parents: 0, interior: X({ __kind: 'AccountId32', id: recipient }) } }
const dot = [{ id: { parents: 1, interior: { __kind: 'Here' } }, fun: { __kind: 'Fungible', value: '7' } }]
const message = (...body: unknown[]) => ({ __kind: 'V5', value: [...body, { __kind: 'SetTopic', value: topic }] })
const toHydration = { recipient: 2034, hash, message: message({ __kind: 'ReserveAssetDeposited', value: dot }, deposit) }

const event = (index: number, name: string, args: unknown, extrinsicIndex: number | null = null): DecodedEvent => ({ index, name, args, extrinsicIndex })
const sent = (messageId: string, extrinsicIndex: number | null = null): DecodedEvent =>
  event(2, 'PolkadotXcm.Sent', { messageId, origin: { parents: 0, interior: X({ __kind: 'AccountId32', id: sender }) } }, extrinsicIndex)
const block = (...events: DecodedEvent[]): SubstrateBlock => ({ height: 5, hash: '0x05', timeMs: 1_000, events, extrinsics: ['0x00'] })
const runtime = { decodeExtrinsic: () => ({}) } as unknown as Runtime
const read = (b: SubstrateBlock, m = toHydration, named?: Set<string>) => outboundFacts(runtime, b, 'polkadot:2030', [m], true, named)

describe('what a chain sent toward Hydration', () => {
  it('names the sender of a send no extrinsic made', () => {
    const [fact] = read(block(event(1, 'XcmpQueue.XcmpMessageSent', { messageHash: hash }), sent(topic)))
    expect(fact).toMatchObject({ stage: 'sent', journeyId: topic, sender, recipient, txHash: '' })
  })

  it('knows the event by the message hash where the runtime names it so', () => {
    expect(read(block(event(1, 'XcmpQueue.XcmpMessageSent', { messageHash: hash }, 0), sent(hash, 0)))[0].sender).toBe(sender)
    expect(read(block(event(1, 'XcmpQueue.XcmpMessageSent', { messageHash: hash }), sent('0x' + 'cc'.repeat(32))))[0].sender).toBe('')
  })

  it('names the chain a passed-on message came from', () => {
    const processed = event(1, 'MessageQueue.Processed', { id: topic, origin: { __kind: 'Sibling', value: 2006 } })
    expect(read(block(processed, sent(topic)))[0]).toMatchObject({ stage: 'forwarded', originChain: 'polkadot:2006', sender: '' })
    const relayed = event(1, 'MessageQueue.Processed', { id: topic, origin: { __kind: 'Parent' } })
    expect(read(block(relayed))[0]).toMatchObject({ stage: 'forwarded', originChain: 'polkadot:0' })
  })

  it('keeps the name a message is known by when that is its hash', () => {
    const b = block(event(1, 'XcmpQueue.XcmpMessageSent', { messageHash: hash }, 0), sent(topic, 0))
    expect(read(b, { ...toHydration, recipient: 2006 }, new Set([hash]))[0]).toMatchObject({ journeyId: hash, stage: 'sent', sender })
  })

  it('takes a named message wherever it went next, and others only when they lead to Hydration', () => {
    const upward = { recipient: 0, hash, message: message({ __kind: 'WithdrawAsset', value: dot }, deposit) }
    const b = block(event(1, 'ParachainSystem.UpwardMessageSent', { messageHash: hash }, 0), sent(topic, 0))
    expect(read(b, upward)).toEqual([])
    expect(read(b, upward, new Set([topic]))[0]).toMatchObject({ stage: 'sent', sender, assets: [], recipient: '', detail: { via: 'polkadot:0' } })
  })
})

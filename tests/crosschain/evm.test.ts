import { describe, expect, it } from 'vitest'
import {
  decodeSnowbridgeV1, decodeSnowbridgeV2, nttReceiptFacts, snowbridgeReceiptFacts, snowbridgeV1Facts, TOPIC, wormholeFacts,
  type EvmLog,
} from '../../src/crosschain/evm.js'
import { Transceivers } from '../../src/crosschain/transceivers.js'
import { operationFacts, parseSignedVaa, signatureFacts } from '../../src/crosschain/wormholescan.js'
import snowbridgeLogs from './fixtures/snowbridgeLogs.json'
import fastRelayLogs from './fixtures/fastRelayLogs.json'
import operation from './fixtures/wormholeOperation.json'

const logs = snowbridgeLogs as EvmLog[]
const BA0C = '000000000000000000000000ba0cd32131b8206af4feb79a1a3aaf0aefe18b48'
const peers = new Transceivers(new Map([[2, [BA0C]]]))
const ctx = (chain: string) => () => ({ chain, timeMs: 1_797_934_000_000, finalized: true })

describe('Snowbridge gateway logs', () => {
  // Ethereum tx 0xf006…c39b: 5,142.893… LDO to Hydration, arrived in block 18,428,594 under
  // the message id this log names.
  it('reads a v1 transfer to Hydration, keyed by the id Hydration records on arrival', () => {
    const [fact, ...rest] = snowbridgeV1Facts(logs, ctx('ethereum:1'))
    expect(rest).toHaveLength(0)
    expect(fact).toMatchObject({
      journeyId: '0xa37773c48d782a17b5356f11595b5fe6c4e652dd2f3afc0516a7ace7db311e1c',
      stage: 'sent', protocol: 'snowbridge', originChain: 'ethereum:1', destChain: 'polkadot:2034',
      recipient: '0x7279fcf9694718e1234d102825dccaf332f0ea36edf1ca7c0358c4b68260d24b',
      assets: [{ id: '2/GlobalConsensus(Ethereum:1)/AccountKey20(0x5a98fcbea516cf06857215779fd812ca3bef1b32)', amount: '5142893170000000000000' }],
      blockHeight: 26_684_020,
    })
  })

  it('ignores v1 messages for another parachain, other commands and cut-off payloads', () => {
    const payload = '000100000000000000015a98fcbea516cf06857215779fd812ca3bef1b3201f2070000' + '11'.repeat(32) + '00'.repeat(16) + '01' + '00'.repeat(15) + '00'.repeat(16)
    expect(decodeSnowbridgeV1(payload)?.assets[0].amount).toBe('1')
    expect(decodeSnowbridgeV1(payload.replace('f2070000', 'e8030000'))).toBeNull()
    expect(decodeSnowbridgeV1('0001000000000000000000' + payload.slice(22))).toBeNull()
    expect(decodeSnowbridgeV1(payload.slice(0, 90))).toBeNull()
    expect(decodeSnowbridgeV1('')).toBeNull()
  })

  it('reads a v2 payload: value, tokens and the program that says where it goes', () => {
    const log = logs.find(l => l.transactionHash.startsWith('0xcb411c6a'))!
    const message = decodeSnowbridgeV2(log.data)!
    expect(message.nonce).toBe('1910')
    expect(message.xcm.startsWith('0x0518')).toBe(true)
    expect(message.xcm.endsWith('d684a2473f190460c42043ec58ea52da2de84fb7897c9531043c3ca3940cde96')).toBe(true)
    // Credited on Hydration in block 18,378,679 as 999917000000000000; the ether pays for execution.
    expect(message.assets).toEqual([
      { id: '2/GlobalConsensus(Ethereum:1)/AccountKey20(0x45804880de22913dafe09f4980848ece6ecbaf78)', amount: '999917000000000000' },
      { id: '2/GlobalConsensus(Ethereum:1)', amount: '696130091032' },
    ])
    expect(decodeSnowbridgeV2(log.data.slice(0, 400))).toBeNull()
  })

  it('reads receipts of both versions, failed ones included', () => {
    const facts = snowbridgeReceiptFacts(logs, ctx('ethereum:1'), null)
    expect(facts.map(f => [f.journeyId, f.ok, f.detail.version])).toEqual([
      ['0x1e6fbe07c3a77fbe166e06bf3bea06c8426d7a5ee867da8271731f96d2ff985a', true, 2],
      ['0x3f88f73a95d36860ed3d3d18a1cde18c9d4518558a4259cbbc5e9adeb01c1338', true, 1],
    ])
    const failed = { ...logs.find(l => l.topics[0] === TOPIC.snowbridgeV2In)! }
    failed.data = failed.data.slice(0, 66) + '0'.repeat(64) + failed.data.slice(130)
    expect(snowbridgeReceiptFacts([failed], ctx('ethereum:1'), null)[0].ok).toBe(false)
  })
})

describe('Wormhole messages', () => {
  // One Ethereum transaction publishes the relay's fast message and the transfer that settles it.
  it('tells a fast delivery from the transfer that later settles it', () => {
    const emitters = (fastRelayLogs as EvmLog[]).map(l => l.topics[1]?.slice(2))
    const facts = wormholeFacts(fastRelayLogs as EvmLog[], 2, ctx('ethereum:1'), emitters)
    const fast = facts.find(f => f.protocol === 'basejump')!
    const settlement = facts.find(f => f.protocol === 'wormhole')!
    expect(facts).toHaveLength(2)
    expect(fast.journeyId).toMatch(/^2\/0{24}a72e2bf29c840eb93adbb9ee1aa41580f01c9944\/\d+$/)
    expect(fast.detail.settledBy).toBe(settlement.journeyId)
    expect(settlement.detail.settles).toBe(fast.journeyId)
    // The transfer refills the relay's pool; only the fast message names the person.
    expect(fast.recipient).not.toBe(settlement.recipient)
    expect(fast.destChain).toBe('polkadot:2034')
  })

  // Anyone can publish a payload shaped like a transfer, naming any recipient and amount.
  it('is no transfer when its emitter is not one of the route\'s own contracts', () => {
    expect(wormholeFacts(fastRelayLogs as EvmLog[], 2, ctx('ethereum:1'), [])).toEqual([])
    expect(wormholeFacts(fastRelayLogs as EvmLog[], 2, ctx('ethereum:1'), [BA0C.replace('ba0c', 'dead')])).toEqual([])
  })

  it('reads the same transfer from Wormholescan, with its signers', () => {
    const [sent, vaa, ...rest] = operationFacts(operation, peers)
    expect(rest).toHaveLength(0)
    expect(sent).toMatchObject({
      journeyId: '2/000000000000000000000000ba0cd32131b8206af4feb79a1a3aaf0aefe18b48/135',
      stage: 'sent', sub: 'wormholescan', originChain: 'ethereum:1', destChain: 'polkadot:2034',
      recipient: '0x18dd76b30fd412257c4cd3ca0e4dc2fadb70f3c0',
      assets: [{ id: 'ntt:0xb5cef790d52a57fa619ed96edd64c5328f3dcfb7', amount: '191326434', decimals: 8 }],
    })
    expect(vaa.stage).toBe('vaa')
    expect(vaa.detail.guardianSet).toBe(8)
    expect((vaa.detail.signers as number[])).toHaveLength(13)
    expect(new Set(vaa.detail.signers as number[]).size).toBe(13)
  })

  it('rejects an operation whose id is not the signed message', () => {
    expect(operationFacts({ ...operation, id: operation.id.replace('/135', '/136') }, peers)).toEqual([])
    expect(operationFacts({ id: '../../x', vaa: { raw: 'AA==' } }, peers)).toEqual([])
    expect(operationFacts({}, peers)).toEqual([])
    expect(parseSignedVaa('')).toBeNull()
  })

  it('keeps one signature fact per guardian and drops malformed ones', () => {
    const facts = signatureFacts(operation.id, [
      { guardianAddr: '0x7899CEAB1dc961dae9defdb7a4f521269a5448fc', indexedAt: '2026-12-22T10:08:43.482943Z' },
      { guardianAddr: 'nope' }, null,
    ].filter(Boolean), 1)
    expect(facts).toHaveLength(1)
    expect(facts[0]).toMatchObject({ sub: '0x7899ceab1dc961dae9defdb7a4f521269a5448fc', stage: 'signature', blockTimeMs: Date.parse('2026-12-22T10:08:43.482Z') })
    expect(signatureFacts(operation.id, { message: 'rate limited' }, 1)).toEqual([])
  })

  it('counts only receipts of Hydration transfers on other chains', () => {
    const word = (h: string) => h.padStart(64, '0')
    const log = (chain: number): EvmLog => ({
      address: '0xba0c', topics: [TOPIC.nttReceived], data: '0x' + word('aa') + word(chain.toString(16)) + word('8acce9ca') + word((391).toString(16)),
      blockNumber: '0x1', blockHash: '0x01', transactionHash: '0x02', logIndex: '0x0',
    })
    expect(nttReceiptFacts([log(73), log(2)], ctx('ethereum:1'), true).map(f => f.journeyId)).toEqual([`73/${word('8acce9ca')}/391`])
  })
})

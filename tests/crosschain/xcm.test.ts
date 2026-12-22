import { describe, expect, it } from 'vitest'
import { fromBridgeLocation } from '../../src/crosschain/followEvm.js'
import { accountOf, locationKey, reanchor } from '../../src/crosschain/location.js'
import { finalDestination, readMessage, readOnwardMessage, type Instruction } from '../../src/crosschain/xcm.js'

const X = (...value: unknown[]) => ({ __kind: `X${value.length}`, value })
const account = '0x18dd76b30fd412257c4cd3ca0e4dc2fadb70f3c08f3edfc005d8aba477492510'
const beneficiary = { parents: 0, interior: X({ __kind: 'AccountId32', id: account }) }
const deposit = { __kind: 'DepositAsset', assets: {}, beneficiary }
const topic = '0x5e48d194b571e9b6dec074359a0011fc62cd83c2eb97ac476a76ab286547a03a'
const hydration = { parents: 1, interior: X({ __kind: 'Parachain', value: 2034 }) }
const fungible = (id: unknown, value: string) => ({ id, fun: { __kind: 'Fungible', value } })

describe('XCM locations', () => {
  it('writes the same text for the X1 shapes of every version', () => {
    const flat = { parents: 1, interior: { __kind: 'X1', value: { __kind: 'Parachain', value: 1000 } } }
    const listed = { parents: 1, interior: X({ __kind: 'Parachain', value: 1000 }) }
    expect(locationKey(flat)).toBe('1/Parachain(1000)')
    expect(locationKey(listed)).toBe('1/Parachain(1000)')
    expect(locationKey({ parents: 1, interior: { __kind: 'Here' } })).toBe('1')
  })

  it('compares accounts and tokens without case or network hints', () => {
    const a = { parents: 2, interior: X({ __kind: 'GlobalConsensus', value: { __kind: 'Ethereum', chainId: '1' } }, { __kind: 'AccountKey20', key: '0xABcd', network: null }) }
    const b = { parents: 2, interior: X({ __kind: 'GlobalConsensus', value: { __kind: 'Ethereum', chainId: 1n } }, { __kind: 'AccountKey20', key: '0xabCD' }) }
    expect(locationKey(a)).toBe('2/GlobalConsensus(Ethereum:1)/AccountKey20(0xabcd)')
    expect(locationKey(a)).toBe(locationKey(b))
    expect(accountOf(a)).toBe('0xabcd')
  })

  it('restates a sibling\'s own asset from Hydration, and Hydration\'s asset as local', () => {
    expect(locationKey(reanchor({ parents: 0, interior: X({ __kind: 'PalletInstance', value: 50 }, { __kind: 'GeneralIndex', value: 1984n }) }, 1000, 2034)))
      .toBe('1/Parachain(1000)/PalletInstance(50)/GeneralIndex(1984)')
    expect(locationKey(reanchor({ parents: 1, interior: X({ __kind: 'Parachain', value: 2034 }, { __kind: 'GeneralIndex', value: 0 }) }, 1000, 2034))).toBe('0/GeneralIndex(0)')
  })

  it('names a Polkadot-native token from its bridge location', () => {
    const polkadot = { __kind: 'GlobalConsensus', value: { __kind: 'Polkadot' } }
    expect(fromBridgeLocation({ parents: 1, interior: X(polkadot) })).toBe('1')
    expect(fromBridgeLocation({ parents: 1, interior: X(polkadot, { __kind: 'Parachain', value: 2034 }, { __kind: 'GeneralIndex', value: 0 }) })).toBe('0/GeneralIndex(0)')
    expect(fromBridgeLocation({ parents: 1, interior: X(polkadot, { __kind: 'Parachain', value: 2030 }, { __kind: 'GeneralKey', data: '0x01' }) })).toBe('1/Parachain(2030)/GeneralKey(0x01)')
    expect(fromBridgeLocation(null)).toBeNull()
  })
})

describe('XCM programs', () => {
  // AssetHub block 24,727,684: 989.77… DOT to Hydration.
  it('reads topic, assets and beneficiary of a direct transfer', () => {
    const read = readMessage({ __kind: 'V5', value: [
      { __kind: 'ReserveAssetDeposited', value: [fungible({ parents: 1, interior: { __kind: 'Here' } }, '9897754843600')] },
      { __kind: 'ClearOrigin' }, { __kind: 'BuyExecution', fees: {}, weightLimit: {} }, deposit, { __kind: 'SetTopic', value: topic },
    ] })
    expect(read).toEqual({ topic, assets: [{ id: '1', amount: '9897754843600' }], recipient: account, sender: null })
  })

  it('leaves the topic unknown when the message sets none, and accepts V3 asset ids', () => {
    const read = readMessage({ __kind: 'V3', value: [
      { __kind: 'WithdrawAsset', value: [fungible({ __kind: 'Concrete', value: { parents: 0, interior: X({ __kind: 'GeneralIndex', value: 0 }) } }, '5')] }, deposit,
    ] })
    expect(read.topic).toBeNull()
    expect(read.assets).toEqual([{ id: '0/GeneralIndex(0)', amount: '5' }])
    expect(readMessage(null)).toEqual({ topic: null, assets: [], recipient: null, sender: null })
  })

  // A signed account may send any program; the chain puts its account in front of it.
  it('believes no assets a program claims under an account\'s own origin', () => {
    const facts = readMessage({ __kind: 'V5', value: [
      { __kind: 'DescendOrigin', value: { __kind: 'X1', value: [{ __kind: 'AccountId32', id: '0x' + '22'.repeat(32) }] } },
      { __kind: 'ReserveAssetDeposited', value: [{ id: { parents: 1, interior: { __kind: 'Here' } }, fun: { __kind: 'Fungible', value: 10n ** 18n } }] },
      { __kind: 'DepositAsset', beneficiary: { parents: 0, interior: { __kind: 'X1', value: [{ __kind: 'AccountId32', id: '0x' + '33'.repeat(32) }] } } },
    ] })
    expect(facts.assets).toEqual([])
  })

  it('follows a program through AssetHub to Hydration, and refuses one that goes elsewhere', () => {
    const program = (dest: unknown): Instruction[] => [
      { __kind: 'WithdrawAsset', value: [fungible({ parents: 2, interior: X({ __kind: 'GlobalConsensus', value: { __kind: 'Ethereum', chainId: 1 } }) }, '7')] },
      // The refund names someone else; it is not where the transfer goes.
      { __kind: 'SetAppendix', value: [{ ...deposit, beneficiary: { parents: 0, interior: X({ __kind: 'AccountId32', id: '0x' + '99'.repeat(32) }) } }] },
      { __kind: 'InitiateTransfer', destination: dest, remoteXcm: [deposit] },
      { __kind: 'SetTopic', value: topic },
    ]
    expect(readOnwardMessage(program(hydration), 1000)).toEqual({ topic, assets: [{ id: '2/GlobalConsensus(Ethereum:1)', amount: '7' }], recipient: account, sender: null })
    expect(readOnwardMessage(program({ parents: 1, interior: X({ __kind: 'Parachain', value: 2006 }) }), 1000)).toBeNull()
  })

  it('follows a program through the relay chain, which names Hydration as its child', () => {
    const child = { parents: 0, interior: X({ __kind: 'Parachain', value: 2034 }) }
    const program: Instruction[] = [
      { __kind: 'WithdrawAsset', value: [fungible({ parents: 0, interior: { __kind: 'Here' } }, '9')] },
      { __kind: 'DepositReserveAsset', assets: {}, dest: child, xcm: [deposit] },
      { __kind: 'SetTopic', value: topic },
    ]
    expect(readOnwardMessage(program, 0)).toEqual({ topic, assets: [{ id: '1', amount: '9' }], recipient: account, sender: null })
    expect(locationKey(reanchor(child, 0, 2034))).toBe('0')
    expect(locationKey(reanchor({ parents: 0, interior: X({ __kind: 'Parachain', value: 1000 }) }, 0, 2034))).toBe('1/Parachain(1000)')
  })

  it('names where a Hydration send finally delivers', () => {
    const via = (dest: unknown): Instruction[] => [{ __kind: 'InitiateReserveWithdraw', assets: {}, reserve: dest, xcm: [deposit] }]
    const ethereum = { parents: 2, interior: X({ __kind: 'GlobalConsensus', value: { __kind: 'Ethereum', chainId: 1 } }) }
    expect(finalDestination([deposit] as Instruction[], 1000)).toBe('polkadot:1000')
    expect(finalDestination(via(ethereum), 1000)).toBe('ethereum:1')
    expect(finalDestination(via({ parents: 1, interior: X({ __kind: 'Parachain', value: 3369 }) }), 1000)).toBe('polkadot:3369')
    expect(finalDestination(via({ parents: 1, interior: { __kind: 'Here' } }), 1000)).toBe('polkadot:0')
  })
})

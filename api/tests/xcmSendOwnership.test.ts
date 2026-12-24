import { describe, expect, it } from 'vitest'
import { admitsExecutedXcmWithdrawal, RESERVED_ACCOUNT_RE, sendAmountsByContext, sendContextKey, withoutSignatoryLegs } from '../src/services/explorerService.ts'

const asset = (index: string, value: string) => ({
  id: { __kind: 'Concrete', value: { parents: 1, interior: { __kind: 'X3', value: [{ __kind: 'Parachain', value: 1000 }, { __kind: 'PalletInstance', value: 50 }, { __kind: 'GeneralIndex', value: index }] } } },
  fun: { __kind: 'Fungible', value },
})
const sent = (amounts: string[]) => JSON.stringify({
  sender: `0x${'a1'.repeat(32)}`, assets: amounts.map((v, i) => asset(String(1337 + i), v)), fee: asset('1337', amounts[0]),
  dest: { parents: 1, interior: { __kind: 'X2', value: [{ __kind: 'Parachain', value: 1000 }, { __kind: 'AccountId32', id: `0x${'b2'.repeat(32)}` }] } },
})

// Block 4,622,058: a relay message pays 5,000 USDC and 5,000 USDT to AssetHub through a
// proxy. It ran inside the inherent, so its send names extrinsic 1, and its two withdrawals
// are that send's, not a second pull to the relay chain.
describe('the withdrawals a local send owns', () => {
  it('are found in the inherent that ran the message, and in the hooks', () => {
    const amounts = sendAmountsByContext([
      { block_height: 4_622_058, extrinsic_index: 1, args_json: sent(['5000000000', '6000000000']) },
      { block_height: 7_344_060, extrinsic_index: null, args_json: sent(['7000000000']) },
    ])
    expect(amounts.get(sendContextKey({ block_height: 4_622_058, extrinsic_index: 1 }))).toEqual(new Set(['5000000000', '6000000000']))
    expect(amounts.get(sendContextKey({ block_height: 7_344_060, extrinsic_index: null }))).toEqual(new Set(['7000000000']))
  })
  it('are never those of another extrinsic of the block', () => {
    const amounts = sendAmountsByContext([{ block_height: 4_622_058, extrinsic_index: 2, args_json: sent(['5000000000']) }])
    expect(amounts.has(sendContextKey({ block_height: 4_622_058, extrinsic_index: 1 }))).toBe(false)
    expect(amounts.has(sendContextKey({ block_height: 4_622_058, extrinsic_index: null }))).toBe(false)
  })
})

// Block 18,461,819: a multisig sends 5 USDT to Ethereum. The signatory's 1.3 HDX is the
// extrinsic's fee, not a second transfer to Ethereum.
describe('a send made on behalf of another account', () => {
  const legs = [{ x: '10:2', who: 'signatory' }, { x: '10:2', who: 'multisig' }, { x: '11:3', who: 'signatory' }]
  const actors = new Map([['10:2', 'multisig']])
  const signers = new Map([['10:2', 'signatory']])
  const kept = (as: Map<string, string> = actors) => withoutSignatoryLegs(legs, l => l.x, l => l.who, as, signers)

  it('leaves the signatory out, and keeps what they send themselves', () => {
    expect(kept()).toEqual([legs[1], legs[2]])
  })
  it('keeps every leg where nobody was acted for', () => {
    expect(kept(new Map())).toEqual(legs)
  })
  it('keeps the signer who is the account acted for', () => {
    expect(kept(new Map([['10:2', 'signatory']]))).toEqual(legs)
  })
})

describe('the scratch account of an XCM exchange', () => {
  const scratch = `0x${'2a'.repeat(32)}`
  it('sends nothing of its own', () => {
    expect(admitsExecutedXcmWithdrawal(scratch, '4948727192')).toBe(false)
    expect(RESERVED_ACCOUNT_RE.test(scratch)).toBe(true)
  })
  it('is matched whole: an account that only begins like it is a person', () => {
    expect(admitsExecutedXcmWithdrawal(`0x2a2a${'f3'.repeat(30)}`, '1')).toBe(true)
  })
})

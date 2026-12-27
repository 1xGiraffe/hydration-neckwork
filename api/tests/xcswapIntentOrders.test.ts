import { describe, expect, it } from 'vitest'
import { base58Check } from '../src/services/nearBridge.ts'
import { decodeXcswapTerms } from '../src/services/xcswapTerms.ts'
import { intentOrderKey, settlementsFromTrade, type SwapTradeResponse } from '../src/services/xcswapSettlements.ts'
import {
  foldXcswapIntentRows, suppressXcswapPlumbingRows, xcswapRowFromOrder, XCSWAP_INTENT_ACCOUNT, type ActivityRow,
} from '../src/services/explorerService.ts'

// Order 388 (block 18,140,804): 133.452931 USDC for BTC.
const TERMS = '0x01553f022201fa7c88e6cc10d1c688b157d6fa7775c49d44f05d583d36f17d0058a4bf98e9c674e7d6d5a64aac0b44d72c4e2cda3e012c020000000000000000000000000025d84800000000000000000000000000001900000000006b21982f00553f022201fa7c88e6cc10d1c688b157d6fa7775176e65703134313a6e6274632e6272696467652e6e6561722a6263317134657a673372646e7535776b6b6e356c797072616772647271706632366c617a337670683633'

const order = {
  block_height: 18_140_804, event_index: 20, extrinsic_index: 2, ts: '2026-12-14 18:44:00',
  transfer_sequence: '388', deposit_address: '0xc139b6880ef8ce13cb8238dcadd90da3a9c5052b',
  caller: '0x553f022201fa7c88e6cc10d1c688b157d6fa7775',
  caller_account_id: '0x45544800553f022201fa7c88e6cc10d1c688b157d6fa77750000000000000000',
  asset_in: 22, amount_in: '133452931', eth_out: '91988344397549792', max_relay_fee: '',
  auth_path: `0x${'24'.repeat(32)}`, intent_id: '33153849671409493339508047889611', terms: TERMS,
}

describe('decodeXcswapTerms', () => {
  it('reads the destination, recipient, refund address and deadline of a live order', () => {
    expect(decodeXcswapTerms(TERMS)).toEqual({
      owner: '0x553f022201fa7c88e6cc10d1c688b157d6fa7775',
      deadline: 1_797_363_759,
      refundTo: '0x553f022201fa7c88e6cc10d1c688b157d6fa7775',
      destinationAsset: 'nep141:nbtc.bridge.near',
      recipient: 'bc1q4ezg3rdnu5wkkn5lypragrdrqpf26laz3vph63',
    })
  })
  it('refuses another version, a cut-off layout and bytes that are not text', () => {
    expect(decodeXcswapTerms(TERMS.replace('0x01', '0x02'))).toBeNull()
    expect(decodeXcswapTerms(TERMS.slice(0, -10))).toBeNull()
    expect(decodeXcswapTerms(TERMS.replace('6e6570', '006570'))).toBeNull()
    expect(decodeXcswapTerms('0x')).toBeNull()
  })
})

describe('an intent-placed order as a row', () => {
  it('states its destination from the terms before any settlement is known', () => {
    const row = xcswapRowFromOrder(order, new Map(), null)
    expect(row).toMatchObject({
      type: 'xcswap', amountIn: '133452931', intentId: order.intent_id, xcswapTrade: order.auth_path,
      xcswapStatus: null, xcswapDestSymbol: 'BTC', xcswapDestChainName: 'Bitcoin', xcswapDestAmount: null,
      xcswapRecipient: 'bc1q4ezg3rdnu5wkkn5lypragrdrqpf26laz3vph63',
    })
    expect(row).not.toHaveProperty('xcswapMaxRelayFee')
  })
  it('names its recipient as a user tag would, on a chain tags can hold', () => {
    const settled = { status: 'SUCCESS', destinationAsset: 'nep141:zec.omft.near', destinationChain: 'zec', recipient: null } as unknown as Parameters<typeof xcswapRowFromOrder>[2]
    const t1 = base58Check(Buffer.from('1cb8' + '7e'.repeat(20), 'hex'))
    expect(xcswapRowFromOrder(order, new Map(), null).xcswapRecipientTagKey).toBeNull()
    expect(xcswapRowFromOrder({ ...order, terms: null } as unknown as typeof order, new Map(), { ...settled!, recipient: t1 }).xcswapRecipientTagKey).toBe(`zcash:${t1}`)
  })
  it('names no sold asset it could not resolve', () => {
    const row = xcswapRowFromOrder({ ...order, asset_in: null }, new Map(), null)
    expect(row.assetIn).toBeNull()
    expect(row.valueUsd).toBeNull()
  })
})

const at = (n: number) => ({ blockTimestamp: n, txHash: `near-${n}` })
const trade = (orders: SwapTradeResponse['orders'], payouts: SwapTradeResponse['payouts'], asset = 'nep141:zec.omft.near') =>
  settlementsFromTrade({ trade: { destination_asset: asset, recipient: 't1x' }, orders, payouts }, 'now')

describe('settlementsFromTrade', () => {
  it('gives each order the payout made after its own swap', () => {
    const out = trade(
      [{ seq: '1', state: 'swapped', swapped: at(10) }, { seq: '2', state: 'swapped', swapped: at(30) }, { seq: '3', state: 'forwarded' }],
      [{ state: 'delivered', token: 'nep141:zec.omft.near', amount: '100', dest_amount: '90', dest_tx: 'a', signed: at(20) },
        { state: 'delivered', token: 'nep141:zec.omft.near', amount: '200', dest_tx: 'b', signed: at(40) }],
    )
    expect(out.get(intentOrderKey(1))).toMatchObject({ status: 'SUCCESS', amountOut: '90', destinationTxHash: 'a' })
    expect(out.get(intentOrderKey(2))).toMatchObject({ status: 'SUCCESS', amountOut: '200', destinationTxHash: 'b' })
    expect(out.get(intentOrderKey(3))).toMatchObject({ status: 'PROCESSING', amountOut: null, destinationTxHash: null })
  })
  it('never credits one order with a payout it shares', () => {
    const out = trade(
      [{ seq: '1', state: 'swapped', swapped: at(10) }, { seq: '2', state: 'swapped', swapped: at(12) }],
      [{ state: 'delivered', token: 'nep141:zec.omft.near', amount: '100', dest_tx: 'a', signed: at(20) }],
    )
    for (const seq of [1, 2]) expect(out.get(intentOrderKey(seq))).toMatchObject({ status: 'SUCCESS', amountOut: null, sharedPayout: { amount: '100', orders: 2 } })
  })
  it('tells a refund from a sweep into a later order', () => {
    const out = trade(
      [{ seq: '1', state: 'forwarded', outcome: { kind: 'refunded', at: 15 } }, { seq: '2', state: 'forwarded', outcome: { kind: 'swept', at: 10, seq: 3 } }],
      [{ state: 'refunded', token: 'nep141:eth.omft.near', amount: '5', signed: at(15) },
        { state: 'delivered', token: 'nep141:zec.omft.near', amount: '7', dest_tx: 'z', signed: at(20) }],
    )
    expect(out.get(intentOrderKey(1))).toMatchObject({ status: 'REFUNDED', amountOut: null })
    expect(out.get(intentOrderKey(2))).toMatchObject({ status: 'SUCCESS', amountOut: '7' })
  })
  it('takes a payout that names no token for the trade\'s own', () => {
    const out = trade([{ seq: '1', state: 'swapped', swapped: at(10) }], [{ state: 'delivered', token: null, amount: '7', dest_tx: 'z', signed: at(20) }])
    expect(out.get(intentOrderKey(1))).toMatchObject({ status: 'SUCCESS', amountOut: '7' })
  })
  it('links the NEAR transaction only for an asset paid out on NEAR', () => {
    const payouts = (token: string) => [{ state: 'delivered', token, amount: '7', dest_tx: null, signed: at(20) }]
    const orders = [{ seq: '1', state: 'swapped', swapped: at(10) }]
    expect(trade(orders, payouts('nep141:wrap.near'), 'nep141:wrap.near').get(intentOrderKey(1))?.destinationTxHash).toBe('near-20')
    expect(trade(orders, payouts('nep141:zec.omft.near')).get(intentOrderKey(1))?.destinationTxHash).toBeNull()
  })
})

const row = (r: Partial<ActivityRow>): ActivityRow => ({
  blockHeight: 100, timestamp: '2026-12-14 18:43:30', eventIndex: 1, extrinsicIndex: 2, who: null, to: null, asset: null,
  assetIn: null, assetOut: null, amount: null, amountIn: null, amountOut: null, valueUsd: null, ...r,
} as ActivityRow)

describe('one row per intent-placed swap', () => {
  const orders = new Map([['7', [120]]])
  it('folds a one-off intent whole', () => {
    const rows = [
      row({ type: 'intent', intentId: '7', intentKind: 'swap', intentAction: 'Place', blockHeight: 90 }),
      row({ type: 'intent', intentId: '7', intentKind: 'swap', intentAction: 'Fill', blockHeight: 110 }),
      row({ type: 'xcswap', intentId: '7', blockHeight: 120 }),
      row({ type: 'intent', intentId: '8', intentKind: 'swap', intentAction: 'Fill', blockHeight: 110 }),
    ]
    expect(foldXcswapIntentRows(rows, orders).map(r => `${r.type}:${r.intentId}`)).toEqual(['xcswap:7', 'intent:8'])
  })
  it('keeps a DCA intent\'s placement and any trade whose order has not landed', () => {
    const dca = { type: 'intent', intentId: '7', intentKind: 'dca' } as const
    const kept = foldXcswapIntentRows([
      row({ ...dca, intentAction: 'Place', blockHeight: 90 }),
      row({ ...dca, intentAction: 'DcaTrade', blockHeight: 110 }),
      row({ ...dca, intentAction: 'DcaTrade', blockHeight: 9_000 }),
    ], orders)
    expect(kept.map(r => [r.intentAction, r.blockHeight])).toEqual([['Place', 90], ['DcaTrade', 9_000]])
  })
  it('folds the WETH the order contract bridges', () => {
    const bridge = row({ type: 'xcm', xcmDir: 'out', who: { accountId: XCSWAP_INTENT_ACCOUNT } as NonNullable<ActivityRow['who']> })
    expect(suppressXcswapPlumbingRows([row({ type: 'xcswap' }), bridge]).map(r => r.type)).toEqual(['xcswap'])
  })
})

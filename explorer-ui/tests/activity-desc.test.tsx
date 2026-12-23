import { describe, it, expect } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ActivityDesc, bilPositionsLabel } from '../src/components/ActivityTable'
import type { ActivityRow, AssetRef, OnwardLeg } from '../src/types'

// A detail page states the row's context in its own header; a list row has nothing
// above it. `headed` is what tells the shared description which surface it is on, so
// the detail page stops repeating its own header while the lists keep every fact.

const hdx: AssetRef = { assetId: 0, symbol: 'HDX', name: 'Hydration', decimals: 12, parachainId: null }
const usdt: AssetRef = { assetId: 10, symbol: 'USDT', name: 'Tether USD', decimals: 6, parachainId: 1000 }

const base: ActivityRow = {
  type: 'vote', blockHeight: 13267476, timestamp: '2026-07-22 08:01:21', eventIndex: 33, extrinsicIndex: 2,
  who: null, to: null, asset: null, assetIn: null, assetOut: null,
  amount: null, amountIn: null, amountOut: null, valueUsd: null,
}

const vote: ActivityRow = {
  ...base, asset: hdx, amount: '24855324262301054799',
  votePallet: 'ConvictionVoting', voteAction: 'Voted', voteRef: '368', voteRefPallet: 'opengov',
  voteRefTitle: 'Tip Request for DIA Oracle Services on Hydration',
  voteSide: 'Aye', voteConviction: 'Locked5x',
}

describe('ActivityDesc — vote', () => {
  it('carries the referendum, the side and the conviction in a list', () => {
    const html = renderToStaticMarkup(<ActivityDesc now={0} r={vote} />)
    expect(html).toContain('#368')
    expect(html).toContain('Tip Request for DIA Oracle Services on Hydration')
    expect(html).toContain('AYE')
    // As a multiplier, not the runtime's `Locked5x`: the enum reads as neither a
    // conviction nor, in the `None` case, as a value at all.
    expect(html).toContain('>5x<')
    expect(html).not.toContain('Locked5x')
    expect(html).toContain('24.9')
  })

  it('gives the no-lock vote its real weight instead of the word None', () => {
    const html = renderToStaticMarkup(<ActivityDesc now={0} r={{ ...vote, voteConviction: 'None' }} />)
    expect(html).toContain('>0.1x<')
    expect(html).not.toContain('>None<')
  })

  it('keeps only the locked capital when the page header already says the rest', () => {
    const html = renderToStaticMarkup(<ActivityDesc now={0} r={vote} headed />)
    expect(html).toContain('HDX')
    expect(html).toContain('24.9')
    expect(html).not.toContain('#368')
    expect(html).not.toContain('Tip Request')
    expect(html).not.toContain('AYE')
    expect(html).not.toContain('Locked5x')
  })
})

describe('ActivityDesc — cross-chain', () => {
  const out: ActivityRow = {
    ...base, type: 'xcm', xcmDir: 'out', asset: hdx, amount: '1000000000000',
    destChain: 'Moonbeam',
    destAccount: { kind: 'AccountKey20', address: '0x1111111111111111111111111111111111111111', raw: '0x11', subscanUrl: null },
  }

  const inbound: ActivityRow = { ...base, type: 'xcm', xcmDir: 'in', asset: hdx, amount: '1000000000000', fromChain: 'AssetHub' }

  // The local end, asserted through its class: the fixture asset is itself named
  // Hydration, so matching the bare word would pass on the asset alone.
  const local = /class="chain-badge chain-badge-local"/

  it('names the destination chain in a list', () => {
    expect(renderToStaticMarkup(<ActivityDesc now={0} r={out} />)).toContain('Moonbeam')
  })

  // Unlike every other family, a hop keeps both ends on a headed surface: the two
  // chains ARE the phrase, and a subtitle naming one of them in passing is not the
  // same as drawing the journey. This is what a detail page reading only "AAVE 30.4"
  // was missing.
  it('draws the whole journey on a headed surface too', () => {
    const html = renderToStaticMarkup(<ActivityDesc now={0} r={out} headed />)
    expect(html).toContain('Moonbeam')
    expect(html).toMatch(local)
    expect(html).toContain('0x1111111111111111111111111111111111111111')
  })

  it('names both ends of an inbound hop with no resolved origin account', () => {
    const html = renderToStaticMarkup(<ActivityDesc now={0} r={inbound} headed />)
    expect(html).toContain('AssetHub')
    expect(html).toMatch(local)
    expect(html).toContain('→')
  })

  it('leaves no dangling arrow when nothing is left to point at', () => {
    const html = renderToStaticMarkup(<ActivityDesc now={0} r={{ ...out, destChain: undefined, destAccount: undefined }} headed />)
    expect(html).not.toContain('→')
    // Nor a local badge opposite nothing, which would read as a destination.
    expect(html).not.toMatch(local)
  })

  // Which side the local badge lands on is the direction: the chain the balance left
  // for an outbound hop, the chain it reached for an inbound one.
  it('puts Hydration on the receiving side of an inbound hop', () => {
    const html = renderToStaticMarkup(<ActivityDesc now={0} r={inbound} />)
    expect(html.indexOf('AssetHub')).toBeLessThan(html.search(local))
  })

  it('puts Hydration on the sending side of an outbound hop', () => {
    const html = renderToStaticMarkup(<ActivityDesc now={0} r={out} />)
    expect(html.search(local)).toBeLessThan(html.indexOf('Moonbeam'))
  })

  it('points a send that goes on from its bridge\'s end at the chain it is headed for', () => {
    const contract = { accountId: '0x45', address: '7Contract', name: 'Gateway', emoji: null } as unknown as OnwardLeg['contract']
    const account = { kind: 'Zcash', address: 't1g533jXuj5sGT2uELzSuufB4L2zdpS3znF', raw: '', subscanUrl: 'https://blockchair.com/zcash/address/t1g533jXuj5sGT2uELzSuufB4L2zdpS3znF' }
    const html = renderToStaticMarkup(<ActivityDesc now={0} r={{ ...out, destChain: 'NEAR', onward: { contract, chain: 'Zcash', account } }} />)
    expect(html.indexOf('Zcash')).toBeGreaterThan(html.indexOf('→'))
    expect(html).toContain(account.subscanUrl)
    expect(html.indexOf('NEAR')).toBeGreaterThan(html.indexOf(account.address.slice(0, 4)))
    // The account at the bridge's end is a stop on the way, not the recipient.
    expect(html).not.toContain('0x1111111111111111111111111111111111111111')
  })

  it('leaves a same-chain transfer with no chain badges at all', () => {
    const transfer: ActivityRow = { ...base, type: 'transfer', asset: hdx, amount: '1000000000000', to: null }
    expect(renderToStaticMarkup(<ActivityDesc now={0} r={transfer} />)).not.toMatch(local)
  })
})

describe('ActivityDesc — OTC', () => {
  const fill: ActivityRow = {
    ...base, type: 'otc', otcAction: 'Fill', otcOrderId: 91,
    assetIn: hdx, assetOut: usdt, amountIn: '1000000000000', amountOut: '5000000',
  }

  it('trails the order id in a list', () => {
    expect(renderToStaticMarkup(<ActivityDesc now={0} r={fill} />)).toContain('#91')
  })

  it('drops the order id the header already carries', () => {
    expect(renderToStaticMarkup(<ActivityDesc now={0} r={fill} headed />)).not.toContain('#91')
  })

  it('keeps the order id when the legs are unknown — nothing else identifies the row', () => {
    const legless = { ...fill, assetIn: null, assetOut: null }
    expect(renderToStaticMarkup(<ActivityDesc now={0} r={legless} headed />)).toContain('Order #91')
  })
})

// A Wormhole Relay settlement mints into the relay's pool, which is its `who`; the row
// must name where the transfer actually went — the account the pool's fast delivery paid.
describe('ActivityDesc — fast relay settlement', () => {
  const recipient = { accountId: '0x45544800a140d8a37f5d94c70a071e08cda9613f17ed23e80000000000000000', address: '0xa140d8a37f5d94c70a071e08cda9613f17ed23e8', emoji: '🦒', tag: null, identity: null }
  const pool = { accountId: '0x4554480070e9b12c3b19cb5f0e59984a5866278ab69df9760000000000000000', address: '0x70e9b12c3b19cb5f0e59984a5866278ab69df976', emoji: '🐚', tag: null, identity: null }
  const settlement: ActivityRow = {
    ...base, type: 'xcm', xcmDir: 'in', asset: usdt, amount: '8918733855', fromChain: 'Ethereum', bridge: 'Wormhole',
    who: pool as ActivityRow['who'],
    fastRelay: { role: 'settlement', pool: pool as ActivityRow['who'], pair: { blockHeight: 15675563, eventIndex: 28 }, pairMessageId: null, recipient: recipient as ActivityRow['who'] },
  } as ActivityRow

  it('names the recipient the pool paid, not the pool', () => {
    const html = renderToStaticMarkup(<ActivityDesc now={0} r={settlement} />)
    expect(html).toContain('0xa140')
    expect(html).not.toContain('0x70e9')
  })

  it('names no recipient on an ordinary arrival', () => {
    const plain = { ...settlement, fastRelay: undefined } as ActivityRow
    expect(renderToStaticMarkup(<ActivityDesc now={0} r={plain} />)).not.toContain('0xa140')
  })
})

describe('ActivityDesc — BIL reinvestment', () => {
  const hollar: AssetRef = { assetId: 222, symbol: 'HOLLAR', name: 'Hollar', decimals: 18, parachainId: null }
  // The vault splits a reinvestment into positions of at most 100k but logs ONE Reinvested
  // with the total and the last NFT: the row must name every piece, not one 298k position.
  const reinvest: ActivityRow = { ...base, type: 'bil', bilAction: 'Reinvest', asset: hollar, amount: '298193000000000000000000', bilTokenId: '535', bilTokenIds: ['533', '534', '535'] }
  const html = (r: ActivityRow, headed?: boolean) => renderToStaticMarkup(<ActivityDesc r={r} headed={headed} now={0} />)

  it('names a split reinvestment\'s positions as one run', () => {
    expect(html(reinvest)).toContain('positions #533–535')
    expect(html(reinvest)).not.toContain('position #535<')
  })

  it('lists positions that are no run, and keeps the logged NFT for a row without the list', () => {
    expect(bilPositionsLabel({ bilTokenId: '533', bilTokenIds: ['531', '533'] })).toEqual({ label: '#531, #533', count: 2 })
    expect(html({ ...reinvest, bilTokenIds: undefined })).toContain('position #535')
    expect(bilPositionsLabel({ bilTokenId: null, bilTokenIds: null })).toBeNull()
  })

  it('leaves the positions to the detail page\'s own field', () => {
    expect(html(reinvest, true)).not.toContain('#53')
  })
})

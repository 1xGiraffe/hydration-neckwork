import { describe, expect, it, vi } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ActivityTable, activityHref, activityId } from '../src/components/ActivityTable'
import { JourneyTimeline } from '../src/components/JourneyTimeline'
import { isInFlight, journeyWaitsFor, onwardNote, shortMessageId, vaaUrl } from '../src/utils/journey'
import { parseRoute } from '../src/router'
import { Journey } from '../src/pages/Journey'
import type { ActivityRow, JourneyDetail } from '../src/types'

const loaded = vi.hoisted(() => ({ journey: null as unknown }))
vi.mock('../src/hooks/useExplorerData', async original => ({ ...await original<object>(), useCrosschain: () => ({ data: loaded.journey && { journey: loaded.journey, activity: null }, error: null, isLoading: false, refetch: () => {} }) }))

const EMITTER = 'ab'.repeat(32)
const VAA = `2/${EMITTER}/2131`
const NOW = Date.parse('2026-12-22T12:00:00Z')
const eth = { assetId: 34, symbol: 'ETH', name: 'Ethereum', decimals: 18, parachainId: null }
const flight: ActivityRow = {
  type: 'xcm', blockHeight: 0, eventIndex: null, extrinsicIndex: null, timestamp: '2026-12-22 11:50:00', who: null, to: null,
  asset: eth, assetIn: null, assetOut: null, amount: '1000000000000000000', amountIn: null, amountOut: null, valueUsd: 3000,
  xcmDir: 'in', fromChain: 'Ethereum', bridge: 'Wormhole', messageId: VAA, finalized: false,
  journey: { id: VAA, status: 'signing', sentAt: '2026-12-22T11:50:00.000Z', receivedAt: null, guardians: { signed: 5, quorum: 13, total: 19 } },
}
const table = (rows: ActivityRow[]) => renderToStaticMarkup(<ActivityTable rows={rows} now={NOW} />)

describe('a transfer under way in a list', () => {
  it('is named by its message and opens its own page, not block 0', () => {
    expect(isInFlight(flight)).toBe(true)
    expect(activityId(flight)).toBe(VAA)
    expect(activityHref(flight, activityId(flight)!)).toBe(`/cross-chain/${VAA}`)
    expect(parseRoute(`/cross-chain/${VAA}`)).toEqual({ name: 'journey', id: VAA })
  })
  it('is marked by its edge, without a state or a signature count in words', () => {
    const html = table([flight])
    expect(html).toContain('class="clickable in-flight"')
    for (const gone of ['5/13', 'wormholescan', 'Signing', 'journey-tag', 'unfinalized', 'data-activity']) expect(html).not.toContain(gone)
  })
  it('keeps the edge on one that left Hydration and has not arrived', () => {
    const out: ActivityRow = { ...flight, blockHeight: 100, eventIndex: 4, finalized: undefined, xcmDir: 'out', destChain: 'Ethereum' }
    expect(table([out])).toContain('in-flight')
    expect(table([out])).toContain('not arrived on its destination yet')
    expect(table([{ ...out, journey: { ...out.journey!, status: 'delivered' } }])).not.toContain('in-flight')
  })
  it('still names a failure', () => {
    for (const [status, label] of [['failed', 'Failed'], ['dropped', 'Dropped']] as const) {
      expect(table([{ ...flight, blockHeight: 100, eventIndex: 4, journey: { ...flight.journey!, status } }])).toContain(`>${label}<`)
    }
  })
})

describe('message ids', () => {
  it('links a VAA to its own explorer, and no other id', () => {
    expect(vaaUrl(VAA)).toBe(`https://wormholescan.io/#/tx/${VAA}`)
    for (const id of [null, undefined, '', `0x${EMITTER}`, '2/xyz/1']) expect(vaaUrl(id)).toBeNull()
  })
  it('shortens one for a title', () => {
    expect(shortMessageId(VAA)).toBe('#2131')
    expect(shortMessageId(`0x${EMITTER}`)).toBe('0xababab…abab')
  })
  it('shares its address with the activity the transfer becomes, and no other family\'s', () => {
    expect(parseRoute(`/cross-chain/0x${EMITTER.toUpperCase()}`)).toEqual({ name: 'journey', id: `0x${EMITTER}` })
    for (const id of ['100-e7', '100-7']) expect(parseRoute(`/cross-chain/${id}`)).toEqual({ name: 'activity-detail', slug: 'cross-chain', id })
    expect(parseRoute(`/swap/0x${EMITTER}`)).toEqual({ name: 'legacy', to: '/activity?tab=trade' })
    expect(parseRoute(`/journey/${VAA}`)).toMatchObject({ name: 'notfound' })
  })
  it('turns a malformed one back to the cross-chain list', () => {
    expect(parseRoute('/cross-chain/nope')).toEqual({ name: 'legacy', to: '/activity?tab=xcm' })
    expect(parseRoute(`/cross-chain/2/${EMITTER}`)).toEqual({ name: 'legacy', to: '/activity?tab=xcm' })
  })
})

const sent = { kind: 'sent' as const, chain: 'Ethereum', at: '2026-12-22T11:50:00.000Z', blockHeight: 24_000_000, txHash: '0x1', txUrl: 'https://etherscan.io/tx/0x1', ok: true, finalized: false }
const detail: JourneyDetail = {
  ...flight.journey!, bridge: 'Wormhole', direction: 'in',
  from: { chain: 'Ethereum', parachainId: null, account: null, local: null }, to: { chain: 'Hydration', parachainId: 2034, account: null, local: null },
  assets: [], steps: [sent], signing: { signedAt: null, url: vaaUrl(VAA)!, signers: [{ index: 3, name: 'Staked', address: '0xaa', at: null }] }, related: null, activity: null,
}

describe('the timeline', () => {
  it('says what a transfer waits for at each stage', () => {
    expect(journeyWaitsFor(detail)).toBe('Waiting for 8 more signatures')
    expect(journeyWaitsFor({ ...detail, status: 'sent' })).toBe('Waiting for Ethereum to finalize the transaction')
    expect(journeyWaitsFor({ ...detail, status: 'sent', steps: [{ ...sent, finalized: true }] })).toBe('Waiting for the bridge to sign')
    expect(journeyWaitsFor({ ...detail, status: 'sent', steps: [{ ...sent, finalized: true }], guardians: undefined })).toBe('On its way to Hydration')
    expect(journeyWaitsFor({ ...detail, status: 'signed' })).toBe('Signed. Waiting to be paid out on Hydration')
  })
  it('shows the send as pending until its chain finalizes it, then the guardians', () => {
    const html = renderToStaticMarkup(<JourneyTimeline journey={detail} now={NOW} />)
    expect(html).toContain('Pending')
    expect(html.indexOf('Sent on')).toBeLessThan(html.indexOf('Bridge signatures'))
    expect(html).toContain('5/13')
    expect(html).toContain('>Wormholescan ↗<')
  })
  it('names the VAA only once the guardians have signed one', () => {
    const line = (d: JourneyDetail) => renderToStaticMarkup(<JourneyTimeline journey={d} now={NOW} />)
    expect(line(detail)).not.toContain('Signed message on Wormholescan')
    expect(line({ ...detail, status: 'signed', guardians: { signed: 13, quorum: 13, total: 19 } })).toContain('Signed message on Wormholescan')
  })
})

describe('a transfer that goes on from where its bridge delivers it', () => {
  const ref = (address: string) => ({ accountId: address, address, name: null, emoji: null }) as unknown as NonNullable<JourneyDetail['from']['local']>
  const zcash = 't1g533jXuj5sGT2uELzSuufB4L2zdpS3znF'
  const onward: JourneyDetail = {
    ...detail, status: 'delivered', direction: 'out', sentAt: '2026-12-22T11:50:00.000Z', receivedAt: '2026-12-22T11:51:00.000Z',
    from: { chain: 'Hydration', parachainId: 2034, account: null, local: ref('7Person') }, to: { chain: 'NEAR', parachainId: null, account: null, local: null },
    steps: [{ ...sent, chain: 'Hydration', finalized: true }],
    onward: { contract: ref('7Gateway'), chain: 'Zcash', account: { kind: 'Zcash', address: zcash, raw: '', subscanUrl: `https://blockchair.com/zcash/address/${zcash}` } },
  }
  const page = (d: JourneyDetail) => { loaded.journey = d; return renderToStaticMarkup(<Journey id={VAA} />) }

  it('names the person, the address it is headed for and the contract between them', () => {
    const html = page(onward)
    expect(html).toContain('Hydration → Zcash via NEAR')
    expect(html).toContain(`https://blockchair.com/zcash/address/${zcash}`)
    for (const [label, value] of [['From', '7Person'], ['Sent through', '7Gateway']]) expect(html.split(`<div class="dt">${label}</div>`)[1].split('class="dt"')[0]).toContain(value)
    expect(html).toContain(onwardNote('Zcash', 'NEAR'))
  })
  it('says the sender is being read instead of naming the contract that sent it', () => {
    const html = page({ ...onward, activity: null, from: { ...onward.from, local: null }, senderPending: true, onward: { ...onward.onward!, chain: null, account: null } })
    const from = html.split('<div class="dt">From</div>')[1].split('class="dt"')[0]
    expect(from).toContain('Reading the sender…')
    expect(from).not.toContain('7Gateway')
    expect(page(onward)).not.toContain('Reading the sender')
  })
  it('does not call the last part delivered', () => {
    const html = renderToStaticMarkup(<JourneyTimeline journey={onward} now={NOW} />)
    expect(html).toContain('Headed for')
    expect(html).toContain('not followed further')
    expect(onwardNote('Zcash', 'NEAR')).toBe('We can follow it to NEAR only, not the payout on Zcash.')
  })
  it('states a payout that is followed', () => {
    const swap = (status: 'SUCCESS' | 'PROCESSING' | 'REFUNDED' | null) => page({ ...onward, onward: { ...onward.onward!, status } })
    expect(swap('SUCCESS')).toContain('Paid out on')
    expect(swap('REFUNDED')).toContain('Refunded, not paid out on')
    for (const open of ['PROCESSING', null] as const) expect(swap(open)).toContain('Headed for')
    for (const s of ['SUCCESS', null] as const) expect(swap(s)).not.toContain('not followed further')
  })
  it('names only the contract while the rest of the way is unknown', () => {
    const html = page({ ...onward, onward: { ...onward.onward!, chain: null, account: null } })
    expect(html).toContain('Hydration → NEAR')
    expect(html).toContain('Sent through')
    expect(html).not.toContain('<div class="dt">Via</div>')
  })
})

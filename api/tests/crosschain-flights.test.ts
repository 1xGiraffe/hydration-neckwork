import { describe, expect, it } from 'vitest'
import { assetIdOf, assetIdsByLocation, flightRow, isRouted, mergeFlights, nearReceiptRow, startOf } from '../src/services/crosschainFlights.ts'
import { factOfRow, foldJourney, journeyStatus, type JourneyFact } from '../src/services/crosschainJourneys.ts'
import type { ActivityRow } from '../src/services/explorerService.ts'
import { joinSources, sourceOfJourney } from '../src/services/xcmJourneyService.ts'
import { locationKey, xcmAssetCandidate } from '../src/services/xcmLocation.ts'

const row = (over: Partial<ActivityRow>): ActivityRow => ({
  type: 'transfer', blockHeight: 1, timestamp: '2026-12-22 10:00:00', eventIndex: 0, extrinsicIndex: 0, who: null, to: null, asset: null,
  assetIn: null, assetOut: null, amount: null, amountIn: null, amountOut: null, valueUsd: null, ...over,
} as ActivityRow)
const flight = (id: string, time: string, over: Partial<ActivityRow> = {}): ActivityRow =>
  row({ type: 'xcm', xcmDir: 'in', blockHeight: 0, eventIndex: null, messageId: id, timestamp: `2026-12-22 ${time}`, finalized: false, ...over })

describe('transfers under way on a live page', () => {
  const page = ['10:00:30', '10:00:20', '09:40:00'].map((t, i) => row({ blockHeight: 100 - i, timestamp: `2026-12-22 ${t}` }))

  it('places each at the moment it was sent, so a slow one does not hold the top', () => {
    const out = mergeFlights(page, [flight('a', '09:50:00'), flight('b', '10:00:31')], 10)
    expect(out.map(r => r.messageId ?? r.blockHeight)).toEqual(['b', 100, 99, 'a', 98])
  })
  it('leaves one older than a full page to the pages below, and ends a short page with it', () => {
    expect(mergeFlights(page, [flight('a', '08:00:00')], 3).map(r => r.blockHeight)).toEqual([100, 99, 98])
    expect(mergeFlights(page, [flight('a', '08:00:00')], 10).at(-1)!.messageId).toBe('a')
  })
  it('never takes a row\'s place on the page, repeats an arrival, or adds a send that has its own row', () => {
    const arrived = [...page, flight('a', '09:39:00', { blockHeight: 97, finalized: undefined })]
    expect(mergeFlights(arrived, [flight('a', '09:50:00')], 10)).toEqual(arrived)
    expect(mergeFlights(page, [flight('x', '10:00:25', { xcmDir: 'out' })], 10)).toEqual(page)
    // The next page starts after these three, so all of them must be here.
    expect(mergeFlights(page, [flight('a', '10:00:25')], 3).map(r => r.messageId ?? r.blockHeight)).toEqual([100, 'a', 99, 98])
  })
})

describe('the asset a message names', () => {
  const ethereum = { parents: 2, interior: { __kind: 'X2', value: [{ __kind: 'GlobalConsensus', value: { __kind: 'Ethereum', chainId: '1' } }, { __kind: 'AccountKey20', key: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' }] } }
  const usdt = { parents: 1, interior: { __kind: 'X3', value: [{ __kind: 'Parachain', value: 1000 }, { __kind: 'PalletInstance', value: 50 }, { __kind: 'GeneralIndex', value: '1984' }] } }
  const ids = assetIdsByLocation([
    { assetId: 5, location: { parents: 1, interior: { __kind: 'Here' } } }, { assetId: 10, location: usdt }, { assetId: 21, location: ethereum },
  ])
  const inbound = { dest: 'polkadot:2034', via: null }

  it('writes a location the way the watcher does', () => {
    expect(locationKey(ethereum)).toBe('2/GlobalConsensus(Ethereum:1)/AccountKey20(0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48)')
    expect(locationKey(usdt)).toBe('1/Parachain(1000)/PalletInstance(50)/GeneralIndex(1984)')
    expect(locationKey({ parents: 1, interior: { __kind: 'Here' } })).toBe('1')
  })
  it('reads an inbound message as Hydration does and an outbound one from the chain it first reaches', () => {
    expect(assetIdOf({ id: '1', amount: '1' }, inbound, ids)).toBe(5)
    expect(assetIdOf({ id: '0/GeneralIndex(0)', amount: '1' }, inbound, ids)).toBe(0)
    expect(assetIdOf({ id: '0/PalletInstance(50)/GeneralIndex(1984)', amount: '1' }, { dest: 'polkadot:1000', via: null }, ids)).toBe(10)
    expect(assetIdOf({ id: '0/PalletInstance(50)/GeneralIndex(1984)', amount: '1' }, { dest: 'ethereum:1', via: 'polkadot:1000' }, ids)).toBe(10)
    expect(xcmAssetCandidate('1/Parachain(2034)/GeneralIndex(222)', 1000)).toBe(222)
    // Another chain's own index is not ours.
    expect(assetIdOf({ id: '0/GeneralIndex(5)', amount: '1' }, { dest: 'polkadot:1000', via: null }, ids)).toBeNull()
  })
  it('forgets the location an asset had before', () => {
    const moved = assetIdsByLocation([{ assetId: 7, location: usdt }, { assetId: 7, location: ethereum }])
    expect([...moved]).toEqual([[locationKey(ethereum), 7]])
  })
})

const fact = (over: Partial<JourneyFact>): JourneyFact => ({
  journeyId: '0x' + 'ab'.repeat(32), stage: 'sent', chain: 'polkadot:1000', sub: '', protocol: 'xcm', origin: 'polkadot:1000', dest: 'polkadot:2034',
  height: 10, timeMs: Date.parse('2026-12-22T10:00:00Z'), eventIndex: 1, txHash: '0x' + 'aa'.repeat(32), sender: '0x' + '11'.repeat(32), recipient: '0x' + '22'.repeat(32),
  assets: [{ id: '0/GeneralIndex(0)', amount: '1000000000000' }], ok: true, detail: {}, finalized: true, dropped: false, ...over,
})
const journey = (over: Partial<JourneyFact> = {}) => foldJourney('0x' + 'ab'.repeat(32), [fact(over)])!

describe('where a journey page says a transfer began', () => {
  const start = (j: ReturnType<typeof journey>, kept: Partial<NonNullable<ReturnType<typeof sourceOfJourney>>> | null) =>
    startOf(j, joinSources(sourceOfJourney(j), kept ? { ...sourceOfJourney(j)!, ...kept } : null)!)
  it('is the start its row names, where that is known beyond the chain it was seen to leave', () => {
    const solana = '0x' + '33'.repeat(32)
    const fromMoonbeam = journey({ chain: 'polkadot:2004', origin: 'polkadot:2004', sender: '0x' + '0'.repeat(37) + '816' })
    expect(start(fromMoonbeam, { origin: 'solana:101', from: solana })).toMatchObject({ chain: 'Solana', account: { raw: solana }, local: null })
    expect(start(fromMoonbeam, null)).toMatchObject({ chain: 'Moonbeam', parachainId: 2004 })
  })
  it('names no account for a transfer whose sender is not read yet', () => {
    const helped = { chain: 'ethereum:1', origin: 'ethereum:1', protocol: 'wormhole' as const, sender: '', detail: { helper: '0xhelper' } }
    expect(start(journey(helped), null)).toMatchObject({ chain: 'Ethereum', account: null })
    expect(flightRow(journey(helped), new Map())).toMatchObject({ fromChain: 'Ethereum', fromAccount: undefined })
    const person = '0x' + '44'.repeat(20)
    expect(start(journey({ ...helped, sender: person }), null).account).toMatchObject({ address: person })
  })
})

describe('a transfer under way as an activity', () => {
  it('is an unfinalized arrival at no block yet, named by its message', () => {
    const r = flightRow(journey(), new Map(), Date.parse('2026-12-22T10:00:05Z'))!
    expect(r).toMatchObject({ type: 'xcm', xcmDir: 'in', blockHeight: 0, eventIndex: null, finalized: false, amount: '1000000000000', timestamp: '2026-12-22 10:00:00', fromChain: 'AssetHub', journey: { status: 'sent' } })
    expect(r.fromTxUrl).toContain('assethub-polkadot.subscan.io')
  })
  it('is no activity between the chains\' own accounts, without a known asset, or as a relay\'s settlement', () => {
    expect(flightRow(journey({ recipient: '0x7369626cee070000' + '0'.repeat(48) }), new Map())).toBeNull()
    expect(flightRow(journey({ assets: [{ id: '2/GlobalConsensus(Kusama)', amount: '1' }] }), new Map())).toBeNull()
    expect(flightRow(journey({ detail: { settles: `2/${'0'.repeat(64)}/1` } }), new Map())).toBeNull()
  })
})

describe('who may state a transfer', () => {
  const peer = `2/${'0'.repeat(24)}${'ba'.repeat(20)}`
  it('is a contract on one of our routes, whatever the message says', () => {
    const known = new Set([peer])
    expect(isRouted(`${peer}/7`, known)).toBe(true)
    expect(isRouted(`30${peer.slice(1)}/7`, known)).toBe(false)
    expect(isRouted(`2/${'0'.repeat(24)}${'bad0'.repeat(10)}/7`, known)).toBe(false)
    expect(isRouted(`${peer}/7`, null)).toBe(false)
    expect(isRouted('0x' + 'ab'.repeat(32), known)).toBe(true)
  })
})

describe('our reading of a journey beside the kept ends', () => {
  const kept = { from: '0xsol', to: '', fromFormatted: 'So1', toFormatted: '', origin: 'solana:101', destination: 'polkadot:2034', originTx: 'sig', destTx: null, originProtocol: 'wh_portal', destProtocol: 'xcm' }
  it('yields the start to one that saw it begin further out', () => {
    expect(joinSources(sourceOfJourney(journey()), kept)).toMatchObject({ origin: 'solana:101', from: '0xsol', originTx: 'sig', originProtocol: 'wh_portal' })
  })
  it('keeps the bridge it read itself over a hop the kept ends call the origin', () => {
    const own = sourceOfJourney(journey({ chain: 'ethereum:1', origin: 'ethereum:1', protocol: 'snowbridge', sender: '0x' + '33'.repeat(20) }))
    expect(joinSources(own, { ...kept, origin: 'polkadot:1002', from: '0xhub', originTx: '0xhub', originProtocol: 'xcm' }))
      .toMatchObject({ origin: 'ethereum:1', from: '0x' + '33'.repeat(20), originProtocol: 'snowbridge' })
  })
  it('fills a gap only from the same end', () => {
    expect(sourceOfJourney(journey({ stage: 'forwarded', chain: 'polkadot:0', origin: 'polkadot:2030' }))).toMatchObject({ origin: 'polkadot:2030', originTx: null })
    const own = sourceOfJourney(journey({ sender: '', txHash: '' }))
    expect(joinSources(own, { ...kept, origin: 'polkadot:1000', from: '0xme', originTx: '0xtx' })).toMatchObject({ from: '0xme', originTx: '0xtx' })
    expect(joinSources(own, { ...kept, origin: 'polkadot:2030', from: '0xme', originTx: '0xtx' })).toMatchObject({ from: '', originTx: null })
    expect(joinSources(null, kept)).toBe(kept)
  })
})

describe('a payout on NEAR', () => {
  it('is stored as a receipt that closes the journey, whatever this process remembers', () => {
    const id = `73/${'ab'.repeat(32)}/113`
    const sent = fact({ journeyId: id, chain: 'polkadot:2034', origin: 'polkadot:2034', dest: 'near:397', protocol: 'wormhole' })
    const open = foldJourney(id, [sent])!
    const now = sent.timeMs + 3_600_000
    expect(journeyStatus(open, now, () => true)).toBe('sent')

    const payout = { txHash: 'HxTx', height: 221_000_000, atMs: sent.timeMs + 61_180 }
    const stored = nearReceiptRow({ journey: open, payout }, now)
    const { block_time, version, ...columns } = stored
    expect(block_time).toBe('2026-12-22 10:01:01.180')
    // Above every unfinalized reading, below what a JSON number holds exactly.
    expect(version).toBeGreaterThan(2 ** 43)
    expect(Number.isSafeInteger(version)).toBe(true)

    const read = factOfRow({ ...columns, time_ms: payout.atMs } as unknown as Parameters<typeof factOfRow>[0])
    const closed = foldJourney(id, [sent, read])!
    expect(journeyStatus(closed, now, () => true)).toBe('delivered')
    expect(closed.received).toMatchObject({ chain: 'near:397', atMs: payout.atMs, txHash: 'HxTx', finalized: true })
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'

const word = (v: bigint | string): string => (typeof v === 'string' ? v.replace(/^0x/, '') : v.toString(16)).padStart(64, '0')
const hash = (pair: string): string => '0x' + pair.repeat(32)
const PEER = 'ab'.repeat(32), HERE = 'cd'.repeat(32)
const INBOUND = `2/${PEER}/135`, OUTBOUND = `73/${HERE}/439`
const SOLANA_TX = '3xpPwY1jraif1CCyXimEo6DrcNsvQxdp7Q2egD88XX1nfXSnBH16umYthQe6XNq8qQvCPuvfUawm8Jm2nv4gsjnG'
const TOPIC = { received: '0xf6fc529540981400dc64edf649eb5e2e0eb5812a27f8c81bac2c1d317e71a5f0' }

const world = vi.hoisted(() => ({
  journeys: new Set<string>(), extrinsics: new Map<string, number>(), rows: [] as Record<string, unknown>[],
  kept: [] as unknown[], received: [] as unknown[], published: [] as unknown[], seen: [] as unknown[], ends: [] as unknown[], asked: [] as string[],
}))
vi.mock('../src/services/cache.ts', async original => ({ ...await original<object>(), cachedFound: (_key: string, _ttl: number, load: () => unknown) => load() }))
vi.mock('../src/services/crosschainJourneys.ts', async original => {
  const real = await original<typeof import('../src/services/crosschainJourneys.ts')>()
  return {
    ...real, startJourneysUnderWay: () => {},
    journeysFor: async (ids: string[]) => new Map(ids.filter(id => world.journeys.has(id)).map(id => [id, {
      id, protocol: 'wormhole', origin: 'ethereum:1', dest: 'polkadot:2034', sender: '', recipient: '', senderNative: '', assets: [],
      sent: { chain: 'ethereum:1', atMs: 1_790_000_000_000, height: 5, eventIndex: 1, txHash: '', ok: true, finalized: true },
      hops: [], received: null, signing: null, dropped: false, settledBy: null, settles: null, via: null,
    }])),
  }
})
vi.mock('../src/services/contractSends.ts', () => ({ contractSends: async () => new Map() }))
vi.mock('../src/services/xcmJourneyService.ts', async original => ({ ...await original<object>(), xcmJourneySourcesFor: async () => new Map() }))
vi.mock('../src/services/explorerService.ts', async original => ({
  ...await original<object>(),
  indexedRawHead: async () => 100, ensurePrices: async () => new Map(), nttManagers: async () => [], fastRelayIndex: async () => ({ deliveryOf: new Map() }),
  getBlockActivity: async (block: number) => world.rows.filter(r => r.blockHeight === block),
  getExtrinsicActivity: async (block: number, index: number) => world.rows.filter(r => r.blockHeight === block && r.extrinsicIndex === index),
  getExtrinsic: async (h: string) => world.extrinsics.has(h) ? { blockHeight: world.extrinsics.get(h), index: 2 } : null,
}))
const { initExplorerService, search } = await import('../src/services/explorerService.ts')
const { initGovernanceService } = await import('../src/services/governanceService.ts')
const empty = { query: async () => ({ json: async () => [] }) }
initExplorerService(empty as never)
initGovernanceService(empty as never)
const { findCrosschain, nameCrosschain, startCrosschainFlights } = await import('../src/services/crosschainFlights.ts')

const answer = (sql: string): unknown[] => {
  world.asked.push(sql)
  if (sql.includes('AS route')) return [INBOUND, OUTBOUND].map(id => ({ route: id.slice(0, id.lastIndexOf('/')) }))
  if (sql.includes('crosschain_observations')) return world.seen
  if (sql.includes('SELECT message_id FROM price_data.xcm_journey_ends')) return world.kept
  if (sql.includes('xcm_journey_ends')) return world.ends
  if (sql.includes('keccak256')) return world.published
  if (sql.includes('wormhole_ntt_logs') && sql.includes('AS paid')) return world.received
  return []
}
startCrosschainFlights({ query: async ({ query }: { query: string }) => ({ json: async () => answer(query) }) } as unknown as ClickHouseClient)

const row = (over: Record<string, unknown>) => ({ type: 'xcm', blockHeight: 50, eventIndex: 7, extrinsicIndex: 2, valueUsd: 1, messageId: null, ...over })

describe('a cross-chain transfer by any of its ids', () => {
  beforeEach(() => {
    world.journeys.clear(); world.extrinsics.clear(); world.asked = []
    world.rows = []; world.received = []; world.published = []; world.seen = []; world.ends = []; world.kept = []
  })

  it('is its own message first, without looking for what else the id could be', async () => {
    world.journeys.add(hash('01'))
    expect(await findCrosschain(hash('01'))).toMatchObject({ journey: { id: hash('01') }, activity: null })
    expect(world.asked.some(sql => sql.includes('keccak256'))).toBe(false)
  })
  it('is found by the digest Hydration logged for an arrival', async () => {
    world.journeys.add(INBOUND)
    world.received = [{ topics: [TOPIC.received], data: '0x' + word(hash('02')) + word(2n) + word(PEER) + word(135n) }]
    expect((await findCrosschain(hash('02')))?.journey?.id).toBe(INBOUND)
  })
  it('is found by the digest of a message Hydration published', async () => {
    world.journeys.add(OUTBOUND)
    world.published = [{ emitter: HERE, sequence: '439' }]
    expect((await findCrosschain(hash('03')))?.journey?.id).toBe(OUTBOUND)
  })
  it('is found by a transaction on another chain, or the digest of one still on its way', async () => {
    world.journeys.add(INBOUND)
    world.seen = [{ journey_id: INBOUND }]
    expect((await findCrosschain(hash('04')))?.journey?.id).toBe(INBOUND)
  })
  it('is found by a transaction id in its own chain\'s notation, kept from before our readers', async () => {
    world.journeys.add(INBOUND)
    world.kept = [{ message_id: INBOUND }]
    expect((await findCrosschain(SOLANA_TX))?.journey?.id).toBe(INBOUND)
    expect(world.asked.some(sql => sql.includes('keccak256'))).toBe(false)
  })
  it('is found by the hash of the extrinsic that made it, as the most valuable transfer in it', async () => {
    world.extrinsics.set(hash('05'), 50)
    world.rows = [row({ type: 'transfer', eventIndex: 1, valueUsd: 900 }), row({ eventIndex: 7 }), row({ eventIndex: 9, valueUsd: 30 })]
    expect(await findCrosschain(hash('05'))).toEqual({ journey: null, activity: { blockHeight: 50, eventIndex: 9 } })
  })
  it('is no transfer when the extrinsic sent nothing across chains', async () => {
    world.extrinsics.set(hash('06'), 50)
    world.rows = [row({ type: 'transfer' })]
    expect(await findCrosschain(hash('06'))).toBeNull()
  })
  it('is found in our own index by a message id no reader saw', async () => {
    world.extrinsics.set(hash('aa'), 50)
    world.ends = [{ origin_tx: hash('aa') }]
    world.rows = [row({ eventIndex: 7, messageId: hash('07') }), row({ eventIndex: 9, valueUsd: 30, messageId: hash('08') })]
    expect(await findCrosschain(hash('07'))).toEqual({ journey: null, activity: { blockHeight: 50, eventIndex: 7 } })
  })
  it('is nothing for an id nobody knows', async () => {
    expect(await findCrosschain(hash('09'))).toBeNull()
    expect(await findCrosschain(`2/${PEER}/999`)).toBeNull()
  })
})

describe('what the search says of it', () => {
  beforeEach(() => { world.journeys.clear(); world.extrinsics.clear(); world.rows = []; world.received = []; world.published = []; world.seen = []; world.ends = []; world.kept = [] })

  it('names the two chains and opens the message while the transfer has no block here', async () => {
    world.journeys.add(INBOUND)
    expect(await nameCrosschain(INBOUND)).toEqual({ value: INBOUND, label: 'Ethereum → Hydration', desc: undefined })
  })
  it('opens the activity of one only our index knows', async () => {
    world.extrinsics.set(hash('05'), 50)
    world.rows = [row({ xcmDir: 'out', destChain: 'AssetHub', asset: { symbol: 'DOT' } })]
    expect(await nameCrosschain(hash('05'))).toEqual({ value: '50-e7', label: 'Hydration → AssetHub', desc: 'DOT' })
  })
  it('is offered for a VAA id, and for a link that ends in one', async () => {
    world.journeys.add(INBOUND)
    for (const q of [INBOUND, `https://wormholescan.io/#/tx/${INBOUND}`]) {
      expect((await search(q)).filter(h => h.type === 'crosschain'), q).toMatchObject([{ value: INBOUND }])
    }
  })
  it('is offered for the transaction it began with on a chain that writes base58', async () => {
    world.journeys.add(INBOUND)
    world.seen = [{ journey_id: INBOUND }]
    expect((await search(SOLANA_TX)).filter(h => h.type === 'crosschain')).toMatchObject([{ label: 'Ethereum → Hydration' }])
  })
  it('takes the place of an account nobody has, which the same 32 bytes could spell', async () => {
    world.journeys.add(hash('01'))
    expect((await search(hash('01'))).map(h => h.type)).toEqual(['crosschain'])
  })
})

import type { ClickHouseClient } from '@clickhouse/client'
import { describe, expect, it } from 'vitest'
import {
  foldJourney, initCrosschainJourneys, journeyBridge, journeyIdOfSlug, journeySlug, journeyStatus, journeySummary, journeysUnderWay, readsChain, refreshJourneysUnderWay, vaaUrl, type Guardian, type JourneyFact,
} from '../src/services/crosschainJourneys.ts'

const T = Date.parse('2026-12-22T10:00:00Z')
const TOPIC = '0x' + 'ab'.repeat(32)
const VAA = `2/${'0'.repeat(24)}${'cd'.repeat(20)}/7`
const SENDER = '0x' + '11'.repeat(32)
const USER = '0x' + '22'.repeat(32)

const fact = (over: Partial<JourneyFact>): JourneyFact => ({
  journeyId: TOPIC, stage: 'sent', chain: 'polkadot:1000', sub: '', protocol: 'xcm', origin: 'polkadot:1000', dest: 'polkadot:2034',
  height: 10, timeMs: T, eventIndex: 1, txHash: '0xaa', sender: SENDER, recipient: USER, assets: [{ id: '1', amount: '5' }],
  ok: true, detail: {}, finalized: true, dropped: false, ...over,
})
const receipt = (over: Partial<JourneyFact> = {}): JourneyFact =>
  fact({ stage: 'received', chain: 'polkadot:2034', origin: '', dest: '', sender: '', recipient: '', assets: [], txHash: '', timeMs: T + 18_000, height: 99, ...over })
const everywhere = (): boolean => true
const guardians: Guardian[] = Array.from({ length: 19 }, (_, index) => ({ setIndex: 8, index, address: `0x${String(index).padStart(40, '0')}`, name: `Guardian ${index}` }))
const wormhole = (over: Partial<JourneyFact> = {}): JourneyFact => fact({ journeyId: VAA, protocol: 'wormhole', chain: 'ethereum:1', origin: 'ethereum:1', ...over })
const signature = (i: number): JourneyFact =>
  wormhole({ stage: 'signature', sub: guardians[i].address, origin: '', dest: '', timeMs: T + 1_000 * (i + 1), txHash: '', sender: '', recipient: '', assets: [] })
const vaa = (signers: number[]): JourneyFact => wormhole({ stage: 'vaa', detail: { guardianSet: 8, signers }, origin: '', dest: '', txHash: '', sender: '', recipient: '', assets: [] })

describe('folding a journey from its facts', () => {
  it('gives the same journey whatever order the facts came in', () => {
    const facts = [fact({}), fact({ stage: 'forwarded', chain: 'polkadot:1002', timeMs: T + 6_000 }), receipt()]
    const all = [[0, 1, 2], [2, 1, 0], [1, 0, 2], [2, 0, 1]].map(o => foldJourney(TOPIC, o.map(i => facts[i])))
    for (const j of all) expect(j).toEqual(all[0])
    expect(all[0]).toMatchObject({ origin: 'polkadot:1000', dest: 'polkadot:2034', sender: SENDER, recipient: USER })
    expect(all[0]!.hops.map(h => h.chain)).toEqual(['polkadot:1002'])
    expect(journeyStatus(all[0]!, T + 20_000, everywhere)).toBe('delivered')
  })

  it('takes the send from the origin chain itself and fills only what it left open', () => {
    const j = foldJourney(VAA, [
      wormhole({ sub: 'wormholescan', txHash: '0xscan', sender: '0xother', detail: { senderNative: 'native' }, finalized: true }),
      wormhole({ sub: '', txHash: '', sender: SENDER, finalized: false }),
    ])!
    expect(j).toMatchObject({ sender: SENDER, senderNative: 'native', sent: { txHash: '0xscan', finalized: true } })
  })

  it('names the sender as soon as any reading does, when the transfer came first', () => {
    const shown = wormhole({ sender: '', finalized: false, detail: { helper: '0xhelper' } })
    const listed = wormhole({ sub: 'wormholescan', sender: USER, detail: { helper: '0xhelper', senderNative: USER } })
    expect(foldJourney(VAA, [shown])).toMatchObject({ sender: '', sent: { txHash: '0xaa' } })
    expect(foldJourney(VAA, [shown, listed])!.sender).toBe(USER)
    expect(foldJourney(VAA, [{ ...shown, sender: SENDER, finalized: true }, listed])!.sender).toBe(SENDER)
  })

  it('starts a journey where its id was seen first, not at an answer under the same topic', () => {
    const j = foldJourney(TOPIC, [fact({ chain: 'polkadot:2034', origin: 'polkadot:2034', dest: 'polkadot:1000', timeMs: T + 12_000 }), fact({})])!
    expect(j).toMatchObject({ origin: 'polkadot:1000', dest: 'polkadot:2034' })
  })

  it('reports failure where a chain reported it, on the way or at the end', () => {
    expect(journeyStatus(foldJourney(TOPIC, [fact({}), receipt({ ok: false })])!, T, everywhere)).toBe('failed')
    const midway = foldJourney(TOPIC, [fact({ origin: 'ethereum:1', chain: 'ethereum:1' }), receipt({ chain: 'polkadot:1000', ok: false })])!
    expect(journeyStatus(midway, T + 1, everywhere)).toBe('failed')
  })

  it('withdraws a transfer only when every reading of its send was abandoned', () => {
    expect(journeyStatus(foldJourney(TOPIC, [fact({ dropped: true, finalized: false })])!, T, everywhere)).toBe('dropped')
    const passedOn = foldJourney(TOPIC, [fact({ dropped: true, chain: 'polkadot:0', origin: 'polkadot:0' }), fact({ stage: 'forwarded', chain: 'polkadot:0', origin: 'polkadot:2030' })])!
    expect(passedOn).toMatchObject({ origin: 'polkadot:2030', sent: null, dropped: false })
    const kept = foldJourney(TOPIC, [fact({ dropped: true, finalized: false }), fact({ sub: 'relay', txHash: '', sender: '' })])!
    expect(kept.dropped).toBe(false)
    expect(journeyStatus(kept, T, everywhere)).toBe('sent')
  })

  it('claims nothing about a transfer past its route\'s time, or to a chain nobody reads', () => {
    const j = foldJourney(TOPIC, [fact({ chain: 'polkadot:2034', origin: 'polkadot:2034', dest: 'polkadot:3369' })])!
    expect(journeyStatus(j, T + 30_000, everywhere)).toBe('sent')
    expect(journeyStatus(j, T + 3 * 3_600_000, everywhere)).toBe('unconfirmed')
    expect(journeyStatus(j, T + 30_000, chain => chain !== 'polkadot:3369')).toBe('unconfirmed')
  })

  it('gives a send to Ethereum the time its bridge takes, not that of an XCM message', () => {
    const j = foldJourney(TOPIC, [
      fact({ chain: 'polkadot:2034', origin: 'polkadot:2034', dest: 'ethereum:1' }),
      fact({ stage: 'forwarded', chain: 'polkadot:1000', origin: 'polkadot:2034', dest: 'ethereum:1', timeMs: T + 12_000 }),
    ])!
    expect(j.protocol).toBe('xcm')
    expect(journeyStatus(j, T + 4 * 3_600_000, everywhere)).toBe('forwarded')
    expect(journeyStatus(j, T + 25 * 3_600_000, everywhere)).toBe('unconfirmed')
  })
})

describe('guardian signatures', () => {
  it('counts up to the quorum and is redeemable only with the signed message', () => {
    const facts = [wormhole(), signature(3), signature(1)]
    const signing = foldJourney(VAA, facts, guardians)!
    expect(journeyStatus(signing, T, everywhere)).toBe('signing')
    expect(signing.signing!.signers.map(s => s.name)).toEqual(['Guardian 1', 'Guardian 3'])
    expect(journeySummary(signing, 'signing').guardians).toEqual({ signed: 2, quorum: 13, total: 19 })
    expect(journeyStatus(foldJourney(VAA, [...facts, vaa([1, 3])], guardians)!, T, everywhere)).toBe('signed')
  })

  it('joins the observed guardians with the ones the message lists, each once', () => {
    const j = foldJourney(VAA, [wormhole(), ...[0, 1, 2].map(signature), vaa([1, 2, 5])], guardians)!
    expect(j.signing!.signers.map(s => [s.index, s.atMs != null])).toEqual([[0, true], [1, true], [2, true], [5, false]])
  })

  it('dates the attestation by the thirteenth signature when it saw that many', () => {
    const thirteen = Array.from({ length: 14 }, (_, i) => signature(i))
    expect(foldJourney(VAA, [wormhole(), ...thirteen, vaa([0])], guardians)!.signing!.signedAtMs).toBe(T + 13_000)
    expect(foldJourney(VAA, [wormhole(), vaa([0])], guardians)!.signing!.signedAtMs).toBe(T)
  })

  it('has none for a transfer no guardian signs', () => {
    expect(foldJourney(TOPIC, [fact({})], guardians)!.signing).toBeNull()
  })
})

describe('journey ids', () => {
  it('round-trips both kinds through a URL segment and refuses anything else', () => {
    for (const id of [TOPIC, VAA]) expect(journeyIdOfSlug(journeySlug(id))).toBe(id)
    expect(journeySlug(VAA)).not.toContain('/')
    for (const bad of ['', '0x12', '../etc', `2-${'zz'.repeat(32)}-1`, `${TOPIC}/x`]) expect(journeyIdOfSlug(bad)).toBeNull()
  })
  it('links the VAA on Wormholescan, and nothing for XCM', () => {
    expect(vaaUrl({ id: VAA, protocol: 'wormhole' })).toBe(`https://wormholescan.io/#/tx/${VAA}`)
    expect(vaaUrl({ id: TOPIC, protocol: 'xcm' })).toBeNull()
  })
  it('names the bridge a send to Ethereum crosses though it leaves as plain XCM', () => {
    expect(journeyBridge({ protocol: 'xcm', origin: 'polkadot:2034', dest: 'ethereum:1' })).toBe('Snowbridge')
    expect(journeyBridge({ protocol: 'basejump', origin: 'ethereum:1', dest: 'polkadot:2034' })).toBe('Wormhole')
    expect(journeyBridge({ protocol: 'xcm', origin: 'polkadot:1000', dest: 'polkadot:2034' })).toBeNull()
  })
})

describe('the list of journeys under way', () => {
  const now = Date.now()
  const sent = {
    journey_id: TOPIC, stage: 'sent', chain: 'polkadot:2034', sub: '', protocol: 'xcm', origin_chain: 'polkadot:2034', dest_chain: 'polkadot:1000',
    block_height: '10', time_ms: String(now - 60_000), event_index: 1, tx_hash: '0xaa', sender: SENDER, recipient: USER, assets: '[]', ok: 1, detail: '{}', finalized: 1, dropped: 0,
  }
  let readerAt = now, failing = false, readers = ['polkadot:1000']
  const rowsOf = (query: string): unknown[] => {
    if (query.includes('crosschain_cursors')) return readers.map(reader => ({ reader, t: String(readerAt) }))
    if (query.includes('crosschain_observations_recent')) return [{ journey_id: TOPIC, v: '1' }]
    if (query.includes('wormhole_guardians')) return []
    if (failing) throw new Error('busy')
    return [sent]
  }
  const index = { head: async () => 100, arrived: async () => new Set<string>() }
  const listed = async (): Promise<string[]> => { await refreshJourneysUnderWay(index, now); return journeysUnderWay().map(j => j.id) }

  it('finds a journey again after a failed pass and after its destination had no reader', async () => {
    initCrosschainJourneys({ query: async ({ query }: { query: string }) => { const rows = rowsOf(query); return { json: async () => rows } } } as unknown as ClickHouseClient)
    failing = true
    await expect(listed()).rejects.toThrow('busy')
    failing = false
    expect(await listed()).toEqual([TOPIC])
    readerAt = 0
    expect(await listed()).toEqual([])
    readerAt = now
    expect(await listed()).toEqual([TOPIC])
  })

  it('expects an arrival only from a chain somebody reports arrivals on', async () => {
    readers = ['wormholescan']
    await listed()
    expect(['solana:101', 'near:397', 'sui:0x35834a8a', 'ethereum:1', 'polkadot:2034'].map(readsChain)).toEqual([true, true, false, false, true])
  })
})

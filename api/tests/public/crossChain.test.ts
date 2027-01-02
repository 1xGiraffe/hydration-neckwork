import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildPublicApp } from '../../src/public/app.ts'
import type { ClickHouseClient } from '../../src/db/client.ts'
import { resetCacheForTests } from '../../src/services/cache.ts'
import { setExplorerFetch } from '../../src/public/services/explorerUpstream.ts'
import { chainIdOf, crossChainTransfer, type ExplorerTransferRow } from '../../src/public/services/crossChainTransfers.ts'

const ME = `0x${'11'.repeat(32)}`
const FAR = `0x${'22'.repeat(20)}`
const TOPIC = `0x${'ab'.repeat(32)}`
const VAA = `1/${'3f'.repeat(32)}/7`
const signed = (n: number) => ({ signed: n, quorum: 13, total: 19 })
const far = (raw: string, address = raw) => ({ raw, address })

const base: ExplorerTransferRow = {
  type: 'xcm', blockHeight: 1000, timestamp: '2026-12-22 10:00:30', eventIndex: 7, extrinsicIndex: null,
  who: { accountId: ME }, asset: { assetId: 5 }, amount: '100', valueUsd: 1.234,
}
const ROWS: Record<string, ExplorerTransferRow> = {
  arrived: {
    ...base, xcmDir: 'in', bridge: 'Wormhole', messageId: VAA, fromChain: 'Solana', fromAccount: far(ME, 'So1anaAddress'), fromTxUrl: 'https://solscan.io/tx/x',
    journey: { status: 'delivered', sentAt: '2026-12-22T10:00:00.000Z', receivedAt: '2026-12-22T10:00:30.000Z', guardians: signed(18) },
  },
  oldArrival: { ...base, xcmDir: 'in', bridge: null, messageId: TOPIC, fromChain: 'AssetHub', fromParachainId: 1000 },
  trapped: { ...base, xcmDir: 'in', messageId: TOPIC, fromChain: 'AssetHub', fromParachainId: 1000, xcmTrapped: {} },
  coming: {
    ...base, blockHeight: 0, eventIndex: null, xcmDir: 'in', bridge: 'Wormhole', messageId: `30/${'a8'.repeat(32)}/9`, fromChain: 'Base', fromAccount: far(FAR),
    journey: { status: 'signed', sentAt: '2026-12-22T10:00:30.000Z', receivedAt: null, guardians: signed(13) },
  },
  leaving: {
    ...base, xcmDir: 'out', extrinsicIndex: 2, bridge: 'Wormhole', messageId: `73/${'0e'.repeat(32)}/3`, destChain: 'Ethereum', destAccount: far(FAR),
    journey: { status: 'signing', sentAt: '2026-12-22T10:00:30.000Z', receivedAt: null, guardians: signed(4) },
  },
  oldSend: { ...base, xcmDir: 'out', extrinsicIndex: 2, eventIndex: null, bridge: 'Snowbridge', messageId: null, destChain: 'Ethereum', destAccount: far(FAR) },
  zcash: {
    ...base, xcmDir: 'out', bridge: 'Wormhole', messageId: `73/${'dd'.repeat(32)}/141`, destChain: 'NEAR', destAccount: far('', 'abc.near'), destTxUrl: 'https://nearblocks.io/txns/x',
    onward: { chain: 'Zcash', account: far('', 't1abc') },
    journey: { status: 'delivered', sentAt: '2026-12-22T10:00:30.000Z', receivedAt: '2026-12-22T10:01:19.000Z', guardians: signed(18) },
  },
}
const mapped = (name: string) => crossChainTransfer(ROWS[name])!

describe('cross-chain transfer mapping', () => {
  it('states both ends, the status and the page of every shape', () => {
    const got = Object.fromEntries(Object.keys(ROWS).map(name => {
      const t = mapped(name)
      return [name, [t.direction, t.status, t.bridge, t.origin.chainId, t.destination.chainId, t.blockHeight, t.explorerPath]]
    }))
    expect(got).toEqual({
      arrived: ['in', 'delivered', 'wormhole', 'solana:101', 'polkadot:2034', 1000, '/cross-chain/1000-e7'],
      oldArrival: ['in', 'delivered', null, 'polkadot:1000', 'polkadot:2034', 1000, '/cross-chain/1000-e7'],
      trapped: ['in', 'failed', null, 'polkadot:1000', 'polkadot:2034', 1000, '/cross-chain/1000-e7'],
      coming: ['in', 'signed', 'wormhole', 'ethereum:8453', 'polkadot:2034', null, `/cross-chain/30/${'a8'.repeat(32)}/9`],
      leaving: ['out', 'signing', 'wormhole', 'polkadot:2034', 'ethereum:1', 1000, '/cross-chain/1000-e7'],
      oldSend: ['out', 'unconfirmed', 'snowbridge', 'polkadot:2034', 'ethereum:1', 1000, '/cross-chain/1000-2'],
      zcash: ['out', 'delivered', 'wormhole', 'polkadot:2034', 'zcash:mainnet', 1000, '/cross-chain/1000-e7'],
    })
  })

  it('writes an address as its own chain does, and hex where keys are hex', () => {
    expect(mapped('arrived').origin.address).toBe('So1anaAddress')
    expect(mapped('coming').origin.address).toBe(FAR)
    expect(mapped('arrived').destination).toEqual({ chain: 'Hydration', chainId: 'polkadot:2034', address: ME, txUrl: null, timestamp: '2026-12-22T10:00:30.000Z' })
  })

  it('never makes up a time nobody saw', () => {
    expect(mapped('oldArrival').origin.timestamp).toBeNull()
    expect(mapped('oldArrival').destination.timestamp).toBe('2026-12-22T10:00:30.000Z')
    expect(mapped('oldSend').destination.timestamp).toBeNull()
    expect(mapped('coming').destination.timestamp).toBeNull()
  })

  it('calls a message redeemable only between its quorum and its redemption', () => {
    expect(mapped('coming').wormhole).toEqual({ signatures: 13, signaturesRequired: 13, redeemable: true })
    expect(mapped('leaving').wormhole?.redeemable).toBe(false)
    expect(mapped('arrived').wormhole?.redeemable).toBe(false)
    expect(mapped('oldArrival').wormhole).toBeNull()
    const given = crossChainTransfer({ ...ROWS.leaving, journey: { ...ROWS.leaving.journey!, status: 'unconfirmed', guardians: signed(15) } })!
    expect(given.wormhole?.redeemable).toBe(false)
  })

  it('names where a passed-on transfer goes, and the stop it is followed to', () => {
    const t = mapped('zcash')
    expect(t.destination).toEqual({ chain: 'Zcash', chainId: 'zcash:mainnet', address: 't1abc', txUrl: null, timestamp: null })
    expect(t.via).toEqual({ chain: 'NEAR', chainId: 'near:397', address: 'abc.near', txUrl: 'https://nearblocks.io/txns/x', timestamp: '2026-12-22T10:01:19.000Z' })
  })

  it('gives each send, asset and leg its own id, also under one reused message id', () => {
    const rows = [{}, { blockHeight: 1010 }, { asset: { assetId: 20 } }, { xcmLegIndex: 1 }].map(over => crossChainTransfer({ ...ROWS.leaving, ...over })!)
    expect(new Set(rows.map(t => t.id)).size).toBe(4)
    expect(new Set(rows.map(t => t.messageId)).size).toBe(1)
  })

  it('leaves out rows of another type and ids it does not know', () => {
    for (const type of ['transfer', 'xcswap']) expect(crossChainTransfer({ ...base, xcmDir: 'out', type })).toBeNull()
    expect(chainIdOf('Somewhere', null)).toBeNull()
    expect(chainIdOf('EVM chain 43114', null)).toBe('ethereum:43114')
  })
})

describe('GET /v1/accounts/{account}/cross-chain-transfers', () => {
  let app: FastifyInstance
  const asked: string[] = []
  let activity: unknown
  let underWay: unknown
  beforeAll(async () => {
    app = await buildPublicApp({ client: { query: vi.fn() } as unknown as ClickHouseClient, logger: false })
    setExplorerFetch(async url => {
      const path = url.replace(/^https?:\/\/[^/]+/, '')
      asked.push(path)
      return new Response(JSON.stringify(path.includes('under-way') ? underWay : activity), { status: 200 })
    })
  })
  afterAll(async () => { setExplorerFetch(null); await app.close() })
  beforeEach(() => { resetCacheForTests(); asked.length = 0; activity = [ROWS.leaving, ROWS.arrived]; underWay = [] })
  const get = (query = '') => app.inject(`/v1/accounts/${ME}/cross-chain-transfers${query}`)

  it('puts what is on its way here among the first page\'s rows, once', async () => {
    const earlier = { ...ROWS.leaving, timestamp: '2026-12-22 09:00:00', journey: { ...ROWS.leaving.journey!, sentAt: '2026-12-22T09:00:00.000Z' } }
    activity = [ROWS.arrived, earlier]
    underWay = [{ ...ROWS.coming, journey: { ...ROWS.coming.journey!, sentAt: '2026-12-22T09:30:00.000Z' } }, ROWS.arrived, ROWS.leaving]
    const body = (await get('?limit=2')).json()
    expect(body.items.map((t: { origin: { chain: string } }) => t.origin.chain)).toEqual(['Solana', 'Base', 'Hydration'])
    expect(body).toMatchObject({ limit: 2, offset: 0, hasMore: false })
  })

  it('reads one row past the page to know whether more follow, and later pages without the ones on their way', async () => {
    activity = [ROWS.leaving, ROWS.arrived, ROWS.oldSend]
    const body = (await get('?limit=2&offset=4')).json()
    expect(body.items).toHaveLength(2)
    expect(body.hasMore).toBe(true)
    expect(asked).toEqual([`/explorer/address/${ME}/activity?action=xcm&limit=3&offset=4&type=xcm`])
  })

  it('answers in the surface\'s own terms', async () => {
    const ok = await get()
    expect(ok.headers['cache-control']).toBe('public, max-age=3')
    expect((await get('?limit=101')).statusCode).toBe(400)
    expect((await app.inject('/v1/accounts/nobody/cross-chain-transfers')).statusCode).toBe(400)
    activity = { error: 'x' }
    resetCacheForTests()
    expect((await get()).json().error.code).toBe('upstream_error')
  })
})

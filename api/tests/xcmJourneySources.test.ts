import { afterEach, describe, expect, it, vi } from 'vitest'

// The far ends of a cross-chain row come from our own database alone: what our readers of
// the other chains saw, and the kept ends of the journeys from before they ran.
//
// Each test does a fresh dynamic import after vi.resetModules() so the module's client
// starts unset.

const MSG = '0x' + '3'.repeat(64)
const UNKNOWN = '0x' + '4'.repeat(64)
const ACCOUNT = '0x' + 'c'.repeat(64)
const TX = '0x' + 'e'.repeat(64)

const ends = (over: Record<string, string> = {}) => ({
  message_id: MSG,
  from_hex: '', from_formatted: '', origin_chain: 'polkadot:2034', origin_tx: TX, origin_protocol: 'xcm',
  to_hex: ACCOUNT, to_formatted: '', dest_chain: 'ethereum:1', dest_tx: '', dest_protocol: 'snowbridge', ...over,
})
type QueryArgs = { query: string; query_params: { ids?: string[]; txs?: string[] } }

async function service(rows: ReturnType<typeof ends>[] | Error) {
  vi.resetModules()
  const fetchMock = vi.fn(() => { throw new Error('no request leaves this service') })
  vi.stubGlobal('fetch', fetchMock)
  const query = vi.fn(async ({ query: sql, query_params: p }: QueryArgs) => {
    if (!sql.includes('price_data.xcm_journey_ends')) return { json: async () => [] }
    if (rows instanceof Error) throw rows
    return { json: async () => p.txs ? rows.filter(r => p.txs!.includes(r.origin_tx)).map(r => ({ message_id: r.message_id })) : rows.filter(r => p.ids!.includes(r.message_id)) }
  })
  const api = await import('../src/services/xcmJourneyService.ts')
  api.initXcmJourneyService({ query } as never)
  return { ...api, query, fetchMock }
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('xcmJourneySourcesFor', () => {
  it('names both ends of a kept journey, whatever the case of the id asked for', async () => {
    const s = await service([ends({ from_hex: ACCOUNT, origin_chain: 'polkadot:1000', dest_chain: 'polkadot:2034', dest_protocol: 'xcm' })])
    const asked = MSG.toUpperCase().replace('0X', '0x')
    expect((await s.xcmJourneySourcesFor([asked])).get(asked)).toMatchObject({ from: ACCOUNT, origin: 'polkadot:1000', originTx: TX, destination: 'polkadot:2034' })
    expect(s.fetchMock).not.toHaveBeenCalled()
  })

  // An outbound journey often has no source account: its destination is what is asked for.
  it('keeps a journey with no source account', async () => {
    const s = await service([ends({ to_formatted: '6H6Y1zwJ8xFFmN7MxQVwnHXHFT4v41VwdhYWDiwF9s24', dest_chain: 'solana:101', dest_protocol: 'wh_portal' })])
    expect((await s.xcmJourneySourcesFor([MSG])).get(MSG)).toMatchObject({ from: '', destination: 'solana:101', toFormatted: '6H6Y1zwJ8xFFmN7MxQVwnHXHFT4v41VwdhYWDiwF9s24', destProtocol: 'wh_portal' })
  })

  it('leaves out a journey nothing knows, and one that names neither end', async () => {
    const s = await service([ends({ origin_chain: '', dest_chain: '' })])
    expect((await s.xcmJourneySourcesFor([MSG, UNKNOWN])).size).toBe(0)
    expect((await s.xcmJourneySourcesFor([])).size).toBe(0)
    expect(s.fetchMock).not.toHaveBeenCalled()
  })

  it('answers without the far ends when the read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const s = await service(new Error('database away'))
    expect((await s.xcmJourneySourcesFor([MSG])).size).toBe(0)
    expect((await s.xcmJourneysByOriginTx([TX])).size).toBe(0)
  })
})

describe('xcmJourneysByOriginTx', () => {
  it('finds the journeys a transaction began, keyed by its hash in lower case', async () => {
    const second = '0x' + '5'.repeat(64)
    const s = await service([ends(), ends({ message_id: second, dest_chain: 'polkadot:1000', dest_protocol: 'xcm' })])
    const found = (await s.xcmJourneysByOriginTx([TX.toUpperCase().replace('0X', '0x')])).get(TX)
    expect(found?.map(j => j.destination)).toEqual(['ethereum:1', 'polkadot:1000'])
    expect((await s.xcmJourneysByOriginTx([UNKNOWN])).size).toBe(0)
  })

  it('counts a transfer kept under several message ids once', async () => {
    const s = await service([ends(), ends({ message_id: '0x' + '6'.repeat(64) }), ends({ message_id: '16/00/96203' })])
    expect((await s.xcmJourneysByOriginTx([TX])).get(TX)).toHaveLength(1)
  })
})

describe('bridgeLabel', () => {
  it('names the bridges a reader knows', async () => {
    const { bridgeLabel } = await service([])
    expect(bridgeLabel('snowbridge')).toBe('Snowbridge')
    expect(bridgeLabel('basejump')).toBe('Basejump')
    expect(bridgeLabel('hyperbridge')).toBe('Hyperbridge')
    // Wormhole reaches Hydration as the Portal token bridge (via Moonbeam — the old MRL
    // route) and as Native Token Transfers. A reader knows both as Wormhole.
    for (const route of ['wh', 'wh_portal', 'wh_ntt']) expect(bridgeLabel(route)).toBe('Wormhole')
  })
  it('leaves a plain XCM journey unlabelled', async () => {
    const { bridgeLabel } = await service([])
    expect(bridgeLabel('xcm')).toBeNull()
    expect(bridgeLabel('xcm', 'xcm')).toBeNull()
    expect(bridgeLabel('')).toBeNull()
  })
  it('reads the bridge from whichever end has one, and shows an unlisted one by its own name', async () => {
    const { bridgeLabel } = await service([])
    expect(bridgeLabel('xcm', 'snowbridge')).toBe('Snowbridge')
    expect(bridgeLabel('snowbridge', 'xcm')).toBe('Snowbridge')
    expect(bridgeLabel('some_new_bridge')).toBe('some_new_bridge')
  })
})

describe('originTxExplorerUrl', () => {
  it('links an origin transaction on its own chain\'s explorer', async () => {
    const { originTxExplorerUrl } = await import('../src/services/explorerService.ts')
    const hash = '0xf1a9da7aebf2afa410577bcb4226d0c13e73a0569a2d5cc90ebf709ea98c9b8e'
    expect(originTxExplorerUrl('polkadot:2006', hash)).toBe(`https://astar.subscan.io/extrinsic/${hash}`)
    expect(originTxExplorerUrl('polkadot:0', '0xabc1')).toBe('https://polkadot.subscan.io/extrinsic/0xabc1')
    expect(originTxExplorerUrl('ethereum:1', '0xabc1')).toBe('https://etherscan.io/tx/0xabc1')
    expect(originTxExplorerUrl('solana:0', '0xabc1')).toBe('https://orbmarkets.io/tx/0xabc1')
    expect(originTxExplorerUrl('polkadot:2006', null)).toBeNull()
    expect(originTxExplorerUrl('not-a-chain', '0xabc1')).toBeNull()
    expect(originTxExplorerUrl('polkadot:2006', 'garbage')).toBeNull()
  })
})

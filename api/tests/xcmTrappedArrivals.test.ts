import { afterEach, describe, it, expect, vi } from 'vitest'
import { localAssetId, programFacts, sqdToCodecJson } from '../src/services/xcmTrappedArrivals.ts'

// The EWT transfer that motivated this (Energy Web X → Hydration, 2026-10-23): it
// offered EWT for BuyExecution after EWT stopped being a fee currency, and the whole
// 4,927 EWT was trapped. Decoded exactly as the runtime's XcmVersionedXcm renders it.
const EWT = { parents: 1, interior: { x1: [{ parachain: 3345 }] } }
const BENEFICIARY = '0xe6ae9de080e54efa391c582a3dfe9a40a7194b98ef008cd7e7690e02093c5538'
const program = [
  { reserveAssetDeposited: [{ id: EWT, fun: { fungible: '0x000000000000010b17dc4ba29d9c0000' } }] },
  { clearOrigin: null },
  { buyExecution: { fees: { id: EWT, fun: { fungible: '0x000000000000010b17dc4ba29d9c0000' } }, weightLimit: { unlimited: null } } },
  { depositAsset: { assets: { wild: { allCounted: 1 } }, beneficiary: { parents: 0, interior: { x1: [{ accountId32: { network: null, id: BENEFICIARY } }] } } } },
  { setTopic: '0x0aea574fb8ca13d8db6d2da2c46d149d929caa667027b5c0007fd833aad3470b' },
]

describe('programFacts', () => {
  it('names the beneficiary and the fee asset location of a reserve transfer', () => {
    expect(programFacts(program)).toEqual({ beneficiary: BENEFICIARY, feeLocation: EWT })
  })

  it('reads v3 shapes: a concrete asset id and a single junction as an object', () => {
    const v3 = [
      { buyExecution: { fees: { id: { concrete: { parents: 1, interior: { x1: { parachain: 3345 } } } } } } },
      { depositAsset: { beneficiary: { parents: 0, interior: { x1: { accountKey20: { key: '0x00302167F9597B9D90BD342311C5C4BE39BF0FA0' } } } } } },
    ]
    expect(programFacts(v3)).toEqual({
      beneficiary: '0x4554480000302167f9597b9d90bd342311c5c4be39bf0fa00000000000000000',
      feeLocation: EWT,
    })
  })

  it('reads a v5 PayFees as the fee asset', () => {
    expect(programFacts([{ payFees: { asset: { id: EWT, fun: { fungible: '0x01' } } } }]).feeLocation).toEqual(EWT)
  })

  it('names nobody when the program deposits nowhere local', () => {
    expect(programFacts([{ depositAsset: { beneficiary: { parents: 1, interior: { x1: [{ parachain: 1000 }] } } } }]).beneficiary).toBeNull()
  })
})

describe('sqdToCodecJson', () => {
  it('turns sqd enum variants into the keyed shape codecs take', () => {
    expect(sqdToCodecJson({ parents: 1, interior: { __kind: 'X1', value: [{ __kind: 'Parachain', value: 3345 }] } })).toEqual(EWT)
    expect(sqdToCodecJson({ parents: 1, interior: { __kind: 'Here' } })).toEqual({ parents: 1, interior: { here: null } })
    expect(sqdToCodecJson({ __kind: 'AccountId32', network: null, id: '0x01' })).toEqual({ accountId32: { network: null, id: '0x01' } })
  })
})

describe('localAssetId', () => {
  // Bifrost sends native HDX back as GeneralIndex 0 — a location the registry, which
  // maps foreign assets only, has no entry for: 1,070 trapped arrivals read blank.
  it('reads Hydration-own assets by GeneralIndex, from here or via the relay', () => {
    expect(localAssetId({ parents: 0, interior: { x1: [{ generalIndex: 0 }] } })).toBe(0)
    expect(localAssetId({ parents: 0, interior: { x1: { generalIndex: '222' } } })).toBe(222)
    expect(localAssetId({ parents: 1, interior: { x2: [{ parachain: 2034 }, { generalIndex: 5 }] } })).toBe(5)
  })

  it('leaves foreign locations to the registry', () => {
    expect(localAssetId(EWT)).toBeNull()
    expect(localAssetId({ parents: 1, interior: { x2: [{ parachain: 1000 }, { generalIndex: 1984 }] } })).toBeNull()
    expect(localAssetId({ parents: 1, interior: { here: null } })).toBeNull()
  })
})

describe('readFeeAssetAccepted', () => {
  afterEach(() => { vi.doUnmock('../src/services/nodeGate.ts'); vi.resetModules() })

  it('reads each fee asset in the block before the failure, asking for storage only', async () => {
    const asked: { method: string; params: string[] }[] = []
    const answers: Record<string, object> = { h9: { result: '0x01' }, h19: { result: null }, h29: { error: { code: 4003 } } }
    vi.resetModules()
    vi.doMock('../src/services/nodeGate.ts', () => ({
      nodeFetch: async (_url: string, { body }: { body: string }) => {
        const calls = JSON.parse(body) as { id: number; method: string; params: string[] }[]
        asked.push(...calls)
        return { ok: true, json: async () => calls.map(c => ({ id: c.id, ...answers[c.params[1]] })) }
      },
    }))
    const { readFeeAssetAccepted } = await import('../src/services/xcmTrappedArrivals.ts')
    const at = (blockHeight: number, feeAssetId: number | null) => ({ blockHeight, feeAssetId, feeAssetAccepted: null as boolean | null })
    const rows = [at(10, 5), at(20, 7), at(30, 7), at(40, 0), at(50, null), at(60, 5)]
    const unanswered = await readFeeAssetAccepted(rows, new Map([[9, 'h9'], [19, 'h19'], [29, 'h29'], [39, 'h39'], [49, 'h49']]), id => `k${id}`)
    expect(asked.map(c => [c.method, ...c.params])).toEqual([['state_getStorage', 'k5', 'h9'], ['state_getStorage', 'k7', 'h19'], ['state_getStorage', 'k7', 'h29']])
    expect(rows.map(r => r.feeAssetAccepted)).toEqual([true, false, null, null, null, null])
    expect(unanswered).toEqual([30])
  })
})

describe('trappedArrivals, before the node decoder is there', () => {
  afterEach(() => { vi.doUnmock('../src/services/pendingHeadService.ts'); vi.resetModules() })

  it('builds as soon as there is one, and a read without one does not put that off', async () => {
    vi.resetModules()
    let api: { isReady: Promise<unknown> } | null = null
    vi.doMock('../src/services/pendingHeadService.ts', () => ({ pendingNodeApi: () => api }))
    const { buildTrappedArrivals, trappedArrivals } = await import('../src/services/xcmTrappedArrivals.ts')
    const query = vi.fn(async () => ({ json: async () => [] }))
    const client = { query } as never
    expect(await trappedArrivals(client)).toEqual([])
    const built = buildTrappedArrivals(client, 5_000)
    expect(query).not.toHaveBeenCalled()
    api = { isReady: Promise.resolve() }
    await built
    expect(query).toHaveBeenCalledTimes(1)
  })
})

describe('trappedArrivals, before the first build is done', () => {
  afterEach(() => { vi.useRealTimers(); vi.doUnmock('../src/services/pendingHeadService.ts'); vi.resetModules() })
  const cold = async (isReady: Promise<unknown>) => {
    vi.resetModules()
    vi.doMock('../src/services/pendingHeadService.ts', () => ({ pendingNodeApi: () => ({ isReady }) }))
    const { trappedArrivals } = await import('../src/services/xcmTrappedArrivals.ts')
    const client = { query: async () => ({ json: async () => [] }) } as never
    const answered: number[] = []
    const read = (i: number) => trappedArrivals(client).then(() => { answered.push(i) })
    return { answered, reads: [read(1), read(2)] }
  }

  it('keeps every reader waiting, not only the one that started it', async () => {
    let ready = () => {}
    const { answered, reads } = await cold(new Promise<void>(resolve => { ready = resolve }))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(answered).toEqual([])
    ready()
    await Promise.all(reads)
    expect(answered).toHaveLength(2)
  })

  it('answers after a while when the node does not', async () => {
    vi.useFakeTimers()
    const { answered, reads } = await cold(new Promise(() => {}))
    await vi.advanceTimersByTimeAsync(9_000)
    expect(answered).toEqual([])
    await vi.advanceTimersByTimeAsync(2_000)
    await Promise.all(reads)
    expect(answered).toHaveLength(2)
  })
})

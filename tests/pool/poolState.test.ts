import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { updateErc20Registry } from '../../src/evm/balances.ts'
import { readPoolState, type PoolComposition } from '../../src/pool/poolState.ts'
import { getOmnipoolAccount, getStableswapPoolAccount } from '../../src/raw/snapshot.ts'
import * as storage from '../../src/types/storage.ts'
import { FakePoolRuntime } from '../support/fakePoolRuntime.ts'

const HDX = 0
const DOT = 5
const USDT = 10
const HOLLAR = 222
const OMNIPOOL = getOmnipoolAccount()
const POOL_A = `0x${'aa'.repeat(32)}`
const POOL_B = `0x${'bb'.repeat(32)}`
const HOLLAR_CONTRACT = `0x${'22'.repeat(20)}`
const word = (value: bigint) => `0x${value.toString(16).padStart(64, '0')}`

let runtime: FakePoolRuntime
let evmBalance: (entry: string) => string | undefined

const tokens = (account: string, assetId: number, free: bigint) =>
  runtime.set('Tokens.Accounts', [account, assetId], { free, reserved: 0n, frozen: 0n })
const native = (account: string, free: bigint) => runtime.set('System.Account', account, { data: { free } })
const omnipoolAsset = (assetId: number, shares: bigint) =>
  runtime.set('Omnipool.Assets', assetId, { hubReserve: 1n, shares, protocolShares: 2n, cap: 3n, tradable: { bits: 15 } })
const stableswap = (poolId: number, assets: number[]) =>
  ({ poolId, assets, initialAmplification: 100, finalAmplification: 100, initialBlock: 0, finalBlock: 0, fee: 400 })
const only = (part: Partial<PoolComposition>): PoolComposition =>
  ({ omnipoolAssetIds: null, xykPools: null, stableswapPools: null, ...part })

beforeEach(() => {
  runtime = new FakePoolRuntime()
  // Every EVM balance reads 0 unless a test answers it by contract.
  const answer = runtime.state.get.bind(runtime.state)
  runtime.state.get = entry => entry.startsWith('EVM.') ? evmBalance(entry) : answer(entry)
  evmBalance = () => undefined
  updateErc20Registry(new Map([[HOLLAR, HOLLAR_CONTRACT]]), new Set())
})

afterEach(() => {
  updateErc20Registry(new Map(), new Set())
})

describe('readPoolState', () => {
  it('takes each reserve from where its asset lives', async () => {
    evmBalance = () => word(77n)
    native(OMNIPOOL, 500n)
    native(POOL_A, 600n)
    omnipoolAsset(HDX, 9n)
    omnipoolAsset(DOT, 9n)
    omnipoolAsset(HOLLAR, 9n)
    tokens(OMNIPOOL, DOT, 50n)
    tokens(OMNIPOOL, HOLLAR, 1n) // stale substrate copy of an ERC-20 balance
    tokens(POOL_A, DOT, 60n)
    tokens(getStableswapPoolAccount(110), USDT, 70n)
    runtime.set('Tokens.TotalIssuance', 110, 1_000n)

    const state = await readPoolState(runtime.block(), {
      omnipoolAssetIds: [HDX, DOT, HOLLAR],
      xykPools: [{ poolAccount: POOL_A, assetA: HDX, assetB: DOT }, { poolAccount: POOL_B, assetA: HOLLAR, assetB: DOT }],
      stableswapPools: [stableswap(110, [HOLLAR, USDT])],
    })

    expect([...state.omnipoolAssets].map(([id, asset]) => [id, asset.reserve])).toEqual([[HDX, 500n], [DOT, 50n], [HOLLAR, 77n]])
    expect(state.xykPools).toEqual([
      { assetA: HDX, assetB: DOT, reserveA: 600n, reserveB: 60n },
      { assetA: HOLLAR, assetB: DOT, reserveA: 77n, reserveB: 0n },
    ])
    expect(state.stableswapPools[0]).toMatchObject({ poolId: 110, reserves: [77n, 70n], totalIssuance: 1_000n })
    expect(state.totalIssuances).toEqual(new Map([[110, 1_000n]]))
  })

  it('falls back to the shares where no Omnipool balance is known, and skips an asset with no state', async () => {
    omnipoolAsset(HDX, 9n)
    omnipoolAsset(DOT, 8n)
    omnipoolAsset(HOLLAR, 7n)
    tokens(OMNIPOOL, DOT, 0n)

    const { omnipoolAssets } = await readPoolState(runtime.block(), only({ omnipoolAssetIds: [HDX, DOT, HOLLAR, USDT] }))

    expect([...omnipoolAssets].map(([id, asset]) => [id, asset.reserve])).toEqual([[HDX, 9n], [DOT, 8n], [HOLLAR, 7n]])
  })

  it('never overwrites a substrate balance outside the Omnipool with an EVM one', async () => {
    evmBalance = () => word(77n)
    tokens(POOL_A, HOLLAR, 5n)
    tokens(getStableswapPoolAccount(110), HOLLAR, 6n)

    const state = await readPoolState(runtime.block(), only({
      xykPools: [{ poolAccount: POOL_A, assetA: HOLLAR, assetB: DOT }],
      stableswapPools: [stableswap(110, [HOLLAR, USDT])],
    }))

    expect(state.xykPools[0]).toMatchObject({ reserveA: 5n, reserveB: 0n })
    expect(state.stableswapPools[0].reserves).toEqual([6n, 0n])
    expect(runtime.requests.some(({ item }) => item === 'EVM.AccountStorages')).toBe(false)
  })

  it('states the stored ramp, fee and pegs, and keeps a pool storage does not hold', async () => {
    runtime.set('Stableswap.Pools', 100, { assets: [DOT, USDT], initialAmplification: 100, finalAmplification: 300, initialBlock: 1_000, finalBlock: 3_000, fee: 200 })
    runtime.set('Stableswap.PoolPegs', 100, { current: [[1n, 1n], [3n, 2n]] })
    runtime.set('Stableswap.PoolPegs', 101, { current: [] })
    runtime.set('Tokens.TotalIssuance', 101, 0n)

    const { stableswapPools } = await readPoolState(runtime.block(2_000), only({
      stableswapPools: [stableswap(100, [DOT, USDT]), stableswap(101, [DOT, HOLLAR])],
    }))

    expect(stableswapPools).toEqual([
      { poolId: 100, assets: [DOT, USDT], reserves: [0n, 0n], amplification: 200n, fee: 200, totalIssuance: undefined, pegMultipliers: [[1n, 1n], [3n, 2n]] },
      { poolId: 101, assets: [DOT, HOLLAR], reserves: [0n, 0n], amplification: 100n, fee: 400, totalIssuance: undefined, pegMultipliers: undefined },
    ])
  })

  it('needs at most seven requests and three slots for a whole block, however many pools', async () => {
    omnipoolAsset(HOLLAR, 1n)
    const xykPools = Array.from({ length: 300 }, (_, i) => ({ poolAccount: `0x${(i + 1).toString(16).padStart(64, '0')}`, assetA: i % 9 ? DOT : HDX, assetB: i % 7 ? USDT : HOLLAR }))

    await readPoolState(runtime.block(), {
      omnipoolAssetIds: [HDX, DOT, HOLLAR],
      xykPools,
      stableswapPools: Array.from({ length: 18 }, (_, i) => stableswap(100 + i, [HOLLAR, USDT])),
    })

    expect(runtime.requests.map(({ item }) => item).sort()).toEqual([
      'EVM.AccountStorages', 'Omnipool.Assets', 'Stableswap.PoolPegs', 'Stableswap.Pools',
      'System.Account', 'Tokens.Accounts', 'Tokens.TotalIssuance',
    ])
    expect(runtime.maxInFlight).toBe(3)
  })

  it('reads nothing for families that do not exist yet', async () => {
    runtime.codecs['Tokens.Accounts'] = undefined

    expect(await readPoolState(runtime.block(), only({}))).toEqual({
      omnipoolAssets: new Map(), xykPools: [], stableswapPools: [], totalIssuances: new Map(),
    })
    expect(runtime.requests).toEqual([])
  })

  const everything: PoolComposition = {
    omnipoolAssetIds: [HDX, HOLLAR],
    xykPools: [{ poolAccount: POOL_A, assetA: HDX, assetB: DOT }],
    stableswapPools: [stableswap(110, [HOLLAR, USDT])],
  }

  it.each([
    'Omnipool.Assets', 'Tokens.Accounts', 'Tokens.TotalIssuance', 'System.Account',
    'Stableswap.Pools', 'Stableswap.PoolPegs', 'EVM.AccountStorages',
  ] as const)('rejects the whole state when only the %s read fails', async item => {
    omnipoolAsset(HOLLAR, 1n)
    runtime.failing.add(item)

    await expect(readPoolState(runtime.block(), everything)).rejects.toThrow('Failed to read pool state at block 15000000')
  })

  it.each([
    'Omnipool.Assets', 'Tokens.Accounts', 'Tokens.TotalIssuance', 'System.Account', 'EVM.AccountStorages',
  ] as const)('rejects a runtime whose %s it cannot decode', async item => {
    omnipoolAsset(HOLLAR, 1n)
    delete runtime.codecs[item]

    await expect(readPoolState(runtime.block(), everything)).rejects.toThrow()
  })

  it('reads older runtimes: the first System.Account layout, no Stableswap.Pools codec', async () => {
    runtime.codecs['System.Account'] = storage.system.account.v100
    delete runtime.codecs['Stableswap.Pools']
    native(POOL_A, 600n)

    const state = await readPoolState(runtime.block(), everything)

    expect(state.xykPools[0].reserveA).toBe(600n)
    expect(state.stableswapPools[0]).toMatchObject({ fee: 400, amplification: 100n })
  })

  it('takes missing peg storage for "not launched yet" only until it has been seen', async () => {
    // Having seen it is module state, so this test needs modules of its own.
    vi.resetModules()
    const { readPoolState } = await import('../../src/pool/poolState.ts')
    const storage = await import('../../src/types/storage.ts')
    const runtime = new (await import('../support/fakePoolRuntime.ts')).FakePoolRuntime()
    const pools = only({ stableswapPools: [stableswap(110, [DOT, USDT])] })
    delete runtime.codecs['Stableswap.PoolPegs']
    expect((await readPoolState(runtime.block(), pools)).stableswapPools[0].pegMultipliers).toBeUndefined()

    runtime.codecs['Stableswap.PoolPegs'] = storage.stableswap.poolPegs.v305
    runtime.set('Stableswap.PoolPegs', 110, { current: [[1n, 1n], [2n, 1n]] })
    expect((await readPoolState(runtime.block(), pools)).stableswapPools[0].pegMultipliers).toEqual([[1n, 1n], [2n, 1n]])

    delete runtime.codecs['Stableswap.PoolPegs']
    await expect(readPoolState(runtime.block(), pools)).rejects.toThrow('Unsupported Stableswap.PoolPegs storage')
  })
})

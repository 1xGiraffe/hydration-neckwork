import type { OmnipoolAssetState, StableswapPool, XYKPool } from '../price/types.ts'
import type { Block } from '../types/support.ts'
import * as storage from '../types/storage.ts'
import { isKnownErc20, readErc20BalancesForHolders } from '../evm/balances.js'
import {
  getOmnipoolAccount,
  getStableswapPoolAccount,
  NATIVE_ASSET_ID,
  stableswapAmplificationAt,
  withStoredStableswapParams,
} from '../raw/snapshot.js'
import { chunk, concurrencyLimit } from '../util/collections.js'

/** Reads in flight at once. The RPC endpoint refuses a client that holds too many. */
const MAX_READS_IN_FLIGHT = 3
/** Keys per `state_queryStorageAt`: every pool reserve of today's chain fits in one call. */
const MAX_KEYS_PER_READ = 1_000

export interface PoolComposition {
  /** Omnipool members, or null where the pallet does not exist yet. */
  omnipoolAssetIds: number[] | null
  xykPools: Array<{ poolAccount: string; assetA: number; assetB: number }> | null
  stableswapPools: Array<{
    poolId: number
    assets: number[]
    initialAmplification: number
    finalAmplification: number
    initialBlock: number
    finalBlock: number
    fee: number
  }> | null
}

export interface PoolState {
  omnipoolAssets: Map<number, OmnipoolAssetState>
  xykPools: XYKPool[]
  stableswapPools: StableswapPool[]
  /** Share issuance per stableswap pool, positive ones only. */
  totalIssuances: Map<number, bigint>
}

type Limit = <T>(task: () => Promise<T>) => Promise<T>

async function readMany<K, V>(limit: Limit, keys: K[], read: (page: K[]) => Promise<V[]>): Promise<V[]> {
  return (await Promise.all(chunk(keys, MAX_KEYS_PER_READ).map(page => limit(() => read(page))))).flat()
}

type NativeAccounts = Array<{ data: { free: bigint } } | undefined>

function nativeAccountReader(block: Block): ((accounts: string[]) => Promise<NativeAccounts>) | null {
  const { v205, v100 } = storage.system.account
  if (v205.is(block)) return accounts => v205.getMany(block, accounts)
  if (v100.is(block)) return accounts => v100.getMany(block, accounts)
  return null
}

let poolPegStorageSeen = false

type PoolPegs = Array<{ current?: Array<[bigint, bigint]> } | undefined>

function poolPegReader(block: Block): ((poolIds: number[]) => Promise<PoolPegs>) | null {
  const { v378, v323, v305 } = storage.stableswap.poolPegs
  if (v378.is(block)) return poolIds => v378.getMany(block, poolIds)
  if (v323.is(block)) return poolIds => v323.getMany(block, poolIds)
  if (v305.is(block)) return poolIds => v305.getMany(block, poolIds)
  return null
}

/**
 * The state of every pool in `composition` at `block`, one batched read per storage
 * item for all pool families together.
 *
 * Where an asset's reserve lives depends on the asset: native HDX in `System.Account`,
 * an ERC-20 registry asset in its contract's EVM storage, every other asset in
 * `Tokens.Accounts`. The EVM read follows the others because, outside the Omnipool,
 * only a side they left at zero is read there; a zero from it means "nothing read" and
 * never overwrites.
 *
 * Fails closed: an undecodable storage item that the composition needs, or any failed
 * read, rejects the whole state, so an unknown runtime or a dropped request cannot be
 * priced with plausible-looking fallback reserves.
 */
export async function readPoolState(block: Block, composition: PoolComposition): Promise<PoolState> {
  const omnipoolAssetIds = composition.omnipoolAssetIds ?? []
  const xykEntries = composition.xykPools ?? []
  const stableswapEntries = composition.stableswapPools ?? []
  const omnipoolAccount = getOmnipoolAccount()

  const omnipoolStorage = storage.omnipool.assets.v115
  const tokenStorage = storage.tokens.accounts.v108
  const issuanceStorage = storage.tokens.totalIssuance.v108
  const readNativeAccounts = nativeAccountReader(block)
  const readPegs = poolPegReader(block)

  if (composition.omnipoolAssetIds != null && !omnipoolStorage.is(block)) {
    throw new Error(`Unsupported Omnipool.Assets storage at block ${block.height}`)
  }
  if ((composition.omnipoolAssetIds ?? composition.xykPools ?? composition.stableswapPools) != null && !tokenStorage.is(block)) {
    throw new Error(`Unsupported Tokens.Accounts storage at block ${block.height}`)
  }
  if (composition.stableswapPools != null && !issuanceStorage.is(block)) {
    throw new Error(`Unsupported Tokens.TotalIssuance storage at block ${block.height}`)
  }
  if (stableswapEntries.length > 0) {
    // Absent before the pegs launched; once seen, losing its codec must not unpeg a pool.
    if (readPegs == null && poolPegStorageSeen) {
      throw new Error(`Unsupported Stableswap.PoolPegs storage at block ${block.height}`)
    }
    poolPegStorageSeen ||= readPegs != null
  }

  // One key list per storage item; each family finds its answers by offset.
  const tokenKeys: [string, number][] = omnipoolAssetIds.map(assetId => [omnipoolAccount, assetId])
  const nativeAccounts: string[] = []
  const addSide = (account: string, assetId: number): { native: boolean; index: number } => {
    if (assetId === NATIVE_ASSET_ID) return { native: true, index: nativeAccounts.push(account) - 1 }
    return { native: false, index: tokenKeys.push([account, assetId]) - 1 }
  }
  const xykSides = xykEntries.map(pool => [addSide(pool.poolAccount, pool.assetA), addSide(pool.poolAccount, pool.assetB)] as const)
  if (nativeAccounts.length > 0 && readNativeAccounts == null) {
    throw new Error(`Unsupported System.Account storage at block ${block.height}`)
  }
  const omnipoolNativeIndex = omnipoolAssetIds.includes(NATIVE_ASSET_ID) ? nativeAccounts.push(omnipoolAccount) - 1 : -1
  const stableswapOffsets = stableswapEntries.map(pool => {
    const offset = tokenKeys.length
    for (const assetId of pool.assets) tokenKeys.push([getStableswapPoolAccount(pool.poolId), assetId])
    return offset
  })
  const shareIds = stableswapEntries.map(pool => pool.poolId)

  try {
    const limit = concurrencyLimit(MAX_READS_IN_FLIGHT)
    const [tokenBalances, omnipoolStates, natives, issuances, pegs, storedStableswapPools] = await Promise.all([
      readMany(limit, tokenKeys, page => tokenStorage.getMany(block, page)),
      readMany(limit, omnipoolAssetIds, page => omnipoolStorage.getMany(block, page)),
      readNativeAccounts == null ? [] : readMany(limit, nativeAccounts, readNativeAccounts),
      readMany(limit, shareIds, page => issuanceStorage.getMany(block, page)),
      readPegs == null ? [] : readMany(limit, shareIds, readPegs),
      limit(() => withStoredStableswapParams(block, stableswapEntries)),
    ])

    const omnipoolAssets = new Map<number, OmnipoolAssetState>()
    omnipoolAssetIds.forEach((assetId, index) => {
      const asset = omnipoolStates[index]
      if (!asset) return
      const free = tokenBalances[index]?.free ?? 0n
      omnipoolAssets.set(assetId, {
        hubReserve: asset.hubReserve,
        // `Tokens.Accounts` is stale or empty for an ERC-20 asset. Until a balance is
        // known the shares stand in for the reserve.
        reserve: !isKnownErc20(assetId) && free > 0n ? free : asset.shares,
        shares: asset.shares,
        protocolShares: asset.protocolShares,
        cap: asset.cap,
        tradable: asset.tradable.bits,
      })
    })
    const omnipoolNative = omnipoolAssets.get(NATIVE_ASSET_ID)
    if (omnipoolNative) {
      if (readNativeAccounts == null) throw new Error(`Unsupported System.Account storage at block ${block.height}`)
      const free = natives[omnipoolNativeIndex]?.data.free ?? 0n
      if (free > 0n) omnipoolNative.reserve = free
    }

    const xykReserves = xykSides.map(sides => sides.map(({ native, index }) =>
      (native ? natives[index]?.data.free : tokenBalances[index]?.free) ?? 0n))
    const stableswapReserves = stableswapEntries.map((pool, index) =>
      pool.assets.map((_, side) => {
        const free = tokenBalances[stableswapOffsets[index] + side]?.free ?? 0n
        return free > 0n ? free : 0n
      }))

    // Every ERC-20 balance still missing, all holders in one read.
    const erc20Requests: Array<{ assetIds: number[]; poolAccountHex: string }> = []
    const erc20Apply: Array<(balances: bigint[]) => void> = []
    const fillZeroSides = (reserves: bigint[], assetIds: number[], poolAccountHex: string): void => {
      if (!assetIds.some((assetId, side) => reserves[side] === 0n && isKnownErc20(assetId))) return
      erc20Requests.push({ assetIds, poolAccountHex })
      erc20Apply.push(balances => {
        balances.forEach((balance, side) => {
          if (reserves[side] === 0n && balance > 0n) reserves[side] = balance
        })
      })
    }
    const omnipoolErc20Ids = [...omnipoolAssets.keys()].filter(isKnownErc20)
    if (omnipoolErc20Ids.length > 0) {
      erc20Requests.push({ assetIds: omnipoolErc20Ids, poolAccountHex: omnipoolAccount })
      erc20Apply.push(balances => {
        balances.forEach((balance, index) => {
          if (balance > 0n) omnipoolAssets.get(omnipoolErc20Ids[index])!.reserve = balance
        })
      })
    }
    xykEntries.forEach((pool, index) => fillZeroSides(xykReserves[index], [pool.assetA, pool.assetB], pool.poolAccount))
    stableswapEntries.forEach((pool, index) =>
      fillZeroSides(stableswapReserves[index], pool.assets, getStableswapPoolAccount(pool.poolId)))
    if (erc20Requests.length > 0) {
      const balances = await readErc20BalancesForHolders(block, erc20Requests)
      erc20Apply.forEach((apply, index) => apply(balances[index]))
    }

    const totalIssuances = new Map<number, bigint>()
    shareIds.forEach((poolId, index) => {
      const issuance = issuances[index]
      if (issuance !== undefined && issuance > 0n) totalIssuances.set(poolId, issuance)
    })

    return {
      omnipoolAssets,
      xykPools: xykEntries.map((pool, index) => ({
        assetA: pool.assetA,
        assetB: pool.assetB,
        reserveA: xykReserves[index][0],
        reserveB: xykReserves[index][1],
      })),
      // The amplification ramp and fee come from storage: the composition cache's
      // event-maintained copy drifts from it.
      stableswapPools: storedStableswapPools.map((pool, index) => {
        const current = pegs[index]?.current
        return {
          poolId: pool.poolId,
          assets: pool.assets,
          reserves: stableswapReserves[index],
          amplification: stableswapAmplificationAt(pool, block.height),
          fee: pool.fee,
          totalIssuance: totalIssuances.get(pool.poolId),
          pegMultipliers: current != null && current.length > 0 ? current : undefined,
        }
      }),
      totalIssuances,
    }
  } catch (error) {
    throw new Error(`Failed to read pool state at block ${block.height}`, { cause: error })
  }
}

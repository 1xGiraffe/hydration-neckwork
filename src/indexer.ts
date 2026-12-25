import { processor } from './processor.js'
import { Database } from './db/database.js'
import { AssetRegistryTracker } from './registry/tracker.js'
import { AtokenReserveMap } from './registry/atokenReserves.js'
import { PoolCompositionCache } from './pool/compositionCache.js'
import { readPoolState } from './pool/poolState.js'
import { resolvePrices } from './price/graph.js'
import { UniswapV3PoolTracker } from './price/uniswapV3.js'
import { config } from './config.js'
import { validateBlockRange } from './blockRange.js'
import type { OmnipoolAssetState, XYKPool, StableswapPool } from './price/types.ts'
import { hasAssetRegistryMetadataEvent } from './registry/events.js'
import { isSwapEvent } from './registry/swapEvents.js'
import { extractTradeVolumeFromSwaps, extractVolumeFromSwaps, mergePriceAndVolumeRows } from './blocks/extractVolume.js'
import { ICE_SOLUTION_CALL } from './blocks/icePotSettlement.js'
import { updateErc20Registry, type AtokenReserveRef } from './evm/balances.js'
import {
  ClickHouseSnapshotReader,
  diffAssetRows,
  type HistoricalSnapshotEntry,
  type HistoricalSnapshotState,
} from './history/clickhouseSnapshotReader.js'
import {
  loadNativeAssetInfo,
  nativeAssetInfoToMetadata,
  nativeAssetInfoToRow,
} from './nativeAsset.js'
import { toClickHouseBlockTime } from './db/timestamp.js'
import { fetchChainHead, waitForFinalityAbove } from './rpc/head.js'
import {
  detectPoolAffectingSetStorage,
  getOmnipoolAccount,
  getStableswapPoolAccount,
} from './raw/snapshot.js'
import { createSnapshotRpcClient, loadRuntimeAt } from './scripts/snapshotRuntime.js'
import { extractRuntimeErrorNames } from './raw/runtimeErrorNames.js'
import type { RpcClient } from '@subsquid/rpc-client'
import type { ClickHouseStore } from './store/clickhouseStore.js'

// Chain time between asset-registry scans while backfilling: the 10,000-block
// interval this replaces was 1,000 minutes at the 6 s era's cadence, and that is
// the parity this constant preserves from here on — backfill reads the interval
// off the historical blocks' own timestamps, so future cadences change nothing.
// Over the ~12-15 s years (2022 through Q2 2025) it scans ~2-2.5× as often as
// the old block-count interval did there: more scans, never fewer, accepted as
// a bounded cost of one cadence-independent constant.
const BACKFILL_ASSET_SNAPSHOT_INTERVAL_MINUTES = 1_000

// Transfer events that can move a pool reserve, and so must stop a block being
// skipped as price-irrelevant. Every one must also be subscribed in processor.ts —
// an unsubscribed name never appears in `block.events`, so listing it here alone
// matches nothing (tests/processorSubscriptions.test.ts pins the two together).
//
// `Currencies.Transferred` is the load-bearing half: an aToken or ERC-20 leg is
// reported as that event ALONE, and those are exactly the reserves the GDOT /
// GETH / GSOL stableswap pools hold. Matching only `Tokens.Transfer` let an
// aToken liquidity add into one of those pools skip its own block — the
// Stableswap.LiquidityAdded that accompanies it is deliberately ignored by the
// composition cache — so the moved reserve reached no price row until some later
// swap happened to unskip a block. `Balances.Transfer` is the same case for
// native HDX, an Omnipool and XYK reserve that no Tokens/Currencies event reports.
// Only `from`/`to` are read, and all three events carry them.
const POOL_TRANSFER_EVENTS = new Set(['Tokens.Transfer', 'Currencies.Transferred', 'Balances.Transfer'])

let errorNamesRpc: RpcClient | null = null
// Snapshot a spec version's pallet error names into runtime_error_names. Loads
// metadata over RPC only at baseline + each runtime upgrade (rare), never per
// block. Non-fatal: a fetch failure is logged and left to the next restart /
// the one-time backfill — it must never stall indexing.
async function snapshotRuntimeErrorNames(store: ClickHouseStore, hash: string, specVersion: number): Promise<void> {
  try {
    errorNamesRpc ??= createSnapshotRpcClient()
    const runtime = await loadRuntimeAt(errorNamesRpc, hash)
    const rows = extractRuntimeErrorNames(runtime.metadata, specVersion)
    if (rows.length) store.addRuntimeErrorNames(rows)
  } catch (error) {
    console.error(`[Runtime] error-name snapshot failed at ${hash} (spec_version ${specVersion}):`, error)
  }
}

export interface RunOptions {
  fromBlock?: number
  toBlock?: number
  pipelineId?: string
  requireFinalizedRaw?: boolean
}

function getHistoricalSnapshotEntry(
  result: IteratorResult<HistoricalSnapshotEntry, void> | null,
): HistoricalSnapshotEntry | null {
  if (result == null || result.done === true) {
    return null
  }

  return result.value
}

function syncRegistryPricingState(
  registry: AssetRegistryTracker,
  atokenUnderlyings: Map<string, number>,
  atokenReserveRefs: Map<string, AtokenReserveRef>,
  uniswapV3Pools: UniswapV3PoolTracker,
): {
  atokenEquivalences: [number, number][]
  atokenIds: Set<number>
  lpEquivalences: Map<number, number>
} {
  const atokenEquivalences = registry.getAtokenEquivalences(atokenUnderlyings)
  const atokenIds = registry.getAtokenIds(atokenUnderlyings)
  // Recomputed whole on every sync, never accumulated: the rule is a pure function
  // of the registry and the reserve map, and an accumulating map kept a wrong alias
  // (2-Pool-PRIME → PRIME) alive until the process restarted.
  const lpEquivalences = new Map(registry.getLpAliases(atokenUnderlyings))
  console.log(`[LpAlias] ${[...lpEquivalences].map(([lp, w]) => `${lp} → ${w}`).join(', ') || 'none'}`)

  const erc20Contracts = registry.getErc20Contracts()
  updateErc20Registry(erc20Contracts, registry.getReserveAtokenIds(atokenUnderlyings), atokenReserveRefs)
  uniswapV3Pools.setErc20Contracts(erc20Contracts)

  return { atokenEquivalences, atokenIds, lpEquivalences }
}

export async function run(options: RunOptions = {}): Promise<void> {
  validateBlockRange(options)
  const pipelineId = options.pipelineId ?? process.env.INDEXER_PIPELINE_ID ?? 'main'
  const requireFinalizedRaw = options.requireFinalizedRaw ?? process.env.MAIN_REQUIRE_FINALIZED_RAW !== 'false'
  const deferHistoricalPublication = options.toBlock != null && requireFinalizedRaw
  const database = new Database(pipelineId, {
    deferPublication: deferHistoricalPublication,
    publishAtBlock: options.toBlock,
    startAtGenesis: options.fromBlock === 0,
  })
  const nativeAssetInfo = await loadNativeAssetInfo()
  if (nativeAssetInfo) {
    console.log(
      `[NativeAsset] Loaded ${nativeAssetInfo.symbol} from chain properties ` +
      `(asset_id=${nativeAssetInfo.assetId}, decimals=${nativeAssetInfo.decimals})`,
    )
  }
  const nativeAssetMetadata = nativeAssetInfo ? nativeAssetInfoToMetadata(nativeAssetInfo) : undefined
  const nativeAssetRow = nativeAssetInfo ? nativeAssetInfoToRow(nativeAssetInfo) : undefined
  const snapshotReader = new ClickHouseSnapshotReader({
    nativeAssetRow,
    finalizedOnly: requireFinalizedRaw,
  })

  const { height: lastProcessedBlock } = await database.connect()

  let startBlock = options.fromBlock
  if (startBlock === undefined) {
    // Resume from last checkpoint
    startBlock = lastProcessedBlock
    if (startBlock > 0) {
      console.log(`[Main] Resuming ${pipelineId} from checkpoint: block ${startBlock}`)
    } else if (options.toBlock == null) {
      // Fresh, unbounded run (the live follower): default to chain head and go
      // forward; backfill fills history downward. Avoids re-indexing from genesis
      // on a clean database. Falls back to 0 if the head can't be resolved.
      const head = await fetchChainHead(config.RPC_URL)
      if (head != null) {
        startBlock = head
        console.log(`[Main] Fresh ${pipelineId}: starting live at chain head ${head} (backfill fills history downward)`)
      } else {
        console.warn(`[Main] Fresh ${pipelineId}: could not resolve chain head from ${config.RPC_URL}; starting from block 0`)
      }
    }
  } else {
    console.log(`[Main] Starting ${pipelineId} from block ${startBlock} (--from-block override)`)
  }

  if (requireFinalizedRaw) {
    console.log('[Main] Historical raw snapshot reads require finalized raw ranges')
  }
  if (deferHistoricalPublication) {
    console.log('[Main] Deferring historical publication until the bounded range completes')
  }

  // Override processor's block range
  processor.setBlockRange({
    from: startBlock,
    to: options.toBlock,
  })

  const registry = new AssetRegistryTracker(BACKFILL_ASSET_SNAPSHOT_INTERVAL_MINUTES, nativeAssetMetadata, {
    includeUnresolvedAssets: false,
  })
  let historicalRegistryInitialized = false
  const compositionCache = new PoolCompositionCache()
  // Concentrated-liquidity pools, fed from every block's EVM logs. Seeded with
  // what is indexed below the first block this run processes: a resumed run
  // starts after its checkpoint, a ranged or fresh one at `startBlock` itself.
  const uniswapV3Pools = new UniswapV3PoolTracker()
  const resumesAfterCheckpoint = options.fromBlock == null && lastProcessedBlock > 0
  await uniswapV3Pools.loadFromClickHouse(resumesAfterCheckpoint ? startBlock : Math.max(0, startBlock - 1))
  let previousHistoricalSnapshot: HistoricalSnapshotState | null = null

  let lastLogBlock = startBlock
  const archiveLogInterval = 1000
  const liveLogInterval = 1
  let currentLogInterval = archiveLogInterval
  let isLiveMode = false

  // State tracking for parent hash validation and runtime upgrades
  let previousBlockHash: string | null = null
  let previousBlockHeight: number | null = null
  let previousSpecVersion: number | null = null

    // Previous prices for carry-forward optimization
  let previousPrices: Map<number, string> | null = null
  let lastUnpricedKey = ''
  let lastUniswapV3EdgeKey = ''
  let atokenEquivalences: [number, number][] = []
  let atokenIds: Set<number> = new Set()
  // Authoritative wrapper↔base relation from Aave's initialized reserves; a
  // duplicated symbol (four USDC ids) cannot be resolved without it. Reloaded on
  // registry changes, which is when a new wrapper can appear.
  const atokenReserves = new AtokenReserveMap()
  await atokenReserves.refresh()
  // LP → wrapper equivalences (e.g. 2-Pool-GDOT(690) → GDOT(69))
  // Detected from asset registry symbol patterns (N-Pool-X → X)
  let lpEquivalences = new Map<number, number>()
  // Tracking for skip rate logging
  let blocksSkipped = 0
  let blocksProcessed = 0
  let swapEventsProcessed = 0

  // Only a run without an end follows the head; a bounded one stops below it.
  if (options.toBlock == null) await waitForFinalityAbove(config.RPC_URL, lastProcessedBlock, '[Main]')

  await processor.run(database, async (ctx) => {
    // Preserve continuity across sequential batches. A retry/backward replay
    // resets the boundary state; a forward gap is an integrity failure. Every
    // block inside the batch is checked below as well.
    const firstHeight = ctx.blocks[0]?.header.height
    if (firstHeight != null && previousBlockHeight != null) {
      if (firstHeight <= previousBlockHeight) {
        previousBlockHash = null
        previousBlockHeight = null
        // The v3 tracker's liquidity is an ACCUMULATOR over Mint/Burn, so unlike
        // the boundary-hash state it cannot simply be reset — replaying a block
        // would add its Mints to `L` a second time, silently inflating the pool's
        // price edge and its liquidity weight until the next Swap (which assigns
        // rather than accumulates) resynced it. Re-seed from the last persisted
        // anchor instead, which the loader walks forward from.
        await uniswapV3Pools.loadFromClickHouse(firstHeight - 1)
      } else if (firstHeight > previousBlockHeight + 1) {
        throw new Error(`[Integrity] Processor gap between blocks ${previousBlockHeight} and ${firstHeight}`)
      }
    }

    // Detect live mode from the processor context. Small bounded historical ranges
    // must still use finalized raw snapshots and must not be treated as live.
    if (!isLiveMode && ctx.isHead && options.toBlock == null) {
      console.log('[Progress] Caught up to chain tip, switching to live mode (volumes now active)')
      isLiveMode = true
      currentLogInterval = liveLogInterval
      registry.setSnapshotIntervalMinutes(config.SNAPSHOT_INTERVAL_MINUTES)
    }

    let historicalSnapshotStream: AsyncGenerator<HistoricalSnapshotEntry, void, unknown> | null = null
    let nextHistoricalSnapshot: IteratorResult<HistoricalSnapshotEntry, void> | null = null
    let matchedHistoricalSnapshots = 0
    let historicalSnapshotStreamFailed = false
    const firstBatchBlock = ctx.blocks[0]?.header.height
    const lastBatchBlock = ctx.blocks[ctx.blocks.length - 1]?.header.height
    const advanceHistoricalSnapshot = async (): Promise<void> => {
      if (historicalSnapshotStream == null || historicalSnapshotStreamFailed) return

      try {
        nextHistoricalSnapshot = await historicalSnapshotStream.next()
      } catch (error) {
        if (requireFinalizedRaw) {
          throw new Error(
            `Failed while streaming finalized raw snapshots for batch ${firstBatchBlock}-${lastBatchBlock}: ` +
            (error instanceof Error ? error.message : String(error)),
          )
        }
        historicalSnapshotStreamFailed = true
        nextHistoricalSnapshot = null
        console.error(
          `[History] Failed while streaming raw snapshots for batch ${firstBatchBlock}-${lastBatchBlock}, falling back to RPC for remaining blocks:`,
          error,
        )
        await historicalSnapshotStream.return(undefined)
        historicalSnapshotStream = null
      }
    }
    // Use stored raw snapshots whenever they exist, even if this batch reaches head.
    // Falling back to RPC should be a per-block missing-snapshot case, not a whole-batch
    // decision based on ctx.isHead.
    const shouldLoadHistoricalSnapshots = !isLiveMode && ctx.blocks.length > 0
    if (shouldLoadHistoricalSnapshots) {
      try {
        if (requireFinalizedRaw) {
          await snapshotReader.assertFinalizedCoverage(firstBatchBlock, lastBatchBlock)
        }
        historicalSnapshotStream = snapshotReader.streamRange(firstBatchBlock, lastBatchBlock)
        await advanceHistoricalSnapshot()
      } catch (error) {
        if (requireFinalizedRaw) {
          throw error
        }
        console.error(
          `[History] Failed to load raw snapshots for batch ${firstBatchBlock}-${lastBatchBlock}, falling back to RPC:`,
          error
        )
      }
    }

    for (const block of ctx.blocks) {
      const blockHeight = block.header.height
      const blockTimestamp = toClickHouseBlockTime(block.header.timestamp, blockHeight)
      const specVersion = block.header.specVersion ?? 0

      // Parent hash validation (data integrity check)
      if (previousBlockHash !== null && block.header.parentHash !== previousBlockHash) {
        throw new Error(
          `[Integrity] Parent hash mismatch at block ${blockHeight}: ` +
          `expected ${previousBlockHash}, got ${block.header.parentHash}`
        )
      }
      previousBlockHash = block.header.hash
      previousBlockHeight = blockHeight

      // First block of this run: ensure the baseline spec version's error names
      // exist (no upgrade event fires for the initial version, e.g. at genesis).
      if (previousSpecVersion === null) {
        await snapshotRuntimeErrorNames(ctx.store, block.header.hash, specVersion)
      }

      // Runtime upgrade detection
      if (previousSpecVersion !== null && specVersion !== previousSpecVersion) {
        console.log(
          `[Runtime] Upgrade detected at block ${blockHeight}: ` +
          `v${previousSpecVersion} → v${specVersion}`
        )
        ctx.store.addRuntimeUpgrades([{
          block_height: blockHeight,
          spec_version: specVersion,
          prev_spec_version: previousSpecVersion,
        }])
        await snapshotRuntimeErrorNames(ctx.store, block.header.hash, specVersion)
        // Re-bootstrap pool caches: storage migrations may change pool compositions without emitting events
        compositionCache.invalidateAll()
      }
      previousSpecVersion = specVersion

      const hasSetStorageAffectingPools = detectPoolAffectingSetStorage(block.calls)
      // An ICE solution whose intents matched each other whole emits no swap event,
      // yet its owners' fills are per-account volume (src/blocks/icePotSettlement.ts),
      // so its block is never skipped as price-irrelevant.
      const hasIceSolution = block.calls.some(call => call.name === ICE_SOLUTION_CALL)
      const hasAssetRegistryChange = hasAssetRegistryMetadataEvent(block.events)
      // Every block, processed or skipped: a Mint in a quiet block still moves
      // the edge, and a pool's Swap is volume this block must book.
      const uniswapV3Changes = uniswapV3Pools.processEvents(block.events)
      // Fold this block's own composition events into the cache on EVERY block,
      // snapshot-backed or not. RPC fallback is a per-block decision, so the two
      // paths interleave: with this inside the RPC arm only, a TokenAdded or
      // PoolCreated landing in a snapshot-backed stretch was never applied, and
      // the next block that fell back to RPC read the composition as it stood
      // before the stretch — pricing a pool's asset set that no longer existed.
      // It is a pure fold over the block's own events, so running it always is
      // free for the snapshot path, which ignores the result.
      const compositionChanges = compositionCache.processEvents(block.events)
      if (hasSetStorageAffectingPools) compositionCache.invalidateAll()
      let currentAtokenEquivalences = atokenEquivalences
      let currentAtokenIds = atokenIds
      let currentLpEquivalences = lpEquivalences
      let decimals = registry.getDecimals()
      let assetsTracked = registry.getCacheSize()
      let shouldProcess = true
      let omnipoolAssets = new Map<number, OmnipoolAssetState>()
      let xykPools: XYKPool[] = []
      let stableswapPools: StableswapPool[] = []
      let totalIssuances = new Map<number, bigint>()
      let historicalSnapshot: HistoricalSnapshotState | null = null
      while (true) {
        const currentHistoricalEntry = getHistoricalSnapshotEntry(nextHistoricalSnapshot)
        if (currentHistoricalEntry == null || currentHistoricalEntry.blockHeight >= blockHeight) {
          break
        }
        await advanceHistoricalSnapshot()
      }
      const currentHistoricalEntry = getHistoricalSnapshotEntry(nextHistoricalSnapshot)
      if (currentHistoricalEntry != null && currentHistoricalEntry.blockHeight === blockHeight) {
        historicalSnapshot = currentHistoricalEntry.snapshot
        matchedHistoricalSnapshots += 1
        await advanceHistoricalSnapshot()
      }

      if (historicalSnapshot == null && shouldLoadHistoricalSnapshots && requireFinalizedRaw) {
        throw new Error(`Missing finalized raw snapshot for historical block ${blockHeight}`)
      }

      if (historicalSnapshot) {
        if (hasSetStorageAffectingPools) {
          console.warn(`[SetStorage] Pool-affecting System.set_storage detected at block ${blockHeight}`)
        }

        if (!historicalRegistryInitialized || hasAssetRegistryChange) {
          await registry.maybeSnapshot(blockHeight, block.header, { force: true })
          await atokenReserves.refresh()
          ;({ atokenEquivalences, atokenIds, lpEquivalences } =
            syncRegistryPricingState(registry, atokenReserves.underlyings, atokenReserves.reserves, uniswapV3Pools))
          historicalRegistryInitialized = true
        }

        const historicalAssetRows = historicalRegistryInitialized
          ? registry.getAssetRows()
          : historicalSnapshot.assetRows
        const historicalDecimals = historicalRegistryInitialized
          ? registry.getDecimals()
          : historicalSnapshot.decimals
        const historicalAtokenEquivalences = historicalRegistryInitialized
          ? atokenEquivalences
          : historicalSnapshot.atokenEquivalences
        const historicalAtokenIds = historicalRegistryInitialized
          ? atokenIds
          : historicalSnapshot.atokenIds
        const historicalLpEquivalences = historicalRegistryInitialized
          ? lpEquivalences
          : historicalSnapshot.lpEquivalences

        currentAtokenEquivalences = historicalAtokenEquivalences
        currentAtokenIds = historicalAtokenIds
        currentLpEquivalences = historicalLpEquivalences
        decimals = historicalDecimals
        assetsTracked = historicalAssetRows.length

        const changedAssets = diffAssetRows(previousHistoricalSnapshot?.assetRows ?? null, historicalAssetRows)
        if (changedAssets.length > 0) {
          ctx.store.addAssets(changedAssets)
        }

        const compositionChanged = previousHistoricalSnapshot != null &&
          historicalSnapshot.compositionKey !== previousHistoricalSnapshot.compositionKey

        let hasPoolAffectingTransfer = false
        let hasSwapEvents = false
        for (const event of block.events) {
          if (POOL_TRANSFER_EVENTS.has(event.name)) {
            const args = event.args as { from: string; to: string }
            if (historicalSnapshot.poolAccounts.has(args.from) || historicalSnapshot.poolAccounts.has(args.to)) {
              hasPoolAffectingTransfer = true
            }
          }
          if (isSwapEvent(event.name, specVersion)) {
            hasSwapEvents = true
          }
          if (hasPoolAffectingTransfer && hasSwapEvents) break
        }

        if (!hasPoolAffectingTransfer && !hasSetStorageAffectingPools && !compositionChanged && !hasSwapEvents && !hasIceSolution && !uniswapV3Changes.changed && uniswapV3Changes.swaps === 0 && previousPrices !== null) {
          shouldProcess = false
        } else {
          omnipoolAssets = historicalSnapshot.omnipoolAssets
          xykPools = historicalSnapshot.xykPools
          stableswapPools = historicalSnapshot.stableswapPools
          totalIssuances = historicalSnapshot.totalIssuances
        }

        previousHistoricalSnapshot = {
          ...historicalSnapshot,
          assetRows: historicalAssetRows,
          decimals: historicalDecimals,
          atokenEquivalences: historicalAtokenEquivalences,
          atokenIds: historicalAtokenIds,
          lpEquivalences: historicalLpEquivalences,
        }
      } else {
        // Asset registry snapshot (every N blocks)
        const newAssets = await registry.maybeSnapshot(blockHeight, block.header, { force: hasAssetRegistryChange })
        if (newAssets.length > 0) {
          ctx.store.addAssets(newAssets)
        }
        if (newAssets.length > 0 || hasAssetRegistryChange) {
          await atokenReserves.refresh()
          ;({ atokenEquivalences, atokenIds, lpEquivalences } =
            syncRegistryPricingState(registry, atokenReserves.underlyings, atokenReserves.reserves, uniswapV3Pools))
        }

        currentAtokenEquivalences = atokenEquivalences
        currentAtokenIds = atokenIds
        currentLpEquivalences = lpEquivalences
        decimals = registry.getDecimals()
        assetsTracked = registry.getCacheSize()

        const compositionChanged = compositionChanges.omnipoolChanged ||
          compositionChanges.xykChanged ||
          compositionChanges.stableswapChanged

        if (hasSetStorageAffectingPools) {
          console.warn(`[SetStorage] Pool-affecting System.set_storage detected at block ${blockHeight}`)
        }

        const omnipoolAssetIds = await compositionCache.getOmnipoolAssets(block.header)
        const xykPoolEntries = await compositionCache.getXYKPools(block.header)
        const stableswapPoolEntries = await compositionCache.getStableswapPools(block.header)

        // Build set of known pool accounts for transfer event filtering
        const poolAccounts = new Set<string>()
        poolAccounts.add(getOmnipoolAccount())

        if (xykPoolEntries) {
          for (const pool of xykPoolEntries) {
            poolAccounts.add(pool.poolAccount)
          }
        }

        if (stableswapPoolEntries) {
          for (const pool of stableswapPoolEntries) {
            poolAccounts.add(getStableswapPoolAccount(pool.poolId))
          }
        }

        let hasPoolAffectingTransfer = false
        let hasSwapEvents = false
        for (const event of block.events) {
          if (POOL_TRANSFER_EVENTS.has(event.name)) {
            const args = event.args as { from: string; to: string }
            if (poolAccounts.has(args.from) || poolAccounts.has(args.to)) {
              hasPoolAffectingTransfer = true
            }
          }
          if (isSwapEvent(event.name, specVersion)) {
            hasSwapEvents = true
          }
          if (hasPoolAffectingTransfer && hasSwapEvents) break
        }

        if (!hasPoolAffectingTransfer && !hasSetStorageAffectingPools && !compositionChanged && !hasSwapEvents && !hasIceSolution && !uniswapV3Changes.changed && uniswapV3Changes.swaps === 0 && previousPrices !== null) {
          shouldProcess = false
        } else {
          try {
            ;({ omnipoolAssets, xykPools, stableswapPools, totalIssuances } = await readPoolState(block.header, {
              omnipoolAssetIds,
              xykPools: xykPoolEntries,
              stableswapPools: stableswapPoolEntries,
            }))
          } catch (error) {
            throw new Error(
              `[Runtime] Storage read failed at block ${blockHeight} (spec_version: ${specVersion})`,
              { cause: error },
            )
          }
        }
      }

      if (!shouldProcess) {
        blocksSkipped++

        ctx.store.addBlocks([{
          block_height: blockHeight,
          block_timestamp: blockTimestamp,
          spec_version: specVersion,
        }])

        continue
      }

      blocksProcessed++

      const uniswapV3Edges = uniswapV3Pools.edges()
      // Logged when the set of pools offering an edge changes, so the venue's
      // presence in the graph can be read off the worker's log.
      const uniswapV3EdgeKey = uniswapV3Edges.map(edge => edge.poolAddress).sort().join(',')
      if (uniswapV3EdgeKey !== lastUniswapV3EdgeKey) {
        const described = uniswapV3Edges.map(edge => `${edge.poolAddress} ${edge.assetA}/${edge.assetB} x=${edge.reserveA} y=${edge.reserveB}`)
        console.log(`[UniswapV3] Block ${blockHeight}: ${uniswapV3Edges.length} pool edges in the price graph${described.length ? `: ${described.join('; ')}` : ''}`)
        lastUniswapV3EdgeKey = uniswapV3EdgeKey
      }

      const { prices, hopCounts, unpricedConnected } = resolvePrices(
        omnipoolAssets,
        xykPools,
        stableswapPools,
        decimals,
        config.USD_REFERENCE_BASKETS[0]?.[0] ?? 10,
        config.H2O_ASSET_ID,
        config.OMNIPOOL_BRIDGE_IDS,
        currentAtokenEquivalences,
        totalIssuances,
        config.USD_REFERENCE_BASKETS,
        {
          minGraphPathLiquidityUsd: config.GRAPH_MIN_PATH_LIQUIDITY_USD,
          minMarketPoolUsd: config.GRAPH_MIN_MARKET_POOL_USD,
          lpEquivalences: currentLpEquivalences,
          uniswapV3Pools: uniswapV3Edges,
        },
      )

      const unpricedKey = unpricedConnected.join(',')
      if (unpricedKey !== lastUnpricedKey) {
        if (unpricedConnected.length > 0) {
          console.log(
            `[Pricing] Block ${blockHeight}: ${unpricedConnected.length} unpriced assets with pool connections: ${unpricedConnected.join(', ')}`
          )
        } else if (lastUnpricedKey !== '') {
          console.log(`[Pricing] Block ${blockHeight}: all connected assets now priced`)
        }
        lastUnpricedKey = unpricedKey
      }

      previousPrices = prices

      const atokenToBase = new Map(currentAtokenEquivalences.map(([base, aToken]) => [aToken, base]))
      const canonicalVolumeAssetId = (assetId: number): number => {
        const baseId = atokenToBase.get(assetId)
        const canonicalId = baseId ?? assetId
        return currentLpEquivalences.get(canonicalId) ?? canonicalId
      }

      // Extract volume from swap events in this block (Broadcast fills plus the
      // direct-EVM swaps on known concentrated-liquidity pools)
      const volumeOptions = { uniswapV3Pools: uniswapV3Pools.poolIndex(), calls: block.calls }
      const volumeRows = extractVolumeFromSwaps(
        block.events,
        blockHeight,
        specVersion,
        prices,
        decimals,
        canonicalVolumeAssetId,
        volumeOptions,
      )
      const tradeVolumeRows = extractTradeVolumeFromSwaps(
        block.events,
        blockHeight,
        specVersion,
        prices,
        decimals,
        canonicalVolumeAssetId,
        volumeOptions,
      )
      swapEventsProcessed += block.events.filter(event => isSwapEvent(event.name, specVersion)).length

      // Copy LP token prices to their wrapper tokens (e.g. 2-Pool-GDOT(690) → GDOT(69))
      // Detected from Aave ReserveInitialized EVM events
      for (const [lpId, wrapperId] of currentLpEquivalences) {
        const lpPrice = prices.get(lpId)
        if (lpPrice && !prices.has(wrapperId)) {
          prices.set(wrapperId, lpPrice)
          hopCounts.set(wrapperId, hopCounts.get(lpId) ?? 0)
        }
      }

      const lpIds = new Set(currentLpEquivalences.keys())
      const priceRows = Array.from(prices.entries())
        .filter(([assetId, usdPrice]) => !currentAtokenIds.has(assetId) && !lpIds.has(assetId) && parseFloat(usdPrice) > 0)
        .map(([assetId, usdPrice]) => ({
          asset_id: assetId,
          block_height: blockHeight,
          usd_price: usdPrice,
          hops: hopCounts.get(assetId) ?? 0,
        }))

      // Merge price rows with volume rows (combines both into single batch)
      const combinedRows = mergePriceAndVolumeRows(priceRows, volumeRows)
        .filter(row => parseFloat(row.usd_price) > 0)
        .map(row => ({ ...row, block_timestamp: blockTimestamp }))
      ctx.store.addPrices(combinedRows)
      ctx.store.addTradeVolumes(tradeVolumeRows)

      ctx.store.addBlocks([{
        block_height: blockHeight,
        block_timestamp: blockTimestamp,
        spec_version: specVersion,
      }])

      if (blockHeight - lastLogBlock >= currentLogInterval) {
        const mode = isLiveMode ? 'LIVE' : 'ARCHIVE'
        const skipRate = blocksSkipped + blocksProcessed > 0
          ? ((blocksSkipped / (blocksSkipped + blocksProcessed)) * 100).toFixed(1)
          : '0.0'
        console.log(
          `[${mode}] Block ${blockHeight} | ` +
          `${previousPrices?.size ?? 0} prices/block | ` +
          `${Math.floor(swapEventsProcessed)} swaps | ` +
          `${assetsTracked} assets tracked | ` +
          `${skipRate}% skipped | ` +
          `spec_version: ${specVersion}`
        )
        lastLogBlock = blockHeight
        blocksSkipped = 0
        blocksProcessed = 0
        swapEventsProcessed = 0
      }
    }

    if (historicalSnapshotStream != null) {
      const missingSnapshots = ctx.blocks.length - matchedHistoricalSnapshots
      if (missingSnapshots > 0) {
        console.log(
          `[History] Missing ${missingSnapshots} raw snapshots in batch ${firstBatchBlock}-${lastBatchBlock}, falling back to RPC for those blocks`
        )
      }
      await historicalSnapshotStream.return(undefined)
    }
  })

}

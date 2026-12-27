import type { ClickHouseSettings } from '@clickhouse/client'
import { type ClickHouseClient } from '../db/client.js'
import { BatchAccumulator } from '../store/batch.js'
import { UNISWAP_V3_TOPICS } from '../price/uniswapV3.js'
import { integerFromEnvironment } from '../util/env.js'
import { getRawIngestionState, saveRawCheckpoint } from './checkpoint.js'
import {
  finalizeRawRange,
  markRawRangeFailed,
  markRawRangeRunning,
} from './ranges.js'
import type {
  RawAccountAliasRow,
  RawBalanceObservationRow,
  RawBlockRow,
  RawBlockSnapshotRow,
  RawCallRow,
  RawEvmLogRow,
  RawEventRow,
  RawExtrinsicRow,
  RawMoneyMarketCollateralFlagRow,
  RawMoneyMarketEventRow,
  RawMoneyMarketPositionRow,
  RawMoneyMarketReserveRow,
  RawParserWarningRow,
  RawXcmActivityRow,
} from './types.js'
import type { LmFarmEntryRow } from './lmFarmEntries.js'
import type { AccountStateRow } from './accountState.js'
import type { MoneyMarketOraclePriceRow } from './moneyMarketPrices.js'

/**
 * For the raw_events and raw_evm_logs inserts of the live follower: those two fire most of
 * the schema's views, one after another by default, and each block waits for all of them. An
 * insert still returns only once every view has written, so what follows it in a flush
 * finds them complete. Three threads bound what one insert takes from the server's readers.
 * Range workers run several inserts at once and leave their views in line.
 */
export const LIVE_VIEWS_INSERT_SETTINGS = { parallel_view_processing: 1, max_threads: 3 } as const

/**
 * The logs that announce a Uniswap v3 pool (PoolCreated) or a Gamma vault
 * (HypervisorCreated). One view of raw_evm_logs keeps the announced address and others look
 * it up (clickhouse/schema/010_uniswap_v3.sql), so an insert holding such a log leaves its
 * views in the server's default order: whether a lookup sees the insert's own announcement
 * must not depend on which view happens to finish first.
 * tests/raw/viewSiblings.test.ts fails when a view with another such lookup joins the schema.
 */
export const SIBLING_READ_TOPICS: ReadonlySet<string | null> = new Set([
  UNISWAP_V3_TOPICS.poolCreated,
  '0x16682fe0a2ffae99e47dc4431cb60eb5afccc35b1d4a4d0184d4516ed6031bbd',
])

function chunkSizeForBalanceObservations(): number {
  return Math.min(integerFromEnvironment('RAW_BALANCE_INSERT_CHUNK_SIZE', 5_000), 50_000)
}

function maxBytesForBalanceObservationInsert(): number {
  return integerFromEnvironment('RAW_BALANCE_INSERT_MAX_BYTES', 64 * 1024 * 1024)
}

function jsonRowBytes(row: unknown): number {
  return Buffer.byteLength(JSON.stringify(row)) + 1
}

// A failure is thrown only once the other lanes have stopped too, so no insert is still
// running when the caller handles it.
async function sideBySide(...lanes: Array<() => Promise<void>>): Promise<void> {
  const settled = await Promise.allSettled(lanes.map(lane => lane()))
  const failed = settled.find(lane => lane.status === 'rejected')
  if (failed != null) throw failed.reason
}

export class RawClickHouseStore {
  private readonly client: ClickHouseClient
  private readonly viewsInsertSettings: ClickHouseSettings
  private readonly blocksBatch: BatchAccumulator<RawBlockRow>
  private readonly extrinsicsBatch: BatchAccumulator<RawExtrinsicRow>
  private readonly callsBatch: BatchAccumulator<RawCallRow>
  private readonly eventsBatch: BatchAccumulator<RawEventRow>
  private readonly snapshotsBatch: BatchAccumulator<RawBlockSnapshotRow>
  private readonly accountAliasesBatch: BatchAccumulator<RawAccountAliasRow>
  private readonly balanceObservationsBatch: BatchAccumulator<RawBalanceObservationRow>
  private readonly evmLogsBatch: BatchAccumulator<RawEvmLogRow>
  private readonly moneyMarketEventsBatch: BatchAccumulator<RawMoneyMarketEventRow>
  private readonly moneyMarketPositionsBatch: BatchAccumulator<RawMoneyMarketPositionRow>
  private readonly moneyMarketReservesBatch: BatchAccumulator<RawMoneyMarketReserveRow>
  private readonly xcmActivityBatch: BatchAccumulator<RawXcmActivityRow>
  private readonly lmFarmEntriesBatch: BatchAccumulator<LmFarmEntryRow>
  private readonly accountStateBatch: BatchAccumulator<AccountStateRow>
  private readonly moneyMarketOraclePricesBatch: BatchAccumulator<MoneyMarketOraclePriceRow>
  private readonly moneyMarketCollateralAnchorsBatch: BatchAccumulator<RawMoneyMarketCollateralFlagRow>
  private readonly parserWarningsBatch: BatchAccumulator<RawParserWarningRow>

  constructor(client: ClickHouseClient, flushThreshold: number = 10_000, viewsInsertSettings: ClickHouseSettings = {}) {
    this.client = client
    this.viewsInsertSettings = viewsInsertSettings
    this.blocksBatch = new BatchAccumulator<RawBlockRow>(flushThreshold)
    this.extrinsicsBatch = new BatchAccumulator<RawExtrinsicRow>(flushThreshold)
    this.callsBatch = new BatchAccumulator<RawCallRow>(flushThreshold)
    this.eventsBatch = new BatchAccumulator<RawEventRow>(flushThreshold)
    this.snapshotsBatch = new BatchAccumulator<RawBlockSnapshotRow>(flushThreshold)
    this.accountAliasesBatch = new BatchAccumulator<RawAccountAliasRow>(flushThreshold)
    this.balanceObservationsBatch = new BatchAccumulator<RawBalanceObservationRow>(flushThreshold)
    this.evmLogsBatch = new BatchAccumulator<RawEvmLogRow>(flushThreshold)
    this.moneyMarketEventsBatch = new BatchAccumulator<RawMoneyMarketEventRow>(flushThreshold)
    this.moneyMarketPositionsBatch = new BatchAccumulator<RawMoneyMarketPositionRow>(flushThreshold)
    this.moneyMarketReservesBatch = new BatchAccumulator<RawMoneyMarketReserveRow>(flushThreshold)
    this.xcmActivityBatch = new BatchAccumulator<RawXcmActivityRow>(flushThreshold)
    this.lmFarmEntriesBatch = new BatchAccumulator<LmFarmEntryRow>(flushThreshold)
    this.accountStateBatch = new BatchAccumulator<AccountStateRow>(flushThreshold)
    this.moneyMarketOraclePricesBatch = new BatchAccumulator<MoneyMarketOraclePriceRow>(flushThreshold)
    this.moneyMarketCollateralAnchorsBatch = new BatchAccumulator<RawMoneyMarketCollateralFlagRow>(flushThreshold)
    this.parserWarningsBatch = new BatchAccumulator<RawParserWarningRow>(flushThreshold)
  }

  addBlocks(rows: RawBlockRow[]): void {
    this.blocksBatch.add(rows)
  }

  addExtrinsics(rows: RawExtrinsicRow[]): void {
    this.extrinsicsBatch.add(rows)
  }

  addCalls(rows: RawCallRow[]): void {
    this.callsBatch.add(rows)
  }

  addEvents(rows: RawEventRow[]): void {
    this.eventsBatch.add(rows)
  }

  addSnapshots(rows: RawBlockSnapshotRow[]): void {
    this.snapshotsBatch.add(rows)
  }

  addAccountAliases(rows: RawAccountAliasRow[]): void {
    this.accountAliasesBatch.add(rows)
  }

  addBalanceObservations(rows: RawBalanceObservationRow[]): void {
    this.balanceObservationsBatch.add(rows)
  }

  addEvmLogs(rows: RawEvmLogRow[]): void {
    this.evmLogsBatch.add(rows)
  }

  addMoneyMarketEvents(rows: RawMoneyMarketEventRow[]): void {
    this.moneyMarketEventsBatch.add(rows)
  }

  addMoneyMarketPositions(rows: RawMoneyMarketPositionRow[]): void {
    this.moneyMarketPositionsBatch.add(rows)
  }

  addMoneyMarketReserves(rows: RawMoneyMarketReserveRow[]): void {
    this.moneyMarketReservesBatch.add(rows)
  }

  addXcmActivity(rows: RawXcmActivityRow[]): void {
    this.xcmActivityBatch.add(rows)
  }

  addLmFarmEntries(rows: LmFarmEntryRow[]): void {
    this.lmFarmEntriesBatch.add(rows)
  }

  addAccountStateObservations(rows: AccountStateRow[]): void {
    this.accountStateBatch.add(rows)
  }

  addMoneyMarketOraclePrices(rows: MoneyMarketOraclePriceRow[]): void {
    this.moneyMarketOraclePricesBatch.add(rows)
  }

  addMoneyMarketCollateralAnchors(rows: RawMoneyMarketCollateralFlagRow[]): void {
    this.moneyMarketCollateralAnchorsBatch.add(rows)
  }


  addParserWarnings(rows: RawParserWarningRow[]): void {
    this.parserWarningsBatch.add(rows)
  }

  // Inserts carry no insert-level deduplication, deliberately. Replay safety comes
  // from the destination tables: every raw table is a ReplacingMergeTree keyed on a
  // stable chain-derived identity (block height plus extrinsic/event index, trace id,
  // observation id, …), so re-inserting a range collapses to the same rows on merge
  // and reads that need exactness use FINAL over a primary-key predicate.
  // ClickHouse's `insert_deduplication_token` would do nothing here: these tables are
  // non-Replicated MergeTree family engines, where the token is only honoured if
  // `non_replicated_deduplication_window` is declared (it defaults to 0, and no table
  // sets it). It was passed on every insert for a while and was measurably inert —
  // three identical inserts with one token still produced three rows. Declaring that
  // window is the one-line change that would make it real; until then, do not re-add
  // a token and do not treat it as a safety net.
  private async flushBatch<T extends { block_height: number }>(
    batch: BatchAccumulator<T>,
    table: string,
    settingsFor: (rows: T[]) => ClickHouseSettings = () => ({}),
  ): Promise<void> {
    for (const rows of batch.flushChunks()) {
      await this.client.insert({
        table,
        values: rows,
        format: 'JSONEachRow',
        // Added to the client's own settings, not in place of them.
        clickhouse_settings: settingsFor(rows),
      })
    }
  }

  async flushBlocks(): Promise<void> {
    await this.flushBatch(this.blocksBatch, 'price_data.raw_blocks')
  }

  async flushExtrinsics(): Promise<void> {
    await this.flushBatch(this.extrinsicsBatch, 'price_data.raw_extrinsics')
  }

  async flushCalls(): Promise<void> {
    await this.flushBatch(this.callsBatch, 'price_data.raw_calls')
  }

  async flushEvents(): Promise<void> {
    await this.flushBatch(this.eventsBatch, 'price_data.raw_events', () => this.viewsInsertSettings)
  }

  async flushSnapshots(): Promise<void> {
    await this.flushBatch(this.snapshotsBatch, 'price_data.raw_block_snapshots')
  }

  async flushAccountAliases(): Promise<void> {
    await this.flushBatch(this.accountAliasesBatch, 'price_data.raw_account_aliases')
  }

  async flushBalanceObservations(): Promise<void> {
    const rows = this.balanceObservationsBatch.flush()
    if (rows.length === 0) return

    const chunkSize = chunkSizeForBalanceObservations()
    const maxBytes = maxBytesForBalanceObservationInsert()
    const chunks: RawBalanceObservationRow[][] = []
    let chunk: RawBalanceObservationRow[] = []
    let chunkBytes = 0

    for (const row of rows) {
      const rowBytes = jsonRowBytes(row)
      if (chunk.length > 0 && (chunk.length >= chunkSize || chunkBytes + rowBytes > maxBytes)) {
        chunks.push(chunk)
        chunk = []
        chunkBytes = 0
      }
      chunk.push(row)
      chunkBytes += rowBytes
    }
    if (chunk.length > 0) chunks.push(chunk)

    for (const observations of chunks) {
      await this.client.insert({
        table: 'price_data.raw_balance_observations',
        values: observations,
        format: 'JSONEachRow',
      })
    }
  }

  async flushEvmLogs(): Promise<void> {
    await this.flushBatch(this.evmLogsBatch, 'price_data.raw_evm_logs', rows =>
      rows.some(row => SIBLING_READ_TOPICS.has(row.topic0)) ? {} : this.viewsInsertSettings)
  }

  async flushMoneyMarketEvents(): Promise<void> {
    await this.flushBatch(this.moneyMarketEventsBatch, 'price_data.raw_money_market_events')
  }

  async flushMoneyMarketPositions(): Promise<void> {
    await this.flushBatch(this.moneyMarketPositionsBatch, 'price_data.raw_money_market_positions')
  }

  async flushMoneyMarketReserves(): Promise<void> {
    await this.flushBatch(this.moneyMarketReservesBatch, 'price_data.raw_money_market_reserves')
  }

  async flushXcmActivity(): Promise<void> {
    await this.flushBatch(this.xcmActivityBatch, 'price_data.raw_xcm_activity')
  }

  async flushLmFarmEntries(): Promise<void> {
    await this.flushBatch(this.lmFarmEntriesBatch, 'price_data.raw_lm_farm_entries')
  }

  async flushAccountStateObservations(): Promise<void> {
    await this.flushBatch(this.accountStateBatch, 'price_data.raw_account_state_observations')
  }

  async flushMoneyMarketOraclePrices(): Promise<void> {
    await this.flushBatch(this.moneyMarketOraclePricesBatch, 'price_data.raw_money_market_oracle_prices')
  }

  async flushMoneyMarketCollateralAnchors(): Promise<void> {
    await this.flushBatch(this.moneyMarketCollateralAnchorsBatch, 'price_data.money_market_collateral_anchor')
  }


  async flushParserWarnings(): Promise<void> {
    await this.flushBatch(this.parserWarningsBatch, 'price_data.raw_parser_warnings')
  }

  // Buffered blocks and the largest single-table buffer, for the flush policy
  // (see flushPolicy.ts). One raw_blocks row is one block, and the row count is
  // taken as a max rather than a sum because what it bounds is one INSERT.
  pendingBlocks(): number {
    return this.blocksBatch.size
  }

  pendingRows(): number {
    return Math.max(
      this.blocksBatch.size,
      this.extrinsicsBatch.size,
      this.callsBatch.size,
      this.eventsBatch.size,
      this.snapshotsBatch.size,
      this.accountAliasesBatch.size,
      this.balanceObservationsBatch.size,
      this.evmLogsBatch.size,
      this.moneyMarketEventsBatch.size,
      this.moneyMarketPositionsBatch.size,
      this.moneyMarketReservesBatch.size,
      this.xcmActivityBatch.size,
      this.lmFarmEntriesBatch.size,
      this.accountStateBatch.size,
      this.moneyMarketOraclePricesBatch.size,
      this.moneyMarketCollateralAnchorsBatch.size,
      this.parserWarningsBatch.size,
    )
  }

  // Two steps of two insert lanes side by side; the caller moves the checkpoint only after
  // both steps.
  // The events start once the blocks, extrinsics and calls are written, so an event a reader
  // sees always has its call and extrinsic. Those three say nothing about one another.
  // Readers take a table's newest block as proof about others: raw_evm_logs holding a block
  // means its events, aliases and balances are there too, which is what lets an account's
  // activity watermark over events and logs key a page that also shows balances. So the
  // logs, and everything read out of them, wait for the whole first step.
  async flushAll(): Promise<void> {
    await sideBySide(
      async () => {
        await sideBySide(() => this.flushBlocks(), () => this.flushExtrinsics(), () => this.flushCalls())
        await this.flushEvents()
      },
      async () => {
        await this.flushSnapshots()
        await this.flushAccountAliases()
        await this.flushBalanceObservations()
      },
    )
    await sideBySide(
      async () => {
        await this.flushEvmLogs()
        await this.flushMoneyMarketEvents()
        await this.flushMoneyMarketReserves()
        await this.flushXcmActivity()
      },
      async () => {
        await this.flushMoneyMarketPositions()
        await this.flushLmFarmEntries()
        await this.flushAccountStateObservations()
        await this.flushMoneyMarketOraclePrices()
        await this.flushMoneyMarketCollateralAnchors()
        await this.flushParserWarnings()
      },
    )
  }

  async saveCheckpoint(pipelineId: string, blockHeight: number, blockHash: string, mode: string): Promise<void> {
    await saveRawCheckpoint(this.client, pipelineId, blockHeight, blockHash, mode)
  }

  async markRangeRunning(pipelineId: string, fromBlock: number, toBlock: number): Promise<void> {
    await markRawRangeRunning(this.client, pipelineId, fromBlock, toBlock)
  }

  async finalizeRange(pipelineId: string, fromBlock: number, toBlock: number): Promise<void> {
    await finalizeRawRange(this.client, pipelineId, fromBlock, toBlock)
  }

  async markRangeFailed(pipelineId: string, fromBlock: number, toBlock: number, error: unknown): Promise<void> {
    await markRawRangeFailed(this.client, pipelineId, fromBlock, toBlock, error)
  }

  async getIngestionState(pipelineId: string): Promise<import('./checkpoint.js').RawCheckpointState> {
    return getRawIngestionState(this.client, pipelineId)
  }

  async close(): Promise<void> {
    await this.client.close()
  }
}

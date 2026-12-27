-- Tables (raw + derived). Order among plain tables is free (no cross-refs).
CREATE TABLE IF NOT EXISTS price_data.account_activity_v3 (`account` String, `block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `event_name` LowCardinality(String), `block_timestamp` DateTime, `is_module_transfer` UInt8, `asset_id` UInt32, `amount` UInt256, `has_amount` UInt8) ENGINE = ReplacingMergeTree PARTITION BY toYear(block_timestamp) ORDER BY (account, block_height, event_index) SETTINGS index_granularity = 1024;
CREATE TABLE IF NOT EXISTS price_data.account_alias_directory (`evm_address` String, `account_id` String, `alias_type` LowCardinality(String), `alias_value` String, `primary_profile` String, `relationship` LowCardinality(String), `confidence` Float32, `first_block` SimpleAggregateFunction(min, UInt32), `last_block` SimpleAggregateFunction(max, UInt32)) ENGINE = AggregatingMergeTree ORDER BY (evm_address, account_id, alias_type, alias_value, primary_profile, relationship, confidence) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.account_asset_latest_balances (`account_id` String, `asset_id` String, `total_state` AggregateFunction(argMax, Nullable(String), UInt32), `free_state` AggregateFunction(argMax, Nullable(String), UInt32), `reserved_state` AggregateFunction(argMax, Nullable(String), UInt32), `last_block_state` AggregateFunction(max, UInt32)) ENGINE = AggregatingMergeTree ORDER BY (account_id, asset_id) SETTINGS index_granularity = 8192;
-- observation_id is a ~117-byte composite key (kind:event:index:hash:chain:asset)
-- repeated across every row of an account's history. LZ4 left it at 1.34 GiB for
-- 26 GiB of text; ZSTD(6) more than halves that again and the column is written
-- once and read only to deduplicate, so the extra compression CPU is free.
CREATE TABLE IF NOT EXISTS price_data.account_balance_history (`account_id` String, `asset_id` String, `asset_kind` LowCardinality(String), `block_height` UInt32, `block_timestamp` DateTime, `observation_id` String CODEC(ZSTD(6)), `total` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYear(block_timestamp) ORDER BY (account_id, asset_id, block_height, asset_kind, observation_id) SETTINGS index_granularity = 1024;
CREATE TABLE IF NOT EXISTS price_data.account_balance_weekly (`account_id` String, `asset_id` String, `week_start` Date, `balance_state` AggregateFunction(argMax, String, Tuple(UInt32, UInt32, String, DateTime)), `activity_state` AggregateFunction(uniq, Tuple(UInt32, Nullable(UInt32))), `last_block_state` AggregateFunction(max, UInt32)) ENGINE = AggregatingMergeTree PARTITION BY toYear(week_start) ORDER BY (account_id, asset_id, week_start) SETTINGS index_granularity = 1024;
-- One accounts-directory row's two per-row reconstructions, persisted so a page build
-- reads them with one key lookup instead of ~20 statements per row: the 1Y sparkline
-- (getAccountHistoryShared resampled onto the weekly grid starting `spark_from`, the final
-- bucket NOT pinned — the reader pins it to the row's live value) and the exact top
-- holdings (exactRowTopAssets: asset id, USD at `value_gen`'s prices). Written by the
-- directory's own enrichment passes whenever they compose a row from those functions,
-- never computed a second way. `gkey` is the row's history scope: `addr:<account>` or
-- `tag:<system label id>`; a viewer's fold group (`u:` keys, private) is never stored.
-- `accounts_fp` is the account set the values cover (a changed tag membership reads as
-- absent), `top_mm` whether the top holdings folded money-market collateral. A row older
-- than 15 minutes is served and refreshed; an absent row renders without the value.
-- A cache of the surface's own output, reproducible by recomputing: drop it and the
-- directory refills it on demand.
CREATE TABLE IF NOT EXISTS price_data.account_directory_rows (`gkey` String, `accounts_fp` String, `sparkline` Array(Float64), `spark_from` Date, `top_assets` Array(Tuple(String, Float64)), `top_mm` UInt8, `last_block` UInt32, `value_gen` UInt64, `computed_at` DateTime64(3)) ENGINE = ReplacingMergeTree(computed_at) ORDER BY gkey TTL toDateTime(computed_at) + toIntervalDay(14) SETTINGS index_granularity = 256;
CREATE TABLE IF NOT EXISTS price_data.account_directory_snapshots (`snapshot_key` String, `payload_json` String, `computed_at` DateTime) ENGINE = ReplacingMergeTree(computed_at) ORDER BY snapshot_key SETTINGS index_granularity = 64;
-- One activity-feed total per DIRECTORY GROUPING KEY (a system tag's id, else the
-- account itself) — the swept per-entity model described in AGENTS.md. The value is
-- produced by calling the same scoped-total function the entity's own page calls, so
-- the directory and that page can never state different numbers; it is NOT derivable
-- in SQL (the feed's count is dominated by classification the arms apply per account).
-- Reproducible from raw: drop it and the sweep refills it. The source watermark the
-- sweep's backfill requeue compares is stored with the total: `raw_head` is the indexed
-- block the count was taken at and `raw_keys` how many DISTINCT account_activity_v3
-- identities (account, block_height, event_index) of the entity's accounts lay at or
-- below it, and `raw_mm_keys` the same for account_money_market_activity identities
-- (account_id, block_height, event_index, event_name) under the accounts' H160 forms —
-- the count's other independently indexed source — read just before the count (never a
-- physical count(), which a merge of replayed duplicates lowers); a later read finding more keys at or below `raw_head`
-- means raw was ingested backward under the count, so the entity is recounted at once
-- instead of waiting out its TTL. Identity counts stand still when a row is REPLACED
-- under its key, so each source also has a change mark over the same deduplicated rows:
-- `raw_change`, the XOR of cityHash64 over every account_activity_v3 column (the table has
-- no ingest time), `raw_mm_fp`, the same content fingerprint over the money-market rows
-- (ingested_at included, so it moves for a correction landing in the same second as the
-- row it replaces), and `raw_mm_change`, max(ingested_at) of the money-market rows (their
-- version column, second resolution — kept for totals stored before `raw_mm_fp`); any
-- one moving recounts the entity too. `raw_watermark` is when
-- that watermark was read; all seven are zero for a total carried without one. `complete = 0` marks a floor (a feed
-- too deep for an exact prefix), which readers render as "N+".
CREATE TABLE IF NOT EXISTS price_data.account_activity_totals (`gkey` String, `total` UInt64, `complete` UInt8 DEFAULT 1, `raw_watermark` DateTime DEFAULT toDateTime(0), `raw_head` UInt32 DEFAULT 0, `raw_keys` UInt64 DEFAULT 0, `raw_mm_keys` UInt64 DEFAULT 0, `raw_change` UInt64 DEFAULT 0, `raw_mm_change` DateTime DEFAULT toDateTime(0), `raw_mm_fp` UInt64 DEFAULT 0, `counted_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(counted_at) ORDER BY gkey SETTINGS index_granularity = 8192;
ALTER TABLE price_data.account_activity_totals ADD COLUMN IF NOT EXISTS `raw_head` UInt32 DEFAULT 0 AFTER `raw_watermark`;
ALTER TABLE price_data.account_activity_totals ADD COLUMN IF NOT EXISTS `raw_keys` UInt64 DEFAULT 0 AFTER `raw_head`;
ALTER TABLE price_data.account_activity_totals ADD COLUMN IF NOT EXISTS `raw_mm_keys` UInt64 DEFAULT 0 AFTER `raw_keys`;
ALTER TABLE price_data.account_activity_totals ADD COLUMN IF NOT EXISTS `raw_change` UInt64 DEFAULT 0 AFTER `raw_mm_keys`;
ALTER TABLE price_data.account_activity_totals ADD COLUMN IF NOT EXISTS `raw_mm_change` DateTime DEFAULT toDateTime(0) AFTER `raw_change`;
ALTER TABLE price_data.account_activity_totals ADD COLUMN IF NOT EXISTS `raw_mm_fp` UInt64 DEFAULT 0 AFTER `raw_mm_change`;
CREATE TABLE IF NOT EXISTS price_data.account_identities (`chain` LowCardinality(String) DEFAULT 'hydration', `account_id` String, `display` String DEFAULT '', `verified` UInt8 DEFAULT 0, `email` String DEFAULT '', `web` String DEFAULT '', `twitter` String DEFAULT '', `priority` UInt8 DEFAULT 0, `updated_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(updated_at) ORDER BY (chain, account_id) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.account_lock_snapshot_state (`snapshot_key` LowCardinality(String), `snapshot_id` String, `row_count` UInt32, `block_height` UInt32, `relay_height` UInt32, `source_checksum` String, `computed_at` DateTime) ENGINE = ReplacingMergeTree(computed_at) ORDER BY snapshot_key SETTINGS index_granularity = 64;
CREATE TABLE IF NOT EXISTS price_data.account_lock_snapshots (`snapshot_id` String, `account_id` String, `asset_id` UInt32, `kind` LowCardinality(String), `source` LowCardinality(String), `amount` UInt256, `claimable` UInt256, `detail` String DEFAULT '', `computed_at` DateTime) ENGINE = ReplacingMergeTree(computed_at) PARTITION BY snapshot_id ORDER BY (snapshot_id, account_id, asset_id, kind, source) SETTINGS index_granularity = 1024;
CREATE TABLE IF NOT EXISTS price_data.account_money_market_activity (`account_id` String, `block_height` UInt32, `event_index` UInt32, `block_timestamp` DateTime, `event_name` LowCardinality(String), `asset_address` String, `pool_address` Nullable(String), `amount` Nullable(String), `liquidated_collateral_amount` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYear(block_timestamp) ORDER BY (account_id, block_height, event_index, event_name) SETTINGS index_granularity = 1024;
-- raw_money_market_positions (getUserAccountData observations) reordered account-first, every
-- figure verbatim as the raw string: the base-currency totals (8 decimals), available borrows,
-- the liquidation threshold and LTV (basis points) and the health factor (1e18). Fed by
-- account_money_market_position_history_mv.
CREATE TABLE IF NOT EXISTS price_data.account_money_market_position_history (`account_id` String, `pool_address` String, `block_height` UInt32, `observation_id` String, `total_collateral_base` String, `total_debt_base` String, `available_borrows_base` String, `current_liquidation_threshold` String, `ltv` String, `health_factor` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) ORDER BY (account_id, pool_address, block_height, observation_id) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.account_swap_activity (`account` String, `block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `event_name` LowCardinality(String), `signer` String, `asset_in` UInt32, `asset_out` UInt32, `amount_in` String, `amount_out` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYear(block_timestamp) ORDER BY (account, block_height, event_index) SETTINGS index_granularity = 1024;
CREATE TABLE IF NOT EXISTS price_data.account_swap_activity_queue (`queued_at` DateTime64(3), `block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `event_name` LowCardinality(String), `asset_in` UInt32, `asset_out` UInt32, `amount_in` String, `amount_out` String, `ingested_at` DateTime) ENGINE = MergeTree PARTITION BY toYYYYMM(queued_at) ORDER BY (queued_at, block_height, event_index, ingested_at) TTL toDateTime(queued_at) + toIntervalDay(7) SETTINGS index_granularity = 1024;
CREATE TABLE IF NOT EXISTS price_data.account_swap_activity_queue_state (`id` UInt8, `queued_at` DateTime64(3), `block_height` UInt32, `event_index` UInt32, `ingested_at` DateTime, `updated_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(updated_at) ORDER BY id SETTINGS index_granularity = 64;
CREATE TABLE IF NOT EXISTS price_data.account_tags (`label_id` String, `label_name` String, `color` String DEFAULT '', `note` String DEFAULT '', `icon` String DEFAULT '', `account_id` String, `deleted` UInt8 DEFAULT 0, `created_at` DateTime DEFAULT now(), `updated_at` DateTime64(3) DEFAULT now64(3)) ENGINE = ReplacingMergeTree(updated_at) ORDER BY (label_id, account_id) SETTINGS index_granularity = 8192;
-- The exact activity store (services/activityScopeStore.ts): a scope's classified rows per
-- block — the `per_block` relation countExactActivity/locateExactActivity build, written by
-- the same statement under a fresh `gen` — and, in the header, the gen that is whole and
-- the watermark it is exact at. A scope is an account set (`gkey`) under one feed shape
-- (`family`: type, action, filters, window). Blocks are written first, then the header that
-- names their gen, so a header never names a gen that is not wholly written; a reader sums
-- only the header's gen at or below its `raw_head` and checks that sum and block count
-- against the header's `total` / `blocks`, so a partial gen, an orphaned block of an older
-- gen or a block a newer gen's merge replaced is never counted. The marks are the swept
-- totals' (activitySourceMarksOf at `raw_head`, as text so the empty mark stays distinct),
-- `enum_fp` fingerprints the enumerated rows at or below it and `rule_fp` the plan's SQL
-- shape, so a classification or registry change is a miss rather than a stale hit. A
-- newer gen replaces an older one's blocks on merge; the TTL clears scopes no one reads
-- (a header is trusted for hours, never days, so nothing it can name is ever expired).
CREATE TABLE IF NOT EXISTS price_data.activity_scope_blocks (`gkey` String, `family` String, `gen` UInt64, `block_height` UInt32, `rows` UInt32, `written_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(gen) ORDER BY (gkey, family, block_height) TTL written_at + toIntervalDay(3) SETTINGS index_granularity = 1024;
CREATE TABLE IF NOT EXISTS price_data.activity_scope_headers (`gkey` String, `family` String, `gen` UInt64, `raw_head` UInt32, `raw_keys` UInt64, `raw_mm_keys` UInt64, `raw_change` String, `raw_mm_change` String, `raw_mm_fp` String, `enum_fp` String, `rule_fp` String, `blocks` UInt64, `total` UInt64, `based_at` UInt64, `written_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(gen) ORDER BY (gkey, family) TTL written_at + toIntervalDay(3) SETTINGS index_granularity = 1024;
-- `toDateTime(block_height * 12)` — the synthetic block clock.
-- ────────────────────────────────────────────────────────────────────────────
-- The 12 here is NOT the chain's block time — the chain ran at ~12-15s until
-- Q3 2025, ~6s until runtime 440, ~2s since; the constant matched the early
-- era by origin but is now decoupled. It is a fixed constant that maps a block height into a
-- monotonic, evenly spaced pseudo-date, purely so ClickHouse has something to
-- partition a block-keyed table by without carrying a timestamp column. Nothing
-- reads the resulting date as a wall-clock time: it names a partition.
--
-- Consequences, all deliberate:
--   * A "month" partition is 216,000 blocks of block-space, which is ~15 real
--     days at 6s and ~5 at 2s. The partitions get smaller in wall-clock terms as
--     the chain speeds up; they do not get wrong.
--   * Every partition starts on a UTC day of the pseudo-date: 86,400 synthetic
--     seconds, a multiple of 7,200 blocks. account_trade_volume's 1,800-block
--     buckets therefore never straddle two partitions.
--   * The sites must carry the SAME constant or partitions stop lining up and
--     REPLACE PARTITION publishes into the wrong month:
--       001_tables.sql: account_trade_volume, prices, trade_volume_by_account,
--                       account_trade_volume_staging (a staging twin's PARTITION BY
--                       must match its live table byte for byte)
--       api/src/services/accountTradeVolume.ts: bucketPartition (bucket → month)
--       api/src/derivations/jobs.ts: keptTradeRowsSql (the month's kept rows)
--   * DO NOT "fix" this at a block-time change. Re-pinning it to a new block time
--     would re-key every partition of these tables, silently orphaning existing
--     data under partition names no reader computes any more — and it would buy
--     nothing, because no consumer treats the value as a date.
--   * Upper bound: DateTime tops out at 2106-02-07, i.e. block ~358M, roughly 22
--     years at 2s. Long past that, these tables need a wider partition expression,
--     which is a schema-rebuild decision and not a cadence one.
-- account_trade_volume is a progressive bucket fold (api/src/derivations/jobs.ts):
-- one row per netted trade, recomputed per 1,800-block bucket
-- (intDiv(block_height, 1800)) and republished a month at a time from its staging
-- twin, so it never holds two versions of a row and readers need no FINAL.
-- `registry_fp` is the bucket's registry fingerprint at computation, compared
-- every cycle to re-value a bucket the registry change touches. The staleness
-- check needs only per-bucket row count, max(computed_at) and fingerprint
-- range; computed_by_bucket keeps that read key-sized instead of grouping every
-- trade row each cycle, and `rebuild` is required so a ReplacingMergeTree merge
-- cannot leave an aggregate projection out of sync.
-- by_account holds each account's all-time sum per month: a total over a few accounts
-- reads those rows instead of a full granule of trades in every part. Its marks are the
-- default size, because the planner takes a projection only when it reads fewer marks
-- than the table, and a month has fewer accounts than one mark holds.
CREATE TABLE IF NOT EXISTS price_data.account_trade_volume (`account` String, `block_height` UInt32, `trade_key` UInt64, `volume_usd` Decimal(38, 12) DEFAULT 0, `net_in_usd` Decimal(38, 12) DEFAULT 0, `net_out_usd` Decimal(38, 12) DEFAULT 0, `trade_count` UInt32 DEFAULT 1, `registry_fp` UInt64 DEFAULT 0, `computed_at` DateTime DEFAULT now(), PROJECTION computed_by_bucket (SELECT intDiv(block_height, 1800) AS bucket, count() AS n, max(computed_at) AS der_computed, min(registry_fp) AS fp_min, max(registry_fp) AS fp_max GROUP BY bucket), PROJECTION by_account (SELECT account, sum(volume_usd) GROUP BY account)) ENGINE = ReplacingMergeTree(computed_at) PARTITION BY toYYYYMM(toDateTime(block_height * 12)) ORDER BY (account, block_height, trade_key) SETTINGS index_granularity = 8192, deduplicate_merge_projection_mode = 'rebuild';
CREATE TABLE IF NOT EXISTS price_data.account_transfer_activity (`account` String, `block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `event_name` LowCardinality(String), `call_address` Nullable(String), `from_account` String, `to_account` String, `amount` String, `asset_id` UInt32) ENGINE = ReplacingMergeTree PARTITION BY toYear(block_timestamp) ORDER BY (account, block_height, event_index) SETTINGS index_granularity = 1024;
CREATE TABLE IF NOT EXISTS price_data.activity_histogram_events (`day` Date, `block_height` UInt32, `event_index` UInt32, `activity_index` UInt32, `event_name` LowCardinality(String), `asset_refs` Array(UInt32), `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(day) ORDER BY (block_height, event_index) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.asset_swap_activity (`asset_id` UInt32, `block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `event_name` LowCardinality(String), `who` String, `asset_in` UInt32, `asset_out` UInt32, `amount_in` String, `amount_out` String) ENGINE = ReplacingMergeTree PARTITION BY toYYYYMM(block_timestamp) ORDER BY (asset_id, block_height, event_index) SETTINGS index_granularity = 8192;
-- `assets` mirrors MUTABLE chain state rather than deriving from raw, so
-- "newest row wins" has to mean the newest OBSERVATION, not the newest INSERT.
-- A historical range re-reads the registry as it stood at its own blocks; with
-- no version, a backfill run after live ingestion reinstates a pre-rename symbol
-- permanently, because the merge keeps whichever part landed last. Versioning on
-- `observed_block` makes a low block unable to overwrite a high one in either
-- order. 0 means "no observation height" (the native-asset runtime constant, and
-- rows written before this column existed), so any real scan outranks it.
CREATE TABLE IF NOT EXISTS price_data.assets (`asset_id` UInt32, `symbol` String, `name` String, `decimals` UInt8, `parachain_id` Nullable(UInt32), `origin_ecosystem` Nullable(String), `origin_chain_id` Nullable(String), `origin_asset_id` Nullable(String), `evm_address` String DEFAULT '', `observed_block` UInt32 DEFAULT 0) ENGINE = ReplacingMergeTree(observed_block) ORDER BY asset_id SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.atoken_reserve_map (`asset_address` String, `atoken` String, `vdebt` String, `pool_proxy` String, `market_key` LowCardinality(String), `updated_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(updated_at) ORDER BY (asset_address, atoken) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.atoken_scaled_anchor (`contract_address` String, `holder` String, `scaled_balance` Int256, `anchor_block` UInt32, `updated_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(updated_at) ORDER BY (contract_address, holder) SETTINGS index_granularity = 8192;
-- The scaled deltas, holder-first and contract-first. Unpartitioned, at granularity 1024: every
-- reader selects by the leading key (one holder, or one contract), which month partitions would
-- scatter over every month's parts — at least one granule each — and ~15M rows stay a handful of
-- parts. The revenue watermark MV (008) still groups what it reads by hour itself.
-- newest_by_holder answers each holder's newest block per event without reading the holder's rows;
-- for an existing database it is added below, and PROJECTION_UPGRADES
-- (api/src/db/schemaBootstrap.ts) builds it for the parts already there.
CREATE TABLE IF NOT EXISTS price_data.atoken_scaled_deltas (`contract_address` String, `holder` String, `block_height` UInt32, `event_index` UInt32, `block_timestamp` DateTime, `event_name` LowCardinality(String), `leg_index` UInt8, `scaled_delta` Int256, `ingested_at` DateTime, PROJECTION newest_by_holder (SELECT holder, event_name, max(block_height) GROUP BY holder, event_name)) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY tuple() ORDER BY (holder, contract_address, block_height, event_index, leg_index) SETTINGS index_granularity = 1024, deduplicate_merge_projection_mode = 'rebuild';
ALTER TABLE price_data.atoken_scaled_deltas MODIFY SETTING deduplicate_merge_projection_mode = 'rebuild';
ALTER TABLE price_data.atoken_scaled_deltas ADD PROJECTION IF NOT EXISTS newest_by_holder (SELECT holder, event_name, max(block_height) GROUP BY holder, event_name);
CREATE TABLE IF NOT EXISTS price_data.atoken_scaled_deltas_by_contract (`contract_address` String, `holder` String, `block_height` UInt32, `event_index` UInt32, `block_timestamp` DateTime, `event_name` LowCardinality(String), `leg_index` UInt8, `scaled_delta` Int256, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY tuple() ORDER BY (contract_address, holder, block_height, event_index, leg_index) SETTINGS index_granularity = 1024;
CREATE TABLE IF NOT EXISTS price_data.blocks (`block_height` UInt32, `block_timestamp` DateTime, `spec_version` UInt32) ENGINE = MergeTree PARTITION BY toYYYYMM(block_timestamp) ORDER BY block_height SETTINGS index_granularity = 8192;
-- The relay-chain block each parachain block was built on (ValidationData.relay_parent_number,
-- set by the ParachainSystem.set_validation_data inherent): the clock liquidity-mining periods
-- run on (RelayChainBlockNumberProvider, one period per relay block for every farm). One row
-- per block, fed by block_relay_height_mv; a replayed block rewrites the same value. Read by
-- primary-key point lookups of a page's blocks, hence granularity 256.
CREATE TABLE IF NOT EXISTS price_data.block_relay_height (`block_height` UInt32, `relay_parent_number` UInt32, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) ORDER BY block_height SETTINGS index_granularity = 256;
CREATE TABLE IF NOT EXISTS price_data.daily_chain_identity_counts_v2 (`kind` LowCardinality(String), `day` Date, `identity_state` AggregateFunction(groupBitmap, UInt64)) ENGINE = AggregatingMergeTree PARTITION BY toYear(day) ORDER BY (kind, day) SETTINGS index_granularity = 64;
-- `error` carries DCA.TradeFailed's dispatch error, decoded once by the MV, so the
-- failure feeds never re-read raw_events.args_json for the page's keys: an
-- event_name predicate cannot prune granules, so args_json would be decompressed for
-- every row in every granule the keys touched (one deep failure page read 49.0M
-- rows / 7.88 GiB / 887 ms), and above ~20,900 keys the IN list alone exceeds
-- ClickHouse's max_query_size.
CREATE TABLE IF NOT EXISTS price_data.dca_events (`id` UInt64, `event_name` LowCardinality(String), `block_height` UInt32, `block_timestamp` DateTime, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `who` String, `amount_in` String, `amount_out` String, `planned_block` UInt32, `error` String) ENGINE = ReplacingMergeTree(block_height) ORDER BY (event_name, block_height, event_index, id) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.dca_schedules (`id` UInt64, `block_height` UInt32, `block_timestamp` DateTime, `extrinsic_index` Nullable(UInt32), `who` String, `asset_in` UInt32, `asset_out` UInt32, `direction` LowCardinality(String), `amount_per` String, `total_amount` String, `period` UInt32, `max_retries` UInt32) ENGINE = ReplacingMergeTree(block_height) ORDER BY id SETTINGS index_granularity = 8192;
-- newest_by_holder: as on atoken_scaled_deltas, per holder alone.
CREATE TABLE IF NOT EXISTS price_data.erc20_transfer_deltas (`contract_address` String, `holder` String, `block_height` UInt32, `event_index` UInt32, `block_timestamp` DateTime, `leg_index` UInt8, `balance_delta` Int256, `ingested_at` DateTime, PROJECTION newest_by_holder (SELECT holder, max(block_height) GROUP BY holder)) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (holder, contract_address, block_height, event_index, leg_index) SETTINGS index_granularity = 4096, deduplicate_merge_projection_mode = 'rebuild';
ALTER TABLE price_data.erc20_transfer_deltas MODIFY SETTING deduplicate_merge_projection_mode = 'rebuild';
ALTER TABLE price_data.erc20_transfer_deltas ADD PROJECTION IF NOT EXISTS newest_by_holder (SELECT holder, max(block_height) GROUP BY holder);
CREATE TABLE IF NOT EXISTS price_data.erc20_wallet_balances (`account_id` String, `asset_id` String, `total` String, `updated_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(updated_at) ORDER BY (asset_id, account_id) SETTINGS index_granularity = 8192;
-- The wallet-contract ERC-20 Transfer logs between two parties that can each be an
-- ordinary account, block-first and one row per log: the chain-wide feed walks recent
-- block ranges for the EVM-only sends the account pages show (explorerService.ts,
-- erc20GlobalCandidateSql), which the holder-first erc20_transfer_deltas answers only by
-- a full scan. A log with a party that is never one (mint/burn and holding addresses, the
-- pallet EVM caller, a pallet or sovereign account's truncated H160) is never a feed
-- candidate and is not kept: that is 99.8% of them (5.88M logs to 13.2k over the whole
-- history; a week of HOLLAR-class traffic is ~150k logs and ~400 rows here). Fed from raw
-- by erc20_party_transfers_mv, back-filled from raw by schemaBootstrap's DATA_UPGRADES,
-- and topped up by the wallet refresher's catch-up for a contract that joined the set late
-- (erc20WalletService.ts).
CREATE TABLE IF NOT EXISTS price_data.erc20_party_transfers (`contract_address` LowCardinality(String), `from_address` String, `to_address` String, `amount` UInt256, `block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, event_index) SETTINGS index_granularity = 8192;
-- The money-market aTokens' transfers between two parties that can each be an ordinary
-- account (Aave's BalanceTransfer: the aToken moving between holders, not a supply or a
-- withdrawal), block-first and one row per log, for the same readers as
-- erc20_party_transfers: an aToken is a registry Erc20 asset whose EVM-only moves no
-- pallet event reports. The log carries the SCALED amount and the reserve's liquidity
-- index; `amount` is Aave's rayMul of the two (half-up), the aToken units the holders
-- see — it equals the Transfer log Aave emits beside it for 45,492 of the 45,831 rows
-- and is 1 wei off for the rest (the transfer's own rayDiv round trip). Without the
-- fixed non-parties (as erc20_party_transfers) a BalanceTransfer is 0.8% of them: 45.8k
-- rows, 2.5 MiB. Account pages read it by party, so each party column carries a bloom
-- filter over 1,024-row granules (one granule of 51 for a two-account read). Every
-- BalanceTransfer is kept whatever its contract, so a market listed later needs no
-- catch-up; readers name the asset from the registry. Fed by atoken_party_transfers_mv,
-- back-filled by schemaBootstrap's DATA_UPGRADES.
CREATE TABLE IF NOT EXISTS price_data.atoken_party_transfers (`contract_address` LowCardinality(String), `from_address` String, `to_address` String, `scaled_amount` UInt256, `liquidity_index` UInt256, `amount` UInt256, `block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `ingested_at` DateTime, INDEX from_bf from_address TYPE bloom_filter(0.01) GRANULARITY 1, INDEX to_bf to_address TYPE bloom_filter(0.01) GRANULARITY 1) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, event_index) SETTINGS index_granularity = 1024;
-- The contracts erc20_transfer_deltas_mv captures and erc20_wallet_balances is kept
-- for: every registry asset with a local contract (assets.evm_address) that is not a
-- money-market aToken (aTokens are reconstructed from atoken_scaled_deltas). Derived,
-- never listed by hand: the api's ERC-20 wallet refresher (erc20WalletService.ts)
-- re-derives it each cycle and writes only changes; an asset leaving the set gets
-- active = 0, never a delete. Tiny (one row per contract), so readers use FINAL.
CREATE TABLE IF NOT EXISTS price_data.erc20_wallet_contracts (`contract` String, `asset_id` UInt32, `active` UInt8, `updated_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(updated_at) ORDER BY contract SETTINGS index_granularity = 64;
-- The three wide integer columns had no codec and sat at ratio 1.7-1.8 for ~1.5 GiB
-- combined: a UInt32 block height or event index has no byte-level redundancy for
-- LZ4 to find, but its high bits are always zero, which is exactly what T64
-- transposes away. Measured on a real month: 40.07 -> 25.20 MiB with no change in
-- scan time. DoubleDelta + ZSTD reached 16.51 MiB but cost 57% more to read, which
-- this table, an asset-first explorer activity index, cannot afford.
-- Chain-state snapshot of EVM.AccountCodes (same exception class as
-- atoken_reserve_map: reproducible from live chain state, not from raw).
-- Written only by the api's coordinated refresher. Rows are never deleted:
-- an address that leaves a fully successful enumeration is replaced with
-- destroyed=1. kind: 'contract' | 'asset-erc20' | 'oracle-adapter'
-- | 'system-precompile' | 'sentinel' | 'planted-unknown'.
CREATE TABLE IF NOT EXISTS price_data.evm_contract_code_snapshot (`address` String, `kind` LowCardinality(String), `code_hash` String, `code_size` UInt32, `destroyed` UInt8 DEFAULT 0, `updated_at` DateTime DEFAULT now(), `snapshot_block` UInt32 DEFAULT 0, `implementation` String DEFAULT '', `beacon` String DEFAULT '') ENGINE = ReplacingMergeTree(updated_at) ORDER BY address SETTINGS index_granularity = 64;
-- snapshot_block: the block the row's enumeration was read at (one pinned block per
-- refresh, pinnedBlock.ts); 0 on rows written before the pin.
ALTER TABLE price_data.evm_contract_code_snapshot ADD COLUMN IF NOT EXISTS `snapshot_block` UInt32 DEFAULT 0;
-- ERC-1967 proxy slots read at snapshot_block: the implementation and beacon
-- addresses ('' when the slot is empty), so a proxy is linked to its current
-- implementation whether or not either side is source-verified.
ALTER TABLE price_data.evm_contract_code_snapshot ADD COLUMN IF NOT EXISTS `implementation` String DEFAULT '';
ALTER TABLE price_data.evm_contract_code_snapshot ADD COLUMN IF NOT EXISTS `beacon` String DEFAULT '';
-- EIP-1167 clone: the implementation its code delegates to ('' when the code is
-- not a minimal proxy). Read from the code, so it never changes for an address.
ALTER TABLE price_data.evm_contract_code_snapshot ADD COLUMN IF NOT EXISTS `clone_of` String DEFAULT '';
-- Per-contract log stats. Exact under replay: identities live in a roaring
-- bitmap ((event_index<<32)|block_height packing), so re-inserted raw ranges
-- OR into the same bits instead of double-counting. One row per contract.
CREATE TABLE IF NOT EXISTS price_data.evm_contract_log_stats (`contract_address` String, `log_identity_state` AggregateFunction(groupBitmap, UInt64), `first_block` SimpleAggregateFunction(min, UInt32), `last_block` SimpleAggregateFunction(max, UInt32), `first_timestamp` SimpleAggregateFunction(min, DateTime), `last_timestamp` SimpleAggregateFunction(max, DateTime)) ENGINE = AggregatingMergeTree ORDER BY contract_address SETTINGS index_granularity = 64;
-- Top-level CREATE transactions (Ethereum.transact, action.__kind='Create').
-- The extrinsic knows the deployer and init code but NOT the created address;
-- the registry joins this to evm_executed on (block_height, extrinsic_index)
-- at load time (285 rows — an MV cannot express the cross-table join replay-
-- safely because the two raw tables of one block insert in either order).
CREATE TABLE IF NOT EXISTS price_data.evm_create_transactions (`block_height` UInt32, `extrinsic_index` UInt32, `block_timestamp` DateTime, `deployer` String, `success` UInt8, `init_code_size` UInt32, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) ORDER BY (block_height, extrinsic_index) SETTINGS index_granularity = 256;
-- Ethereum.Executed projection, contract-first: per-contract tx counts, last
-- activity, and the creation join (a CREATE tx's `to` IS the new contract) are
-- key-pruned. (block_height, event_index) completes a stable replay identity,
-- so counting is uniqExact over the key, never an additive sum. ~206k rows.
CREATE TABLE IF NOT EXISTS price_data.evm_executed (`to_address` String, `from_address` String, `block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `tx_hash` String, `exit_kind` LowCardinality(String), `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (to_address, block_height, event_index) SETTINGS index_granularity = 1024;
-- EVM.call projection (substrate accounts calling contracts via pallet-evm;
-- these do NOT emit Ethereum.Executed). Target-first for per-contract counts;
-- ifNull(extrinsic_index)+call_address mirrors raw_calls' identity so nested
-- calls (batch/proxy) stay distinct and replays replace. ~137k rows.
CREATE TABLE IF NOT EXISTS price_data.evm_pallet_calls (`target` String, `block_height` UInt32, `extrinsic_index` Nullable(UInt32), `call_address` String, `block_timestamp` DateTime, `source` String, `success` Nullable(UInt8), `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (target, block_height, ifNull(extrinsic_index, 4294967295), call_address) SETTINGS index_granularity = 1024;
-- Ethereum.Executed projection, transaction-hash-first: resolves a pasted EVM
-- transaction hash to the extrinsic that carries it (`/extrinsic/<txHash>` and
-- search), which evm_executed's contract-first key cannot prune — a hash
-- predicate there reads the whole table. tx_hash is unique per transaction, so it
-- is a sound replacement key. Deliberately NOT partitioned: a point lookup would
-- otherwise have to touch every month. Also keeps exitReason's detail and
-- extraData (the returned revert data), which evm_executed drops. ~206k rows.
CREATE TABLE IF NOT EXISTS price_data.evm_transactions (`tx_hash` String, `block_height` UInt32, `extrinsic_index` Nullable(UInt32), `event_index` UInt32, `block_timestamp` DateTime, `from_address` String, `to_address` String, `exit_kind` LowCardinality(String), `exit_detail` LowCardinality(String), `extra_data` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) ORDER BY tx_hash SETTINGS index_granularity = 1024;
CREATE TABLE IF NOT EXISTS price_data.farm_deposit_latest (`deposit_id` String, `position_id` AggregateFunction(argMax, String, UInt64)) ENGINE = AggregatingMergeTree ORDER BY deposit_id SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.governance_vote_calls (`pallet` LowCardinality(String), `ref_index` UInt32, `block_height` UInt32, `extrinsic_index` Nullable(UInt32), `call_address` String, `block_timestamp` DateTime, `call_name` LowCardinality(String), `who` String, `vote_kind` LowCardinality(String), `vote_byte` UInt16, `balance` String, `aye` String, `nay` String, `abstain` String, `success` UInt8, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY tuple() ORDER BY (pallet, ref_index, block_height, ifNull(extrinsic_index, 4294967295), call_address) SETTINGS index_granularity = 1024;
CREATE TABLE IF NOT EXISTS price_data.hdx_holder_lifetime (`account_id` String, `first_nonzero_state` AggregateFunction(min, DateTime), `last_nonzero_state` AggregateFunction(max, DateTime)) ENGINE = AggregatingMergeTree ORDER BY account_id SETTINGS index_granularity = 1024;
CREATE TABLE IF NOT EXISTS price_data.hsm_activity (`block_height` UInt32, `event_index` UInt32, `block_timestamp` DateTime, `event_name` LowCardinality(String), `args_json` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, event_index) SETTINGS index_granularity = 1024;
CREATE TABLE IF NOT EXISTS price_data.incentive_claim_calls (`block_height` UInt32, `extrinsic_index` Nullable(UInt32), `call_address` String, `block_timestamp` DateTime, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, ifNull(extrinsic_index, 4294967295), call_address) SETTINGS index_granularity = 1024;
CREATE TABLE IF NOT EXISTS price_data.incentive_reward_transfers (`block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `event_name` LowCardinality(String), `call_address` Nullable(String), `args_json` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, event_index) SETTINGS index_granularity = 1024;
CREATE TABLE IF NOT EXISTS price_data.indexer_state (`id` String, `last_block` UInt32, `updated_at` DateTime64(3) DEFAULT now64(3)) ENGINE = ReplacingMergeTree(updated_at) ORDER BY id SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.liquidity_activity (`block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `event_name` LowCardinality(String), `who` String, `asset_id` UInt32, `amount` String, `amount_a` String, `asset_b` UInt32, `pool_account` String, `asset_refs` Array(UInt32), `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, event_index) SETTINGS index_granularity = 4096;
-- Liquidity-mining deposit lifecycle per deposit, both warehouse instances (pallet 'omnipool' =
-- OmnipoolLiquidityMining, 'xyk' = XYKLiquidityMining): entries opened (deposited/redeposited),
-- closed (withdrawn; destroyed closes the deposit), and reward claims (`amount` = claimed, in
-- `reward_currency`; the shares moved for the other kinds). Deposit-first for the farm-reward
-- history, which reads one account's deposits. Fed by lm_deposit_farm_events_mv.
CREATE TABLE IF NOT EXISTS price_data.lm_deposit_farm_events (`pallet` LowCardinality(String), `deposit_id` String, `yield_farm_id` UInt32, `global_farm_id` UInt32, `block_height` UInt32, `event_index` UInt32, `event_kind` LowCardinality(String), `amount` UInt128, `reward_currency` UInt32, `who` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) ORDER BY (pallet, deposit_id, block_height, event_index) SETTINGS index_granularity = 1024;
-- Every liquidity-mining RewardClaimed (both warehouse instances), account-first: the claimed-
-- rewards read of the account/tag Liquidity tab, which lm_deposit_farm_events (deposit-first) can
-- only answer by scanning. Chained off lm_deposit_farm_events_mv's target so the extraction exists
-- once; one row per claim event, (who, block_height, event_index) the replacement identity.
CREATE TABLE IF NOT EXISTS price_data.lm_reward_claims_by_account (`who` String, `block_height` UInt32, `event_index` UInt32, `pallet` LowCardinality(String), `deposit_id` String, `yield_farm_id` UInt32, `global_farm_id` UInt32, `reward_currency` UInt32, `amount` UInt128, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) ORDER BY (who, block_height, event_index) SETTINGS index_granularity = 1024;
CREATE TABLE IF NOT EXISTS price_data.lm_reward_snapshot_state (`snapshot_key` LowCardinality(String), `snapshot_id` String, `row_count` UInt32, `block_height` UInt32, `block_hash` String, `relay_height` UInt32, `projected_farms` UInt16, `unprojected_farms` UInt16, `source_checksum` String, `computed_at` DateTime) ENGINE = ReplacingMergeTree(computed_at) ORDER BY snapshot_key SETTINGS index_granularity = 64;
-- below_ed: 0 = claimable not below the reward asset's ED; 1 = below it but payable (the owner
-- holds that ED); 2 = below it and unpayable (claim_rewards reverts, so the value counts 0).
CREATE TABLE IF NOT EXISTS price_data.lm_reward_snapshots (`snapshot_id` String, `account_id` String, `pallet` LowCardinality(String), `deposit_id` String, `yield_farm_id` UInt32, `global_farm_id` UInt32, `pool_key` String, `position_id` String, `lp_asset_id` Nullable(UInt32), `reward_asset_id` UInt32, `farm_state` LowCardinality(String), `shares` UInt128, `valued_shares` UInt128, `rpvs_entry` UInt128, `rpvs_settled` UInt128, `rpvs_projected` Nullable(UInt128), `claimed_raw` UInt128, `entered_at_period` UInt32, `farm_updated_at_period` UInt32, `current_period` UInt32, `claimable_settled_raw` UInt128, `claimable_projected_raw` Nullable(UInt128), `max_reward_raw` UInt128, `forfeit_raw` UInt128, `loyalty` UInt128, `periods` UInt32, `below_ed` UInt8 DEFAULT 0, `snapshot_block` UInt32, `computed_at` DateTime) ENGINE = ReplacingMergeTree(computed_at) PARTITION BY snapshot_id ORDER BY (snapshot_id, account_id, pallet, deposit_id, yield_farm_id) SETTINGS index_granularity = 1024;
-- A yield farm's reward-state changes, farm-first: every on-chain sync of its accumulated
-- reward per valued share (`sync`: the pallet emits YieldFarmAccRPVSUpdated whenever a sync
-- moves the farm to a new period with shares in it, and accumulated_rpvs changes nowhere else)
-- and its state transitions (`stopped`/`resumed`/`terminated`). `phase` matters for the period
-- a sync ran at: in Initialization (a scheduled call) the relay number the runtime sees is the
-- previous block's. Fed by lm_yield_farm_events_mv.
CREATE TABLE IF NOT EXISTS price_data.lm_yield_farm_events (`pallet` LowCardinality(String), `yield_farm_id` UInt32, `global_farm_id` UInt32, `block_height` UInt32, `event_index` UInt32, `phase` LowCardinality(String), `event_kind` LowCardinality(String), `accumulated_rpvs` UInt128, `total_valued_shares` UInt128, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) ORDER BY (pallet, yield_farm_id, block_height, event_index) SETTINGS index_granularity = 1024;
-- Lending incentives of the Aave v3 RewardsController (0x7472a3d0891df2401d981a5954d07e364f05060f).
-- The indexer stores this contract's logs undecoded (topics + data in raw_evm_logs), so the
-- models below decode them in SQL: an indexed address is `topics[k]`'s low 20 bytes, a uint256
-- data word i is `data` bytes [32·i, 32·i + 32) read big-endian. Per (user, reward) the chain's
-- stored accrual is exactly Σ Accrued.rewardsAccrued − Σ RewardsClaimed.amount (every change to
-- it emits one of the two, and every Accrued sets the user's index to the asset index it carries),
-- so with the B0 anchor below the models restate the chain's number from B0 on. All keyed by the
-- log's own (block_height, event_index), so a replayed range rewrites the same rows.
--
-- Accrued(asset, reward, user, assetIndex, userIndex, rewardsAccrued), user-first: an account's
-- accrual history is a key-prefix read. Fed by mm_incentive_accruals_mv.
CREATE TABLE IF NOT EXISTS price_data.mm_incentive_accruals (`user_address` String, `asset_address` String, `reward_address` String, `block_height` UInt32, `event_index` UInt32, `block_timestamp` DateTime, `asset_index` UInt256, `user_index` UInt256, `rewards_accrued` UInt256, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) ORDER BY (user_address, asset_address, reward_address, block_height, event_index) SETTINGS index_granularity = 1024;
-- The chain's own RewardsController state at the anchor block B0 (8,200,000 — the aToken
-- anchor's block), captured by the anchors loop (src/scripts/snapshot-atoken-anchors.ts --loop,
-- the atoken-anchor service; manual modes src/scripts/snapshot-mm-incentive-anchors.ts) because
-- EVM-log coverage before B0 is incomplete. Three row kinds, all `value` = what the view returned:
--   user != '', asset  = ''  → getUserAccruedRewards(user, reward) (stored accrual, all assets);
--   user != '', asset != ''  → getUserAssetIndex(user, asset, reward);
--   user  = '', asset != ''  → getRewardsData(asset, reward).index (the programme's stored index).
-- Reproducible (archive state at a pinned block); rows are written only for programmes that
-- existed at B0, and a zero value is not written (a missing row reads as 0, which the chain agrees with).
CREATE TABLE IF NOT EXISTS price_data.mm_incentive_anchor (`user_address` String, `asset_address` String, `reward_address` String, `value` UInt256, `anchor_block` UInt32, `updated_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(updated_at) ORDER BY (user_address, asset_address, reward_address) SETTINGS index_granularity = 1024;
-- RewardsClaimed(user, reward, to, claimer, amount), user-first: what reduced the user's
-- accrual. Fed by mm_incentive_claims_mv.
CREATE TABLE IF NOT EXISTS price_data.mm_incentive_claims (`user_address` String, `reward_address` String, `block_height` UInt32, `event_index` UInt32, `block_timestamp` DateTime, `to_address` String, `claimer` String, `amount` UInt256, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) ORDER BY (user_address, reward_address, block_height, event_index) SETTINGS index_granularity = 1024;
-- Claimed(account, reward, amount) of the main money market's rewards distributor (Morpho's
-- Universal Rewards Distributor 0x5ca1…87f0, the off-chain PRIME programme's payer since
-- referendum 462), user-first like mm_incentive_claims, with which it shares no amounts: a
-- distributor claim pays a merkle root's cumulative amount and never touches a controller
-- accrual. Fed by mm_distributor_claims_mv.
CREATE TABLE IF NOT EXISTS price_data.mm_distributor_claims (`distributor_address` String, `user_address` String, `reward_address` String, `block_height` UInt32, `event_index` UInt32, `block_timestamp` DateTime, `amount` UInt256, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) ORDER BY (user_address, reward_address, block_height, event_index) SETTINGS index_granularity = 1024;
-- Every value a programme's (asset, reward) index was stored at, programme-first — the "last
-- index at or before block h" source: each Accrued (source 'accrued') and each AssetConfigUpdated
-- (source 'config'), the only two places the index is written. Fed by two MVs.
CREATE TABLE IF NOT EXISTS price_data.mm_incentive_index_updates (`asset_address` String, `reward_address` String, `block_height` UInt32, `event_index` UInt32, `block_timestamp` DateTime, `asset_index` UInt256, `source` LowCardinality(String), `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) ORDER BY (asset_address, reward_address, block_height, event_index) SETTINGS index_granularity = 1024;
-- AssetConfigUpdated(asset, reward, oldEmission, newEmission, oldDistributionEnd,
-- newDistributionEnd, assetIndex): the incentive programmes and every change to their emission
-- or end. Fed by mm_incentive_programmes_mv.
CREATE TABLE IF NOT EXISTS price_data.mm_incentive_programmes (`asset_address` String, `reward_address` String, `block_height` UInt32, `event_index` UInt32, `block_timestamp` DateTime, `old_emission` UInt256, `new_emission` UInt256, `old_distribution_end` UInt256, `new_distribution_end` UInt256, `asset_index` UInt256, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) ORDER BY (asset_address, reward_address, block_height, event_index) SETTINGS index_granularity = 256;
-- Current claimable lending incentives, one generation per `mm-incentives` refresher cycle
-- (api/src/services/mmIncentiveService.ts), read through services/mmIncentiveSnapshot.ts.
-- account_id is the holder H160's ETH-form AccountId32 (every money-market table's form).
-- Per (account, reward) one row with asset_address = '': claimable_raw is the chain's
-- getAllUserRewards at snapshot_block (the published figure), model_raw/accrued_raw the log
-- arithmetic beside it, reconciled = (model_raw = claimable_raw), below_ed = 0 < claimable <
-- the reward asset's existential deposit. Per (account, reward, asset) the breakdown: the
-- holder's scaled balance, its index, the programme's index projected to the block, pending_raw.
CREATE TABLE IF NOT EXISTS price_data.mm_incentive_snapshot_state (`snapshot_key` LowCardinality(String), `snapshot_id` String, `row_count` UInt32, `block_height` UInt32, `block_hash` String, `candidates` UInt32, `reconciled_pairs` UInt32, `unreconciled_pairs` UInt32, `source_checksum` String, `computed_at` DateTime) ENGINE = ReplacingMergeTree(computed_at) ORDER BY snapshot_key SETTINGS index_granularity = 64;
CREATE TABLE IF NOT EXISTS price_data.mm_incentive_snapshots (`snapshot_id` String, `account_id` String, `holder` String, `reward_asset_id` UInt32, `reward_address` String, `asset_address` String, `market_key` LowCardinality(String), `claimable_raw` UInt256, `model_raw` UInt256, `accrued_raw` UInt256, `pending_raw` UInt256, `scaled_balance` UInt256, `user_index` UInt256, `asset_index` UInt256, `reconciled` UInt8, `below_ed` UInt8, `snapshot_block` UInt32, `computed_at` DateTime) ENGINE = ReplacingMergeTree(computed_at) PARTITION BY snapshot_id ORDER BY (snapshot_id, account_id, reward_asset_id, asset_address) SETTINGS index_granularity = 1024;
CREATE TABLE IF NOT EXISTS price_data.money_market_account_value_snapshot_state (`snapshot_key` LowCardinality(String), `snapshot_id` String, `source_holding_count` UInt32, `source_position_count` UInt32, `claim_count` UInt32, `source_checksum` String, `computed_at` DateTime) ENGINE = ReplacingMergeTree(computed_at) ORDER BY snapshot_key SETTINGS index_granularity = 64;
CREATE TABLE IF NOT EXISTS price_data.money_market_account_value_snapshots (`snapshot_id` String, `account_id` String, `holder` String, `pool_address` String, `market_key` LowCardinality(String), `reserve_present` UInt8, `asset_id` UInt32, `supplied` UInt256, `debt` UInt256, `total_collateral_base` UInt256, `total_debt_base` UInt256, `available_borrows_base` UInt256, `liquidation_threshold` UInt32, `ltv` UInt256, `health_factor` UInt256, `block_height` UInt32, `block_timestamp` DateTime, `computed_at` DateTime) ENGINE = ReplacingMergeTree(computed_at) PARTITION BY snapshot_id ORDER BY (snapshot_id, account_id, pool_address, reserve_present, asset_id) SETTINGS index_granularity = 1024;
-- Current aggregate money-market position per (holder, market): the winning
-- observation of raw_money_market_positions, resolved at insert time. Position
-- snapshots repeat within a block, so the version packs the tie-break into one
-- UInt128 — block_height, then the observation's rank (a periodic full-block
-- observation is state after every event and takes the 2^32-1 sentinel; an
-- event observation takes its event index), then ingest time, which only
-- resolves a replay of the same observation identity. observation_id itself is
-- redundant: no (holder, market, block, rank) group holds two of them.
-- All nine winning values ride in ONE argMax state, so every field provably
-- comes from the same observation; eight separate states could interleave.
-- Not filtered to the configured markets — MM_MARKETS is runtime-extensible, so
-- the reader filters and this stays a complete projection of raw.
CREATE TABLE IF NOT EXISTS price_data.money_market_latest_positions (`user_address` String, `pool_address` String, `position_state` AggregateFunction(argMax, Tuple(total_collateral_base UInt256, total_debt_base UInt256, available_borrows_base UInt256, current_liquidation_threshold UInt256, ltv UInt256, health_factor UInt256, block_height UInt32, block_timestamp DateTime, account_id String), UInt128)) ENGINE = AggregatingMergeTree ORDER BY (user_address, pool_address) SETTINGS index_granularity = 1024;
-- Whether a reserve counts as a user's COLLATERAL, which is a per-user flag Aave
-- keeps in its user-configuration bitmap and publishes as a pair of events: a
-- supply into an empty reserve, a withdrawal down to zero, an aToken transfer, a
-- liquidation and an explicit setUserUseReserveAsCollateral each emit
-- ReserveUsedAsCollateralEnabled/Disabled. Supplying is therefore NOT the same as
-- collateralising: a reserve with no LTV, or one the user turned off, is lent out
-- and earns interest while backing nothing.
--
-- The event stream is kept whole and the flag is the newest event per
-- (user, pool, reserve) — argMax over (block_height, event_index) — rather than
-- collapsed into a state, so a replayed range re-inserts identical rows and
-- backward backfill lands below the read without moving a cursor. User-first so
-- one account's flags are a key-prefix read. The events are the FORWARD half of
-- the model; money_market_collateral_anchor below is the half that makes it
-- complete, and the reader takes whichever of the two observed the bit last.
-- Node-sourced ANCHOR for the same flag, one row per (user, pool, reserve) holding
-- the newest observation of getUserConfiguration. The event stream alone is NOT
-- complete on this chain: EVM-log coverage before the aToken anchor block is
-- partial, and an aToken that is also a registry asset (GDOT = asset 69 over
-- reserve 690) moves through Currencies.Transferred, where the runtime sets the
-- user's bit WITHOUT emitting the Aave event — measured, 16 of 280 rendered reserve
-- rows were collateral on chain with no event to say so. So the bitmap is read back
-- at every block that can move a user's bit — the raw indexer's trigger phase
-- (src/raw/moneyMarketTriggerPhase.ts: the user's own money-market events, a leg of
-- one of the pool's reserve tokens, a configuration change) — and the anchors loop
-- seeds, at one pinned block, every user with a live position or any collateral
-- event that no read at or above B0 covers (src/scripts/collateralAnchor.ts).
--
-- Reproducible rather than raw: re-reading the bitmap at a pinned block is
-- deterministic archive state. Every read writes a row per reserve of the pool
-- (enabled AND disabled) — omitting the disabled ones would leave a stale enable
-- standing forever.
CREATE TABLE IF NOT EXISTS price_data.money_market_collateral_anchor (`user_address` String, `pool_address` String, `reserve_address` String, `block_height` UInt32, `enabled` UInt8, `observed_at` DateTime) ENGINE = ReplacingMergeTree(block_height) ORDER BY (user_address, pool_address, reserve_address) SETTINGS index_granularity = 4096;
-- Unpartitioned at granularity 1024, as the scaled deltas: read per holder set.
CREATE TABLE IF NOT EXISTS price_data.money_market_collateral_flags (`user_address` String, `pool_address` String, `reserve_address` String, `block_height` UInt32, `event_index` UInt32, `block_timestamp` DateTime, `enabled` UInt8, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY tuple() ORDER BY (user_address, pool_address, reserve_address, block_height, event_index) SETTINGS index_granularity = 1024;
-- A user's E-mode category per pool, from every UserEModeSet (category 0 = E-mode off), user-first
-- so an account's history is a key-prefix read: its category at block h is the newest row at or
-- below h. Exact from events, so the pre-anchor EVM-log gap applies. Fed by
-- money_market_emode_events_mv; a replayed event rewrites the same key.
CREATE TABLE IF NOT EXISTS price_data.money_market_emode_events (`user_address` String, `pool_address` String, `block_height` UInt32, `event_index` UInt32, `block_timestamp` DateTime, `category_id` UInt8, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) ORDER BY (user_address, pool_address, block_height, event_index) SETTINGS index_granularity = 1024;
CREATE TABLE IF NOT EXISTS price_data.money_market_reserve_indices (`pool_address` String, `reserve_address` String, `block_height` UInt32, `event_index` UInt32, `block_timestamp` DateTime, `liquidity_index` UInt256, `variable_borrow_index` UInt256, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (pool_address, reserve_address, block_height, event_index) SETTINGS index_granularity = 4096;
CREATE TABLE IF NOT EXISTS price_data.multisig_call_activity (`block_height` UInt32, `extrinsic_index` Nullable(UInt32), `call_address` String, `block_timestamp` DateTime, `call_name` LowCardinality(String), `args_json` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, ifNull(extrinsic_index, 4294967295), call_address) SETTINGS index_granularity = 256;
CREATE TABLE IF NOT EXISTS price_data.multisig_event_activity (`block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `event_name` LowCardinality(String), `multisig` String, `actor` String, `call_hash` String, `timepoint_height` UInt32, `timepoint_index` UInt32, `has_timepoint` UInt8, `result_ok` Nullable(UInt8), `result_error_json` Nullable(String), `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (multisig, event_name, block_height, event_index) SETTINGS index_granularity = 256;
CREATE TABLE IF NOT EXISTS price_data.nft_owner_latest (`collection` String, `item` String, `owner` AggregateFunction(argMax, String, UInt64)) ENGINE = AggregatingMergeTree ORDER BY (collection, item) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.ohlc_15min (`asset_id` UInt32, `interval_start` DateTime, `open_state` AggregateFunction(argMin, Decimal(38, 12), DateTime), `high_state` AggregateFunction(max, Decimal(38, 12)), `low_state` AggregateFunction(min, Decimal(38, 12)), `close_state` AggregateFunction(argMax, Decimal(38, 12), DateTime), `volume_buy_state` AggregateFunction(sum, Decimal(38, 12)), `volume_sell_state` AggregateFunction(sum, Decimal(38, 12))) ENGINE = AggregatingMergeTree PARTITION BY toYYYYMM(interval_start) ORDER BY (asset_id, interval_start) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.ohlc_1d (`asset_id` UInt32, `interval_start` DateTime, `open_state` AggregateFunction(argMin, Decimal(38, 12), DateTime), `high_state` AggregateFunction(max, Decimal(38, 12)), `low_state` AggregateFunction(min, Decimal(38, 12)), `close_state` AggregateFunction(argMax, Decimal(38, 12), DateTime), `volume_buy_state` AggregateFunction(sum, Decimal(38, 12)), `volume_sell_state` AggregateFunction(sum, Decimal(38, 12))) ENGINE = AggregatingMergeTree PARTITION BY toYYYYMM(interval_start) ORDER BY (asset_id, interval_start) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.ohlc_1h (`asset_id` UInt32, `interval_start` DateTime, `open_state` AggregateFunction(argMin, Decimal(38, 12), DateTime), `high_state` AggregateFunction(max, Decimal(38, 12)), `low_state` AggregateFunction(min, Decimal(38, 12)), `close_state` AggregateFunction(argMax, Decimal(38, 12), DateTime), `volume_buy_state` AggregateFunction(sum, Decimal(38, 12)), `volume_sell_state` AggregateFunction(sum, Decimal(38, 12))) ENGINE = AggregatingMergeTree PARTITION BY toYYYYMM(interval_start) ORDER BY (asset_id, interval_start) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.ohlc_1m (`asset_id` UInt32, `interval_start` DateTime, `open_state` AggregateFunction(argMin, Decimal(38, 12), DateTime), `high_state` AggregateFunction(max, Decimal(38, 12)), `low_state` AggregateFunction(min, Decimal(38, 12)), `close_state` AggregateFunction(argMax, Decimal(38, 12), DateTime), `volume_buy_state` AggregateFunction(sum, Decimal(38, 12)), `volume_sell_state` AggregateFunction(sum, Decimal(38, 12))) ENGINE = AggregatingMergeTree PARTITION BY toYYYYMM(interval_start) ORDER BY (asset_id, interval_start) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.ohlc_1w (`asset_id` UInt32, `interval_start` DateTime, `open_state` AggregateFunction(argMin, Decimal(38, 12), DateTime), `high_state` AggregateFunction(max, Decimal(38, 12)), `low_state` AggregateFunction(min, Decimal(38, 12)), `close_state` AggregateFunction(argMax, Decimal(38, 12), DateTime), `volume_buy_state` AggregateFunction(sum, Decimal(38, 12)), `volume_sell_state` AggregateFunction(sum, Decimal(38, 12))) ENGINE = AggregatingMergeTree PARTITION BY toYYYYMM(interval_start) ORDER BY (asset_id, interval_start) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.ohlc_30min (`asset_id` UInt32, `interval_start` DateTime, `open_state` AggregateFunction(argMin, Decimal(38, 12), DateTime), `high_state` AggregateFunction(max, Decimal(38, 12)), `low_state` AggregateFunction(min, Decimal(38, 12)), `close_state` AggregateFunction(argMax, Decimal(38, 12), DateTime), `volume_buy_state` AggregateFunction(sum, Decimal(38, 12)), `volume_sell_state` AggregateFunction(sum, Decimal(38, 12))) ENGINE = AggregatingMergeTree PARTITION BY toYYYYMM(interval_start) ORDER BY (asset_id, interval_start) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.ohlc_4h (`asset_id` UInt32, `interval_start` DateTime, `open_state` AggregateFunction(argMin, Decimal(38, 12), DateTime), `high_state` AggregateFunction(max, Decimal(38, 12)), `low_state` AggregateFunction(min, Decimal(38, 12)), `close_state` AggregateFunction(argMax, Decimal(38, 12), DateTime), `volume_buy_state` AggregateFunction(sum, Decimal(38, 12)), `volume_sell_state` AggregateFunction(sum, Decimal(38, 12))) ENGINE = AggregatingMergeTree PARTITION BY toYYYYMM(interval_start) ORDER BY (asset_id, interval_start) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.ohlc_5min (`asset_id` UInt32, `interval_start` DateTime, `open_state` AggregateFunction(argMin, Decimal(38, 12), DateTime), `high_state` AggregateFunction(max, Decimal(38, 12)), `low_state` AggregateFunction(min, Decimal(38, 12)), `close_state` AggregateFunction(argMax, Decimal(38, 12), DateTime), `volume_buy_state` AggregateFunction(sum, Decimal(38, 12)), `volume_sell_state` AggregateFunction(sum, Decimal(38, 12))) ENGINE = AggregatingMergeTree PARTITION BY toYYYYMM(interval_start) ORDER BY (asset_id, interval_start) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.omnipool_account_claim_snapshot_state (`snapshot_key` LowCardinality(String), `snapshot_id` String, `source_position_count` UInt32, `claim_count` UInt32, `source_checksum` String, `computed_at` DateTime) ENGINE = ReplacingMergeTree(computed_at) ORDER BY snapshot_key SETTINGS index_granularity = 64;
CREATE TABLE IF NOT EXISTS price_data.omnipool_account_claim_snapshots (`snapshot_id` String, `position_id` String, `account_id` String, `asset_id` UInt32, `amount` UInt256, `hub_amount` UInt256, `venue` LowCardinality(String), `computed_at` DateTime) ENGINE = ReplacingMergeTree(computed_at) PARTITION BY snapshot_id ORDER BY (snapshot_id, position_id) SETTINGS index_granularity = 1024;
CREATE TABLE IF NOT EXISTS price_data.omnipool_pool_state_history (`asset_id` Int32, `block_height` UInt32, `block_timestamp` DateTime, `reserve_raw` String, `hub_reserve_raw` String, `shares_raw` String, `protocol_shares_raw` String, `spec_version` UInt32, `ingested_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY tuple() ORDER BY (asset_id, block_height) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.omnipool_position_latest (`position_id` String, `asset_id` AggregateFunction(argMax, Int32, UInt64), `shares` AggregateFunction(argMax, String, UInt64), `amount` AggregateFunction(argMax, String, UInt64), `price` AggregateFunction(argMax, String, UInt64)) ENGINE = AggregatingMergeTree ORDER BY position_id SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.omnipool_position_owner_intervals (`account_id` String, `position_id` String, `ownership_kind` Enum8('bare' = 1, 'farmed' = 2), `deposit_id` String, `valid_from_block` UInt32, `valid_from_extrinsic` Int64, `valid_from_event` UInt32, `valid_from_ts` DateTime, `valid_to_block` UInt32, `valid_to_extrinsic` Int64, `valid_to_event` UInt32, `source_event_kind` LowCardinality(String), `run_id` UInt64, `ingested_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(run_id) PARTITION BY tuple() ORDER BY (account_id, position_id, valid_from_block, valid_from_event) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.omnipool_position_state_events (`position_id` String, `block_height` UInt32, `extrinsic_index` Nullable(UInt32), `event_index` UInt32, `event_kind` Enum8('created' = 1, 'updated' = 2, 'destroyed' = 3), `asset_id` Int32, `amount_raw` String, `shares_raw` String, `price_raw` String, `active` UInt8, `block_timestamp` DateTime, `ingested_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY tuple() ORDER BY (position_id, block_height, event_index) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.otc_activity (`block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `event_name` LowCardinality(String), `args_json` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, event_index) SETTINGS index_granularity = 1024;
-- block_height was the single largest badly-stored column in the database: 623 MiB
-- at ratio 1.0, because a raw UInt32 block height gives LZ4 no byte-level
-- redundancy. T64 transposes away its always-zero high bits for a measured 4.0x.
-- The codec is chosen for the OHLC read path, not for the best ratio: on the real
-- heaviest prices query over 29.8M rows, T64 + LZ4 costs 11% more time for 4.0x,
-- where DoubleDelta + ZSTD(1) reached 7.6x but cost 53% more.
-- Synthetic block-space partition clock; see the block_height * 12 note above account_trade_volume.
CREATE TABLE IF NOT EXISTS price_data.prices (`asset_id` UInt32, `block_height` UInt32 CODEC(T64, LZ4), `block_timestamp` DateTime DEFAULT toDateTime(0), `usd_price` Decimal(38, 12), `native_volume_buy` Decimal(38, 0) DEFAULT 0, `native_volume_sell` Decimal(38, 0) DEFAULT 0, `usd_volume_buy` Decimal(38, 12) DEFAULT 0, `usd_volume_sell` Decimal(38, 12) DEFAULT 0, `hops` UInt8 DEFAULT 0) ENGINE = ReplacingMergeTree(block_height) PARTITION BY toYYYYMM(toDateTime(block_height * 12)) ORDER BY (asset_id, block_height) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.proxy_call_activity (`real_account` String, `block_height` UInt32, `extrinsic_index` UInt32, `call_address` String, `block_timestamp` DateTime, `proxy_call_name` LowCardinality(String), `ingested_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY tuple() ORDER BY (real_account, block_height, extrinsic_index, call_address) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.raw_account_aliases (`block_height` UInt32, `block_timestamp` DateTime, `event_index` Nullable(UInt32), `extrinsic_index` Nullable(UInt32), `account_id` Nullable(String), `alias_type` LowCardinality(String), `alias_value` String, `evm_address` Nullable(String), `primary_profile` String, `relationship` LowCardinality(String), `evidence_json` String CODEC(ZSTD(6)), `confidence` Float32, `ingest_source` LowCardinality(String) DEFAULT 'sqd', `ingested_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, primary_profile, alias_type, alias_value) SETTINGS index_granularity = 8192;
-- Account state as chain STORAGE held it at the end of a block: Balances.Locks
-- (kind balances_locks), Vesting.VestingSchedules (vesting_schedules),
-- ConvictionVoting.VotingFor (conviction_voting — every class of the account, {class: voting})
-- and Proxy.Proxies (proxies), captured raw by the raw indexer itself (src/raw/accountState.ts,
-- every raw pipeline) for every account a block's ConvictionVoting/Democracy, Vesting, Staking,
-- GigaHdx, Balances lock and Proxy events — or a Proxy.remove_proxies / vote-removal / unlock call,
-- which emit none — name, decoded with the runtime that EXECUTED the block. `value_json` is the
-- item's whole value for the account (canonical JSON, the storage default when it holds nothing),
-- so argMax(value_json, block_height) over block_height <= B per (kind, account_id) is the
-- account's state at B for any B at or after its first row. `triggers` names the events/calls
-- (or 'seed': the one pinned full read at the hook's start block, src/scripts/snapshot-account-state.ts).
-- A (kind, account) it cannot read is a raw_parser_warnings row (parser raw_account_state),
-- re-read each cycle by the anchors loop (atoken-anchor). `sub_key` is reserved for an item
-- stored per key below the account ('' for every kind today). Chain state at fixed blocks, so a
-- re-run rewrites identical rows; not reproducible from raw (AGENTS.md, chain-state exception).
CREATE TABLE IF NOT EXISTS price_data.raw_account_state_observations (`block_height` UInt32, `block_timestamp` DateTime, `kind` LowCardinality(String), `account_id` String, `sub_key` String, `value_json` String CODEC(ZSTD(6)), `triggers` Array(LowCardinality(String)), `block_hash` String, `spec_version` UInt32, `ingest_source` LowCardinality(String) DEFAULT 'sqd', `ingested_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, kind, account_id, sub_key) SETTINGS index_granularity = 8192;
-- observation_id: same composite key as account_balance_history, but this table's
-- block-first ORDER BY groups it far less tightly, so it cost 3.18 GiB under LZ4.
-- ZSTD(6) halves it. No request-time query reads this column (it exists to make the
-- replacement key unique), so the extra decompression falls only on merges, whose
-- read volume halves with it.
CREATE TABLE IF NOT EXISTS price_data.raw_balance_observations (`block_height` UInt32, `block_timestamp` DateTime, `observation_id` String CODEC(ZSTD(6)), `account_id` String, `asset_kind` LowCardinality(String), `asset_id` String, `free` Nullable(String), `reserved` Nullable(String), `frozen` Nullable(String), `total` Nullable(String), `nonce` Nullable(UInt64), `flags` Nullable(String), `source_kind` LowCardinality(String), `source_name` LowCardinality(String), `source_event_index` Nullable(UInt32), `source_call_address` Nullable(String), `evidence_json` String CODEC(ZSTD(6)), `ingest_source` LowCardinality(String) DEFAULT 'sqd', `ingested_at` DateTime DEFAULT now(), INDEX idx_balance_account account_id TYPE bloom_filter(0.01) GRANULARITY 4) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, account_id, asset_kind, asset_id, observation_id) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.raw_block_snapshots (`block_height` UInt32, `block_hash` String, `block_timestamp` DateTime, `spec_version` UInt32, `snapshot_version` UInt16 DEFAULT 1, `families` Array(String), `payload_format` LowCardinality(String) DEFAULT 'json', `payload_json` String CODEC(ZSTD(9)), `payload_sha256` String, `payload_size_bytes` UInt32 MATERIALIZED toUInt32(length(payload_json)), `ingest_source` LowCardinality(String) DEFAULT 'rpc', `ingested_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY block_height SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.raw_blocks (`block_height` UInt32, `block_hash` String, `parent_hash` String, `state_root` Nullable(String), `extrinsics_root` Nullable(String), `block_timestamp` DateTime, `spec_version` UInt32, `author` Nullable(String), `ingest_source` LowCardinality(String) DEFAULT 'sqd', `ingested_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY block_height SETTINGS index_granularity = 8192;
-- Search by block hash otherwise scans the whole 1.1 GiB hash column. New parts carry the
-- index; parts written before it existed need a one-time MATERIALIZE INDEX idx_block_hash.
ALTER TABLE price_data.raw_blocks ADD INDEX IF NOT EXISTS idx_block_hash block_hash TYPE bloom_filter(0.01) GRANULARITY 1;
-- args_json omits ParachainSystem.set_validation_data's relay-chain storage proof
-- (src/raw/callArgs.ts): one inherent per block at ~95 KiB would be 98.5-99.9% of
-- this column in every era, and because a call_name predicate cannot prune granules
-- it would be decompressed by every unrelated read as well. A {trieNodeCount,
-- trieNodesOmitted} marker takes its place. A row without the marker holds the full
-- proof; only a deliberate offline rewrite reclaims it.
--
-- Besides the processor's own rows ('root' and dot-joined numeric addresses), the
-- indexer synthesizes rows for inner calls the processor does not decompose
-- (src/raw/nestedCalls.ts): the SCALE call inside an Ethereum.transact or
-- MultiTransactionPayment.dispatch_permit aimed at the dispatch precompile
-- 0x…0401, and the decoded call inside Dispatcher.* wrappers. Synthetic rows are
-- identifiable by a non-numeric address segment ('evm' for calldata-decoded,
-- 'inner' for args-lifted, numeric segments for items of a nested batch), so they
-- can never collide with processor addresses and replays replace them in place.
CREATE TABLE IF NOT EXISTS price_data.raw_calls (`block_height` UInt32, `block_timestamp` DateTime, `extrinsic_index` Nullable(UInt32), `call_address` String, `parent_call_address` Nullable(String), `call_name` LowCardinality(String), `origin_json` Nullable(String) CODEC(ZSTD(6)), `args_json` String CODEC(ZSTD(6)), `success` Nullable(UInt8), `error_json` Nullable(String) CODEC(ZSTD(6)), `ingest_source` LowCardinality(String) DEFAULT 'sqd', `ingested_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, ifNull(extrinsic_index, 4294967295), call_address) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.raw_events (`block_height` UInt32, `block_timestamp` DateTime, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `call_address` Nullable(String), `phase` LowCardinality(String), `event_name` LowCardinality(String), `args_json` String CODEC(ZSTD(6)), `ingest_source` LowCardinality(String) DEFAULT 'sqd', `ingested_at` DateTime DEFAULT now(), INDEX idx_event_name event_name TYPE set(200) GRANULARITY 4) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, event_index) SETTINGS index_granularity = 8192;
-- raw_events less three event names no per-event view wants, stored nowhere: raw_events_active_mv
-- hands each insert's remaining rows to the views that read this table, so an insert of a quiet
-- block (nothing but those three) runs the four views of raw_events and none of the others. The
-- names are a deny list: an event name the chain adds passes through.
-- A view belongs here when its own WHERE leaves the three names out, and on raw_events when it
-- counts every event. Whatever a view reads here it can be replayed over raw_events with the
-- same rows (api/tests/eventViews.test.ts holds both).
CREATE TABLE IF NOT EXISTS price_data.raw_events_active (`block_height` UInt32, `block_timestamp` DateTime, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `call_address` Nullable(String), `phase` LowCardinality(String), `event_name` LowCardinality(String), `args_json` String, `ingest_source` LowCardinality(String), `ingested_at` DateTime) ENGINE = Null;
CREATE TABLE IF NOT EXISTS price_data.raw_evm_logs (`block_height` UInt32, `block_timestamp` DateTime, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `call_address` Nullable(String), `contract_address` String, `topic0` Nullable(String), `topics` Array(String), `data` String, `decode_status` LowCardinality(String), `event_signature` Nullable(String), `event_name` Nullable(String), `decoded_args_json` String CODEC(ZSTD(6)), `participants` Array(String), `assets` Array(String), `warning` Nullable(String), `raw_log_json` String CODEC(ZSTD(6)), `ingest_source` LowCardinality(String) DEFAULT 'sqd', `ingested_at` DateTime DEFAULT now(), INDEX idx_evm_contract contract_address TYPE bloom_filter(0.01) GRANULARITY 4, INDEX idx_evm_event event_name TYPE set(100) GRANULARITY 4, INDEX idx_evm_participants participants TYPE bloom_filter(0.01) GRANULARITY 4) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, event_index) SETTINGS index_granularity = 8192;
-- call_args_json is byte-identical to raw_calls.args_json for the same extrinsic's
-- root call (call_address = 'root') — verified exact over 189,919 pairs spanning
-- blocks 2M to 13.02M — so it omits the same relay-chain storage
-- proof as raw_calls.args_json.
CREATE TABLE IF NOT EXISTS price_data.raw_extrinsics (`block_height` UInt32, `block_timestamp` DateTime, `extrinsic_index` UInt32, `extrinsic_hash` String, `version` UInt8, `signer` Nullable(String), `effective_signer` Nullable(String), `fee` Nullable(String), `tip` Nullable(String), `success` UInt8, `signature_json` Nullable(String) CODEC(ZSTD(6)), `call_name` LowCardinality(String), `call_args_json` String CODEC(ZSTD(6)), `error_json` Nullable(String) CODEC(ZSTD(6)), `ingest_source` LowCardinality(String) DEFAULT 'sqd', `ingested_at` DateTime DEFAULT now(), INDEX idx_signers (signer, effective_signer) TYPE bloom_filter(0.01) GRANULARITY 4) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, extrinsic_index) SETTINGS index_granularity = 8192;
-- Hash lookups (the extrinsic page, search) otherwise scan the whole 2.4 GiB hash column
-- twice per call. New parts carry the index; parts written before it existed need a one-time
-- `ALTER TABLE price_data.raw_extrinsics MATERIALIZE INDEX idx_extrinsic_hash`.
ALTER TABLE price_data.raw_extrinsics ADD INDEX IF NOT EXISTS idx_extrinsic_hash extrinsic_hash TYPE bloom_filter(0.01) GRANULARITY 1;
CREATE TABLE IF NOT EXISTS price_data.raw_ingestion_range_failures (`range_id` String, `pipeline_id` String, `from_block` UInt32, `to_block` UInt32, `reason` String, `failed_at` DateTime DEFAULT now()) ENGINE = MergeTree PARTITION BY toYYYYMM(failed_at) ORDER BY (from_block, to_block, failed_at) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.raw_ingestion_ranges (`range_id` String, `pipeline_id` String, `from_block` UInt32, `to_block` UInt32, `status` LowCardinality(String), `first_hash` String DEFAULT '', `first_parent_hash` String DEFAULT '', `last_hash` String DEFAULT '', `block_count` UInt32 DEFAULT 0, `expected_block_count` UInt32 DEFAULT 0, `broken_parent_links` UInt32 DEFAULT 0, `error` Nullable(String) CODEC(ZSTD(6)), `started_at` DateTime DEFAULT now(), `completed_at` Nullable(DateTime), `updated_at` DateTime64(3) DEFAULT now64(3)) ENGINE = ReplacingMergeTree(updated_at) ORDER BY range_id SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.raw_ingestion_state (`pipeline_id` String, `last_block` UInt32, `last_hash` String, `mode` LowCardinality(String), `state_json` String DEFAULT '{}' CODEC(ZSTD(6)), `updated_at` DateTime64(3) DEFAULT now64(3)) ENGINE = ReplacingMergeTree(updated_at) ORDER BY pipeline_id SETTINGS index_granularity = 8192;
-- Liquidity-mining farm entries as chain STORAGE held them at the end of the block of every
-- SharesDeposited/SharesRedeposited (both warehouse instances): an entry's stake (`valued_shares`,
-- priced from the EMA oracle at entry) is in no event, so it is captured here, raw, by the raw
-- indexer itself (src/raw/lmFarmEntries.ts, every raw pipeline) reading
-- `<Instance>WarehouseLM.Deposit` at that block's hash with the metadata of the runtime that
-- executed it; a deposit it cannot read is a raw_parser_warnings row, re-read each cycle by the
-- anchors loop (atoken-anchor) or manually by src/scripts/snapshot-lm-entries.ts. Every entry of the touched deposit is
-- captured (`is_event_entry` = 1 for the one the event created), so a later capture also dates
-- an older entry's `claimed_raw`. `event_index`/`event_name` are the block's first event for the
-- deposit. `capture_status` 'gone_at_block_end': the entry (or the whole deposit) no longer
-- existed at the block's end — nothing to read, stated rather than valued. Chain state at fixed
-- blocks, so a re-run rewrites identical rows.
CREATE TABLE IF NOT EXISTS price_data.raw_lm_farm_entries (`pallet` LowCardinality(String), `deposit_id` String, `yield_farm_id` UInt32, `global_farm_id` UInt32, `valued_shares` UInt128, `rpvs_entry` UInt128, `claimed_raw` UInt128, `entered_at_period` UInt32, `updated_at_period` UInt32, `stopped_at_creation` UInt32, `deposit_shares` UInt128, `amm_pool_id` String, `is_event_entry` UInt8, `block_height` UInt32, `event_index` UInt32, `event_name` LowCardinality(String), `block_hash` String, `spec_version` UInt32, `capture_status` LowCardinality(String), `ingested_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(ingested_at) ORDER BY (pallet, deposit_id, yield_farm_id, block_height, event_index) SETTINGS index_granularity = 1024;
CREATE TABLE IF NOT EXISTS price_data.raw_money_market_events (`block_height` UInt32, `block_timestamp` DateTime, `event_index` UInt32, `contract_address` String, `pool_address` Nullable(String), `event_name` LowCardinality(String), `user_address` Nullable(String), `account_id` Nullable(String), `asset_address` Nullable(String), `amount` Nullable(String), `participants` Array(String), `decoded_args_json` String CODEC(ZSTD(6)), `position_observation_id` Nullable(String), `evidence_json` String CODEC(ZSTD(6)), `ingest_source` LowCardinality(String) DEFAULT 'sqd', `ingested_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, event_index, event_name) SETTINGS index_granularity = 8192;
-- An asset's activity otherwise reads the asset column of every row, and most assets hold none.
-- A reader must filter on this expression letter for letter, or the index is ignored. New parts
-- carry it; parts written before it existed need a one-time
-- `ALTER TABLE price_data.raw_money_market_events MATERIALIZE INDEX idx_asset`.
ALTER TABLE price_data.raw_money_market_events ADD INDEX IF NOT EXISTS idx_asset lower(ifNull(asset_address, '')) TYPE bloom_filter(0.01) GRANULARITY 1;
-- Money-market oracle prices as each market's AaveOracle answered getAssetsPrices at the end of a
-- block (src/raw/moneyMarketPrices.ts, read by the raw indexer's money-market trigger phase in
-- every raw pipeline): a row for every reserve whose price differs from block b - 1's
-- (is_change 1) and a baseline of every reserve (is_change 0 where unmoved) at a market's first
-- resolve in a worker, at a configuration change and on the hourly cadence block, so the latest
-- price at or before any B is within one cadence interval. `price` is the oracle's base-currency
-- integer (8 decimals on these markets). Chain state at fixed blocks: a replay rewrites identical
-- rows; not reproducible from raw (AGENTS.md, chain-state exception).
CREATE TABLE IF NOT EXISTS price_data.raw_money_market_oracle_prices (`block_height` UInt32, `block_timestamp` DateTime, `pool_address` LowCardinality(String), `reserve_address` LowCardinality(String), `oracle_address` LowCardinality(String), `price` UInt256, `is_change` UInt8, `ingested_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (pool_address, reserve_address, block_height) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.raw_money_market_positions (`block_height` UInt32, `block_timestamp` DateTime, `observation_id` String, `user_address` String, `account_id` Nullable(String), `pool_address` String, `total_collateral_base` String, `total_debt_base` String, `available_borrows_base` String, `current_liquidation_threshold` String, `ltv` String, `health_factor` String, `evidence_json` String CODEC(ZSTD(6)), `ingest_source` LowCardinality(String) DEFAULT 'sqd', `ingested_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, user_address, pool_address, observation_id) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.raw_money_market_reserves (`block_height` UInt32, `block_timestamp` DateTime, `event_index` UInt32, `contract_address` String, `pool_address` String DEFAULT '', `event_name` LowCardinality(String), `reserve_address` Nullable(String), `asset_address` Nullable(String), `metrics_json` String CODEC(ZSTD(6)), `decoded_args_json` String CODEC(ZSTD(6)), `evidence_json` String CODEC(ZSTD(6)), `ingest_source` LowCardinality(String) DEFAULT 'sqd', `ingested_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, event_index, event_name) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.raw_parser_warnings (`block_height` UInt32, `block_timestamp` DateTime, `parser` LowCardinality(String), `source_kind` LowCardinality(String), `source_name` LowCardinality(String), `source_index` String, `warning_code` LowCardinality(String), `warning` String, `evidence_json` String CODEC(ZSTD(6)), `ingest_source` LowCardinality(String) DEFAULT 'sqd', `ingested_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, parser, source_kind, source_index, warning_code) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.raw_xcm_activity (`block_height` UInt32, `block_timestamp` DateTime, `source_kind` LowCardinality(String), `source_index` String, `event_index` Nullable(UInt32), `extrinsic_index` Nullable(UInt32), `call_address` Nullable(String), `name` LowCardinality(String), `direction` LowCardinality(String), `sender` Nullable(String), `recipient` Nullable(String), `message_hash` Nullable(String), `assets_json` String CODEC(ZSTD(6)), `location_json` String CODEC(ZSTD(6)), `external_link_hints` Array(String), `args_json` String CODEC(ZSTD(6)), `ingest_source` LowCardinality(String) DEFAULT 'sqd', `ingested_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, source_kind, source_index, name) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.referral_claim_activity (`block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `event_name` LowCardinality(String), `call_address` Nullable(String), `args_json` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, event_index) SETTINGS index_granularity = 1024;
CREATE TABLE IF NOT EXISTS price_data.runtime_upgrades (`block_height` UInt32, `spec_version` UInt32, `prev_spec_version` UInt32, `detected_at` DateTime DEFAULT now()) ENGINE = MergeTree ORDER BY block_height SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.runtime_error_names (`spec_version` UInt32, `pallet_index` UInt8, `error_index` UInt8, `pallet_name` LowCardinality(String), `error_name` String, `docs` String, `ingested_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(ingested_at) ORDER BY (spec_version, pallet_index, error_index) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.referendum_proposals (`proposal_hash` String, `pallet` LowCardinality(String), `call_name` LowCardinality(String), `args_json` String CODEC(ZSTD(6)), `encoded` String CODEC(ZSTD(6)), `byte_length` UInt32, `noted_block` UInt32, `decoded_at` DateTime DEFAULT now(), `decode_error` String DEFAULT '') ENGINE = ReplacingMergeTree(decoded_at) ORDER BY proposal_hash SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.stableswap_pool_params (`pool_id` UInt32, `block_height` UInt32, `block_timestamp` DateTime, `event_index` UInt32, `event_name` LowCardinality(String), `args_json` String, `ingested_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY tuple() ORDER BY (pool_id, block_height, event_index) SETTINGS index_granularity = 1024;
CREATE TABLE IF NOT EXISTS price_data.stableswap_pool_state_history (`pool_id` UInt32, `block_height` UInt32, `block_timestamp` DateTime, `asset_ids` Array(UInt32), `reserves_raw` Array(String), `amplification` UInt32, `initial_amplification` UInt32, `final_amplification` UInt32, `initial_block` UInt32, `final_block` UInt32, `fee_permill` UInt32, `total_issuance_raw` String, `peg_num` Array(String), `peg_den` Array(String), `spec_version` UInt32, `ingested_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY tuple() ORDER BY (pool_id, block_height) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.staking_activity (`block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `event_name` LowCardinality(String), `who` String, `args_json` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, event_index) SETTINGS index_granularity = 1024;
CREATE TABLE IF NOT EXISTS price_data.bond_activity (`block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `event_name` LowCardinality(String), `who` String, `args_json` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, event_index) SETTINGS index_granularity = 1024;
CREATE TABLE IF NOT EXISTS price_data.intent_orders (`intent_id` UInt128, `seq` UInt64, `owner` String, `kind` LowCardinality(String), `asset_in` UInt32, `asset_out` UInt32, `amount_in` String, `amount_out` String, `partial` UInt8, `partial_min` String, `slippage_ppm` UInt32, `budget` String, `period` UInt32, `deadline_ms` UInt64, `forward_contract` String, `block_height` UInt32, `block_timestamp` DateTime, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `args_json` String, `ingested_at` DateTime, `match_until_ms` UInt64 DEFAULT 0) ENGINE = ReplacingMergeTree(ingested_at) ORDER BY intent_id SETTINGS index_granularity = 8192;
-- A MatchFirstSwap intent (runtime 455) waits until `matchUntil` for an opposite intent
-- before it is filled from the pools; 0 for every other kind.
ALTER TABLE price_data.intent_orders ADD COLUMN IF NOT EXISTS `match_until_ms` UInt64 DEFAULT 0;
CREATE TABLE IF NOT EXISTS price_data.intent_events (`intent_id` UInt128, `event_name` LowCardinality(String), `block_height` UInt32, `block_timestamp` DateTime, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `amount_in` String, `amount_out` String, `remaining_budget` String, `queue_id` UInt128, `args_json` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, event_index) SETTINGS index_granularity = 1024;
-- The account a routed swap was made FOR. Router.Executed/RouteExecuted never carry
-- a `who`, so a swap dispatched by a block hook (Scheduler/HSM) has no signer to fall
-- back on and loses its actor entirely. Broadcast.Swapped* names the swapper, and its
-- operationStack carries the Router operation id that Router.Executed reports as
-- `eventId` -- an exact key, not an amount heuristic. A routed swap emits one Broadcast
-- row per hop, all naming the same swapper (verified: no (block, operation) key has two),
-- so replacing on the operation collapses them idempotently under replay.
-- `via_dca` is the operationStack's own DCA marker: a DCA execution is already
-- rendered (and attributed) by the DCA path, so an account-level consumer must skip
-- those or every schedule's executions would appear twice.
CREATE TABLE IF NOT EXISTS price_data.swap_actor (`block_height` UInt32, `operation_event_id` UInt64, `block_timestamp` DateTime, `swapper` String, `via_dca` UInt8, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, operation_event_id) SETTINGS index_granularity = 8192;

CREATE TABLE IF NOT EXISTS price_data.swap_activity (`block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `event_name` LowCardinality(String), `who` String, `asset_in` UInt32, `asset_out` UInt32, `amount_in` String, `amount_out` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, event_index) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.tag_activity_counts (`tag_id` String, `membership_key` String, `extrinsics` UInt64, `events` UInt64, `computed_at` DateTime) ENGINE = ReplacingMergeTree(computed_at) ORDER BY tag_id SETTINGS index_granularity = 64;
CREATE TABLE IF NOT EXISTS price_data.tag_detail_snapshots (`tag_id` String, `membership_key` String, `payload_json` String, `computed_at` DateTime) ENGINE = ReplacingMergeTree(computed_at) ORDER BY tag_id SETTINGS index_granularity = 64;
-- Synthetic block-space partition clock; see the block_height * 12 note above account_trade_volume.
CREATE TABLE IF NOT EXISTS price_data.trade_volume_by_account (`asset_id` UInt32, `block_height` UInt32, `account` String, `native_volume_buy` Decimal(38, 0) DEFAULT 0, `native_volume_sell` Decimal(38, 0) DEFAULT 0, `usd_volume_buy` Decimal(38, 12) DEFAULT 0, `usd_volume_sell` Decimal(38, 12) DEFAULT 0, `trade_count` UInt32, `counterparty` UInt8 DEFAULT 0) ENGINE = ReplacingMergeTree(block_height) PARTITION BY toYYYYMM(toDateTime(block_height * 12)) ORDER BY (asset_id, block_height, account) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.transfer_activity (`asset_id` UInt32, `block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `event_name` LowCardinality(String), `from_account` String, `to_account` String, `amount` String) ENGINE = ReplacingMergeTree PARTITION BY toYYYYMM(block_timestamp) ORDER BY (asset_id, block_height, event_index) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.transfer_activity_by_time (`block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `event_name` LowCardinality(String), `from_account` String, `to_account` String, `amount` String, `asset_id` UInt32) ENGINE = ReplacingMergeTree PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, event_index) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.vote_activity (`block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `call_address` String, `block_timestamp` DateTime, `event_name` LowCardinality(String), `args_json` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, event_index) SETTINGS index_granularity = 512;
CREATE TABLE IF NOT EXISTS price_data.xcm_event_activity (`block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `event_name` LowCardinality(String), `asset_id` UInt32, `who` String, `amount` String, `args_json` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (event_name, asset_id, block_height, event_index) SETTINGS index_granularity = 4096;
-- The sort key leads with the event and the asset, so a read of one event family over a list of
-- blocks, whatever the asset, finds its granules by this index: within an asset the blocks
-- ascend. New parts carry it; parts written before it existed need a one-time
-- `ALTER TABLE price_data.xcm_event_activity MATERIALIZE INDEX block_minmax`.
ALTER TABLE price_data.xcm_event_activity ADD INDEX IF NOT EXISTS block_minmax block_height TYPE minmax GRANULARITY 1;
-- Account-first sibling of xcm_event_activity, for the account/tag XCM feeds.
-- `who` is not in that table's sort key at all, so an account-scoped read of it
-- cannot prune: the heaviest cross-chain account's exact XCM count read 518M rows
-- / 9.79 GiB out of it. Here the account is the key prefix and (block_height,
-- event_index) is the rest, so one account's newest-first candidate slice is a
-- reverse primary-key read, and the same count reads 50M rows / 2.02 GiB.
-- args_json is deliberately absent — the account-scoped readers only ever needed
-- `who`, `asset_id` and `amount`, which the mirrored extraction below already
-- materializes, so the whole projection costs 790 MiB against the parent's
-- 1.87 GiB rather than duplicating the 794 MiB the payload column takes there.
CREATE TABLE IF NOT EXISTS price_data.xcm_event_activity_by_account (`who` String, `block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `event_name` LowCardinality(String), `asset_id` UInt32, `amount` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYear(block_timestamp) ORDER BY (who, block_height, event_index) SETTINGS index_granularity = 1024;
-- Block-first projection of the hook-context rows the inbound-XCM walk reads. That
-- walk needs a block's WHOLE contiguous run of deposit-family events below the
-- MessageQueue.Processed barrier, so it can never be account-scoped, and on
-- xcm_event_activity it names eight event families with asset_id unconstrained --
-- which leaves block_height third in that sort key and out of reach, so the read
-- scans every asset range of those families: 45.5M rows / 2.71 GiB / 754 ms across the
-- 59 chunk reads of the busiest account's exact XCM count. Here (block_height,
-- event_index) IS the key and those same 59 reads cost 13.4M rows / 964.6 MiB / 382 ms
-- for byte-identical results.
-- It holds only what that walk consumes -- the eight families of XCM_IN_WALK_EVENTS
-- in api/src/services/explorerService.ts, in hook context -- which is 15.2M of the
-- parent's 55.8M rows and 205.6 MiB against its 1.87 GiB. Hook context is load-bearing
-- rather than merely cheaper: extrinsic_index is absent here, so the walk's
-- `extrinsic_index IS NULL` is supplied by the view's filter instead of the read's.
-- Nothing else is filtered out, though. The walk stops at the first event index it
-- cannot find, so dropping a module/sovereign beneficiary or a zero amount would end
-- a run early and hide every credit behind it. MessageQueue.Processed stays out: its
-- asset_id is always 0, so a barrier read already reaches block_height through the
-- parent's (event_name, asset_id) prefix (12.3k rows for the same block set), and it
-- needs the args_json this projection does not carry.
CREATE TABLE IF NOT EXISTS price_data.xcm_inbound_walk_events (`block_height` UInt32, `event_index` UInt32, `block_timestamp` DateTime, `event_name` LowCardinality(String), `who` String, `asset_id` UInt32, `amount` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, event_index) SETTINGS index_granularity = 4096;
-- Both ends of the cross-chain journeys from before this deployment read the other chains
-- itself (crosschain_observations, 028_crosschain.sql), keyed by the message id of the hop
-- Hydration saw. Nothing writes it: a fresh deployment starts empty and finds its past
-- sends on the origin chains (src/crosschain/cli.ts --backfill). It cannot be rebuilt from
-- raw, so dropping it costs every end it holds.
-- The message id works in both directions, which an extrinsic hash does not: it is absent
-- from about half of the outbound bridge journeys. A chain is `<consensus>:<chain id>`;
-- `*_formatted` is an account as its own chain writes it (base58 for Solana), so an
-- address here needs no re-encoding; `*_protocol` is how the journey travelled at that
-- end (snowbridge / wh_portal / basejump / xcm).
CREATE TABLE IF NOT EXISTS price_data.xcm_journey_ends (`message_id` String, `from_hex` String, `origin_chain` LowCardinality(String), `origin_tx` String, `origin_protocol` LowCardinality(String), `from_formatted` String, `to_hex` String, `dest_chain` LowCardinality(String), `dest_tx` String, `dest_protocol` LowCardinality(String), `to_formatted` String, `updated_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(updated_at) ORDER BY message_id SETTINGS index_granularity = 1024;
CREATE TABLE IF NOT EXISTS price_data.xyk_farm_principal_intervals (`account_id` String, `deposit_id` String, `lp_asset_id` Int32, `principal_shares_raw` String, `valid_from_block` UInt32, `valid_from_extrinsic` Int64, `valid_from_event` UInt32, `valid_from_ts` DateTime, `valid_to_block` UInt32, `valid_to_extrinsic` Int64, `valid_to_event` UInt32, `source_event_kind` LowCardinality(String), `run_id` UInt64, `ingested_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(run_id) PARTITION BY tuple() ORDER BY (account_id, deposit_id, valid_from_block, valid_from_event) SETTINGS index_granularity = 8192;
-- Each XYK pool's LP-share supply as a step function over block height (one row per
-- block holding an observation of its share token), a progressive bucket fold of
-- xyk_lp_share_observations whose bucket is the POOL (api/src/derivations/jobs.ts,
-- runXykTotalShares). A partition is a group of 100 consecutive share-token ids and
-- is republished whole from the staging twin below, so a recomputed pool equals a
-- fresh build of it and the table never holds two versions of a row.
CREATE TABLE IF NOT EXISTS price_data.xyk_lp_total_shares_history (`lp_asset_id` Int32, `block_height` UInt32, `total_shares_raw` String, `computed_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(computed_at) PARTITION BY intDiv(lp_asset_id, 100) ORDER BY (lp_asset_id, block_height) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.xyk_pool_registry (`lp_asset_id` Int32, `pool_account` String, `asset_a` Int32, `asset_b` Int32, `created_block` UInt32, `ingested_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY tuple() ORDER BY lp_asset_id SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.xyk_pool_reserve_history (`pool_account` String, `block_height` UInt32, `block_timestamp` DateTime, `asset_a` Int32, `asset_b` Int32, `reserve_a_raw` String, `reserve_b_raw` String, `ingested_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY tuple() ORDER BY (pool_account, block_height) SETTINGS index_granularity = 8192;
-- Decoded Omnipool/XYK LP lifecycle events (MV-fed from raw_events): the eight
-- JSONExtract calls the two interval reconstructions need, done once at insert
-- time rather than over all of raw_events on every rebuild. Replacement key matches raw_events'
-- (block_height, event_index) so a replayed range collapses.
CREATE TABLE IF NOT EXISTS price_data.lp_lifecycle_events (`block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `event_name` LowCardinality(String), `collection` String, `item` String, `position_id` String, `deposit_id` String, `owner` String, `from_account` String, `to_account` String, `lp_token` Int32, `amount` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY tuple() ORDER BY (block_height, event_index) SETTINGS index_granularity = 8192;
-- Balance observations in the asset registry's sequential id range (MV-fed): a
-- static superset of the XYK pool share tokens, which the registry mints from
-- that range. Ordered as the total-shares reconstruction's window partitions and
-- sorts, so its share-token predicate prunes on the primary key and the sort is
-- already done. Replacement key mirrors raw_balance_observations' own within
-- asset_kind='substrate'.
CREATE TABLE IF NOT EXISTS price_data.xyk_lp_share_observations (`asset_id` Int32, `account_id` String, `block_height` UInt32, `observation_id` String, `total` Nullable(String), `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY tuple() ORDER BY (asset_id, account_id, block_height, observation_id) SETTINGS index_granularity = 8192;
-- Per-share-token source watermark for xyk_lp_total_shares_history's per-pool fold
-- (MV-fed: xyk_lp_share_watermarks_mv over the projection above, in
-- 003_materialized_views.sql): the newest ingest among each token's observations.
-- max() is idempotent under replay, so re-inserting a range leaves it unchanged.
CREATE TABLE IF NOT EXISTS price_data.xyk_lp_share_watermarks (`asset_id` Int32, `src_ingest` SimpleAggregateFunction(max, DateTime)) ENGINE = AggregatingMergeTree PARTITION BY tuple() ORDER BY asset_id SETTINGS index_granularity = 64;
-- Per-bucket source watermarks for account_trade_volume's progressive fold
-- (MV-fed: account_trade_volume_watermarks_mv over raw_events and
-- account_trade_volume_watermarks_v3_mv over the v3 pools' Swap logs, both in
-- 003_materialized_views.sql): per 1,800-block bucket, the newest ingest, highest
-- block, earliest and latest block time among the source rows the netting reads,
-- their registry assets, and whether the bucket holds direct v3 swaps. min(),
-- max() and groupUniqArray are idempotent under replay, so re-inserting a range leaves
-- every watermark unchanged; a dropped raw row leaves a watermark high, which
-- re-marks a bucket rather than hiding one.
CREATE TABLE IF NOT EXISTS price_data.account_trade_volume_watermarks (`bucket` UInt32, `src_ingest` SimpleAggregateFunction(max, DateTime), `src_maxb` SimpleAggregateFunction(max, UInt32), `src_min_ts` SimpleAggregateFunction(min, DateTime), `src_max_ts` SimpleAggregateFunction(max, DateTime), `assets` SimpleAggregateFunction(groupUniqArrayArray, Array(UInt32)), `v3` SimpleAggregateFunction(max, UInt8)) ENGINE = AggregatingMergeTree PARTITION BY tuple() ORDER BY bucket SETTINGS index_granularity = 64;
-- Staging twins for the derivations service's atomic publications
-- (api/src/derivations/jobs.ts). Each is a byte-identical copy of its live
-- table's DDL: the job writes a complete recompute, or one partition's kept and
-- recomputed rows, into the twin and either EXCHANGEs the two tables or
-- REPLACEs that partition, so both sides must share
-- engine, ORDER BY and PARTITION BY or the swap would publish the wrong shape.
-- They are declared here rather than created on demand from the job because
-- clickhouse/schema is the only place a table is defined; when a parent's DDL
-- changes, its twin must be regenerated alongside it.
-- Synthetic block-space partition clock; see the block_height * 12 note above account_trade_volume.
CREATE TABLE IF NOT EXISTS price_data.account_trade_volume_staging (`account` String, `block_height` UInt32, `trade_key` UInt64, `volume_usd` Decimal(38, 12) DEFAULT 0, `net_in_usd` Decimal(38, 12) DEFAULT 0, `net_out_usd` Decimal(38, 12) DEFAULT 0, `trade_count` UInt32 DEFAULT 1, `registry_fp` UInt64 DEFAULT 0, `computed_at` DateTime DEFAULT now(), PROJECTION computed_by_bucket (SELECT intDiv(block_height, 1800) AS bucket, count() AS n, max(computed_at) AS der_computed, min(registry_fp) AS fp_min, max(registry_fp) AS fp_max GROUP BY bucket), PROJECTION by_account (SELECT account, sum(volume_usd) GROUP BY account)) ENGINE = ReplacingMergeTree(computed_at) PARTITION BY toYYYYMM(toDateTime(block_height * 12)) ORDER BY (account, block_height, trade_key) SETTINGS index_granularity = 8192, deduplicate_merge_projection_mode = 'rebuild';

-- For an existing database (a fresh one has it from the CREATEs). The live table first:
-- REPLACE PARTITION refuses a twin holding a projection its target lacks, and accepts the
-- reverse. The parts already there get it from PROJECTION_UPGRADES (api/src/db/schemaBootstrap.ts).
ALTER TABLE price_data.account_trade_volume ADD PROJECTION IF NOT EXISTS by_account (SELECT account, sum(volume_usd) GROUP BY account);
ALTER TABLE price_data.account_trade_volume_staging ADD PROJECTION IF NOT EXISTS by_account (SELECT account, sum(volume_usd) GROUP BY account);
CREATE TABLE IF NOT EXISTS price_data.omnipool_position_owner_intervals_staging (`account_id` String, `position_id` String, `ownership_kind` Enum8('bare' = 1, 'farmed' = 2), `deposit_id` String, `valid_from_block` UInt32, `valid_from_extrinsic` Int64, `valid_from_event` UInt32, `valid_from_ts` DateTime, `valid_to_block` UInt32, `valid_to_extrinsic` Int64, `valid_to_event` UInt32, `source_event_kind` LowCardinality(String), `run_id` UInt64, `ingested_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(run_id) PARTITION BY tuple() ORDER BY (account_id, position_id, valid_from_block, valid_from_event) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.xyk_farm_principal_intervals_staging (`account_id` String, `deposit_id` String, `lp_asset_id` Int32, `principal_shares_raw` String, `valid_from_block` UInt32, `valid_from_extrinsic` Int64, `valid_from_event` UInt32, `valid_from_ts` DateTime, `valid_to_block` UInt32, `valid_to_extrinsic` Int64, `valid_to_event` UInt32, `source_event_kind` LowCardinality(String), `run_id` UInt64, `ingested_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(run_id) PARTITION BY tuple() ORDER BY (account_id, deposit_id, valid_from_block, valid_from_event) SETTINGS index_granularity = 8192;
CREATE TABLE IF NOT EXISTS price_data.xyk_lp_total_shares_history_staging (`lp_asset_id` Int32, `block_height` UInt32, `total_shares_raw` String, `computed_at` DateTime DEFAULT now()) ENGINE = ReplacingMergeTree(computed_at) PARTITION BY intDiv(lp_asset_id, 100) ORDER BY (lp_asset_id, block_height) SETTINGS index_granularity = 8192;
-- The exact tuple the dust-cleanup pair is matched on (MV-fed from raw_events),
-- pre-extracted so no reader touches args_json for it. `event_name` is only a set(200)
-- skip index, so a Tokens.DustLost predicate prunes no granules and the ~9 KiB average
-- args_json was decompressed for every row scanned: the busiest account's exact transfer
-- count read 241M rows / 36.96 GiB / 2.2 s to reach 114k dust events, and this query
-- family was 56.7% of all bytes the instance read.
-- PARTITION BY tuple(): 114k rows spread over ~55 monthly partitions would be
-- near-empty parts whose merge overhead exceeds any pruning benefit, and both this
-- table and liquidation_extrinsics are only ever read whole (precedent:
-- governance_vote_calls).
CREATE TABLE IF NOT EXISTS price_data.dust_lost_events (`block_height` UInt32, `event_index` UInt32, `who` String, `asset_id` UInt32, `amount` String, `block_timestamp` DateTime, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY tuple() ORDER BY (block_height, event_index) SETTINGS index_granularity = 8192;
-- The (block, extrinsic) pairs a liquidation was dispatched in (MV-fed from raw_events),
-- so the trade count and the trade row builders stop scanning raw_events for the same
-- skip-indexed event name — 17.2M rows unbounded for 8k extrinsics. One extrinsic can
-- emit several Liquidation.Liquidated events, and the replacement key collapses them to
-- the pair set both readers actually want (8,020 events, 8,015 pairs).
-- PARTITION BY tuple() for the reason given above.
CREATE TABLE IF NOT EXISTS price_data.liquidation_extrinsics (`block_height` UInt32, `extrinsic_index` UInt32, `block_timestamp` DateTime, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY tuple() ORDER BY (block_height, extrinsic_index) SETTINGS index_granularity = 8192;
-- The EVM money-market LiquidationCall legs the liquidation-volume reads value, decoded
-- once at insert time. Unrelated to liquidation_extrinsics above, which is the substrate
-- Liquidation.Liquidated extrinsic set used to suppress a liquidation's internal swap.
-- raw_money_market_events is ordered (block_height, event_index, event_name), so an
-- event_name predicate sits on the third key column behind no prefix and prunes nothing:
-- every read scanned all 10.70M rows and decompressed the ZSTD(6) decoded_args_json along
-- the way (688 MiB account-scoped, 1.03 GiB unfiltered) to reach 8,842 matching rows, for
-- 1.08 TiB and 3,285 CPU-seconds across one day's 8,104 executions.
-- ORDER BY is account-first because every one of those 8,104 executions was account-scoped
-- (the account page and the two tag sites); account_id is functionally determined by the
-- event identity, so appending (block_height, event_index) makes the key unique per source
-- row and therefore a sound replacement key. The unfiltered accounts-directory sort reads
-- the whole table, which is nine granules.
-- index_granularity = 1024 so the account prefix can actually prune at this row count
-- (precedent: governance_vote_calls); PARTITION BY tuple() because 8,842 rows over the ~20
-- monthly partitions they span would be near-empty parts and neither read is time-bounded
-- (precedent: dust_lost_events, liquidation_extrinsics).
-- The configured-market and known-asset filters are deliberately NOT applied here:
-- MM_MARKETS is runtime-extensible through EXPLORER_MM_MARKETS and the asset registry is
-- runtime state, while the schema is static, so both stay read-time filters over the
-- pool_address/asset_address columns this table carries (as for money_market_latest_positions).
CREATE TABLE IF NOT EXISTS price_data.money_market_liquidation_calls (`account_id` String, `block_height` UInt32, `event_index` UInt32, `block_timestamp` DateTime, `pool_address` String, `asset_address` String, `liquidated_collateral_amount` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY tuple() ORDER BY (account_id, block_height, event_index) SETTINGS index_granularity = 1024;
-- Every referendum lifecycle event either governance pallet emitted, keyed by the
-- referendum it names (MV-fed from raw_events). The referendum detail page, the referenda
-- directory and the title fetcher's inventory all selected these rows with
-- `event_name LIKE 'Referenda.%'` / `'Democracy.%'` over the whole of raw_events. A LIKE
-- cannot use the set(200) skip index on event_name the way an IN list can, so every one of
-- those reads scanned the table end to end and decompressed the ZSTD(6) args_json of all
-- 36M+ rows to evaluate JSONExtractInt(args_json,'index') — 1.38 TiB and 324 CPU-seconds
-- across three days' 4,164 detail-page reads alone, plus 357 GiB for the inventory.
-- ORDER BY is referendum-first because a detail page names exactly one (pallet, ref_index),
-- which makes it a point lookup; the directory and the inventory group by that same prefix
-- and read the whole table, which is three granules. ref_index is functionally determined
-- by the event, so appending (block_height, event_index) — the event identity in raw_events
-- — makes the key unique per source row and therefore a sound replacement key.
-- index_granularity = 1024 so the referendum prefix can prune at this row count (precedent:
-- governance_vote_calls); PARTITION BY tuple() because 2,646 rows over the ~55 monthly
-- partitions they span would be near-empty parts and no read is time-bounded (precedent:
-- dust_lost_events, liquidation_extrinsics, money_market_liquidation_calls).
-- args_json is carried rather than decoded because its consumers are open-ended: the page
-- reads `tally` (ayes/nays/support) off whichever event last published one, `track` and
-- `proposal.hash` off Referenda.Submitted, and the whole 2,646-row payload is 361 KiB.
CREATE TABLE IF NOT EXISTS price_data.referendum_lifecycle_events (`pallet` LowCardinality(String), `ref_index` UInt32, `block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `event_name` LowCardinality(String), `args_json` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY tuple() ORDER BY (pallet, ref_index, block_height, event_index) SETTINGS index_granularity = 1024;

-- Scheduler tasks that ran under a NAME, keyed by that name. The referendum pages read it
-- for the OpenGov enactment: pallet_referenda schedules an approved referendum's call with
-- schedule_named under blake2_256(SCALE(("assembly", "enactment", index))), so the index is
-- recoverable in one direction only — the reader hashes and looks the id up here, which no
-- materialized view over raw_events could do in reverse (see referendumEnactmentTaskId).
-- Keyed task-first for that point lookup; (block_height, event_index) completes it into the
-- raw_events event identity, so the key is unique per source row and a sound replacement key.
-- Only Scheduler.Dispatched and Scheduler.CallUnavailable name their task, and only 545 of
-- the 218,470 such events carry an id at all (the other 217,925 dispatches are anonymous
-- agenda entries), so PARTITION BY tuple() and index_granularity = 1024 for the same reasons
-- as referendum_lifecycle_events above: no read is time-bounded and the whole table is three
-- granules. args_json is carried undecoded because the outcome shape is open-ended — Ok, a
-- Module error, or no result field at all on CallUnavailable.
CREATE TABLE IF NOT EXISTS price_data.scheduler_named_dispatches (`task_id` String, `block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `event_name` LowCardinality(String), `args_json` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY tuple() ORDER BY (task_id, block_height, event_index) SETTINGS index_granularity = 1024;

-- The oracle surface's delivery logs (/oracles, api/src/services/oracleService.ts): every
-- DIA OracleUpdate, Chainlink-style PriceUpdated, DIA UpdaterAddressChange and AaveOracle
-- AssetSourceUpdated log, by topic0 and from any contract, undecoded (the service decodes
-- topics/data; oracleDecode.ts). In raw_evm_logs these ~185k rows lie in nearly every granule
-- of a 38M-row table, so reading their `data` there cost ~9 GiB; here the whole history is a
-- few tens of MiB. Keyed block-first because both readers are block ranges: the history in
-- windows and the tail above a settled floor. (block_height, event_index) is the raw_evm_logs
-- row identity, so a replayed range replaces rather than adds. Fed by oracle_feed_logs_mv.
CREATE TABLE IF NOT EXISTS price_data.oracle_feed_logs (`contract_address` String, `block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `topic0` LowCardinality(String), `topics` Array(String), `data` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY tuple() ORDER BY (block_height, event_index) SETTINGS index_granularity = 8192;

-- EmaOracle.OracleUpdated, one row per (source, pair, block): the explorer's EMA oracle
-- view (/oracles, oracleService.ts). The event lands in almost every block, so a raw_events
-- read of it reads every block's args. The pair is normalised to two ids (the decoder hands
-- a pair of byte-sized ids over as a hex string, "0x050f", any other as an array), and the
-- Short and Day ratios (raw asset_a per raw asset_b) are kept as Float64 for charts, for all
-- history. The exact n/d of every period (`updates`, the event's own JSON) is what the page
-- shows as a value; it is kept 40 days (column TTL) — the page states exact values only for
-- the window it lists, and over all history it would be 86% of the table. Keyed pair-first:
-- every reader asks about a pair, or about every pair over a time window, and a pair's
-- rows are a sliver of each part, so granules are 1024 rows (8192 read ~10x the pair). The
-- tail and the window probes ask for a block range across every pair, which the 4th key
-- column cannot prune; a minmax index on block_height does (granules are block-ordered within
-- a pair). Fed by
-- ema_oracle_updates_mv; the key holds the raw_events identity, so a replay replaces.
CREATE TABLE IF NOT EXISTS price_data.ema_oracle_updates (`source` LowCardinality(String), `asset_a` UInt32, `asset_b` UInt32, `block_height` UInt32, `event_index` UInt32, `block_timestamp` DateTime, `short_ratio` Float64, `day_ratio` Float64, `updates` String CODEC(ZSTD(6)) TTL block_timestamp + toIntervalDay(40), `ingested_at` DateTime, INDEX idx_ema_block block_height TYPE minmax GRANULARITY 1) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (source, asset_a, asset_b, block_height, event_index) SETTINGS index_granularity = 1024;

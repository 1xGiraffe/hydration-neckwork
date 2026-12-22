-- The destination of each PolkadotXcm call made INSIDE another call: a batch, a proxy, a
-- multisig, an EVM dispatch. xcm_call_destinations (013) reads raw_extrinsics, which
-- names only the outermost call, so a transfer a wallet batched with a fee-currency
-- change had no destination on record; when the executor dispatched it, no event names
-- one either. raw_calls holds every nested call with its own args.
--
-- Same slices as 013, decoded by the same function; one row per call, so a reader can
-- tell an extrinsic with one send from one with several. Read by block only for
-- extrinsics 013 does not hold.
CREATE TABLE IF NOT EXISTS price_data.xcm_nested_call_destinations (
  `block_height` UInt32,
  `extrinsic_index` UInt32,
  `call_address` String,
  `block_timestamp` DateTime,
  `call_name` LowCardinality(String),
  `dest_json` String,
  `beneficiary_json` String,
  `custom_xcm_on_dest_json` String,
  `message_json` String,
  `ingested_at` DateTime
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(block_timestamp)
ORDER BY (block_height, extrinsic_index, call_address)
SETTINGS index_granularity = 1024;

CREATE MATERIALIZED VIEW IF NOT EXISTS price_data.xcm_nested_call_destinations_mv TO price_data.xcm_nested_call_destinations AS SELECT block_height, assumeNotNull(extrinsic_index) AS extrinsic_index, call_address, block_timestamp, call_name, JSONExtractRaw(args_json, 'dest') AS dest_json, JSONExtractRaw(args_json, 'beneficiary') AS beneficiary_json, JSONExtractRaw(args_json, 'customXcmOnDest') AS custom_xcm_on_dest_json, JSONExtractRaw(args_json, 'message') AS message_json, ingested_at FROM price_data.raw_calls WHERE raw_calls.call_address != 'root' AND startsWith(raw_calls.call_name, 'PolkadotXcm.') AND raw_calls.extrinsic_index IS NOT NULL AND ifNull(raw_calls.success, 1) = 1 AND (JSONHas(raw_calls.args_json, 'dest') OR raw_calls.call_name = 'PolkadotXcm.execute');

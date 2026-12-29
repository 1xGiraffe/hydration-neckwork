-- Where governance points the runtime's fee streams (Parameters.FeeReceiverSet). A stream
-- without a receiver pays the runtime's own account: the treasury for transaction fees, the
-- ICE fee account for the matched-volume fee. One row per change; `receiver` is '' where the
-- change restored the runtime's own account. A handful of rows over the chain's whole life,
-- which every fee read asks for by block (api/src/services/feeReceivers.ts), so they are
-- kept beside raw_events rather than searched in it.
CREATE TABLE IF NOT EXISTS price_data.fee_receiver_changes (`block_height` UInt32, `event_index` UInt32, `block_timestamp` DateTime, `stream` LowCardinality(String), `receiver` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) ORDER BY (block_height, event_index) SETTINGS index_granularity = 1024;
CREATE MATERIALIZED VIEW IF NOT EXISTS price_data.fee_receiver_changes_mv TO price_data.fee_receiver_changes (`block_height` UInt32, `event_index` UInt32, `block_timestamp` DateTime, `stream` LowCardinality(String), `receiver` String, `ingested_at` DateTime) AS SELECT block_height, event_index, block_timestamp, JSONExtractString(args_json, 'stream', '__kind') AS stream, lower(JSONExtractString(args_json, 'receiver')) AS receiver, ingested_at FROM price_data.raw_events_active WHERE raw_events_active.event_name = 'Parameters.FeeReceiverSet';

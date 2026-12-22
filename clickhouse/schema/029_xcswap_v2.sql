-- Cross-chain swaps out of Hydration, second generation: ICE intents that settle on
-- another chain.
--
-- The caller submits an ordinary ICE intent (sell X for WETH) whose `onResolved`
-- callback names the order contract and carries the terms of the far leg. Once a
-- solution fills the intent, LazyExecutor runs the callback, and the contract
--
--   1. pulls the WETH, trims it to 8 decimals and sends it over Wormhole NTT to the
--      order receiver on Ethereum,
--   2. publishes the order itself (deposit address, terms) as a second Wormhole message,
--   3. emits the two logs below.
--
-- The first generation (011_xcswap.sql) sold through the Router in the caller's own
-- extrinsic and never named the destination on chain. Here the terms do: which asset,
-- which recipient, where a refund goes and until when. A DCA intent places one order per
-- trade, all under one `auth_path` — the caller's one trade, delivered in parts.
--
-- Shapes pinned against the live deployment (blocks 17,187,994–18,140,804, 80 orders).
-- No ABI is registered for the contract, so topics and data are read positionally, as in
-- 011:
--
--   order   topic0 0xcb3187501e56c1eb798fb813beed29615f71cddbecd6bbd244a6f4be4c5bd3da
--           topics[2]=auth_path topics[3]=order sequence topics[4]=caller
--           data: deposit address, WETH forwarded, limit, Wormhole message sequence,
--                 offset of terms, then `terms` as ABI bytes
--   fill    topic0 0xe8fa9039f2281a5532e794c74cfd748dfd50199c9e6e7e86abdfbd79806c621e
--           topics[2]=order sequence topics[3]=ICE intent id
--           data: the sold asset's ERC-20 address, amount sold
--
-- An order whose WETH was the caller's own has no fill log: nothing was sold for it.
--
-- `order_sequence` is the contract's own count, what the Ethereum receiver matches the
-- settlement on; `message_sequence` numbers the order's Wormhole message
-- (`73/<contract>/<message_sequence>`). `terms` is '0x' and the bytes its length word
-- counts, decoded in api/src/services/xcswapTerms.ts. The history of an upgrading database
-- comes from the DATA_UPGRADES entries whose SELECT/WHERE are these views' verbatim.

CREATE TABLE IF NOT EXISTS price_data.xcswap_intent_orders (`block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `order_sequence` UInt64, `auth_path` String, `caller` String, `caller_account_id` String, `deposit_address` String, `eth_out` String, `message_sequence` UInt64, `terms` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, event_index) SETTINGS index_granularity = 64;
CREATE MATERIALIZED VIEW IF NOT EXISTS price_data.xcswap_intent_orders_mv TO price_data.xcswap_intent_orders (`block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `order_sequence` UInt64, `auth_path` String, `caller` String, `caller_account_id` String, `deposit_address` String, `eth_out` String, `message_sequence` UInt64, `terms` String, `ingested_at` DateTime) AS SELECT block_height, event_index, extrinsic_index, block_timestamp, toUInt64(reinterpretAsUInt256(reverse(unhex(substring(topics[3], 3, 64))))) AS order_sequence, lower(topics[2]) AS auth_path, lower(concat('0x', substring(topics[4], 27))) AS caller, lower(concat('0x45544800', substring(topics[4], 27), '0000000000000000')) AS caller_account_id, lower(concat('0x', substring(data, 3 + 24, 40))) AS deposit_address, toString(reinterpretAsUInt256(reverse(unhex(substring(data, 3 + 64, 64))))) AS eth_out, toUInt64(reinterpretAsUInt256(reverse(unhex(substring(data, 3 + (64 * 3), 64))))) AS message_sequence, lower(concat('0x', substring(data, 3 + (64 * 6), 2 * toUInt32(reinterpretAsUInt256(reverse(unhex(substring(data, 3 + (64 * 5), 64)))))))) AS terms, ingested_at FROM price_data.raw_evm_logs WHERE raw_evm_logs.topic0 = '0xcb3187501e56c1eb798fb813beed29615f71cddbecd6bbd244a6f4be4c5bd3da' AND lower(raw_evm_logs.contract_address) = '0x2c967d7e00a18c1c926fd77de733a27c3fdb3f2b' AND length(topics) = 4 AND length(data) >= 2 + (64 * 6);

-- The fill that paid for an order: `intent_id` is the ICE intent (intent_orders names its assets).
CREATE TABLE IF NOT EXISTS price_data.xcswap_intent_fills (`block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `order_sequence` UInt64, `intent_id` UInt128, `amount_in` String, `ingested_at` DateTime) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(block_timestamp) ORDER BY (block_height, event_index) SETTINGS index_granularity = 64;
CREATE MATERIALIZED VIEW IF NOT EXISTS price_data.xcswap_intent_fills_mv TO price_data.xcswap_intent_fills (`block_height` UInt32, `event_index` UInt32, `extrinsic_index` Nullable(UInt32), `block_timestamp` DateTime, `order_sequence` UInt64, `intent_id` UInt128, `amount_in` String, `ingested_at` DateTime) AS SELECT block_height, event_index, extrinsic_index, block_timestamp, toUInt64(reinterpretAsUInt256(reverse(unhex(substring(topics[2], 3, 64))))) AS order_sequence, reinterpretAsUInt128(reverse(unhex(substring(topics[3], 3 + 32, 32)))) AS intent_id, toString(reinterpretAsUInt256(reverse(unhex(substring(data, 3 + 64, 64))))) AS amount_in, ingested_at FROM price_data.raw_evm_logs WHERE raw_evm_logs.topic0 = '0xe8fa9039f2281a5532e794c74cfd748dfd50199c9e6e7e86abdfbd79806c621e' AND lower(raw_evm_logs.contract_address) = '0x2c967d7e00a18c1c926fd77de733a27c3fdb3f2b' AND length(topics) = 3 AND length(data) >= 2 + (64 * 2);

-- Cross-chain journeys as our own readers saw them (src/crosschain).
--
-- A journey is one transfer between Hydration and another chain. Its id is the
-- identity both ends already share, so nothing here is matched by amount or time:
--
--   * XCM and Snowbridge — the message topic (0x + 64 hex). The sending chain's
--     message, every hop that forwards it and Hydration's MessageQueue.Processed all
--     carry it, and a Snowbridge gateway log on Ethereum names the same value.
--   * Wormhole — the VAA id `chain/emitter/sequence`, as wormhole_ntt_logs has it.
--
-- One row is one immutable fact about a journey (sent, forwarded, signed by one
-- guardian, attested, received), keyed by what it is about. A journey's state is a pure
-- fold of its facts (api/src/services/crosschainJourneys.ts), so a replayed, repeated
-- or out-of-order read of any chain converges on the same answer. `version` orders two
-- readings of ONE fact: a finalized reading always outranks an unfinalized one, and
-- among equals the later read wins.
--
-- This is not derivable from Hydration's raw data: it is raw data of OTHER chains,
-- which is why the service writes it rather than a materialized view.
CREATE TABLE IF NOT EXISTS price_data.crosschain_observations
(
    `journey_id` String,
    -- 'sent' | 'forwarded' | 'signature' | 'vaa' | 'received'
    `stage` LowCardinality(String),
    -- Where it happened, as <consensus>:<chain id>: 'polkadot:1000', 'ethereum:8453', 'solana:101'.
    `chain` LowCardinality(String),
    -- Separates several facts of one stage on one chain: a guardian's address, or the
    -- second-hand reader ('relay', 'wormholescan') that saw what the chain's own did not.
    `sub` String,
    -- 'xcm' | 'snowbridge' | 'wormhole' | 'basejump'
    `protocol` LowCardinality(String),
    `origin_chain` LowCardinality(String),
    `dest_chain` LowCardinality(String),
    `block_height` UInt64,
    `block_hash` String,
    `block_time` DateTime64(3, 'UTC'),
    `event_index` UInt32,
    -- The chain's own transaction id, in that chain's notation ('' when it has none).
    `tx_hash` String,
    `sender` String,
    `recipient` String,
    -- JSON array of {id, amount, decimals?}: id is a canonical XCM location as the
    -- destination names it, or 'ntt:<manager>' (src/crosschain/location.ts).
    `assets` String CODEC(ZSTD(3)),
    -- 1 = succeeded, 0 = the chain says it failed. Meaningful on 'received' only.
    `ok` UInt8,
    -- JSON object of stage-specific facts (nonce, signers, linked message id).
    `detail` String CODEC(ZSTD(3)),
    `finalized` UInt8,
    -- 1 = seen on a head that was later abandoned and not included again.
    `dropped` UInt8,
    `version` UInt64,
    `observed_at` DateTime64(3, 'UTC')
)
ENGINE = ReplacingMergeTree(version)
ORDER BY (journey_id, stage, chain, sub)
SETTINGS index_granularity = 512;

-- The same facts by time: what the in-flight snapshot and the watcher's own restart
-- read. History belongs to the table above, so this one forgets.
CREATE TABLE IF NOT EXISTS price_data.crosschain_observations_recent
(
    `journey_id` String,
    `stage` LowCardinality(String),
    `chain` LowCardinality(String),
    `sub` String,
    `block_time` DateTime64(3, 'UTC'),
    `version` UInt64
)
ENGINE = ReplacingMergeTree(version)
PARTITION BY toYYYYMM(block_time)
ORDER BY (block_time, journey_id, stage, chain, sub)
TTL toDateTime(block_time) + INTERVAL 45 DAY
SETTINGS index_granularity = 1024;

CREATE MATERIALIZED VIEW IF NOT EXISTS price_data.crosschain_observations_recent_mv
TO price_data.crosschain_observations_recent
(
    `journey_id` String, `stage` LowCardinality(String), `chain` LowCardinality(String),
    `sub` String, `block_time` DateTime64(3, 'UTC'), `version` UInt64
)
AS SELECT journey_id, stage, chain, sub, block_time, version
FROM price_data.crosschain_observations
WHERE stage != 'signature' AND block_time > now64(3) - INTERVAL 45 DAY;

-- How far each reader has read its chain's FINALIZED blocks; a restart resumes there.
CREATE TABLE IF NOT EXISTS price_data.crosschain_cursors
(
    `reader` String,
    `height` UInt64,
    `head` UInt64,
    `head_time` DateTime64(3, 'UTC'),
    `error` String,
    `updated_at` DateTime64(3, 'UTC')
)
ENGINE = ReplacingMergeTree(updated_at)
ORDER BY reader;

-- The Wormhole guardians by set, so a signature reads as who signed, not as an address.
CREATE TABLE IF NOT EXISTS price_data.wormhole_guardians
(
    `set_index` UInt32,
    `guardian_index` UInt8,
    `address` String,
    `name` String,
    `updated_at` DateTime64(3, 'UTC')
)
ENGINE = ReplacingMergeTree(updated_at)
ORDER BY (set_index, guardian_index);

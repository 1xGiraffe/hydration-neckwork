-- Whom each local token-transfer call names as its receiver, batched, proxied and
-- dispatched calls included. A transfer into the treasury pot is a donation only when its
-- extrinsic makes a transfer call naming the pot (transferCallDispatchSql in
-- api/src/services/explorerService.ts); every other one is a fee or a deposit. The answer
-- is in the call's args, and raw_calls keeps those in its widest column (about 10 KB a
-- row on average), so asking it for the blocks of a long history decodes most of the
-- table to find a handful of calls.
--
-- One row per receiver and extrinsic, receiver first: the reader asks for one receiver's
-- extrinsics, and a batch paying it several times is one answer. `xi` is raw_calls' own
-- sort-key spelling of the extrinsic, 4294967295 for a call outside any. `dest` is the
-- text the args hold: the AccountId hex of a local account.
CREATE TABLE IF NOT EXISTS price_data.transfer_call_dests (
  `dest` String,
  `block_height` UInt32,
  `xi` UInt32,
  `ingested_at` DateTime
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (dest, block_height, xi)
SETTINGS index_granularity = 1024;

CREATE MATERIALIZED VIEW IF NOT EXISTS price_data.transfer_call_dests_mv TO price_data.transfer_call_dests AS SELECT JSONExtractString(args_json, 'dest') AS dest, block_height, ifNull(extrinsic_index, 4294967295) AS xi, ingested_at FROM price_data.raw_calls WHERE raw_calls.call_name IN ('Balances.transfer', 'Balances.transfer_keep_alive', 'Balances.transfer_all', 'Balances.transfer_allow_death', 'Tokens.transfer', 'Tokens.transfer_all', 'Tokens.transfer_keep_alive', 'Currencies.transfer', 'Currencies.transfer_native_currency');

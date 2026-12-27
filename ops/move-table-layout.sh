#!/usr/bin/env bash
# Give an existing database's delta tables the partitions and granules the schema files
# declare, while everything keeps reading and inserting:
#
#   erc20_transfer_deltas             by quarter instead of month, 1,024 rows a granule
#   atoken_scaled_deltas_by_contract  by a million blocks instead of not at all
#
# A fresh database needs none of this, and an unmoved table gives the same rows, slower.
#
# For each table, one after the other:
#   1. A twin, <table>_moving, in the other layout, and <table>_moving_mv, the table's own
#      view with only the target changed: from here every raw insert reaches both.
#   2. Inserts that began before that view did are waited for.
#   3. The rows the twin lacks are copied, a million blocks at a time, and its parts merged.
#   4. In one session: both hold the same rows up to the table's newest block, then EXCHANGE.
#      A difference refuses the exchange and goes back to 3.
#   5. An insert that looked its targets up across the exchange, or one that names the table
#      (the ERC-20 catch-up, erc20WalletService.ts), can leave its rows in the twin alone.
#      Once those have ended, every row of the twin is in the table, or is copied there.
#
# Nothing is dropped and nothing is stopped. Interrupted anywhere, the table is whole and the
# next run carries on from what it finds. --undo is the same move back: it needs the twin, so
# drop that, and first its view, only when the new layout stays.
#
# Never beside a deploy (flock -n on $DEPLOY_LOCK, the lock ops/deploy-api.sh takes); not
# beside a range backfill or another heavy job either.
#
# Usage: ops/move-table-layout.sh [--undo] [table ...]   (default: both tables)
set -euo pipefail

cd "$(dirname "$0")/.."

SCHEMA=clickhouse/schema/001_tables.sql
CHUNK=1000000
ROUNDS=5
DEPLOY_LOCK=${DEPLOY_LOCK:-/tmp/hydration-neckwork-deploy-api.lock}
POLL_S=${POLL_S:-2}

UNDO=0
if [[ "${1:-}" == --undo ]]; then UNDO=1; shift; fi
TABLES=("$@")
(( $# )) || TABLES=(erc20_transfer_deltas atoken_scaled_deltas_by_contract)
for t in "${TABLES[@]}"; do
  [[ "$t" == erc20_transfer_deltas || "$t" == atoken_scaled_deltas_by_contract ]] \
    || { echo "usage: $0 [--undo] [erc20_transfer_deltas] [atoken_scaled_deltas_by_contract]" >&2; exit 2; }
done

log() { printf '[move-table-layout %s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }
fail() { log "FAIL: $*"; exit 1; }

exec 9>"$DEPLOY_LOCK"
flock -n 9 || fail "a deploy or another move holds $DEPLOY_LOCK"

# Runs statements, stopping at the first that fails. Few threads and bounded memory: this
# works beside live ingestion.
sql() {
  docker compose exec -T clickhouse clickhouse-client --database=price_data --multiquery \
    --log_comment=move-table-layout --max_threads=2 --max_insert_threads=1 --max_memory_usage=4000000000 \
    --do_not_merge_across_partitions_select_final=1 --optimize_skip_merged_partitions=1 --format=TSVRaw 9>&- <<<"$1"
}
exists() { [[ "$(sql "EXISTS TABLE price_data.$1")" == 1 ]]; }
partition_key() { sql "SELECT partition_key FROM system.tables WHERE database = 'price_data' AND name = '$1'"; }

# Waits until no statement matches, of those running when it is called.
wait_for_running() {
  local since left
  since=$(sql "SELECT toUnixTimestamp64Milli(now64(3))")
  while left=$(sql "SELECT count() FROM system.processes WHERE query_id != queryID() AND toUnixTimestamp64Milli(now64(3)) - elapsed * 1000 <= $since AND ($1)"); [[ "$left" != 0 ]]; do
    log "waiting for $left running statement(s)"; sleep "$POLL_S"
  done
}
RAW_LOG_INSERTS="query_kind IN ('Insert', 'AsyncInsertFlush') AND position(query, 'raw_evm_logs') > 0"

newest_block() { sql "SELECT max(block_height) FROM price_data.$1"; }

# The chunks in which two tables differ up to a block.
differing() {
  local marks="SELECT intDiv(block_height, $CHUNK) AS chunk, count() AS n, groupBitXor(cityHash64(*)) AS mark"
  echo "SELECT chunk FROM ($marks FROM price_data.$1 FINAL WHERE block_height <= $3 GROUP BY chunk
    UNION ALL $marks FROM price_data.$2 FINAL WHERE block_height <= $3 GROUP BY chunk)
    GROUP BY chunk HAVING count() != 2 OR uniqExact(n, mark) != 1 ORDER BY chunk"
}
# The rows of one chunk of a table that another one lacks.
lacking() {
  echo "FROM price_data.$1 FINAL WHERE intDiv(block_height, $CHUNK) = $3
    AND cityHash64(*) NOT IN (SELECT cityHash64(*) FROM price_data.$2 WHERE intDiv(block_height, $CHUNK) = $3)"
}
copy_lacking() { # from to chunks
  local chunk
  for chunk in $3; do
    log "$2: copying the rows it lacks from block $((chunk * CHUNK)) on"
    sql "INSERT INTO price_data.$2 SELECT * $(lacking "$1" "$2" "$chunk")"
  done
}

move() {
  local t=$1 twin=$1_moving view=$1_moving_mv
  local create declared before after moved=0 head same round block chunks chunk rows

  create=$(grep "^CREATE TABLE IF NOT EXISTS price_data\.$t (" "$SCHEMA") || fail "$SCHEMA does not declare $t"
  declared=$(sed -E 's/.* PARTITION BY (.*) ORDER BY .*/\1/' <<<"$create")
  exists "$t" || fail "there is no $t"
  before=$(partition_key "$t")
  [[ "$before" != "$declared" ]] || moved=1

  if (( moved == UNDO )); then
    # ── 1. the twin and its view ─────────────────────────────────────────────
    if ! exists "$twin"; then
      (( ! UNDO )) || fail "$twin is gone, so there is nothing to go back to"
      log "$t: creating $twin, partitioned by $declared"
      sql "${create/"price_data.$t ("/"price_data.$twin ("}"
    fi
    same=$([[ "$(partition_key "$twin")" == "$declared" ]] && echo 1 || echo 0)
    (( same != UNDO )) || fail "$twin does not have the layout asked for"
    if ! exists "$view"; then
      create=$(sql "SELECT create_table_query FROM system.tables WHERE database = 'price_data' AND name = '${t}_mv'")
      head="CREATE MATERIALIZED VIEW price_data.${t}_mv TO price_data.$t ("
      [[ "$create" == "$head"* ]] || fail "${t}_mv is not a view that fills $t"
      log "$t: creating $view"
      sql "CREATE MATERIALIZED VIEW price_data.$view TO price_data.$twin (${create#"$head"}"
    fi
    same=$(sql "SELECT count() = 2 AND uniqExact(as_select) = 1 FROM system.tables WHERE database = 'price_data' AND name IN ('${t}_mv', '$view')")
    [[ "$same" == 1 ]] || fail "$view does not select what ${t}_mv does; drop $view and run this again"

    # ── 2. to 4. fill, prove, exchange ───────────────────────────────────────
    wait_for_running "$RAW_LOG_INSERTS"
    for (( round = 1; ; round++ )); do
      block=$(newest_block "$t")
      chunks=$(sql "$(differing "$t" "$twin" "$block")")
      if [[ -z "$chunks" ]]; then
        if sql "SELECT throwIf(count() > 0, 'the tables differ') FROM ($(differing "$t" "$twin" "$block")) FORMAT Null;
          EXCHANGE TABLES price_data.$t AND price_data.$twin;"; then break; fi
        # A client that lost its answer may have exchanged them all the same.
        after=$(partition_key "$t")
        [[ "$after" == "$before" ]] || break
      fi
      (( round <= ROUNDS )) || fail "$t and $twin still differ up to block $block (chunks: ${chunks//$'\n'/ }); nothing was exchanged"
      [[ -n "$chunks" ]] || continue
      copy_lacking "$t" "$twin" "$chunks"
      sql "OPTIMIZE TABLE price_data.$twin FINAL"
    done
    log "$t: exchanged with $twin, the same rows in both up to block $block"
  elif ! exists "$twin"; then
    log "$t: already in the layout asked for"; return
  fi

  # ── 5. nothing left behind in the twin ─────────────────────────────────────
  wait_for_running "$RAW_LOG_INSERTS"
  block=$(newest_block "$twin")
  chunks=$(sql "$(differing "$twin" "$t" "$block")")
  copy_lacking "$twin" "$t" "$chunks"
  for chunk in $chunks; do
    rows=$(sql "SELECT count() $(lacking "$twin" "$t" "$chunk")")
    [[ "$rows" == 0 ]] || fail "$t lacks $rows row(s) of $twin from block $((chunk * CHUNK)) on; run this again"
  done
  log "$t: partitioned by $(partition_key "$t"), and holds every row of $twin"
}

# An interrupted run can leave its last statement running on the server.
wait_for_running "Settings['log_comment'] = 'move-table-layout'"
for t in "${TABLES[@]}"; do move "$t"; done
log "done. Unused once this layout stays, to drop by hand: the view <table>_moving_mv first, then the table <table>_moving"

#!/usr/bin/env bash
# Move an existing database's event views between raw_events and raw_events_active
# (api/src/db/eventViewSwitch.ts), with nothing inserting into raw_events meanwhile.
#
# A fresh database needs none of this: its views are created on raw_events_active. On an
# existing one the bootstrap (ops/deploy-api.sh runs it) adds raw_events_active and leaves
# every view where it is. The views give the same rows on either source; this step is the
# one that makes the insert of a quiet block cheap.
#
# What writes raw_events, all of it: the raw-live service, and the raw-indexer workers — one
# container per block range, started by the ingestion supervisor or by hand. No repair or
# backfill script inserts there, and the api family only reads it.
#
#   0. One at a time, and never beside a deploy (flock -n on $DEPLOY_LOCK, the lock
#      ops/deploy-api.sh takes).
#   1. The views are checked first. Nothing is stopped when they are not in a known state, or
#      are all where they should be.
#   2. The supervisor is stopped, so no range worker can start; range workers already
#      running finish their range (RANGE_WAIT_S) while raw-live still follows the chain.
#      Then raw-live is stopped.
#   3. No container that writes raw_events may be running. The switch then waits for the last
#      insert to leave the server, moves the views and proves from the table's part numbers
#      that no insert reached it meanwhile.
#   4. The views are checked again, by definition and by which insert fires them. ONLY when
#      every one is complete on one of the two sources do raw-live and the supervisor start:
#      also after a move that failed or was interrupted halfway, since a view reads the right
#      rows on either. A check that fails leaves ingestion stopped. Both exit nonzero.
#
# Safe to run again: it moves what is left, and starts workers an earlier run left stopped.
# raw-live resumes from its checkpoint, so the blocks of the pause are indexed late, not lost.
#
# Usage: ops/move-event-views.sh [active|raw]   (default active; raw is the way back)
set -euo pipefail

cd "$(dirname "$0")/.."

TO=${1:-active}
[[ "$TO" == active || "$TO" == raw ]] || { echo "usage: $0 [active|raw]" >&2; exit 2; }
DEPLOY_LOCK=${DEPLOY_LOCK:-/tmp/hydration-neckwork-deploy-api.lock}
RANGE_WAIT_S=${RANGE_WAIT_S:-1800}
POLL_S=${POLL_S:-5}

log() { printf '[move-event-views %s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }

exec 9>"$DEPLOY_LOCK"
flock -n 9 || { log "FAIL: a deploy or another move holds $DEPLOY_LOCK"; exit 1; }

# The api image holds the switch; the bootstrap service is the one that may alter views.
views() { docker compose run --rm --no-deps -T schema-bootstrap ./node_modules/.bin/tsx src/db/eventViewSwitch.ts "$@"; }
# The running containers of a compose service, one-off `compose run` ones included.
running() { docker ps --filter "label=com.docker.compose.service=$1" --format '{{.Names}}'; }

# Starts the containers that were stopped, by name: `docker compose start` refuses a service
# whose dependency has no container, and the one-shot schema bootstrap usually has none.
start_ingestion() {
  local svc container
  for svc in raw-live ingestion-supervisor; do
    container=$(docker ps -a --filter "label=com.docker.compose.service=$svc" --filter label=com.docker.compose.oneoff=False --format '{{.Names}}')
    if [[ -z "$container" ]]; then
      log "$svc has no container here, so none is started"; continue
    fi
    docker start "$container" || { log "FAIL: $svc did not start; start it by hand"; return 1; }
    log "$svc started"
  done
}

# Every way out after the first stop passes here: the state of the views decides.
finish() {
  local rc=$?
  trap - EXIT
  trap '' INT TERM HUP
  set +e
  if views --check; then
    start_ingestion || rc=1
    if [[ $rc == 0 ]]; then log "done"
    else log "FAIL (rc=$rc): see above. Every view is complete on one source, so ingestion may run; run this again to move the rest"; fi
  else
    [[ $rc == 0 ]] && rc=1
    log "FAIL: the views could not be verified, so raw-live and the supervisor stay STOPPED; ingestion resumes from its checkpoint once this script succeeds"
  fi
  exit "$rc"
}

# ── 1. before anything stops ─────────────────────────────────────────────────
STATE=$(views --check) || { printf '%s\n' "$STATE"; log "FAIL: the views are not in a known state, or this image has no switch; nothing was stopped"; exit 1; }
printf '%s\n' "$STATE"
if [[ "$TO" == active ]]; then LEFT='[1-9][0-9]* on raw_events$'; else LEFT='[1-9][0-9]* on raw_events_active,'; fi
if ! grep -qE "$LEFT" <<<"$STATE" && [[ -n "$(running raw-live)" ]]; then
  log "every view reads the asked source already; nothing was stopped"; exit 0
fi

# ── 2. stop the writers ──────────────────────────────────────────────────────
trap finish EXIT
trap 'log "interrupted"; exit 130' INT TERM HUP
if [[ -n "$(running ingestion-supervisor)" ]]; then
  log "stopping the ingestion supervisor"
  docker compose stop ingestion-supervisor
fi
waiting_since=$SECONDS
seen=
while left=$(running raw-indexer); [[ -n "$left" ]]; do
  (( SECONDS - waiting_since < RANGE_WAIT_S )) || { log "FAIL: range workers still run after ${RANGE_WAIT_S}s: ${left//$'\n'/ }"; exit 1; }
  [[ "$left" == "$seen" ]] || log "waiting for range workers to finish: ${left//$'\n'/ }"
  seen=$left
  sleep "$POLL_S"
done
if [[ -n "$(running raw-live)" ]]; then
  log "stopping raw-live"
  docker compose stop raw-live
fi

# ── 3. switch ────────────────────────────────────────────────────────────────
for svc in ingestion-supervisor raw-indexer raw-live; do
  left=$(running "$svc")
  [[ -z "$left" ]] || { log "FAIL: ${left//$'\n'/ } is running, so an insert could start; no view was moved"; exit 1; }
done
views "--to=$TO"
# ── 4. `finish` (EXIT) checks the views and starts the workers ───────────────

#!/usr/bin/env bash
# Take rows written straight to the user list tables (user_lists, user_tags,
# user_tag_members, user_list_subscriptions, user_list_order) into the running
# api, without a restart. Write the rows first, then run this.
#
# The api keeps the lists in memory and re-reads them on SIGHUP: requests see
# the old lists until the new ones are complete, edits made meanwhile wait for
# it, and a failed read keeps the old lists. The signal goes to the server
# process inside the container, since the wrapper around it does not pass it on,
# and only when that process handles it: anywhere else it would end the process.
#
# Exit 0 once the api logged the reload, 1 otherwise.
set -euo pipefail

CONTAINER=${API_CONTAINER:-hydration-neckwork-api}
TIMEOUT_S=${RELOAD_TIMEOUT_S:-60}

since=$(date -u +%Y-%m-%dT%H:%M:%S.%NZ)
docker exec -i "$CONTAINER" sh -s <<'SH'
for dir in /proc/[0-9]*; do
  { tr '\0' ' ' < "$dir/cmdline"; } 2>/dev/null | grep -q ' src/server\.ts *$' || continue
  # SIGHUP is the lowest bit of the mask of handled signals.
  case $(sed -n 's/^SigCgt:[[:space:]]*//p' "$dir/status") in
    *[13579bdf]) kill -HUP "${dir#/proc/}"; exit 0 ;;
  esac
done
echo 'no server process here reloads on SIGHUP (still starting, or an older image)' >&2
exit 1
SH

for ((i = 0; i < TIMEOUT_S; i++)); do
  line=$(docker logs --since "$since" "$CONTAINER" 2>&1 | grep -m1 -E '"msg":"user lists (reloaded|reload failed)"' || true)
  if [[ -n $line ]]; then
    echo "$line"
    [[ $line == *'"msg":"user lists reloaded"'* ]]
    exit
  fi
  sleep 1
done
echo "the api logged no reload within ${TIMEOUT_S}s" >&2
exit 1

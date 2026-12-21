#!/bin/sh
# Renders the server config that depends on the deployment, then hands over to
# the upstream image's entrypoint (which writes users.d/default-user.xml and
# drops to the clickhouse user). Runs as root, like the upstream entrypoint, so
# the config stays root-owned and read-only to the server.
#
# query_log's TTL (see the query_log note in config.d/logging.xml) keeps the
# routine rows of `default`, of nobody ('') and of the account the services
# connect as (CLICKHOUSE_APP_USER, when the deployment sets one) for 2 days and
# everything else for 30. The account's name is the deployment's own, so the
# TTL is rendered here at every start instead of being fixed in config.d.
#
# The rendered string must stay what ALTER TABLE system.query_log MODIFY TTL
# was given on the live table: at startup ClickHouse compares the stored
# definition with the configured one and, if they differ, renames the old table
# to query_log_N and starts an empty one. Change it with the ALTER first, then
# here, then rebuild and recreate.
set -eu

config_d="${CLICKHOUSE_RENDERED_CONFIG_DIR:-/etc/clickhouse-server/config.d}"

routine_users="'default', ''"
app_user="${CLICKHOUSE_APP_USER:-}"
if [ -n "$app_user" ] && [ "$app_user" != default ]; then
  # Same rule as ops/clickhouse-app-user.sh; it also keeps the name safe to
  # place in XML and in a SQL string literal.
  if ! printf '%s' "$app_user" | grep -Eq '^[a-z_][a-z0-9_]{0,63}$'; then
    echo "CLICKHOUSE_APP_USER must be a lower-case identifier" >&2
    exit 1
  fi
  routine_users="$routine_users, '$app_user'"
fi

tmp="$config_d/.query-log-ttl.xml.tmp"
cat > "$tmp" <<EOF
<!-- Rendered by docker-entrypoint.sh at container start; edits here are lost. -->
<clickhouse>
    <query_log>
        <ttl>event_date + INTERVAL 2 DAY DELETE WHERE type = 'QueryFinish' AND query_duration_ms &lt; 1000 AND user IN ($routine_users) AND query_kind IN ('Select', 'Insert', 'AsyncInsertFlush'), event_date + INTERVAL 30 DAY DELETE</ttl>
    </query_log>
</clickhouse>
EOF
chmod 0644 "$tmp"
mv "$tmp" "$config_d/query-log-ttl.xml"

exec "${CLICKHOUSE_UPSTREAM_ENTRYPOINT:-/entrypoint.sh}" "$@"

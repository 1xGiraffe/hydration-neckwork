#!/usr/bin/env bash
# Creates or updates the ClickHouse account the services connect as
# (CLICKHOUSE_APP_USER / CLICKHOUSE_APP_PASSWORD in .env, see docker-compose.yml).
#
# The account reads and writes the application database — every table DDL and DML
# the services run, schema additions at startup included — and reads the system
# tables they inspect. It cannot create or change users, roles or grants, run SYSTEM
# commands, create or drop a database, or read the query and session logs (which
# carry other accounts' statements). `default` stays the operator's and schema
# bootstrap's account.
#
# Run on the host, from the repository root, with both variables in the
# environment (the password reaches clickhouse-client on stdin, never as an
# argument). Safe to re-run: it resets the password and the grants.
#   CLICKHOUSE_APP_USER=… CLICKHOUSE_APP_PASSWORD=… ops/clickhouse-app-user.sh
set -euo pipefail

: "${CLICKHOUSE_APP_USER:?set CLICKHOUSE_APP_USER}"
: "${CLICKHOUSE_APP_PASSWORD:?set CLICKHOUSE_APP_PASSWORD}"
if ! [[ "$CLICKHOUSE_APP_USER" =~ ^[a-z_][a-z0-9_]{0,63}$ ]] || [[ "$CLICKHOUSE_APP_USER" == default ]]; then
  echo "CLICKHOUSE_APP_USER must be a lower-case identifier other than 'default'" >&2
  exit 1
fi
if ! [[ "$CLICKHOUSE_APP_PASSWORD" =~ ^[A-Za-z0-9]{24,128}$ ]]; then
  echo "CLICKHOUSE_APP_PASSWORD must be 24 to 128 letters and digits" >&2
  exit 1
fi

u="$CLICKHOUSE_APP_USER"
# Loopback plus the docker networks the services connect from. `default` is
# loopback-only (clickhouse/users.d/user-networks.xml), so it can't be used from the
# docker networks.
hosts="HOST IP '::1', IP '127.0.0.1', IP '172.16.0.0/12', IP '192.168.0.0/16'"
private_logs=""
for t in query_log query_thread_log query_views_log session_log text_log processors_profile_log \
         opentelemetry_span_log users roles grants role_grants quotas quota_usage quotas_usage \
         settings_profiles settings_profile_elements row_policies user_directories; do
  private_logs+="REVOKE SELECT ON system.${t} FROM ${u};"$'\n'
done

docker compose exec -T clickhouse clickhouse-client --multiquery <<SQL
CREATE USER IF NOT EXISTS ${u} IDENTIFIED WITH sha256_password BY '${CLICKHOUSE_APP_PASSWORD}' ${hosts};
ALTER USER ${u} IDENTIFIED WITH sha256_password BY '${CLICKHOUSE_APP_PASSWORD}' ${hosts};
REVOKE ALL ON *.* FROM ${u};
GRANT SELECT, INSERT, ALTER, CREATE TABLE, CREATE VIEW, CREATE DICTIONARY, DROP TABLE, DROP VIEW, DROP DICTIONARY, TRUNCATE, OPTIMIZE, SHOW, dictGet ON price_data.* TO ${u};
GRANT SELECT ON system.* TO ${u};
${private_logs}
SQL
echo "ClickHouse account '${u}' is up to date."

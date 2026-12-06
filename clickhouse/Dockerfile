FROM clickhouse/clickhouse-server:26.3.69.4@sha256:7b3e407d2ca6f7ce9461905ae5dad5ce6c123987665f385968d5d4bae82109ab
# System-log retention. Without this the stock image logs at `trace` with no
# TTL on any system table — measured at 461 GiB (~6 GiB/day) against 158 GiB of actual data. See config.d/logging.xml.
COPY config.d/ /etc/clickhouse-server/config.d/
# Retention is a config.d concern; whether a log is WRITTEN at all is a settings
# profile, which only takes effect from users.d. See users.d/profile-logging.xml.
COPY users.d/ /etc/clickhouse-server/users.d/
# The upstream image leaves its config directories world-writable and owned by
# the server's own user. Configuration is read, never written, by the server
# (the entrypoint writes users.d/default-user.xml as root before dropping to
# that user), so it is root-owned and writable by root alone: neither the
# server process nor a file it is made to write can change who may log in or
# what the server loads.
RUN chown -R root:root /etc/clickhouse-server && chmod -R go-w /etc/clickhouse-server
# The schema is deliberately NOT baked in. `schema-bootstrap` is its single
# applier, and every service that touches price_data gates on that job; a copy
# under docker-entrypoint-initdb.d would race it on a fresh volume, and would
# also force a ClickHouse image rebuild on every schema edit.

# Micro-cache sidecar for the public REST API. No build stage and no static
# files: it only proxies and caches `api-public`.
# Base images are pinned by version AND digest (AGENTS.md, Dependencies and supply chain):
# a floating tag pulls whatever was pushed last on every rebuild. Bump both deliberately.
FROM nginx:1.31.11-alpine@sha256:25a0ee122bb000ec1286aa01f6dd34c8e01fb1a2c730e723398c513093cdc2c8

COPY nginx.conf /etc/nginx/conf.d/default.conf

# Unprivileged: UID 10001 (reserved for the stack's containers, see docker-compose.yml's
# x-hardened). Master and workers run as it — no `user` switch; the pid file
# (/run) and the cache and temp dirs (/var/cache/nginx) are tmpfs mounts owned by it, the
# root filesystem is read-only (docker-compose.yml). Port 80 binds unprivileged inside
# the container's network namespace.
RUN sed -i '/^user /d' /etc/nginx/nginx.conf \
 && touch /etc/nginx/rate-exempt.local.conf
USER 10001:10001

EXPOSE 80

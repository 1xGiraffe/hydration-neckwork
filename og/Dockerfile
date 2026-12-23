# Base images are pinned by version AND digest (AGENTS.md, Dependencies and supply chain):
# a floating tag pulls whatever was pushed last on every rebuild. Bump both deliberately.
FROM node:26.15.1-slim@sha256:4c639e467eb49f2898bf18c790355d70dbc50d4b179af2370e202e30e57d96bf AS emoji
# The colour emoji of the accounts (SIL Open Font License), from the base's own distribution.
RUN apt-get update && apt-get install -y --no-install-recommends fonts-noto-color-emoji

FROM node:26.15.1-slim@sha256:4c639e467eb49f2898bf18c790355d70dbc50d4b179af2370e202e30e57d96bf

WORKDIR /app

COPY package.json package-lock.json ./
# The audit gate (ops/audit-gate.mjs) runs inside the build: no image is built over
# a high or critical production advisory that ops/audit-allowlist.json does not
# acknowledge. SKIP_AUDIT=1 (a build arg) is for a registry outage only.
ARG SKIP_AUDIT=0
COPY --from=ops audit-gate.mjs audit-allowlist.json /ops/
# The package manager is needed only for this install and the audit: removing it
# leaves the running process no npm, npx or corepack to fetch and run a package with.
RUN npm ci --omit=dev --ignore-scripts \
 && SKIP_AUDIT=$SKIP_AUDIT AUDIT_WORKSPACE=og node /ops/audit-gate.mjs . \
 && rm -rf /ops \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

COPY --from=fonts GazpachoMedium.woff2 GazpachoRegular.woff2 GeistRegular.woff2 GeistMedium.woff2 GeistMonoMedium.woff2 GeistMonoSemiBold.woff2 /app/fonts/
COPY --from=emoji /usr/share/fonts/truetype/noto/NotoColorEmoji.ttf /app/fonts/
COPY src/ ./src/

# The picture store is a named volume; a fresh one takes this directory's owner.
RUN mkdir -p /var/cache/og && chown 10001:10001 /var/cache/og
ENV FONT_DIR=/app/fonts

EXPOSE 3000

# Runs as UID 10001 (reserved for the stack's containers, see docker-compose.yml's
# x-hardened). The code and node_modules stay root-owned; it writes only its store.
USER 10001:10001
CMD ["node", "src/server.ts"]

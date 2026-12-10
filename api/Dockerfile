# Base images are pinned by version AND digest (AGENTS.md, Dependencies and supply chain):
# a floating tag pulls whatever was pushed last on every rebuild. Bump both deliberately.
FROM node:26.13.1-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5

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
 && SKIP_AUDIT=$SKIP_AUDIT AUDIT_WORKSPACE=api node /ops/audit-gate.mjs . \
 && rm -rf /ops \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

COPY src/ ./src/
COPY tsconfig.json ./

EXPOSE 3000

# Runs as UID 10001 (reserved for the stack's containers, see docker-compose.yml's
# x-hardened), not the base image's `node` (UID 1000, often the host's first login
# user). The code and node_modules stay root-owned: readable, never writable, by the
# process that runs them; it writes only under /tmp.
USER 10001:10001
CMD ["./node_modules/.bin/tsx", "src/server.ts"]

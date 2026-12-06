#!/usr/bin/env node
// Deploy gate on known-vulnerable production dependencies (AGENTS.md, Dependencies
// and supply chain). Runs `npm audit --omit=dev` in the given package directory and
// fails on any HIGH or CRITICAL advisory that ops/audit-allowlist.json does not
// acknowledge — or acknowledges past its `expires` date, so an exception lapses on
// its own instead of hiding a finding forever. An entry names the `workspace` (the
// package directory relative to the repository root, `.` for the root) whose
// reason it states: unreachable in one workspace is no argument for another, so it
// acknowledges the advisory there only. Fails CLOSED when the audit itself
// cannot run (registry unreachable, bad JSON): DEPLOY_SKIP_AUDIT=1 is the explicit,
// logged way past an outage.
//
//   node ops/audit-gate.mjs api           ops/deploy-api.sh runs it before the build
//   node ops/audit-gate.mjs .             before building the indexer image (the root
//                                         Dockerfile: raw and price pipelines, snapshot
//                                         services, the governance sync and fetcher)
//   node ops/audit-gate.mjs explorer-ui   before shipping a UI (likewise preis-ui)
//
// Every node image build runs it too (the Dockerfiles, with AUDIT_WORKSPACE set),
// so an image is never built over an unacknowledged advisory.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = process.argv[2]
if (!dir) { console.error('usage: audit-gate.mjs <package-dir>'); process.exit(2) }
const allowlistPath = fileURLToPath(new URL('./audit-allowlist.json', import.meta.url))
const allowlist = JSON.parse(readFileSync(allowlistPath, 'utf8'))
const today = new Date().toISOString().slice(0, 10)
const repoRoot = fileURLToPath(new URL('..', import.meta.url))
// Inside an image build the script is not in the repository, so the build names
// the workspace it gates (AUDIT_WORKSPACE).
const workspace = process.env.AUDIT_WORKSPACE?.trim() || relative(repoRoot, resolve(dir)) || '.'
if (process.env.SKIP_AUDIT === '1') {
  console.error(`audit-gate: SKIPPED for ${workspace} (SKIP_AUDIT=1, for a registry outage only)`)
  process.exit(0)
}

let report
try {
  // npm audit exits non-zero whenever it finds anything; the JSON is still on stdout.
  let out
  try { out = execFileSync('npm', ['audit', '--omit=dev', '--json'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }
  catch (e) { out = e.stdout }
  report = JSON.parse(out)
  if (!report.vulnerabilities) throw new Error(report.error?.summary ?? 'no vulnerabilities key in the audit output')
} catch (e) {
  console.error(`audit-gate: npm audit could not run in ${dir}: ${e.message} (DEPLOY_SKIP_AUDIT=1 to deploy anyway)`)
  process.exit(1)
}

const blocking = []
const acknowledged = []
for (const [pkg, v] of Object.entries(report.vulnerabilities)) {
  for (const via of v.via) {
    if (typeof via !== 'object' || !['high', 'critical'].includes(via.severity)) continue
    const id = String(via.url ?? '').split('/').pop()
    const entry = allowlist.find(a => a.advisory === id && a.package === pkg && a.workspace === workspace)
    if (entry && entry.expires >= today) acknowledged.push(`${via.severity} ${pkg} ${id} (until ${entry.expires}: ${entry.reason})`)
    else blocking.push(`${via.severity} ${pkg} ${id}${entry ? ` — allowlist entry EXPIRED ${entry.expires}` : ''}: ${via.title}`)
  }
}
for (const line of [...new Set(acknowledged)]) console.log(`audit-gate: acknowledged ${line}`)
if (blocking.length) {
  for (const line of [...new Set(blocking)]) console.error(`audit-gate: BLOCKING ${line}`)
  process.exit(1)
}
console.log(`audit-gate: ${dir} has no unacknowledged high/critical production advisory`)

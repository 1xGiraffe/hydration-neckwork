// Keeps the previous builds' /assets/ files in a new image (explorer-ui/Dockerfile).
//
// Every UI deploy replaces the hashed chunks, and a page fetched before it still
// names the old ones: a crawler renders HTML it fetched hours or days earlier, and
// a tab left open lazy-loads a route chunk long after its build is gone. Each 404
// costs that render the page. So a build carries forward the files of the builds
// retired in the last KEEP_DAYS (at most MAX_BUILDS of them), copied out of the
// image it replaces, beside a manifest per build (outside the web root) naming
// its files and when it was retired.
//
// Usage: node scripts/retain-assets.mjs <previous assets dir> <previous manifests dir>
//          <this build's assets dir> <manifests dir to write> <this build's id>
// A previous image without manifests (the first build that retains) counts as one
// build retired now. A previous dir that does not exist retains nothing, which is
// what a fresh clone builds against. A carried file takes its compressed copies
// (.gz, .br; ops/precompress-assets.mjs) along, including ones its own manifest
// predates; the Dockerfile writes any that are still missing afterwards.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const KEEP_DAYS = 14
export const MAX_BUILDS = 40
const FILE_RE = /^[A-Za-z0-9_.-]{1,200}$/
const COMPRESSED_COPIES = ['.gz', '.br']

/**
 * The manifests to keep and the previous files to carry forward. Pure: `previous`
 * are the old image's manifests, `current` this build's id and files.
 */
export function planRetention({ previous, current, now, keepDays = KEEP_DAYS, maxBuilds = MAX_BUILDS }) {
  const retired = previous
    // A rebuild of the same bundle is this build, not a predecessor.
    .filter(m => m.bundle !== current.bundle)
    .map(m => ({ ...m, retiredAt: m.retiredAt ?? now }))
    .filter(m => Date.parse(m.retiredAt) >= Date.parse(now) - keepDays * 86_400_000)
    .sort((a, b) => b.seq - a.seq)
    .slice(0, maxBuilds)
  const own = new Set(current.files)
  const carried = new Set(retired.flatMap(m => m.files).filter(f => !own.has(f)))
  const seq = Math.max(0, ...previous.map(m => m.seq)) + 1
  return { manifests: [...retired, { seq, bundle: current.bundle, builtAt: now, retiredAt: null, files: [...own].sort() }], carried: [...carried].sort() }
}

/** `files` plus the compressed copies of them that `available` (the previous image's files) holds. */
export function withCompressedCopies(files, available) {
  const have = new Set(available)
  return [...new Set(files.flatMap(f => [f, ...COMPRESSED_COPIES.map(ext => f + ext).filter(c => have.has(c))]))].sort()
}

function readManifests(dir, prevAssets, now) {
  if (existsSync(dir)) {
    return readdirSync(dir).filter(f => /^\d+\.json$/.test(f)).map(f => JSON.parse(readFileSync(join(dir, f), 'utf8')))
  }
  // The image before retention began: its files are one build, retired now.
  return existsSync(prevAssets) ? [{ seq: 0, bundle: 'unrecorded', builtAt: now, retiredAt: now, files: readdirSync(prevAssets) }] : []
}

function main([prevAssets, prevManifests, assets, outManifests, bundle]) {
  if (!bundle) throw new Error('usage: retain-assets.mjs <prev assets> <prev manifests> <assets> <out manifests> <bundle id>')
  const now = new Date().toISOString()
  const current = { bundle, files: readdirSync(assets).filter(f => FILE_RE.test(f)) }
  const { manifests, carried } = planRetention({ previous: readManifests(prevManifests, prevAssets, now), current, now })
  const available = existsSync(prevAssets) ? readdirSync(prevAssets) : []
  let copied = 0
  for (const f of withCompressedCopies(carried, available)) {
    if (!FILE_RE.test(f) || !existsSync(join(prevAssets, f))) continue
    copyFileSync(join(prevAssets, f), join(assets, f))
    copied++
  }
  mkdirSync(outManifests, { recursive: true })
  for (const m of manifests) writeFileSync(join(outManifests, `${m.seq}.json`), `${JSON.stringify(m)}\n`)
  console.log(`retained ${copied} files from ${manifests.length - 1} previous builds`)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main(process.argv.slice(2))

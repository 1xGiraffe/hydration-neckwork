// Precompresses a UI build's hashed assets (explorer-ui and preis-ui Dockerfiles).
//
// Every text asset gets a gzip copy (level 9) and a brotli copy (quality 11) beside
// it, which the UI's nginx serves as is: the .gz through gzip_static, the .br through
// the /assets/ location's brotli redirect (each UI's nginx.conf). Nothing is
// compressed per request. Node's own zlib, so the build needs no compressor package.
//
// A file under MIN_BYTES is left alone (nginx's gzip_min_length), and a copy no
// smaller than its original is not kept. A copy that already exists is kept, so a
// second run only fills in what is missing: the explorer runs it again after
// carrying forward older builds' files, which may predate a copy.
//
// Usage: node precompress-assets.mjs <assets dir>
import { brotliCompressSync, constants, gzipSync } from 'node:zlib'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const COMPRESSIBLE = /\.(js|css|svg|json)$/
export const MIN_BYTES = 1024

export const ENCODERS = {
  '.gz': body => gzipSync(body, { level: 9 }),
  '.br': body => brotliCompressSync(body, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: 11,
      [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
      [constants.BROTLI_PARAM_SIZE_HINT]: body.length,
    },
  }),
}

/** Writes the missing compressed copies in `dir`; returns how many of each it wrote. */
export function precompressAssets(dir) {
  const written = Object.fromEntries(Object.keys(ENCODERS).map(ext => [ext, 0]))
  for (const name of readdirSync(dir)) {
    if (!COMPRESSIBLE.test(name)) continue
    let body = null
    for (const [ext, encode] of Object.entries(ENCODERS)) {
      const target = join(dir, name + ext)
      if (existsSync(target)) continue
      body ??= readFileSync(join(dir, name))
      if (body.length < MIN_BYTES) break
      const packed = encode(body)
      if (packed.length >= body.length) continue
      writeFileSync(target, packed)
      written[ext]++
    }
  }
  return written
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const dir = process.argv[2]
  if (!dir) throw new Error('usage: precompress-assets.mjs <assets dir>')
  const written = precompressAssets(dir)
  console.log('precompressed', Object.entries(written).map(([ext, n]) => `${n} ${ext}`).join(', '))
}

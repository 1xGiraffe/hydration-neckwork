import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error -- a plain build script, no declarations
import { MIN_BYTES, precompressAssets } from '../../ops/precompress-assets.mjs'
// @ts-expect-error -- a plain build script, no declarations
import { withCompressedCopies } from '../scripts/retain-assets.mjs'

// The image ships a gzip and a brotli copy of every text asset (Dockerfile →
// ops/precompress-assets.mjs), and nginx.conf answers a client that accepts br
// with the .br file, everyone else exactly as before (gzip_static or the original).

const conf = readFileSync(new URL('../nginx.conf', import.meta.url), 'utf8')
const docker = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8')
const code = (s: string) => s.replace(/#[^\n]*/g, '')

/** The body of the block opened by `head` (nested blocks included). */
function block(text: string, head: string): string {
  const at = text.indexOf(head)
  if (at < 0) throw new Error(`no block ${head}`)
  let depth = 1
  let i = at + head.length
  for (; i < text.length && depth > 0; i++) {
    if (text[i] === '{') depth++
    else if (text[i] === '}') depth--
  }
  return text.slice(at + head.length, i - 1)
}

const dirs: string[] = []
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), 'precompress-'))
  dirs.push(d)
  return d
}
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

const text = (n: number) => Array.from({ length: n }, (_, i) => `export const v${i} = "value ${i}";\n`).join('')

describe('precompressing the assets', () => {
  it('writes a gzip and a brotli copy that decode to the original', () => {
    const d = scratch()
    const body = text(400)
    writeFileSync(join(d, 'index-abc.js'), body)
    writeFileSync(join(d, 'index-abc.css'), `body{color:red}\n`.repeat(200))
    expect(precompressAssets(d)).toEqual({ '.gz': 2, '.br': 2 })
    expect(gunzipSync(readFileSync(join(d, 'index-abc.js.gz'))).toString()).toBe(body)
    expect(brotliDecompressSync(readFileSync(join(d, 'index-abc.js.br'))).toString()).toBe(body)
    expect(readFileSync(join(d, 'index-abc.js.br')).length).toBeLessThan(readFileSync(join(d, 'index-abc.js.gz')).length)
  })

  it('leaves small files, other types and incompressible bodies alone', () => {
    const d = scratch()
    writeFileSync(join(d, 'tiny.js'), 'x'.repeat(MIN_BYTES - 1))
    writeFileSync(join(d, 'logo.png'), text(100))
    // Random bytes do not shrink: a copy no smaller than the original is not kept.
    let x = 2463534242
    const noise = Buffer.alloc(4096, 0).map(() => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return x & 0xff })
    writeFileSync(join(d, 'noise.json'), noise)
    precompressAssets(d)
    expect(readdirSync(d).sort()).toEqual(['logo.png', 'noise.json', 'tiny.js'])
  })

  it('only fills in missing copies on a second run, so a retained file gets one', () => {
    const d = scratch()
    writeFileSync(join(d, 'old-abc.js'), text(300))
    writeFileSync(join(d, 'old-abc.js.gz'), 'kept as is')
    expect(precompressAssets(d)).toEqual({ '.gz': 0, '.br': 1 })
    expect(readFileSync(join(d, 'old-abc.js.gz'), 'utf8')).toBe('kept as is')
    expect(precompressAssets(d)).toEqual({ '.gz': 0, '.br': 0 })
  })

  it('carries a retained file’s compressed copies along with it', () => {
    expect(withCompressedCopies(['a.js', 'b.css'], ['a.js', 'a.js.gz', 'a.js.br', 'b.css', 'b.css.gz', 'c.js.br']))
      .toEqual(['a.js', 'a.js.br', 'a.js.gz', 'b.css', 'b.css.gz'])
    expect(withCompressedCopies(['a.js', 'a.js.gz'], ['a.js', 'a.js.gz'])).toEqual(['a.js', 'a.js.gz'])
  })

  it('runs in the image for this build’s files and again after the retained ones arrive', () => {
    expect(docker).toContain('COPY --from=ops precompress-assets.mjs /ops/')
    const runs = [...docker.matchAll(/node \/ops\/precompress-assets\.mjs dist\/assets/g)].map(m => m.index)
    expect(runs).toHaveLength(2)
    const retain = docker.indexOf('node scripts/retain-assets.mjs')
    expect(runs[0]).toBeLessThan(retain)
    expect(runs[1]).toBeGreaterThan(retain)
    expect(docker.indexOf('rm -rf /prev')).toBeGreaterThan(runs[1]!)
  })
})

describe('serving the brotli copy', () => {
  const map = block(conf, 'map $http_accept_encoding $assets_br_file {')
  const rules = [...map.matchAll(/^\s*"~\*([^"]+)" "([^"]*)";$/gm)].map(m => ({ re: new RegExp(m[1]!, 'i'), value: m[2]! }))
  const brFile = (acceptEncoding: string) => rules.find(r => r.re.test(acceptEncoding))?.value ?? ''

  it('names the .br file only for a client that accepts br', () => {
    expect(map).toMatch(/^\s*default "";$/m)
    for (const ae of ['gzip, deflate, br, zstd', 'br', 'gzip, br', 'br;q=1.0, gzip;q=0.8', 'GZIP, BR', 'br ;q=0.5']) {
      expect(brFile(ae), ae).toBe('$request_filename.br')
    }
    for (const ae of ['', 'gzip', 'gzip, deflate', 'identity', 'gzip, br;q=0', 'br; q=0.000, gzip', 'brotli', 'x-br', 'gzip, zstd']) {
      expect(brFile(ae), ae).toBe('')
    }
  })

  const assets = code(block(conf, 'location ^~ /assets/ {'))
  const br = code(block(conf, 'location ^~ /.br/ {'))
  const brInner = code(block(br, 'location ~ ^/\\.br(/assets/[A-Za-z0-9_.-]+)$ {'))
  const addHeaders = (s: string) => [...s.matchAll(/^\s*add_header ([^\n]+);$/gm)].map(m => m[1]!).sort()

  it('sends a br client to the copy only when it exists, and everyone else on as before', () => {
    expect(assets).toMatch(/if \(-f \$assets_br_file\) \{\s*rewrite \^\/assets\/\(\[A-Za-z0-9_\.-\]\+\)\$ \/\.br\/assets\/\$1 last;\s*\}/)
    expect(assets).toMatch(/try_files \$uri =404;/)
    // gzip_static (server level) still serves the .gz to a gzip client.
    expect(code(conf)).toMatch(/^\s*gzip_static on;$/m)
  })

  it('answers with the original’s type, the br encoding, no second compression, and /assets/’ headers', () => {
    expect(br).toMatch(/^\s*internal;$/m)
    expect(brInner).toMatch(/^\s*internal;$/m)
    expect(brInner).toMatch(/alias \/usr\/share\/nginx\/html\$1\.br;/)
    expect(brInner).toMatch(/^\s*gzip off;$/m)
    expect(brInner).toMatch(/^\s*gzip_static off;$/m)
    expect(brInner).not.toMatch(/\b(types|default_type)\b/)
    const own = addHeaders(brInner)
    expect(own).toContain('Content-Encoding br')
    expect(own).toContain('Vary Accept-Encoding')
    // Cache-Control and every security header /assets/ sends, unchanged.
    expect(own.filter(h => !/^(Content-Encoding|Vary) /.test(h))).toEqual(addHeaders(assets))
  })
})

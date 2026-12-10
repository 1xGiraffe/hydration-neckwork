import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// The image ships a gzip and a brotli copy of every text asset (Dockerfile →
// ops/precompress-assets.mjs, unit-tested with the explorer), and nginx.conf answers
// a client that accepts br with the .br file, a gzip client with the .gz, and
// anything without a copy as before.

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

describe('precompressed assets', () => {
  it('are written by the build, after the bundle and before the runtime stage', () => {
    expect(docker).toContain('COPY --from=ops precompress-assets.mjs /ops/')
    const run = docker.indexOf('RUN node /ops/precompress-assets.mjs dist/assets')
    expect(run).toBeGreaterThan(docker.indexOf('RUN npm run build'))
    expect(run).toBeLessThan(docker.indexOf('COPY --from=build /app/dist /usr/share/nginx/html'))
  })

  const map = block(conf, 'map $http_accept_encoding $assets_br_file {')
  const rules = [...map.matchAll(/^\s*"~\*([^"]+)" "([^"]*)";$/gm)].map(m => ({ re: new RegExp(m[1]!, 'i'), value: m[2]! }))
  const brFile = (acceptEncoding: string) => rules.find(r => r.re.test(acceptEncoding))?.value ?? ''

  it('name the .br file only for a client that accepts br', () => {
    expect(map).toMatch(/^\s*default "";$/m)
    for (const ae of ['gzip, deflate, br, zstd', 'br', 'gzip, br', 'br;q=1.0, gzip;q=0.8', 'GZIP, BR']) {
      expect(brFile(ae), ae).toBe('$request_filename.br')
    }
    for (const ae of ['', 'gzip', 'gzip, deflate', 'identity', 'gzip, br;q=0', 'br; q=0.000, gzip', 'brotli', 'x-br']) {
      expect(brFile(ae), ae).toBe('')
    }
  })

  const assets = code(block(conf, 'location ^~ /assets/ {'))
  const br = code(block(conf, 'location ^~ /.br/ {'))
  const brInner = code(block(br, 'location ~ ^/\\.br(/assets/[A-Za-z0-9_.-]+)$ {'))
  const directives = (s: string, name: string) => [...s.matchAll(new RegExp(`^\\s*${name} ([^\\n]+);$`, 'gm'))].map(m => m[1]!).sort()

  it('send a br client to the copy only when it exists, and a gzip client to the .gz', () => {
    expect(assets).toMatch(/if \(-f \$assets_br_file\) \{\s*rewrite \^\/assets\/\(\[A-Za-z0-9_\.-\]\+\)\$ \/\.br\/assets\/\$1 last;\s*\}/)
    expect(assets).toMatch(/^\s*gzip_static on;$/m)
    expect(assets).toMatch(/try_files \$uri =404;/)
  })

  it('answer with the original’s type, the br encoding, no second compression, and /assets/’ headers', () => {
    expect(br).toMatch(/^\s*internal;$/m)
    expect(brInner).toMatch(/^\s*internal;$/m)
    expect(brInner).toMatch(/alias \/usr\/share\/nginx\/html\$1\.br;/)
    expect(brInner).toMatch(/^\s*gzip off;$/m)
    expect(brInner).toMatch(/^\s*gzip_static off;$/m)
    expect(brInner).not.toMatch(/\b(types|default_type)\b/)
    const own = directives(brInner, 'add_header')
    expect(own).toContain('Content-Encoding br')
    expect(own).toContain('Vary Accept-Encoding')
    expect(own.filter(h => !/^(Content-Encoding|Vary) /.test(h))).toEqual(directives(assets, 'add_header'))
    expect(directives(brInner, 'include')).toEqual(directives(assets, 'include'))
  })
})

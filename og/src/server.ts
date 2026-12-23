// Link-preview pictures: GET /<explorer|preis>/<page path>?v=<version> answers a 1200×630
// PNG of that page. The two UIs' nginx serve it as /og/<page path>.png. It holds no
// credentials and reads only the explorer api and token icons.
import { createServer } from 'node:http'
import { cards, DAY_MS } from './serve.ts'
import { Store } from './store.ts'

const store = new Store(process.env.OG_CACHE_DIR ?? '/var/cache/og', Number(process.env.OG_CACHE_MAX_BYTES) || 2_000_000_000)
const card = cards({ store })
const server = createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url ?? '/', 'http://og')
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return }
    if (url.pathname === '/health') { res.writeHead(200, { 'content-type': 'text/plain' }).end('ok'); return }
    const m = /^\/(explorer|preis)(\/.*)$/.exec(url.pathname); if (!m) { res.writeHead(404).end(); return }
    let path: string; try { path = decodeURIComponent(m[2]!) } catch { res.writeHead(400).end(); return }
    const t0 = performance.now(), a = await card(m[1] as 'explorer' | 'preis', path === '/index' ? '/' : path, url.searchParams.get('v'))
    if (a.kind !== 'stored') console.log(`[og] ${a.kind} ${m[1]}${path} ${Math.round(performance.now() - t0)} ms ${Math.round(a.png.length / 1024)} KB`)
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': a.png.length, 'cache-control': `public, max-age=${a.maxAge}${a.immutable ? ', immutable' : ''}` })
    res.end(req.method === 'HEAD' ? undefined : a.png)
  })().catch(e => { console.error('[og] request failed:', e); if (!res.headersSent) res.writeHead(500); res.end() })
})
server.requestTimeout = 30_000
server.listen(Number(process.env.OG_PORT) || 3000, () => console.log('[og] listening'))
const sweep = () => void store.sweep(30 * DAY_MS).then(s => console.log(`[og] store ${s.files} cards, ${Math.round(s.bytes / 1e6)} MB`), e => console.error('[og] sweep failed:', e))
sweep(); setInterval(sweep, 3_600_000).unref()
for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3_000).unref() })

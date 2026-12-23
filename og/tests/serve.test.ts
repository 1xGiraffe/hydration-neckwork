import assert from 'node:assert/strict'
import { mkdtemp, readdir, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { labelCard } from '../src/cards/plain.ts'
import { unfinished } from '../src/kit/draw.ts'
import { routeFor, ROUTES, type Route } from '../src/routes.ts'
import { cards } from '../src/serve.ts'
import { Store } from '../src/store.ts'
import { NotFound } from '../src/upstream.ts'

const canvas = () => labelCard('explorer', { title: 'Card' })
async function setup(draw: Route['draw'], over: Partial<Route> = {}) {
  const store = new Store(await mkdtemp(join(tmpdir(), 'og-')), 1e9), calls = { n: 0 }
  const route: Route = { site: 'explorer', path: /./, label: () => ({ title: 'In words' }), draw: (p, now) => { calls.n++; return draw(p, now) }, ...over }
  return { store, calls, card: cards({ store, waitMs: 60, find: () => ({ route, params: [] }) }) }
}
const isPng = (b: Buffer) => b.subarray(1, 4).toString() === 'PNG' && b.readUInt32BE(16) === 1200 && b.readUInt32BE(20) === 630

test('a versioned card is drawn once, kept a month and read from disk after that', async () => {
  const { card, calls } = await setup(async () => canvas())
  const [a, b] = await Promise.all([card('explorer', '/hdx', '1.20261222'), card('explorer', '/hdx', '1.20261222')])
  assert.ok(isPng(a.png)); assert.equal(calls.n, 1); assert.deepEqual(a.png, b.png)
  assert.equal(a.maxAge, 30 * 86_400); assert.equal(a.immutable, true)
  assert.equal((await card('explorer', '/hdx', '1.20261222')).kind, 'stored')
  await card('explorer', '/hdx', '1.20261223'); assert.equal(calls.n, 2)
})
test('an address without a known version is kept for minutes only', async () => {
  const { card } = await setup(async () => canvas())
  for (const v of [null, '', '../../x', '1.' + 'a'.repeat(40)]) { const a = await card('explorer', '/hdx', v); assert.equal(a.maxAge, 300); assert.equal(a.immutable, false) }
})
test('late data gets the card in words at once and the full card for the next reader', async () => {
  const { card } = await setup(async () => { await new Promise(r => setTimeout(r, 150)); return canvas() })
  const first = await card('explorer', '/tag/x', '1.f'); assert.equal(first.kind, 'late'); assert.equal(first.maxAge, 300); assert.ok(isPng(first.png))
  await new Promise(r => setTimeout(r, 250)); assert.equal((await card('explorer', '/tag/x', '1.f')).kind, 'stored')
})
test('a card without a part that came late is sent for minutes and drawn whole for the next reader', async () => {
  let late = true
  const { card, store } = await setup(async () => { const c = canvas(); if (late) unfinished.add(c); return c })
  const a = await card('explorer', '/account/x', '1.20261222'); assert.equal(a.maxAge, 300); assert.equal(a.immutable, false); assert.equal((await readdir(store.dir)).length, 0)
  late = false; assert.equal((await card('explorer', '/account/x', '1.20261222')).kind, 'drawn'); assert.equal((await card('explorer', '/account/x', '1.20261222')).kind, 'stored')
})
test('a failure is a card in words, a page that names nothing the site card; neither is kept', async () => {
  const bad = await setup(async () => { throw new Error('api away') }), none = await setup(async () => { throw new NotFound('x') })
  assert.equal((await bad.card('explorer', '/a', '1.f')).kind, 'late'); assert.equal((await none.card('explorer', '/a', '1.f')).kind, 'site')
  assert.equal((await readdir(bad.store.dir)).length, 0); assert.equal((await readdir(none.store.dir)).length, 0)
})
test('text a moderator can hide is kept no longer than its route says', async () => {
  const { card } = await setup(async () => canvas(), { keepMs: 600_000 })
  const a = await card('explorer', '/discussions/1', '1.20261222-ab'); assert.equal(a.maxAge, 600); assert.equal(a.immutable, false)
})
test('the store drops the old, then the oldest above its size', async () => {
  const s = new Store(await mkdtemp(join(tmpdir(), 'og-')), 25); for (const k of ['a', 'b', 'c']) await s.write(k, Buffer.alloc(10))
  const d = (await readdir(s.dir, { recursive: true })).filter(f => f.endsWith('.png')); await utimes(join(s.dir, d[0]!), 1, 1)
  assert.deepEqual(await s.sweep(1e9), { files: 2, bytes: 20 })
})
test('each site answers its own paths, and a route describes every match in words', () => {
  assert.equal(routeFor('preis', '/0-10/1h')?.route.site, 'preis'); assert.equal(routeFor('explorer', '/0-10/1h'), null)
  assert.equal(routeFor('preis', '/account/x'), null)
  for (const r of ROUTES) assert.ok(r.path.source.startsWith('^\\/') && r.path.source.endsWith('$'), String(r.path))
})

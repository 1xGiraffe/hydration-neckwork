import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dominant, furthest, holder, leading, onGround, oracleKey, pack, priceRange, share, span, treemap } from '../src/cards/assets.ts'
import { T } from '../src/kit/theme.ts'
import { routeFor } from '../src/routes.ts'

const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-6, `${a} is not ${b}`)

test('a treemap fills its box, each tile by its weight, and nothing gives no tiles', () => {
  const weights = [50, 25, 12, 8, 4, 1], tiles = treemap(weights, 56, 300, 1088, 260)
  tiles.forEach((t, i) => { near(t.w * t.h, 1088 * 260 * weights[i]! / 100); assert.ok(t.x >= 56 - 1e-6 && t.x + t.w <= 1144 + 1e-6 && t.y >= 300 - 1e-6 && t.y + t.h <= 560 + 1e-6) })
  assert.equal(tiles.length, 6); assert.deepEqual(treemap([], 0, 0, 10, 10), []); assert.deepEqual(treemap([0, 0], 0, 0, 10, 10), [])
})
test('packed circles stay in the box and apart; one without room is left out', () => {
  const at = pack([100, 80, 60, 40, 40], 1088, 324)
  at.forEach((a, i) => { assert.ok(a && a.x >= a.r && a.x <= 1088 - a.r && a.y >= a.r && a.y <= 324 - a.r); at.slice(i + 1).forEach(b => assert.ok(Math.hypot(a.x - b!.x, a.y - b!.y) >= a.r + b!.r + 5)) })
  assert.deepEqual(pack([200], 100, 100), [null])
})
test('a price line starts at zero when it moved a lot, and a steady one stays flat', () => {
  assert.deepEqual(priceRange([1, 4, 2]), [0, 4])
  const [lo, hi] = priceRange([.999, 1.001]); assert.ok(hi - lo > .1 && lo < .999 && hi > 1.001)
  const [a, b] = priceRange([2]); assert.ok(a < 2 && b > 2)
})
test('a holder has its tag, its own name, its identity, else its address', () => {
  const account = { address: '13b6hRRYPHTxFzs9prvL2YGHQepvd4YhdDb9Tc7khySp3hMN', emoji: '🌻' } as NonNullable<Parameters<typeof holder>[0]['account']>
  assert.deepEqual(holder({ account, tag: { name: 'Kraken', icon: '🐙' } }), { name: 'Kraken', icon: '🐙', plain: false })
  assert.equal(holder({ account: { ...account, identity: { display: 'alice' } } as typeof account, tag: null }).name, 'alice')
  const bare = holder({ account, tag: null }); assert.ok(bare.plain && bare.name.startsWith('13b6') && bare.icon === '🌻')
})
test('a bond family leads with its newest running round, else its newest', () => {
  assert.equal(leading([{ status: 'active', n: 1 }, { status: 'matured', n: 2 }])?.n, 1)
  assert.equal(leading([{ status: 'matured', n: 1 }, { status: 'matured', n: 2 }])?.n, 2); assert.equal(leading([]), undefined)
})
test('the oracle overview shows each asset once, at its widest, without fixed values', () => {
  const r = (assetId: number, deviationPct: number | null, kind = 'push') => ({ asset: { assetId, symbol: `A${assetId}` }, deviationPct, source: { kind } }) as Parameters<typeof furthest>[0][number]['reserves'][number]
  const rows = furthest([{ key: 'core', reserves: [r(1, .1), r(2, -2), r(3, null), r(4, 9, 'fixed')] }, { key: 'bil', reserves: [r(1, 1), r(5, .01)] }], 2)
  assert.deepEqual(rows.map(x => [x.asset.assetId, x.deviationPct]), [[2, -2], [1, 1]])
})
test('small figures: shares and intervals', () => {
  assert.deepEqual([share(null), share(0), share(.04), share(12.34)], ['—', '0.0%', '<0.1%', '12.3%'])
  assert.deepEqual([span(null), span(54), span(1680), span(82_800), span(259_200)], ['—', '54s', '28m', '23h', '3d'])
})
test('a token’s colour is its icon’s vivid one, dark enough for the ground', () => {
  assert.equal(dominant(new Uint8ClampedArray([255, 255, 255, 255, 229, 62, 118, 255, 229, 62, 118, 255, 90, 90, 90, 255])), '#e53e76')
  assert.equal(dominant(new Uint8ClampedArray([255, 255, 255, 255, 9, 9, 9, 0])), T.neutral)
  assert.equal(onGround('#e53e76'), '#e53e76'); assert.notEqual(onGround('#fff200'), '#fff200')
})
test('every page of the area has a route and a label of its own', () => {
  const label = (p: string) => { const hit = routeFor('explorer', p); return hit && hit.route.label(hit.params).title }
  const v3 = `0x${'ab'.repeat(20)}`, dia = `dia:${v3}:vDOT/USD`
  const pages = ['/assets', '/asset/5', '/asset/xc/zec', '/holders/5', '/pool/102', `/pool/${v3}`, '/omnipool', '/liquidity', '/hdx', '/hollar', '/juicer', '/bil', '/hollar-bonds', '/hdx-bonds', '/oracles', `/oracle/${v3}`, `/oracle/${dia}`]
  const titles = pages.map(label); assert.ok(titles.every(Boolean)); assert.equal(new Set(titles).size, pages.length)
  assert.deepEqual(routeFor('explorer', `/oracle/${dia}`)!.params, [dia])
  assert.equal(oracleKey(dia).title, 'vDOT/USD oracle'); assert.equal(oracleKey('ema:stablesw:143-222').title, 'EMA oracle')
  assert.equal(label('/asset/05'), null); assert.equal(label('/pool/0x12'), null)
})

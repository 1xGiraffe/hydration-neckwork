import assert from 'node:assert/strict'
import { test } from 'node:test'
import { perDay } from '../src/cards/hubs.ts'
import { moved } from '../src/cards/preis.ts'
import { backing, together } from '../src/cards/security.ts'
import { routeFor } from '../src/routes.ts'

// The sections of /security (api/src/routes/seo.ts).
const SECTIONS = ['cross-chain', 'wormhole', 'omnipool', 'money-market', 'freezes', 'ledger', 'guardians']

test('every page of the site’s own has a card and its own words', () => {
  const paths = ['/', '/volume', '/revenue', '/revenue/users', '/revenue/protocol', '/security', '/mcp', '/notifications', '/api-tokens', ...SECTIONS.map(s => `/security/${s}`)]
  const titles = paths.map(p => { const r = routeFor('explorer', p); assert.ok(r, p); return r.route.label(r.params).title })
  assert.equal(new Set(titles).size, paths.length)
  assert.equal(routeFor('explorer', '/security/nope'), null); assert.equal(routeFor('preis', '/volume'), null)
})
test('daily values stack in the page’s order, and a stream without any is left out', () => {
  const names = { a: ['A', '#000'], b: ['B', '#111'], c: ['C', '#222'] } as const
  const d = perDay([{ stream: 'b', points: [{ t: 1, usd: 5 }, { t: 2, usd: 6 }] }, { stream: 'new', points: [{ t: 2, usd: 1 }] }, { stream: 'a', points: [{ t: 2, usd: 7 }] }, { stream: 'c', points: [{ t: 1, usd: 0 }] }], names, p => p.usd)
  assert.deepEqual(d, { times: [1, 2], streams: ['a', 'b', 'new'], parts: [[0, 7], [5, 6], [0, 1]] })
})
test('the ledger’s newest actions: one kind at one moment is one line', () => {
  const e = (kind: string, blockTimestamp: string, label: string) => ({ kind, blockTimestamp, label })
  assert.deepEqual(together([e('pause', 't2', 'a'), e('pause', 't2', 'b'), e('limit', 't2', 'c'), e('pause', 't1', 'd'), e('pause', 't1', 'e'), e('pause', 't0', 'f')], 3).map(x => [x.label, x.more]), [['a', 1], ['c', 0], ['d', 1]])
})
test('bridged tokens are called backed only when the page does', () => {
  assert.deepEqual(['ok', 'surplus', 'attention', 'deficit', 'unverified', 'unconfigured'].map(worstStatus => backing({ worstStatus })[0]), ['Fully backed', 'Fully backed', 'Small shortfall', 'Backing deficit', 'Custody unread', 'Custody unread'])
  assert.equal(backing({ worstStatus: 'unverified', indexBehind: true })[0], 'Index behind')
})
test('a price chart shorter than a day says since what time it moved', () => {
  const at = Date.UTC(2026, 11, 22, 18, 5) / 1000, candles = (n: number, sec: number) => Array.from({ length: n }, (_, i) => ({ intervalStart: at + i * sec, open: 1 + i, high: 2 + i, low: 1, close: 2 + i, volumeTotal: 0 }))
  assert.equal(moved(candles(64, 300), '5min')?.over, 'since 18:05 UTC'); assert.equal(moved(candles(64, 3600), '1h')?.over, '24H'); assert.equal(moved(candles(64, 86_400), '1d')?.over, 'since 22 Dec 2026'); assert.equal(moved([], '1h'), null)
})

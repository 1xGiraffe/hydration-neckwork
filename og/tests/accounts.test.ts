import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { contractNames, debtUsd, givenName, grid, valueChange } from '../src/cards/accounts.ts'
import { emojiName } from '../src/kit/emojiNames.ts'
import { plain } from '../src/kit/format.ts'
import { routeFor } from '../src/routes.ts'

const ref = { accountId: '0x01', address: '13b6hRRYPHTxFzs9prvL2YGHQepvd4YhdDb9Tc7khySp3hMN', emoji: '🌻', tag: null, identity: null, profile: null }
const series = (...points: [string, number][]) => ({ portfolioDates: points.map(p => p[0]), portfolioSeries: points.map(p => p[1]) })

test('the change is the page’s: 30 days back to the point at or before, never dust, a gap or a first funding', () => {
  assert.deepEqual(valueChange(series(['2026-11-10', 100], ['2026-11-20', 200], ['2026-12-20', 220], ['2026-12-22 22:00:00', 150])), { change: -.25, over: '30D' })
  assert.deepEqual(valueChange(series(['2025-12-01', 100], ['2026-12-22', 150])), { change: .5, over: '12M' })
  assert.equal(valueChange(series(['2026-11-20', .4], ['2026-12-22', 300])), null)
  assert.equal(valueChange(series(['2026-11-20', 10], ['2026-12-22', 300])), null)
  assert.equal(valueChange(series(['2020-01-01', 10], ['2026-12-22', 11])), null)
  assert.equal(valueChange(series()), null); assert.equal(valueChange(series(['2026-12-22', 5])), null)
})
test('debt is what the page takes off the value: not a custody position’s', () => {
  assert.equal(debtUsd({ portfolioUsd: 0, balances: [], moneyMarket: [{ totalDebtBase: '150000000' }, { totalDebtBase: '900000000', custody: {} }] }), 1.5)
})
test('a name is the title’s, without signs the fonts lack', () => {
  assert.equal(givenName({ ...ref, identity: { display: 'Alice キッド' }, tag: { name: 'Kraken' } }), 'Alice')
  assert.equal(givenName({ ...ref, identity: { display: '赵云' } }), null); assert.equal(givenName(ref), null)
  assert.equal(plain('B\x19'), 'B'); assert.equal(plain('🌶 Example DAO 🌶/🗳️ Votes 🗳️'), '🌶 Example DAO 🌶/🗳️ Votes 🗳️'); assert.equal(plain('ALICE 🇫🇷'), 'ALICE 🇫🇷')
})
test('an emoji’s name is the api’s', () => {
  const api = readFileSync(new URL('../../api/src/services/omniwatchIdentity.ts', import.meta.url), 'utf8').split('const EMOJI_NAMES')[1]!.split('\n}')[0]!
  const pairs = [...api.matchAll(/'([^']+)': '([^']+)'/g)]; assert.ok(pairs.length > 100)
  for (const [, emoji, name] of pairs) assert.equal(emojiName(emoji), name)
  assert.equal(emojiName('🧿'), null)
})
test('contracts by source name, once each', () => {
  assert.deepEqual(contractNames(['AToken (proxy)', 'AToken (proxy)', undefined, 'proxy → 0xd715…4f5a', 'SubLoop (implementation)']), ['AToken', 'SubLoop'])
})
test('a field of any size fits its box', () => {
  for (const n of [1, 6, 31, 200]) { const { cols, size } = grid(n, 1088, 300), rows = Math.ceil(n / cols); assert.ok(rows * size * 1.25 - size * .25 <= 300.01 && size > 10) }
})
test('every account page finds its card', () => {
  for (const p of [`/account/${ref.address}`, '/account/0x1234567890123456789012345678901234567890', `/account/0x${'ab'.repeat(32)}`, '/account/11111111111111111111111111111111zXjf', '/tag/treasury', '/tag/b1f2ba7d-ca06-4d5c-9120-416be1fb1316', '/list/b1f2ba7d-ca06-4d5c-9120-416be1fb1316', '/accounts', '/tags', '/tags/hydration', '/lists', '/contracts']) {
    const found = routeFor('explorer', p); assert.ok(found, p); assert.ok(found.route.label(found.params).title, p)
  }
  assert.equal(routeFor('explorer', '/account/notanaddress'), null)
})

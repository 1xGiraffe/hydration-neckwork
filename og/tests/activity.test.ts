import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { findRow, messageNumber, rowLabel, SLUGS } from '../src/cards/activity.ts'
import { badge, duration, tell, took, type Asset, type Row } from '../src/cards/activityRows.ts'
import { argLines, commonest, varied } from '../src/cards/chain.ts'
import { achievedSoldFirst, intentNumber, intentProgress, scheduleProgress } from '../src/cards/orders.ts'
import { amount, big } from '../src/kit/format.ts'
import { personName } from '../src/kit/people.ts'
import { displayAddress } from '../src/kit/ss58.ts'
import { routeFor } from '../src/routes.ts'

const DOT: Asset = { assetId: 5, symbol: 'DOT', decimals: 10 }, USDT: Asset = { assetId: 10, symbol: 'USDT', decimals: 6 }
const who = { address: '12bzRJfh7arnnfPPUZHeJUaE62QLEwhK48QnH9LXeK2m1iZU' }
const row = (over: Partial<Row>): Row => ({ type: 'transfer', blockHeight: 100, timestamp: '2026-12-22 10:00:00', eventIndex: 1, extrinsicIndex: 2, who, valueUsd: 5, ...over })

test('every kind of row the api addresses has a card', () => {
  const src = readFileSync(new URL('../../api/src/routes/seo.ts', import.meta.url), 'utf8'), set = /UNBOUNDED_PREFIXES = new Set\(\[([\s\S]*?)\]\)/.exec(src)![1]!
  const named = [...set.matchAll(/'([a-z-]+)'/g)].map(m => m[1]!).filter(s => !['block', 'extrinsic', 'event', 'intent', 'journey'].includes(s))
  assert.deepEqual([...SLUGS].sort(), named.sort())
  for (const s of named) assert.ok(routeFor('explorer', `/${s}/18447455-e12`), s)
  for (const p of ['/block/1', '/extrinsic/1-2', `/extrinsic/0x${'ab'.repeat(32)}`, '/event/1-2', '/dca/37917', '/dca/1-2', '/intent/33166845660863838750555242516370', `/journey/73-${'0'.repeat(64)}-120`, '/activity', '/blocks', '/extrinsics', '/events', '/intents']) assert.ok(routeFor('explorer', p), p)
})
test('a row is found in its own family first, and by its event in any', () => {
  const rows = [row({ type: 'trade' }), row({ type: 'transfer' })]
  assert.equal(findRow(rows, 'transfer', true, 1), rows[1])
  assert.equal(findRow(rows, 'vote', true, 1), rows[0])
  assert.equal(findRow(rows, 'vote', false, 2), null)
  assert.equal(findRow(rows, 'transfer', true, 9), null)
})
test('a row says what the explorer calls it', () => {
  assert.equal(badge(row({ type: 'mm', mmAction: 'LiquidationCall' })).label, 'Liquidation')
  assert.equal(badge(row({ type: 'intent', intentKind: 'swap', intentAction: 'Place' })).label, 'Limit order placed')
  assert.equal(badge(row({ type: 'otc', otcAction: 'Fill', bondSale: { venue: 'otc', kind: 'sale', round: 1 } })).label, 'Bond purchase')
  assert.equal(rowLabel('bil-settle', '18442530').title, 'BIL settle in block 18,442,530')
})
test('a picture never claims an amount or an end that is not known', () => {
  const failed = tell(row({ type: 'dca', dca: true, dcaStatus: 'failed', assetIn: DOT, assetOut: USDT, amountIn: null, amountOut: null, valueUsd: null }))
  assert.equal(failed.state?.word, 'Failed'); assert.equal(failed.value, null)
  assert.ok(failed.picture.kind === 'exchange' && failed.picture.from.raw === null && failed.picture.dashed)
  assert.equal(tell(row({ to: null })).picture.kind, 'words')
  const placed = tell(row({ type: 'intent', intentKind: 'swap', intentAction: 'Place', assetIn: DOT, assetOut: USDT, amountIn: '1', amountOut: '2' })).picture
  assert.ok(placed.kind === 'exchange' && placed.to.least)
})
test('a transfer under way is drawn as far as it got', () => {
  const xcm = (status: 'signed' | 'delivered' | 'failed', more: Partial<Row> = {}) => tell(row({ type: 'xcm', xcmDir: 'out', destChain: 'Solana', asset: DOT, amount: '1', journey: { id: '1', status, sentAt: '2026-12-22T10:00:00Z', receivedAt: status === 'delivered' ? '2026-12-22T10:02:05Z' : null, guardians: { signed: 9, quorum: 13, total: 19 } }, ...more }))
  const way = (t: ReturnType<typeof tell>) => (t.picture.kind === 'flow' ? t.picture.way : null)
  assert.equal(way(xcm('signed')), 'going'); assert.ok(xcm('signed').stats.some(s => s[1] === '9/13'))
  assert.equal(way(xcm('delivered')), 'done'); assert.ok(xcm('delivered').stats.some(s => s[1] === '2m'))
  assert.equal(way(xcm('failed')), 'failed'); assert.equal(way(xcm('delivered', { xcmTrapped: {} })), 'failed')
})
test('times', () => {
  assert.deepEqual([38, 840, 7500, 273_600].map(duration), ['38s', '14m', '2h 5m', '3d 4h'])
  // Two clocks may disagree by seconds: no time taken rather than a negative one.
  assert.equal(took({ sentAt: '2026-12-22T21:40:20Z', receivedAt: '2026-12-22T21:40:18Z' }), null)
})
test('an order\'s progress is its page\'s', () => {
  const executions = { count: 1, totalIn: '250', totalOut: '1' }
  assert.equal(scheduleProgress({ totalAmount: '1000', fundingBalance: null, executions }), .25)
  assert.equal(scheduleProgress({ totalAmount: '0', fundingBalance: '750', executions }), .25)
  assert.equal(scheduleProgress({ totalAmount: '0', fundingBalance: null, executions }), null)
  const order = { seq: 1, amountIn: '100', amountOut: '1', period: 0, timestamp: '' }
  assert.equal(intentProgress({ order: { ...order, kind: 'swap', budget: null }, filledIn: '40', dca: null }), .4)
  assert.equal(intentProgress({ order: { ...order, kind: 'dca', budget: '1000' }, filledIn: '0', dca: { remainingBudget: '900' } }), .1)
  assert.equal(intentProgress({ order: { ...order, kind: 'dca', budget: null }, filledIn: '40', dca: null }), null)
  assert.equal(intentNumber('33166845660863838750555242516370'), '20370')
  assert.ok(achievedSoldFirst({ perOutUsd: 1, perInUsd: 5 })); assert.ok(!achievedSoldFirst({ perOutUsd: 1, perInUsd: .99 }))
})
test('what an event carries', () => {
  const id = `0x${'46ebddef8cd9bb167dc30878d7113b7e168e6f0646beffd77d69d39bad76b47a'}`
  assert.deepEqual(argLines({ who: id, vote: { balance: '5' }, _raw: 1, log: { topics: [id] } }, 3), [['who', displayAddress(id)], ['vote.balance', '5'], ['log.topics', id]])
  assert.deepEqual(argLines(null, 3), [])
  assert.equal(displayAddress(id), who.address)
  assert.equal(displayAddress(`0x45544800${'ab'.repeat(20)}${'0'.repeat(16)}`), `0x${'ab'.repeat(20)}`)
})
test('lists', () => {
  assert.deepEqual(commonest(['a', 'b', 'b'], 1), [['b', 2]])
  const rows = [row({ eventIndex: 1 }), row({ eventIndex: 2 }), row({ eventIndex: 3, type: 'vote' })]
  assert.deepEqual(varied(rows, 2).map(r => r.eventIndex), [1, 3])
})
test('names and amounts at their extremes', () => {
  assert.equal(personName({ ...who, tag: { name: 'Treasury', icon: '🏦', memberCount: 2 } }), 'Treasury·iZU')
  assert.equal(personName({ ...who, accountId: `0x6d6f646c${Buffer.from('py/trsry').toString('hex')}${'0'.repeat(40)}` }), 'py/trsry'); assert.equal(personName(who), null)
  assert.equal(amount('1', 18), '<0.000000001'); assert.equal(amount('0', 18), '0'); assert.equal(big(1.2345e14), '123.45T')
  assert.equal(messageNumber(`73-${'0'.repeat(64)}-120`), '#120'); assert.equal(messageNumber(`0x${'cd'.repeat(32)}`), '0xcdcdcd…cdcd')
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { numbers } from '../src/kit/draw.ts'
import { amount, big, change, day, price, stamp, usd } from '../src/kit/format.ts'

test('dollars and prices keep the digits a reader can use', () => {
  assert.deepEqual([0, 0.004258, 0.42, 12.345, 6453.78, 68_539.5, 848_934_524, 41_934_852, 1_234_567_890, -66_647.6].map(usd), ['$0', '<$0.01', '$0.42', '$12.35', '$6,454', '$68.5k', '$849M', '$41.9M', '$1.23B', '−$66.6k'])
  assert.deepEqual([0.004258, 0.0000000123, 1.5, 1566.51, 11_317_111].map(price), ['0.004258', '0.00000001230', '1.50', '1,566.51', '11,317,111'])
  assert.equal(usd(null), '—'); assert.equal(price(NaN), '—')
})
test('raw units become amounts without floating point', () => {
  assert.equal(amount('4136324956263314736', 18), '4.1363'); assert.equal(amount('25101638254', 6), '25,101'); assert.equal(amount('63802251961770280', 18), '0.0638')
  assert.equal(amount('1000000', 6), '1'); assert.equal(amount('0', 12), '0'); assert.equal(amount('3323152006104284206050', 12), '3.32B')
})
test('changes, counts and dates', () => {
  assert.deepEqual([0.0358, -0.35, 12.5].map(change), ['+3.58%', '−35.0%', '+1,250%']); assert.equal(big(61_331), '61.3k')
  assert.equal(day('2026-12-22 23:59:59'), '22 Dec 2026'); assert.equal(stamp('2026-12-22 21:05:00'), '22 Dec 2026 · 21:05 UTC')
})
test('numbers in copy stand apart from the digits of a name', () => {
  const found = (s: string) => numbers(s).filter((_, i) => i % 2)
  assert.deepEqual(['+3.10% 24H', 'per trade, every 2h 5m', 'Extrinsic 2 in block 18,447,455.', 'paid back 1:1', 'over $50k, below 1.1', '#37917'].map(found), [['+3.10%', '24H'], ['2h', '5m'], ['2', '18,447,455'], ['1:1'], ['$50k', '1.1'], ['#37917']])
  assert.deepEqual(['H2O protocol fee', 'Uniswap v3 pool', '2-Pool-HUSDT', '3rd'].map(found), [[], [], [], []])
})

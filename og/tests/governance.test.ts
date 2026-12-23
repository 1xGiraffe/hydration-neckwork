import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { ayeShare, excerpt, nextMoment, pageTally, realTitle, sides, verdict, writers, type Progress } from '../src/cards/governance.ts'
import { routeFor } from '../src/routes.ts'
import { NotFound } from '../src/upstream.ts'

const real = globalThis.fetch
afterEach(() => { globalThis.fetch = real })
/** The api, answering these paths and nothing else. */
const api = (answers: Record<string, unknown>) => {
  globalThis.fetch = (async (url: string | URL) => { const u = new URL(String(url)), body = answers[u.pathname]; return new Response(JSON.stringify(body ?? {}), { status: body === undefined ? 404 : 200 }) }) as typeof fetch
}
const draw = (path: string) => { const f = routeFor('explorer', path)!; return f.route.draw(f.params, new Date('2026-12-22T10:00:00Z')) }
const account = (address: string) => ({ address, accountId: `0x${address}`, emoji: '🦊' })

test('every page that shows people’s text is kept for minutes only', () => {
  const tip = `/governance/tip/0x${'a'.repeat(64)}@5`
  for (const p of ['/governance', '/discussions', '/discussions/s1', '/referendum/opengov/1', '/referendum/democracy/1', '/governance/motion/tc/1', '/governance/motion/council/1', '/governance/treasury/spend/1', '/governance/treasury/proposal/1', tip]) assert.ok(routeFor('explorer', p)!.route.keepMs! <= 10 * 60_000, p)
  for (const [p, title] of [['/discussions/new', 'Start a discussion'], ['/governance/me', 'My governance'], ['/governance/propose', 'New proposal'], ['/referendum/opengov/0433', 'OpenGov referendum #433'], ['/governance/motion/tc/7', 'Technical committee motion #7']] as const) { const f = routeFor('explorer', p)!; assert.equal(f.route.label(f.params).title, title) }
  for (const p of ['/referendum/other/1', '/governance/motion/tc/x', '/governance/tip/7']) assert.equal(routeFor('explorer', p), null)
})
test('a hidden, a deleted and a missing post name nothing', async () => {
  api({ '/explorer/forum/post/h1': { hidden: true, deleted: false, kind: 'discussion' }, '/explorer/forum/post/h2': { hidden: true, deleted: true }, '/explorer/forum/post/tc:9': { hidden: true } })
  for (const p of ['/discussions/h1', '/discussions/h2', '/discussions/h3', '/governance/motion/tc/9', '/referendum/opengov/99999']) await assert.rejects(draw(p), NotFound, p)
})
test('nobody is drawn for a hidden or deleted comment', () => {
  const c = (a: string, o = {}) => ({ author: { account: account(a), legacyName: null }, hidden: false, deleted: false, replies: [], ...o })
  assert.deepEqual(writers([c('a', { replies: [c('b'), c('x', { hidden: true })] }), c('y', { hidden: true, replies: [c('d')] }), c('a'), { ...c('z'), author: null }]).map(p => p.address), ['a', 'b', 'd'])
})
test('the tally is the one the page shows', () => {
  const v = (n: string) => ({ ayes: n, nays: '0' }), base = { onChainTally: null, liveTally: null, directTally: v('1') }
  assert.equal(pageTally({ ...base, onChainTally: { ...v('3'), final: true }, liveTally: v('2') }).ayes, '3')
  assert.equal(pageTally({ ...base, onChainTally: { ...v('3'), final: false }, liveTally: v('2') }).ayes, '2')
  assert.equal(pageTally({ ...base, onChainTally: { ...v('3'), final: false } }).ayes, '1')
})
test('two shares add up, and a side with votes is never none', () => {
  const of = (ayes: string, nays: string) => { const v = { ayes, nays }, s = ayeShare(v); return s == null ? null : sides(v, s) }
  assert.equal(of('0', '0'), null)
  assert.deepEqual(of('821049946772494790439', '2286141176730206211415'), ['26.4%', '73.6%'])
  assert.deepEqual(of('5', '0'), ['100%', '0%']); assert.deepEqual(of('0', '5'), ['0%', '100%'])
  assert.deepEqual(of('4625054749031372754441', '6978017223153498892'), ['99.85%', '0.15%'])
  assert.deepEqual(of('99999999', '1'), ['>99.99%', '<0.01%']); assert.deepEqual(of('1', '99999999'), ['<0.01%', '>99.99%'])
})
test('a referendum’s word is the page’s', () => {
  const p = (o: Partial<Progress>): Progress => ({ phase: 'deciding', decisionDepositPlaced: true, decisionEndBlock: 200, confirmEndBlock: null, earliestDecisionBlock: null, timeoutBlock: 300, approval: null, support: null, projection: null, ...o })
  assert.equal(verdict('executed', null).word, 'Approved'); assert.equal(verdict('not passed', null).word, 'Rejected'); assert.equal(verdict('timed out', null).word, 'Timed out')
  assert.equal(verdict('deciding', p({ projection: { state: 'short', confirmableAtBlock: null } })).word, 'Failing')
  assert.equal(verdict('submitted', p({ phase: 'preparing', decisionDepositPlaced: false })).word, 'Needs a decision deposit')
  const clock = { headBlock: 100, headTs: '2026-12-22T00:00:00Z', msPerBlock: 864_000 }
  assert.deepEqual(nextMoment(p({}), clock), ['Decision ends', '~23 Dec']); assert.equal(nextMoment(p({ decisionEndBlock: 90 }), clock), null); assert.equal(nextMoment(p({}), null), null)
})
test('a title that only counts is none', () => {
  for (const t of ['Referendum #12', '[Root] Referendum #12', 'Untitled', 'Tech. Comm. motion 463', '你好', '', null]) assert.equal(realTitle(t), null, String(t))
  assert.equal(realTitle('Referendum #476 - upgrade 465'), 'Referendum #476 - upgrade 465')
})
test('a post’s opening is plain words, without addresses', () => {
  assert.equal(excerpt('# Hello\n\n![x](https://a.b/c.png) See [the **plan**](https://a.b) at https://a.b/x\n- one'), 'Hello See the plan at one')
  assert.equal(excerpt('Moved from Subsquare'), '')
})

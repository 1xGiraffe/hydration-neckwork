import type { Canvas } from '@napi-rs/canvas'
import { bars, box, frame, head, measure, pill, stats, text, unfinished, wrap, type G, type Stat } from '../kit/draw.ts'
import { amount, count, day, plain } from '../kit/format.ts'
import { drawFace, drawPerson, personFace, personWidth, type Face, type Person } from '../kit/people.ts'
import { PAD, T, W } from '../kit/theme.ts'
import type { Route } from '../routes.ts'
import { get, NotFound, seg, within } from '../upstream.ts'

type Pallet = 'opengov' | 'democracy'
interface Gauge { currentPerbill: number | null; thresholdPerbill: number }
export interface Progress {
  phase: 'preparing' | 'deciding' | 'confirming'; decisionDepositPlaced: boolean
  decisionEndBlock: number | null; confirmEndBlock: number | null; earliestDecisionBlock: number | null; timeoutBlock: number | null
  approval: Gauge | null; support: Gauge | null; projection: { state: 'passing' | 'on-track' | 'short'; confirmableAtBlock: number | null } | null
}
interface Votes { ayes: string; nays: string }
interface Detail {
  title: string | null; proposer: Person | null; status: string; enactment: string | null; concludedAt: { timestamp: string } | null; asset: { decimals: number }
  onChainTally: (Votes & { final: boolean }) | null; liveTally: Votes | null; directTally: Votes
  voters: { account: Person | null; side: string; removed: boolean }[]; votesTotal: number; trackInfo: { name: string } | null; progress: Progress | null
}
interface Listed { index: number; title: string | null; status: string; enactment: string | null; timestamp: string }
interface Directory { total: number; rows: Listed[] }
interface Overview { active: { index: number; title: string | null; status: string; progress: Progress | null; tally: Votes | null }[] }
interface Clock { headBlock: number; headTs: string; msPerBlock: number }
interface Author { account: Person | null; legacyName: string | null }
type Post = { hidden: true } | { hidden: false; title: string; author: Author; createdAt: string; lastActivityAt: string; commentsCount: number; threadKey: string; body: string }
interface Comment { author: Author | null; hidden: boolean; deleted: boolean; replies: Comment[] }
interface Thread { rows: Comment[] }
interface Discussions { total: number; rows: { title: string; author: Author | null; commentsCount: number }[] }
interface Motion { index: number; threshold: number; ayes: number; call: string | null; status: string }
interface Tip { hash: string; payout: string | null; status: string; beneficiary: Person | null; openedAt: { blockHeight: number } }

// A moderator can hide a post, a title or a comment: what shows people's text is drawn anew after this.
const TEXT_KEEP_MS = 10 * 60_000
// A cold tally takes seconds; past this the card goes out with the title and its author.
const DETAIL_MS = 1_500, EXTRA_MS = 500
const FULL = W - 2 * PAD

const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1)
const spaced = (s: string): string => capital(s.replace(/_/g, ' '))
const NAMES: Record<Pallet, string> = { opengov: 'OpenGov referendum', democracy: 'Democracy referendum' }
/** A title that says more than the number, as api/src/routes/pageTitles.ts tells them apart. */
export const realTitle = (s: string | null | undefined): string | null => {
  const t = plain(s); return !t || /^untitled$/i.test(t) || /^(?:tech\. comm\.|council) motion \d+$/i.test(t) || /^(?:\[[^\]]*\]\s*)?(?:referend(?:um|a)|ref)\.?\s*#?\s*\d+\.?$/i.test(t) ? null : t
}

/** The tally the page shows (explorer-ui/src/utils/referendumVotes.ts): the chain's final one, else its live one, else the indexed votes. */
export const pageTally = (d: Pick<Detail, 'onChainTally' | 'liveTally' | 'directTally'>): Votes => (d.onChainTally?.final ? d.onChainTally : d.liveTally ?? d.directTally)
/** Aye's share of aye and nay in percent, as fine as the chain's own (perbill); null when nothing was counted. */
export function ayeShare({ ayes, nays }: Votes): number | null {
  const a = BigInt(ayes), all = a + BigInt(nays)
  return all ? Number(a * 1_000_000_000n / all) / 1e7 : null
}
const trimmed = (s: string): string => `${s.replace(/\.0+$/, '')}%`
/** A share as the page writes it: to a tenth, and to a hundredth below one percent. */
export const percent = (p: number): string => trimmed(p.toFixed(p < 1 || (p > 99 && p < 99.995) ? 2 : 1))
/** Both shares, adding up to 100; a side with votes is never written as none. */
export function sides(votes: Votes, aye: number): [string, string] {
  if (votes.ayes === '0' || votes.nays === '0') return [`${aye}%`, `${100 - aye}%`]
  if (aye > 99.99) return ['>99.99%', '<0.01%']
  if (aye < .01) return ['<0.01%', '>99.99%']
  const digits = aye < 1 || aye > 99 ? 2 : 1, a = aye.toFixed(digits); return [trimmed(a), trimmed((100 - Number(a)).toFixed(digits))]
}
export interface Verdict { word: string; color: string; ink: string }
const GOOD = { color: T.green, ink: T.greenText }, BAD = { color: T.red, ink: T.redText }, WAIT = { color: T.amber, ink: T.amberText }, OPEN = { color: T.sky, ink: T.sky }, QUIET = { color: T.neutral, ink: T.mid }
/** The page's own word for where a referendum stands (explorer-ui/src/components/gov/Verdict.tsx). */
export function verdict(status: string, p: Progress | null): Verdict {
  if (p) {
    if (p.phase === 'preparing') return { word: p.decisionDepositPlaced ? 'Preparing' : 'Needs a decision deposit', ...WAIT }
    if (p.phase === 'confirming') return { word: 'Confirming', ...GOOD }
    const state = p.projection?.state
    return state === 'passing' ? { word: 'Passing', ...GOOD } : state === 'on-track' ? { word: 'On track to pass', ...OPEN } : state === 'short' ? { word: 'Failing', ...BAD } : { word: 'Deciding', ...OPEN }
  }
  if (/^(approved|executed|passed)$/.test(status)) return { word: 'Approved', ...GOOD }
  if (/^(rejected|not passed|killed|vetoed)$/.test(status)) return { word: /^(killed|vetoed)$/.test(status) ? capital(status) : 'Rejected', ...BAD }
  if (/^(timed out|cancelled)$/.test(status)) return { word: capital(status), ...WAIT }
  return { word: capital(status), ...(/^(submitted|started|deciding|confirming)$/.test(status) ? OPEN : QUIET) }
}
/** The next moment of a running referendum, dated by the api's clock as its page dates it. */
export function nextMoment(p: Progress, clock: Clock | null): [string, string] | null {
  const [what, block] = p.phase === 'confirming' ? ['Passes', p.confirmEndBlock] : p.phase === 'preparing' ? (p.decisionDepositPlaced ? ['Decision opens', p.earliestDecisionBlock] : ['Times out', p.timeoutBlock])
    : p.projection?.state === 'on-track' ? ['Can confirm', p.projection.confirmableAtBlock] : ['Decision ends', p.decisionEndBlock]
  if (!clock || block == null || block <= clock.headBlock) return null
  const grid = 15 * 60_000, basis = Math.round((Date.parse(clock.headTs) - clock.headBlock * clock.msPerBlock) / grid) * grid
  return [what as string, `~${day(basis + block * clock.msPerBlock).replace(/ \d{4}$/, '')}`]
}

/** A title as large as it fits whole: one line at the first size, two at the second, and so on. */
function fitTitle(g: G, s: string, max: number, sizes: readonly number[]): { lines: string[]; size: number } {
  for (const [i, size] of sizes.entries()) { const lines = wrap(g, s, 'title', size, max, i + 2); if (lines.length <= i + 1 && !lines.some(l => l.endsWith('…'))) return { lines, size } }
  const size = sizes.at(-1)!; return { lines: wrap(g, s, 'title', size, max, sizes.length), size }
}
const authorPerson = (a: Author | null | undefined): Person | null =>
  a?.account ?? (plain(a?.legacyName) ? { address: '', label: plain(a!.legacyName) } : null)
/** The people's pictures, by their emoji alone where a picture is slow. */
const faces = (people: readonly Person[]): Promise<Face[]> => Promise.all(people.map(async p =>
  await within(personFace(p), EXTRA_MS) ?? { emoji: p.emoji || '👤', image: null, photo: false, round: !p.tag }))

/** Aye against nay on one bar, its share at each end, the heaviest voters on it, and the bar approval has to reach. */
function split(g: G, share: number | null, votes: Votes, needed: number | null, ayes: readonly Face[], nays: readonly Face[]): void {
  const y = 462, h = 56
  if (share == null) {
    box(g, PAD, y, FULL, h, 28, T.soft, T.line); text(g, 'No votes counted yet', PAD, y - 20, 'body', 32, T.mid); return
  }
  const line = y - 18, aye = PAD + FULL * share / 100
  const [ayeText, nayText] = sides(votes, share)
  let x = PAD + text(g, ayeText, PAD, line, 'monoBold', 52, T.high) + 16
  x += text(g, 'Aye', x, line, 'body', 32, T.mid)
  const nayW = text(g, 'Nay', W - PAD, line, 'body', 32, T.mid, { align: 'right' }) + 16
  text(g, nayText, W - PAD - nayW, line, 'monoBold', 52, T.high, { align: 'right' })
  g.save(); g.beginPath(); g.roundRect(PAD, y, FULL, h, 28); g.clip()
  g.fillStyle = T.red; g.fillRect(PAD, y, FULL, h); g.fillStyle = T.green; g.fillRect(PAD, y, aye - PAD, h)
  if (share > 0 && share < 100) { g.fillStyle = T.bg; g.fillRect(aye - 2, y, 4, h) }
  g.restore()
  const at = needed == null ? null : PAD + FULL * needed / 100, step = 52
  // From each end inward, leaving the bar's mark free.
  const seats = (from: number, by: number, room: number) => Array.from({ length: Math.max(0, Math.floor((room - 8) / step)) }, (_, i) => from + i * by).filter(cx => at == null || Math.abs(cx - at) > 30)
  seats(PAD + 30, step, aye - PAD).slice(0, ayes.length).forEach((cx, i) => drawFace(g, ayes[i]!, cx, y + h / 2, 21))
  seats(W - PAD - 30, -step, W - PAD - aye).slice(0, nays.length).forEach((cx, i) => drawFace(g, nays[i]!, cx, y + h / 2, 21))
  if (at == null || needed == null) return
  box(g, at - 5, y - 5, 10, h + 14, 5, T.high, T.bg, 3); text(g, `needs ${percent(needed)}`, x + 22, line, 'mono', 26, T.low)
}

async function referendum(pallet: Pallet, id: string, now: Date): Promise<Canvas> {
  const n = Number(id), name = `${NAMES[pallet]} #${n}`
  const read = get<Detail>(`/explorer/referendum/${pallet}/${n}?limit=200`), clocked = pallet === 'opengov' ? get<Clock>('/explorer/governance/clock').catch(() => null) : null
  const d = await within(read, DETAIL_MS)
  if (!d) {
    read.catch(() => {})
    // Without a shown description there is no title either: the card in words, and nothing is kept.
    return post(`${pallet}:${n}`, name, now, async (g, q) => opening(g, q.body)).catch(e => { throw e instanceof NotFound ? new Error(`${name} is late`) : e })
  }
  const p = d.progress, tally = pageTally(d), share = ayeShare(tally), v = verdict(d.status, p), side = (s: string) => d.voters.filter(x => x.account && !x.removed && x.side === s).slice(0, 20).map(x => x.account!)
  const [clock, ayes, nays, proposer] = await Promise.all([p && clocked ? within(clocked, EXTRA_MS) : null, faces(side('Aye')), faces(side('Nay')), d.proposer ? faces([d.proposer]) : []])
  const { canvas, g } = frame('explorer', p ? now : d.concludedAt?.timestamp ?? now)
  const real = realTitle(d.title), x = PAD + pill(g, v.word, PAD, 108, v.color, v.ink) + 22
  const track = pallet === 'democracy' ? 'Democracy' : d.trackInfo ? spaced(d.trackInfo.name) : null; let end = x + text(g, `#${n}`, x, 140, 'monoBold', 30, T.high)
  if (track) end += 10 + text(g, `· ${track}`, end + 10, 140, 'body', 30, T.mid)
  if (d.proposer) { const w = drawPerson(g, d.proposer, W - PAD, 140, 28, W - PAD - end - 90, 'right'); drawFace(g, proposer[0]!, W - PAD - w - 34, 130, 22) }
  // The title, centred between the line above and the shares below.
  const { lines, size } = fitTitle(g, real ?? name, FULL, [88, 74, 57, 46]), lead = size * 1.12, top = 278 - lines.length * lead / 2
  lines.forEach((l, i) => text(g, l, PAD, top + size * .84 + i * lead, 'title', size, T.high))
  split(g, share, tally, p?.approval ? p.approval.thresholdPerbill / 1e7 : null, ayes, nays)
  const small: Stat[] = [], s = p?.support
  if (s?.currentPerbill != null) small.push(['Support', `${percent(s.currentPerbill / 1e7)} of ${percent(s.thresholdPerbill / 1e7)}`])
  if (share != null) small.push(['Aye votes', amount(tally.ayes, d.asset.decimals)], ['Nay votes', amount(tally.nays, d.asset.decimals)])
  if (!s) small.push(['Voters', count(d.votesTotal)])
  const next = p ? nextMoment(p, clock) : null
  if (next) small.push(next); else if (d.concludedAt) small.push([/^(?:approved|rejected)$/i.test(v.word) ? 'Decided' : 'Ended', day(d.concludedAt.timestamp)])
  stats(g, small, { veil: false })
  return canvas
}

/** A speech bubble with its tail to the left, `t` px long. */
function bubble(g: G, x: number, y: number, w: number, h: number, tail: number, r = 36, t = 22): void {
  const side = () => { g.beginPath(); g.moveTo(x + 1, tail - t * .8); g.lineTo(x - t, tail); g.lineTo(x + 1, tail + t * .8) }
  box(g, x, y, w, h, r, T.card, T.line); g.fillStyle = T.card; g.fillRect(x - 2, tail - t * .8, 4, t * 1.6)
  side(); g.fill(); g.strokeStyle = T.line; g.lineWidth = 2; g.stroke()
}
/** Who wrote in a thread, in the order they first did; none of a hidden or deleted comment. */
export function writers(rows: readonly Comment[]): Person[] {
  const seen = new Map<string, Person>()
  const walk = (list: readonly Comment[]) => { for (const c of list) { const a = c.author?.account; if (a && !c.hidden && !c.deleted && !seen.has(a.address)) seen.set(a.address, a); walk(c.replies) } }
  walk(rows); return [...seen.values()]
}

/** A post as what its author says, over what came of it. */
async function post(id: string, name: string, now: Date, more: (g: G, p: Extract<Post, { hidden: false }>) => Promise<void> = async () => {}): Promise<Canvas> {
  const p = await get<Post>(`/explorer/forum/post/${seg(id)}`); if (p.hidden) throw new NotFound(id)
  const who = authorPerson(p.author), [face] = await faces([who ?? { address: '' }]), { canvas, g } = frame('explorer', now), x = 238, w = W - PAD - x, inner = w - 80
  drawFace(g, face!, 130, 196, 74); bubble(g, x, 108, w, 304, 196)
  const title = realTitle(p.title), { lines, size } = fitTitle(g, title ?? name, inner, [76, 64, 50, 43]), lead = size * 1.12, top = 260 - (lines.length * lead) / 2
  const [kind = '', num] = title ? name.split(/ (?=[#0])/) : ['Governance']
  text(g, `${kind.toUpperCase()}${num ? ` ${num}` : ''}`, x + 40, 152, 'mono', 22, T.low, { track: 1.5, max: inner })
  lines.forEach((l, i) => text(g, l, x + 40, top + size * .84 + i * lead, 'title', size, T.high))
  const on = day(p.createdAt), dw = text(g, on, x + w - 40, 384, 'mono', 26, T.low, { align: 'right' })
  if (who) drawPerson(g, who, x + 40, 384, 28, inner - dw - 30)
  await more(g, p)
  return canvas
}
const discussion = (id: string, now: Date): Promise<Canvas> => post(id, 'Discussion', now, async (g, p) => {
  const thread = p.commentsCount ? await within(get<Thread>(`/explorer/forum/thread/${seg(p.threadKey)}?sort=old&limit=20`), 1_200).catch(() => null) : null
  await replies(g, p, thread ? writers(thread.rows) : [])
})
/** A post's first words without its markup or addresses; '' when it names the forum it was imported from. */
export function excerpt(body: string): string {
  const s = plain(body.slice(0, 1_500).replace(/<[^>]*>/g, ' ').replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/https?:\/\/\S+/g, ' ').replace(/^\s*(?:#{1,6}|>|[-*+]|\|)\s*/gm, '').replace(/[*_`~|]{1,3}/g, ''))
  return /subsquare/i.test(s) ? '' : s
}
function opening(g: G, body: string, none = ''): void {
  const lines = wrap(g, excerpt(body) || none, 'body', 33, FULL, 3)
  lines.forEach((l, i) => text(g, l, PAD, 480 + i * 47, 'body', 33, T.mid))
}
async function replies(g: G, p: Extract<Post, { hidden: false }>, people: readonly Person[]): Promise<void> {
  if (!p.commentsCount) { opening(g, p.body, 'No comments yet'); return }
  const word = p.commentsCount === 1 ? 'comment' : 'comments', n = count(p.commentsCount)
  const w = Math.max(measure(g, n, 'monoBold', 84), measure(g, word, 'body', 30)), r = 40, step = 92, room = FULL - w - 60
  text(g, n, W - PAD, 516, 'monoBold', 84, T.high, { align: 'right' }); text(g, word, W - PAD, 562, 'body', 30, T.mid, { align: 'right' })
  const shown = people.slice(0, Math.floor((room + step - 2 * r) / step)), drawn = await faces(shown)
  drawn.forEach((f, i) => drawFace(g, f, PAD + r + i * step, 488, r))
  text(g, 'Last active', PAD, 580, 'body', 28, T.mid); text(g, day(p.lastActivityAt), PAD + 160, 580, 'mono', 26, T.high)
}

interface Archive { route: string; prefix: string; label: string }
const RECORDS: readonly Archive[] = [
  { route: 'motion/tc', prefix: 'tc', label: 'Technical committee motion' }, { route: 'motion/council', prefix: 'council', label: 'Council motion' }, { route: 'tip', prefix: 'tip', label: 'Treasury tip' },
  { route: 'treasury/proposal', prefix: 'treasury', label: 'Treasury proposal' }, { route: 'treasury/spend', prefix: 'spend', label: 'Treasury spend' },
  { route: 'democracy/proposal', prefix: 'democracy_proposal', label: 'Democracy proposal' }, { route: 'democracy/external', prefix: 'external', label: 'External proposal' },
]
const recordName = (label: string, id: string): string => `${label} ${id.startsWith('0x') ? `${id.slice(0, 10)}…` : `#${id}`}`
function record(r: Archive, id: string, now: Date): Promise<Canvas> {
  return post(`${r.prefix}:${id}`, recordName(r.label, id), now, async (g, p) => {
    if (r.prefix === 'tc' || r.prefix === 'council') {
      const m = await within(findMotion(r.prefix, id).then(x => x ?? false), 1_200).catch(() => null)
      if (m) return motion(g, m)
      if (m === null) unfinished.add(g.canvas)
    } else if (r.prefix === 'tip') {
      const page = await within(get<{ rows: Tip[] }>('/explorer/governance/tips?offset=0&limit=250'), 1_200).catch(() => null), t = page?.rows.find(x => `${x.hash}@${x.openedAt.blockHeight}` === id)
      if (!page) unfinished.add(g.canvas)
      if (t?.payout) return paid(g, t)
    }
    if (p.commentsCount || p.body) await replies(g, p, [])
  })
}
/** A motion's row, from the few around where its number stands in the newest-first list. */
async function findMotion(body: string, id: string): Promise<Motion | null> {
  const list = (offset: number, limit: number) => get<{ rows: Motion[] }>(`/explorer/governance/motions?body=${body}&offset=${offset}&limit=${limit}`)
  const newest = (await list(0, 1)).rows[0]; if (!newest || !/^\d+$/.test(id)) return null
  return (await list(Math.max(0, newest.index - Number(id) - 20), 40)).rows.find(m => m.index === Number(id)) ?? null
}
/** The committee's ayes as filled seats, of the ones the motion needs. */
function motion(g: G, m: Motion): void {
  const word = capital(m.status), good = /^(approved|executed)$/.test(m.status), tone = good ? GOOD : m.status === 'open' ? OPEN : BAD, seats = Math.max(m.threshold, m.ayes), r = 26
  if (m.call) text(g, m.call, PAD, 462, 'mono', 34, T.high, { max: FULL, minSize: 26 })
  for (let i = 0; i < Math.min(seats, 12); i++) box(g, PAD + i * 64, 506, r * 2, r * 2, r, i < m.ayes ? T.green : undefined, i < m.ayes ? undefined : T.lowest, 3)
  const x = PAD + Math.min(seats, 12) * 64 + 12, w = text(g, `${m.ayes} of ${m.threshold}`, x, 544, 'monoBold', 34, T.high); text(g, 'ayes', x + w + 12, 544, 'body', 30, T.mid)
  const pw = measure(g, word.toUpperCase(), 'monoBold', 24, 1) + 36; pill(g, word, W - PAD - pw, 510, tone.color, tone.ink)
}
async function paid(g: G, t: Tip): Promise<void> {
  const w = text(g, amount(t.payout, 12), PAD, 510, 'monoBold', 76, T.high); text(g, 'HDX', PAD + w + 18, 510, 'bodyMedium', 40, T.mid); text(g, 'Paid by the treasury', PAD, 562, 'body', 30, T.mid)
  if (!t.beneficiary) return
  const pw = personWidth(g, t.beneficiary, 32, 440), [f] = await faces([t.beneficiary]); drawPerson(g, t.beneficiary, W - PAD, 504, 32, 440, 'right'); drawFace(g, f!, W - PAD - pw - 40, 493, 26); text(g, 'received it', W - PAD, 562, 'body', 30, T.mid, { align: 'right' })
}

/** The referenda being decided, or else the latest decisions, over how the last hundred ended. */
async function governance(now: Date): Promise<Canvas> {
  const d = await get<Directory>('/explorer/governance/referenda?pallet=opengov&offset=0&limit=100'), open = d.rows.some(r => /^(submitted|deciding|confirming)$/.test(r.status))
  const live = open ? (await within(get<Overview>('/explorer/governance'), DETAIL_MS))?.active ?? [] : [], { canvas, g } = frame('explorer', now)
  head(g, { title: 'Governance', sub: live.length ? 'Hydration referenda being decided now' : 'The latest Hydration referenda', value: count(d.total), valueNote: 'referenda' })
  const rows = live.length ? live.map(r => ({ ...r, v: verdict(r.status, r.progress), share: r.tally ? ayeShare(r.tally) : null })) : d.rows.map(r => ({ ...r, v: verdict(r.status, null), share: null }))
  rows.slice(0, 3).forEach((r, i) => {
    const y = 278 + i * 84, pw = measure(g, r.v.word.toUpperCase(), 'monoBold', 24, 1) + 36, share = r.share
    box(g, PAD, y, FULL, 72, 22, T.card, T.line)
    if (share != null) { box(g, PAD + 24, y + 58, FULL - 48, 8, 4, T.red); if (share > 0) box(g, PAD + 24, y + 58, (FULL - 48) * share / 100, 8, 4, T.green) }
    const base = y + (share != null ? 40 : 47), n = text(g, `#${r.index}`, PAD + 24, base, 'mono', 26, T.low)
    pill(g, r.v.word, W - PAD - 14 - pw, y + (share != null ? 8 : 14), r.v.color, r.v.ink)
    text(g, realTitle(r.title) ?? `${NAMES.opengov} #${r.index}`, PAD + 24 + n + 18, base, 'title', 32, T.high, { max: FULL - 24 - n - 18 - pw - 34 })
  })
  const last = d.rows.toSorted((a, b) => a.index - b.index), step = (FULL + 3) / last.length
  last.forEach((r, i) => box(g, PAD + i * step, 540, step - 3, 34, 3, verdict(r.status, null).color))
  text(g, `The last ${last.length}, by how they ended`, PAD, 606, 'body', 25, T.mid)
  return canvas
}
async function discussions(now: Date): Promise<Canvas> {
  const d = await get<Discussions>('/explorer/forum/discussions?limit=20'), rows = d.rows.slice(0, 4), drawn = await faces(rows.map(r => authorPerson(r.author) ?? { address: '' })), { canvas, g } = frame('explorer', now)
  head(g, { title: 'Discussions', sub: 'The Hydration governance forum', value: count(d.total) })
  rows.forEach((r, i) => {
    const y = 276 + i * 82, x = PAD + 90, w = W - PAD - x; drawFace(g, drawn[i]!, PAD + 32, y + 34, 32); bubble(g, x, y, w, 68, y + 34, 22, 14)
    const n = text(g, count(r.commentsCount), W - PAD - 28, y + 45, 'monoBold', 28, T.high, { align: 'right' }); text(g, '💬', W - PAD - 28 - n - 12, y + 45, 'emoji', 26, T.high, { align: 'right' })
    text(g, plain(r.title) || 'Untitled', x + 28, y + 45, 'title', 30, T.high, { max: w - 28 - 28 - n - 80 })
  })
  return canvas
}

const STEPS = ['Describe', 'The call', 'Preimage', 'Track', 'Submit']
/** The page's five steps on one line. */
async function propose(): Promise<Canvas> {
  const { canvas, g } = frame('explorer'), y = 430, r = 52, first = PAD + r + 14, step = (FULL - 2 * r - 28) / (STEPS.length - 1)
  text(g, 'New proposal', PAD, 206, 'title', 92, T.high); text(g, 'Describe it, build the call, submit it as a referendum', PAD, 264, 'body', 34, T.mid)
  g.fillStyle = `${T.accent}66`; g.fillRect(first, y - 3, 4 * step, 6)
  STEPS.forEach((s, i) => { const x = first + i * step; box(g, x - r, y - r, 2 * r, 2 * r, r, i ? T.card : T.accent, T.accent, 4); text(g, String(i + 1), x, y + 17, 'monoBold', 48, i ? T.accentText : T.card, { align: 'center' }); text(g, s, x, y + 104, 'bodyMedium', 30, T.high, { align: 'center' }) })
  return canvas
}
/** What a vote weighs at each conviction, and for how long it locks. */
async function mine(): Promise<Canvas> {
  const { convictions: all } = await get<{ convictions: { multiplierTenths: number; lockDays: number }[] }>('/explorer/governance/convictions'), { canvas, g } = frame('explorer')
  head(g, { title: 'My governance', sub: 'Votes to cast, HDX locked and when it frees' })
  const step = FULL / all.length
  bars(g, all.map(c => c.multiplierTenths), { y: 330, h: 210 })
  all.forEach((c, i) => {
    const x = PAD + (i + .5) * step - 2, top = 540 - c.multiplierTenths / 60 * 210
    text(g, `${c.multiplierTenths / 10}×`, x, top - 14, 'monoBold', 34, T.high, { align: 'center' }); text(g, c.lockDays ? `${Math.round(c.lockDays)} days` : 'no lock', x, 582, 'mono', 24, T.mid, { align: 'center' })
  })
  return canvas
}
async function write(): Promise<Canvas> {
  const { canvas, g } = frame('explorer'), x = 238
  drawFace(g, { emoji: '✍️', image: null, photo: false, round: true }, 130, 300, 74); bubble(g, x, 130, W - PAD - x, 400, 300)
  text(g, 'Start a discussion', x + 52, 262, 'title', 80, T.high, { max: W - PAD - x - 104 })
  const lines = ['An idea before it becomes a referendum,', 'a question for the community, or a debate']; lines.forEach((l, i) => text(g, l, x + 52, 350 + i * 52, 'body', 38, T.mid))
  box(g, x + 52, 436, 5, 48, 2, T.accent)
  return canvas
}

const at = (path: string, title: string, sub: string, draw: (now: Date) => Promise<Canvas>, keepMs?: number): Route => ({ site: 'explorer', path: new RegExp(`^${path}$`), keepMs, label: () => ({ title, sub }), draw: (_p, now) => draw(now) })
export const governanceRoutes: Route[] = [
  at('/governance', 'Governance', 'Hydration referenda, the technical committee and the forum', governance, TEXT_KEEP_MS),
  at('/discussions', 'Discussions', 'The Hydration governance forum', discussions, TEXT_KEEP_MS),
  at('/governance/propose', 'New proposal', 'Describe it, build the call, submit it as a referendum', propose),
  at('/governance/me', 'My governance', 'Votes to cast, HDX locked and when it frees', mine),
  at('/discussions/new', 'Start a discussion', 'In the Hydration governance forum', write),
  { site: 'explorer', path: /^\/referendum\/(opengov|democracy)\/(\d{1,9})$/, keepMs: TEXT_KEEP_MS, label: ([p, n = '']) => ({ title: `${NAMES[p as Pallet]} #${Number(n)}`, sub: 'The proposal, its votes and where it stands on Hydration' }), draw: ([p, n = ''], now) => referendum(p as Pallet, n, now) },
  { site: 'explorer', path: /^\/discussions\/([A-Za-z0-9]{1,40})$/, keepMs: TEXT_KEEP_MS, label: () => ({ title: 'Discussion', sub: 'In the Hydration governance forum' }), draw: ([id = ''], now) => discussion(id, now) },
  ...RECORDS.map((r): Route => ({ site: 'explorer', path: new RegExp(`^/governance/${r.route}/(${r.route === 'tip' || r.route === 'democracy/external' ? '' : '\\d{1,9}|'}0x[0-9a-f]{64}@\\d{1,10})$`), keepMs: TEXT_KEEP_MS, label: ([id = '']) => ({ title: recordName(r.label, id), sub: 'From the archive of Hydration governance' }), draw: ([id = ''], now) => record(r, id, now) })),
]

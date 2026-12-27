import type { Canvas } from '@napi-rs/canvas'
import { address, area, box, changeNote, frame, head, measure, pill, stats, text, unfinished, words, wrap, type G, type Stat } from '../kit/draw.ts'
import { emojiName } from '../kit/emojiNames.ts'
import { count, month, plain, shortAddress, usd, utc } from '../kit/format.ts'
import { accountFace, drawFace, isPallet, tagFace, type Face } from '../kit/people.ts'
import { H, PAD, T, W } from '../kit/theme.ts'
import type { Route } from '../routes.ts'
import { get, NotFound, seg, within } from '../upstream.ts'

interface Tag { tagId: string; name: string; icon: string; memberCount: number }
interface Ref {
  accountId: string; address: string; emoji: string; emojiName?: string; emojiUrl?: string; isContract?: boolean; contractName?: string
  tag: { name: string } | null; identity: { display: string } | null; profile: { name: string; avatarVersion: number } | null
}
interface Values {
  portfolioUsd: number; portfolioExHdxUsd?: number; tradingVolumeUsd?: number; liquidationVolumeUsd?: number; revenueUsd?: number; userRevenueUsd?: number | null
  moneyMarket: { totalDebtBase: string; custody?: unknown }[]; balances: unknown[]
}
interface Series { portfolioSeries: number[]; portfolioDates: string[] }
interface Detail extends Values { proxy?: { isPure: unknown } | null; multisig?: { threshold: number; signatories: unknown[] } | null }
interface TagDetail extends Values, Series { name: string; icon: string; members: Ref[]; foreignMembers?: (Ref & { foreign?: { chain: string } })[]; balanceHistory?: unknown }
interface List { listId: string; name: string; note: string; tagCount: number; accountCount: number; subscriberCount: number; owner: Ref }
interface Directory { total: number; rows: { account: Ref | null; tag: Tag | null; portfolioUsd: number | null }[] }
interface Contracts { total: number; contracts: { account: Ref }[] }

const DAY_MS = 86_400_000
// How long a card waits for the account's detail (seconds when cold). Its history alone already
// carries the value and the chart; the detail adds the small figures.
const DETAIL_MS = 1_900
const LIST_KEEP_MS = DAY_MS

const many = (n: number, what: string): string => `${count(n)} ${what}${n === 1 ? '' : 's'}`
/** An account's name in the order of its page's title; null for one that goes by its emoji. */
export const givenName = (r: Ref): string | null => plain(r.contractName || r.profile?.name || r.identity?.display || r.tag?.name) || null
const hasName = (r: Ref): boolean => !!(r.contractName || r.profile?.name || r.identity?.display || r.tag?.name)
/** The name on the card: given, else the emoji's; `Account` for a name none of the fonts can write. */
const goesBy = (r: Ref): string => givenName(r) ?? ((hasName(r) ? null : plain(r.emojiName) || emojiName(r.emoji)) || 'Account')
const owned = (l: List): string => { const n = goesBy(l.owner); return n === 'Account' ? shortAddress(l.owner.address) : n }
/** Debt in every money market, as the page takes it off the Value (its moneyMarketDebtUsd). */
export const debtUsd = (v: Values): number => v.moneyMarket.reduce((sum, m) => sum + (m.custody ? 0 : Number(m.totalDebtBase) / 1e8), 0)

/**
 * The change the page's Value card states over 30 days (else 12 months), as a fraction: against
 * the newest point at least that old, and nothing against dust, an old gap or a first funding.
 */
export function valueChange({ portfolioSeries: values, portfolioDates: dates }: Series): { change: number; over: string } | null {
  const last = values.at(-1); if (!last || !(last > 0) || dates.length !== values.length) return null
  const end = utc(dates.at(-1)!).getTime()
  for (const [days, over] of [[30, '30D'], [365, '12M']] as const) {
    const target = end - days * DAY_MS, i = dates.findLastIndex((d, j) => j < dates.length - 1 && utc(d).getTime() <= target)
    if (i < 0 || target - utc(dates[i]!).getTime() > Math.max(2, days / 2) * DAY_MS) continue
    const base = values[i]!; if (base >= 1 && last / base <= 20) return { change: last / base - 1, over }
  }
  return null
}
/** The page's header tiles, most telling first; a tile the page leaves out is left out here. */
function figures(v: Values | null, since: string | undefined): Stat[] {
  const out: Stat[] = []
  if (v) {
    const debt = debtUsd(v)
    if (v.portfolioExHdxUsd != null) out.push(['Value without HDX', usd(v.portfolioExHdxUsd - debt)])
    if ((v.tradingVolumeUsd ?? 0) > 0) out.push(['Trading', usd(v.tradingVolumeUsd)])
    if (debt >= .01) out.push(['Borrowed', usd(debt)])
    if (v.userRevenueUsd) out.push(['User revenue', usd(v.userRevenueUsd), v.userRevenueUsd < 0 ? T.redText : undefined])
    if ((v.revenueUsd ?? 0) >= .01) out.push(['Protocol revenue', usd(v.revenueUsd)])
    if ((v.liquidationVolumeUsd ?? 0) > 0) out.push(['Liquidation', usd(v.liquidationVolumeUsd)])
  }
  if (since && out.length < 4) out.push(['Since', month(since)])
  return out.slice(0, 4)
}

const NAME_X = 232
/** The top row of an account or a tag, with room `under` the name for a line; returns that line's baseline. */
function top(g: G, f: Face, name: string, value: number | null | undefined, moved: ReturnType<typeof valueChange>, under = true): number {
  drawFace(g, f, 130, 190, 74)
  const figure = value === undefined ? '' : usd(value), max = W - PAD - NAME_X - measure(g, figure, 'monoBold', 72) - 40, y = under ? 184 : 212
  text(g, figure, W - PAD, y, 'monoBold', 72, T.high, { align: 'right' })
  const note = changeNote(moved?.change, moved?.over ?? ''); if (note.valueNote) words(g, note.valueNote, W - PAD, 234, 30, note.valueColor!, { font: 'bodyMedium', align: 'right' })
  // A name too long for one line takes two.
  const lines = measure(g, name, 'title', 52) <= max ? [name] : wrap(g, name, 'title', 46, max, 2)
  if (lines.length === 1) { text(g, name, NAME_X, y, 'title', 72, T.high, { max, minSize: 40 }); return 234 }
  lines.forEach((l, i) => text(g, l, NAME_X, y - 30 + i * 50, 'title', 46, T.high)); return 254
}
/** The value history as the page's chart colours it: green when it ends above its start, red below. */
const history = (g: G, s: Series): void => area(g, s.portfolioSeries, { color: s.portfolioSeries.at(-1)! >= s.portfolioSeries[0]! ? T.green : T.red })

async function account([input = '']: string[], now: Date): Promise<Canvas> {
  const [ref] = await get<(Ref | null)[]>(`/explorer/account-refs?addresses=${seg(input)}`); if (!ref) throw new NotFound(input)
  const path = `/explorer/address/${seg(ref.address)}`
  const [detail, series, picture] = await Promise.all([within(get<Detail>(path), DETAIL_MS), get<Series>(`${path}/history?series=1`), accountFace(ref)])
  const { canvas, g } = frame('explorer', now), value = detail ? detail.portfolioUsd - debtUsd(detail) : series.portfolioSeries.at(-1) ?? null
  const kind = ref.isContract ? 'contract' : detail?.multisig ? `${detail.multisig.threshold}/${detail.multisig.signatories.length} multisig` : detail?.proxy?.isPure ? 'pure proxy' : isPallet(ref.accountId) ? 'pallet account' : null
  const charted = series.portfolioSeries.length > 1, y = top(g, picture, goesBy(ref), value, valueChange(series), charted || !!kind)
  // Without a chart the card's picture is the address itself, in full.
  let x = NAME_X; if (charted) x += address(g, ref.address, NAME_X + 2, y) + 22
  if (kind) pill(g, kind, x, y - 32, T.neutral, T.mid)
  if (charted) history(g, series)
  const small = figures(detail, charted ? series.portfolioDates[0] : undefined)
  if (!charted) fullAddress(g, ref.address, detail && !detail.balances.length && !small.length ? 'Nothing held on Hydration yet' : null)
  stats(g, small); if (!detail) unfinished.add(canvas)
  return canvas
}
function fullAddress(g: G, a: string, note: string | null): void {
  const half = Math.ceil(a.length / 2), size = Math.min(78, (W - 2 * PAD - 88) / half / .6)
  box(g, PAD, 304, W - 2 * PAD, 206, 32, T.card, T.line)
  text(g, a.slice(0, half), PAD + 44, 387, 'mono', size, T.sky)
  const w = text(g, a.slice(half, -3), PAD + 44, 475, 'mono', size, T.sky); text(g, a.slice(-3), PAD + 44 + w, 475, 'mono', size, T.high)
  if (note) text(g, note, PAD, 572, 'body', 34, T.mid)
}

async function tag(path: string, now: Date): Promise<Canvas> {
  const d = await get<TagDetail>(path); delete d.balanceHistory // Megabytes the card has no use for, else kept with the answer.
  const { canvas, g } = frame('explorer', now), y = top(g, await tagFace(d.icon), plain(d.name) || 'Tag', d.members.length ? d.portfolioUsd - debtUsd(d) : undefined, valueChange(d))
  // Addresses on other chains are counted, as on the page; no figure includes them.
  const elsewhere = d.foreignMembers ?? [], all = [...d.members, ...elsewhere]
  let x = NAME_X + 2; for (const m of all.slice(0, 7)) x += text(g, m.emoji, x, y + 2, 'emoji', 32, T.high) + 6
  words(g, many(all.length, 'account'), x + (all.length ? 10 : 0), y, 28, T.mid)
  const charted = d.portfolioSeries.length > 1, small = figures(d, charted ? d.portfolioDates[0] : undefined)
  if (charted) history(g, d)
  else if (d.members.length === 1) fullAddress(g, d.members[0]!.address, small.length ? null : 'Nothing held on Hydration yet')
  else text(g, elsewhere.length && !d.members.length ? `On ${[...new Set(elsewhere.map(m => m.foreign?.chain))].join(' and ')}` : 'No history on Hydration yet', PAD, 420, 'body', 36, T.mid)
  stats(g, small)
  return canvas
}

/** The largest holders as the directory ranks them, each bar carrying its emoji. */
async function accounts(now: Date): Promise<Canvas> {
  const d = await get<Directory>('/explorer/accounts?offset=0&limit=50&sort=value'), rows = d.rows.filter(r => (r.portfolioUsd ?? 0) > 0).slice(0, 11)
  const faces = await Promise.all(rows.map(r => (r.tag ? tagFace(r.tag.icon) : accountFace(r.account!)))), { canvas, g } = frame('explorer', now)
  head(g, { title: 'Accounts', sub: 'Everyone on Hydration, by value', value: count(d.total) })
  const most = Math.max(...rows.map(r => r.portfolioUsd!)), r = 38, step = (W - 2 * PAD - 2 * r) / Math.max(1, rows.length - 1)
  rows.forEach((row, i) => {
    const cx = PAD + r + i * step, h = Math.max(8, row.portfolioUsd! / most * 224)
    box(g, cx - r, H - h, r * 2, h, [18, 18, 0, 0], i < 3 ? T.accent : `${T.accent}66`)
    drawFace(g, faces[i]!, cx, H - h - r - 14, r)
  })
  return canvas
}
/** Every built-in tag's icon. */
async function tagField(now: Date): Promise<Canvas> {
  const tags = await get<Tag[]>('/explorer/tags'), faces = await Promise.all(tags.map(t => tagFace(t.icon))), { canvas, g } = frame('explorer', now)
  head(g, { title: 'Hydration tags', sub: 'Pools, treasuries, pots and exchanges by name', value: count(tags.length) })
  const { cols, size } = grid(tags.length, W - 2 * PAD, 300), step = (W - 2 * PAD - size) / Math.max(1, cols - 1)
  faces.forEach((f, i) => drawFace(g, f, PAD + size / 2 + (i % cols) * step, 288 + size / 2 + Math.floor(i / cols) * step, size / 2))
  return canvas
}
/** Columns and tile size for `n` squares in a box, with a gap of a quarter tile. */
export function grid(n: number, w: number, h: number): { cols: number; size: number } {
  for (let cols = 6; ; cols++) { const size = w / (cols * 1.25 - .25); if (Math.ceil(n / cols) * size * 1.25 - size * .25 <= h) return { cols, size } }
}
/** The largest tags by name, as the pills the explorer sets them in. */
async function tagCloud(now: Date): Promise<Canvas> {
  const [tags, lists] = await Promise.all([get<Tag[]>('/explorer/tags'), get<List[]>('/explorer/lists')]), { canvas, g } = frame('explorer', now)
  head(g, { title: 'Tags', sub: `Accounts by name, and ${many(lists.length, 'public list')}`, value: count(tags.length) })
  const shown = tags.toSorted((a, b) => b.memberCount - a.memberCount), faces = await Promise.all(shown.map(t => tagFace(t.icon)))
  let x = PAD, y = 290
  for (const [i, t] of shown.entries()) {
    const w = 78 + measure(g, t.name, 'bodyMedium', 32) + 28
    if (x + w > W - PAD) { x = PAD; y += 82 } if (y > 540) break
    box(g, x, y, w, 66, 33, T.card, T.line); drawFace(g, faces[i]!, x + 37, y + 33, 24); text(g, t.name, x + 74, y + 44, 'bodyMedium', 32, T.high); x += w + 16
  }
  return canvas
}
async function lists(now: Date): Promise<Canvas> {
  const [all, tags] = await Promise.all([get<List[]>('/explorer/lists'), get<Tag[]>('/explorer/tags')]), { canvas, g } = frame('explorer', now)
  head(g, { title: 'Public lists', sub: 'Accounts named and shared by the community', value: count(all.length) })
  const rows = [{ name: 'Hydration tags', by: 'the built-in directory', tags: tags.length, accounts: tags.reduce((n, t) => n + t.memberCount, 0) },
    ...all.slice(0, 2).map(l => ({ name: plain(l.name) || 'List', by: `by ${owned(l)}`, tags: l.tagCount, accounts: l.accountCount }))]
  rows.forEach((r, i) => {
    const y = 286 + i * 108; box(g, PAD, y, W - 2 * PAD, 94, 26, T.card, T.line)
    const figure = `${many(r.tags, 'tag')} · ${many(r.accounts, 'account')}`, fw = words(g, figure, W - PAD - 32, y + 57, 26, T.mid, { align: 'right' })
    const max = W - 2 * PAD - 64 - fw - 40, w = text(g, r.name, PAD + 32, y + 60, 'title', 40, T.high, { max }); if (max - w > 180) text(g, r.by, PAD + 32 + w + 18, y + 59, 'body', 27, T.low, { max: max - w - 18 })
  })
  return canvas
}
async function list([id = '']: string[], now: Date): Promise<Canvas> {
  const d = await get<List>(`/explorer/list/${seg(id)}`), owner = await accountFace(d.owner), { canvas, g } = frame('explorer', now), name = plain(d.name) || 'Account list'
  text(g, name, PAD, 190, 'title', 84, T.high, { max: W - 2 * PAD, minSize: 52 })
  drawFace(g, owner, PAD + 26, 250, 26); text(g, `List by ${owned(d)}`, PAD + 68, 261, 'body', 32, T.mid, { max: W - 2 * PAD - 68 })
  const note = plain(d.note); if (note) text(g, note, PAD, 338, 'body', 34, T.high, { max: W - 2 * PAD })
  const w = (W - 2 * PAD - 48) / 3
  for (const [i, [n, what]] of ([[d.tagCount, 'tag'], [d.accountCount, 'account'], [d.subscriberCount, 'subscriber']] as const).entries()) {
    const x = PAD + i * (w + 24); box(g, x, 384, w, 190, 32, T.card, T.line)
    text(g, count(n), x + 36, 484, 'monoBold', 84, T.high, { max: w - 72, minSize: 48 }); text(g, `${what}${n === 1 ? '' : 's'}`, x + 38, 536, 'body', 32, T.mid)
  }
  return canvas
}
/** The names of the contracts that hold the most, set as the source they are. */
async function contracts(now: Date): Promise<Canvas> {
  const d = await get<Contracts>('/explorer/contracts?offset=0&limit=50&sort=value'), { canvas, g } = frame('explorer', now)
  head(g, { title: 'Contracts', sub: 'Deployed on Hydration’s EVM', value: count(d.total) })
  const names = contractNames(d.contracts.map(c => c.account.contractName)).slice(0, 5), y = 286
  box(g, PAD, y, W - 2 * PAD, H - y + 40, 32, T.card, T.line)
  names.forEach((n, i) => {
    const at = y + 66 + i * 60; text(g, String(i + 1), PAD + 62, at, 'mono', 32, T.lowest, { align: 'right' })
    let x = PAD + 100; x += text(g, 'contract ', x, at, 'mono', 32, T.accentText); x += text(g, n, x, at, 'monoBold', 32, T.sky, { max: 700 }); text(g, ' { … }', x, at, 'mono', 32, T.low)
  })
  return canvas
}
/** Distinct source names, without "(proxy)" and the labels made of an address. */
export const contractNames = (labels: readonly (string | undefined)[]): string[] =>
  [...new Set(labels.map(l => l?.replace(/ \((?:proxy|implementation)\)$/, '') ?? '').filter(l => /^[A-Za-z_$][\w$]*$/.test(l)))]

const ADDRESS = '[1-9A-HJ-NP-Za-km-z]{30,50}|0x[0-9a-fA-F]{40}|0x[0-9a-fA-F]{64}', UUID = '[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}'
const at = (path: string, title: string, sub: string, draw: (now: Date) => Promise<Canvas>): Route => ({ site: 'explorer', path: new RegExp(`^${path}$`), label: () => ({ title, sub }), draw: (_p, now) => draw(now) })
const spoken = (id: string): string => plain(id.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' '))
export const accountRoutes: Route[] = [
  { site: 'explorer', path: new RegExp(`^/account/(${ADDRESS})$`), label: ([a = '']) => ({ title: 'Hydration account', sub: shortAddress(a) }), draw: account },
  // A list's tag and a list are written by people, and can stop being public.
  { site: 'explorer', path: new RegExp(`^/tag/(${UUID})$`), keepMs: LIST_KEEP_MS, label: () => ({ title: 'Tagged accounts', sub: 'From a public list on Hydration' }), draw: ([id = ''], now) => tag(`/explorer/list-tag/${seg(id)}`, now) },
  { site: 'explorer', path: /^\/tag\/([a-z0-9-]+)$/, label: ([id = '']) => ({ title: spoken(id), sub: 'Tagged accounts on Hydration' }), draw: ([id = ''], now) => tag(`/explorer/tag/${seg(id)}`, now) },
  { site: 'explorer', path: /^\/list\/([A-Za-z0-9_-]+)$/, keepMs: LIST_KEEP_MS, label: () => ({ title: 'Account list', sub: 'Accounts named and shared on Hydration' }), draw: list },
  at('/accounts', 'Accounts', 'Everyone on Hydration, by value', accounts),
  at('/tags', 'Tags', 'Accounts by name, and public lists', tagCloud),
  at('/tags/hydration', 'Hydration tags', 'Pools, treasuries, pots and exchanges by name', tagField),
  at('/lists', 'Public lists', 'Accounts named and shared by the community', lists),
  at('/contracts', 'Contracts', 'Deployed on Hydration’s EVM', contracts),
]

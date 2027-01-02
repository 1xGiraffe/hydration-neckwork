import type { Canvas } from '@napi-rs/canvas'
import { count } from '../kit/format.ts'
import type { Person } from '../kit/people.ts'
import { T } from '../kit/theme.ts'
import type { Route } from '../routes.ts'
import { get, NotFound } from '../upstream.ts'
import { journeyState, tell, took, type Asset, type End, type Journey, type Row } from './activityRows.ts'
import { chainRoutes } from './chain.ts'
import { orderRoutes } from './orders.ts'
import { rowCard, type Hop, type Step } from './rowCard.ts'

interface Trade { blockHeight: number; timestamp: string; success: boolean; finalized?: boolean; who: Person | null; venue: string; direction: string; assetIn: Asset; assetOut: Asset; amountIn: string; amountOut: string; valueUsd: number | null; route: Hop[]; dca: boolean; bondSale?: Row['bondSale']; iceIntents?: { owner: Person | null }[] }
async function trade([height = '', e = '', index = '']: string[]): Promise<Canvas> {
  const d = await get<Trade>(`/explorer/trade${e ? '-event' : ''}/${height}/${index}`)
  const t = tell({ ...d, type: 'trade', extrinsicIndex: null }), hops = d.route.length
  return rowCard(t, { route: d.route, note: hops > 1 ? `${hops} hops` : hops ? undefined : `via ${d.venue}` })
}

// The rows a page name may resolve to (explorer-ui's SLUG_TYPES): the api classifies, the name is only an address.
const TYPES: Record<string, readonly string[]> = {
  transfer: ['transfer'], 'cross-chain': ['xcm'], 'cross-chain-swap': ['xcswap'], staking: ['staking'], vote: ['vote'], 'claim-rewards': ['liquidity', 'mm'],
  ...Object.fromEntries(['add-liquidity', 'remove-liquidity', 'create-pool', 'destroy-pool', 'claim-referral-rewards', 'collect-fees', 'rebalance', 'compound'].map(s => [s, ['liquidity']])),
  ...Object.fromEntries(['lend', 'withdraw', 'borrow', 'repay', 'liquidate'].map(s => [s, ['mm']])),
  ...Object.fromEntries(['otc-place', 'otc-pull', 'otc-fill'].map(s => [s, ['otc']])), 'bond-issue': ['bond'], 'bond-redeem': ['bond'],
  ...Object.fromEntries(['place', 'fill', 'cancel', 'expire', 'dca-trade'].map(s => [`intent-${s}`, ['intent']])),
  ...Object.fromEntries(['deposit', 'withdraw', 'unwind', 'settle', 'claim', 'claim-surplus', 'harvest', 'rebalance', 'delever', 'lever', 'unlever'].map(s => [`juicer-${s}`, ['juicer']])),
  ...Object.fromEntries(['deposit', 'redeem', 'cancel', 'settle', 'claim', 'reinvest', 'interest', 'principal', 'draw', 'repay'].map(s => [`bil-${s}`, ['bil']])),
}
export const SLUGS: readonly string[] = ['swap', 'dca', ...Object.keys(TYPES)]
/** The row a page's id names among its block's rows, as the page finds it: by event or extrinsic, in its own family first. */
export function findRow(rows: readonly Row[], slug: string, byEvent: boolean, index: number): Row | null {
  const at = rows.filter(r => (byEvent ? r.eventIndex : r.extrinsicIndex) === index)
  return at.find(r => TYPES[slug]?.includes(r.type)) ?? (byEvent ? at[0] ?? null : null)
}
async function activityRow([slug = '', height = '', e = '', index = '']: string[]): Promise<Canvas> {
  const rows = await get<Row[]>(`/explorer/block/${height}/activity`); let row = findRow(rows, slug, !!e, Number(index))
  if (!row && e) {
    // An event that is part of a larger act belongs to the one act of its extrinsic.
    const { extrinsicIndex } = await get<{ extrinsicIndex: number | null }>(`/explorer/event/${height}/${index}`), owners = extrinsicIndex == null ? [] : rows.filter(r => r.extrinsicIndex === extrinsicIndex)
    if (owners.length === 1) row = owners[0]!
  }
  if (!row) throw new NotFound(`${slug}/${height}-${e}${index}`)
  return rowCard(tell(row))
}

/** A journey's short id, as its page writes it: the sequence of a Wormhole message, else both ends of its hash. */
export const messageNumber = (id: string): string => (/^0x/.test(id) ? `${id.slice(0, 8)}…${id.slice(-4)}` : `#${id.split('/').at(-1)}`)
interface JourneyEnd { chain: string; parachainId: number | null; account: Person | null; local: Person | null }
interface JourneyDetail extends Journey { bridge: string | null; from: JourneyEnd; to: JourneyEnd; assets: { asset: Asset | null; amount: string; valueUsd: number | null }[]; steps: Step[] }
/** A transfer by any id it has: as the activity it is here, else by its message's own timeline. */
async function journey([id = '']: string[]): Promise<Canvas> {
  const { journey: d, activity } = await get<{ journey: JourneyDetail | null; activity: { blockHeight: number; eventIndex: number } | null }>(`/explorer/cross-chain/${id.toLowerCase()}`)
  if (!d) return activityRow(['cross-chain', String(activity!.blockHeight), 'e', String(activity!.eventIndex)])
  const a = d.assets.find(x => x.asset), time = took(d)
  const at = (e: JourneyEnd): End => ({ at: { chain: e.chain, parachainId: e.parachainId, account: e.local ?? e.account } }), sent = d.sentAt ?? d.steps[0]?.at ?? new Date().toISOString()
  return rowCard({
    label: 'Cross-chain transfer', color: T.xcm, note: d.bridge ? `via ${d.bridge}` : undefined, state: journeyState(d.status), who: null, role: '', at: d.receivedAt ?? sent, value: d.assets.length === 1 ? a?.valueUsd ?? null : null,
    stats: [...(d.guardians ? [['Signatures', `${d.guardians.signed}/${d.guardians.quorum}`] as const] : []), ...(time ? [['Took', time] as const] : []), ['Message', messageNumber(d.id)]].map(([k, v]) => [k, v] as [string, string]),
    picture: a?.asset ? { kind: 'flow', from: at(d.from), to: at(d.to), legs: [{ asset: a.asset, raw: a.amount }], way: d.status === 'delivered' ? 'done' : d.status === 'failed' || d.status === 'dropped' ? 'failed' : 'going' } : { kind: 'words' },
  }, { steps: d.steps })
}

const NAMES: Record<string, string> = {
  swap: 'Swap', dca: 'DCA trade', transfer: 'Transfer', 'cross-chain': 'Cross-chain transfer', 'cross-chain-swap': 'Cross-chain swap', 'claim-rewards': 'Reward claim', rebalance: 'Vault rebalance', compound: 'Vault compound',
  'create-pool': 'New pool', 'destroy-pool': 'Pool closed', lend: 'Money market supply', withdraw: 'Money market withdrawal', borrow: 'Money market loan', repay: 'Loan repayment', liquidate: 'Liquidation', staking: 'Staking', vote: 'Governance vote',
  'otc-place': 'OTC order placed', 'otc-pull': 'OTC order pulled', 'otc-fill': 'OTC order filled', 'bond-issue': 'Bond issued', 'bond-redeem': 'Bond redeemed',
  'intent-place': 'Limit order placed', 'intent-fill': 'Limit order filled', 'intent-cancel': 'Limit order cancelled', 'intent-expire': 'Limit order expired', 'intent-dca-trade': 'DCA intent trade',
}
/** "Swap in block 18,447,455". */
export const rowLabel = (slug: string, height: string): { title: string; sub: string } => {
  const s = slug.replace(/^bil-/, 'BIL ').replaceAll('-', ' ')
  return { title: `${NAMES[slug] ?? s.replace(/^./, c => c.toUpperCase())} in block ${count(Number(height))}`, sub: 'What moved, between whom and what it was worth' }
}
const ROW_SLUGS = Object.keys(TYPES).sort((a, b) => b.length - a.length).join('|')
export const activityRoutes: Route[] = [
  { site: 'explorer', path: /^\/swap\/(\d{1,15})-(e?)(\d{1,9})$/, label: ([h]) => rowLabel('swap', h!), draw: trade },
  { site: 'explorer', path: new RegExp(`^/(${ROW_SLUGS})/(\\d{1,15})-(e?)(\\d{1,9})$`), label: ([s, h]) => rowLabel(s!, h!), draw: activityRow },
  { site: 'explorer', path: /^\/cross-chain\/(0x[0-9a-fA-F]{64}|\d{1,5}\/[0-9a-fA-F]{64}\/\d{1,20})$/, label: () => ({ title: 'Cross-chain transfer', sub: 'Where it was sent, the bridge it crosses and how far it has got' }), draw: journey },
  ...orderRoutes, ...chainRoutes,
]

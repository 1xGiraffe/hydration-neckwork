// What one activity row says on its card: the words and colours of the explorer's own
// badges (explorer-ui's activityColors.ts and ActivityTable.tsx) and which picture it is.
import type { Stat } from '../kit/draw.ts'
import type { IconAsset } from '../kit/icons.ts'
import { amount, count, plain, utc } from '../kit/format.ts'
import type { Person } from '../kit/people.ts'
import { T } from '../kit/theme.ts'

export interface Asset extends IconAsset { decimals: number }
export type JourneyStatus = 'sent' | 'signing' | 'signed' | 'forwarded' | 'delivered' | 'failed' | 'unconfirmed' | 'dropped'
export interface Journey { id: string; status: JourneyStatus; sentAt: string | null; receivedAt: string | null; guardians?: { signed: number; quorum: number; total: number } }
export interface Row {
  type: string; blockHeight: number; timestamp: string; eventIndex?: number | null; extrinsicIndex: number | null; finalized?: boolean; mempool?: boolean
  who: Person | null; to?: Person | null; asset?: Asset | null; assetIn?: Asset | null; assetOut?: Asset | null; amount?: string | null; amountIn?: string | null; amountOut?: string | null; valueUsd: number | null
  xcmDir?: 'in' | 'out'; fromChain?: string; fromParachainId?: number | null; fromAccount?: Person; destChain?: string; destParachainId?: number | null; destAccount?: Person
  xcmTrapped?: unknown; bridge?: string | null; journey?: Journey; fastRelay?: { role: string; recipient?: Person | null }
  mmAction?: string; mmMarketKey?: string; mmMarket?: string; mmDebtAsset?: Asset | null; mmDebtAmount?: string | null
  stakingAction?: string; bondAction?: string; bondUnderlying?: Asset | null; bondSale?: { venue: string; kind: 'sale' | 'rollover'; side?: string; round: number | null } | null
  liqAction?: string; poolName?: string
  juicerAction?: string; juicerVault?: Person; juicerShareAsset?: Asset; juicerShares?: string | null; juicerRequestId?: number | null; juicerLtvBefore?: number | null; juicerLtvAfter?: number | null; juicerOutAsset?: Asset; juicerMinOut?: string | null
  bilAction?: string; bilPartial?: boolean | null; bilShareAsset?: Asset; bilShares?: string | null; bilRequestId?: number | null
  voteAction?: string; voteRef?: string | null; voteRefPallet?: string | null; voteRefTitle?: string | null; voteSide?: string; voteConviction?: string | null
  dca?: boolean; dcaStatus?: string; dcaScheduleId?: number; otcAction?: string; otcOrderId?: number; otcPartial?: boolean
  intentKind?: string; intentAction?: string; intentSeq?: number; intentPartial?: boolean
  xcswapStatus?: string | null; xcswapDestSymbol?: string | null; xcswapDestChainName?: string | null; xcswapDestChain?: string | null; xcswapDestOrigin?: IconAsset['origin']; xcswapDestDecimals?: number | null; xcswapDestAmount?: string | null
}

const LIQ: Record<string, string> = { Add: 'Add liquidity', Remove: 'Remove liquidity', Create: 'Create pool', Destroy: 'Destroy pool', Claim: 'Claim LP rewards', ClaimReferral: 'Claim referral rewards', CollectFees: 'Collect fees', Rebalance: 'Rebalance vault', Compound: 'Compound' }
const JUICER: Record<string, string> = { Deposit: 'Juicer deposit', Withdraw: 'Withdrawal requested', Unwind: 'Withdrawal unwinding', Settle: 'Withdrawal settled', Claim: 'Withdrawal claimed', ClaimSurplus: 'Surplus claimed', Harvest: 'Juicer harvest', Rebalance: 'Juicer rebalance', Delever: 'Juicer debt repaid', Lever: 'Loop increased', Unlever: 'Loop reduced' }
const BIL: Record<string, string> = { Deposit: 'BIL deposit', Redeem: 'Redemption requested', Cancel: 'Redemption cancelled', Settle: 'Redemption settled', Claim: 'Redemption claimed', Reinvest: 'BIL reinvested', Interest: 'Decentral interest', Principal: 'Decentral principal', Draw: 'Decentral draw', Repay: 'Decentral repayment' }
const OTC: Record<string, string> = { Place: 'OTC order placed', Pull: 'OTC order pulled', Fill: 'OTC order filled' }
const SALE: Record<string, Record<string, string>> = { sale: { Place: 'Bond sale opened', Pull: 'Bond sale closed', Fill: 'Bond purchase' }, rollover: { Place: 'Bond rollover opened', Pull: 'Bond rollover closed', Fill: 'Bond rollover' } }
const INTENT_ACT: Record<string, string> = { Place: 'placed', Fill: 'filled', PartialFill: 'partially filled', DcaTrade: 'trade', Cancel: 'cancelled', Expire: 'expired' }
export const intentLabel = (kind: string | undefined, act?: string): string => `${kind === 'dca' ? 'DCA intent' : kind === 'swap' ? 'Limit order' : 'Intent'} ${INTENT_ACT[act ?? ''] ?? ''}`.trim()

/** The row's name and its family's colour. */
export function badge(r: Row): { label: string; color: string } {
  switch (r.type) {
    case 'mm': { const a = r.mmAction ?? 'Supply', out = /^Liquidat/.test(a); return { label: out ? 'Liquidation' : a === 'ClaimRewards' ? 'Claim supply rewards' : a, color: out ? T.red : T.borrow } }
    case 'staking': return { label: r.stakingAction || 'Staking', color: T.stake }
    case 'bond': return { label: r.bondAction === 'Redeem' ? 'Bond redeemed' : 'Bond issued', color: T.bond }
    case 'juicer': return { label: JUICER[r.juicerAction ?? ''] ?? 'Juicer', color: T.juicer }
    case 'bil': return { label: r.bilAction === 'Settle' && r.bilPartial ? 'Redemption partly settled' : BIL[r.bilAction ?? ''] ?? 'BIL', color: T.bil }
    case 'intent': return { label: intentLabel(r.intentKind, r.intentAction), color: T.intent }
    case 'vote': return { label: 'Vote', color: T.vote }
    case 'liquidity': return { label: LIQ[r.liqAction ?? ''] ?? 'Liquidity', color: T.liquidity }
    case 'otc': return r.bondSale ? { label: SALE[r.bondSale.kind]?.[r.otcAction ?? ''] ?? 'Bond sale', color: T.bond } : { label: OTC[r.otcAction ?? ''] ?? 'OTC order', color: T.trade }
    case 'xcswap': return { label: 'Cross-chain swap', color: T.trade }
    case 'transfer': return { label: 'Transfer', color: T.neutral }
    case 'xcm': return { label: 'Cross-chain transfer', color: T.xcm }
    case 'trade': case 'dca':
      if (r.dca || r.type === 'dca') return { label: r.dcaStatus === 'scheduled' ? 'DCA scheduled' : 'DCA', color: T.trade }
      return r.bondSale ? { label: r.bondSale.side === 'sell' ? 'Bond sold back' : 'Bond purchase', color: T.bond } : { label: 'Swap', color: T.trade }
  }
  return { label: 'Activity', color: T.neutral }
}

// explorer-ui's JOURNEY_LABEL.
const JOURNEY: Record<JourneyStatus, string> = { sent: 'In flight', signing: 'Signing', signed: 'Signed', forwarded: 'Relaying', delivered: 'Delivered', failed: 'Failed', unconfirmed: 'Not confirmed', dropped: 'Dropped' }
export type State = { word: string; color: string; ink: string }
const good = (word: string): State => ({ word, color: T.green, ink: T.greenText }), bad = (word: string): State => ({ word, color: T.red, ink: T.redText }), open = (word: string): State => ({ word, color: T.amber, ink: T.amberText })
export const underWay = (s: JourneyStatus | undefined): boolean => s === 'sent' || s === 'signing' || s === 'signed' || s === 'forwarded'
export const journeyState = (s: JourneyStatus): State => (s === 'delivered' ? good : s === 'failed' || s === 'dropped' ? bad : open)(JOURNEY[s])
export const success = (ok: boolean): State => (ok ? good('Success') : bad('Failed'))
export const orderState = (s: string): State | null => (s === 'filled' || s === 'completed' ? { word: s, color: T.sky, ink: T.sky } : s === 'cancelled' || s === 'terminated' || s === 'expired' || s === 'migration-cancelled' ? { word: s.replace('-', ' '), color: T.neutral, ink: T.mid } : s ? open(s.replace('-', ' ')) : null)

export interface Leg { asset: Asset; raw: string | null | undefined; /** Its amount is the least the order takes. */ least?: boolean; note?: string }
export type Place = { emoji: string; name: string; sub?: string }
export interface Chain { chain: string; parachainId?: number | null; account?: Person | null }
export type End = { person: Person } | { place: Place } | { at: Chain }
export type Picture =
  | { kind: 'exchange'; from: Leg; to: Leg; joint: 'arrow' | 'plus' | 'for'; dashed?: boolean }
  | { kind: 'flow'; from: End; to: End; legs: Leg[]; way?: 'done' | 'going' | 'failed'; under?: string }
  | { kind: 'vote'; side: string; subject: string; ref: string | null }
  | { kind: 'words' }
export interface Told { label: string; color: string; note?: string; state?: State | null; who: Person | null; role: string; stats: Stat[]; value: number | null; at: string; picture: Picture }

/** "38s", "14m", "2h 5m", "3d 4h". */
export function duration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds)), d = Math.floor(s / 86_400), h = Math.floor(s % 86_400 / 3600), m = Math.floor(s % 3600 / 60)
  return d ? `${d}d${h ? ` ${h}h` : ''}` : h ? `${h}h${m ? ` ${m}m` : ''}` : m ? `${m}m` : `${s}s`
}
export const took = (j: Pick<Journey, 'sentAt' | 'receivedAt'> | undefined): string | null => {
  const s = j?.sentAt && j.receivedAt ? (utc(j.receivedAt).getTime() - utc(j.sentAt).getTime()) / 1000 : NaN
  return s >= 0 ? duration(s) : null
}
const HYDRATION: Chain = { chain: 'Hydration', parachainId: 2034 }
const MARKET = (r: Row): Place => ({ emoji: '🏦', name: r.mmMarketKey && r.mmMarketKey !== 'core' && r.mmMarket ? r.mmMarket : 'Money Market' })
const conviction = (c: string | null | undefined): string | null => (!c ? null : c === 'None' ? '0.1x' : /^Locked([1-6])x$/.exec(c)?.[1]?.concat('x') ?? c)

// The vault as its tag names and pictures it (api/src/services/tagService.ts).
const BIL_VAULT: Person = { address: '', tag: { name: 'BIL Vault', icon: 'https://cdn.jsdelivr.net/gh/galacticcouncil/intergalactic-asset-metadata@master/v2/polkadot/2034/assets/55/icon.svg' } }

export function tell(r: Row): Told {
  const { label, color } = badge(r), who = r.who
  const base = { label, color, who, role: 'Account', value: r.valueUsd, at: r.timestamp, state: r.dcaStatus === 'failed' ? bad('Failed') : r.finalized === false && !r.journey ? open('Not final yet') : null }
  const stats: Stat[] = r.blockHeight ? [['Block', count(r.blockHeight)]] : []
  const own = (asset = r.asset, raw = r.amount): Leg[] => (asset ? [{ asset, raw }] : [])
  const pair: Leg[] = r.assetIn && r.assetOut ? [{ asset: r.assetIn, raw: r.amountIn }, { asset: r.assetOut, raw: r.amountOut }] : []
  const flow = (to: 'in' | 'out', other: End, legs = own()): Picture => {
    const me: End | null = who ? { person: who } : null
    return !me || !legs.length ? { kind: 'words' } : { kind: 'flow', from: to === 'in' ? me : other, to: to === 'in' ? other : me, legs }
  }
  const exchange = (from: Leg, to: Leg, joint: 'arrow' | 'plus' | 'for' = 'arrow', dashed = false): Picture => ({ kind: 'exchange', from, to, joint, dashed })
  switch (r.type) {
    case 'transfer': return { ...base, role: 'From', stats, picture: r.to ? flow('in', { person: r.to }) : { kind: 'words' } }
    case 'xcm': {
      const inbound = r.xcmDir === 'in', j = r.journey, local = r.fastRelay?.role === 'settlement' && r.fastRelay.recipient ? r.fastRelay.recipient : who, time = took(j)
      const here: End = { at: { ...HYDRATION, account: local } }, there: End = { at: inbound ? { chain: r.fromChain || 'Unknown chain', parachainId: r.fromParachainId, account: r.fromAccount } : { chain: r.destChain || 'Unknown chain', parachainId: r.destParachainId, account: r.destAccount } }
      const state = r.xcmTrapped ? bad('Trapped') : j ? journeyState(j.status) : null, legs = own()
      if (time && j?.status === 'delivered') stats.push(['Took', time])
      if (j?.guardians && underWay(j.status)) stats.push(['Signatures', `${j.guardians.signed}/${j.guardians.quorum}`])
      return { ...base, state, note: r.bridge ? `via ${r.bridge}` : undefined, stats, picture: legs.length ? { kind: 'flow', from: inbound ? there : here, to: inbound ? here : there, legs, way: r.xcmTrapped || j?.status === 'failed' || j?.status === 'dropped' ? 'failed' : j && j.status !== 'delivered' ? 'going' : 'done' } : { kind: 'words' } }
    }
    case 'xcswap': {
      if (!r.assetIn) return { ...base, stats, picture: { kind: 'words' } }
      const s = r.xcswapStatus, chain = r.xcswapDestChainName ?? r.xcswapDestChain, state = s === 'SUCCESS' ? good('Delivered') : s === 'FAILED' ? bad('Failed') : s === 'REFUNDED' ? { word: 'Refunded', color: T.neutral, ink: T.mid } : open('Awaiting delivery')
      const from: Leg = { asset: r.assetIn, raw: r.amountIn, note: 'on Hydration' }
      if (!r.xcswapDestSymbol) return { ...base, state, stats, picture: { kind: 'flow', from: { at: { ...HYDRATION, account: who } }, to: { at: { chain: chain ?? 'Another chain' } }, legs: [from], way: s === 'FAILED' ? 'failed' : 'going' } }
      return { ...base, state, stats, picture: exchange(from, { asset: { assetId: -1, symbol: r.xcswapDestSymbol, decimals: r.xcswapDestDecimals ?? 0, origin: r.xcswapDestOrigin }, raw: r.xcswapDestDecimals != null ? r.xcswapDestAmount : null, note: chain ? `on ${chain}` : undefined }, 'arrow', s !== 'SUCCESS') }
    }
    case 'mm':
      if (r.asset && /^Liquidat/.test(r.mmAction ?? '')) {
        const from: Leg = { asset: r.asset, raw: r.amount, note: 'collateral seized' }
        return { ...base, role: 'Borrower', note: r.mmMarket && r.mmMarketKey !== 'core' ? `${r.mmMarket} market` : undefined, stats, picture: r.mmDebtAsset ? exchange(from, { asset: r.mmDebtAsset, raw: r.mmDebtAmount, note: 'debt repaid' }, 'for') : flow('out', { place: MARKET(r) }) }
      }
      return { ...base, stats, picture: flow(r.mmAction === 'Supply' || r.mmAction === 'Repay' ? 'in' : 'out', { place: MARKET(r) }) }
    case 'liquidity': {
      const act = r.liqAction ?? 'Add', pool: Place = { emoji: '💧', name: plain(r.poolName) || (act === 'ClaimReferral' ? 'Referrals' : act === 'Claim' ? 'Liquidity rewards' : 'Pool') }
      if (pair.length) return { ...base, note: plain(r.poolName) || undefined, stats, picture: exchange(pair[0]!, pair[1]!, 'plus') }
      return { ...base, stats, picture: flow(act === 'Add' || act === 'Create' || act === 'Compound' ? 'in' : 'out', { place: pool }) }
    }
    case 'staking': { const a = r.stakingAction ?? ''; return { ...base, stats, picture: flow(/reward|payout|yield|unstake|claim|cancel|withdraw/i.test(a) ? 'out' : 'in', { place: { emoji: /collator/i.test(a) ? '🧱' : '🔒', name: /gigahdx/i.test(a) ? 'GIGAHDX' : /collator/i.test(a) ? 'Block rewards' : 'HDX staking' } }) } }
    case 'bond': return { ...base, stats, picture: flow(r.bondAction === 'Redeem' ? 'in' : 'out', { place: { emoji: '📜', name: r.bondAction === 'Redeem' ? 'Redeemed 1:1' : 'Bonds' } }) }
    case 'juicer': {
      const a = r.juicerAction ?? '', vault: End = r.juicerVault ? { person: r.juicerVault } : { place: { emoji: '🧃', name: 'Juicer' } }
      if (r.juicerRequestId != null) stats.push(['Request', `#${r.juicerRequestId}`])
      if (r.juicerLtvBefore != null && r.juicerLtvAfter != null) stats.push(['Main LTV', `${(r.juicerLtvBefore / 100).toFixed(1)}% → ${(r.juicerLtvAfter / 100).toFixed(1)}%`])
      if (a === 'Deposit' && r.asset && r.juicerShareAsset && r.juicerShares != null) return { ...base, stats, picture: exchange({ asset: r.asset, raw: r.amount }, { asset: r.juicerShareAsset, raw: r.juicerShares }) }
      if ((a === 'Lever' || a === 'Unlever') && r.asset && r.juicerOutAsset) return { ...base, stats, picture: exchange({ asset: r.asset, raw: r.amount }, { asset: r.juicerOutAsset, raw: r.juicerMinOut, least: true }, 'arrow', true) }
      if (a === 'Harvest' || a === 'Rebalance') return { ...base, stats, picture: flow(a === 'Rebalance' ? 'in' : 'out', { place: { emoji: '🔁', name: 'PRIME loop' } }) }
      return { ...base, stats, picture: flow(a === 'Withdraw' ? 'in' : 'out', vault) }
    }
    case 'bil': {
      const a = r.bilAction ?? '', shares: Leg | null = r.bilShareAsset && r.bilShares != null ? { asset: r.bilShareAsset, raw: r.bilShares } : null, vault: End = { person: BIL_VAULT }, decentral: End = { place: { emoji: '🧾', name: 'Decentral' } }
      if (r.bilRequestId != null) stats.push(['Request', `#${r.bilRequestId}`])
      if (shares && r.asset && a === 'Deposit') return { ...base, stats, picture: exchange({ asset: r.asset, raw: r.amount }, shares) }
      if (shares && r.asset && a === 'Settle') return { ...base, stats, picture: exchange(shares, { asset: r.asset, raw: r.amount }) }
      const other: End = r.to && (a === 'Draw' || a === 'Repay') ? { person: r.to } : a === 'Reinvest' || a === 'Interest' || a === 'Principal' ? decentral : vault
      return { ...base, stats, picture: flow(a === 'Redeem' || a === 'Reinvest' || a === 'Repay' ? 'in' : 'out', other) }
    }
    case 'vote': {
      const side = (r.voteSide ?? '').replace(/[\s_-]/g, '').toLowerCase(), c = conviction(r.voteConviction)
      if (r.asset) stats.unshift(['Locked', `${amount(r.amount, r.asset.decimals)} ${r.asset.symbol}`])
      if (c) stats.unshift(['Conviction', c])
      const subject = plain(r.voteRefTitle) || (r.voteRef ? (r.voteRefPallet ? `Referendum #${r.voteRef}` : 'Committee motion') : 'Referendum')
      return { ...base, role: 'Voter', stats, picture: { kind: 'vote', side: ({ aye: 'Aye', nay: 'Nay', split: 'Split', splitabstain: 'Abstain' } as Record<string, string>)[side] ?? 'Voted', subject, ref: r.voteRefPallet && r.voteRef ? r.voteRef : null } }
    }
    case 'intent': {
      if (!pair.length) break
      const done = /Fill|DcaTrade/.test(r.intentAction ?? '')
      if (r.intentSeq != null) stats.push(['Order', `#${r.intentSeq}`])
      return { ...base, role: 'Owner', stats, picture: exchange(pair[0]!, done ? pair[1]! : r.intentKind === 'dca' ? { asset: r.assetOut!, raw: null } : { ...pair[1]!, least: true }, 'arrow', !done) }
    }
    case 'otc':
      if (!pair.length) break
      if (r.otcOrderId != null) stats.push(['Order', `#${r.otcOrderId}`])
      return { ...base, role: r.otcAction === 'Fill' ? 'Taker' : 'Maker', note: r.otcPartial ? 'part of the order' : undefined, stats, picture: exchange(pair[0]!, pair[1]!, 'arrow', r.otcAction !== 'Fill') }
    case 'trade': case 'dca':
      if (!pair.length) break
      return { ...base, role: 'Trader', stats, picture: exchange(pair[0]!, pair[1]!, 'arrow', r.dcaStatus === 'scheduled' || r.dcaStatus === 'failed') }
  }
  return { ...base, stats, picture: { kind: 'words' } }
}

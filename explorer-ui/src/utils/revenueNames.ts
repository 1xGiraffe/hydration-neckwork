import type { RevenueStream, UserRevenueUnmeasured } from '../types'

// The two revenue names, once. Long forms are exactly "Protocol Revenue" and
// "User Revenue"; where space is short they read "P. Revenue" / "U. Revenue",
// and the short form always carries a hover giving the long form plus its
// one-line meaning. The two are NOT additive (see AGENTS.md, USER REVENUE), so
// neither hint may read as a share of the other.
export const PROTOCOL_REVENUE = 'Protocol Revenue'
export const USER_REVENUE = 'User Revenue'
export const PROTOCOL_REVENUE_SHORT = 'P. Revenue'
export const USER_REVENUE_SHORT = 'U. Revenue'
export const PROTOCOL_REVENUE_HINT = "Protocol Revenue: what the protocol earned from the account's fees, liquidations and borrow interest, all time"
export const USER_REVENUE_HINT = 'User Revenue: what the account earned on Hydration minus borrow interest and other costs, all time'

// What each stream is, in one plain sentence or two: the revenue pages' fold and
// the hover on a breakdown row.
export const PROTOCOL_STREAM_HINT: Record<RevenueStream, string> = {
  omnipool_asset_fee: 'The part of Omnipool trade fees that does not go to liquidity providers.',
  omnipool_protocol_fee: 'A second fee on Omnipool trades, charged in H2O, the pool’s internal token.',
  liquidation_penalty: 'The protocol’s part of the penalty a liquidated borrower pays.',
  pepl_liquidation_profit: 'What the protocol’s own liquidator earns from liquidations.',
  asset_reserve: 'The protocol’s part of interest on borrowed assets, except HOLLAR. Lenders get the rest.',
  hollar_borrow: 'Interest paid on borrowed HOLLAR. All of it goes to the protocol.',
  hsm_revenue: 'Earned by the HOLLAR Stability Module, which trades HOLLAR to hold its price near $1.',
  ice_matched_fee: 'A small fee on orders filled directly against each other, without a pool.',
  uniswap_v3_fee: 'The protocol’s part of the fees earned in Uniswap v3 pools.',
  network_fee: 'Fees paid for transactions on Hydration.',
  xcm_execution_fee: 'Fees for processing cross-chain transfers on Hydration.',
  juicer_protocol_fee: 'The protocol’s part of the yield earned by Juicer vaults.',
}

export const USER_STREAM_HINT: Record<string, string> = {
  lp_fee_omnipool: 'Trade fees earned by Omnipool liquidity providers.',
  lp_fee_stableswap: 'Trade fees earned by liquidity providers in stableswap pools.',
  lp_fee_xyk: 'Trade fees earned by liquidity providers in XYK pools.',
  lp_fee_uniswap_v3: 'Trade fees earned by liquidity providers in Uniswap v3 pools.',
  lp_exit_fee: 'Paid by liquidity providers when they withdraw, or add assets in uneven amounts.',
  farm_rewards: 'Extra rewards for providing liquidity.',
  mm_supply_interest: 'Interest earned by lenders.',
  mm_borrow_interest: 'Interest paid on borrowed assets, except HOLLAR.',
  mm_borrow_interest_hollar: 'Interest paid on borrowed HOLLAR.',
  mm_incentives: 'Extra rewards for using the money market.',
  token_accrual: 'Yield from tokens that grow in value while held, such as vDOT.',
  token_accrual_catchup: 'The same yield, spread back over a time when the token’s rate was not updated.',
  staking_legacy: 'Rewards from the older HDX staking, counted in full while they build up. Any part not paid out is subtracted later as lost rewards.',
  staking_forfeit: 'HDX staking rewards lost when claiming or unstaking.',
  gigahdx_yield: 'Yield for holding GIGAHDX.',
  gigahdx_voting: 'Rewards for voting with GIGAHDX.',
  referral_commissions: 'Paid to referrers for their referrals’ trades. Counted when claimed.',
}

// What User Revenue cannot measure, for a reader. The api states each gap as an era
// (its own id) or one entry per token and reason (`unmeasured:[<stream>:]<asset>:<reason>`,
// services/userRevenueRead.ts); tokens with the same reason read as one line.
const UNMEASURED_ERA: Record<string, { label: string; reason: string }> = {
  'omnipool-fees-before-fee-events': { label: 'Omnipool LP fees before 4 Aug 2023', reason: 'the chain did not record fee amounts yet' },
  'money-market-before-b0': { label: 'Lending and borrowing before 4 Jul 2025', reason: 'no account balances to calculate interest from' },
}
const UNMEASURED_REASON: Record<string, string> = {
  'peg-pending': 'yield since the token’s last rate update, counted after the next one',
  'peg-gave-back': 'rate changes too large to be yield, left out',
  'peg-jump': 'rate changes too large to be yield, left out',
  'peg-source-changed': 'the change when the rate moved to a new source, left out',
  'peg-never-moved': 'the token’s rate was never updated',
  'no-rate-yet': 'yield from before the token had a rate',
  'no-rate-indexed': 'no rate available to calculate yield',
  'farm-unstated': 'some farm rewards could not be calculated',
  'farm-state-unknown': 'some farm rewards could not be calculated',
}

/** The gaps as lines to show: eras first, then tokens grouped by why. An unknown id keeps the api's own words. */
export function unmeasuredLines(rows: readonly UserRevenueUnmeasured[]): { key: string; label: string; reason: string }[] {
  const lines = new Map<string, { key: string; label: string; reason: string }>()
  for (const u of rows) {
    const m = /^unmeasured:(?:[a-z_]+:)?\d+:(.+)$/.exec(u.id)
    // A rate under its earlier high adds no new yield: its totals are exact, so nothing is missing.
    if (m?.[1] === 'under-high-water') continue
    const reason = m && UNMEASURED_REASON[m[1]]
    if (!reason) {
      lines.set(u.id, { key: u.id, ...(UNMEASURED_ERA[u.id] ?? { label: u.label, reason: u.reason }) })
      continue
    }
    const token = u.label.replace(/ (accrual|farm rewards)$/, '')
    const seen = lines.get(reason)
    if (!seen) lines.set(reason, { key: reason, label: token, reason })
    else if (!seen.label.split(', ').includes(token)) seen.label += `, ${token}`
  }
  return [...lines.values()]
}

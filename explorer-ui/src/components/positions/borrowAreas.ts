import type { AccountMoneyMarket, LooperPositionRef, MoneyMarketPosition } from '../../types'
import type { BorrowArea } from './BorrowTab'

/** A Looper position's area: read and simulated at the position's own contract. */
export function looperArea(looper: LooperPositionRef, markets: MoneyMarketPosition[], holder?: BorrowArea['account']): BorrowArea {
  return { address: looper.contract.address, account: holder, markets, defisimAddress: looper.contract.address, looper }
}

// A holder's areas: its own markets, then one per Looper position it holds, whose
// markets are liquidated on their own.
export function holderBorrowAreas(own: BorrowArea): BorrowArea[] {
  // By contract: two factories number their positions alike.
  const byLooper = new Map<string, { looper: LooperPositionRef; markets: MoneyMarketPosition[] }>()
  for (const market of own.markets) {
    if (!market.looper) continue
    const entry = byLooper.get(market.looper.contract.accountId) ?? { looper: market.looper, markets: [] }
    entry.markets.push(market)
    byLooper.set(market.looper.contract.accountId, entry)
  }
  return [
    { ...own, markets: own.markets.filter(m => !m.looper) },
    ...[...byLooper.values()].map(({ looper, markets }) => looperArea(looper, markets, own.account)),
  ]
}

/** The held Looper positions none of these areas shows: the closed ones. */
export function closedLoopers(held: LooperPositionRef[] | undefined, areas: BorrowArea[]): LooperPositionRef[] {
  const open = new Set(areas.map(a => a.looper?.contract.accountId))
  return (held ?? []).filter(l => !open.has(l.contract.accountId))
}

// A tag's areas: those of each member holding a position (moneyMarketByAccount, the
// API's per-member split), ordered as the API ranks them. Only when that split
// is absent does the tag-wide aggregate stand in, as a single area.
export function tagBorrowAreas(byAccount: AccountMoneyMarket[] | undefined, aggregate: MoneyMarketPosition[]): BorrowArea[] {
  if (byAccount?.length) {
    return byAccount.flatMap(e => holderBorrowAreas({ address: e.account.address, account: e.account, markets: e.markets, defisimAddress: e.account.address }))
      .filter(a => a.markets.length > 0)
  }
  return aggregate.length ? [{ address: '', markets: aggregate }] : []
}

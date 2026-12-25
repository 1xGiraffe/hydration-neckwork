import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { profileTabs } from '../src/components/AccountSections'
import { accountTabCode } from '../src/components/accountTabViews'
import { tagTabCode } from '../src/components/tagTabViews'

// An account's, a tag's and a list tag's tabs are chunks of their own, fetched ahead
// of the click by their `?view=` key (components/profileTabViews.ts).

const presence = { orderHistory: 1, liquidityHistory: true, moneyMarketHistory: true }
const views = (own: { strategies?: number; contract?: boolean }) => profileTabs(
  3, { orders: 1, liquidity: 1, borrow: 1, strategies: own.strategies, presence, requestedView: 'overview' },
  { total: 5, complete: true }, 5, own.contract, 5, 5, 1, 1,
).map(({ key }) => key)

describe('profile tab code', () => {
  it('can be fetched ahead of the click for every tab a page offers', () => {
    const account = views({ strategies: 1, contract: true })
    const tag = views({})
    expect(account.length).toBe(tag.length + 2)
    for (const [offered, codeOf] of [[account, accountTabCode], [tag, tagTabCode]] as const) {
      expect(offered.length).toBeGreaterThan(8)
      for (const view of offered) expect(!!codeOf(view), view).toBe(view !== 'overview')
      expect(codeOf('nonsense')).toBeUndefined()
    }
  })

  it('stays out of the pages\' own chunks', () => {
    // One static import anywhere in a page folds the tab back into the page's chunk.
    const tab = /^import (?!type)[^\n]*\/(OrdersTab|LiquidityTab|BorrowTab|StrategyPositions|BalancesTreemap|ScopedActivity|ContractTab|AccountGovernance|TagGovernance|RevenueBreakdownTab|UserRevenueTab)'/m
    for (const file of ['pages/Account.tsx', 'pages/TagDetail.tsx', 'pages/ListTagDetail.tsx', 'components/profileTabViews.ts', 'components/accountTabViews.ts', 'components/tagTabViews.ts', 'components/ProfileTabs.tsx']) {
      expect(readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8'), file).not.toMatch(tab)
    }
  })
})

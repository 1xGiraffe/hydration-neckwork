import { sharedTabCode, tabView, type TabCodeOf } from './profileTabViews'

// The tabs only an account page has (see profileTabViews.ts).
export const StrategyPositions = tabView(() => import('./positions/StrategyPositions').then(m => ({ default: m.StrategyPositions })))
// The source viewer, the verify form and the read panel, for the few accounts that are
// contracts; the ABI codec is one import deeper still.
export const ContractTab = tabView(() => import('./ContractTab').then(m => ({ default: m.ContractTab })))
export const AccountGovernance = tabView(() => import('./gov/AccountGovernance').then(m => ({ default: m.AccountGovernance })))

export const accountTabCode: TabCodeOf = view => {
  switch (view) {
    case 'strategies': return StrategyPositions
    case 'contract': return ContractTab
    // `votes` is the tab's former key, which the page still opens it for.
    case 'governance': case 'votes': return AccountGovernance
    default: return sharedTabCode(view)
  }
}

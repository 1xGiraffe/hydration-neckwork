import { createElement, useEffect, type ComponentType } from 'react'
import { lazyView, type LazyView } from '../lazyWithReload'
import { ProfileTabSkeleton } from './ui'

// The tabs of a profile page (an account, a system tag, a list tag) other than
// Overview. A visit usually opens one of them or none, so each is its own chunk
// rather than part of the page's: the page draws without waiting for their code.
// The ones all three pages have are here; accountTabViews.ts and tagTabViews.ts add
// their own and name them all by `?view=` key.
//
// The reader should not wait for a tab either, so the code is fetched ahead of the
// click: the tab the URL names as soon as the page mounts, beside the page's own data
// (usePreloadedTab); the rest once the page has drawn and the browser is idle, or
// when the pointer or the focus reaches a tab (ProfileTabs.tsx). The placeholder
// shows only when a click outruns all of that.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- mirrors lazyView's own constraint
export function tabView<T extends ComponentType<any>>(importer: () => Promise<{ default: T }>): LazyView<T> {
  return lazyView(importer, createElement(ProfileTabSkeleton))
}

export const BalancesTreemap = tabView(() => import('./BalancesTreemap').then(m => ({ default: m.BalancesTreemap })))
export const OrdersTab = tabView(() => import('./positions/OrdersTab').then(m => ({ default: m.OrdersTab })))
export const LiquidityTab = tabView(() => import('./positions/LiquidityTab').then(m => ({ default: m.LiquidityTab })))
export const BorrowTab = tabView(() => import('./positions/BorrowTab').then(m => ({ default: m.BorrowTab })))
export const ScopedActivity = tabView(() => import('./ScopedActivity').then(m => ({ default: m.ScopedActivity })))
export const RevenueBreakdownTab = tabView(() => import('./RevenueBreakdownTab').then(m => ({ default: m.RevenueBreakdownTab })))
export const UserRevenueTab = tabView(() => import('./UserRevenueTab').then(m => ({ default: m.UserRevenueTab })))

export type TabCode = Pick<LazyView<typeof BalancesTreemap>, 'preload' | 'prefetch'>
/** The code a page's `?view=` key renders with; undefined for Overview and unknown keys. */
export type TabCodeOf = (view: string) => TabCode | undefined

export const sharedTabCode: TabCodeOf = view => {
  switch (view) {
    case 'balances': return BalancesTreemap
    case 'orders': return OrdersTab
    case 'liquidity': return LiquidityTab
    case 'borrow': return BorrowTab
    case 'activity': case 'extrinsics': case 'events': return ScopedActivity
    case 'revenue': return RevenueBreakdownTab
    case 'user-revenue': return UserRevenueTab
    default: return undefined
  }
}

/** Loads the open tab's code while the page still waits for its data. */
export function usePreloadedTab(codeOf: TabCodeOf, view: string): void {
  useEffect(() => { codeOf(view)?.preload().catch(() => {}) }, [codeOf, view])
}

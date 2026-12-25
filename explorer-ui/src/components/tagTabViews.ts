import { sharedTabCode, tabView, type TabCodeOf } from './profileTabViews'

// The tab only a tag's page has (see profileTabViews.ts).
export const TagGovernance = tabView(() => import('./gov/TagGovernance').then(m => ({ default: m.TagGovernance })))

export const tagTabCode: TabCodeOf = view => (view === 'governance' || view === 'votes' ? TagGovernance : sharedTabCode(view))

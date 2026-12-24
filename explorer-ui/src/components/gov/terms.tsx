import type { ReactNode } from 'react'
import { dayText } from './GovUi'

// The governance terms, defined once: the page's "Terms on this page" fold
// (Disclosure.tsx GovTerms) and an ⓘ next to a term both read them from here.

export type TermKey = 'approval' | 'support' | 'confirming' | 'conviction' | 'locks' | 'tracks' | 'deposit' | 'delegation' | 'turnout'

/** The definitions, written once; `days` is the conviction ladder's lock length in days (index 0–6). */
export function termText(key: TermKey, days?: number[] | null): { dt: string; dd: ReactNode } {
  const d = days && days.length >= 7 ? days : null
  switch (key) {
    case 'approval': return { dt: 'Approval', dd: <>The share of the voting power that said aye. Conviction counts.</> }
    case 'support': return { dt: 'Support', dd: <>The HDX that voted aye or abstain, as a share of all HDX. Conviction does not count.</> }
    case 'confirming': return { dt: 'Confirming', dd: <>A referendum passes when approval and support both stay above their bars for the whole confirmation period. The bars fall over time, so one that is short today can still pass later.</> }
    case 'conviction': return { dt: 'Conviction', dd: <>A longer lock makes your vote count more. 0.1× counts a tenth of your HDX, with no lock after the referendum ends. 1× locks it for {d ? `about ${dayText(d[1])}` : 'about a week'}, and each step up to 6× ({d ? `about ${dayText(d[6])}` : 'about 8 months'}) doubles the lock.</> }
    case 'locks': return { dt: 'Vote locks', dd: <>HDX you vote with stays in your account, but you can’t send it until it is unlocked. You can still stake it. After the referendum ends, a winning vote stays locked for its conviction period; staked HDX stays locked even if the vote lost. Then remove the vote and unlock.</> }
    case 'tracks': return { dt: 'Track', dd: <>The kind of change, such as a treasury spend. Each track has its own deposit, timing and bars to pass.</> }
    case 'deposit': return { dt: 'Decision deposit', dd: <>HDX that someone must put down before a referendum can be decided. It is refunded after the referendum ends, unless the referendum is killed.</> }
    case 'delegation': return { dt: 'Delegation', dd: <>Lending your voting power on a track to another account, whose vote then counts for both. It earns no rewards on Hydration.</> }
    case 'turnout': return { dt: 'Turnout', dd: <>The accounts whose vote counted when a referendum ended, and the HDX on each side before conviction. Delegated votes are not included.</> }
  }
}

/** How a referendum's tally chart reads: under the chart, or once in the page's Terms where the page states it there. */
export function tallyChartLegend(live: boolean): string {
  return live
    ? 'Solid line: the result so far. Dashed line: the bar it must stay above. Dashed level: where it ends if no one else votes. Tinted area: it passes here.'
    : 'Solid line: the result over time. Dashed line: the bar it had to stay above. Tinted area: it passes here.'
}

import { describe, expect, it } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Security } from '../src/pages/Security'
import { routeLabel } from '../src/utils/security'
import { buildWithdrawBreakdown, mockSync } from './fixtures/mockApi'
import type { SecurityDashboard, WithdrawBreakdown, WithdrawBreakdownRow } from '../src/types'

const dashboard = () => mockSync<SecurityDashboard>('/explorer/security')!
const KEY = ['security-withdraw-limit', 'all', 'transfers', 'remaining', 0, 25]

// The section reads its own query, so a render seeds both: the dashboard the page
// frame needs, and the breakdown for the default filters.
function render(breakdown?: WithdrawBreakdown | null): string {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  queryClient.setQueryData(['security-dashboard'], dashboard())
  if (breakdown) queryClient.setQueryData(KEY, breakdown)
  return renderToStaticMarkup(<QueryClientProvider client={queryClient}><Security section="cross-chain" /></QueryClientProvider>)
}
const text = (html: string) => html.replace(/<[^>]+>/g, '')

describe('withdraw limit breakdown', () => {
  it('states both sides and the figure they sum to', () => {
    const d = buildWithdrawBreakdown()
    // The fixture's lines are the dashboard's own `used`, as the API's are.
    expect(d.totals.outflowHdx - d.totals.inflowHdx + d.span.openingHdx).toBeCloseTo(d.valueHdx, 3)
    const t = text(render(d))
    expect(t).toContain('What the accumulator holds')
    expect(t).toContain('Outflow still counted')
    expect(t).toContain('Arrivals still offsetting')
    expect(t).toContain('since it last stood at zero')
    expect(t).toContain('+44M − 2.18M = 41.8M HDX')
    // Rounding is stated, and so is what the operations do not explain.
    expect(t).toContain('of integer rounding')
    expect(t).toContain('is not explained by any operation the events show')
  })

  it('ranks the accounts on each side with their share', () => {
    const html = render(buildWithdrawBreakdown())
    expect(html).toContain('Outflow (+)')
    expect(html).toContain('Arrivals (−)')
    // The fox's 28M of 44M still counted outflow.
    expect(text(html)).toMatch(/63\.6%/)
    expect(html).toContain('sec-wl-bar')
  })

  it('lists transfers largest first and links each to its cross-chain row', () => {
    const html = render(buildWithdrawBreakdown())
    expect(html).toContain(`href="/cross-chain/${buildWithdrawBreakdown().rows[0].link.kind === 'activity' ? (buildWithdrawBreakdown().rows[0].link as { id: string }).id : ''}"`)
    const t = text(html)
    expect(t).toContain('XCM out to AssetHub')
    expect(t).toContain('Wormhole → Ethereum')
    expect(t).toContain('XCM in from Moonbeam')
    // A fee is not a transfer: the default filter leaves it out.
    expect(t).not.toContain('Fee in a non-native asset')
    // A share split by hourly prices says so.
    expect(html).toContain('approximate')
  })

  it('names a route the way the activity feed would', () => {
    const r = (over: Partial<WithdrawBreakdownRow>) => ({ direction: 'out', counterparty: null, bridge: null, call: null, ...over }) as WithdrawBreakdownRow
    expect(routeLabel(r({ kind: 'evm', direction: 'in', bridge: 'Wormhole', counterparty: 'Base' }))).toBe('Wormhole ← Base')
    expect(routeLabel(r({ kind: 'extrinsic', call: 'Currencies.transfer', counterparty: 'Acala' }))).toBe('Transfer → Acala')
    expect(routeLabel(r({ kind: 'extrinsic', call: 'Utility.batch_all' }))).toBe('Utility.batch_all')
    expect(routeLabel(r({ kind: 'unexplained' }))).toBe('Not explained by any operation')
  })

  it('says it is reconstructing rather than showing an empty ledger', () => {
    const t = text(render({ status: 'building', generation: 0, error: null }))
    expect(t).toContain('reconstructing from chain history')
    expect(t).not.toContain('Outflow still counted')
  })

  it('stays out of the way where no limit is configured', () => {
    const t = text(render({ status: 'unconfigured', generation: 0, error: null }))
    expect(t).not.toContain('What the accumulator holds')
  })
})

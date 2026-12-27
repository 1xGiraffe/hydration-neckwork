import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { api, PUBLIC_LIST_TAG, userApi } from '../src/api/explorer'
import { BalancesTreemap } from '../src/components/BalancesTreemap'
import { Account } from '../src/pages/Account'
import { ListTagDetail } from '../src/pages/ListTagDetail'
import { TagDetail } from '../src/pages/TagDetail'
import { mockSync } from './fixtures/mockApi'
import type { AccountHistoryResponse, AddressDetail, TagDetail as TagDetailResponse } from '../src/types'

// Which shape of an owner's history each page asks for, and what a tag's page shows
// while, or because, the shape it asked for is not there. The pages render from a
// primed cache; the chart is replaced by a probe that keeps the window loader it is given.
type Refine = (fromSec: number, toSec: number) => Promise<unknown>
const seen = vi.hoisted(() => ({ refine: undefined as unknown, view: '' }))
vi.mock('../src/components/AccountSections', async importOriginal => ({
  ...await importOriginal<typeof import('../src/components/AccountSections')>(),
  PortfolioChart: (props: { refine?: unknown }) => { seen.refine = props.refine; return null },
}))
vi.mock('../src/router', async importOriginal => ({
  ...await importOriginal<typeof import('../src/router')>(),
  useQueryValue: (name: string, fallback = '') => (name === 'view' && seen.view ? seen.view : fallback),
}))

const ADDRESS = '1L53bUTBopXqDXSXjBdQXFV7jZ8FtdRZS5JoMjGq5z3Cv2zr'
const SERIES = { portfolioSeries: [1, 2, 3], portfolioDates: ['2026-07-01', '2026-07-02', '2026-07-03'], portfolioBlocks: [100, 200, 300] }
const DAY = 86_400
const JULY_1 = Date.UTC(2026, 6, 1) / 1000
const tag = (name: string): TagDetailResponse => ({ ...mockSync<TagDetailResponse>('/explorer/tag/kraken')!, ...SERIES, name })

let client: QueryClient
beforeEach(() => {
  seen.refine = undefined
  seen.view = ''
  client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } })
})
afterEach(() => { client.clear(); vi.restoreAllMocks() })
const render = (page: React.ReactElement) => renderToStaticMarkup(<QueryClientProvider client={client}>{page}</QueryClientProvider>)
const fail = (queryKey: unknown[]) => client.getQueryCache().build(client, { queryKey }).setState({ status: 'error', error: new Error('503') })

const TAG_PAGES = [
  ['system tag', <TagDetail tagId="kraken" />, ['tag', 'kraken']],
  ['list tag', <ListTagDetail listId={PUBLIC_LIST_TAG} tagId="tag-1" />, ['list-tag', PUBLIC_LIST_TAG, 'tag-1']],
] as const

describe('the value chart reads its windows without the balance history', () => {
  const answer: AccountHistoryResponse = { ...SERIES, balanceHistory: [] }
  async function windows(page: React.ReactElement, narrow: ReturnType<typeof vi.spyOn>, whole: ReturnType<typeof vi.spyOn>) {
    render(page)
    await (seen.refine as Refine)(JULY_1, JULY_1 + 2 * DAY)
    expect(narrow).toHaveBeenCalledTimes(1)
    expect(narrow.mock.calls[0].slice(-2)).toEqual([100, 300])
    expect(whole).not.toHaveBeenCalled()
  }

  it('on an account', async () => {
    const detail = mockSync<AddressDetail>(`/explorer/address/${ADDRESS}`)!
    client.setQueryData(['address', ADDRESS], detail)
    for (const address of [ADDRESS, detail.address, detail.accountId]) client.setQueryData(['address-history', address, 'series'], answer)
    await windows(<Account address={ADDRESS} />,
      vi.spyOn(api, 'addressHistorySeriesWindow').mockResolvedValue(answer), vi.spyOn(api, 'addressHistoryWindow').mockResolvedValue(answer))
  })

  it('on a system tag', async () => {
    client.setQueryData(['tag', 'kraken', 'series'], tag('Kraken'))
    await windows(<TagDetail tagId="kraken" />,
      vi.spyOn(api, 'tagHistorySeriesWindow').mockResolvedValue(answer), vi.spyOn(api, 'tagHistoryWindow').mockResolvedValue(answer))
  })

  it('on a list tag', async () => {
    client.setQueryData(['list-tag', PUBLIC_LIST_TAG, 'tag-1', 'series'], tag('Listed'))
    await windows(<ListTagDetail listId={PUBLIC_LIST_TAG} tagId="tag-1" />,
      vi.spyOn(userApi, 'listTagHistorySeriesWindow').mockResolvedValue(answer), vi.spyOn(userApi, 'listTagHistoryWindow').mockResolvedValue(answer))
  })
})

describe.each(TAG_PAGES)('the %s page', (_name, page, scope) => {
  const shown = () => {
    const html = render(page)
    return { series: html.includes('Series name'), full: html.includes('Full name'), missing: html.includes('Tag not found') }
  }
  const prime = (shape: 'series' | 'full') => client.setQueryData([...scope, shape], tag(shape === 'series' ? 'Series name' : 'Full name'))

  it('asks for the whole shape on Balances only', () => {
    prime('series')
    prime('full')
    expect(shown()).toEqual({ series: true, full: false, missing: false })
    seen.view = 'balances'
    expect(shown()).toEqual({ series: false, full: true, missing: false })
  })

  it('keeps standing on the other shape while the asked one loads, and when it fails', () => {
    prime('series')
    seen.view = 'balances'
    expect(shown()).toEqual({ series: true, full: false, missing: false })
    fail([...scope, 'full'])
    expect(shown()).toEqual({ series: true, full: false, missing: false })
  })

  it('outlives a failed poll, and says not found only with nothing to show', () => {
    prime('series')
    client.getQueryCache().find({ queryKey: [...scope, 'series'] })!.setState({ status: 'error', error: new Error('503') })
    expect(shown()).toEqual({ series: true, full: false, missing: false })
    client.clear()
    fail([...scope, 'series'])
    expect(shown()).toEqual({ series: false, full: false, missing: true })
  })
})

it('an owner with past holdings only is not called empty before its history is there', () => {
  expect(renderToStaticMarkup(<BalancesTreemap balances={[]} historyPending />)).not.toContain('No balances')
  expect(renderToStaticMarkup(<BalancesTreemap balances={[]} />)).toContain('No balances')
})

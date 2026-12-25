import { describe, expect, it } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { PoolDetail } from '../src/pages/PoolDetail'
import { Referendum } from '../src/pages/Referendum'

// A pool page and a referendum page start the reads their id alone addresses beside
// the detail, not after it.
function firstReads(page: React.ReactElement): string[] {
  const client = new QueryClient()
  renderToStaticMarkup(<QueryClientProvider client={client}>{page}</QueryClientProvider>)
  return client.getQueryCache().getAll().filter(q => q.options.enabled !== false).map(q => JSON.stringify(q.queryKey))
}

describe('reads that start beside the detail', () => {
  it('pool page', () => {
    expect(firstReads(<PoolDetail poolId={110} />)).toEqual(expect.arrayContaining([
      '["pool",110]', '["pool-activity",110,12]', '["volume-pool",110]', '["pool-lps",110,0,10]', '["explorer-yields"]',
    ]))
  })

  it('referendum page', () => {
    expect(firstReads(<Referendum pallet="opengov" index={475} />)).toEqual(expect.arrayContaining([
      '["referendum-votes","opengov",475,"power","all","",0]',
    ]))
  })
})

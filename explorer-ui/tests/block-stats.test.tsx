import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useBlockStats } from '../src/hooks/useExplorerData'
import { LIVE_MS } from '../src/live'
import type { ExplorerStats } from '../src/types'

// A page about one block reads the head only until that block is final.

const NOW = 1_800_000_000_000
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW) })
afterEach(() => vi.useRealTimers())

function open(height: number | null, cached?: { finalizedBlock: number; ageMs: number }) {
  const client = new QueryClient()
  if (cached) client.setQueryData(['stats'], { headBlock: cached.finalizedBlock + 10, finalizedBlock: cached.finalizedBlock } as ExplorerStats, { updatedAt: NOW - cached.ageMs })
  let stats: ExplorerStats | undefined
  const Page = () => { stats = useBlockStats(height); return null }
  renderToStaticMarkup(<QueryClientProvider client={client}><Page /></QueryClientProvider>)
  const options = client.getQueryCache().find({ queryKey: ['stats'] })?.options as { enabled?: boolean } | undefined
  return { finalizedBlock: stats?.finalizedBlock, reads: options?.enabled !== false }
}

describe('the stats behind a block page', () => {
  it('are read until the block is final', () => {
    expect(open(100)).toEqual({ finalizedBlock: undefined, reads: true })
    expect(open(101, { finalizedBlock: 100, ageMs: 0 })).toEqual({ finalizedBlock: 100, reads: true })
    expect(open(100, { finalizedBlock: 100, ageMs: 0 })).toEqual({ finalizedBlock: 100, reads: false })
  })

  it('prove a block final however old they are, but never that it still is not', () => {
    expect(open(100, { finalizedBlock: 100, ageMs: 3_600_000 })).toEqual({ finalizedBlock: 100, reads: false })
    expect(open(101, { finalizedBlock: 100, ageMs: 2 * LIVE_MS })).toEqual({ finalizedBlock: 100, reads: true })
    expect(open(101, { finalizedBlock: 100, ageMs: 2 * LIVE_MS + 1 })).toEqual({ finalizedBlock: undefined, reads: true })
  })

  it('are not read without a block', () => {
    expect(open(null).reads).toBe(false)
  })
})

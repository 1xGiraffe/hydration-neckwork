import { describe, expect, it } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Liquidity } from '../src/pages/Liquidity'
import { parsePoolType, poolsOfType, pooledTotalUsd } from '../src/pages/liquidityFilter'
import type { PoolListEntry, PoolsIndexResponse } from '../src/types'

const pool = (kind: PoolListEntry['kind'], name: string, tvlUsd: number): PoolListEntry =>
  ({ kind, poolId: kind === 'omnipool' ? null : 1, name, tvlUsd, sharePct: null, composition: [], hasPegs: false })
const pools = [pool('omnipool', 'Omnipool', 9_000), pool('stableswap', '2-Pool', 500), pool('xyk', 'HDX/DED', 200), pool('uniswapv3', 'GDOT/DOT', 300)]

describe('Liquidity pool-type filter', () => {
  it('offers every pool type but the Omnipool', () => {
    const qc = new QueryClient()
    qc.setQueryData<PoolsIndexResponse>(['pools'], { totalTvlUsd: 10_000, pools })
    const html = renderToStaticMarkup(<QueryClientProvider client={qc}><Liquidity /></QueryClientProvider>)
    expect(html).toContain('aria-label="Pool type"')
    const buttons = [...html.matchAll(/class="seg-btn[^"]*"[^>]*>([^<]+)</g)].map(m => m[1])
    expect(buttons).toEqual(['All', 'Stableswap', 'XYK', 'Uniswap v3'])
  })

  it('counts the folded pools it cannot price apart from the ones that hold little', () => {
    const qc = new QueryClient()
    const text = (list: PoolListEntry[]) => {
      qc.setQueryData<PoolsIndexResponse>(['pools'], { totalTvlUsd: 9_000, pools: list })
      return renderToStaticMarkup(<QueryClientProvider client={qc}><Liquidity /></QueryClientProvider>).replace(/<[^>]+>/g, '')
    }
    const unpriced = { ...pool('xyk', 'DOT/X', 0), tvlUsd: null }
    expect(text([...pools, pool('xyk', 'A/B', 30), pool('xyk', 'C/D', 12), unpriced]))
      .toMatch(/2 pools hold \$42(\.00)? between them, 1 pool has a token without a price/)
    expect(text([...pools, unpriced, unpriced])).toMatch(/[^,] ?2 pools have a token without a price/)
  })

  it('keeps one type, and the Omnipool only under All', () => {
    expect(poolsOfType(pools, 'all')).toHaveLength(4)
    expect(poolsOfType(pools, 'xyk').map(p => p.name)).toEqual(['HDX/DED'])
    expect(poolsOfType(pools, 'stableswap').some(p => p.kind === 'omnipool')).toBe(false)
  })

  it('reads an unknown or Omnipool deep link as All', () => {
    expect(parsePoolType('uniswapv3')).toBe('uniswapv3')
    expect(parsePoolType('omnipool')).toBe('all')
    expect(parsePoolType(null)).toBe('all')
  })
})

// A pool holding another listed pool's share (the Omnipool's GETH over stableswap
// 4200; a v3 pool pairing HOLLAR with it) counts that pool's reserves again. The
// API marks such a leg `nested`; any total over a set of pools leaves it out only
// when the pool it claims is in the same set.
describe('Liquidity pooled total', () => {
  const leg = (assetId: number, usd: number, nested?: { poolId: number; usd: number }) =>
    ({ asset: { assetId, iconAssetId: assetId, symbol: `A${assetId}`, name: null, decimals: 12, parachainId: null, origin: null } as never, amount: '1', usd, sharePct: null, ...(nested ? { nested } : {}) })
  const omnipool: PoolListEntry = { kind: 'omnipool', poolId: null, name: 'Omnipool', tvlUsd: 1_000, sharePct: null, hasPegs: false,
    composition: [leg(5, 900), leg(420, 100, { poolId: 4200, usd: 100 })] }
  const inner: PoolListEntry = { kind: 'stableswap', poolId: 4200, name: 'GETH', tvlUsd: 400, sharePct: null, hasPegs: false, composition: [leg(34, 400)] }
  const v3: PoolListEntry = { kind: 'uniswapv3', poolId: null, address: '0x01', name: 'HOLLAR / GETH', tvlUsd: 60, sharePct: null, hasPegs: false,
    composition: [leg(222, 40), leg(420, 20, { poolId: 4200, usd: 20 })] }

  it('counts a pool held inside another once, only when both are in the set', () => {
    expect(pooledTotalUsd([omnipool, inner, v3])).toBe(1_340)
    // Stableswap alone: no holder of 4200 is in the set.
    expect(pooledTotalUsd(poolsOfType([omnipool, inner, v3], 'stableswap'))).toBe(400)
    // Uniswap v3 alone: the pool it claims is not in the set, so its leg is the only count.
    expect(pooledTotalUsd(poolsOfType([omnipool, inner, v3], 'uniswapv3'))).toBe(60)
    // An unpriced pool adds nothing.
    expect(pooledTotalUsd([{ ...inner, tvlUsd: null }])).toBe(0)
  })

  it('heads the All view with the API\'s de-nested total', () => {
    const qc = new QueryClient()
    qc.setQueryData<PoolsIndexResponse>(['pools'], { totalTvlUsd: 1_340, nestedTvlUsd: 120, pools: [omnipool, inner, v3] })
    const html = renderToStaticMarkup(<QueryClientProvider client={qc}><Liquidity /></QueryClientProvider>)
    expect(html).toContain('$1.34k</span> pooled across')
  })
})


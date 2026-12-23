import { describe, expect, it } from 'vitest'
import React from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { PriceChart } from '../src/components/PriceChart'

const chart = (change24h: number | null) => renderToStaticMarkup(
  <QueryClientProvider client={new QueryClient()}><PriceChart data={[1, 1.1, 1.2]} price={1.2} change24h={change24h} /></QueryClientProvider>,
)

describe('the price chart\'s performance chips', () => {
  it('state the 24-hour change in percent, as the price line above the chart does', () => {
    expect(chart(0.0288)).toContain('+2.88%')
    expect(chart(-0.105)).toContain('-10.50%')
    expect(chart(null)).not.toContain('24H')
  })
})

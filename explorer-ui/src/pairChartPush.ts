import { useEffect, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { subscribeFrames } from './live'
import { pushRefetch } from './pushRefetch'
import type { PairChart } from './types'

// The pair chart needs both pipelines: the price head for USD ratios (`main` in a
// head frame), the raw head for route prices and the pair's swap volume (`head`).
// They index the chain independently and either can land first, usually within half
// a second of the other. So the chart follows the two together, as Preis's charts do
// (preis-ui/src/live.ts), and neither the price generation nor the finalized head alone.
export interface PairHeads {
  price: number
  raw: number
  /** The price generation (`price` in a frame), compared for difference: it moves only when a price did. */
  generation: number
}

const height = (value: unknown): number => {
  const block = Number(value)
  return Number.isSafeInteger(block) ? block : 0
}

/** The heads after a frame, or null when it moves none. A frame without `main` counts its `head` for both. */
export function parsePairHeads(data: string, previous: PairHeads): PairHeads | null {
  try {
    const frame = JSON.parse(data) as { head?: unknown; main?: unknown; price?: unknown }
    const price = Math.max(previous.price, height(frame.main ?? frame.head))
    const raw = Math.max(previous.raw, height(frame.head))
    const generation = height(frame.price) || previous.generation
    return price > previous.price || raw > previous.raw || generation !== previous.generation ? { price, raw, generation } : null
  } catch { return null }
}

/**
 * Decides which frames refetch the chart. A priced block is one refetch once the raw
 * pipeline has reached it too. Until then a route-priced chart (`routePriced`) would
 * find nothing new and waits, while any other shows a moved price at once. A raw
 * head still short at the next priced block holds nothing back any longer.
 */
export function pairRefetchGate(start: PairHeads): (heads: PairHeads, routePriced: boolean) => boolean {
  let seen = start
  let owed = start.raw < start.price
  return (heads, routePriced) => {
    const blockPriced = heads.price > seen.price
    const priceMoved = heads.generation !== seen.generation
    seen = heads
    const whole = heads.raw >= heads.price
    const overdue = owed && blockPriced
    owed ||= blockPriced
    if (owed && whole) {
      owed = false
      return true
    }
    return overdue || (priceMoved && (whole || !routePriced))
  }
}

/**
 * Calls `refetch` whenever the chart on screen (`shown`, undefined while its first
 * read runs) has something new to ask for. A hidden tab asks once, when it is shown.
 * A first read is not started over, so what came in while it ran is asked for when
 * it ends: tell `landed`.
 */
export function followPairHeads(shown: () => PairChart | undefined, refetch: () => void): { landed: () => void; stop: () => void } {
  let heads: PairHeads | null = null
  let due: ReturnType<typeof pairRefetchGate> | null = null
  let waiting = false
  let missed = false
  const ask = () => {
    waiting = document.hidden
    if (waiting) return
    missed = !shown()
    refetch()
  }
  const onVisible = () => { if (waiting) ask() }
  document.addEventListener('visibilitychange', onVisible)
  const stop = subscribeFrames(data => {
    const next = parsePairHeads(data, heads ?? { price: 0, raw: 0, generation: 0 })
    if (!next) return
    if (!heads || !due) {
      // Where the chart starts from. A read under way asks at these heads; candles
      // already there may be older.
      heads = next
      due = pairRefetchGate(next)
      if (shown()) ask()
      return
    }
    heads = next
    if (due(next, shown()?.candles.at(-1)?.priceSource === 'route')) ask()
  })
  return {
    landed: () => { if (missed) ask() },
    stop: () => {
      stop()
      document.removeEventListener('visibilitychange', onVisible)
    },
  }
}

/** Refetches the mounted pair chart as new blocks reach it. */
export function usePairChartPush(chart: PairChart | undefined): void {
  const client = useQueryClient()
  const shown = useRef(chart)
  const follow = useRef<ReturnType<typeof followPairHeads> | null>(null)
  useEffect(() => {
    const following = followPairHeads(() => shown.current, () => pushRefetch(client, ['pair-chart']))
    follow.current = following
    return following.stop
  }, [client])
  useEffect(() => {
    shown.current = chart
    if (chart) follow.current?.landed()
  }, [chart])
}

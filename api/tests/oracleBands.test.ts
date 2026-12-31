import { describe, expect, it } from 'vitest'
import { DeviationTracker, jitterEpisodes, usualRange } from '../src/services/oracleBands.ts'

const DAY = 86_400
const T0 = 1_788_220_800                                   // a full hour

/** Minutes of a series: `value(i)` percent at minute i, starting at `from`. */
const feed = (t: DeviationTracker, from: number, minutes: number, value: (i: number) => number) => {
  for (let i = 0; i < minutes; i++) t.push(from + i * 60, value(i))
  return from + minutes * 60
}
/** Two days wandering `spread` around `centre`. */
const settled = (centre = 0, spread = 0) => {
  const t = new DeviationTracker()
  return { t, at: feed(t, T0, 2 * 1440, i => centre + spread * Math.sin(i / 97)) }
}

describe('usualRange', () => {
  it('is the median, give or take three times what 95% of the samples stay within', () => {
    const r = usualRange(Array.from({ length: 101 }, (_, i) => 1 + (i - 50) / 100))!
    expect(r.usualPct).toBeCloseTo(1)
    expect(r.bandPct).toBeCloseTo(1.425, 1)
  })
  it('is never narrower than 0.3% or wider than 5%', () => {
    expect(usualRange([0.1, 0.1, 0.1])!.bandPct).toBe(0.3)
    expect(usualRange([-40, 0, 40])!.bandPct).toBe(5)
    expect(usualRange([])).toBeNull()
  })
})

describe('DeviationTracker', () => {
  it('judges the same 1% as an event for a calm asset and as nothing for a restless one', () => {
    const calm = settled(0, 0.05), restless = settled(0, 0.6)
    feed(calm.t, calm.at, 10, () => 1)
    feed(restless.t, restless.at, 10, () => 1)
    expect(calm.t.episodes).toHaveLength(1)
    expect(calm.t.openEpisode('above')).toMatchObject({ side: 'above', startedAt: calm.at, open: true })
    expect(restless.t.episodes).toHaveLength(0)
  })

  it('measures from the asset’s own usual distance, in both directions', () => {
    const { t, at } = settled(1.2, 0.02)                   // a feed that has drifted 1.2% off for good
    feed(t, at, 10, () => 1.25)
    expect(t.episodes).toHaveLength(0)
    feed(t, at + 600, 10, () => 0.5)                       // still above the market, but far below usual
    expect(t.episodes.map(e => e.side)).toEqual(['below'])
  })

  it('waits five minutes for a small excess and not at all for a large one', () => {
    const slow = settled()
    feed(slow.t, slow.at, 4, () => 0.5)
    expect(slow.t.episodes).toHaveLength(0)
    slow.t.push(slow.at + 4 * 60, 0.5)
    expect(slow.t.episodes).toHaveLength(1)
    const jump = settled()
    jump.t.push(jump.at, -0.95)
    expect(jump.t.openEpisode('below')).toMatchObject({ peakPct: -0.95 })
  })

  it('stays one episode while the price moves around the limit, and ends after a calm hour', () => {
    const { t, at } = settled()
    let to = feed(t, at, 120, i => (i % 20 < 10 ? 0.5 : 0.2))
    expect(t.episodes).toHaveLength(1)
    to = feed(t, to, 49, () => 0)                          // the last ten were calm already
    expect(t.episodes[0].open).toBe(true)
    to = feed(t, to, 2, () => 0)
    expect(t.episodes[0].open).toBe(false)
    feed(t, to, 5, () => 0.5)
    expect(t.episodes).toHaveLength(2)
  })

  it('has no opinion before a day of prices, nor about one that starts out of range', () => {
    const t = new DeviationTracker()
    let at = feed(t, T0, 1380, () => 0)
    at = feed(t, at, 10, () => 9)
    expect(t.range).toBeNull()
    expect(t.episodes).toHaveLength(0)
    feed(t, at, 120, () => 9)
    expect(t.range).not.toBeNull()
    expect(t.episodes).toHaveLength(0)
  })

  it('gives the same result however the minutes arrive, repeats included', () => {
    const value = (i: number) => (i > 2 * 1440 && i % 400 < 30 ? 1.5 : 0.1 * Math.sin(i / 31))
    const once = new DeviationTracker(), twice = new DeviationTracker()
    feed(once, T0, 3 * 1440, value)
    feed(twice, T0, 2000, value)
    feed(twice, T0, 3 * 1440, value)
    expect(twice.episodes).toEqual(once.episodes)
    expect(once.episodes.length).toBeGreaterThan(1)
  })
})

describe('jitterEpisodes', () => {
  /** One step every `every` seconds through the given prices. */
  const steps = (values: number[], every = 600, from = T0) => values.map((value, i) => ({ t: from + i * every, value }))

  it('opens on small jumps back and forth that a deviation check cannot see', () => {
    const { now, episodes } = jitterEpisodes(steps([1, 1.002, 1, 1.002, 1, 1.002, 1]), T0 + 3600)
    expect(episodes).toHaveLength(1)
    expect(episodes[0].open).toBe(true)
    expect(now.turns).toBe(5)
    expect(now.pathPct).toBeCloseTo(1.2, 1)
    expect(now.netPct).toBeCloseTo(0, 5)
  })

  it('leaves a price that moves one way alone, however far', () => {
    expect(jitterEpisodes(steps([1, 1.01, 1.02, 1.03, 1.04, 1.05]), T0 + 3600).episodes).toHaveLength(0)
  })

  it('leaves a single dip and return alone', () => {
    expect(jitterEpisodes(steps([1, 0.99, 1]), T0 + 3600).episodes).toHaveLength(0)
  })

  it('ends once three hours no longer hold the movement, whenever it is asked', () => {
    const s = steps([1, 1.002, 1, 1.002, 1, 1.002, 1])
    const later = jitterEpisodes(s, T0 + DAY).episodes
    expect(later).toHaveLength(1)
    expect(later[0]).toMatchObject({ open: false, startedAt: T0 + 600, lastMoveAt: T0 + 3600 })
    expect(later[0].peakPct).toBe(jitterEpisodes(s, T0 + 3600).episodes[0].peakPct)
  })
})

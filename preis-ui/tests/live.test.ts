import { describe, expect, it } from 'vitest'
import { crossPairRefetchGate, HEAD_SILENCE_LIMIT_MS, headStreamFresh, parseHeads } from '../src/live'

// A pushed head only counts when it advances: reconnects replay the current
// heads, which must not re-trigger the chart's candle poll.
describe('parseHeads', () => {
  const at = (price: number, raw: number) => ({ price, raw })

  it('reads the price head and the raw head apart', () => {
    expect(parseHeads('{"head":13488202,"main":13488200}', at(13488199, 13488199))).toEqual(at(13488200, 13488202))
    expect(parseHeads('{"head":13488205,"main":13488200}', at(13488200, 13488202))).toEqual(at(13488200, 13488205))
  })

  it('counts head for both when main is absent', () => {
    expect(parseHeads('{"head":13488200}', at(13488199, 13488199))).toEqual(at(13488200, 13488200))
  })

  it('ignores replayed heads and never steps back', () => {
    expect(parseHeads('{"head":13488201,"main":13488200}', at(13488200, 13488201))).toBeNull()
    expect(parseHeads('{"head":13488199}', at(13488200, 13488200))).toBeNull()
    expect(parseHeads('{"head":13488203,"main":13488199}', at(13488200, 13488201))).toEqual(at(13488200, 13488203))
  })

  it('ignores malformed frames', () => {
    for (const data of ['not json', '{"head":"soon"}', '{}']) expect(parseHeads(data, at(0, 0))).toBeNull()
  })
})

// Two pipelines feed a cross-pair chart. A block is worth one request once both have
// written it, and never waits longer than the next price push.
describe('crossPairRefetchGate', () => {
  /** The refetches a run of [price, raw] heads causes. */
  const run = (routePriced: boolean, start: [number, number], ...frames: Array<[number, number]>) => {
    const due = crossPairRefetchGate({ price: start[0], raw: start[1] })
    let seen = start[0]
    return frames.map(([price, raw]) => {
      const priceMoved = price > seen
      seen = price
      return due({ price, raw }, priceMoved, routePriced)
    })
  }

  it('refetches once when both heads arrive together, or the raw one first', () => {
    for (const routePriced of [true, false]) {
      expect(run(routePriced, [100, 100], [103, 103])).toEqual([true])
      expect(run(routePriced, [100, 100], [100, 103], [103, 103])).toEqual([false, true])
    }
  })

  it('holds a route-priced chart back until the raw head has reached the price head', () => {
    expect(run(true, [100, 100], [103, 100], [103, 102], [103, 103], [103, 104])).toEqual([false, false, true, false])
  })

  it('shows any other cross pair its price at once, then the volume', () => {
    expect(run(false, [100, 100], [103, 100], [103, 103])).toEqual([true, true])
  })

  it('stops waiting for a raw head that is still short at the next price push', () => {
    expect(run(true, [100, 100], [103, 100], [106, 100], [109, 100], [109, 109])).toEqual([false, true, true, true])
  })

  it('refetches for the raw head a chart opened between the two still lacks', () => {
    expect(run(true, [103, 100], [103, 103])).toEqual([true])
  })
})

// EventSource fires `error` when the socket DROPS, never when it stays open and
// stops delivering — a suspended laptop or an idle proxy holding the connection
// leaves it open and silent. This flag is the only thing deciding whether the
// chart's fallback poll and the indexer chip's refetch run at all, so an open
// socket alone must not count as healthy: silence has to hand the surfaces back
// to their timers.
describe('headStreamFresh', () => {
  const now = 1_760_000_000_000

  it('is healthy only while frames keep arriving', () => {
    expect(headStreamFresh(true, now - 1_000, now)).toBe(true)
    expect(headStreamFresh(true, now - (HEAD_SILENCE_LIMIT_MS - 1), now)).toBe(true)
  })

  it('goes unhealthy once the open socket falls silent', () => {
    expect(headStreamFresh(true, now - HEAD_SILENCE_LIMIT_MS, now)).toBe(false)
    expect(headStreamFresh(true, now - 3_600_000, now)).toBe(false)
  })

  it('is never healthy before the first frame, or with the socket down', () => {
    expect(headStreamFresh(true, 0, now)).toBe(false)
    expect(headStreamFresh(false, now, now)).toBe(false)
  })

  // A stalled stream must not sit just under the window forever: the limit is
  // several nominal blocks, not minutes.
  it('gives up within a minute of the last frame', () => {
    expect(HEAD_SILENCE_LIMIT_MS).toBeLessThanOrEqual(60_000)
    expect(HEAD_SILENCE_LIMIT_MS).toBeGreaterThanOrEqual(12_000)
  })
})

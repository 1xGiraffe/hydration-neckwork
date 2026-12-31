// When an oracle price is out of line, as pure functions over price series.
//
// Two questions, because one cannot answer the other:
//
//  * DEVIATION — how far a money market's oracle price sits from the price trades set.
//    No single threshold fits: a coin's feed only republishes past a set move, so half a
//    percent of lag is its normal state, while for a tokenised fund it is an event, and a
//    feed nobody updates drifts away for good. So each asset is held against ITS OWN recent
//    range: the median of its deviation over the last week (`usual`) give or take a `band`,
//    three times the distance that 95% of that week stayed within.
//  * JITTER — how much a feed moves back and forth without getting anywhere. A stableswap
//    pool pegged to a feed follows it, so its market price moves along and shows no
//    deviation, while every swing lets a trader take a little from the pool.
//
// Both produce EPISODES: one opens when the threshold is crossed and closes once the price
// has calmed down, so a value moving around the threshold is one episode, not many.

const MINUTE = 60
const HOUR = 3600
const DAY = 86_400

export const DEVIATION_RULES = {
  /** The span the usual range is taken from, and the least of it that must have been seen. */
  rangeSec: 7 * DAY,
  minRangeSec: DAY,
  /** One sample per this many seconds goes into the usual range. */
  sampleSec: 300,
  spreadShare: 0.95,
  spreadTimes: 3,
  /** The band is never narrower or wider than this, in percent. */
  minBandPct: 0.3,
  maxBandPct: 5,
  /** Minutes in a row past the band before it counts, unless it is `jumpBands` bands out. */
  holdMinutes: 5,
  jumpBands: 3,
  /** Minutes in a row within `calmShare` of the band before the episode is over. */
  calmMinutes: 60,
  calmShare: 0.8,
} as const

export interface UsualRange { usualPct: number; bandPct: number }

/** The median of the samples and the band around it; samples in percent, null for none. */
export function usualRange(samples: readonly number[]): UsualRange | null {
  if (!samples.length) return null
  const sorted = Float64Array.from(samples).sort()
  const usualPct = quantile(sorted, 0.5)
  const distances = Float64Array.from(samples, v => Math.abs(v - usualPct)).sort()
  const spread = quantile(distances, DEVIATION_RULES.spreadShare) * DEVIATION_RULES.spreadTimes
  return { usualPct, bandPct: Math.min(DEVIATION_RULES.maxBandPct, Math.max(DEVIATION_RULES.minBandPct, spread)) }
}

function quantile(sorted: ArrayLike<number>, q: number): number {
  const at = (sorted.length - 1) * q
  const lo = Math.floor(at)
  const hi = Math.min(sorted.length - 1, lo + 1)
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (at - lo)
}

export type Side = 'above' | 'below'

export interface DeviationEpisode {
  side: Side
  /** Unix seconds: the minute it was crossed, and the last minute past the band. */
  startedAt: number
  lastPastAt: number
  open: boolean
  /** The deviation furthest from usual, in percent, and that distance. */
  peakPct: number
  peakDistancePct: number
  usualPct: number
  bandPct: number
}

interface SideState { armed: boolean | null; past: number; calm: number; episode: DeviationEpisode | null }
const freshSide = (): SideState => ({ armed: null, past: 0, calm: 0, episode: null })

/**
 * One asset's deviation, fed one value per closed minute in ascending order. The same
 * minutes always give the same episodes, so a restart that replays them picks up where
 * the last process stopped.
 */
export class DeviationTracker {
  private samples: { t: number; v: number }[] = []
  private sampledBucket = -1
  private rangeHour = -1
  private sides: Record<Side, SideState> = { above: freshSide(), below: freshSide() }
  range: UsualRange | null = null
  lastMinute = 0
  valuePct: number | null = null
  episodes: DeviationEpisode[] = []

  push(minute: number, valuePct: number): void {
    if (minute <= this.lastMinute || !Number.isFinite(valuePct)) return
    this.lastMinute = minute
    this.valuePct = valuePct
    const hour = Math.floor(minute / HOUR)
    if (hour !== this.rangeHour) {
      this.rangeHour = hour
      this.refreshRange(hour * HOUR)
    }
    const bucket = Math.floor(minute / DEVIATION_RULES.sampleSec)
    if (bucket !== this.sampledBucket) {
      this.sampledBucket = bucket
      this.samples.push({ t: minute, v: valuePct })
    }
    if (!this.range) return
    this.step('above', minute, valuePct, this.range)
    this.step('below', minute, valuePct, this.range)
  }

  /** The range moves once an hour, over the samples before that hour. */
  private refreshRange(until: number): void {
    const from = until - DEVIATION_RULES.rangeSec
    const first = this.samples.findIndex(s => s.t >= from)
    this.samples = first < 0 ? [] : this.samples.slice(first)
    const span = this.samples.length * DEVIATION_RULES.sampleSec
    this.range = span >= DEVIATION_RULES.minRangeSec ? usualRange(this.samples.map(s => s.v)) : null
    this.episodes = this.episodes.filter(e => e.open || e.lastPastAt >= from)
  }

  private step(side: Side, minute: number, valuePct: number, { usualPct, bandPct }: UsualRange): void {
    const s = this.sides[side]
    const distance = side === 'above' ? valuePct - usualPct : usualPct - valuePct
    const past = distance >= bandPct
    s.past = past ? s.past + 1 : 0
    s.calm = distance < bandPct * DEVIATION_RULES.calmShare ? s.calm + 1 : 0
    // The first value only says where it stands: a series that begins past its band
    // was not seen crossing it.
    if (s.armed === null) { s.armed = !past; return }
    if (s.armed) {
      if (s.past < DEVIATION_RULES.holdMinutes && distance < bandPct * DEVIATION_RULES.jumpBands) return
      s.armed = false
      s.episode = {
        side, startedAt: minute - (s.past - 1) * MINUTE, lastPastAt: minute, open: true,
        peakPct: valuePct, peakDistancePct: distance, usualPct, bandPct,
      }
      this.episodes.push(s.episode)
      return
    }
    const e = s.episode
    if (e && past) {
      e.lastPastAt = minute
      if (distance > e.peakDistancePct) { e.peakDistancePct = distance; e.peakPct = valuePct }
    }
    if (s.calm >= DEVIATION_RULES.calmMinutes) {
      s.armed = true
      if (e) e.open = false
      s.episode = null
    }
  }

  openEpisode(side: Side): DeviationEpisode | null { return this.sides[side].episode }
}

export const JITTER_RULES = {
  windowSec: 3 * HOUR,
  /** Movement that led nowhere, in percent, and the least changes of direction behind it. */
  minPct: 0.5,
  minTurns: 4,
  /** A step smaller than this is not a movement. */
  minStepPct: 0.01,
  /** The episode is over once the window holds less than this share of `minPct`. */
  settleShare: 0.5,
} as const

export interface FeedStep { t: number; value: number }
export interface Movement {
  /** Every step added up, the distance actually covered, and what is left: the back and forth. */
  pathPct: number
  netPct: number
  jitterPct: number
  turns: number
}
export interface JitterEpisode { startedAt: number; lastMoveAt: number; open: boolean; peakPct: number; peak: Movement }

interface Move { t: number; pct: number }

function movesOf(steps: readonly FeedStep[]): Move[] {
  const moves: Move[] = []
  let from: number | null = null
  for (const s of steps) {
    if (!(s.value > 0)) continue
    if (from != null) {
      const pct = Math.log(s.value / from) * 100
      // A tiny step stays pending until it adds up to a movement.
      if (Math.abs(pct) < JITTER_RULES.minStepPct) continue
      moves.push({ t: s.t, pct })
    }
    from = s.value
  }
  return moves
}

function measure(moves: readonly Move[], from: number, to: number): Movement {
  let path = 0, net = 0, turns = 0, last = 0
  for (let i = from; i < to; i++) {
    const { pct } = moves[i]
    path += Math.abs(pct)
    net += pct
    const sign = Math.sign(pct)
    if (last && sign !== last) turns++
    last = sign
  }
  return { pathPct: path, netPct: net, jitterPct: path - Math.abs(net), turns }
}

/**
 * A feed's jitter episodes over its steps (ascending), and its movement in the window that
 * ends now. The window is judged whenever a step enters or leaves it, so the outcome does
 * not depend on when it was asked.
 */
export function jitterEpisodes(steps: readonly FeedStep[], nowSec: number): { now: Movement; episodes: JitterEpisode[] } {
  const moves = movesOf(steps).filter(m => m.t <= nowSec)
  const episodes: JitterEpisode[] = []
  let lo = 0, hi = 0
  let current = measure(moves, 0, 0)
  for (;;) {
    const enters = hi < moves.length ? moves[hi].t : Infinity
    const leaves = lo < hi ? moves[lo].t + JITTER_RULES.windowSec : Infinity
    const at = Math.min(enters, leaves)
    if (at > nowSec) break
    // Everything that happens at one moment is judged as one change of the window.
    while (hi < moves.length && moves[hi].t === at) hi++
    while (lo < hi && moves[lo].t + JITTER_RULES.windowSec <= at) lo++
    current = measure(moves, lo, hi)
    let open = episodes.at(-1)?.open ? episodes.at(-1)! : null
    if (open && current.jitterPct < JITTER_RULES.minPct * JITTER_RULES.settleShare) {
      open.open = false
      open = null
    }
    if (!open && current.jitterPct >= JITTER_RULES.minPct && current.turns >= JITTER_RULES.minTurns) {
      open = { startedAt: moves[lo].t, lastMoveAt: at, open: true, peakPct: 0, peak: current }
      episodes.push(open)
    }
    if (!open) continue
    if (enters === at) open.lastMoveAt = at
    if (current.jitterPct > open.peakPct) {
      open.peakPct = current.jitterPct
      open.peak = current
    }
  }
  return { now: current, episodes }
}

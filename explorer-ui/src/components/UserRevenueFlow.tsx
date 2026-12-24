import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AddrPill, Usd, F } from './ui'
import { RiverFullscreenButton, RiverLegend, type RiverProps } from './RevenueFlow'
import { useRevenueHollarColor } from '../hooks/useRevenueHollarColor'
import { useMediaQuery } from '../hooks/useMediaQuery'
import { subscribeFrame } from '../hooks/flowLoop'
import { createRateScheduler, userRiverModeLabel, useUserRevenueFlowStream, type RateEmission, type RateScheduler } from '../hooks/useUserRevenueFlowStream'
import { USER_REVENUE_STREAM_LABEL, userRevenueColor, userRevenueLegendItems } from './revenueColors'
import type { UserRevenueFlowResponse } from '../types'

// The user river — the twin of the protocol river (RevenueFlow.tsx): what
// users EARN drifts in from the right (from below on phones) into the counter,
// each stream in its own colour (revenueColors.ts). Costs users pay are not
// part of it (the /revenue/users breakdown states them); the counter is the
// gross amount earned while watching. It is LIVE wherever a per-block source
// exists — LP fees, GIGAHDX inflows and referrer commissions as events, lending
// as per-block drips — and runs the revisable streams (token accrual, farms,
// voting) and legacy staking at their 24h mean (see useUserRevenueFlowStream.ts),
// and says so. Sub-cent residuals reach the counter after a short wait, so it
// settles on everything earned. Both rivers draw on the one shared frame loop (flowLoop.ts) and
// split one particle budget; with prefers-reduced-motion there are no particles
// at all — the counter, a ledger of the newest live earnings and the drip
// rates. Full screen
// is the page's (one view, both rivers): the river only renders the button and
// adapts to `fullscreen`.

interface Particle extends RateEmission {
  lane: number
  durationMs: number
  sizePx: number
  travelPx: number
}

function fraction(seed: string): number {
  let h = 2166136261
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 8) / 0x00ffffff
}

/** Mote diameter from magnitude: $0.01 → ~5px, $0.05 → ~9px. */
function moteSize(usd: number): number {
  const magnitude = Math.log10(Math.max(usd, 0.001) / 0.001)
  return Math.round(Math.min(11, 3 + magnitude * 2.6))
}

/** The api's "<stream> · <asset>" label under the legend's short stream name, so a pill has room for the asset. */
const shortLabel = ({ stream, label }: { stream: string; label: string }): string => {
  const [head, ...asset] = label.split(' · ')
  return [USER_REVENUE_STREAM_LABEL[stream] ?? head, ...asset].join(' · ')
}

const nowMs = () => Date.now()
/** An accumulated amount is worth a particle from one cent. */
const EMIT_USD = 0.01
const PILL_USD = 0.05
const STRAY_MS = 90_000
/** Rows the reduced-motion ledger keeps of the newest live earnings. */
const LEDGER_RECENT = 8


export function UserRevenueFlow({ maxActive = { desktop: 90, mobile: 20 }, fullscreen = false, onToggleFullscreen }: RiverProps) {
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)')
  // Full screen always runs left to right: its cells are wider than tall even stacked on a phone.
  const vertical = useMediaQuery('(max-width: 720px)') && !fullscreen
  const [scheduler] = useState<RateScheduler>(() => createRateScheduler({ emitUsd: EMIT_USD, pillUsd: PILL_USD, maxActive: maxActive.desktop, now: nowMs }))
  const [rates, setRates] = useState<UserRevenueFlowResponse | null>(null)
  const onRates = useCallback((r: UserRevenueFlowResponse) => setRates(r), [])
  useUserRevenueFlowStream(scheduler, onRates)
  useRevenueHollarColor()

  useEffect(() => {
    scheduler.setMaxActive(vertical ? maxActive.mobile : maxActive.desktop)
  }, [scheduler, vertical, maxActive.mobile, maxActive.desktop])

  const stageRef = useRef<HTMLDivElement>(null)
  const particlesRef = useRef<Particle[]>([])
  const [particles, setParticles] = useState<Particle[]>([])
  const [earnedUsd, setEarnedUsd] = useState(0)
  const [pulse, setPulse] = useState(0)
  const [recent, setRecent] = useState<RateEmission[]>([])
  // The layout the particles in flight were measured for.
  const layoutRef = useRef(`${fullscreen}:${vertical}`)

  useEffect(() => {
    const onFrame = (now: number) => {
      const { due, credit } = scheduler.drain(now)
      let earnedDelta = credit
      // Travel is measured at spawn: particles in flight when the stage
      // changes size (full screen in or out, a rotation past the breakpoint)
      // settle into the counter at once rather than stopping short or
      // overshooting it.
      const layout = `${fullscreen}:${vertical}`
      if (layoutRef.current !== layout) {
        layoutRef.current = layout
        const flown = particlesRef.current
        if (flown.length) {
          for (const p of flown) earnedDelta += p.usd
          particlesRef.current = []
          setParticles([])
          scheduler.setInFlight(0)
        }
      }
      if (!due.length && earnedDelta === 0) {
        // Prune strays a freeze swallowed the animationend of.
        if (particlesRef.current.some(p => now - p.at > STRAY_MS)) {
          const kept = particlesRef.current.filter(p => {
            if (now - p.at <= STRAY_MS) return true
            earnedDelta += p.usd
            return false
          })
          particlesRef.current = kept
          setParticles(kept)
          scheduler.setInFlight(kept.length)
          if (earnedDelta) setEarnedUsd(v => v + earnedDelta)
        }
        return
      }
      if (reducedMotion) {
        for (const e of due) earnedDelta += e.usd
        if (due.length) setRecent(prev => [...[...due].reverse(), ...prev].slice(0, LEDGER_RECENT))
      } else if (due.length) {
        const stage = stageRef.current
        const w = stage ? stage.clientWidth : 1200
        const h = stage ? stage.clientHeight : 420
        const spawned = due.map(e => {
          const laneSeed = fraction(`${e.id}:lane`)
          const paceSeed = fraction(`${e.id}:pace`)
          const base = (vertical ? 7_000 : 11_000) * (fullscreen ? 1.25 : 1)
          return {
            ...e,
            lane: 10 + laneSeed * 70,
            durationMs: Math.round(base + paceSeed * base * 0.4),
            sizePx: moteSize(e.usd),
            travelPx: vertical ? h - 140 : -(w - 172),
          }
        })
        const next = [...particlesRef.current, ...spawned]
        particlesRef.current = next
        setParticles(next)
        scheduler.setInFlight(next.length)
      }
      if (earnedDelta) setEarnedUsd(v => v + earnedDelta)
    }
    return subscribeFrame(onFrame)
  }, [scheduler, reducedMotion, vertical, fullscreen])

  function arrive(p: Particle): void {
    particlesRef.current = particlesRef.current.filter(x => x.id !== p.id)
    setParticles(particlesRef.current)
    scheduler.setInFlight(particlesRef.current.length)
    // Settled on ARRIVAL, so the counter never runs ahead of what visibly flowed.
    setEarnedUsd(v => v + p.usd)
    setPulse(x => x + 1)
  }

  const ledger = useMemo(() => (rates?.drips ?? []).slice(0, 12), [rates])
  const legendItems = useMemo(() => userRevenueLegendItems(rates?.drips ?? [], rates?.liveStreams ?? []), [rates])
  const legend = <RiverLegend items={legendItems} label="User Revenue streams" />
  // Live per block wherever a source exists; the revisable streams and legacy staking at their trailing mean.
  const modeLabel = userRiverModeLabel(rates)

  if (reducedMotion) {
    return (
      <>
      <div className={`rev-river rev-ledger-mode ur-river${fullscreen ? ' rev-fullscreen' : ''}`}>
        {onToggleFullscreen && <RiverFullscreenButton fullscreen={fullscreen} onToggle={onToggleFullscreen} />}
        <div className="rev-counter" aria-live="off">
          <div className="rev-counter-num mono"><Usd v={earnedUsd} /></div>
          <div className="rev-counter-sub">earned by users while watching · {modeLabel}</div>
        </div>
        <div className="rev-ledger">
          {recent.length === 0 && ledger.length === 0 && <div className="rev-empty">Waiting for the next earnings…</div>}
          {recent.map(e => (
            <div className="rev-ledger-row" key={e.id}>
              <span className="rev-dot" style={{ background: userRevenueColor(e.stream) }} />
              <span className="rev-ledger-label">{e.account ? <AddrPill account={e.account} noCopy /> : shortLabel(e)}</span>
              <span className="mono"><Usd v={e.usd} /></span>
            </div>
          ))}
          {ledger.map(d => (
            <div className="rev-ledger-row" key={d.key}>
              <span className="rev-dot" style={{ background: userRevenueColor(d.stream) }} />
              <span className="rev-ledger-label">{shortLabel(d)}{d.mode === 'mean' ? ` · ${rates?.revisableMeanHours ?? 24}h average` : ''}</span>
              <span className="mono">{F.usd(rates ? d.usdPerBlock * (3_600 / rates.blockSeconds) : 0)}/h</span>
            </div>
          ))}
        </div>
      </div>
      {legend}
      </>
    )
  }

  return (
    <>
    <div className={`rev-river ur-river${vertical ? ' rev-vertical' : ''}${fullscreen ? ' rev-fullscreen' : ''}`}>
      <div className="rev-current" aria-hidden="true" />
      {onToggleFullscreen && <RiverFullscreenButton fullscreen={fullscreen} onToggle={onToggleFullscreen} />}
      <div className={`rev-counter${pulse % 2 === 0 ? ' pulse-a' : ' pulse-b'}`}>
        <div className="rev-counter-num mono"><Usd v={earnedUsd} /></div>
        <div className="rev-counter-sub">earned by users while watching</div>
      </div>
      <div className="rev-stage" ref={stageRef} aria-hidden={particles.length === 0 ? undefined : true}>
        {particles.map(p => {
          const tint = userRevenueColor(p.stream)
          const style = { '--lane': `${p.lane}%`, '--dur': `${p.durationMs}ms`, '--travel': `${p.travelPx}px`, '--size': `${p.sizePx}px`, '--tint': tint } as React.CSSProperties
          return p.kind === 'pill' ? (
            <div key={p.id} className="rev-particle rev-pill" style={style} onAnimationEnd={() => arrive(p)}>
              <span className="rev-dot" style={{ background: tint }} />
              {p.account
                // noFocus: the stage is aria-hidden, so a tab stop here would land focus on content assistive tech cannot see.
                ? <AddrPill account={p.account} noCopy noFocus />
                : <span className="rev-pill-label">{shortLabel(p)}</span>}
              <span className="rev-pill-usd mono">{F.usd(p.usd)}</span>
            </div>
          ) : (
            <span
              key={p.id}
              className="rev-particle rev-mote"
              title={`${shortLabel(p)} · ${F.usd(p.usd)}`}
              style={style}
              onAnimationEnd={() => arrive(p)}
            />
          )
        })}
      </div>
      <div className="rev-river-foot">
        <span className="ur-foot-note">{modeLabel}</span>
      </div>
    </div>
    {legend}
    </>
  )
}

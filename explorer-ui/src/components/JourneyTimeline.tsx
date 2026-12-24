import { useState, type ReactNode } from 'react'
import { ChainBadge, ExternalAccountPill, HydrationBadge, explorerSiteName } from './ActivityTable'
import { GuardianBar } from './JourneyChips'
import { AddrPill, Ago, F, FinalizedBadge } from './ui'
import { Link, paths } from '../router'
import { useJourney } from '../hooks/useExplorerData'
import { fmtDuration } from '../utils/dca'
import { JOURNEY_LABEL, journeyUnderWay, journeyWaitsFor } from '../utils/journey'
import type { JourneyDetail, JourneyEnd, JourneyStep, OnwardLeg } from '../types'
import '../styles/journey.css'

const chainBadge = (chain: string) => (chain === 'Hydration' ? <HydrationBadge /> : <ChainBadge chain={chain} />)

export function JourneyEndPill({ end }: { end: JourneyEnd }) {
  if (end.local) return <AddrPill account={end.local} />
  return end.account ? <ExternalAccountPill account={end.account} /> : null
}

function Step({ state, title, children }: { state: 'done' | 'now' | 'next' | 'fail'; title: ReactNode; children?: ReactNode }) {
  return (
    <li className={`jl-step ${state}`}>
      <span className="jl-dot" aria-hidden="true" />
      <div className="jl-body"><div className="jl-title">{title}</div>{children && <div className="jl-facts">{children}</div>}</div>
    </li>
  )
}

const STEP_VERB: Record<JourneyStep['kind'], string> = { sent: 'Sent on', hop: 'Passed', received: 'Arrived on' }

function ChainStep({ step, now }: { step: JourneyStep; now: number }) {
  return (
    <Step state={step.ok ? 'done' : 'fail'} title={<>{step.ok ? STEP_VERB[step.kind] : 'Failed on'} {chainBadge(step.chain)}</>}>
      <span className="mono"><Ago ts={step.at} now={now} /></span>
      {step.blockHeight != null && (step.chain === 'Hydration'
        ? <span>block <Link className="hash mono" to={paths.block(step.blockHeight)}>{F.int(step.blockHeight)}</Link></span>
        : <span>block <span className="mono">{F.int(step.blockHeight)}</span></span>)}
      {step.txUrl && step.chain !== 'Hydration' && <a className="ext-link" href={step.txUrl} target="_blank" rel="noopener">{explorerSiteName(step.txUrl)} ↗</a>}
      {!step.finalized && <FinalizedBadge finalized={false} />}
    </Step>
  )
}

// The attestation, as Wormholescan shows it: how many of the guardians signed, against
// the quorum a redemption needs, and who and when on request.
function GuardianStep({ journey }: { journey: JourneyDetail }) {
  const [open, setOpen] = useState(false)
  const { guardians, signing } = journey
  if (!guardians) return null
  const met = guardians.signed >= guardians.quorum
  const signers = [...(signing?.signers ?? [])].sort((a, b) => (a.at ?? '~').localeCompare(b.at ?? '~') || (a.index ?? 99) - (b.index ?? 99))
  return (
    <Step state={met ? 'done' : guardians.signed ? 'now' : 'next'} title={<>Bridge signatures <span className="mono jl-count">{guardians.signed}/{guardians.quorum}</span></>}>
      <GuardianBar guardians={guardians} />
      <span className="muted">{`${guardians.signed} of ${guardians.total} Wormhole guardians signed, ${guardians.quorum} needed`}{signing?.signedAt && signing.signedAt !== journey.sentAt && <> · <span title={F.datetime(signing.signedAt)}>{fmtDuration(Math.max(0, (Date.parse(signing.signedAt) - Date.parse(journey.sentAt ?? signing.signedAt)) / 1000))} after the send</span></>}</span>
      {signing && <a className="ext-link" href={signing.url} target="_blank" rel="noopener">{met || signing.signedAt ? 'Signed message on Wormholescan' : 'Wormholescan'} ↗</a>}
      {signers.length > 0 && <button type="button" className="jl-more" aria-expanded={open} onClick={() => setOpen(v => !v)}>{open ? 'Hide signers' : 'Show signers'}</button>}
      {open && <ul className="jl-signers">{signers.map(s => (
        <li key={s.address || s.index} title={s.address}><span>{s.name || `Guardian ${s.index ?? '?'}`}</span>{s.at && <span className="mono muted" title={F.datetime(s.at)}>{new Date(s.at).toISOString().slice(11, 19)} UTC</span>}</li>
      ))}</ul>}
    </Step>
  )
}

const ONWARD_END: Partial<Record<NonNullable<OnwardLeg['status']>, ['done' | 'fail', string]>> = {
  SUCCESS: ['done', 'Paid out on'], REFUNDED: ['fail', 'Refunded, not paid out on'], FAILED: ['fail', 'Payout failed on'],
}

/** A transfer's way from its origin to its destination. `after` adds what follows the arrival. */
export function JourneyTimeline({ journey, now, after }: { journey: JourneyDetail; now: number; after?: ReactNode }) {
  const [sent, rest] = [journey.steps.filter(s => s.kind === 'sent'), journey.steps.filter(s => s.kind !== 'sent')]
  const live = journeyUnderWay(journey.status)
  const onwardEnd = ONWARD_END[journey.onward?.status ?? 'PROCESSING']
  return (
    <ol className="journey-line">
      {sent.map(s => <ChainStep key="sent" step={s} now={now} />)}
      <GuardianStep journey={journey} />
      {rest.map((s, i) => <ChainStep key={`${s.kind}${i}`} step={s} now={now} />)}
      {live && <Step state="now" title={journeyWaitsFor(journey)} />}
      {(journey.status === 'unconfirmed' || journey.status === 'dropped') && <Step state={journey.status === 'dropped' ? 'fail' : 'next'} title={journeyWaitsFor(journey)} />}
      {after ?? (journey.onward?.chain && journey.status !== 'dropped' && journey.status !== 'failed' && (
        <Step state={onwardEnd?.[0] ?? 'next'}
          title={<>{onwardEnd?.[1] ?? 'Headed for'} {chainBadge(journey.onward.chain)}{journey.onward.account && <ExternalAccountPill account={journey.onward.account} />}{journey.onward.status === undefined && <span className="muted">not followed further</span>}</>} />
      ))}
    </ol>
  )
}
export { Step as JourneyStepItem }

/** The route of an activity that crossed chains; nothing when no reader of ours saw it. */
export function JourneyCard({ id, now, after }: { id: string; now: number; after?: ReactNode }) {
  const { data } = useJourney(id, false)
  if (!data) return null
  const took = data.sentAt && data.receivedAt ? (Date.parse(data.receivedAt) - Date.parse(data.sentAt)) / 1000 : null
  // Of a transfer that goes on from there, the delivery is only the part up to `to`.
  const state = data.onward?.chain && data.status === 'delivered' ? `${JOURNEY_LABEL.delivered} on ${data.to.chain}` : JOURNEY_LABEL[data.status]
  return (
    <>
      <div className="sec-title-row"><h2 className="sec-title">Route</h2>
        <span className="muted jl-took">{took != null && took >= 0 ? `${state} in ${fmtDuration(took)}` : state}</span></div>
      <div className="detail-card"><JourneyTimeline journey={data} now={now} after={after} /></div>
    </>
  )
}

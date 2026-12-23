import type { ActivityRow, JourneySummary } from '../types'
import { isInFlight, JOURNEY_LABEL, journeyUnderWay, vaaUrl } from '../utils/journey'

const GUARDIANS = 19
const QUORUM = 13

/** Wormhole's attestation in one chip, linked to the VAA: signatures against those needed, as Wormholescan counts them, so more than enough reads 18/13. */
export function GuardianChip({ messageId, guardians }: { messageId: string | null | undefined; guardians?: JourneySummary['guardians'] }) {
  const url = vaaUrl(messageId)
  if (!url) return null
  const text = guardians
    ? `${guardians.signed} of ${guardians.total} Wormhole guardians signed, ${guardians.quorum} needed`
    : 'Signed by the Wormhole guardians'
  return (
    <a className="guardian-chip" href={url} target="_blank" rel="noopener" data-no-hover="true" title={`${text} · opens the VAA on Wormholescan`} aria-label={`${text}. Open the VAA on Wormholescan`}>
      {guardians ? <><GuardianBar guardians={guardians} />{guardians.signed}/{guardians.quorum}</> : 'VAA'}
    </a>
  )
}
export function GuardianBar({ guardians }: { guardians?: JourneySummary['guardians'] }) {
  const { signed, quorum, total } = guardians ?? { signed: 0, quorum: QUORUM, total: GUARDIANS }
  return (
    <span className={`guardian-bar${signed >= quorum ? ' met' : ''}`} aria-hidden="true">
      <span className="gb-fill" style={{ width: `${Math.min(100, (signed / total) * 100)}%` }} />
      <span className="gb-quorum" style={{ left: `${(quorum / total) * 100}%` }} />
    </span>
  )
}

/**
 * Where a transfer under way stands. Nothing for one that arrived, as the row itself says
 * so, except in a block that is not final yet (`landing`): no row of ours holds it then.
 */
export function JourneyTag({ journey, landing = false }: { journey: JourneySummary | undefined; landing?: boolean }) {
  if (!journey) return null
  if (landing && journey.status === 'delivered') return <span className="journey-tag"><span className="jt-dot" aria-hidden="true" />Finalizing</span>
  if (journeyUnderWay(journey.status)) return <span className="journey-tag"><span className="jt-dot" aria-hidden="true" />{JOURNEY_LABEL[journey.status]}</span>
  if (journey.status === 'failed' || journey.status === 'dropped') return <span className="badge fail">{JOURNEY_LABEL[journey.status]}</span>
  return null
}

/** Both, as a feed row carries them. */
export function JourneyChips({ r }: { r: ActivityRow }) {
  return <>
    <GuardianChip messageId={r.messageId} guardians={r.journey?.guardians} />
    {!r.xcmTrapped && <JourneyTag journey={r.journey} landing={isInFlight(r)} />}
  </>
}

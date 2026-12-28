import type { ActivityRow, JourneySummary } from '../types'
import { JOURNEY_LABEL, journeyUnderWay } from '../utils/journey'

const GUARDIANS = 19
const QUORUM = 13

/** Wormhole's attestation: signatures out of all guardians, with those needed marked. */
export function GuardianBar({ guardians }: { guardians?: JourneySummary['guardians'] }) {
  const { signed, quorum, total } = guardians ?? { signed: 0, quorum: QUORUM, total: GUARDIANS }
  return (
    <span className={`guardian-bar${signed >= quorum ? ' met' : ''}`} aria-hidden="true">
      <span className="gb-fill" style={{ width: `${Math.min(100, (signed / total) * 100)}%` }} />
      <span className="gb-quorum" style={{ left: `${(quorum / total) * 100}%` }} />
    </span>
  )
}

const failed = (journey: JourneySummary) => journey.status === 'failed' || journey.status === 'dropped'

/** Where a transfer that has not arrived stands, or that it never will. */
export function JourneyTag({ journey }: { journey: JourneySummary | undefined }) {
  if (!journey) return null
  if (journeyUnderWay(journey.status)) return <span className="journey-tag"><span className="jt-dot" aria-hidden="true" />{JOURNEY_LABEL[journey.status]}</span>
  return failed(journey) ? <span className="badge fail">{JOURNEY_LABEL[journey.status]}</span> : null
}

/** A feed row names only a failure: the row's edge already marks a transfer under way. */
export function RowJourneyTag({ r }: { r: ActivityRow }) {
  return r.journey && !r.xcmTrapped && failed(r.journey) ? <JourneyTag journey={r.journey} /> : null
}

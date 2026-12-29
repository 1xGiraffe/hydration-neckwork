import type { LooperStall, LooperState, LooperWork } from '../../types'

const REASON: Record<LooperStall | 'expired', string> = {
  aaveRefused: 'the money market refused a step',
  intentRejected: 'a swap could not be placed',
  intentTooSmall: 'a swap was too small to place',
  insufficientHeadroom: 'its health factor is too low to go on',
  tailUnfunded: 'there is still debt to repay',
  returned: 'a swap ran out of time',
  cancelled: 'a swap was cancelled',
  feeBudgetLow: 'it is running out of HDX for fees',
  expired: 'a swap took too long',
}
const WHILE: Record<LooperWork, string> = { building: 'building up', withdrawing: 'withdrawing', closing: 'closing' }
// A step fills some blocks before the explorer has read it: not late before this is over.
const LATE_AFTER = 90

/**
 * What the card says beside an open position, or null for one that is simply running: a word,
 * and for a paused one the sentence saying why. A step past its time counts as paused, which
 * the contract itself never says.
 */
export function looperStatus(state: LooperState | undefined, now = Date.now() / 1000): { label: string; paused: boolean; note?: string } | null {
  if (!state || state.status === 'active' || state.status === 'closed') return null
  const late = state.stepBy != null && now > state.stepBy + LATE_AFTER
  if (state.status !== 'paused' && !late) return { label: state.status, paused: false }
  const work = state.status === 'paused' ? state.work : state.status, reason = late ? 'expired' : state.reason
  return {
    label: 'paused', paused: true,
    note: `Paused${work ? ` while ${WHILE[work]}` : ''}${reason ? `: ${REASON[reason]}` : ''}. Only its owner can continue it.`,
  }
}

/** Supplied over net value, as the position's contract measures leverage; null for one that is worth nothing. */
export function leverageOf(supplied: number, borrowed: number): number | null {
  return supplied > borrowed && supplied > 0 ? supplied / (supplied - borrowed) : null
}

import type { ActivityRow, JourneyDetail, JourneyStatus } from '../types'

export const journeyUnderWay = (status: JourneyStatus | undefined): boolean =>
  status === 'sent' || status === 'signing' || status === 'signed' || status === 'forwarded'

/** A transfer on its way here that no block of ours holds: the journey's id is its identity. */
export const isInFlight = (r: ActivityRow): boolean => r.blockHeight === 0 && r.journey != null

/** Wormholescan's page of a message, from its id in either spelling; null when it is no VAA id. */
export function vaaUrl(messageId: string | null | undefined): string | null {
  const m = /^(\d{1,5})[/-]([0-9a-f]{64})[/-](\d{1,20})$/i.exec(messageId ?? '')
  return m ? `https://wormholescan.io/#/tx/${m[1]}/${m[2].toLowerCase()}/${m[3]}` : null
}

export const JOURNEY_LABEL: Record<JourneyStatus, string> = {
  sent: 'In flight', signing: 'Signing', signed: 'Signed', forwarded: 'Relaying',
  delivered: 'Delivered', failed: 'Failed', unconfirmed: 'Not confirmed', dropped: 'Dropped',
}

/** What a journey under way is waiting for, or what became of one that did not arrive. */
export function journeyWaitsFor(j: Pick<JourneyDetail, 'status' | 'steps' | 'to' | 'guardians'>): string {
  const sent = j.steps.find(s => s.kind === 'sent')
  const last = j.steps[j.steps.length - 1]
  switch (j.status) {
    case 'sent':
      if (sent && !sent.finalized) return `Waiting for ${sent.chain} to finalize the transaction`
      return j.guardians ? 'Waiting for the bridge to sign' : `On its way to ${j.to.chain}`
    case 'signing': {
      const missing = Math.max(0, (j.guardians?.quorum ?? 0) - (j.guardians?.signed ?? 0))
      return `Waiting for ${missing} more ${missing === 1 ? 'signature' : 'signatures'}`
    }
    case 'signed': return `Signed. Waiting to be paid out on ${j.to.chain}`
    case 'forwarded': return `Left ${last?.chain ?? 'the bridge'}, on its way to ${j.to.chain}`
    case 'dropped': return `${sent?.chain ?? 'The origin chain'} dropped the transaction before it became final`
    case 'failed': return `Failed on ${last?.chain ?? 'the way'}`
    case 'unconfirmed': return `No arrival seen on ${j.to.chain}`
    case 'delivered': return `Delivered on ${j.to.chain}`
  }
}

/** Of a transfer that goes on after the chain it is delivered to: how far it is seen. */
export const onwardNote = (onward: string, delivered: string): string => `We can follow it to ${delivered} only, not the payout on ${onward}.`

/** A message id short enough for a title: a VAA's sequence, or a topic's ends. */
export function shortMessageId(id: string): string {
  const seq = /^\d+-[0-9a-f]{64}-(\d+)$/.exec(id)?.[1]
  return seq ? `#${seq}` : `${id.slice(0, 8)}…${id.slice(-4)}`
}

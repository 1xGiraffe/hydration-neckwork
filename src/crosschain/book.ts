import type { Observation } from './types.js'

// The journeys still under way, in memory: which message ids each chain's reader should
// look for. Rebuilt from the store at start, then kept by the facts as they are emitted.

export interface OpenJourney {
  journeyId: string
  protocol: Observation['protocol']
  originChain: string
  destChain: string
  /** A chain the message passes through first and whose receipt is a hop worth knowing. */
  via: string | null
  sentAtMs: number
  sentTx: string
  /** blake2-256 of the message as sent, for runtimes that name what they process by it. */
  messageHash: string | null
  /** Chains whose receipt has been read from a finalized block. */
  receivedOn: Set<string>
}

/** How long a journey is waited for before the readers stop looking for its receipt. */
export const OPEN_FOR_MS: Readonly<Record<Observation['protocol'], number>> = {
  xcm: 6 * 3_600_000, snowbridge: 3 * 86_400_000, wormhole: 7 * 86_400_000, basejump: 7 * 86_400_000,
}

export class JourneyBook {
  private readonly open = new Map<string, OpenJourney>()

  note(facts: readonly Observation[]): void {
    for (const f of facts) {
      if (f.dropped) { if (f.stage === 'sent') this.open.delete(f.journeyId); continue }
      const known = this.open.get(f.journeyId)
      if (f.stage === 'sent') {
        // The chain that started it outranks a forwarding chain that looked like a start.
        if (known && known.sentAtMs <= f.blockTimeMs) continue
        this.open.set(f.journeyId, {
          journeyId: f.journeyId, protocol: f.protocol, originChain: f.originChain, destChain: f.destChain,
          via: typeof f.detail.via === 'string' ? f.detail.via : null,
          sentAtMs: f.blockTimeMs, sentTx: f.txHash,
          messageHash: typeof f.detail.messageHash === 'string' ? f.detail.messageHash : null, receivedOn: known?.receivedOn ?? new Set(),
        })
      } else if (f.stage === 'received' && f.finalized) {
        known?.receivedOn.add(f.chain)
      }
    }
  }

  isClosed(j: OpenJourney): boolean { return j.receivedOn.has(j.destChain) }

  /** What this chain may call the messages it has still to process → their journeys. */
  awaitedOn(chain: string): Map<string, string> {
    const out = new Map<string, string>()
    for (const j of this.open.values()) {
      if (j.protocol === 'wormhole' || j.protocol === 'basejump') continue
      if ((j.destChain !== chain && j.via !== chain) || j.receivedOn.has(chain)) continue
      out.set(j.journeyId, j.journeyId)
      // Only the first chain gets the message as it was sent; from there a new one travels on.
      if (j.messageHash && (j.via ?? j.destChain) === chain) out.set(j.messageHash, j.journeyId)
    }
    return out
  }

  journeys(): OpenJourney[] { return [...this.open.values()] }

  prune(nowMs: number): void {
    for (const [id, j] of this.open) {
      // A closed journey is kept a while: its other chain may still finalize a fact.
      if (nowMs - j.sentAtMs > (this.isClosed(j) ? 3_600_000 : OPEN_FOR_MS[j.protocol])) this.open.delete(id)
    }
  }
}

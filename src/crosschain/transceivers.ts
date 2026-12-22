/**
 * The contracts whose Wormhole messages move an asset to or from Hydration, by Wormhole
 * chain id. Anyone can publish a message shaped like a transfer, and the guardians sign
 * it all the same; only one from a transceiver Hydration has as a peer is a transfer.
 */
export class Transceivers {
  private byChain: ReadonlyMap<number, readonly string[]>
  constructor(byChain: ReadonlyMap<number, readonly string[]> = new Map()) { this.byChain = byChain }

  /** Peers are registered while the service runs; a read that found none keeps the known ones. */
  update(byChain: ReadonlyMap<number, readonly string[]>): void { if (byChain.size) this.byChain = byChain }

  /** Emitters as 32-byte words, the way a message id names them. */
  on(chain: number): readonly string[] { return this.byChain.get(chain) ?? [] }

  has(chain: number, emitter: string): boolean { return this.on(chain).includes(emitter) }

  /** The same contracts as EVM addresses. */
  addresses(chain: number): string[] { return this.on(chain).map(e => '0x' + e.slice(24)) }
}

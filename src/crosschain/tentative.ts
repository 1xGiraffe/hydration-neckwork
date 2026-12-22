import { factKey, type Observation } from './types.js'

// Facts read from heads that may still be abandoned. Each is either restated by the
// finalized read of the same chain — which outranks it — or, once finality has passed
// its height by a margin without stating it, withdrawn as dropped.

export class TentativeFacts {
  private readonly facts = new Map<string, Observation>()
  private readonly marginBlocks: number
  constructor(marginBlocks: number) { this.marginBlocks = marginBlocks }

  /** Records unfinalized facts and settles finalized ones; returns what is new to write. */
  accept(facts: readonly Observation[]): Observation[] {
    const fresh: Observation[] = []
    for (const f of facts) {
      const key = factKey(f)
      if (f.finalized) { this.facts.delete(key); fresh.push(f); continue }
      const known = this.facts.get(key)
      if (known && known.blockHash === f.blockHash) continue
      this.facts.set(key, f)
      fresh.push(f)
    }
    return fresh
  }

  /** The facts finality has passed by without confirming. */
  settle(finalizedHeight: number): Observation[] {
    const dropped: Observation[] = []
    for (const [key, f] of this.facts) {
      if (f.blockHeight + this.marginBlocks > finalizedHeight) continue
      this.facts.delete(key)
      dropped.push({ ...f, dropped: true })
    }
    return dropped
  }
}

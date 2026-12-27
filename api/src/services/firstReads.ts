import { asBackground } from '../db/admission.ts'
import { withQueryLogComment } from '../db/client.ts'
import { behindReaders } from './nodeGate.ts'
import { asJob } from './runningJobs.ts'

/** A read a page waits for only while the process does not hold its answer yet. */
export interface FirstRead { name: string; run: () => Promise<unknown> }

/**
 * Makes the first reads of a new process, so that a page finds them done or under way.
 * One after another, on one database connection at a time and behind any reader at the
 * node; a page that needs one before its turn makes it itself. A read that fails is left
 * to the first page that needs it.
 */
export function runFirstReads(reads: readonly FirstRead[]): Promise<void> {
  return asBackground(() => behindReaders(async () => {
    for (const { name, run } of reads) {
      try {
        await asJob(`first:${name}`, () => withQueryLogComment(`first:${name}`, run))
      } catch (err) {
        console.warn(`[first-reads] ${name} failed; the first page that needs it reads it`, err instanceof Error ? err.message : err)
      }
    }
  }))
}

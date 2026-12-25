// A small venue's logs name few addresses, and nearly every account asked about is none
// of them. This holds every address a venue's reads could match, so an account outside it
// is answered with the venue's empty answer and no read of its logs.
//
// The set is held per CHANGE MARK of the venue's table (row count and newest ingest), and
// every question brings a mark read after it was asked: a row that names a new address
// moves the mark, so the next question reads the set again. A set or a mark that cannot
// be read excludes nobody: the caller then reads the logs themselves.

/** SQL: the change mark of a venue's logs table. */
export const venueMarkSql = (table: string): string => `SELECT concat(toString(count()), ':', toString(max(ingested_at))) FROM price_data.${table}`

export class VenueParticipants {
  private held: { mark: string; members: ReadonlySet<string> } | null = null
  private loading: { mark: string; members: Promise<ReadonlySet<string>> } | null = null

  /** Whether the last set read names one of `ids`. Never proof that none is named. */
  named(ids: readonly string[]): boolean {
    const members = this.held?.members
    return members != null && ids.some(id => members.has(id))
  }

  /** False only when the venue's logs, as at `mark`, name none of `ids`. */
  async mayName(mark: string | null | undefined, ids: readonly string[], load: () => Promise<readonly string[]>): Promise<boolean> {
    if (!mark) return true
    try {
      const members = this.held?.mark === mark ? this.held.members : await this.read(mark, load)
      return ids.some(id => members.has(id))
    } catch {
      return true
    }
  }

  // Questions at one mark share one read: the table has not moved between them.
  private async read(mark: string, load: () => Promise<readonly string[]>): Promise<ReadonlySet<string>> {
    if (this.loading?.mark === mark) return this.loading.members
    const started = { mark, members: load().then((parties): ReadonlySet<string> => new Set(parties)) }
    this.loading = started
    try {
      const members = await started.members
      this.held = { mark, members }
      return members
    } finally {
      if (this.loading === started) this.loading = null
    }
  }
}

import { z } from 'zod'
import { iso } from '../../services/isoTimestamp.ts'
import { ExplorerUpstreamError } from './explorerUpstream.ts'

// OpenGov referenda and an account's votes, read from the explorer api's referendum
// state list and account vote reconstruction (/explorer/governance/referendum-states,
// /explorer/address/<address>/referendum-votes) and mapped field by field here.

const zMoment = z.object({ blockHeight: z.number().int().nonnegative(), timestamp: z.string() }).nullable()
const zRaw = z.string().regex(/^\d+$/)

// What is read off one explorer referendum state — nothing else.
export const zExplorerReferendumState = z.object({
  index: z.number().int().nonnegative(),
  track: z.object({ id: z.number().int().nonnegative(), name: z.string().nullable() }).nullable(),
  title: z.string().nullable(),
  status: z.string(),
  enactment: z.enum(['ok', 'failed', 'unavailable']).nullable(),
  submitted: zMoment,
  statusAt: zMoment,
  concludedAt: zMoment,
  tally: z.object({
    ayes: zRaw,
    nays: zRaw,
    support: zRaw.nullable(),
    source: z.enum(['final', 'live', 'snapshot']),
  }).nullable(),
})
export type ExplorerReferendumState = z.infer<typeof zExplorerReferendumState>

export const zExplorerAccountVotes = z.object({
  account: z.string(),
  votes: z.array(z.object({
    account: z.string(),
    referendumIndex: z.number().int().nonnegative(),
    kind: z.enum(['Standard', 'Split', 'SplitAbstain']),
    aye: z.boolean().nullable(),
    conviction: z.number().int().min(0).max(6),
    balance: zRaw,
    ayeBalance: zRaw,
    nayBalance: zRaw,
    abstainBalance: zRaw,
    votedAt: z.object({ blockHeight: z.number().int().nonnegative(), extrinsicIndex: z.number().int().nullable(), timestamp: z.string() }),
  })),
})
export type ExplorerAccountVotes = z.infer<typeof zExplorerAccountVotes>

export const REFERENDUM_STATUSES = [
  'preparing', 'deciding', 'confirming', 'approved', 'executed', 'rejected', 'cancelled', 'killed', 'timedOut',
] as const
export type ReferendumStatus = (typeof REFERENDUM_STATUSES)[number]
export const RUNNING_STATUSES: ReadonlySet<ReferendumStatus> = new Set(['preparing', 'deciding', 'confirming'])

// The explorer's status word → the public status. Total over the words the explorer's
// OpenGov fold produces; anything else (its 'unknown': no lifecycle event names a state)
// is null, never a guess.
const STATUS_BY_EXPLORER_WORD: Record<string, ReferendumStatus> = {
  submitted: 'preparing',
  deciding: 'deciding',
  confirming: 'confirming',
  approved: 'approved',
  executed: 'executed',
  rejected: 'rejected',
  cancelled: 'cancelled',
  killed: 'killed',
  'timed out': 'timedOut',
}

export function publicReferendumStatus(word: string): ReferendumStatus | null {
  return Object.hasOwn(STATUS_BY_EXPLORER_WORD, word) ? STATUS_BY_EXPLORER_WORD[word] : null
}

export const STATUS_DESCRIPTION = [
  '`status` — the referendum\'s current state, and `statusBlockHeight`/`statusTimestamp` the block it ENTERED that state:',
  '- `preparing`: submitted, not yet deciding (in its prepare period, or waiting for a decision deposit or a decision slot) — since the Referenda.Submitted block;',
  '- `deciding`: in its decision period — since Referenda.DecisionStarted, or since the last Referenda.ConfirmAborted when a confirmation was aborted;',
  '- `confirming`: in its confirmation period — since the last Referenda.ConfirmStarted;',
  '- `approved`: confirmed, its enactment not (or not successfully) dispatched — since Referenda.Approved, else Referenda.Confirmed. `enactment: "unavailable"` marks a call the scheduler could not find;',
  '- `executed`: approved and its enactment dispatched — since that dispatch (Scheduler.Dispatched), whether the call succeeded (`enactment: "ok"`) or failed (`"failed"`);',
  '- `rejected`, `cancelled`, `killed`, `timedOut`: since that Referenda event.',
  '`preparing`, `deciding` and `confirming` are the running states. `status` is null only when no indexed lifecycle event names a state.',
  '`concludedBlockHeight` is the referendum\'s END (its confirmed, rejected, cancelled, killed or timed-out event). For an `executed` referendum it precedes `statusBlockHeight` (the enactment runs after the end); a conviction lock is counted from the end.',
].join('\n')

export interface PublicReferendum {
  index: number
  trackId: number | null
  trackName: string | null
  title: string | null
  status: ReferendumStatus | null
  statusBlockHeight: number | null
  statusTimestamp: string | null
  submittedBlockHeight: number | null
  submittedTimestamp: string | null
  concludedBlockHeight: number | null
  concludedTimestamp: string | null
  enactment: 'ok' | 'failed' | 'unavailable' | null
  tally: { ayes: string; nays: string; support: string | null; source: 'final' | 'live' | 'snapshot' } | null
  explorerPath: string
}

export function referendumExplorerPath(index: number): string {
  return `/referendum/opengov/${index}`
}

/** One title line: whitespace collapsed and trimmed, empty as null. */
function titleLine(title: string | null): string | null {
  const line = title?.replace(/\s+/g, ' ').trim()
  return line ? line : null
}

export function publicReferendum(state: ExplorerReferendumState): PublicReferendum {
  const path = referendumExplorerPath(state.index)
  return {
    index: state.index,
    trackId: state.track?.id ?? null,
    trackName: state.track?.name ?? null,
    title: titleLine(state.title),
    status: publicReferendumStatus(state.status),
    statusBlockHeight: state.statusAt?.blockHeight ?? null,
    statusTimestamp: state.statusAt ? iso(state.statusAt.timestamp) : null,
    submittedBlockHeight: state.submitted?.blockHeight ?? null,
    submittedTimestamp: state.submitted ? iso(state.submitted.timestamp) : null,
    concludedBlockHeight: state.concludedAt?.blockHeight ?? null,
    concludedTimestamp: state.concludedAt ? iso(state.concludedAt.timestamp) : null,
    enactment: state.enactment,
    tally: state.tally ? { ayes: state.tally.ayes, nays: state.tally.nays, support: state.tally.support, source: state.tally.source } : null,
    explorerPath: path,
  }
}

export function parseReferendumStates(body: unknown): ExplorerReferendumState[] {
  const parsed = z.array(zExplorerReferendumState).safeParse(body)
  if (!parsed.success) throw new ExplorerUpstreamError('explorer referendum states have an unexpected shape', 200, 502)
  return parsed.data
}

export function parseAccountVotes(body: unknown): ExplorerAccountVotes {
  const parsed = zExplorerAccountVotes.safeParse(body)
  if (!parsed.success) throw new ExplorerUpstreamError('explorer account votes have an unexpected shape', 200, 502)
  return parsed.data
}

export const CONVICTION_NAMES = ['none', 'locked1x', 'locked2x', 'locked3x', 'locked4x', 'locked5x', 'locked6x'] as const

export interface PublicAccountVote {
  referendumIndex: number
  account: string
  kind: 'standard' | 'split' | 'splitAbstain'
  aye: boolean | null
  conviction: number
  convictionName: (typeof CONVICTION_NAMES)[number]
  balance: string
  ayeBalance: string
  nayBalance: string
  abstainBalance: string
  votedBlockHeight: number
  votedExtrinsicIndex: number | null
  votedTimestamp: string
  referendum: {
    trackId: number | null
    title: string | null
    status: ReferendumStatus | null
    statusBlockHeight: number | null
    statusTimestamp: string | null
    concludedBlockHeight: number | null
    concludedTimestamp: string | null
    explorerPath: string
  }
}

const KIND: Record<ExplorerAccountVotes['votes'][number]['kind'], PublicAccountVote['kind']> = {
  Standard: 'standard', Split: 'split', SplitAbstain: 'splitAbstain',
}

export function publicAccountVote(vote: ExplorerAccountVotes['votes'][number], referendum: PublicReferendum | undefined): PublicAccountVote {
  const path = referendumExplorerPath(vote.referendumIndex)
  return {
    referendumIndex: vote.referendumIndex,
    account: vote.account.toLowerCase(),
    kind: KIND[vote.kind],
    aye: vote.aye,
    conviction: vote.conviction,
    convictionName: CONVICTION_NAMES[vote.conviction],
    balance: vote.balance,
    ayeBalance: vote.ayeBalance,
    nayBalance: vote.nayBalance,
    abstainBalance: vote.abstainBalance,
    votedBlockHeight: vote.votedAt.blockHeight,
    votedExtrinsicIndex: vote.votedAt.extrinsicIndex,
    votedTimestamp: iso(vote.votedAt.timestamp),
    referendum: {
      trackId: referendum?.trackId ?? null,
      title: referendum?.title ?? null,
      status: referendum?.status ?? null,
      statusBlockHeight: referendum?.statusBlockHeight ?? null,
      statusTimestamp: referendum?.statusTimestamp ?? null,
      concludedBlockHeight: referendum?.concludedBlockHeight ?? null,
      concludedTimestamp: referendum?.concludedTimestamp ?? null,
      explorerPath: path,
    },
  }
}

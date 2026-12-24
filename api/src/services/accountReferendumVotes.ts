import type { ClickHouseClient } from '../db/client.ts'
import { cached } from './cache.ts'
import { pollsDroppedAt } from './convictionState.ts'
import { decodeVoteByte } from './convictionWeight.ts'
import {
  nestedRemovalRefs, nestedVoteInfos, removalRefsFromPermitData, resolveRelatedAccounts, voteFromPermitData,
} from './explorerService.ts'
import { allOpengovLifecycle, CONVICTION_VOTED_FIRST_BLOCK, isAfter, isConcludingEvent, type VotePosition } from './governanceService.ts'

// One account's OpenGov votes as they STOOD: per referendum, the account's last direct
// vote, unless it was withdrawn while the referendum was still open. For a concluded
// referendum that is the vote at its conclusion — what counted and what locks — and for
// a running one the vote standing now.
//
// It applies the referendum page's own rules (getReferendum's voters: the latest vote per
// account, a removal counting as a withdrawal only while the poll was open) from the
// other end, over the account's own rows rather than the referendum's, because the
// account's referenda are a few hundred and rebuilding each one's whole voter set per
// request would read every one of them:
//
//   - vote and removal CALLS from the voter-first projection
//     (governance_vote_calls_by_voter) — every direct call, Utility batch items included;
//   - the account's ConvictionVoting.Voted / VoteRemoved EVENTS from the account-first
//     activity index. A Voted event its extrinsic's calls do not explain is a wrapped vote
//     (a gasless permit, a proxy or multisig dispatch); only those few wrappers are decoded
//     (the decoders the referendum page uses), and the vote is read off its event;
//   - a removal is a WITHDRAWAL only while the poll was open: from the event era on
//     (CONVICTION_VOTED_FIRST_BLOCK), when the extrinsic also emitted the account's
//     ConvictionVoting.VoteRemoved — the pallet emits it only for an ongoing poll — at or
//     before the conclusion block; before it, when the removal sits before the conclusion.
//
// A vote withdrawn while open is not listed (it neither counted nor locks). A vote removed
// after the conclusion is listed: it counted, and removing it is the voter unlocking.
// Voting power a DELEGATION lent to another account's vote is not a vote of this account
// and is not listed; the delegation's own lock is the class lock the chain states.

let client: ClickHouseClient
export function initAccountReferendumVotes(c: ClickHouseClient): void { client = c }

export interface AccountReferendumVote {
  /** The account that cast it (one of the requested account's related forms). */
  account: string
  referendumIndex: number
  kind: 'Standard' | 'Split' | 'SplitAbstain'
  /** Standard votes only. */
  aye: boolean | null
  /** 0 (none, 0.1x) to 6 (6x); split votes carry none (0). */
  conviction: number
  /** The capital the vote holds: the standard balance, or the sum of a split vote's legs. */
  balance: string
  ayeBalance: string
  nayBalance: string
  abstainBalance: string
  votedAt: { blockHeight: number; extrinsicIndex: number | null; timestamp: string }
}

export interface VoteSourceRow {
  who: string
  ref: number
  blockHeight: number
  extrinsicIndex: number | null
  /** Set for votes read off their event; a call's comes from its extrinsic's Voted events. */
  eventIndex: number | null
  /** Batch item order within one extrinsic, for calls ('1', '1.2', …); '' for event rows. */
  callAddress: string
  kind: string
  voteByte: number
  balance: string
  aye: string
  nay: string
  abstain: string
  timestamp: string
}

export interface RemovalSourceRow {
  who: string
  ref: number
  blockHeight: number
  extrinsicIndex: number | null
  eventIndex: number | null
  /** Confirmed by the account's VoteRemoved in the same extrinsic (the poll was open). */
  confirmed: boolean
}

export interface ReferendumWindow { submittedBlock: number | null; concludedAt: VotePosition | null }

const big = (value: string): bigint => (/^\d+$/.test(value) ? BigInt(value) : 0n)

function callOrder(a: string, b: string): number {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? -1) - (pb[i] ?? -1)
    if (d) return d
  }
  return 0
}

function positionOf(row: { blockHeight: number; extrinsicIndex: number | null; eventIndex: number | null }): VotePosition {
  return { blockHeight: row.blockHeight, extrinsicIndex: row.extrinsicIndex, eventIndex: row.eventIndex }
}

function isLaterVote(a: VoteSourceRow, b: VoteSourceRow): boolean {
  if (isAfter(positionOf(a), positionOf(b))) return true
  if (isAfter(positionOf(b), positionOf(a))) return false
  return callOrder(a.callAddress, b.callAddress) > 0
}

/**
 * Pure: the votes standing per (account, referendum). `windows` holds every referendum
 * the result may name; a vote on an index it lacks is dropped.
 */
export function foldAccountVotes(votes: readonly VoteSourceRow[], removals: readonly RemovalSourceRow[], windows: ReadonlyMap<number, ReferendumWindow>): AccountReferendumVote[] {
  const latest = new Map<string, VoteSourceRow>()
  for (const vote of votes) {
    const window = windows.get(vote.ref)
    if (!window) continue
    // A vote can only be cast while the poll is open; nothing after the close counts.
    if (window.concludedAt && vote.blockHeight > window.concludedAt.blockHeight) continue
    const key = `${vote.who}:${vote.ref}`
    const held = latest.get(key)
    if (!held || isLaterVote(vote, held)) latest.set(key, vote)
  }
  const withdrawn = new Map<string, VotePosition>()
  for (const removal of removals) {
    const window = windows.get(removal.ref)
    if (!window) continue
    const at = positionOf(removal)
    const open = removal.blockHeight >= CONVICTION_VOTED_FIRST_BLOCK
      // The event is the pallet's own word that the poll was open, but one extrinsic can
      // remove votes on several polls; the conclusion bound keeps a closed sibling out.
      ? removal.confirmed && (!window.concludedAt || removal.blockHeight <= window.concludedAt.blockHeight)
      : !window.concludedAt || isAfter(window.concludedAt, at)
    if (!open) continue
    const key = `${removal.who}:${removal.ref}`
    const held = withdrawn.get(key)
    if (!held || isAfter(at, held)) withdrawn.set(key, at)
  }
  const out: AccountReferendumVote[] = []
  for (const [key, vote] of latest) {
    const removedAt = withdrawn.get(key)
    if (removedAt && isAfter(removedAt, positionOf(vote))) continue
    const kind = vote.kind === 'Split' || vote.kind === 'SplitAbstain' ? vote.kind : 'Standard'
    let aye: boolean | null = null, conviction = 0
    let ayeBalance = 0n, nayBalance = 0n, abstainBalance = 0n
    if (kind === 'Standard') {
      const decoded = decodeVoteByte(vote.voteByte)
      aye = decoded.side === 'Aye'
      conviction = Math.min(6, decoded.convictionIndex)
      if (aye) ayeBalance = big(vote.balance)
      else nayBalance = big(vote.balance)
    } else {
      ayeBalance = big(vote.aye)
      nayBalance = big(vote.nay)
      abstainBalance = kind === 'SplitAbstain' ? big(vote.abstain) : 0n
    }
    out.push({
      account: vote.who,
      referendumIndex: vote.ref,
      kind,
      aye,
      conviction,
      balance: (ayeBalance + nayBalance + abstainBalance).toString(),
      ayeBalance: ayeBalance.toString(),
      nayBalance: nayBalance.toString(),
      abstainBalance: abstainBalance.toString(),
      votedAt: { blockHeight: vote.blockHeight, extrinsicIndex: vote.extrinsicIndex, timestamp: vote.timestamp },
    })
  }
  return out.sort((a, b) => b.referendumIndex - a.referendumIndex || a.account.localeCompare(b.account))
}

/** The (block, extrinsic) key the call/event comparisons are made on. */
const extrinsicKey = (who: string, block: number, extrinsic: number | null): string => `${who}:${block}:${extrinsic ?? 'x'}`

// Top-level calls whose args can hide a ConvictionVoting call: the only place a wrapped
// vote or removal names its poll (the referendum page decodes the same set).
const WRAPPER_CALL_NAMES = [
  'MultiTransactionPayment.dispatch_permit', 'Proxy.proxy', 'Proxy.proxy_announced',
  'Utility.batch', 'Utility.batch_all', 'Utility.force_batch', 'Multisig.as_multi',
  'Multisig.as_multi_threshold_1', 'Ethereum.transact',
]

interface CallRow {
  who: string; ref_index: number; block_height: number; extrinsic_index: number | null; call_address: string
  call_name: string; vote_kind: string; vote_byte: number; balance: string; aye: string; nay: string; abstain: string; ts: string
}
interface EventKeyRow { account: string; block_height: number; event_index: number; extrinsic_index: number | null; event_name: string }
interface VotedRow { block_height: number; event_index: number; who: string; kind: string; vote_byte: number; balance: string; aye: string; nay: string; abstain: string; ts: string }

async function loadAccountVotes(related: string[]): Promise<AccountReferendumVote[]> {
  const [callsRes, eventsRes, lifecycle] = await Promise.all([
    client.query({
      // FINAL on the voter prefix: a replayed call must not be read twice.
      query: `SELECT voter AS who, ref_index, block_height, extrinsic_index, call_address, call_name,
                     vote_kind, vote_byte, balance, aye, nay, abstain, toString(block_timestamp) AS ts
              FROM price_data.governance_vote_calls_by_voter FINAL
              WHERE voter IN {voters:Array(String)} AND pallet = 'opengov' AND success = 1`,
      query_params: { voters: related }, format: 'JSONEachRow',
    }),
    client.query({
      query: `SELECT DISTINCT account, block_height, event_index, extrinsic_index, event_name
              FROM price_data.account_activity_v3
              WHERE account IN {voters:Array(String)}
                AND event_name IN ('ConvictionVoting.Voted', 'ConvictionVoting.VoteRemoved')`,
      query_params: { voters: related }, format: 'JSONEachRow',
    }),
    allOpengovLifecycle(),
  ])
  const calls = (await callsRes.json<CallRow>()).map(row => ({ ...row, who: row.who.toLowerCase(), block_height: Number(row.block_height), ref_index: Number(row.ref_index), extrinsic_index: row.extrinsic_index == null ? null : Number(row.extrinsic_index) }))
  const events = (await eventsRes.json<EventKeyRow>()).map(row => ({ ...row, account: row.account.toLowerCase(), block_height: Number(row.block_height), event_index: Number(row.event_index), extrinsic_index: row.extrinsic_index == null ? null : Number(row.extrinsic_index) }))
    .sort((a, b) => a.block_height - b.block_height || a.event_index - b.event_index)

  const windows = new Map<number, ReferendumWindow>()
  for (const [index, rows] of lifecycle) {
    const submitted = rows.find(row => row.event_name === 'Referenda.Submitted')
    const concluded = [...rows].reverse().find(row => isConcludingEvent(row.event_name))
    windows.set(index, {
      submittedBlock: submitted?.block_height ?? null,
      concludedAt: concluded ? { blockHeight: concluded.block_height, extrinsicIndex: concluded.extrinsic_index } : null,
    })
  }

  const voteCalls = calls.filter(row => row.call_name === 'ConvictionVoting.vote')
  const removalCalls = calls.filter(row => row.call_name !== 'ConvictionVoting.vote')
  const votedBy = new Map<string, EventKeyRow[]>()
  const removedBy = new Map<string, EventKeyRow[]>()
  for (const event of events) {
    if (event.extrinsic_index == null) continue
    const into = event.event_name === 'ConvictionVoting.Voted' ? votedBy : removedBy
    const key = extrinsicKey(event.account, event.block_height, event.extrinsic_index)
    into.set(key, [...(into.get(key) ?? []), event])
  }
  const callsBy = <T extends { who: string; block_height: number; extrinsic_index: number | null }>(rows: T[]) => {
    const map = new Map<string, T[]>()
    for (const row of rows) {
      const key = extrinsicKey(row.who, row.block_height, row.extrinsic_index)
      map.set(key, [...(map.get(key) ?? []), row])
    }
    return map
  }
  const voteCallsBy = callsBy(voteCalls)
  const removalCallsBy = callsBy(removalCalls)

  const votes: VoteSourceRow[] = []
  for (const [key, rows] of voteCallsBy) {
    // A call's own event, where its extrinsic's Voted events pair with its calls one for one.
    const own = votedBy.get(key) ?? []
    const ordered = [...rows].sort((a, b) => callOrder(a.call_address, b.call_address))
    ordered.forEach((row, i) => votes.push({
      who: row.who, ref: row.ref_index, blockHeight: row.block_height, extrinsicIndex: row.extrinsic_index,
      eventIndex: own.length === ordered.length ? own[i].event_index : null, callAddress: row.call_address,
      kind: row.vote_kind, voteByte: Number(row.vote_byte), balance: row.balance, aye: row.aye, nay: row.nay, abstain: row.abstain, timestamp: row.ts,
    }))
  }
  const removals: RemovalSourceRow[] = []
  for (const [key, rows] of removalCallsBy) {
    const own = removedBy.get(key) ?? []
    for (const row of rows) {
      removals.push({
        who: row.who, ref: row.ref_index, blockHeight: row.block_height, extrinsicIndex: row.extrinsic_index,
        eventIndex: own.length === 1 ? own[0].event_index : null, confirmed: own.length > 0,
      })
    }
  }

  // Events no direct call explains: wrapped votes and removals, decoded from their wrapper.
  const unexplainedVotes = [...votedBy].filter(([key, list]) => list.length > (voteCallsBy.get(key)?.length ?? 0))
  const unexplainedRemovals = [...removedBy].filter(([key, list]) => list.length > (removalCallsBy.get(key)?.length ?? 0))
  const wrapperKeys = new Set([...unexplainedVotes, ...unexplainedRemovals].map(([, list]) => `${list[0].block_height}:${list[0].extrinsic_index}`))
  if (wrapperKeys.size) {
    const blocks = [...new Set([...wrapperKeys].map(key => Number(key.split(':')[0])))]
    const votedEvents = unexplainedVotes.flatMap(([, list]) => list)
    const [wrapperRes, votedRes] = await Promise.all([
      client.query({
        query: `SELECT block_height, extrinsic_index, args_json
                FROM price_data.raw_calls
                WHERE block_height IN {blocks:Array(UInt32)} AND extrinsic_index IS NOT NULL
                  AND call_name IN {wrappers:Array(String)}`,
        query_params: { blocks, wrappers: WRAPPER_CALL_NAMES }, format: 'JSONEachRow',
      }),
      votedEvents.length
        ? client.query({
          query: `SELECT block_height, event_index,
                         JSONExtractString(args_json, 'who') AS who,
                         JSONExtractString(args_json, 'vote', '__kind') AS kind,
                         toUInt16(JSONExtractInt(args_json, 'vote', 'vote')) AS vote_byte,
                         JSONExtractString(args_json, 'vote', 'balance') AS balance,
                         JSONExtractString(args_json, 'vote', 'aye') AS aye,
                         JSONExtractString(args_json, 'vote', 'nay') AS nay,
                         JSONExtractString(args_json, 'vote', 'abstain') AS abstain,
                         toString(block_timestamp) AS ts
                  FROM price_data.vote_activity FINAL
                  WHERE block_height IN {blocks:Array(UInt32)} AND event_name = 'ConvictionVoting.Voted'`,
          query_params: { blocks: [...new Set(votedEvents.map(event => event.block_height))] }, format: 'JSONEachRow',
        })
        : null,
    ])
    const wrappers = new Map<string, Record<string, unknown>>()
    for (const row of await wrapperRes.json<{ block_height: number; extrinsic_index: number; args_json: string }>()) {
      const key = `${Number(row.block_height)}:${Number(row.extrinsic_index)}`
      if (!wrapperKeys.has(key)) continue
      try { wrappers.set(key, JSON.parse(row.args_json) as Record<string, unknown>) } catch { /* undecodable: no vote recovered */ }
    }
    const payloads = new Map<string, VotedRow>()
    for (const row of votedRes ? await votedRes.json<VotedRow>() : []) payloads.set(`${Number(row.block_height)}:${Number(row.event_index)}`, row)

    for (const [key, list] of unexplainedVotes) {
      // Wrapped and direct votes never share an extrinsic (the referendum page's
      // unexplainedVoteKeys relies on the same fact); one that did is left to its calls.
      if (voteCallsBy.has(key)) continue
      const args = wrappers.get(`${list[0].block_height}:${list[0].extrinsic_index}`)
      if (!args) continue
      const permit = voteFromPermitData((args as { data?: unknown }).data)
      const infos = permit ? [permit] : nestedVoteInfos(args)
      // Pair the account's Voted events with the wrapper's votes: in dispatch order when
      // the counts agree, otherwise by the vote's own amount, which tells it apart from
      // siblings a wrapper dispatched for other accounts.
      const used = new Set<number>()
      list.forEach((event, i) => {
        const payload = payloads.get(`${event.block_height}:${event.event_index}`)
        if (!payload || payload.who.toLowerCase() !== event.account) return
        const amount = payload.kind === 'Split' || payload.kind === 'SplitAbstain'
          ? String(big(payload.aye) + big(payload.nay) + (payload.kind === 'SplitAbstain' ? big(payload.abstain) : 0n))
          : payload.balance
        const pick = infos.length === list.length ? i : infos.findIndex((info, j) => !used.has(j) && info.details.amount === amount)
        if (pick < 0 || used.has(pick)) return
        used.add(pick)
        votes.push({
          who: event.account, ref: Number(infos[pick].ref), blockHeight: event.block_height, extrinsicIndex: event.extrinsic_index,
          eventIndex: event.event_index, callAddress: '', kind: payload.kind, voteByte: Number(payload.vote_byte),
          balance: payload.balance, aye: payload.aye, nay: payload.nay, abstain: payload.abstain, timestamp: payload.ts,
        })
      })
    }
    const removalRefsOf = (list: EventKeyRow[]): string[] => {
      const args = wrappers.get(`${list[0].block_height}:${list[0].extrinsic_index}`)
      return args ? [...new Set([...removalRefsFromPermitData((args as { data?: unknown }).data), ...nestedRemovalRefs(args)])] : []
    }
    // A removal the runtime made itself (a GIGAHDX liquidation) has no call to name its
    // poll: the account's own voting state says which vote went.
    const dropped = await pollsDroppedAt(unexplainedRemovals.filter(([, list]) => !removalRefsOf(list).length)
      .map(([, list]) => ({ who: list[0].account, block: list[0].block_height })))
    for (const [, list] of unexplainedRemovals) {
      const named = removalRefsOf(list)
      const refs = named.length ? named : (dropped.get(`${list[0].account}:${list[0].block_height}`) ?? []).map(String)
      // Which poll each event removed is not on the event; every named poll the wrapper
      // removed while it was open is a withdrawal (foldAccountVotes applies the bound).
      for (const ref of refs) {
        removals.push({
          who: list[0].account, ref: Number(ref), blockHeight: list[0].block_height, extrinsicIndex: list[0].extrinsic_index,
          eventIndex: list.length === 1 ? list[0].event_index : null, confirmed: true,
        })
      }
    }
  }
  return foldAccountVotes(votes, removals, windows)
}

// The votes change when the account votes or removes one; ten seconds keeps a page's
// re-reads on one build without hiding a fresh vote for long.
const ACCOUNT_VOTES_TTL_MS = 10_000

/** null when the address names no account. */
export async function getAccountReferendumVotes(address: string): Promise<{ account: string; related: string[]; votes: AccountReferendumVote[] } | null> {
  const resolved = await resolveRelatedAccounts(address)
  if (!resolved) return null
  const related = [...new Set(resolved.related.map(account => account.toLowerCase()))].sort()
  const votes = await cached(`explorer:account-referendum-votes:${related.join(',')}`, ACCOUNT_VOTES_TTL_MS, () => loadAccountVotes(related))
  return { account: resolved.norm.accountId.toLowerCase(), related, votes }
}

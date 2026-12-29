import type { ReactNode } from 'react'
import { F } from '../ui'
import { spendableNowOf } from './GovUi'
import type { AccountGovernance as AccountGovernanceData, AccountGovernanceLocks, GovernanceVoteRow } from '../../governanceTypes'

// Figures a governance read adds up to, shared by the account tab, a tag's (over its
// members) and /governance/me (over the accounts in view).

const sum = (values: string[]) => values.reduce((a, v) => a + BigInt(v || '0'), 0n).toString()

/** The running referenda an account's open-ended lock waits on, newest first. */
export const openPollsOf = (votes: GovernanceVoteRow[], account: string): number[] =>
  [...new Set(votes.filter(v => v.account === account && !v.finished).map(v => v.poll))].sort((a, b) => b - a)

/** "#450 and #448" — those referenda in words. */
export function runningPolls(polls: number[]): string {
  if (!polls.length) return 'its referenda'
  const list = polls.slice(0, 3).map(p => `#${p}`)
  if (polls.length > 3) return `${list.join(', ')} and ${polls.length - 3} more`
  return list.length === 1 ? list[0] : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`
}

/** "after #450 ends" / "after #450 and #448 end": what an open-ended lock waits on (runningPolls' words). */
export const afterEnds = (waiting: string): string => `after ${waiting} ${/^#\d+$/.test(waiting) ? 'ends' : 'end'}`

/** The data note every vote-state figure rests on (the Terms fold's last entry). */
export function voteStateNote(data: { asOfBlock: number | null; history: { observedFrom: number } }): { dt: string; dd: ReactNode } {
  return { dt: 'Data', dd: <>As of block {data.asOfBlock != null ? F.int(data.asOfBlock) : '—'}. Votes made through a proxy, a multisig or a batch are missing before block {F.int(data.history.observedFrom)}.</> }
}

/** A vote lock with the running referenda it waits on. */
export type LockWithPolls = AccountGovernanceLocks & { openPolls: number[] }
export const locksWithPolls = (d: Pick<AccountGovernanceData, 'locks' | 'votes'>): LockWithPolls[] =>
  d.locks.map(l => ({ ...l, openPolls: openPollsOf(d.votes, l.account) }))

/** Locked, unlockable and next unlock over some accounts' locks, each account once. */
export function lockTotals(all: LockWithPolls[]) {
  const locks = [...new Map(all.map(l => [l.account, l] as const).reverse()).values()].reverse()
  const locked = sum(locks.map(l => l.locked))
  const unlockable = locks.reduce((a, l) => a + spendableNowOf(l), 0n)
  const next = locks.flatMap(l => (l.nextUnlock ? [l.nextUnlock] : [])).sort((a, b) => a.at.block - b.at.block)[0] ?? null
  const open = locks.find(l => BigInt(l.openEnded) > 0n)
  return { locked, unlockable, next, waiting: open ? runningPolls(open.openPolls) : null }
}

export const plural = (n: number, one: string, many: string) => `${F.int(n)} ${n === 1 ? one : many}`

/** "1 discussion · 91 comments" */
export const forumCounts = (c: { posts: number; comments: number }): string =>
  [c.posts && plural(c.posts, 'discussion', 'discussions'), c.comments && plural(c.comments, 'comment', 'comments')].filter(Boolean).join(' · ')

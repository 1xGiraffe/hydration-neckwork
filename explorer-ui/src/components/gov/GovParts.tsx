import { useState } from 'react'
import type { ReactNode } from 'react'
import { waitingForSnapshot, type useAccountForum } from '../../hooks/useGovernance'
import { useNow } from '../../hooks/useNow'
import { Link, paths } from '../../router'
import { AddrPill, Amt, F, SkeletonRows } from '../ui'
import type { AccountDeposits, AccountGovernanceLocks, BlockMoment, GovernanceVoteRow, MemberProxyRelation, ProxyRelation } from '../../governanceTypes'
import type { AccountRef } from '../../types'
import { delayText, proxyBlockReason } from '../../governanceProxies'
import { forumPostLabel, forumPostPath } from '../../governanceSubjects'
import { openVote } from '../../vote/voteBus'
import { AccountDepositsSection } from './Deposits'
import { GovDetails, GovTerms, InfoTip } from './Disclosure'
import { MomentText, NotReady, StatusBadge, humanDate, lockName, relativeTime, spendableNowOf, trackLabel } from './GovUi'
import { afterEnds, forumCounts, lockTotals, plural, runningPolls, voteStateNote, type LockWithPolls } from './govTotals'

// The Governance tab, one page for an account and for a tag's members: the same
// sections in the same order (GovernanceSections), filled by AccountGovernance.tsx and
// TagGovernance.tsx. A tag's rows also name the member they belong to.

// A list shows five rows until asked for the rest (the house list length).
const SHOWN = 5

/** Discussions started and comments written, newest first. `initial` shows only that many until asked for more. */
export function ForumActivityList({ q, initial }: { q: ReturnType<typeof useAccountForum>; initial?: number }) {
  const now = useNow(60_000)
  const [all, setAll] = useState(initial == null)
  if (waitingForSnapshot(q)) return <NotReady what="forum" />
  if (q.isLoading) return <SkeletonRows rows={3} />
  if (q.isError && !q.data) return <p className="gov-empty">The forum activity could not be loaded. <button type="button" className="link-btn" onClick={() => q.refetch()}>Try again</button></p>
  const loaded = q.data?.pages.flatMap(p => p.rows) ?? []
  const rows = all ? loaded : loaded.slice(0, initial)
  const more = rows.length < loaded.length || q.hasNextPage
  return (
    <>
      <ul className="gov-activity">
        {rows.map(r => {
          const path = forumPostPath(r.type === 'post' ? r.id : r.threadKey)
          const to = path ? (r.type === 'comment' ? `${path}#c-${r.id}` : path) : null
          const verb = r.type === 'post' ? 'Started' : 'Commented on'
          return (
            <li key={r.id}>
              {r.author && <><AddrPill account={r.author} noCopy />{' '}</>}
              <span className="gov-activity-kind">{r.author ? verb.toLowerCase() : verb}</span>{' '}
              {to ? <Link to={to} className="gov-activity-title">{r.title || forumPostLabel(r.threadKey)}</Link> : <span>{r.title || forumPostLabel(r.threadKey)}</span>}
              <span className="muted" title={humanDate(r.createdAt)}> · {relativeTime(r.createdAt, now)}</span>
              {r.excerpt && <p className="gov-disc-excerpt">{r.excerpt}</p>}
            </li>
          )
        })}
      </ul>
      {more && <button type="button" className="gov-more" onClick={() => { if (all) void q.fetchNextPage(); else setAll(true) }} disabled={q.isFetchingNextPage}>{q.isFetchingNextPage ? 'Loading…' : 'Show more'}</button>}
    </>
  )
}

/** "can vote" / "cannot vote", the same in both directions, with the reason on hover. */
function ProxyVoteBadge({ p, msPerBlock }: { p: ProxyRelation; msPerBlock: number | null }) {
  const why = proxyBlockReason(p, msPerBlock)
  return why ? <span className="gov-label gov-label-no" title={why}>cannot vote</span> : <span className="gov-label ok">can vote</span>
}

/** In a tag's rows (they carry `member`), which side of the relation is the proxy. */
type ProxySide = 'member' | 'account'

function ProxyParties({ p, proxyIs }: { p: ProxyRelation | MemberProxyRelation; proxyIs?: ProxySide }) {
  if (!('member' in p)) return <AddrPill account={p.account} noCopy />
  const [by, of] = proxyIs === 'member' ? [p.member, p.account] : [p.account, p.member]
  return <><AddrPill account={by} noCopy /><span className="muted">for</span><AddrPill account={of} noCopy /></>
}

interface ProxyRowsProps { rows: (ProxyRelation | MemberProxyRelation)[]; msPerBlock: number | null; proxyIs?: ProxySide }

export function ProxyRows({ rows, msPerBlock, proxyIs }: ProxyRowsProps) {
  return (
    <ul className="gov-proxy-list">{rows.map(p => (
      <li key={`${p.holder ?? ''}:${p.account.accountId}:${p.proxyType}:${p.delay}`}>
        <ProxyParties p={p} proxyIs={proxyIs} />
        <span className="muted">{p.proxyType} proxy{p.delay ? `, delay ${delayText(p.delay, msPerBlock)}` : ''}</span>
        <ProxyVoteBadge p={p} msPerBlock={msPerBlock} />
      </li>
    ))}</ul>
  )
}

/** A group that cannot vote: folded, as it is there for completeness. */
export function FoldedProxies({ title, ...list }: ProxyRowsProps & { title: string }) {
  if (!list.rows.length) return null
  return (
    <details className="gov-proxy-fold">
      <summary className="gov-h4">{title} <span className="muted">· {list.rows.length}</span></summary>
      <ProxyRows {...list} />
    </details>
  )
}

/** The big other lock that keeps released HDX frozen, in words — or null when nothing else holds it. */
function heldByOthers(l: AccountGovernanceLocks): { name: string; amount: string } | null {
  if (!l.otherLocks?.length) return null
  const top = [...l.otherLocks].sort((a, b) => (BigInt(b.amount) > BigInt(a.amount) ? 1 : -1))[0]
  return { name: lockName(top.name), amount: top.amount }
}

/** Each account's vote lock: what holds it, when it opens, and the unlock. A tag's carry their `member`. */
function Locks({ locks, asOfBlock, now, primary }: { locks: (LockWithPolls & { member?: AccountRef })[]; asOfBlock: number | null; now: number; primary: boolean }) {
  const [all, setAll] = useState(false)
  const shown = all ? locks : locks.slice(0, SHOWN)
  const asOf = `${asOfBlock != null ? `As of block ${F.int(asOfBlock)}. ` : ''}The next screen checks the chain again before you sign.`
  const stakerTip = <InfoTip label="About staked HDX">Votes lock this account’s staked HDX even when they lose. Staked HDX also stays locked until it is unstaked.</InfoTip>
  return (
    <div className="gov-locks">
      {shown.map(l => {
        const released = BigInt(l.unlockableNow)
        const spendable = spendableNowOf(l)
        const other = heldByOthers(l)
        const kept = released - spendable
        return (
          <div key={l.account} className="gov-lock-card">
            {l.member
              ? <div className="gov-lock-who"><AddrPill account={l.member} noCopy /> <span className="muted"><Amt raw={l.locked} dec={12} /> HDX locked by votes</span></div>
              : locks.length > 1 && <div className="gov-cell-sub mono">{F.shortAddr(l.account)} · <Amt raw={l.locked} dec={12} /> HDX locked by votes</div>}
            {released > 0n && kept > 0n && other && (
              <p className="gov-lock-why">
                {spendable > 0n ? <>Unlocking frees <strong>{F.amount(spendable.toString(), 12)} HDX</strong>. </> : null}
                {spendable > 0n ? 'Another ' : ''}<strong>{F.amount(kept.toString(), 12)} HDX</strong> no longer needs a vote lock, but stays locked by {other.name}{other.name === 'HDX staking' || other.name === 'GIGAHDX' ? ' until you unstake it' : null}.
              </p>
            )}
            {BigInt(l.openEnded) > 0n && <p className="gov-lock-why"><Amt raw={l.openEnded} dec={12} /> HDX is locked by votes on running referenda ({runningPolls(l.openPolls)}). When it unlocks depends on how they end.</p>}
            {l.schedule.length > 0 && (
              <ul className="gov-unlock-steps">
                {l.schedule.map((s, i) => {
                  const v = s.spendable ?? s.freeable
                  return <li key={s.at.block}><MomentText at={s.at} now={now} />: {BigInt(v) > 0n ? <>up to {F.amount(v, 12)} HDX spendable</> : <>a vote lock ends, but the HDX stays locked by {other?.name ?? 'other locks'}</>}{i === 0 && l.staker && stakerTip}</li>
                })}
              </ul>
            )}
            {/* One action, two labels: "Unlock" (lavender, unless the page already leads with it) only when it frees HDX, else a neutral "Clean up votes". */}
            <div className="gov-lock-actions">
              {spendable > 0n
                ? <button type="button" className={`gov-btn${primary ? ' gov-btn-primary' : ''}`} title={asOf} onClick={() => openVote({ kind: 'unlock', address: l.account })}>Unlock {F.amount(spendable.toString(), 12)} HDX</button>
                : <button type="button" className="gov-btn" title={asOf} onClick={() => openVote({ kind: 'unlock', address: l.account })}>Clean up votes</button>}
              {l.staker && !l.schedule.length && stakerTip}
            </div>
          </div>
        )
      })}
      {locks.length > shown.length && <button type="button" className="gov-more" onClick={() => setAll(true)}>Show {locks.length - shown.length} more</button>}
    </div>
  )
}

/** One row of Current votes: an account's vote, or its members' votes on one referendum combined. */
export interface CurrentVote {
  id: string
  poll: number
  trackName: string | null
  referendum: GovernanceVoteRow['referendum']
  vote: ReactNode
  balance: string
  after: ReactNode
}

function CurrentVotes({ rows }: { rows: CurrentVote[] }) {
  const [all, setAll] = useState(false)
  const shown = all ? rows : rows.slice(0, SHOWN)
  return (
    <>
      <div className="panel"><table className="tbl gov-votes-tbl gov-list-tbl">
        <thead><tr><th>Referendum</th><th>Vote</th><th className="r">HDX</th><th>Status</th><th>After it ends</th></tr></thead>
        <tbody>
          {shown.map(v => (
            <tr key={v.id}>
              <td data-label="Referendum" className="gov-title-cell">
                <Link to={paths.referendum('opengov', v.poll)} className="gov-deadline-title"><span className="mono muted">#{v.poll}</span> {v.referendum?.title ?? ''}</Link>
                <div className="muted gov-cell-sub">{trackLabel(v.trackName)}</div>
              </td>
              <td data-label="Vote">{v.vote}</td>
              <td data-label="HDX" className="r mono"><Amt raw={v.balance} dec={12} /></td>
              <td data-label="Status">{v.referendum ? <StatusBadge status={v.referendum.status} /> : <span className="muted">—</span>}</td>
              <td data-label="After it ends" className="gov-after">{v.after}</td>
            </tr>
          ))}
        </tbody>
      </table></div>
      {rows.length > shown.length && <button type="button" className="gov-more" onClick={() => setAll(true)}>Show all {rows.length} votes</button>}
    </>
  )
}

export interface GovernanceSectionsProps {
  asOfBlock: number | null
  now: number
  history: { referendaVoted: number; lastVote: BlockMoment | null; observedFrom: number }
  /** A tag's second line under Voted on and Locked. */
  notes?: { voting: string; locked: string }
  votes: CurrentVote[]
  locks: (LockWithPolls & { member?: AccountRef })[]
  /** Absent from older api versions: nothing is said about deposits then. */
  deposits: AccountDeposits | undefined
  /** The Delegations section's rows. */
  delegations: ReactNode[]
  proxies: { count: number; body: ReactNode }
  forum: { posts: number; comments: number }
  forumQuery: ReturnType<typeof useAccountForum>
  /** The vote history, closing the page. Without one (one account among several on /governance/me) the page carries the totals and terms, and the forum activity is folded. */
  voteHistory: { count: number | undefined; body: ReactNode } | null
}

function DelegationRows({ rows }: { rows: ReactNode[] }) {
  const [all, setAll] = useState(false)
  const shown = all ? rows : rows.slice(0, SHOWN)
  return (
    <section className="gov-section">
      <h3 className="gov-h3">Delegations<InfoTip label="About delegations">Lending voting power to another account. It earns no rewards on Hydration and can’t be set up here.</InfoTip></h3>
      <ul className="gov-proxy-list gov-deleg-list">{shown}</ul>
      {rows.length > shown.length && <button type="button" className="gov-more" onClick={() => setAll(true)}>Show {rows.length - shown.length} more</button>}
    </section>
  )
}

/** The tab itself. Sections with nothing in them are one muted line together, not a heading each. */
export function GovernanceSections({ asOfBlock, now, history, notes, votes, locks, deposits: dep, delegations, proxies, forum, forumQuery, voteHistory }: GovernanceSectionsProps) {
  const t = lockTotals(locks)
  const wrote = forum.posts + forum.comments > 0
  // A preimage list still loading is never read as "none", so then only the referendum
  // deposits are said to be absent.
  const noDeposits = !!dep && !dep.referenda.length && (dep.preimages == null || !dep.preimages.length)
  const empty = [
    !votes.length && 'no current votes',
    !locks.length && 'no HDX locked by votes',
    noDeposits && (dep!.preimages == null ? 'no referendum deposits' : 'no deposits'),
    !proxies.count && 'no proxies',
    !wrote && 'no forum posts',
  ].filter(Boolean) as string[]
  const last = history.lastVote ? <>last <MomentText at={history.lastVote} now={now} relative /></> : 'no vote yet'
  return (
    <div className="gov-account">
      {voteHistory && (
        <>
          <div className="ribbon standalone gov-ribbon">
            <div className="cell"><span className="k">Voted on</span><span className="v">{plural(history.referendaVoted, 'referendum', 'referenda')}</span><span className="s">{last}{notes && <> · {notes.voting}</>}</span></div>
            <div className="cell"><span className="k">Locked by votes</span><span className="v"><Amt raw={t.locked} dec={12} /> HDX</span>{notes && <span className="s">{notes.locked}</span>}</div>
            <div className="cell"><span className="k">Unlockable now</span><span className={`v${t.unlockable > 0n ? ' good' : ''}`}><Amt raw={t.unlockable.toString()} dec={12} /> HDX</span></div>
            <div className="cell"><span className="k">Next unlock</span><span className="v">{t.next ? <MomentText at={t.next.at} now={now} withTime={false} /> : t.waiting ? afterEnds(t.waiting) : '—'}</span></div>
          </div>
          <GovTerms terms={['conviction', 'locks', 'delegation']} extra={[voteStateNote({ asOfBlock, history })]} />
        </>
      )}

      {votes.length > 0 && (
        <section className="gov-section">
          <h3 className="gov-h3">Current votes <span className="gov-h2-sub">· {votes.length}</span></h3>
          <CurrentVotes rows={votes} />
        </section>
      )}

      {locks.length > 0 && (
        <section className="gov-section">
          <h3 className="gov-h3">Unlocking</h3>
          <Locks locks={locks} asOfBlock={asOfBlock} now={now} primary={!!voteHistory && !notes} />
        </section>
      )}

      {dep && <AccountDepositsSection deposits={dep} />}
      {delegations.length > 0 && <DelegationRows rows={delegations} />}
      {empty.length > 0 && <p className="gov-empty gov-empty-line">{empty.join(' · ').replace(/^n/, 'N')}</p>}

      {proxies.count > 0 && <GovDetails summary={`Proxies (${F.int(proxies.count)})`} className="gov-fold">{proxies.body}</GovDetails>}
      {wrote && (voteHistory
        ? (
          <section className="gov-section">
            <h3 className="gov-h3">Forum activity <span className="gov-h2-sub">· {forumCounts(forum)}</span></h3>
            <ForumActivityList q={forumQuery} initial={SHOWN} />
          </section>
        )
        : <GovDetails summary={`Forum activity (${forumCounts(forum)})`} className="gov-fold"><ForumActivityList q={forumQuery} /></GovDetails>)}

      {voteHistory && (
        <section className="gov-section">
          <h3 className="gov-h3">Vote history{voteHistory.count ? <span className="gov-h2-sub"> · {F.int(voteHistory.count)}</span> : null}</h3>
          {voteHistory.body}
        </section>
      )}
    </div>
  )
}

import { useGovClock, useMembersForum, useTagGovernance, waitingForSnapshot } from '../../hooks/useGovernance'
import { useListTagGovernance } from '../../hooks/useUser'
import { useNow } from '../../hooks/useNow'
import { AddrPill, Amt, F, SkeletonRows } from '../ui'
import { VotesTab } from '../VotesTab'
import { splitByVote } from '../../governanceProxies'
import { FoldedProxies, GovernanceSections, ProxyRows, type CurrentVote } from './GovParts'
import { plural } from './govTotals'
import { MomentText, NotReady, momentMs } from './GovUi'
import type { MembersGovernance, MembersVoteRow } from '../../governanceTypes'

type TagScope = { kind: 'tag'; tagId: string } | { kind: 'list-tag'; listId: string; tagId: string }

// A tag's Governance tab: the account's (GovernanceSections) over all the members.
// Votes on one referendum are combined into one row and delegations are summed; every
// other row names its member.

/** "Aye" when the members agree, else how many took each side. */
function Sides({ v }: { v: MembersVoteRow }) {
  const sides = ([['aye', 'Aye'], ['nay', 'Nay'], ['split', 'Split']] as const).filter(([side]) => v.sides[side] > 0)
  return (
    <span className="gov-sides">
      {sides.map(([side, label]) => <span key={side} className={`gov-position ${side}`}>{label}{sides.length > 1 ? ` ${F.int(v.sides[side])}` : ''}</span>)}
      {sides.length === 1 && <span className="muted">{plural(v.voters, 'member', 'members')}</span>}
    </span>
  )
}

function afterText({ kind, until }: MembersVoteRow['afterEnd'], now: number) {
  if (kind === 'none') return <span className="muted">no lock</span>
  if (kind === 'unknown') return <span className="muted">not known</span>
  if (!until) return 'locked until its period ends'
  return <>{momentMs(until.ts) <= now ? 'lock ended' : 'locked until'} <MomentText at={until} now={now} />{momentMs(until.ts) > now && <span className="muted"> at the latest</span>}</>
}

const currentVotes = (votes: MembersVoteRow[], now: number): CurrentVote[] => votes.map(v => ({
  id: String(v.poll), poll: v.poll, trackName: v.trackName, referendum: v.referendum, balance: v.balance, vote: <Sides v={v} />, after: afterText(v.afterEnd, now),
}))

function delegationRows(data: MembersGovernance) {
  const on = (tracks: number) => <> on {plural(tracks, 'track', 'tracks')}</>
  return [
    ...data.delegationsOut.map(d => <li key={`o${d.to.accountId}`}>{F.int(d.members)} {d.members === 1 ? 'member delegates' : 'members delegate'} <Amt raw={d.balance} dec={12} /> HDX to <AddrPill account={d.to} noCopy />{on(d.tracks)}</li>),
    ...data.delegationsIn.map(d => <li key={`i${d.from.accountId}`}><AddrPill account={d.from} noCopy /> delegates <Amt raw={d.balance} dec={12} /> HDX to {plural(d.members, 'member', 'members')}{on(d.tracks)}</li>),
  ]
}

function Proxies({ proxies }: { proxies: MembersGovernance['proxies'] }) {
  const msPerBlock = useGovClock().data?.msPerBlock ?? null
  const byMembers = splitByVote(proxies.canActFor)
  const forMembers = splitByVote(proxies.actedForBy)
  return (
    <div className="gov-proxies">
      {byMembers.voting.length > 0 && <div><h4 className="gov-h4">Members can vote for</h4><ProxyRows rows={byMembers.voting} proxyIs="member" msPerBlock={msPerBlock} /></div>}
      {forMembers.voting.length > 0 && <div><h4 className="gov-h4">Can vote for a member</h4><ProxyRows rows={forMembers.voting} proxyIs="account" msPerBlock={msPerBlock} /></div>}
      <FoldedProxies title="Members are also a proxy for (cannot vote)" rows={byMembers.other} proxyIs="member" msPerBlock={msPerBlock} />
      <FoldedProxies title="Other proxies of members (cannot vote)" rows={forMembers.other} proxyIs="account" msPerBlock={msPerBlock} />
    </div>
  )
}

export function TagGovernance({ scope, votesCount }: { scope: TagScope; votesCount?: number }) {
  const now = useNow(30_000)
  const tagQ = useTagGovernance(scope.kind === 'tag' ? scope.tagId : null)
  const listQ = useListTagGovernance(scope.kind === 'list-tag' ? scope.listId : null, scope.kind === 'list-tag' ? scope.tagId : null)
  const q = scope.kind === 'tag' ? tagQ : listQ
  const data = q.data
  const forumQuery = useMembersForum(scope, !!data && data.forum.posts + data.forum.comments > 0)
  if (waitingForSnapshot(q)) return <NotReady what="vote state" />
  if (q.isLoading) return <div className="detail-card"><SkeletonRows rows={5} /></div>
  if (!data) return <p className="gov-empty">The members’ governance could not be loaded. <button type="button" className="link-btn" onClick={() => q.refetch()}>Try again</button></p>
  const { proxies } = data
  return (
    <GovernanceSections
      asOfBlock={data.asOfBlock} now={now} history={data.history}
      notes={{
        voting: `${F.int(data.voting)} of ${plural(data.members, 'member', 'members')} voting now`,
        locked: data.accountLocks.length ? plural(data.accountLocks.length, 'member', 'members') : 'none',
      }}
      votes={currentVotes(data.votes, now)} locks={data.accountLocks} deposits={data.deposits}
      delegations={delegationRows(data)}
      proxies={{ count: proxies.canActFor.length + proxies.actedForBy.length, body: <Proxies proxies={proxies} /> }}
      forum={data.forum} forumQuery={forumQuery}
      voteHistory={{ count: votesCount, body: <VotesTab scope={scope} /> }}
    />
  )
}

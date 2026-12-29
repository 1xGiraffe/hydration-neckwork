import { useAccountForum, useAccountGovernance, useGovClock, waitingForSnapshot } from '../../hooks/useGovernance'
import { useAccountListCount } from '../../hooks/useExplorerData'
import { voteListCount } from '../../utils/activityPaging'
import { InfoTip } from './Disclosure'
import { locksWithPolls } from './govTotals'
import { useNow } from '../../hooks/useNow'
import { AddrPill, Amt, SkeletonRows } from '../ui'
import { VotesTab } from '../VotesTab'
import type { AccountGovernance as AccountGovernanceData, GovernanceVoteRow } from '../../governanceTypes'
import { splitByVote } from '../../governanceProxies'
import { FoldedProxies, GovernanceSections, ProxyRows, type CurrentVote } from './GovParts'
import { MomentText, NotReady, convictionShort, momentMs, trackLabel } from './GovUi'

// An account's governance, in the order a holder asks about it: what am I voting on
// right now, how much HDX is locked and when does it come back, who can vote for me
// (and for whom can I), what have I said in the forum and every vote ever cast. Used by the account page's Governance tab and by
// /governance/me, one section per account.
// The Unlock button opens the unlock sheet (vote/UnlockSheet.tsx), which reads the
// chain itself and signs with a connected wallet (the account or its proxy).

function afterEndText(v: GovernanceVoteRow, now: number, staker: boolean) {
  const a = v.afterEnd
  const until = a.until ? <MomentText at={a.until} now={now} /> : null
  // A finished referendum's lock runs out on its own; the vote stays listed until it is removed.
  const lock = a.until && momentMs(a.until.ts) <= now ? 'lock ended' : 'locked until'
  switch (a.kind) {
    case 'if-wins':
      return <>if {v.vote.side === 'Aye' ? 'aye' : 'nay'} wins, locked until {until ?? 'its period ends'}{staker ? <span className="muted"> (staked HDX even if it loses)</span> : null}</>
    case 'won': return <>{lock} {until ?? '—'}</>
    case 'lost-staker': return <>{lock} {until ?? '—'} <span className="muted">(staked HDX, estimate)</span></>
    case 'none': return <span className="muted">no lock</span>
    default: return <span className="muted">not known</span>
  }
}

function VoteSide({ v }: { v: GovernanceVoteRow }) {
  const side = v.vote.side
  const cls = side === 'Aye' ? 'aye' : side === 'Nay' ? 'nay' : 'split'
  return <span className={`gov-position ${cls}`}>{side === 'SplitAbstain' ? 'Abstain' : side}{v.vote.kind === 'Standard' ? ` ${convictionShort(v.vote.convictionName, v.vote.conviction)}` : ''}</span>
}

/** What removing a running vote forfeits, by what the account stakes (legacy staking: action points; GIGAHDX: its voting rewards). */
function forfeitText(staker: { staking: string; gigahdx: string } | null | undefined): string | null {
  if (!staker) return null
  const staking = BigInt(staker.staking || '0') > 0n, giga = BigInt(staker.gigahdx || '0') > 0n
  return staking && giga ? 'its staking and GIGAHDX voting rewards' : staking ? 'its staking rewards' : giga ? 'its GIGAHDX voting rewards' : null
}

// Each direction split by whether the relation can vote, so a "can vote" heading never
// lists an account it cannot vote through.
function Proxies({ data }: { data: AccountGovernanceData }) {
  const { canActFor, actedForBy, pure } = data.proxies
  const msPerBlock = useGovClock().data?.msPerBlock ?? null
  const forOthers = splitByVote(canActFor)
  const forThis = splitByVote(actedForBy)
  return (
    <div className="gov-proxies">
      {forOthers.voting.length > 0 && (
        <div>
          <h4 className="gov-h4">This account can vote for</h4>
          <ProxyRows rows={forOthers.voting} msPerBlock={msPerBlock} />
        </div>
      )}
      {forThis.voting.length > 0 && (
        <div>
          <h4 className="gov-h4">Can vote for this account</h4>
          <ProxyRows rows={forThis.voting} msPerBlock={msPerBlock} />
        </div>
      )}
      <FoldedProxies title="Also a proxy for (cannot vote)" rows={forOthers.other} msPerBlock={msPerBlock} />
      <FoldedProxies title="Other proxies of this account (cannot vote)" rows={forThis.other} msPerBlock={msPerBlock} />
      {pure && <p className="gov-fineprint">This is a pure proxy: an account without its own key, created by <AddrPill account={pure.creator} noCopy />.</p>}
    </div>
  )
}

function delegationRows({ in: inbound, out }: AccountGovernanceData['delegations']) {
  return [
    ...out.map((d, i) => <li key={`o${i}`}>Delegates <Amt raw={d.balance} dec={12} /> HDX at {convictionShort(d.convictionName, d.conviction)} on {trackLabel(d.trackName)} to <AddrPill account={d.to} noCopy /></li>),
    ...inbound.map((d, i) => <li key={`i${i}`}><AddrPill account={d.from} noCopy /> delegates <Amt raw={d.balance} dec={12} /> HDX at {convictionShort(d.convictionName, d.conviction)} on {trackLabel(d.trackName)}</li>),
  ]
}

function currentVotes(data: AccountGovernanceData, now: number): CurrentVote[] {
  const stakers = new Set(data.locks.filter(l => l.staker).map(l => l.account))
  const forfeits = new Map(data.locks.map(l => [l.account, forfeitText(l.staker)]))
  return data.votes.map(v => ({
    id: `${v.account}:${v.cls}:${v.poll}`, poll: v.poll, trackName: v.trackName, referendum: v.referendum, balance: v.vote.balance,
    vote: <VoteSide v={v} />,
    after: <>{afterEndText(v, now, stakers.has(v.account))}{v.removalForfeitsRewards && forfeits.get(v.account) && <InfoTip label="What removing it forfeits">If you remove this vote before the referendum ends, the account loses {forfeits.get(v.account)}.</InfoTip>}</>,
  }))
}

/**
 * An account's governance (GovernanceSections). On the account page (`showHistory`) it
 * opens with its own ribbon and Terms and closes with the vote history; on
 * /governance/me the page carries those for every account at once, and this is one
 * account's section.
 */
export function AccountGovernance({ address, showHistory = true }: { address: string; showHistory?: boolean }) {
  const now = useNow(30_000)
  const q = useAccountGovernance(address)
  const data = q.data
  const total = useAccountListCount(showHistory ? address : null, voteListCount()).data?.total
  const forumQuery = useAccountForum(data && data.forum.posts + data.forum.comments > 0 ? address : null)
  if (waitingForSnapshot(q)) return <NotReady what="vote state" />
  if (q.isLoading) return <div className="detail-card"><SkeletonRows rows={5} /></div>
  if (!data) return <p className="gov-empty">This account’s governance could not be loaded. <button type="button" className="link-btn" onClick={() => q.refetch()}>Try again</button></p>
  return (
    <GovernanceSections
      asOfBlock={data.asOfBlock} now={now} history={data.history}
      votes={currentVotes(data, now)} locks={locksWithPolls(data)} deposits={data.deposits}
      delegations={delegationRows(data.delegations)}
      proxies={{ count: data.proxies.canActFor.length + data.proxies.actedForBy.length + (data.proxies.pure ? 1 : 0), body: <Proxies data={data} /> }}
      forum={data.forum} forumQuery={forumQuery}
      voteHistory={showHistory ? { count: total ?? undefined, body: <VotesTab scope={{ kind: 'account', address }} /> } : null}
    />
  )
}

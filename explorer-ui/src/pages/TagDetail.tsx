import { useState } from 'react'
import { lazyView } from '../lazyWithReload'
import { blockRangeForWindow } from '../utils/chartRefine'
import { useTag, useTagActivityCounts, useTagListCount, useTagMembers, useTagValueEvents, useStats } from '../hooks/useExplorerData'
import { WithNow } from '../hooks/useNow'
import { api, PUBLIC_LIST_TAG } from '../api/explorer'
import { useDocumentTitle } from '../hooks/useDocumentTitle'
import { tagTitle } from '../pageTitles'
import { paths, useQueryValue } from '../router'
import { Crumbs, AddrPill, Copy, ProfilePageSkeleton, TableSkeleton, TagIcon, accountHref, rowNav } from '../components/ui'
import { AccountsTable } from '../components/AccountsTable'
import { CloseAccountsSection } from '../components/CloseAccountsSection'
import { useIdleGate } from '../hooks/useIdleGate'
import { markFeedOf, useActivityMarkRefresh } from '../hooks/useActivityMark'
import { activityListCount, voteListCount } from '../utils/activityPaging'
import { moneyMarketDebtUsd, profileTabs, resolveProfileView, ProfileStats, PortfolioChart, VolumeSection } from '../components/AccountSections'
import { SectionBoundary } from '../components/SectionBoundary'
import { ProfileTabs } from '../components/ProfileTabs'
import { usePreloadedTab, OrdersTab, LiquidityTab, BorrowTab, BalancesTreemap, ScopedActivity, RevenueBreakdownTab, UserRevenueTab } from '../components/profileTabViews'
import { tagTabCode, TagGovernance } from '../components/tagTabViews'
import { tagBorrowAreas } from '../components/positions/borrowAreas'
import { usePositionsPresence } from '../hooks/usePositions'
import { useMembersForumCount } from '../hooks/useGovernance'
import { NotifyButton } from '../components/NotifyButton'
import { listForTag, looksLikeUserTagId, tagMapStatus, useTagMapVersion } from '../userTags'
import { ListTagDetail } from './ListTagDetail'
import { TagScope } from '../components/tagScope'
import { usePublicListTagList } from '../hooks/useUser'
import '../styles/portfolio.css'
import '../styles/account-governance.css'

const ConnectDialog = lazyView(() => import('../components/ConnectDialog').then(m => ({ default: m.ConnectDialog })), null)

// While a session exists but /user/tag-map hasn't answered yet, a UUID-shaped
// id might still turn out to be a user tag — showing the plain page skeleton
// (rather than falling through to the system lookup, which would flash "Tag
// not found" only to be corrected a moment later once the map arrives).
function TagDetailSkeleton() {
  return (
    <div className="wrap">
      <div className="page-head"><Crumbs items={[{ label: 'Home', to: paths.dashboard() }, { label: 'Tags', to: paths.tags() }]} /></div>
      <ProfilePageSkeleton />
    </div>
  )
}

// Logged out, a UUID-shaped id can never be resolved client-side (the tag map
// only ever loads for a session — see userTags.tagMapStatus) — that's a real
// "maybe", not a "no", so this reads as an invitation to log in rather than
// the flat "Tag not found" an actually-unknown id gets.
function LoginToViewTag() {
  const [open, setOpen] = useState(false)
  const [mounted, setMounted] = useState(false)
  return (
    <div className="wrap">
      <div className="page-head"><Crumbs items={[{ label: 'Home', to: paths.dashboard() }, { label: 'Tags', to: paths.tags() }]} /></div>
      <div className="detail-card" style={{ padding: 32, textAlign: 'center', color: 'var(--text-medium)' }}>
        <div>Sign in to view this tag.</div>
        <button type="button" className="btn primary" style={{ marginTop: 16 }} onClick={() => { setMounted(true); setOpen(true) }}>Sign in</button>
      </div>
      {mounted && (
        <ConnectDialog open={open} onOpenChange={setOpen} />
      )}
    </div>
  )
}

// A user tag's aggregate view shares this same /tag/:id URL as a system tag —
// this wrapper decides which one a given id means, and (since that decision
// depends on the viewer's own tag map, an async fetch) which of four states
// to show meanwhile. System tag slugs are short, code-defined words ('kraken',
// 'treasury', …); user-tag ids are UUIDs minted by userListService, so the
// two id spaces never collide — a slug can never be a user tag and fast-paths
// straight to the system view, unaffected by any of this.
//
// A UUID-shaped id, though, genuinely might be a user tag, and the map is
// fetched once per session (Topbar's useTagMapSync) rather than per tag — so:
//   - map still loading (session exists, no data yet): skeleton, not a guess.
//   - map ready and it hits: the user-tag aggregate view (ListTagDetail).
//   - the map cannot answer — no session at all, or a map that doesn't hold
//     this tag: ASK, because a PUBLIC list's tag is readable by anyone holding
//     a link to it and no viewer's map names a list they don't subscribe to.
//     A hit there is the same aggregate view over the public surface.
//   - nothing public either, and no session: an invitation to log in, not
//     "not found" — a real answer needs a session this viewer doesn't have.
//   - nothing public either, map ready and it doesn't hit, OR the fetch failed
//     outright (tagMapStatus 'error' — every retry exhausted, a TERMINAL state,
//     never confused with 'loading'): genuinely unresolved either way, and the
//     system lookup 404s on it exactly like it would on any other unrecognized
//     id, so both fall through there rather than growing a third/fourth "not
//     found" panel — the one thing that must never happen is waiting on
//     'loading' forever.
export function TagDetail({ tagId }: { tagId: string }) {
  // On the tag's own page its members' pills open the members (TagScope).
  return <TagScope tagIds={[tagId]}><TagDetailRoute tagId={tagId} /></TagScope>
}

function TagDetailRoute({ tagId }: { tagId: string }) {
  useTagMapVersion()   // re-render once the viewer's tag map loads/changes
  const isUserTagId = looksLikeUserTagId(tagId)
  const status = tagMapStatus()
  const lib = isUserTagId ? listForTag(tagId) : null
  // Only asked when the viewer's own map cannot answer: a system slug is never
  // a user tag, a map hit already resolved it, and a map still loading may yet.
  const asPublic = usePublicListTagList(tagId, isUserTagId && !lib && status !== 'loading')
  if (!isUserTagId) return <SystemTagDetail tagId={tagId} />
  if (status === 'loading') return <TagDetailSkeleton />
  if (lib) return <ListTagDetail listId={lib.listId} tagId={tagId} />
  if (asPublic.isLoading) return <TagDetailSkeleton />
  if (asPublic.data) return <ListTagDetail listId={PUBLIC_LIST_TAG} tagId={tagId} />
  if (status === 'anonymous') return <LoginToViewTag />
  return <SystemTagDetail tagId={tagId} />
}

function SystemTagDetail({ tagId }: { tagId: string }) {
  const rawView = useQueryValue('view', 'overview')
  const legacyAtab = useQueryValue('atab', '')
  // Old links nested Extrinsics/Events under ?view=activity&atab=…; both are
  // first-level views now, so those URLs land on the promoted tab.
  const view = rawView === 'activity' && (legacyAtab === 'extrinsics' || legacyAtab === 'events') ? legacyAtab : rawView
  // As on the account page: only the Balances treemap reads the per-asset balance
  // history, so the other tabs ask for the detail without it. The need latches.
  const [needBalanceHistory, setNeedBalanceHistory] = useState(view === 'balances')
  if (view === 'balances' && !needBalanceHistory) setNeedBalanceHistory(true)
  const { data, isLoading, isError, historyPending } = useTag(tagId, !needBalanceHistory)
  // The members as directory rows. Its own request, so the page's own data is
  // never held up by it — the member pills render meanwhile.
  const memberRows = useTagMembers(tagId)
  // Exact list lengths for the tab badges, shared with the lists' own totals.
  const activityTotal = useTagListCount(tagId, activityListCount('all', '', {}))
  const votesTotal = useTagListCount(tagId, voteListCount())
  // The chart's markers wait for the tag's own detail and an idle moment (useIdleGate).
  const idle = useIdleGate(tagId, !!data)
  const valueEvents = useTagValueEvents(idle ? tagId : null)
  // The Governance tab also shows for a tag whose members only wrote in the forum.
  const forumCount = useMembersForumCount({ kind: 'tag', tagId }, idle || view === 'governance')
  // The open Activity, Extrinsics or Events list refreshes when the tag's activity
  // mark moves (useActivityMark.ts); without a mark it polls.
  const markFeed = typeof data?.activityMark === 'number' ? markFeedOf({ kind: 'tag', tagId }) : undefined
  useActivityMarkRefresh(markFeed ?? null, data?.activityMark)
  useDocumentTitle(data ? tagTitle(data.name, data.members?.length ?? 0) : null)
  const { data: stats } = useStats(!!data?.activeDcas?.length)
  const headBlock = stats?.headBlock ?? 0
  usePreloadedTab(tagTabCode, view)
  const activityCounts = useTagActivityCounts(tagId)
  const presence = usePositionsPresence({ kind: 'tag', tagId }, !!data)

  return (
    <div className="wrap">
      <div className="page-head">
        <Crumbs items={[{ label: 'Home', to: paths.dashboard() }, { label: 'Tags', to: paths.tags() }, { label: data?.name ?? tagId }]} />
      </div>

      {isError ? <div className="detail-card" style={{ padding: 32, textAlign: 'center', color: 'var(--text-medium)' }}>Tag not found</div>
        : isLoading || !data ? <ProfilePageSkeleton /> : (() => {
          const members = data.members ?? []
          const balances = data.balances ?? []
          const mmList = data.moneyMarket ?? []
          const activeDcas = data.activeDcas ?? []
          const limitOrders = data.openLimitOrders ?? []
          const liquidityPositions = data.liquidityPositions ?? []
          const portfolioSeries = data.portfolioSeries ?? []
          const balanceHistory = data.balanceHistory ?? []
          // Zoom refinement needs the base points' block heights, aligned 1:1.
          const tagHistoryBlocks = data.portfolioBlocks && data.portfolioBlocks.length === portfolioSeries.length ? data.portfolioBlocks : undefined
          const debtUsd = moneyMarketDebtUsd(mmList)
          const borrowAreas = tagBorrowAreas(data.moneyMarketByAccount, mmList)
          const tabs = profileTabs(balances.length, { orders: activeDcas.length + limitOrders.length, liquidity: liquidityPositions.length, borrow: borrowAreas.reduce((n, a) => n + a.markets.length, 0), presence: presence.data, presenceLoading: presence.isLoading, requestedView: view }, activityTotal.data, votesTotal.data?.total ?? undefined, undefined, activityCounts.data?.extrinsics, activityCounts.data?.events, data.revenueUsd, data.userRevenueUsd,
            // As on the account page: the tab also shows for members with a vote lock or forum activity and no vote.
            data.balances.some(b => b.asset.assetId === 0 && (b.breakdown ?? []).some(c => c.kind === 'lock' && c.source === 'vote')) || (forumCount.data?.total ?? 0) > 0)
          const activeView = resolveProfileView(view, tabs)
          return (
            <>
              {/* Same placement as the account page's own bell — above the
                  header card, right-aligned. A tag target follows the tag, so
                  this watches whoever is in it, not the members it holds now. */}
              <div className="ext-link-row">
                <NotifyButton
                  variant="link"
                  label="Get notified"
                  title={`Alert me on activity by anyone tagged ${data.name}`}
                  rule={{ kind: 'account-activity', params: { target: { kind: 'tag', tagId } } }}
                />
              </div>
              <div className="acct-head">
                <div className="acct-avatar"><TagIcon icon={data.icon} title={data.name} className="acct-avatar-icon" /></div>
                <div className="acct-meta">
                  <div className="tag">{data.name} <span className="em" style={{ color: data.color }}>· tag</span></div>
                  <div className="full"><span className="muted">{members.length} account{members.length === 1 ? '' : 's'}</span></div>
                </div>
                <ProfileStats tradingVolumeUsd={data.tradingVolumeUsd} liquidationVolumeUsd={data.liquidationVolumeUsd} revenueUsd={data.revenueUsd} userRevenueUsd={data.userRevenueUsd} valueUsd={data.portfolioUsd - debtUsd} exHdxValueUsd={data.portfolioExHdxUsd == null ? null : data.portfolioExHdxUsd - debtUsd} moneyMarket={mmList} farmRewards={data.farmRewards ?? null} moneyMarketRewards={data.moneyMarketRewards ?? null} balances={balances} />
              </div>

              <ProfileTabs codeOf={tagTabCode} tabs={tabs} active={activeView} />

              {activeView === 'overview' && (<>
              {/* The same table /accounts renders: a tag is a slice of the
                  directory, and a reader who followed a tag from there should
                  find the value, holdings and lending they were just reading,
                  not a bare list of addresses. Falls back to the plain member
                  pills while the rows load — the names are already known. */}
              <div className="sec-title">Accounts · {members.length}</div>
              <SectionBoundary label="Accounts" resetKey={tagId}>
                {memberRows.data?.rows.length
                  ? <AccountsTable rows={memberRows.data.rows} skeletonRows={Math.min(members.length, 12)} memberView />
                  : <div className="panel"><table className="tbl">
                    <thead><tr><th>Account</th></tr></thead>
                    <tbody>
                      {memberRows.isLoading
                        ? <TableSkeleton cols={1} rows={Math.min(members.length, 8)} />
                        : members.map(m => (
                          <tr key={m.accountId} {...rowNav(accountHref(m))}>
                            <td>
                              <span className="row gap6" style={{ alignItems: 'center' }}>
                                <AddrPill account={m} noCopy noTag />
                                <Copy text={m.address} />
                              </span>
                            </td>
                          </tr>
                        ))}
                    </tbody>
                  </table></div>}
              </SectionBoundary>

              <SectionBoundary label="Possibly linked accounts" resetKey={tagId}>
                <CloseAccountsSection tagId={tagId} />
              </SectionBoundary>

              <SectionBoundary label="Value" resetKey={tagId}>
                <PortfolioChart title="Value" perfKey={`tag:${tagId}`} netUsd={data.portfolioUsd - debtUsd} series={portfolioSeries} dates={data.portfolioDates} balanceHistory={balanceHistory} valueEvents={valueEvents.data}
                  exHdxSeries={data.portfolioSeriesExHdx} exHdxNetUsd={data.portfolioExHdxUsd == null ? undefined : data.portfolioExHdxUsd - debtUsd}
                  refine={tagHistoryBlocks ? async (fromSec, toSec) => {
                    const range = blockRangeForWindow(data.portfolioDates ?? [], tagHistoryBlocks, fromSec, toSec)
                    if (!range) return null
                    const w = await api.tagHistorySeriesWindow(tagId, range.fromBlock, range.toBlock)
                    // See the account page: both curves refine together or neither does.
                    const overlay = w.portfolioSeriesExHdx?.length === w.portfolioSeries.length ? w.portfolioSeriesExHdx : undefined
                    return w.portfolioSeries.length > 1 ? { data: w.portfolioSeries, dates: w.portfolioDates, overlay } : null
                  } : undefined} />
              </SectionBoundary>

              <SectionBoundary label="Volume" resetKey={tagId}>
                <VolumeSection scope={{ kind: 'tag', tagId }} tradingVolumeUsd={data.tradingVolumeUsd} />
              </SectionBoundary>
              </>)}

              <SectionBoundary label="This tab" resetKey={`${tagId}:${activeView}`}>
                {activeView === 'balances' && (
                <BalancesTreemap balances={balances} balanceHistory={balanceHistory} historyPending={historyPending}
                  refineWindow={(fromBlock, toBlock) => api.tagHistoryWindow(tagId, fromBlock, toBlock)} />
                )}

                {activeView === 'orders' && (
                  <WithNow>{now => <OrdersTab scope={{ kind: 'tag', tagId }} activeDcas={activeDcas} openLimitOrders={limitOrders} showOwner
                    headBlock={headBlock} headTime={stats?.headTime} now={now} blockSec={stats?.avgBlockSec} />}</WithNow>
                )}

                {activeView === 'liquidity' && (
                  <LiquidityTab scope={{ kind: 'tag', tagId }} positions={liquidityPositions} farmRewards={data.farmRewards ?? null} showOwner />
                )}

                {/* Per member, not summed: liquidation happens per account and
                    DefiSim simulates one account at a time. */}
                {activeView === 'borrow' && <BorrowTab areas={borrowAreas} showOwner />}

                {activeView === 'activity' && <ScopedActivity scope={{ kind: 'tag', tagId }} tab="activity" markFeed={markFeed} />}

                {activeView === 'extrinsics' && <ScopedActivity scope={{ kind: 'tag', tagId }} tab="extrinsics" markFeed={markFeed} />}

                {activeView === 'events' && <ScopedActivity scope={{ kind: 'tag', tagId }} tab="events" markFeed={markFeed} />}

                {activeView === 'governance' && <TagGovernance scope={{ kind: 'tag', tagId }} votesCount={votesTotal.data?.total ?? undefined} />}

                {activeView === 'revenue' && <RevenueBreakdownTab scope={{ kind: 'tag', tagId }} />}
                {activeView === 'user-revenue' && <UserRevenueTab scope={{ kind: 'tag', tagId }} />}
              </SectionBoundary>
            </>
          )
        })()}
    </div>
  )
}

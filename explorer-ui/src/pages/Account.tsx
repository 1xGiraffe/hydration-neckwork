import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { lazyView } from '../lazyWithReload'
import { blockRangeForWindow } from '../utils/chartRefine'
import { useAccountBil, useAccountBonds, useAccountJuicer, useAddress, useAddressHistory, useAddressValueEvents, useAccountActivityCounts, useAccountListCount, useStats } from '../hooks/useExplorerData'
import { WithNow } from '../hooks/useNow'
import { api } from '../api/explorer'
import { canonicalNamedByDetail, derivedCanonicalAddress, provenCanonicalAddress, seedCanonicalDetail } from '../canonicalAccount'
import { useIdleGate } from '../hooks/useIdleGate'
import { markFeedOf, useActivityMarkRefresh } from '../hooks/useActivityMark'
import { useDocumentTitle } from '../hooks/useDocumentTitle'
import { accountTitle } from '../pageTitles'
import { Link, paths, redirect, useQueryValue } from '../router'
import { Crumbs, F, AddrPill, Copy, ShortAddr, ProfilePageSkeleton, moduleName, emojiName, TagIcon, AccountEmoji, UserTagPill, rowNav, EmptyRow } from '../components/ui'
import { PortfolioChart, VolumeSection, ProfileStats, moneyMarketDebtUsd, profileTabs, resolveProfileView, ProxyMultisigSection, ContractSection } from '../components/AccountSections'
import { SectionBoundary } from '../components/SectionBoundary'
import { ProfileTabs } from '../components/ProfileTabs'
import { usePreloadedTab, OrdersTab, LiquidityTab, BorrowTab, BalancesTreemap, ScopedActivity, RevenueBreakdownTab, UserRevenueTab } from '../components/profileTabViews'
import { holderBorrowAreas } from '../components/positions/borrowAreas'
import { accountTabCode, StrategyPositions, ContractTab, AccountGovernance } from '../components/accountTabViews'
import { usePositionsPresence } from '../hooks/usePositions'
import { CloseAccountsSection } from '../components/CloseAccountsSection'
import { NotifyButton } from '../components/NotifyButton'
import { activityListCount, voteListCount } from '../utils/activityPaging'
import { useAccountForumCount } from '../hooks/useGovernance'
import { useSession } from '../session'
import { requestConnect } from '../connectDialog'
import { useAddressLists, useAddressTaggedIn, useMe } from '../hooks/useUser'
import { allAssociations, useTagMapVersion } from '../userTags'
import { TagScope } from '../components/tagScope'
import { UNTRUSTED_REL, untrustedEmailHref, untrustedWebHref, xHandle } from '../utils/untrustedLinks'
import type { ListSummaryRef } from '../types'
import '../styles/portfolio.css'
import '../styles/account-governance.css'

// Radix + the dialog are only needed once the account owner actually opens the
// editor, so it's a route-chunk-style lazy import (matching ConnectDialog from
// the Topbar) rather than a static one carried by every visitor's entry chunk.
const EditProfileDialog = lazyView(() => import('../components/EditProfileDialog').then(m => ({ default: m.EditProfileDialog })), null)

// Hydration opens any route with the account preselected, so the app shows this
// account's balances and positions. Deep-link to the swap page: it is the app's
// landing route, and every other section stays one click away.
function hydrationAppUrl(address: string): string {
  return `https://app.hydration.net/trade/swap/market?account=${encodeURIComponent(address)}`
}

export function Account({ address }: { address: string }) {
  useTagMapVersion()   // re-render when the viewer's tag map changes
  // A spelling whose canonical form the string alone decides (any SS58 or raw id of
  // a substrate account) is redirected before anything is read; only an EVM
  // spelling, which a binding may re-anchor, waits for the detail to say.
  const derived = derivedCanonicalAddress(address)
  const redirectFirst = derived != null && derived !== address
  const { data, isLoading, isError } = useAddress(redirectFirst ? null : address)
  const session = useSession()
  const isOwn = !!session && !!data && session.accountId === data.accountId
  const me = useMe()
  const [editOpen, setEditOpen] = useState(false)
  const [editMounted, setEditMounted] = useState(false)
  // Both the DCA countdowns and the proxy announcement delays are block counts
  // the page states in time, so they convert at the chain's measured pace.
  const { data: stats } = useStats(!!data?.activeDcas?.length || !!data?.proxy)
  // The per-account reads below are keyed on the canonical address. A URL that is
  // provably already that spelling starts them beside the detail; any other waits
  // for the detail to name it, since the page redirects it (reading it early would
  // read every tab twice). The two agree once the detail is in. A URL the page
  // just redirected to was named canonical by the detail it left, which is still
  // cached, so the reads that detail started carry over instead of stopping while
  // the target's own detail loads and then running again.
  const queryClient = useQueryClient()
  const canonicalAddress = data ? (data.evmAddress ?? data.ss58Polkadot)
    : provenCanonicalAddress(address) ?? canonicalNamedByDetail(queryClient, address)
  // The lists it owns and the public lists tagging it are the account's, whatever
  // the URL spelled, so they are keyed on the canonical address too: a redirected
  // page keeps them instead of reading them again under the target's spelling.
  const libs = useAddressLists(canonicalAddress)
  const taggedIn = useAddressTaggedIn(canonicalAddress)
  const rawView = useQueryValue('view', 'overview')
  const legacyAtab = useQueryValue('atab', '')
  // Old links nested Extrinsics/Events under ?view=activity&atab=…; both are
  // first-level views now, so those URLs land on the promoted tab.
  const view = rawView === 'activity' && (legacyAtab === 'extrinsics' || legacyAtab === 'events') ? legacyAtab : rawView
  usePreloadedTab(accountTabCode, view)
  // Only the Balances treemap reads the per-asset balance history, and it is 98-99%
  // of the history payload — so the Overview asks for the value series alone. The
  // need latches: a reader who lands on `?view=balances` gets the full shape on the
  // first request, and coming back to the Overview reuses it instead of trading it
  // for the light one.
  const [needBalanceHistory, setNeedBalanceHistory] = useState(view === 'balances')
  if (view === 'balances' && !needBalanceHistory) setNeedBalanceHistory(true)
  const history = useAddressHistory(canonicalAddress, !needBalanceHistory)
  // Zoom refinement needs the base points' block heights, aligned 1:1 with the
  // series actually charted (the /history one — the detail-payload fallback
  // series carries no blocks, so it simply doesn't refine).
  const historyBlocks = history.data?.portfolioBlocks && history.data.portfolioBlocks.length === history.data.portfolioSeries.length
    ? history.data.portfolioBlocks : undefined
  // The secondary reads — the chart's markers, the strategy positions, the forum
  // count — start once the detail is in and the browser is idle (useIdleGate), or
  // at once when the URL opens the tab they decide. Their tabs still appear.
  const idle = useIdleGate(canonicalAddress, !!data)
  const valueEvents = useAddressValueEvents(idle ? canonicalAddress : null)
  // Strategy positions (Juicer's vaults, Brazilian Invoice Loans, bonds): the Strategies tab,
  // shown only when there is one.
  const strategiesAddress = idle || view === 'strategies' ? canonicalAddress : null
  const juicer = useAccountJuicer(strategiesAddress)
  const bil = useAccountBil(strategiesAddress)
  const bonds = useAccountBonds(strategiesAddress)
  // The Activity tab badge is the exact length of the activity list, shared with
  // the list's own unfiltered total; absent while it resolves, and absent for good
  // on a feed too deep to count (rather than showing an overshooting estimate).
  const activityTotal = useAccountListCount(canonicalAddress, activityListCount('all', '', {}))
  const votesTotal = useAccountListCount(canonicalAddress, voteListCount())
  // The Governance tab also shows for an account with forum activity and no vote.
  const forumCount = useAccountForumCount(idle || view === 'governance' || view === 'votes' ? canonicalAddress : null)
  // Raw extrinsic/event counts badge the two promoted tabs; ScopedActivity asks
  // for the same key (it is handed the canonical address as well), so the two
  // share one request.
  const activityCounts = useAccountActivityCounts(canonicalAddress)
  const headBlock = stats?.headBlock ?? 0
  // Whether finished orders / past LP / past money-market use exist, so the
  // position tabs show for a holder with nothing open now.
  const presence = usePositionsPresence({ kind: 'account', address: canonicalAddress ?? address }, !!canonicalAddress)

  // The document title is the head renderer's (pageTitles.ts): the account's best-known
  // name — a contract's verified name, the profile name, the identity, the system tag —
  // before its short canonical address.
  const titleName = data ? (data.contract?.verified?.name ?? data.profile?.name ?? data.identity?.display ?? data.tag?.name ?? null) : null
  useDocumentTitle(data ? accountTitle(titleName, data.evmAddress ?? data.ss58Polkadot) : null)

  // Canonicalize the URL: always show the Polkadot SS58 (substrate) or EVM H160
  // address, never the raw AccountId32 / Hydration SS58. Replace (not push) so the
  // back button still works. A spelling the string decides goes before any read; any
  // other once the detail names its canonical form, which is seeded under that form
  // first, so the target renders from it instead of reading it again.
  useEffect(() => {
    if (redirectFirst && derived) { redirect(`${paths.account(derived)}${window.location.search}`); return }
    if (!data) return
    const canonical = data.evmAddress ?? data.ss58Polkadot
    if (canonical && address !== canonical) {
      seedCanonicalDetail(queryClient, data)
      redirect(`${paths.account(canonical)}${window.location.search}`)
    }
  }, [data, address, redirectFirst, derived, queryClient])

  // The open Activity, Extrinsics or Events list refreshes when the account's
  // activity mark moves (useActivityMark.ts); without a mark it polls.
  const markFeed = canonicalAddress && typeof data?.activityMark === 'number' ? markFeedOf({ kind: 'account', address: canonicalAddress }) : undefined
  useActivityMarkRefresh(markFeed ?? null, data?.activityMark)

  // Fellow members of this account's tags open their own pages from here, not
  // the tag's combined view (TagScope).
  const scopeTagIds = data ? allAssociations(data).map(a => a.id) : []

  return (
    <TagScope tagIds={scopeTagIds}>
    <div className="wrap">
      <div className="page-head">
        <Crumbs items={[{ label: 'Home', to: paths.dashboard() }, { label: 'Accounts', to: paths.accounts() }, { label: data ? F.shortAddr(data.evmAddress ?? data.ss58Polkadot) : '…' }]} />
      </div>

      {isError ? <div className="detail-card" style={{ padding: 32, textAlign: 'center', color: 'var(--text-medium)' }}>Address not recognized</div>
        : isLoading || !data ? <ProfilePageSkeleton /> : (() => {
          const mod = moduleName(data.accountId)
          const associations = allAssociations(data)
          const mmList = data.moneyMarket
          const explicitEvmBinding = data.aliases.find(alias => alias.relationship === 'explicit_binding' && alias.evmAddress)?.evmAddress
          // Debt counts from every market and is netted out of the portfolio Value.
          const debtUsd = moneyMarketDebtUsd(mmList)
          const tabs = profileTabs(data.balances.length, { orders: (data.activeDcas?.length ?? 0) + (data.openLimitOrders?.length ?? 0), liquidity: data.liquidityPositions?.length ?? 0, borrow: mmList.length, strategies: (juicer.data?.positions.length ?? 0) + (bil.data?.position ? 1 : 0) + (bonds.data?.positions.length ?? 0), strategiesUnsettled: juicer.isLoading || juicer.isError || juicer.data?.asOfBlock == null || bil.isLoading || bil.isError || bil.data?.asOfBlock == null || bonds.isLoading || bonds.isError || bonds.data?.asOfBlock == null, presence: presence.data, presenceLoading: presence.isLoading, requestedView: view }, activityTotal.data, votesTotal.data?.total ?? undefined, !!data.contract, activityCounts.data?.extrinsics, activityCounts.data?.events, data.revenueUsd, data.userRevenueUsd,
            data.balances.some(b => b.asset.assetId === 0 && (b.breakdown ?? []).some(c => c.kind === 'lock' && c.source === 'vote'))
              || (data.proxy?.delegatorOf.length ?? 0) > 0 || (forumCount.data?.total ?? 0) > 0)
          const activeView = resolveProfileView(view, tabs)
          return (
            <>
              {/* Above the header card and right-aligned, matching "Open in preis"
                  on the asset page and the actions row on a referendum. */}
              <div className="ext-link-row">
                {isOwn && <button type="button" className="ext-link" style={{ cursor: 'pointer' }} onClick={() => { setEditMounted(true); setEditOpen(true) }}>Edit profile</button>}
                {/* Watching an account is the single most-asked-for alert, and
                    this is the only page that knows which address is meant. */}
                <NotifyButton
                  variant="link"
                  label="Get notified"
                  title="Alert me on this account's activity"
                  rule={{ kind: 'account-activity', params: { target: { kind: 'address', address: canonicalAddress ?? address } } }}
                />
                <a className="ext-link" href={hydrationAppUrl(canonicalAddress ?? address)} target="_blank" rel="noopener">Open in Hydration ↗</a>
              </div>
              <div className="acct-head">
                {/* The page is about the ACCOUNT, so the header always wears the
                    account's own face — profile image (via AccountEmoji) or its
                    emoji — never the tag's. Tag membership lives in the chip row
                    below, where it links to the tag's aggregate page instead of
                    making every member page impersonate the tag. */}
                <div className="acct-avatar">{mod ? '⚙️'
                  : <AccountEmoji account={data} className="acct-avatar-icon" imgClass="acct-avatar-img" />}</div>
                <div className="acct-meta">
                  <h1 className="tag acct-name">{mod
                    ? <span style={{ fontSize: 18 }}>{mod}</span>
                    : data.profile?.name
                      ? <span style={{ fontSize: 18, fontStyle: 'italic', color: 'var(--amber-text)' }}>{data.profile.name}</span>
                      : data.identity?.display
                        ? <span style={{ fontSize: 18 }}>{data.identity.display}{data.identity.verified && <span className="id-verified" title="Verified identity" style={{ marginLeft: 5 }}>✓</span>}</span>
                        : data.looper
                          ? <span style={{ fontSize: 18 }}>Looper position #{data.looper.id}</span>
                        : data.contract?.verification?.name
                          // A verified contract's name fills the name slot the way
                          // an identity display name does (never the ✓ — that stays
                          // exclusive to registrar-verified identities).
                          ? <span style={{ fontSize: 18 }}>{data.contract.verification.name}</span>
                          : <span style={{ fontSize: 18 }}>{emojiName(data.emoji) ?? 'Account'}</span>}
                    {data.contract && <span className="badge" title="This address is a smart contract" style={{ color: 'var(--neutral)', background: 'color-mix(in srgb, var(--neutral) 14%, transparent)' }}>contract</span>}
                    {data.contract?.destroyed && <span className="badge" title="The contract was removed. Its history stays here" style={{ color: 'var(--neutral)', background: 'color-mix(in srgb, var(--neutral) 14%, transparent)' }}>destroyed</span>}
                    {data.proxy?.isPure && <span className="badge" title="This account has no key of its own. Only its proxies can control it" style={{ color: 'var(--neutral)', background: 'color-mix(in srgb, var(--neutral) 14%, transparent)' }}>pure proxy</span>}
                    {data.multisig && <span className="badge" title={`Shared account: ${data.multisig.threshold} of its ${data.multisig.signatories.length} members must approve each action`} style={{ color: 'var(--neutral)', background: 'color-mix(in srgb, var(--neutral) 14%, transparent)' }}>{data.multisig.threshold}/{data.multisig.signatories.length} multisig</span>}</h1>
                  {/* No EVM badge here: the 0x prefix already says it (and the
                      identities card shows "EVM (H160)") — the badge forced the
                      address to wrap mid-token on phones. */}
                  <div className="full">
                    <span className="mono"><ShortAddr addr={data.evmAddress ?? data.ss58Polkadot} full /></span> <Copy text={data.evmAddress ?? data.ss58Polkadot} />
                  </div>
                  {associations.length > 0 && (
                    <div className="row gap6" style={{ marginTop: 2, flexWrap: 'wrap', alignItems: 'center' }}>
                      <span className="muted" style={{ fontFamily: "'GeistMono', ui-monospace, monospace", fontSize: 11 }}>Tags</span>
                      {associations.map(a => <UserTagPill key={a.listId ?? `system-${a.id}`} tag={a} address={data.evmAddress ?? data.ss58Polkadot} noCopy noMemberSuffix />)}
                    </div>
                  )}
                  {data.looper && (
                    <div className="row gap6" style={{ marginTop: 2, flexWrap: 'wrap', alignItems: 'center' }}>
                      <span className="muted" style={{ fontFamily: "'GeistMono', ui-monospace, monospace", fontSize: 11 }} title="Whoever holds the position's token owns it">Owner</span>
                      <AddrPill account={data.looper.owner} noCopy />
                    </div>
                  )}
                  {/* Logged-out teaser, one quiet self-contained line — it names
                      no list on purpose (the contents stay behind the login). */}
                  <TaggedInHint taggedIn={taggedIn.data ?? []} session={session} />
                </div>
                <ProfileStats tradingVolumeUsd={data.tradingVolumeUsd} liquidationVolumeUsd={data.liquidationVolumeUsd} revenueUsd={data.revenueUsd} userRevenueUsd={data.userRevenueUsd} valueUsd={data.portfolioUsd - debtUsd} exHdxValueUsd={data.portfolioExHdxUsd == null ? null : data.portfolioExHdxUsd - debtUsd} moneyMarket={mmList} farmRewards={data.farmRewards ?? null} moneyMarketRewards={data.moneyMarketRewards ?? null} balances={data.balances} />
              </div>

              <ProfileTabs codeOf={accountTabCode} tabs={tabs} active={activeView} />
              {/* The open tab is the page's next heading level; its sections (h2.sec-title) and cards follow. */}
              <h2 className="sr-only">{tabs.find(t => t.key === activeView)?.label ?? 'Overview'}</h2>

              {activeView === 'overview' && (<>
              {(() => {
                // Identity rows beyond what the header already shows: on-chain identity
                // fields, plus every OTHER string this account answers to — the bound
                // SS58 for an EVM account, the observed H160 for a substrate one, the
                // Hydration-prefix SS58, and the raw account id. Those last two share no
                // prefix with the header's address and appear nowhere else on the page,
                // so a reader who arrived holding one had no way to confirm they were
                // looking at the right account, and a search engine had no way to match
                // it. The header's own primary address is still never repeated.
                const observedEvm = !data.evmAddress ? data.aliases.find(a => a.evmAddress)?.evmAddress : null
                const primaryAddress = data.evmAddress ?? data.ss58Polkadot
                const rows: { dt: string; dd: React.ReactNode }[] = []
                if (data.identity?.display) rows.push({
                  dt: 'On-chain identity',
                  dd: <>{data.identity.display}{data.identity.verified
                    ? <span className="badge ok" style={{ marginLeft: 6 }}>Verified</span>
                    : <span className="muted mono" style={{ fontSize: 11, marginLeft: 6 }}>unverified</span>}</>,
                })
                // Identity fields are whatever the account's owner wrote on chain: each is a
                // link only when it is a plain address of its kind (untrustedLinks.ts), and
                // otherwise shown as the text it is.
                if (data.identity?.email) {
                  const href = untrustedEmailHref(data.identity.email)
                  rows.push({ dt: 'Email', dd: <span className="mono">{href ? <a href={href}>{data.identity.email}</a> : data.identity.email}</span> })
                }
                if (data.identity?.web) {
                  const href = untrustedWebHref(data.identity.web)
                  rows.push({ dt: 'Website', dd: <span className="mono">{href ? <a href={href} target="_blank" rel={UNTRUSTED_REL}>{data.identity.web}</a> : data.identity.web}</span> })
                }
                if (data.identity?.twitter) {
                  const handle = xHandle(data.identity.twitter)
                  rows.push({ dt: 'X', dd: <span className="mono">{handle ? <a href={`https://x.com/${handle}`} target="_blank" rel={UNTRUSTED_REL}>@{handle}</a> : data.identity.twitter}</span> })
                }
                // Above the 720px short-form swap the full string is shown, and a 66-char
                // account id is wider than the value column until ~830px: the cell breaks
                // it across lines rather than run past the card (the same wrap-anywhere as
                // the block and extrinsic hash cells), so the whole value stays readable.
                if (data.evmAddress && data.ss58Polkadot) rows.push({ dt: 'Polkadot (SS58)', dd: <span className="mono wrap-anywhere"><ShortAddr addr={data.ss58Polkadot} full /> <Copy text={data.ss58Polkadot} /></span> })
                if (observedEvm) rows.push({ dt: 'EVM (H160)', dd: <span className="mono wrap-anywhere"><ShortAddr addr={observedEvm} full /> <Copy text={observedEvm} /></span> })
                if (data.ss58 && data.ss58 !== primaryAddress) rows.push({ dt: 'Hydration (SS58)', dd: <span className="mono wrap-anywhere"><ShortAddr addr={data.ss58} full /> <Copy text={data.ss58} /></span> })
                if (data.accountId && data.accountId !== primaryAddress) rows.push({ dt: 'Account ID', dd: <span className="mono wrap-anywhere"><ShortAddr addr={data.accountId} full /> <Copy text={data.accountId} /></span> })
                if (!rows.length) return null
                return (
                  <div className="id-card">
                    <div className="id-card-head">{data.identity?.display ? 'Identity and addresses' : 'Addresses'}</div>
                    <div className="dl">
                      {rows.map(r => <span key={r.dt} style={{ display: 'contents' }}><div className="dt">{r.dt}</div><div className="dd">{r.dd}</div></span>)}
                    </div>
                  </div>
                )
              })()}

              <SectionBoundary label="Contract" resetKey={address}>
                <WithNow>{now => <ContractSection contract={data.contract} now={now} />}</WithNow>
              </SectionBoundary>

              <SectionBoundary label="Proxy and multisig" resetKey={address}>
                <WithNow>{now => <ProxyMultisigSection proxy={data.proxy} multisig={data.multisig} memberships={data.multisigMemberships} now={now} blockSec={stats?.avgBlockSec} />}</WithNow>
              </SectionBoundary>

              <SectionBoundary label="Possibly linked accounts" resetKey={address}>
                <CloseAccountsSection address={canonicalAddress ?? address} />
              </SectionBoundary>

              <SectionBoundary label="Lists" resetKey={address}>
                <ListsSection publicLists={libs.data ?? []} ownLists={isOwn ? (me.data?.lists ?? []) : []} isOwn={isOwn} />
              </SectionBoundary>

              <SectionBoundary label="Value" resetKey={address}>
                <PortfolioChart title="Value" perfKey={`account:${canonicalAddress ?? address}`} netUsd={data.portfolioUsd - debtUsd} series={history.data?.portfolioSeries ?? data.portfolioSeries ?? []} dates={history.data?.portfolioDates ?? data.portfolioDates} balanceHistory={history.data?.balanceHistory ?? data.balanceHistory} loading={history.isLoading || (history.isFetching && !history.data)} valueEvents={valueEvents.data}
                  exHdxSeries={history.data?.portfolioSeriesExHdx ?? data.portfolioSeriesExHdx} exHdxNetUsd={data.portfolioExHdxUsd == null ? undefined : data.portfolioExHdxUsd - debtUsd}
                  refine={historyBlocks ? async (fromSec, toSec) => {
                    const range = blockRangeForWindow(history.data?.portfolioDates ?? data.portfolioDates ?? [], historyBlocks, fromSec, toSec)
                    if (!range) return null
                    const w = await api.addressHistorySeriesWindow(canonicalAddress ?? address, range.fromBlock, range.toBlock)
                    // The refined window carries the ex-HDX curve only when it covers
                    // the same points; useZoomRefine drops a half-refined payload, so
                    // handing over a mismatched pair would lose the zoom entirely.
                    const overlay = w.portfolioSeriesExHdx?.length === w.portfolioSeries.length ? w.portfolioSeriesExHdx : undefined
                    return w.portfolioSeries.length > 1 ? { data: w.portfolioSeries, dates: w.portfolioDates, overlay } : null
                  } : undefined} />
              </SectionBoundary>

              <SectionBoundary label="Volume" resetKey={address}>
                <VolumeSection scope={{ kind: 'account', address: canonicalAddress ?? address }} tradingVolumeUsd={data.tradingVolumeUsd} />
              </SectionBoundary>
              </>)}

              <SectionBoundary label="This tab" resetKey={`${address}:${activeView}`}>
                {activeView === 'balances' && (
                <BalancesTreemap balances={data.balances} balanceHistory={history.data?.balanceHistory ?? data.balanceHistory}
                  refineWindow={(fromBlock, toBlock) => api.addressHistoryWindow(canonicalAddress ?? address, fromBlock, toBlock)} />
                )}

                {activeView === 'orders' && (
                  <WithNow>{now => <OrdersTab scope={{ kind: 'account', address: canonicalAddress ?? address }} activeDcas={data.activeDcas ?? []} openLimitOrders={data.openLimitOrders ?? []}
                    headBlock={headBlock} headTime={stats?.headTime} now={now} blockSec={stats?.avgBlockSec} />}</WithNow>
                )}

                {activeView === 'liquidity' && (
                  <LiquidityTab scope={{ kind: 'account', address: canonicalAddress ?? address }} positions={data.liquidityPositions ?? []} farmRewards={data.farmRewards ?? null} />
                )}

                {activeView === 'borrow' && (
                  <BorrowTab areas={holderBorrowAreas({ address: canonicalAddress ?? address, looper: data.looper && { ...data.looper, contract: { accountId: data.accountId, address: canonicalAddress ?? address, emoji: data.emoji, tag: null } }, markets: mmList, defisimAddress: data.evmAddress ?? explicitEvmBinding ?? data.accountId, rewardsProgram: data.rewardsProgram })} />
                )}

                {activeView === 'strategies' && (
                  <StrategyPositions juicer={juicer} bil={bil} bonds={bonds} />
                )}

                {activeView === 'contract' && data.contract && (
                  <ContractTab address={data.evmAddress ?? data.contract.address} contract={data.contract} />
                )}

                {activeView === 'activity' && <ScopedActivity scope={{ kind: 'account', address: canonicalAddress ?? address }} tab="activity" markFeed={markFeed} />}

                {activeView === 'extrinsics' && <ScopedActivity scope={{ kind: 'account', address: canonicalAddress ?? address }} tab="extrinsics" markFeed={markFeed} />}

                {activeView === 'events' && <ScopedActivity scope={{ kind: 'account', address: canonicalAddress ?? address }} tab="events" markFeed={markFeed} />}

                {activeView === 'governance' && <AccountGovernance address={canonicalAddress ?? address} />}

                {activeView === 'revenue' && <RevenueBreakdownTab scope={{ kind: 'account', address }} />}
                {activeView === 'user-revenue' && <UserRevenueTab scope={{ kind: 'account', address }} />}
              </SectionBoundary>
            </>
          )
        })()}
      {/* The page's own data prefills the form — no /user/me round trip to
          race against, which a cold me query loses by opening blank. */}
      {editMounted && data && <EditProfileDialog open={editOpen} onOpenChange={setEditOpen} account={data} profile={data.profile ?? null} />}
    </div>
    </TagScope>
  )
}

// A viewed account's tag lists: the public ones it's an owner/tagged member
// of (every viewer sees these), plus — on the account's own page — every one of
// the owner's OWN lists including their private ones. `ownLists` is the
// superset for anything the viewer owns, so a list owned by the viewed
// account is deduped against it rather than shown twice.
export function ListsSection({ publicLists, ownLists, isOwn }: {
  publicLists: ListSummaryRef[]
  ownLists: ListSummaryRef[]
  isOwn: boolean
}) {
  const seen = new Set(ownLists.map(l => l.listId))
  const rows = isOwn ? [...ownLists, ...publicLists.filter(l => !seen.has(l.listId))] : publicLists
  if (!rows.length && !isOwn) return null
  return (
    <>
      {/* The section's action sits on its title line, above the box — where the
          page header keeps "Edit profile" — not trailing under the table like a
          "view more" link would. */}
      <div className="sec-title-row">
        <h2 className="sec-title">Lists{rows.length > 0 ? ` · ${rows.length}` : ''}</h2>
        {isOwn && <Link to={paths.lists()} className="ext-link">Manage lists</Link>}
      </div>
      <div className="panel"><table className="tbl">
        <thead><tr><th>List</th><th className="r">Accounts</th></tr></thead>
        <tbody>
          {!rows.length
            ? <EmptyRow cols={2}>Not in any list yet</EmptyRow>
            : rows.map(lib => (
              <tr key={lib.listId} {...rowNav(paths.list(lib.listId))}>
                <td data-label="List">
                  <Link to={paths.list(lib.listId)} className="addr-pill" onClick={e => e.stopPropagation()}>
                    <TagIcon icon="📚" title={lib.name} />
                    <span className="tag">{lib.name}</span>
                  </Link>
                  {lib.visibility === 'private' && <span className="muted" style={{ marginLeft: 8, fontSize: 11 }}>only you can see this</span>}
                </td>
                <td data-label="Accounts" className="r mono">{lib.accountCount}</td>
              </tr>
            ))}
        </tbody>
      </table></div>
    </>
  )
}

// A quiet nudge for a visitor with no session: GET /explorer/address/:address
// /tagged-in (userListService.publicListsTagging) reveals only that a public
// list TAGS this account as a member of one of its tags — never the tag's own
// name or its other members, which stay hidden from a non-owner/non-subscriber
// everywhere else (see listDetailResponse's identical boundary). This is
// deliberately independent of ListsSection above: that section is about
// lists the viewed account itself OWNS and made public, which is a different
// question — an account can own zero public lists while still being tagged
// in someone else's, and that's exactly the case this exists to surface. Logged
// in (owner or not), the affordance disappears — a viewer who already has a
// session either owns the list, already sees the tag through their own
// tag-map, or gets nothing extra from being told "log in" when they're
// already logged in. `session` is passed in (rather than read via
// useSession() here) purely so this stays unit-testable without a real
// session — same DI PublicListsPanel already uses.
export function TaggedInHint({ taggedIn, session }: {
  taggedIn: ListSummaryRef[]
  session: ReturnType<typeof useSession>
}) {
  if (session || !taggedIn.length) return null
  // Deliberately names no list and counts nothing — just that tags exist.
  return (
    <span className="muted lists-login-hint">
      A public list tags this account · <button type="button" className="hint-link" onClick={requestConnect}>sign in to subscribe</button>
    </span>
  )
}

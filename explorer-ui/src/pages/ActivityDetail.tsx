import { Fragment, useEffect } from 'react'
import { useBlockActivity, useEventAt, useExtrinsic, useStats } from '../hooks/useExplorerData'
import { useNow } from '../hooks/useNow'
import { useDocumentTitle } from '../hooks/useDocumentTitle'
import { rowTitle } from '../pageTitles'
import { Link, paths, redirect, ACTIVITY_SLUG_TAB, type ActivitySlug } from '../router'
import { activityLabel, canonicalTarget, subordinateActivityTarget, parseId, SLUG_TYPES, ActivityDesc, bilPositionsLabel, ChainBadge, ConvictionTag, ExternalAccountPill, explorerSiteName, ForeignAddr } from '../components/ActivityTable'
import { JourneyCard, JourneyStepItem } from '../components/JourneyTimeline'
import { onwardNote, vaaUrl } from '../utils/journey'
import { BIL_LABELS, BOND_LABELS, JUICER_LABELS, LIQ_LABELS, MM_LABELS, bondSaleLabel, intentLabel } from '../components/activityColors'
import { bondFamilyUi } from '../bondFamilies'
import { bondDate } from '../components/positions/bondStatus'
import { RevenueRow } from '../components/RevenueRow'
import { bilRequestHref } from '../components/positions/bilStatus'
import { PoolBadge, Usd, Amt, ExactAmt, Crumbs, F, AddrPill, AssetChip, FeeAmount, hasTip, hasGas, StatusBadge, FinalizedBadge, CallPill, MomentLink, SkeletonRows, VoteSideBadge, AwaitingBlockCard, NATIVE_ASSET } from '../components/ui'
import { useAwaitingBlock } from '../hooks/useAwaitingBlock'
import { convictionLabel, voteSideLabel, voteSubjectLabel } from '../utils/voteRows'
import type { ActivityRow } from '../types'

export function ActivityDetailPage({ slug, id }: { slug: ActivitySlug; id: string }) {
  const label = activityLabel(slug)
  const ref = parseId(id)
  const { data: rows, isLoading, isError, failureReason } = useBlockActivity(ref?.height ?? null)
  const row = rows?.find(r =>
    SLUG_TYPES[slug].includes(r.type)
    && (ref!.eventIndex != null ? r.eventIndex === ref!.eventIndex : r.extrinsicIndex === ref!.extrinsicIndex))
  // The same event now classified as another family (a Wormhole Relay payout was a
  // transfer before it was a cross-chain delivery): follow it rather than calling the
  // old link a miss. Event-addressed only — an event names one row, an extrinsic may not.
  const reclassified = rows && !row && ref?.eventIndex != null
    ? rows.find(r => r.eventIndex === ref.eventIndex) ?? null
    : null
  // Two ways this page is early rather than wrong: the block is not in the
  // index at all, or it is served from the pending layer, which decodes trades,
  // transfers, money-market actions and outbound XCM — so a liquidity, staking,
  // vote or OTC link lands on a list that genuinely does not hold its row until
  // the classifier runs at finality. Both wait (and keep asking) instead of
  // asserting there is no such activity. See useAwaitingBlock.
  const awaiting = useAwaitingBlock(ref?.height ?? null, isError || failureReason != null || (rows != null && !row), failureReason)
  const extId = row?.extrinsicIndex != null ? `${row.blockHeight}-${row.extrinsicIndex}` : null
  const { data: ext } = useExtrinsic(extId)
  const { data: stats } = useStats(!!row)
  const now = useNow()

  // An id can name an event that IS activity but is not activity of its OWN: the
  // transfer legs of an OTC fill, a swap or a money-market call are that action's
  // plumbing, and the feed renders only the action. Such an id therefore matches no
  // row, and answering "no transfer found" while titling the page "Transfer" asserts
  // a family the event never belonged to and strands the reader one click from what
  // it is. So resolve the event to its extrinsic and hand over to the activity that
  // owns it. Fetched only on that miss, so the found path costs nothing extra.
  const missedEventId = rows && !row && !reclassified && !awaiting && ref?.eventIndex != null ? `${ref.height}-${ref.eventIndex}` : null
  const { data: missedEvent } = useEventAt(missedEventId)
  const handover = missedEvent ? subordinateActivityTarget(rows ?? [], missedEvent.extrinsicIndex) : null

  // Canonicalize slug and id form once the row is known (replaceState — links
  // survive reclassification, and extrinsic-form ids upgrade to event form).
  useEffect(() => {
    if (!row) return
    const target = canonicalTarget(row, slug, id)
    if (target) redirect(target)
  }, [row, slug, id])
  useEffect(() => {
    if (row || !reclassified) return
    const target = canonicalTarget(reclassified, slug, id)
    if (target) redirect(target)
  }, [row, reclassified, slug, id])

  // Hand a subordinate event over to the activity that owns it.
  useEffect(() => {
    if (row || !handover) return
    redirect(handover)
  }, [row, handover])

  const eventId = row?.eventIndex != null ? `${row.blockHeight}-${row.eventIndex}` : null
  // A bond's primary-sale act is titled as the bond act it is (Bond purchase), not as the
  // OTC venue's (the slug, and so the URL, stays the venue's).
  const bondSale = row?.bondSale ?? null
  const title = (row && bondSaleLabel(row)) ?? label
  const bondPage = bondSale?.family ? `${paths.bonds(bondSale.family)}${bondSale.round != null ? `#round-${bondSale.round}` : ''}` : null
  useDocumentTitle(rowTitle(title === 'Cross-chain' ? 'Cross-chain transfer' : title, id))
  const voteSub = row?.type === 'vote'
    ? [voteSideLabel(row.voteSide), convictionLabel(row.voteConviction),
      row.voteRef ? voteSubjectLabel(row.voteRef, row.voteRefPallet, row.voteRefTitle) : null].filter(Boolean).join(' · ')
    : ''
  return (
    <div className="wrap">
      <div className="page-head">
        <Crumbs items={[{ label: 'Home', to: paths.dashboard() }, slug.startsWith('juicer-') ? { label: 'Juicer', to: paths.juicer() } : slug.startsWith('bil-') ? { label: 'Brazilian Invoice Loans', to: paths.bil() } : bondSale?.family ? { label: bondFamilyUi(bondSale.family)?.title ?? 'Bonds', to: paths.bonds(bondSale.family) } : { label: 'Activity', to: `/activity?tab=${ACTIVITY_SLUG_TAB[slug]}` }, { label: id }]} />
        <h1 className="page-title">{title} <span className="num">{id}</span>
          {row?.type === 'xcm' && <span className="sub">{row.xcmDir === 'in' ? `in from ${row.fromChain ?? '?'}` : row.onward?.chain ? `out to ${row.onward.chain} via ${row.destChain ?? '?'}` : `out to ${row.destChain ?? '?'}`}</span>}
          {row?.type === 'mm' && row.mmMarket && <span className="sub">{row.mmMarket}</span>}
          {row?.type === 'staking' && row.stakingAction && <span className="sub">{row.stakingAction}</span>}
          {row?.type === 'bond' && row.bondAction && <span className="sub">{BOND_LABELS[row.bondAction]}</span>}
          {row?.type === 'intent' && <span className="sub">{intentLabel(row.intentKind, row.intentAction)}</span>}
          {row?.type === 'juicer' && <span className="sub"><Link to={paths.juicer()}>Juicer</Link>{row.juicerRequestId != null && <> · request #{row.juicerRequestId}</>}</span>}
          {row?.type === 'bil' && <span className="sub"><Link to={paths.bil()}>Brazilian Invoice Loans</Link>{row.bilRequestId != null && <> · request #{row.bilRequestId}</>}</span>}
          {row?.type === 'vote' && voteSub && <span className="sub">{voteSub}</span>}
          {row?.type === 'otc' && row.otcOrderId != null && <span className="sub">{bondSale && bondPage ? <><Link to={bondPage}>{bondFamilyUi(bondSale.family ?? '')?.title ?? 'Bonds'}{bondSale.round != null ? ` · round ${bondSale.round}` : ''}</Link> · </> : null}OTC order #{row.otcOrderId}</span>}
        </h1>
      </div>

      {!ref ? <div className="detail-card" style={{ padding: 32, textAlign: 'center', color: 'var(--text-medium)' }}>Invalid activity id</div>
        : awaiting ? <AwaitingBlockCard height={ref.height} />
        : isError ? <div className="detail-card" style={{ padding: 32, textAlign: 'center', color: 'var(--text-medium)' }}>No {label.toLowerCase()} activity found at {id}</div>
        : rows && !row && missedEventId && !missedEvent ? <div className="detail-card"><SkeletonRows /></div>
        : rows && !row && handover ? <div className="detail-card"><SkeletonRows /></div>
        : rows && !row && reclassified ? <div className="detail-card"><SkeletonRows /></div>
        : rows && !row ? (
          <div className="detail-card" style={{ padding: 32, textAlign: 'center', color: 'var(--text-medium)' }}>
            {/* The event may exist and simply not be an activity of its own (a fee leg,
                a reserve, an internal hop). Naming the requested family here would
                claim it was one, so the copy points at what does exist instead. */}
            {missedEvent
              ? <>Event <span className="mono">{id}</span> is not an activity of its own{missedEvent.extrinsicIndex != null ? <> — see <Link to={paths.extrinsic(`${ref!.height}-${missedEvent.extrinsicIndex}`)} className="hash">its extrinsic</Link></> : null}</>
              : <>No {label.toLowerCase()} activity found at {id}</>}
          </div>
        )
        : isLoading || !row ? <div className="detail-card"><SkeletonRows /></div> : (
          <div className="detail-card"><h2 className="sr-only">Details</h2><div className="dl">
            {/* headed: this page states the row's context in its own title and subtitle,
                so the description drops what that already says (see ActivityDesc). */}
            <div className="dt">Activity</div><div className="dd"><ActivityDesc r={row} headed now={now} /></div>
            <div className="dt">Value</div><div className="dd mono"><Usd v={row.valueUsd} />{row.valueUsd == null && <span className="muted" style={{ fontFamily: 'inherit', marginLeft: 6 }}>{unvaluedReason(row)}</span>}</div>
            <RevenueRow revenue={row.revenue} />
            {/* A Wormhole Relay settlement lands in the relay's pool; where the transfer
                went is the account the pool's fast delivery paid, so that leads. */}
            {row.type === 'xcm' && row.fastRelay?.role === 'settlement' && row.fastRelay.recipient && <>
              <div className="dt">Delivered to</div><div className="dd"><AddrPill account={row.fastRelay.recipient} /></div>
            </>}
            {row.who && <><div className="dt">{row.type === 'xcm' && row.fastRelay?.role === 'settlement' ? 'Refilled pool' : 'Account'}</div><div className="dd"><AddrPill account={row.who} /></div></>}
            {/* After the account, as on a delivered arrival: the account the message was
                for reads the same either way, and what went wrong follows it. */}
            {row.type === 'xcm' && row.xcmTrapped && <TrappedRows row={row} />}
            {row.type === 'transfer' && row.to && <><div className="dt">To</div><div className="dd"><AddrPill account={row.to} /></div></>}
            {row.type === 'xcm' && row.xcmDir === 'in' && row.fromTxUrl && <><div className="dt">Origin transaction</div><div className="dd"><a className="ext-link" href={row.fromTxUrl} target="_blank" rel="noopener">{explorerSiteName(row.fromTxUrl)} ↗</a></div></>}
            {row.type === 'xcm' && row.onward?.chain && <>
              <div className="dt">Destination</div><div className="dd"><ChainBadge chain={row.onward.chain} />{row.onward.account && <ExternalAccountPill account={row.onward.account} />}</div>
            </>}
            {row.type === 'xcm' && row.xcmDir !== 'in' && row.destChain && <>
              <div className="dt">{row.onward?.chain ? 'Via' : 'Destination'}</div><div className="dd"><ChainBadge chain={row.destChain} />{row.destAccount && <span style={{ marginLeft: 8 }}><ExternalAccountPill account={row.destAccount} /></span>}{row.onward?.chain && <span className="muted">{onwardNote(row.onward.chain, row.destChain)}</span>}</div>
              {row.onward && <><div className="dt">Sent through</div><div className="dd"><AddrPill account={row.onward.contract} /></div></>}
              {row.fromTxUrl && <><div className="dt">Origin transaction</div><div className="dd"><a className="ext-link" href={row.fromTxUrl} target="_blank" rel="noopener">{explorerSiteName(row.fromTxUrl)} ↗</a></div></>}
            </>}
            {row.type === 'xcm' && row.destTxUrl && <><div className="dt">{row.onward?.chain && row.destChain ? `${row.destChain} transaction` : 'Destination transaction'}</div><div className="dd"><a className="ext-link" href={row.destTxUrl} target="_blank" rel="noopener">{explorerSiteName(row.destTxUrl)} ↗</a></div></>}
            {row.type === 'xcm' && row.messageId && <><div className="dt">Message ID</div><div className="dd mono" style={{ overflowWrap: 'anywhere' }}><MessageId id={row.messageId} /></div></>}
            {row.type === 'xcm' && row.bridge && <><div className="dt">Bridge</div><div className="dd">{row.bridge}</div></>}
            {/* The token on the far side of a Wormhole NTT transfer, as that chain's own
                contract: an arrival from Robinhood left Robinhood's WETH,
                not Ethereum's. */}
            {row.type === 'xcm' && row.remoteToken && <RemoteTokenRow row={row} />}
            {/* A Wormhole Relay transfer is two halves: the pool pays the delivery out of
                inventory, and the NTT transfer mints the gross amount into the pool —
                usually later, though it can land first. Each half names the other, so
                neither reads as the whole story. A delivery with no message id (the
                Moonbeam-era fills) names no NTT transfer, so its settlement is not
                identified rather than pending. */}
            {row.type === 'xcm' && row.fastRelay?.role === 'delivery' && <>
              {row.fastRelay.pool && <><div className="dt">Paid by</div><div className="dd"><AddrPill account={row.fastRelay.pool} /> <span className="muted">fast delivery from the relay's pool</span></div></>}
              <div className="dt">Settlement</div>
              <div className="dd">{row.fastRelay.pair
                ? <><Link to={paths.activityDetail('cross-chain', `${row.fastRelay.pair.blockHeight}-e${row.fastRelay.pair.eventIndex}`)} className="hash mono">{row.fastRelay.pair.blockHeight}-e{row.fastRelay.pair.eventIndex}</Link> <span className="muted">the NTT transfer that settles this delivery with the pool</span></>
                : <span className="muted">{row.messageId ? 'not yet indexed' : 'not identified'}</span>}</div>
            </>}
            {row.type === 'xcm' && row.fastRelay?.role === 'settlement' && row.fastRelay.pair && <>
              <div className="dt">Settles</div>
              <div className="dd"><Link to={paths.activityDetail('cross-chain', `${row.fastRelay.pair.blockHeight}-e${row.fastRelay.pair.eventIndex}`)} className="hash mono">{row.fastRelay.pair.blockHeight}-e{row.fastRelay.pair.eventIndex}</Link> <span className="muted">the fast delivery this settles — the pool paid the recipient there</span></div>
            </>}
            {row.type === 'xcswap' && <SwapRows row={row} />}
            {/* What the send cost beyond its payload. A swap batched in to buy the fee
                asset is not a trade the sender made, so it is not a row of its own: it
                reads here, against the fee it paid for. */}
            {row.type === 'xcm' && row.xcmFees?.map((fee, i) => <Fragment key={i}>
              <div className="dt">{fee.kind === 'relayer' ? 'Relayer fee' : fee.kind === 'gateway' ? 'Gateway fee' : 'Delivery fee'}</div>
              <div className="dd mono xcm-fee">
                <span><ExactAmt raw={fee.amount} dec={fee.asset.decimals} /> <AssetChip asset={fee.asset} />{fee.valueUsd != null && <span className="muted"> · <Usd v={fee.valueUsd} /></span>}</span>
                {fee.kind === 'gateway' && <span className="muted">kept by the contract, on top of the amount sent</span>}
                {fee.settlement === 'destination' && <span className="muted">deducted from the bridged amount at the destination</span>}
                {fee.purchase && <span className="muted">bought with <Amt raw={fee.purchase.amount} dec={fee.purchase.asset.decimals} /> <AssetChip asset={fee.purchase.asset} />{fee.purchase.valueUsd != null && <> · <Usd v={fee.purchase.valueUsd} /></>}</span>}
              </div>
            </Fragment>)}
            {/* Both read the badge's own label maps, so this page cannot name an
                action differently from the row that led here. */}
            {row.type === 'mm' && <><div className="dt">Action</div><div className="dd">{MM_LABELS[row.mmAction ?? ''] ?? row.mmAction ?? '—'}</div></>}
            {row.type === 'mm' && row.mmAction === 'LiquidationCall' && <LiquidationRows row={row} />}
            {row.type === 'liquidity' && <><div className="dt">Action</div><div className="dd">{LIQ_LABELS[row.liqAction ?? ''] ?? LIQ_LABELS.Add}</div></>}
            {/* A concentrated-liquidity act names its pool (a named one leads the Activity
                phrase above, so only an unnamed one gets a row), and the position NFT or
                the vault it went through. */}
            {row.poolAddress && !row.poolName && <><div className="dt">Pool</div><div className="dd"><Link to={paths.v3Pool(row.poolAddress)} className="hash mono">{row.poolAddress.slice(0, 10)}…{row.poolAddress.slice(-6)}</Link> <PoolBadge pool="Uniswap v3" /></div></>}
            {row.v3TokenId && <><div className="dt">Position</div><div className="dd mono">#{row.v3TokenId}</div></>}
            {row.v3Vault && <><div className="dt">Vault</div><div className="dd mono">{row.v3Vault.slice(0, 10)}…{row.v3Vault.slice(-6)} <span className="muted">Gamma vault</span></div></>}
            {row.type === 'staking' && <><div className="dt">Action</div><div className="dd">{row.stakingAction ?? '—'}</div></>}
            {row.type === 'bond' && <>
              <div className="dt">Action</div><div className="dd">{BOND_LABELS[row.bondAction ?? ''] ?? '—'}</div>
              {/* What the bond stands for: the asset it was issued against and redeems
                  for 1:1 at maturity. The issue fee is charged in that asset too, and
                  stays with the Treasury. */}
              {row.bondUnderlying && <><div className="dt">Underlying</div><div className="dd"><AssetChip asset={row.bondUnderlying} /></div></>}
              {row.bondAction === 'Issue' && row.bondFee != null && row.bondUnderlying && <><div className="dt">Issue fee</div><div className="dd mono"><ExactAmt raw={row.bondFee} dec={row.bondUnderlying.decimals} /> <AssetChip asset={row.bondUnderlying} /></div></>}
            </>}
            {row.type === 'juicer' && <>
              <div className="dt">Action</div><div className="dd">{JUICER_LABELS[row.juicerAction ?? ''] ?? 'Juicer'}</div>
              {row.juicerVault && <><div className="dt">Vault</div><div className="dd"><AddrPill account={row.juicerVault} />{row.juicerShareAsset && <> <AssetChip asset={row.juicerShareAsset} /></>}</div></>}
              {row.juicerRequestId != null && <><div className="dt">Request</div><div className="dd mono"><Link to={`${paths.juicer()}#juicer-request-${row.juicerRequestId}`}>#{row.juicerRequestId}</Link> <span className="muted">· its state on the Juicer page</span></div></>}
              {row.juicerEligibleAt && <><div className="dt">Unwind from</div><div className="dd">{F.datetime(row.juicerEligibleAt)} <span className="muted">· the cooldown's end; requests cannot be cancelled</span></div></>}
              {row.juicerLtvBefore != null && row.juicerLtvAfter != null && <><div className="dt">Main LTV</div><div className="dd mono">{(row.juicerLtvBefore / 100).toFixed(2)}% → {(row.juicerLtvAfter / 100).toFixed(2)}%</div></>}
              {row.juicerFee != null && row.asset && <><div className="dt">Protocol share</div><div className="dd mono"><ExactAmt raw={row.juicerFee} dec={row.asset.decimals} /> <AssetChip asset={row.asset} /></div></>}
            </>}
            {row.type === 'bil' && <>
              <div className="dt">Action</div><div className="dd">{row.bilAction === 'Settle' && row.bilPartial ? 'Redemption partly settled' : BIL_LABELS[row.bilAction ?? ''] ?? 'BIL'}</div>
              {row.bilShareAsset && row.bilShares != null && <><div className="dt">{({ Deposit: 'Minted', Redeem: 'Queued', Cancel: 'Returned', Settle: 'Rate-locked', Claim: 'Burned' } as Record<string, string>)[row.bilAction ?? ''] ?? 'uBIL'}</div><div className="dd mono"><ExactAmt raw={row.bilShares} dec={row.bilShareAsset.decimals} /> <AssetChip asset={row.bilShareAsset} /></div></>}
              {row.bilAction === 'Deposit' && row.bilShares != null && row.amount != null && BigInt(row.bilShares) > 0n && <><div className="dt">Exchange rate</div><div className="dd mono">{(Number(BigInt(row.amount) * 10n ** 9n / BigInt(row.bilShares)) / 1e9).toFixed(6)} <span className="muted">HOLLAR per BIL — the vault's NAV when it minted</span></div></>}
              {row.bilAction === 'Settle' && row.bilShares != null && row.amount != null && BigInt(row.bilShares) > 0n && <><div className="dt">Exchange rate</div><div className="dd mono">{(Number(BigInt(row.amount) * 10n ** 9n / BigInt(row.bilShares)) / 1e9).toFixed(6)} <span className="muted">HOLLAR per uBIL — fixed for the settled part</span></div></>}
              {row.bilRequestId != null && <><div className="dt">Request</div><div className="dd mono"><Link to={bilRequestHref(row.bilRequestId)}>#{row.bilRequestId}</Link> <span className="muted">· its state on the BIL page</span></div></>}
              {/* A settlement names the request's controller, but the vault's keeper signs
                  it: say who did, so the row is not read as the controller's own act. */}
              {row.bilAction === 'Settle' && ext?.signer && row.who && ext.signer.accountId !== row.who.accountId && <><div className="dt">Signed by</div><div className="dd"><AddrPill account={ext.signer} /> <span className="muted">· settled for the controller</span></div></>}
              {(() => {
                const pos = bilPositionsLabel(row)
                return pos && <><div className="dt">{pos.count > 1 ? `Decentral positions (${pos.count})` : 'Decentral position'}</div><div className="dd mono">{pos.label}</div></>
              })()}
            </>}
            {row.type === 'vote' && <>
              {/* The subtitle carries these too, but a subtitle is scenery: a reader
                  looking for how hard somebody voted looks down the labelled rows, the
                  way they would for any other fact on the page. Conviction especially,
                  since it is what turns an amount into voting power. */}
              <div className="dt">Vote</div>
              <div className="dd"><VoteSideBadge side={row.voteSide} /><ConvictionTag conviction={row.voteConviction} /></div>
              {row.voteRef && row.voteRefPallet && <>
                <div className="dt">Referendum</div>
                <div className="dd"><Link to={paths.referendum(row.voteRefPallet, row.voteRef)} className="ref-link">Open referendum #{row.voteRef}</Link></div>
              </>}
              {/* A collective (Council / Technical Committee) vote has no referendum
                  page to open: it names a proposal hash, and which committee cast it
                  is the fact that page would have carried. */}
              {row.voteRef && !row.voteRefPallet && <>
                <div className="dt">Motion</div>
                <div className="dd"><span className="mono">{row.voteRef}</span>{row.votePallet && <span className="muted"> · {row.votePallet}</span>}</div>
              </>}
            </>}
            {row.type === 'otc' && <>
              <div className="dt">Order ID</div><div className="dd mono">#{row.otcOrderId}</div>
              <div className="dt">Action</div><div className="dd">{row.otcAction ?? '—'}</div>
              {/* A bond's primary sale: the bond, its round on the family page, and what a fill locked in. */}
              {bondSale && (() => {
                const bond = row.otcAction === 'Fill' ? row.assetOut : row.assetIn
                return <>
                  <div className="dt">Bond sale</div>
                  <div className="dd">{bondSaleLabel(row)}{bond && <> · <AssetChip asset={bond} /></>}{bondPage && <> · <Link to={bondPage}>{bondSale.round != null ? `round ${bondSale.round}` : 'the bond'} on its page</Link></>} <span className="muted">· the issuer's own offer, placed by governance</span></div>
                  {row.otcAction === 'Fill' && bondSale.price != null && <>
                    <div className="dt">Locked in</div>
                    <div className="dd mono">{bondSale.price.toFixed(4)} {bondSale.kind === 'rollover' ? 'old bonds' : row.assetIn?.symbol ?? ''} per bond · {bondSale.returnPct != null ? `${bondSale.returnPct.toFixed(4)}% to maturity` : '—'}{bondSale.aprPct != null && <> · {bondSale.aprPct.toFixed(2)}% APR</>} <span className="muted" style={{ fontFamily: 'inherit' }}>· net of the fee, held to {bondSale.maturityAt ? bondDate(bondSale.maturityAt) : 'maturity'}</span></div>
                  </>}
                </>
              })()}
              {/* The Account row above is the taker who called the fill; this is
                  the account whose order it consumed. */}
              {row.otcAction === 'Fill' && row.to && <><div className="dt">Maker</div><div className="dd"><AddrPill account={row.to} /></div></>}
              {row.otcAction === 'Place' && <><div className="dt">Partially fillable</div><div className="dd">{row.otcPartiallyFillable ? 'Yes' : 'No'}</div></>}
              {row.otcAction === 'Fill' && <><div className="dt">Partial fill</div><div className="dd">{row.otcPartial ? 'Yes' : 'No'}</div></>}
              {row.otcAction === 'Fill' && row.otcFee != null && row.assetOut && <><div className="dt">Fee</div><div className="dd mono"><ExactAmt raw={row.otcFee} dec={row.assetOut.decimals} /> <AssetChip asset={row.assetOut} /></div></>}
            </>}
            {row.type === 'intent' && <>
              {/* The order is what this event belongs to; its page lists every event of
                  its life. The short #seq is its handle, the full u128 its identity. The
                  Activity row above already states the limit or the legs, so the rest
                  here is the order's terms as labelled rows. */}
              {row.intentId != null && <><div className="dt">Order</div><div className="dd mono"><Link to={paths.intent(row.intentId)} className="hash">#{row.intentSeq ?? row.intentId}</Link>{row.intentSeq != null && <span className="muted"> · {row.intentId}</span>}</div></>}
              <div className="dt">Kind</div><div className="dd">{intentLabel(row.intentKind, undefined)}</div>
              <div className="dt">Action</div><div className="dd">{intentLabel(row.intentKind, row.intentAction)}</div>
              {row.intentAction === 'Place' && <><div className="dt">Partial fills</div><div className="dd">{row.intentPartial ? 'Allowed' : 'Not allowed'}</div></>}
              {row.intentDeadline && <><div className="dt">Deadline</div><div className="dd mono">{F.datetime(row.intentDeadline)}</div></>}
              {row.intentForward && <><div className="dt">Forward contract</div><div className="dd mono" style={{ overflowWrap: 'anywhere' }}>{row.intentForward}</div></>}
              {row.intentRemainingBudget != null && row.assetIn && <><div className="dt">Remaining budget</div><div className="dd mono"><ExactAmt raw={row.intentRemainingBudget} dec={row.assetIn.decimals} /> <AssetChip asset={row.assetIn} /></div></>}
              {row.intentMigratedFrom != null && <><div className="dt">Migrated from</div><div className="dd mono"><Link to={paths.dcaSchedule(row.intentMigratedFrom)} className="hash">DCA schedule #{row.intentMigratedFrom}</Link></div></>}
            </>}
            {row.dca && row.dcaStatus === 'failed' && <><div className="dt">Result</div><div className="dd"><StatusBadge ok={false} /></div></>}
            <div className="dt">When</div><div className="dd mono"><MomentLink at={row} now={now} /> <FinalizedBadge finalized={row.blockHeight <= (stats?.finalizedBlock ?? -1)} /></div>
            {extId && <><div className="dt">Extrinsic</div><div className="dd mono"><Link to={paths.extrinsic(extId)} className="hash">{extId}</Link></div></>}
            {eventId && <><div className="dt">Event</div><div className="dd mono"><Link to={paths.event(eventId)} className="hash">{eventId}</Link></div></>}
            {ext && <>
              <div className="dt">Call</div><div className="dd"><CallPill name={ext.callName} /></div>
              <div className="dt">Result</div><div className="dd"><StatusBadge ok={ext.success} /></div>
              {(ext.fee || ext.feePayment) && <><div className="dt">Fee</div><div className="dd mono"><FeeAmount payment={ext.feePayment} hdxRaw={ext.fee} /></div></>}
              {hasTip(ext.feePayment, ext.tip) && <><div className="dt">Tip</div><div className="dd mono"><FeeAmount payment={ext.feePayment} hdxRaw={ext.tip} part="tip" /></div></>}
              {hasGas(ext.feePayment) && <><div className="dt">EVM gas</div><div className="dd mono"><FeeAmount payment={ext.feePayment} part="gas" /></div></>}
            </>}
          </div></div>
        )}
      {row?.journey && <JourneyCard id={row.journey.id} now={now} after={row.type === 'xcswap' ? <PayoutStep row={row} /> : undefined} />}
    </div>
  )
}

// A Wormhole message id is its VAA's, so it opens Wormholescan's page of it.
function MessageId({ id }: { id: string }) {
  const url = vaaUrl(id)
  return url ? <><span>{id}</span> <a className="ext-link" href={url} target="_blank" rel="noopener">Wormholescan ↗</a></> : <>{id}</>
}

const deliveredAmount = (row: ActivityRow) => row.xcswapDestAmount != null && row.xcswapDestDecimals != null
  ? <span className="mono"><ExactAmt raw={row.xcswapDestAmount} dec={row.xcswapDestDecimals} /> {row.xcswapDestSymbol}</span>
  : row.xcswapPayout && row.xcswapDestDecimals != null
    ? <><span className="mono"><ExactAmt raw={row.xcswapPayout.amount} dec={row.xcswapDestDecimals} /> {row.xcswapDestSymbol}</span> <span className="muted">one payout for {F.int(row.xcswapPayout.orders)} orders of this trade</span></>
    : null

const SWAP_STATUS: Record<string, { label: string; tone: 'ok' | 'fail' | 'pending'; note?: string }> = {
  SUCCESS: { label: 'Delivered', tone: 'ok' },
  REFUNDED: { label: 'Refunded', tone: 'fail' },
  FAILED: { label: 'Failed', tone: 'fail' },
}
function SwapRows({ row }: { row: ActivityRow }) {
  const status = SWAP_STATUS[row.xcswapStatus ?? ''] ?? { label: 'Awaiting delivery', tone: 'pending' as const }
  const chain = row.xcswapDestChainName ?? row.xcswapDestChain
  const amount = deliveredAmount(row)
  return <>
    <div className="dt">Status</div><div className="dd"><span className={`badge ${status.tone}`}>{status.label}</span>{row.xcswapRefundReason && <span className="muted">{row.xcswapRefundReason}</span>}</div>
    {amount && <><div className="dt">Delivered</div><div className="dd">{amount}{row.xcswapDestAmountUsd != null && <span className="muted mono"><Usd v={row.xcswapDestAmountUsd} /></span>}</div></>}
    {row.xcswapRecipient && <><div className="dt">Recipient</div><div className="dd">{chain && <ChainBadge chain={chain} />}<span className="mono" title={row.xcswapRecipient}><ForeignAddr address={row.xcswapRecipient} /></span>{row.xcswapRecipientUrl && <a className="ext-link" href={row.xcswapRecipientUrl} target="_blank" rel="noopener">{explorerSiteName(row.xcswapRecipientUrl)} ↗</a>}</div></>}
    {row.xcswapDestTxUrl && <><div className="dt">Destination transaction</div><div className="dd"><a className="ext-link" href={row.xcswapDestTxUrl} target="_blank" rel="noopener">{explorerSiteName(row.xcswapDestTxUrl)} ↗</a></div></>}
    {row.xcswapEthOut && <><div className="dt">Bridged as</div><div className="dd mono"><ExactAmt raw={row.xcswapEthOut} dec={18} /> WETH <span className="muted">over Wormhole, for the solvers to swap</span></div></>}
    {row.intentId && <><div className="dt">Order</div><div className="dd mono"><Link to={paths.intent(row.intentId)} className="hash">#{row.intentSeq ?? row.intentId}</Link> <span className="muted">the intent that sold the asset on Hydration</span></div></>}
    {row.xcswapTerms && <><div className="dt">Deadline</div><div className="dd mono">{F.datetime(row.xcswapTerms.deadline)} <span className="muted">refunded after that if nobody delivers</span></div></>}
    {row.messageId && <><div className="dt">Message ID</div><div className="dd mono" style={{ overflowWrap: 'anywhere' }}><MessageId id={row.messageId} /></div></>}
  </>
}

// What follows the bridge on a cross-chain swap: a solver pays the asset out where it lives.
function PayoutStep({ row }: { row: ActivityRow }) {
  const chain = row.xcswapDestChainName ?? row.xcswapDestChain ?? 'the destination'
  const paid = row.xcswapStatus === 'SUCCESS'
  const ended = row.xcswapStatus === 'REFUNDED' || row.xcswapStatus === 'FAILED'
  return (
    <JourneyStepItem state={paid ? 'done' : ended ? 'fail' : 'next'}
      title={paid ? <>Paid out on <ChainBadge chain={chain} /></> : ended ? <>{row.xcswapStatus === 'REFUNDED' ? 'Refunded instead of paid out on' : 'Payout failed on'} <ChainBadge chain={chain} /></> : <>To be paid out on <ChainBadge chain={chain} /></>}>
      {paid && deliveredAmount(row)}
      {row.xcswapDestTxUrl && <a className="ext-link" href={row.xcswapDestTxUrl} target="_blank" rel="noopener">{explorerSiteName(row.xcswapDestTxUrl)} ↗</a>}
    </JourneyStepItem>
  )
}

// A failed arrival: what it was carrying, why it stopped (when the fee asset says so),
// and who can get it back. The trap is keyed by the message's ORIGIN, so only the
// sending chain can claim — the beneficiary here cannot.
function TrappedRows({ row }: { row: ActivityRow }) {
  const t = row.xcmTrapped!
  const from = row.fromChain ?? 'the sending chain'
  return <>
    <div className="dt">Status</div>
    <div className="dd"><span className="badge fail">Trapped</span> <span className="muted">The message failed on Hydration. Nothing was credited; its assets sit in Hydration's XCM asset trap.</span></div>
    <div className="dt">Trapped assets</div>
    <div className="dd mono xcm-fee">{t.assets.map((a, i) => <span key={i}>
      {a.asset ? <><ExactAmt raw={a.amount} dec={a.asset.decimals} /> <AssetChip asset={a.asset} /></> : <>{a.amount} <span className="muted">unregistered asset</span></>}
      {a.valueUsd != null && <span className="muted"> · <Usd v={a.valueUsd} /></span>}
    </span>)}</div>
    {t.feeAsset && <>
      <div className="dt">Fee asset</div>
      <div className="dd"><AssetChip asset={t.feeAsset} />{t.feeAssetAccepted === false
        ? <span className="muted"> not accepted for fees on Hydration at the time — execution stopped where the message tried to buy it</span>
        : t.feeAssetAccepted === true ? <span className="muted"> accepted for fees — the message failed for another reason</span> : null}</div>
    </>}
    <div className="dt">Recovery</div>
    <div className="dd muted">Only {from} can claim it, with an XCM program sent from its own origin (ClaimAsset), paying Hydration's fee in an accepted asset.</div>
  </>
}

// A liquidation's other side: the debt repaid (and its value at the time), who repaid
// it, and for a GIGAHDX liquidation the HDX the seized stake was unwrapped into.
export function LiquidationRows({ row }: { row: ActivityRow }) {
  return <>
    {row.mmDebtAsset && row.mmDebtAmount != null && <>
      <div className="dt">Debt repaid</div>
      <div className="dd mono"><ExactAmt raw={row.mmDebtAmount} dec={row.mmDebtAsset.decimals} /> <AssetChip asset={row.mmDebtAsset} />{row.mmDebtValueUsd != null && <span className="muted"> · <Usd v={row.mmDebtValueUsd} /></span>}</div>
    </>}
    {row.mmLiquidator && <>
      <div className="dt">Liquidator</div>
      <div className="dd"><AddrPill account={row.mmLiquidator} /></div>
    </>}
    {row.mmHdxSeized != null && <>
      <div className="dt">HDX seized</div>
      <div className="dd mono"><ExactAmt raw={row.mmHdxSeized} dec={NATIVE_ASSET.decimals} /> <AssetChip asset={NATIVE_ASSET} /></div>
    </>}
  </>
}

// The token on the far side of a Wormhole NTT transfer, as that chain's own
// contract: an arrival from Robinhood left Robinhood's WETH, not
// Ethereum's. Read from the backing monitor's peer map, so it names the token
// the bridge actually moved rather than the asset's registry origin.
export function RemoteTokenRow({ row }: { row: Pick<ActivityRow, 'xcmDir' | 'remoteToken'> }) {
  const t = row.remoteToken
  if (!t) return null
  return <>
    <div className="dt">{row.xcmDir === 'in' ? 'Source token' : 'Destination token'}</div>
    <div className="dd">
      <ChainBadge chain={t.chainName} />{' '}
      <span>{t.symbol ?? 'token'}</span>
      {t.name && t.name !== t.symbol && <span className="muted"> · {t.name}</span>}{' '}
      {t.explorerUrl
        ? <a className="ext-link mono" href={t.explorerUrl} target="_blank" rel="noopener" title={t.address}>{F.shortAddr(t.address)} ↗</a>
        : <span className="mono muted" title={t.address}>{F.shortAddr(t.address)}</span>}
      {t.role && <span className="muted"> · {t.role === 'lockbox' ? 'the original token' : 'a bridged copy'}</span>}
    </div>
  </>
}


// Why a row states no value, in words. A Juicer share (jETH) is valued at its vault
// collateral's price, so it is unpriced exactly when that collateral was.
function unvaluedReason(row: ActivityRow): string {
  if (row.type === 'juicer' && row.asset?.assetId === row.juicerShareAsset?.assetId) return `no price at the time it happened — ${row.juicerShareAsset?.symbol ?? 'the share'} is valued at its vault collateral's price, which had none at that block`
  return 'no price at the time it happened'
}

import { useEffect } from 'react'
import type { ReactNode } from 'react'
import { useTrade } from '../hooks/useExplorerData'
import { useNow } from '../hooks/useNow'
import { useDocumentTitle } from '../hooks/useDocumentTitle'
import { rowTitle } from '../pageTitles'
import { Link, paths, redirect } from '../router'
import { Crumbs, Usd, ExactAmt, CopyValue, AddrPill, AssetChip, FeeAmount, hasTip, hasGas, StatusBadge, FinalizedBadge, MomentLink, PoolBadge, poolHref, SkeletonRows, AwaitingBlockCard } from '../components/ui'
import { blockOf } from '../utils/activityIds'
import { useAwaitingBlock } from '../hooks/useAwaitingBlock'
import type { TradeHop } from '../types'
import { RevenueRow } from '../components/RevenueRow'
import { bondSaleLabel, intentLabel } from '../components/activityColors'
import { bondFamilyUi } from '../bondFamilies'
import { bondDate } from '../components/positions/bondStatus'

// Route flow: in-asset →(pool)→ … →(pool)→ out-asset. Amount labels come from
// the hop events; eventless Aave 1:1 wraps infer values from adjacent hops.
function RouteFlow({ hops }: { hops: TradeHop[] }) {
  if (!hops.length) return null
  return (
    <div className="trade-route">
      <AssetChip asset={hops[0].assetIn} />
      {hops.map((h, i) => (
        <span className="trade-hop" key={i}>
          <span className="hop-arrow">
            {/* A concentrated-liquidity hop names its pool contract, so the venue links to the pool page. */}
            {h.poolAddress
              ? <Link to={paths.v3Pool(h.poolAddress)} className="hop-pool">{h.pool}</Link>
              : <span className="hop-pool">{h.pool}{h.poolId != null ? ` #${h.poolId}` : ''}</span>}
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="2" y1="12" x2="20" y2="12" /><polyline points="14 6 20 12 14 18" /></svg>
          </span>
          <AssetChip asset={h.assetOut} />
        </span>
      ))}
    </div>
  )
}

type DisplayHop = TradeHop & { displayAmountIn: string | null; displayAmountOut: string | null }

function isAaveHop(h: TradeHop): boolean {
  return h.pool.toLowerCase() === 'aave'
}

function convertRawAmount(raw: string | null, fromDecimals: number, toDecimals: number): string | null {
  if (!raw) return null
  if (fromDecimals === toDecimals) return raw
  if (!/^\d+$/.test(raw)) return null
  const delta = Math.abs(toDecimals - fromDecimals)
  const scale = 10n ** BigInt(delta)
  const n = BigInt(raw)
  return fromDecimals < toDecimals ? String(n * scale) : String(n / scale)
}

function displayRoute(hops: TradeHop[], totalAmountIn: string, totalAmountOut: string): DisplayHop[] {
  let currentAmount: string | null = totalAmountIn
  let currentDecimals = hops[0]?.assetIn.decimals ?? 0

  return hops.map((h, i) => {
    const canInfer = isAaveHop(h)
    let displayAmountIn = h.amountIn
    let displayAmountOut = h.amountOut

    if (!displayAmountIn && canInfer) displayAmountIn = convertRawAmount(currentAmount, currentDecimals, h.assetIn.decimals)
    if (!displayAmountOut && canInfer && displayAmountIn) displayAmountOut = convertRawAmount(displayAmountIn, h.assetIn.decimals, h.assetOut.decimals)
    if (!displayAmountOut && canInfer && i === hops.length - 1) displayAmountOut = totalAmountOut
    if (!displayAmountIn && canInfer && displayAmountOut) displayAmountIn = convertRawAmount(displayAmountOut, h.assetOut.decimals, h.assetIn.decimals)

    currentAmount = displayAmountOut ?? h.amountOut
    currentDecimals = h.assetOut.decimals
    return { ...h, displayAmountIn, displayAmountOut }
  })
}

function RouteAmount({ asset, amount }: { asset: TradeHop['assetIn']; amount: string | null }) {
  return amount
    ? <AssetValue asset={asset}><ExactAmt raw={amount} dec={asset.decimals} /></AssetValue>
    : <span className="muted mono">—</span>
}

function AssetValue({ asset, children }: { asset: TradeHop['assetIn']; children: ReactNode }) {
  return <span className="trade-leg"><AssetChip asset={asset} /> <span className="mono">{children}</span></span>
}

function AssetAmount({ asset, amount }: { asset: TradeHop['assetIn']; amount: string | null | undefined }) {
  return amount ? <AssetValue asset={asset}><ExactAmt raw={amount} dec={asset.decimals} /></AssetValue> : <span className="muted mono">—</span>
}

export function TradeDetailPage({ id, slug = 'swap' }: { id: string; slug?: 'swap' | 'dca' }) {
  const { data, isLoading, isError, failureReason } = useTrade(id)
  // Opened before its block was indexed: the finalized index trails the chain,
  // so the page says it is waiting (and keeps asking) rather than claiming
  // there is no such trade. See useAwaitingBlock.
  const awaiting = useAwaitingBlock(blockOf(id), isError || failureReason != null, failureReason)
  const now = useNow()
  // A bond's LBP purchase or sell back is titled as the bond act it is (the URL stays /swap).
  const bondSale = data?.bondSale ?? null
  const label = (data && bondSaleLabel(data)) ?? (slug === 'dca' ? 'DCA' : 'Swap')
  const bondPage = bondSale?.family ? `${paths.bonds(bondSale.family)}${bondSale.round != null ? `#round-${bondSale.round}` : ''}` : null
  // Until the trade is known the title stays as the page arrived (the server names a
  // bond purchase as one), rather than guessing "Swap".
  useDocumentTitle(data ? rowTitle(label, id) : null)
  // Canonicalize /swap ↔ /dca once the data says which it is.
  useEffect(() => {
    if (!data) return
    const canonical = data.dca ? 'dca' : 'swap'
    if (canonical !== slug) redirect(paths.activityDetail(canonical, id))
  }, [data, slug, id])

  return (
    <div className="wrap">
      <div className="page-head">
        <Crumbs items={[{ label: 'Home', to: paths.dashboard() }, bondSale?.family ? { label: bondFamilyUi(bondSale.family)?.title ?? 'Bonds', to: paths.bonds(bondSale.family) } : { label: 'Activity', to: '/activity?tab=trade' }, { label: id }]} />
        <h1 className="page-title">{label} <span className="num">{id}</span>{data && (bondSale && bondPage
          // A bond's LBP purchase is named by its round, not by the route it took.
          ? <span className="sub"><Link to={bondPage}>{bondFamilyUi(bondSale.family ?? '')?.title ?? 'Bonds'}{bondSale.round != null ? ` · round ${bondSale.round}` : ''}</Link> · LBP sale</span>
          : <span className="sub">{data.direction.toLowerCase()} via {data.poolAddress ? <Link to={paths.v3Pool(data.poolAddress)} className="hash">{data.venue}</Link> : data.venue}</span>)}</h1>
      </div>

      {awaiting ? <AwaitingBlockCard height={blockOf(id)} />
        : isError ? <div className="detail-card" style={{ padding: 32, textAlign: 'center', color: 'var(--text-medium)' }}>No trade found in this extrinsic</div>
        : isLoading || !data ? <div className="detail-card"><SkeletonRows /></div> : (() => {
          const extId = data.extrinsicIndex != null ? `${data.blockHeight}-${data.extrinsicIndex}` : null
          const eventId = data.eventIndex != null ? `${data.blockHeight}-${data.eventIndex}` : null
          const visibleLimit = data.limit && Number(data.limit.amount) > 0 ? data.limit : null
          const hasRoute = data.route.length > 0
          const route = displayRoute(data.route, data.amountIn, data.amountOut)
          const hasRouteTable = route.some(h => h.displayAmountIn || h.displayAmountOut || h.fee)
          return (
            <>
              <div className="detail-card"><div className="dl">
                <div className="dt">{bondSale ? (bondSale.side === 'sell' ? 'Sold back' : 'Purchase') : 'Swap'}</div>
                <div className="dd">
                  <span className="asset-flow">
                    <AssetAmount asset={data.assetIn} amount={data.amountIn} />
                    {' → '}
                    <AssetAmount asset={data.assetOut} amount={data.amountOut} />
                  </span>
                </div>
                <div className="dt">Value</div><div className="dd mono"><Usd v={data.valueUsd} /></div>
                <RevenueRow revenue={data.revenue} />
                {data.executionPrice != null && <>
                  <div className="dt">Execution price</div>
                  <div className="dd">
                    <span className="asset-flow">
                      <AssetValue asset={data.assetIn}>1</AssetValue>
                      {' = '}
                      <AssetValue asset={data.assetOut}>
                        {/* A derived ratio, so the widened form is every digit
                            the division produced — not a raw integer scaled by
                            decimals, which is what ExactAmt widens. */}
                        <CopyValue full={String(data.executionPrice)} plain={String(data.executionPrice)}>
                          {data.executionPrice.toLocaleString('en-US', { maximumSignificantDigits: 6 })}
                        </CopyValue>
                      </AssetValue>
                    </span>
                  </div>
                </>}
                {/* A bond's LBP sale: the bond, its round on the family page, and what a purchase locked in. */}
                {bondSale && <>
                  {bondSale.price != null && <>
                    <div className="dt">{bondSale.side === 'sell' ? 'Sold back at' : 'Locked in'}</div>
                    <div className="dd mono">{bondSale.price.toFixed(4)} {bondSale.faceAsset?.symbol ?? ''} per bond{bondSale.paymentPrice != null && bondSale.paymentAsset ? <> ({bondSale.paymentPrice.toPrecision(4)} {bondSale.paymentAsset.symbol}{bondSale.side === 'sell' ? ' received' : ' paid, fee included'})</> : null}{bondSale.side !== 'sell' && <> · {bondSale.returnPct != null ? `${bondSale.returnPct.toFixed(2)}% in ${bondSale.faceAsset?.symbol ?? 'face'} to maturity` : '—'}{bondSale.aprPct != null && <> · {bondSale.aprPct.toFixed(2)}% APR</>}</>} <span className="muted" style={{ fontFamily: 'inherit' }}>at this trade’s own {bondSale.paymentAsset?.symbol ?? ''} and {bondSale.faceAsset?.symbol ?? ''} prices{bondSale.side !== 'sell' ? `, held to ${bondSale.maturityAt ? bondDate(bondSale.maturityAt) : 'maturity'}` : ''}</span></div>
                  </>}
                </>}
                {data.who && <><div className="dt">Trader</div><div className="dd"><AddrPill account={data.who} /></div></>}
                {/* The ICE pot's trade inside a solution is how an order was filled: say whose. */}
                {data.iceIntents && data.iceIntents.length > 0 && <>
                  <div className="dt">ICE settlement for</div>
                  <div className="dd">
                    {data.iceIntents.map(i => (
                      <span key={i.intentId} className="asset-flow" data-testid="ice-intent">
                        <Link to={paths.intent(i.intentId)}>{intentLabel(i.intentKind ?? undefined, undefined)} <span className="num">#{i.intentSeq}</span></Link>
                        {i.owner && <> · <AddrPill account={i.owner} /></>}
                      </span>
                    ))}
                  </div>
                </>}
                <div className="dt">When</div><div className="dd mono"><MomentLink at={data} now={now} /></div>
                <div className="dt">Result</div>
                <div className="dd">
                  <StatusBadge ok={data.success} />
                  {/* Served from the pending layer: the trade is real, its block
                      can still reorganize, and the fee and per-hop amounts
                      arrive with finality (the query keeps refetching until
                      then). Absent `finalized` means the finalized row. */}
                  {data.finalized === false && <FinalizedBadge finalized={false} />}
                </div>
                {extId && <><div className="dt">Extrinsic</div><div className="dd mono"><Link to={paths.extrinsic(extId)} className="hash">{extId}</Link></div></>}
                {!extId && eventId && <><div className="dt">Event</div><div className="dd mono"><Link to={paths.event(eventId)} className="hash">{eventId}</Link></div></>}
                {(data.extrinsicFee || data.feePayment) && <><div className="dt">Fee</div><div className="dd"><FeeAmount payment={data.feePayment} hdxRaw={data.extrinsicFee} /></div></>}
                {hasTip(data.feePayment, data.extrinsicTip) && <><div className="dt">Tip</div><div className="dd"><FeeAmount payment={data.feePayment} hdxRaw={data.extrinsicTip} part="tip" /></div></>}
                {hasGas(data.feePayment) && <><div className="dt">EVM gas</div><div className="dd"><FeeAmount payment={data.feePayment} part="gas" /></div></>}
              </div></div>

              {hasRoute && <>
                <div className="sec-title">Route · {data.route.length} hop{data.route.length === 1 ? '' : 's'}</div>
                <div className="panel" style={{ padding: '16px 18px' }}>
                  <RouteFlow hops={data.route} />
                  {hasRouteTable && (
                    <table className="tbl" style={{ marginTop: 12 }}>
                      <thead><tr><th>Pool</th><th>In</th><th className="r">Out</th><th className="r">Pool fee</th></tr></thead>
                      <tbody>
                        {route.map((h, i) => (
                          <tr key={i}>
                            <td data-label="Pool"><PoolBadge pool={h.pool} poolId={h.poolId} to={poolHref(h.pool, h.poolId, h.poolAddress)} /></td>
                            <td data-label="In"><RouteAmount asset={h.assetIn} amount={h.displayAmountIn} /></td>
                            <td data-label="Out" className="r"><RouteAmount asset={h.assetOut} amount={h.displayAmountOut} /></td>
                            <td data-label="Pool fee" className="r">{h.fee ? <AssetAmount asset={h.fee.asset} amount={h.fee.amount} /> : <span className="muted mono">—</span>}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </>}

              {visibleLimit && <>
                <div className="sec-title">Execution</div>
                <div className="detail-card"><div className="dl">
                  <div className="dt">{visibleLimit.kind === 'minReceived' ? 'Min received (limit)' : 'Max paid (limit)'}</div>
                  <div className="dd"><AssetAmount asset={visibleLimit.asset} amount={visibleLimit.amount} /></div>
                  <div className="dt">{visibleLimit.kind === 'minReceived' ? 'Received' : 'Paid'}</div>
                  <div className="dd">
                    {visibleLimit.kind === 'minReceived'
                      ? <AssetAmount asset={data.assetOut} amount={data.amountOut} />
                      : <AssetAmount asset={data.assetIn} amount={data.amountIn} />}
                    {visibleLimit.marginPct != null && (
                      <span className="badge" style={{ marginLeft: 8, background: 'var(--green-soft)', color: 'var(--green-text)' }} title={visibleLimit.kind === 'minReceived' ? 'Executed above the slippage floor by this margin' : 'Executed under the slippage ceiling by this margin'}>
                        {visibleLimit.kind === 'minReceived' ? '+' : '−'}{Math.abs(visibleLimit.marginPct).toFixed(2)}% vs limit
                      </span>
                    )}
                  </div>
                </div></div>
              </>}
            </>
          )
        })()}
    </div>
  )
}

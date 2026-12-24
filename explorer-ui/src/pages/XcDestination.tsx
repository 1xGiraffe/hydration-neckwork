import { useXcDestination } from '../hooks/useExplorerData'
import { useNow } from '../hooks/useNow'
import { useDocumentTitle } from '../hooks/useDocumentTitle'
import { xcDestinationTitle } from '../pageTitles'
import { paths } from '../router'
import { ApiError } from '../api/explorer'
import { Crumbs, Usd, Amt, F, AssetIcon, AssetDetailSkeleton, Dash, rowNav, EmptyRow, LoadError } from '../components/ui'
import { ActivityTable } from '../components/ActivityTable'

// A cross-chain swap's destination: an asset that lives on NEAR or Zcash and is
// delivered there by swaps that leave Hydration.
//
// Deliberately NOT an asset page, even where Hydration also lists a token of the
// same name: it states what is known about the outgoing swaps (a reference price
// from a venue that lists the asset, and what was sold and delivered) and nothing
// about holders, pools or supply here.

export function XcDestination({ slug }: { slug: string }) {
  const { data, error, isLoading, isError, refetch } = useXcDestination(slug)
  const now = useNow()
  useDocumentTitle(data ? xcDestinationTitle(data.destination.symbol) : null)

  return (
    <div className="wrap">
      <div className="page-head">
        <Crumbs items={[
          { label: 'Home', to: paths.dashboard() },
          { label: 'Assets', to: paths.assets() },
          { label: data?.destination.symbol ?? slug },
        ]} />
        <div className="detail-header">
          <h1 className="page-title">
            {data && <AssetIcon assetId={0} symbol={data.destination.symbol} size={30} origin={data.destination.origin} />}
            {' '}{data?.destination.symbol ?? slug}
            {data && <span className="xc-chain">on {data.destination.chainName}</span>}
          </h1>
        </div>
      </div>

      {isError && !data
        ? error instanceof ApiError && error.status === 404
          ? <div className="detail-card" style={{ padding: 32, textAlign: 'center', color: 'var(--text-medium)' }}>No cross-chain swaps go to “{slug}”</div>
          : <LoadError title="Couldn’t load this page" onRetry={() => { void refetch() }} />
        : isLoading || !data ? <AssetDetailSkeleton /> : (
          <>
            {/* Said first, because everything below would otherwise read as the
                figures of an asset on Hydration. */}
            <div className="xc-note">
              Swaps that leave Hydration: you sell an asset here and receive <strong>{data.destination.symbol}</strong> on {data.destination.chainName}. All figures below count only these swaps.
            </div>

            {/* `.dl` is a two-column grid whose cells ARE the `.dt`/`.dd` elements —
                wrapping each pair in a div leaves both unstyled and unpadded. */}
            <div className="detail-card"><div className="dl">
              <div className="dt">Chain</div>
              <div className="dd">{data.destination.chainName}</div>
              <div className="dt">Reference price</div>
              <div className="dd mono">
                {data.referencePrice != null
                  ? <>{F.priceUsd(data.referencePrice)} <span className="muted">from {data.referenceSource.replace(/^./, c => c.toUpperCase())}</span></>
                  : <Dash />}
              </div>
              <div className="dt">Cross-chain swaps</div>
              <div className="dd num">
                {F.int(data.swapCount)}
                {data.settledCount !== data.swapCount && <span className="muted">{F.int(data.settledCount)} completed</span>}
              </div>
              <div className="dt">Sold on Hydration</div>
              <div className="dd mono">{data.soldUsd != null ? <Usd v={data.soldUsd} /> : <Dash />}</div>
              {/* What left Hydration and what reached the recipient: the gap is the
                  fees and spread on the way. Not shown when it comes out negative,
                  as the two sides are valued from different prices. */}
              <div className="dt">Received</div>
              <div className="dd mono">
                {data.deliveredUsd != null
                  ? <><Usd v={data.deliveredUsd} />
                    {data.soldUsd != null && data.deliveredUsd <= data.soldUsd && data.soldUsd > 0 && (
                      <span className="muted">{((1 - data.deliveredUsd / data.soldUsd) * 100).toFixed(1)}% less, for fees and spread</span>
                    )}</>
                  : <Dash />}
              </div>
              <div className="dt">Recipients</div>
              <div className="dd num">{F.int(data.recipientCount)}</div>
              <div className="dt">Asset ID</div>
              <div className="dd mono" style={{ overflowWrap: 'anywhere' }}>{data.destination.oneClickId}</div>
              <div className="dt">Decimals</div>
              <div className="dd num">{data.destination.decimals}</div>
              <div className="dt">First swap</div>
              <div className="dd mono">{data.firstAt ? data.firstAt.slice(0, 10) : <Dash />}</div>
            </div></div>

            <div className="sec-title">Assets sold for {data.destination.symbol} · {data.soldAssets.length}</div>
            <div className="panel"><table className="tbl">
              <thead><tr><th>Asset</th><th className="r">Swaps</th><th className="r">Amount</th><th className="r">Value</th></tr></thead>
              <tbody>
                {data.soldAssets.length ? data.soldAssets.map(a => (
                  <tr key={a.asset.assetId} {...rowNav(paths.asset(a.asset.assetId))}>
                    <td data-label="Asset"><span className="trade-leg">
                      <AssetIcon assetId={a.asset.assetId} iconAssetId={a.asset.iconAssetId} iconAssetIds={a.asset.iconAssetIds} symbol={a.asset.symbol} size={20} parachainId={a.asset.parachainId} origin={a.asset.origin} />
                      {' '}<span className="mono">{a.asset.symbol}</span>
                    </span></td>
                    <td data-label="Swaps" className="r mono">{F.int(a.swaps)}</td>
                    <td data-label="Amount" className="r mono"><Amt raw={a.amount} dec={a.asset.decimals} /></td>
                    <td data-label="Value" className="r mono">{a.valueUsd != null ? <Usd v={a.valueUsd} /> : <Dash />}</td>
                  </tr>
                )) : <EmptyRow cols={4}>No cross-chain swaps into {data.destination.symbol} yet</EmptyRow>}
              </tbody>
            </table></div>

            <div className="sec-title">Recent swaps · {data.recent.length}</div>
            <ActivityTable rows={data.recent} now={now} pageSize={data.recent.length || 1} />
          </>
        )}
    </div>
  )
}

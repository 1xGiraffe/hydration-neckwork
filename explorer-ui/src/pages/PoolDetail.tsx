import { useState } from 'react'
import { api } from '../api/explorer'
import { windowRefine } from '../utils/chartRefine'
import { usePoolActivity, usePoolDetail, usePoolLps } from '../hooks/useExplorerData'
import { useNow } from '../hooks/useNow'
import { AssetCrumbs, AssetFamilyNav } from '../components/AssetFamilyNav'
import { useDocumentTitle } from '../hooks/useDocumentTitle'
import { poolTitle } from '../pageTitles'
import { Link, paths } from '../router'
import { accountHref, Usd, Amt, AddrPill, Ago, AreaChart, AssetAmount, AssetChip, AssetIcon, ChartSkeleton, compactAmount, Dash, EmptyRow, F, Pager, pendingRows, PoolBadge, rowNav, TableSkeleton } from '../components/ui'
import { ChartLegend, MultiLineChart, ShareBar, StackedAreaChart, type ShareSegment } from '../components/HdxCharts'
import { ActivityTable } from '../components/ActivityTable'
import { useAssetColors } from '../utils/iconColor'
import { PoolVolumeRows, PoolVolumeSection, TvlSection, VolumeTvlSection } from '../components/VolumeCharts'
import { usePoolVolume, volumeApi, volumeRowsPending } from '../api/volume'
import type { PegSourceInfo, PoolDetail as PoolDetailData } from '../types'
import { useYields } from '../hooks/usePositions'
import { PoolApr, PoolAprHover } from '../components/positions/PoolApr'
import { omnipoolListingOf } from '../components/positions/liquidityModel'

// One stableswap or XYK pool, addressed by its share/LP token id: current
// composition (with drifting pegs and their oracle sources where the pool has
// them), parameters, the sampled history (TVL, per-asset composition, peg
// drift, LP supply) and the pool's recent activity.

// The pool's activity rows and LP ranking page.
const POOL_ACTIVITY_ROWS = 12
const LPS_PAGE = 10

const fmtPermill = (v: number) => `${(v / 10_000).toLocaleString('en-US', { maximumFractionDigits: 4 })}%`
const fmtPerbill = (v: number) => `${(v / 10_000_000).toLocaleString('en-US', { maximumFractionDigits: 7 })}%`
const fmtPeg = (v: number) => v.toLocaleString('en-US', { minimumSignificantDigits: 4, maximumSignificantDigits: 6 })

function pegSourceLabel(src: PegSourceInfo): string {
  if (src.kind === 'value') return 'Fixed'
  if (src.kind === 'mmOracle') return `Money market oracle ${src.address ? `${src.address.slice(0, 6)}…${src.address.slice(-4)}` : ''}`.trim()
  return [src.source, src.oracleAsset?.symbol, src.period].filter(Boolean).join(' · ')
}

const PARAM_KIND_LABEL: Record<string, string> = {
  created: 'Created', amplification: 'Amplification', fee: 'Fee',
  'peg-source': 'Peg source', 'max-peg-update': 'Peg limit', destroyed: 'Destroyed',
}

function PoolBody({ d, activity }: { d: PoolDetailData; activity: ReturnType<typeof usePoolActivity> }) {
  // Share first: a pool's history is about the balance between its assets, and
  // USD hides that rotation inside the pool's own growth (see compSeries).
  const [compUnit, setCompUnit] = useState<'share' | 'usd'>('share')
  const now = useNow()
  // Register everything this page charts — history rows can hold assets the
  // pool no longer does; colorFor is the app-wide resolved colour, so a family
  // pair (vDOT/aDOT) is already separated and stays the same on every surface.
  const colorFor = useAssetColors([
    ...d.assets.map(a => a.asset),
    ...d.history.composition.map(c => c.asset),
    ...(d.history.pegs ?? []).map(p => p.asset),
  ])
  const volume = usePoolVolume(d.poolId)
  const activityRows = activity.data ?? []
  const hasPegs = d.assets.some(a => a.peg != null && a.peg.price !== 1)
  // Pegs are quoted against the one asset whose own peg is fixed at 1.
  const pegBases = d.assets.filter(a => a.pegSource?.kind === 'value' && a.peg?.price === 1)
  const pegBase = pegBases.length === 1 ? pegBases[0].asset.symbol : null
  const ramping = d.amplification != null && d.amplification.current !== d.amplification.final
  // The pool's rate, and where the pool's share (or its money-market wrapper:
  // GETH over the GETH pool) is itself an Omnipool asset, what providing it
  // there earns — the Hydration app lists such a pool by that Omnipool row.
  const yields = useYields()
  const wrapper = d.kind === 'stableswap' ? yields.data?.shareWrappers?.[String(d.poolId)] : undefined
  const omniId = d.kind === 'stableswap' ? omnipoolListingOf(yields.data, d.poolId) : null
  const omniListing = [wrapper?.asset, d.shareToken].find(a => a != null && a.assetId === omniId)

  const shareSegments: ShareSegment[] = d.tvlUsd != null
    ? d.assets.map((a, i) => ({
        key: `${a.asset.assetId}:${i}`, label: a.asset.symbol, color: colorFor(a.asset), value: a.usd ?? 0,
        tip: <><span className="t-d">{a.asset.symbol}</span><span className="t-row">{F.amount(a.amount, a.asset.decimals)} {a.asset.symbol}</span><span className="t-row">{F.usd(a.usd)}</span></>,
      }))
    : []

  // History models: composition in USD (nulls where a leg was unpriced or the
  // pool inactive); TVL and issuance as gap-aware line series.
  //
  // Share is the default view, as on the Omnipool: what a reader wants from a
  // pool's history is how its balance between the assets moved, and in USD that
  // rotation is hidden inside the pool's own growth or decline — every band
  // rises and falls together and says nothing about the mix. Normalizing each
  // bucket to 100% of its priced total answers the question directly, and the
  // absolute scale stays one click away (and in the TVL chart below).
  const bucketTotals = d.history.buckets.map((_, i) =>
    d.history.composition.reduce((s, c) => s + (c.usd[i] ?? 0), 0))
  const compSeries = d.history.composition.map(c => ({
    key: String(c.asset.assetId), label: c.asset.symbol, color: colorFor(c.asset),
    values: compUnit === 'share'
      ? c.usd.map((v, i) => (v == null || !(bucketTotals[i] > 0) ? null : (v / bucketTotals[i]) * 100))
      : c.usd,
  }))
  const hasCompUsd = compSeries.some(s => s.values.some(v => v != null))
  const tvlPoints = d.history.buckets.map((b, i) => ({ b, v: d.history.tvlUsd[i] })).filter(p => p.v != null)
  const pegSeries = (d.history.pegs ?? []).map(p => ({
    key: String(p.asset.assetId), label: p.asset.symbol, color: colorFor(p.asset), values: p.prices,
  }))
  const issuancePoints = (d.history.issuance ?? []).map((v, i) => ({ b: d.history.buckets[i], v })).filter(p => p.v != null)

  // Zooming refetches the window on the finest ladder grain that fits, so the
  // composition and peg charts gain real intra-day detail instead of magnifying
  // the daily series. Built from the same mappings as above, on the fetched grid.
  const refineWindowed = <T,>(map: (h: PoolDetailData['history']) => T) => async (fromTs: number, toTs: number, points: number) => {
    if (!(toTs > fromTs) || d.poolId == null) return null
    const w = await api.poolDetailWindow(d.poolId, fromTs, toTs, points)
    return { buckets: w.history.buckets, series: map(w.history) as never }
  }
  const compFrom = (h: PoolDetailData['history']) => {
    const totals = h.buckets.map((_, i) => h.composition.reduce((sum, c) => sum + (c.usd[i] ?? 0), 0))
    return h.composition.map(c => ({
      key: String(c.asset.assetId), label: c.asset.symbol, color: colorFor(c.asset),
      values: compUnit === 'share'
        ? c.usd.map((v, i) => (v == null || !(totals[i] > 0) ? null : (v / totals[i]) * 100))
        : c.usd,
    }))
  }
  const pegFrom = (h: PoolDetailData['history']) => (h.pegs ?? []).map(p => ({
    key: String(p.asset.assetId), label: p.asset.symbol, color: colorFor(p.asset), values: p.prices,
  }))

  return (
    <>
      <div className="detail-card"><div className="dl">
        <div className="dt">Type</div><div className="dd">{d.kind === 'stableswap' ? 'Stableswap' : 'XYK'} <span className="muted">· {d.kind === 'stableswap' ? 'for tokens of similar value' : 'isolated pool of two tokens'}</span>{d.destroyed && <span className="badge" style={{ marginLeft: 8, background: 'color-mix(in srgb, var(--red) 15%, transparent)', color: 'var(--red-text)' }}>Destroyed</span>}</div>
        <div className="dt">Pool account</div><div className="dd"><AddrPill account={d.account} /></div>
        <div className="dt">TVL</div><div className="dd mono">{d.tvlUsd != null ? <Usd v={d.tvlUsd} /> : <Dash />}</div>
        <div className="dt">Trade fee</div><div className="dd mono">{d.feePermill != null ? fmtPermill(d.feePermill) : <Dash />}</div>
        <div className="dt">APR</div>
        <div className="dd"><PoolApr family={d.kind} poolKey={String(d.poolId)} label={d.name} /> <span className="muted">· estimate{wrapper ? ` for holding ${wrapper.asset.symbol}` : ''}, from the last 30 days of fees {d.kind === 'xyk' ? 'and farm rewards at the full rate' : 'and the tokens’ own yield'}</span></div>
        {omniListing && <>
          <div className="dt">APR in Omnipool</div>
          <div className="dd"><PoolAprHover y={yields.data?.omnipool[String(omniListing.assetId)] ?? null} label={`${omniListing.symbol} in the Omnipool`} omnipoolAsset={omniListing} />{' '}
            <span className="muted">· for providing {omniListing.symbol} to the Omnipool, with farm rewards at the full rate · <Link to={`${paths.asset(omniListing.assetId)}?tab=liquidity`} className="hash">Omnipool liquidity</Link></span></div>
        </>}
        <PoolVolumeRows d={volume.data} pending={volumeRowsPending(volume)} feeApr={d.kind === 'stableswap'} />
        {d.amplification != null && <>
          <div className="dt">Amplification</div>
          <div className="dd mono">{F.int(d.amplification.current)}
            {ramping && <span className="muted" style={{ marginLeft: 8 }}>changing from {F.int(d.amplification.initial)} to {F.int(d.amplification.final)} by block {F.int(d.amplification.finalBlock)}</span>}
            <span className="muted" style={{ marginLeft: 8 }}>· higher means less slippage while the pool is balanced</span>
          </div>
        </>}
        {hasPegs && d.maxPegUpdatePerbill != null && <>
          <div className="dt">Max peg change</div>
          <div className="dd mono">{fmtPerbill(d.maxPegUpdatePerbill)} <span className="muted">per block</span></div>
        </>}
        <div className="dt">Share token</div><div className="dd"><AssetChip asset={d.shareToken} /> <span className="muted mono">#{d.poolId}</span>{d.shareToken.name && d.shareToken.name !== d.shareToken.symbol && <span className="muted"> · {d.shareToken.name}</span>}</div>
        <div className="dt">Shares issued</div><div className="dd mono"><Amt raw={d.totalIssuance} dec={d.shareToken.decimals} /> <Link to={paths.holders(d.poolId)} className="hash" style={{ marginLeft: 8 }}>holders</Link></div>
        {d.createdAt && <>
          <div className="dt">Created</div>
          <div className="dd mono">{d.createdBlock != null ? <Link to={paths.block(d.createdBlock)} className="hash"><Ago ts={d.createdAt} now={now} /></Link> : <Ago ts={d.createdAt} now={now} />}</div>
        </>}
      </div></div>

      <div className="sec-title">Composition{d.destroyed && <span style={{ color: 'var(--text-low)', textTransform: 'none', letterSpacing: 0 }}> · last known, before the pool was destroyed</span>}</div>
      <div className="pf-card">
        {shareSegments.length > 0 && <ShareBar segments={shareSegments} h={30} />}
        <div className="panel" style={{ marginTop: shareSegments.length ? 14 : 0 }}><table className="tbl">
          <thead><tr><th>Asset</th><th className="r">Reserve</th><th className="r">Value</th><th className="r">Share</th>{hasPegs && <><th className="r" title="The exchange rate the pool aims for">Peg</th><th title="Where the pool reads that rate">Peg source</th></>}</tr></thead>
          <tbody>
            {d.assets.map((a, i) => (
              <tr key={`${a.asset.assetId}:${i}`} {...rowNav(paths.asset(a.asset.assetId))}>
                <td data-label="Asset"><AssetChip asset={a.asset} /></td>
                <td data-label="Reserve" className="r"><AssetAmount asset={a.asset} raw={a.amount} /></td>
                <td data-label="Value" className="r mono">{a.usd != null ? <Usd v={a.usd} /> : <Dash />}</td>
                <td data-label="Share" className="r mono muted">{F.sharePct(a.sharePct)}</td>
                {hasPegs && <>
                  <td data-label="Peg" className="r mono">{a.peg ? fmtPeg(a.peg.price) : <Dash />}</td>
                  <td data-label="Peg source">{a.pegSource ? <span className="mono" style={{ fontSize: 12 }}>{pegSourceLabel(a.pegSource)}</span> : <Dash />}</td>
                </>}
              </tr>
            ))}
          </tbody>
        </table></div>
      </div>

      <TvlSection nowUsd={d.tvlUsd} points={tvlPoints.map(p => ({ b: p.b, v: p.v! }))} ago={volume.data?.tvlAgo}
        refine={windowRefine((f, t, n) => api.poolDetailWindow(d.poolId ?? 0, f, t, n),
          r => r.history.buckets.map((b, i) => ({ b, v: r.history.tvlUsd[i] })))} />
      <PoolVolumeSection poolId={d.poolId} />
      <VolumeTvlSection d={volume.data} fetchWindow={(f, t, n) => volumeApi.poolWindow(d.poolId, f, t, n)} />

      {hasCompUsd && d.history.buckets.length > 1 && (
        <>
          <div className="sec-title" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>Composition over time
            <span className="liq-toggle" style={{ marginLeft: 'auto' }}>
              <button className={compUnit === 'share' ? 'active' : ''} onClick={() => setCompUnit('share')}>%</button>
              <button className={compUnit === 'usd' ? 'active' : ''} onClick={() => setCompUnit('usd')}>USD</button>
            </span>
          </div>
          <div className="pf-card">
            <ChartLegend items={compSeries.map(s => ({ label: s.label, color: s.color }))} />
            <StackedAreaChart zoomKey="zcomp" buckets={d.history.buckets} series={compSeries} refine={refineWindowed(compFrom)}
              yFmt={compUnit === 'share' ? v => `${parseFloat(v.toFixed(1))}%` : F.usd} showShare={compUnit === 'usd'} />
          </div>
        </>
      )}

      {pegSeries.length > 0 && (
        <>
          <div className="sec-title">Peg over time
            <span style={{ color: 'var(--text-low)', textTransform: 'none', letterSpacing: 0 }}> · the exchange rate the pool aims for{pegBase ? `, in ${pegBase}` : ''}</span>
          </div>
          <div className="pf-card">
            <ChartLegend items={pegSeries.map(s => ({ label: s.label, color: s.color }))} />
            <MultiLineChart buckets={d.history.buckets} series={pegSeries} yFmt={fmtPeg} zoomKey="zpeg" refine={refineWindowed(pegFrom)} />
          </div>
        </>
      )}

      {issuancePoints.length > 1 && (
        <>
          <div className="sec-title">Shares issued</div>
          <div className="pf-card"><AreaChart data={issuancePoints.map(p => p.v!)} dates={issuancePoints.map(p => p.b)} color="var(--lavender-deep)" floor={0} valueFmt={v => `${compactAmount(v)} shares`} zoomKey="zlp"
            refine={windowRefine((f, t, n) => api.poolDetailWindow(d.poolId ?? 0, f, t, n),
              r => (r.history.issuance ?? []).map((v, i) => ({ b: r.history.buckets[i], v })))} /></div>
        </>
      )}

      <PoolLpsSection d={d} />

      {d.paramEvents.length > 0 && (
        <>
          <div className="sec-title">Changes to the pool’s settings</div>
          <div className="panel"><table className="tbl">
            <thead><tr><th style={{ width: 130 }}>When</th><th style={{ width: 120 }}>What</th><th>Change</th></tr></thead>
            <tbody>
              {d.paramEvents.map(e => (
                <tr key={`${e.blockHeight}:${e.kind}:${e.summary}`}>
                  <td data-label="When" className="mono"><Link to={paths.block(e.blockHeight)} className="hash"><Ago ts={e.timestamp} now={now} /></Link></td>
                  <td data-label="What"><PoolBadge pool={PARAM_KIND_LABEL[e.kind] ?? e.kind} /></td>
                  <td data-label="Change">{e.summary}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        </>
      )}

      <div className="sec-title" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>Activity
        <Link to={`${paths.asset(d.poolId)}?tab=activity`} className="ext-link" style={{ marginLeft: 'auto', textTransform: 'none', letterSpacing: 0 }}>View all →</Link>
      </div>
      {activityRows.length || activity.isLoading
        ? <ActivityTable rows={activityRows} now={now} loading={activity.isLoading && !activityRows.length} pageSize={12} error={activity.error} onRetry={() => { void activity.refetch() }} />
        : <div className="panel"><table className="tbl"><tbody><EmptyRow cols={5}>No activity yet</EmptyRow></tbody></table></div>}
    </>
  )
}

// The pool's liquidity providers: holders of its share token, largest first,
// with XYK farm-deposited principal attributed to its economic owners (rows
// marked "farm"). Share % and value are fractions of the SAME LP supply and
// TVL shown above, so the section reconciles with the pool card by
// construction. Custodial holders (the Omnipool holding a listed share token,
// the money market's vaults) appear as their tagged accounts.
function PoolLpsSection({ d }: { d: PoolDetailData }) {
  const [page, setPage] = useState(0)
  const lps = usePoolLps(d.poolId, page * LPS_PAGE, LPS_PAGE)
  const rows = lps.data?.lps ?? []
  const total = lps.data?.total ?? 0
  const totalPages = Math.max(1, Math.ceil(total / LPS_PAGE))
  if (lps.isError) return null
  return (
    <>
      <div className="sec-title">Liquidity providers
        {lps.data && <span style={{ color: 'var(--text-low)', textTransform: 'none', letterSpacing: 0 }}> · {F.int(total)} {total === 1 ? 'holder' : 'holders'} of {d.shareToken.symbol}</span>}
      </div>
      <div className="panel"><table className="tbl">
        <thead><tr><th style={{ width: 50 }}>#</th><th>Provider</th><th className="r">Shares</th><th className="r">Part of pool</th><th className="r">Value</th></tr></thead>
        <tbody {...pendingRows(lps.isPlaceholderData)}>
          {lps.isLoading && !rows.length ? <TableSkeleton cols={5} rows={6} />
            : rows.length ? rows.map(r => (
              <tr key={r.account.accountId} {...rowNav(accountHref(r.account))}>
                <td data-label="Rank" className="mono muted">{r.rank}</td>
                <td data-label="Provider"><AddrPill account={r.account} noCopy />
                  {r.farmedShares && <span className="badge" style={{ marginLeft: 6, background: 'var(--lavender-soft)', color: 'var(--lavender-deep)' }}
                    title={`${F.amount(r.farmedShares, d.shareToken.decimals)} of these shares are in a farm, earning extra rewards`}>farm</span>}
                </td>
                <td data-label="Shares" className="r mono"><Amt raw={r.shares} dec={d.shareToken.decimals} /></td>
                <td data-label="Part of pool" className="r mono muted">{F.sharePct(r.sharePct)}</td>
                <td data-label="Value" className="r mono">{r.valueUsd != null ? <Usd v={r.valueUsd} /> : <Dash />}</td>
              </tr>
            )) : <EmptyRow cols={5}>No liquidity providers</EmptyRow>}
        </tbody>
      </table>
      {totalPages > 1 && <Pager page={page} totalPages={totalPages} onPage={setPage} />}
      </div>
    </>
  )
}

export function PoolDetail({ poolId }: { poolId: number }) {
  const { data, isLoading, isError } = usePoolDetail(poolId)
  // The page's other reads are addressed by the pool's id alone, so they start beside
  // the detail rather than after it; the sections below read the same queries.
  const known = isError ? null : poolId
  // The pool's OWN activity, not its share token's: a swap through this pool
  // moves its member assets, so an asset-pinned feed on the share token shows
  // liquidity and share trades while the pool's swaps are invisible.
  const activity = usePoolActivity(known, POOL_ACTIVITY_ROWS)
  usePoolVolume(known)
  usePoolLps(poolId, 0, LPS_PAGE)
  useYields()
  useDocumentTitle(data ? poolTitle(data.name) : null)
  return (
    <div className="wrap">
      <div className="page-head">
        <AssetCrumbs label={data?.name ?? `Pool #${poolId}`} />
        <div className="detail-header">
          <h1 className="page-title">
            {data && <AssetIcon assetId={data.shareToken.assetId} iconAssetId={data.shareToken.iconAssetId} iconAssetIds={data.shareToken.iconAssetIds} symbol={data.shareToken.symbol} size={30} parachainId={data.shareToken.parachainId} origin={data.shareToken.origin} />}
            {' '}{data?.name ?? `Pool #${poolId}`}
            {/* A Hydrated pool goes by its product name (GDOT); its on-chain share name stays beside it. */}
            {data && data.shareToken.name && data.shareToken.name !== data.name && <span className="sub muted" style={{ marginLeft: 8 }}>{data.shareToken.name}</span>}
            {data && <span className="sub muted" style={{ marginLeft: 8 }}><PoolBadge pool={data.kind === 'stableswap' ? 'Stableswap' : 'XYK'} /></span>}
          </h1>
        </div>
      </div>
      <AssetFamilyNav />
      {isError
        ? <div className="detail-card" style={{ padding: 32, textAlign: 'center', color: 'var(--text-medium)' }}>Pool not found</div>
        : isLoading || !data
          ? <><div className="detail-card"><ChartSkeleton h={120} /></div><div className="pf-card" style={{ marginTop: 14 }}><ChartSkeleton h={220} /></div></>
          : <PoolBody d={data} activity={activity} />}
    </div>
  )
}

import { useState } from 'react'
import { api } from '../api/explorer'
import { windowRefine } from '../utils/chartRefine'
import { useOmnipool } from '../hooks/useExplorerData'
import { useDocumentTitle } from '../hooks/useDocumentTitle'
import { PAGE_TITLES } from '../pageTitles'
import { paths } from '../router'
import { AddrPill, Usd, AssetAmount, AssetChip, ChartSkeleton, Crumbs, Dash, F, LoadError, rowNav } from '../components/ui'
import { ChartLegend, ShareBar, StackedAreaChart, type ShareSegment } from '../components/HdxCharts'
import { useAssetColors } from '../utils/iconColor'
import { OmnipoolVolumeSection, PoolVolumeRows, TvlSection, VolumeTvlSection } from '../components/VolumeCharts'
import { useOmnipoolVolume, volumeApi, volumeRowsPending } from '../api/volume'
import type { AssetRef } from '../types'
import { PoolApr } from '../components/positions/PoolApr'

// The Omnipool: Hydration's shared-liquidity pool where every listed asset
// trades against the H2O hub. Current per-asset reserves with each one's weight
// against its cap, the TVL, volume and turnover over time, and the sampled
// composition history. Asset rows land on each asset's own Liquidity tab.

// H2O (asset 1) never appears in the composition — it is the hub the pool
// prices everything against. Minimal ref so the header can render its amount
// with the shared conventions.
const HUB_ASSET: AssetRef = { assetId: 1, iconAssetId: 1, symbol: 'H2O', name: 'Hub asset', decimals: 12, parachainId: null }
const OTHER_COLOR = 'var(--text-low)'

/**
 * How close an asset's weight (its share of the hub reserve) is to its cap: the
 * track is the cap, the fill the weight — neutral, amber from 80% of the cap, red
 * from 95%. An uncapped asset (cap 100%, or none set) is weighed against 100%.
 */
function WeightCapBar({ weightPct, capPct }: { weightPct: number | null; capPct: number | null }) {
  if (weightPct == null) return <Dash />
  const cap = capPct != null && capPct > 0 ? capPct : 100
  const used = Math.min(1, weightPct / cap)
  const tone = used >= 0.95 ? 'var(--red)' : used >= 0.8 ? 'var(--amber)' : 'var(--chart-neutral)'
  const capLabel = `${cap.toLocaleString('en-US', { maximumFractionDigits: 1 })}%`
  return (
    <span className="cap-bar" title={`${F.sharePct(weightPct)} of the pool. Nobody can add more while it is above ${capLabel}.`}>
      <span className="cap-num mono">{F.sharePct(weightPct)} <span className="muted">/ {capLabel}</span></span>
      <span className="cap-track" aria-hidden="true"><span className="cap-fill" style={{ width: `${(used * 100).toFixed(1)}%`, background: tone }} /></span>
    </span>
  )
}

export function Omnipool() {
  const { data, isLoading, isError, refetch } = useOmnipool()
  const volume = useOmnipoolVolume()
  useDocumentTitle(PAGE_TITLES['/omnipool'])
  // The pool's mix rotated completely while its TVL swung an order of
  // magnitude, so the share view is the readable default — the TVL chart below
  // carries the absolute scale; USD stays one click away.
  const [unit, setUnit] = useState<'share' | 'usd'>('share')
  // Register everything this page charts (history rows can hold delisted
  // assets the current table no longer has; -1 is the synthetic "Other" band).
  const colorFor = useAssetColors(data
    ? [...data.assets.map(r => r.asset), ...data.history.composition.map(c => c.asset).filter(a => a.assetId !== -1), HUB_ASSET]
    : [])

  const body = () => {
    if (!data) return null
    // The hub reserve arrives as a raw u128. Scale it by the decimals HUB_ASSET
    // already carries, through the shared exact string converter — a float
    // division by a restated 1e12 loses digits real reserves have and would
    // silently disagree with the AssetAmount rendered right beside it.
    const hubUsd = data.lrnaPrice != null
      ? Number(F.preciseAmountPlain(data.hubReserveTotal, HUB_ASSET.decimals)) * data.lrnaPrice
      : null

    // Current composition bar: the table's top rows, tail folded into Other so
    // the bar stays legible (the table below has every asset).
    const priced = data.assets.filter(r => r.reserveUsd != null)
    const top = priced.slice(0, 8)
    const restUsd = priced.slice(8).reduce((s, r) => s + (r.reserveUsd ?? 0), 0)
    const segments: ShareSegment[] = [
      ...top.map(r => ({
        key: String(r.asset.assetId), label: r.asset.symbol, color: colorFor(r.asset), value: r.reserveUsd ?? 0,
        tip: <><span className="t-d">{r.asset.symbol}</span><span className="t-row">{F.amount(r.reserve, r.asset.decimals)} {r.asset.symbol}</span><span className="t-row">{F.usd(r.reserveUsd)}</span></>,
      })),
      ...(restUsd > 0 ? [{ key: 'other', label: 'Other', color: OTHER_COLOR, value: restUsd, tip: <><span className="t-d">Other assets</span><span className="t-row">{F.usd(restUsd)}</span></> }] : []),
    ]

    // Share mode normalizes each bucket to 100% of its priced total, so the
    // composition rotation stays readable across the TVL decline.
    const bucketTotals = data.history.buckets.map((_, i) =>
      data.history.composition.reduce((s, c) => s + (c.usd[i] ?? 0), 0))
    // Two listings can share a ticker (e.g. WETH via two bridges) — suffix the
    // id so their legend entries stay tellable apart.
    const symbolCounts = new Map<string, number>()
    for (const c of data.history.composition) symbolCounts.set(c.asset.symbol, (symbolCounts.get(c.asset.symbol) ?? 0) + 1)
    // colorFor is the app-wide resolved colour (family lookalikes already
    // separated centrally), so the bands match the Composition bar above and
    // every other surface this asset is charted on.
    const compSeries = data.history.composition.map(c => ({
      key: String(c.asset.assetId),
      label: (symbolCounts.get(c.asset.symbol) ?? 0) > 1 ? `${c.asset.symbol} #${c.asset.assetId}` : c.asset.symbol,
      color: c.asset.assetId === -1 ? OTHER_COLOR : colorFor(c.asset),
      values: unit === 'share'
        ? c.usd.map((v, i) => (v == null || !(bucketTotals[i] > 0) ? null : (v / bucketTotals[i]) * 100))
        : c.usd,
    }))
    const tvlPoints = data.history.buckets.map((b, i) => ({ b, v: data.history.tvlUsd[i] })).filter(p => p.v != null)
    // Same mapping as compSeries, applied to a window refetched on the finest
    // ladder grain that fits — hourly for a few days, instead of daily.
    const compFrom = (h: typeof data.history) => {
      const totals = h.buckets.map((_, i) => h.composition.reduce((sum, c) => sum + (c.usd[i] ?? 0), 0))
      return h.composition.map(c => ({
        key: String(c.asset.assetId),
        label: (symbolCounts.get(c.asset.symbol) ?? 0) > 1 ? `${c.asset.symbol} #${c.asset.assetId}` : c.asset.symbol,
        color: c.asset.assetId === -1 ? OTHER_COLOR : colorFor(c.asset),
        values: unit === 'share'
          ? c.usd.map((v, i) => (v == null || !(totals[i] > 0) ? null : (v / totals[i]) * 100))
          : c.usd,
      }))
    }
    const refineComposition = async (fromTs: number, toTs: number, points: number) => {
      if (!(toTs > fromTs)) return null
      const w = await api.omnipoolWindow(fromTs, toTs, points)
      return { buckets: w.history.buckets, series: compFrom(w.history) }
    }

    return (
      <>
        <div className="detail-card"><div className="dl">
          <div className="dt">TVL</div><div className="dd mono">{data.tvlUsd != null ? <Usd v={data.tvlUsd} /> : <Dash />}</div>
          <div className="dt">Assets</div><div className="dd num">{F.int(data.assetCount)}</div>
          <div className="dt">H2O in the pool</div>
          <div className="dd"><AssetAmount asset={HUB_ASSET} raw={data.hubReserveTotal} />{hubUsd != null && <span className="muted mono" style={{ marginLeft: 8 }}><Usd v={hubUsd} /></span>} <span className="muted">· mirrors the other assets, not counted in TVL</span></div>
          <div className="dt">H2O price</div><div className="dd mono">{data.lrnaPrice != null ? F.priceUsd(data.lrnaPrice) : <Dash />}</div>
          <div className="dt">Pool account</div><div className="dd"><AddrPill account={data.account} /></div>
          <PoolVolumeRows d={volume.data} pending={volumeRowsPending(volume)} />
        </div></div>

        <div className="sec-title">Composition</div>
        <div className="pf-card">
          {segments.length > 0 && <>
            <ChartLegend items={segments.map(s => ({ label: s.label, color: s.color }))} />
            <ShareBar segments={segments} h={30} />
          </>}
          <div className="panel" style={{ marginTop: 14 }}><table className="tbl">
            <thead><tr><th style={{ width: 40 }}>#</th><th>Asset</th><th className="r">Value</th><th className="r" title="How much of the pool this asset makes up. Above the cap, nobody can add more of it.">Share / cap</th><th className="r" title="Estimated yearly return for providing the asset: 30 days of fees, its own yield, and farm rewards at the full rate">APR</th></tr></thead>
            <tbody>
              {data.assets.map((r, i) => (
                <tr key={r.asset.assetId} {...rowNav(`${paths.asset(r.asset.assetId)}?tab=liquidity`)}>
                  <td data-label="#" className="mono muted">{i + 1}</td>
                  <td data-label="Asset"><span className="omni-asset"><AssetChip asset={r.asset} />
                    <span className="mono muted omni-reserve" title={`${F.exact(r.reserve, r.asset.decimals)} ${r.asset.symbol} in the pool`}>{F.amount(r.reserve, r.asset.decimals)}</span></span></td>
                  <td data-label="Value" className="r mono">{r.reserveUsd != null ? <Usd v={r.reserveUsd} /> : <Dash />}</td>
                  <td data-label="Share / cap" className="r"><WeightCapBar weightPct={r.weightPct} capPct={r.capPct} /></td>
                  <td data-label="APR" className="r"><PoolApr family="omnipool" poolKey={String(r.asset.assetId)} symbol={r.asset.symbol} label={`${r.asset.symbol} in the Omnipool`} /></td>
                </tr>
              ))}
            </tbody>
          </table></div>
        </div>

        <TvlSection nowUsd={data.tvlUsd} points={tvlPoints.map(p => ({ b: p.b, v: p.v! }))} ago={volume.data?.tvlAgo}
          refine={windowRefine((f, t, n) => api.omnipoolWindow(f, t, n),
            r => r.history.buckets.map((b, i) => ({ b, v: r.history.tvlUsd[i] })))} />
        <OmnipoolVolumeSection />
        <VolumeTvlSection d={volume.data} fetchWindow={(f, t, n) => volumeApi.omnipoolWindow(f, t, n)} />

        {compSeries.length > 0 && data.history.buckets.length > 1 && (
          <>
            <div className="sec-title" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>Composition over time
              <span className="liq-toggle" style={{ marginLeft: 'auto' }}>
                <button className={unit === 'share' ? 'active' : ''} onClick={() => setUnit('share')}>%</button>
                <button className={unit === 'usd' ? 'active' : ''} onClick={() => setUnit('usd')}>USD</button>
              </span>
            </div>
            <div className="pf-card">
              <ChartLegend items={compSeries.map(s => ({ label: s.label, color: s.color }))} />
              <StackedAreaChart zoomKey="zcomp" buckets={data.history.buckets} series={compSeries} refine={refineComposition}
                yFmt={unit === 'share' ? v => `${parseFloat(v.toFixed(1))}%` : F.usd} showShare={unit === 'usd'} />
            </div>
          </>
        )}
      </>
    )
  }

  return (
    <div className="wrap">
      <div className="page-head">
        <Crumbs items={[{ label: 'Home', to: paths.dashboard() }, { label: 'Assets', to: paths.assets() }, { label: 'Omnipool' }]} />
        <div className="detail-header">
          <h1 className="page-title">Omnipool <span className="sub muted">one shared pool for all its assets, linked by the H2O token</span></h1>
        </div>
      </div>
      {isError
        ? <LoadError title="Couldn’t load the Omnipool" onRetry={() => { void refetch() }} />
        : isLoading || !data
          ? <><div className="detail-card"><ChartSkeleton h={120} /></div><div className="pf-card" style={{ marginTop: 14 }}><ChartSkeleton h={220} /></div></>
          : body()}
    </div>
  )
}

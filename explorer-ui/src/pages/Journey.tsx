import { Fragment, useEffect } from 'react'
import { useJourney } from '../hooks/useExplorerData'
import { useNow } from '../hooks/useNow'
import { useDocumentTitle } from '../hooks/useDocumentTitle'
import { paths, redirect } from '../router'
import { ApiError } from '../api/explorer'
import { AssetChip, Crumbs, ExactAmt, LoadError, SkeletonRows, Usd } from '../components/ui'
import { ChainBadge, HydrationBadge } from '../components/ActivityTable'
import { JourneyTag } from '../components/JourneyChips'
import { JourneyEndPill, JourneyTimeline } from '../components/JourneyTimeline'
import { shortMessageId, vaaUrl } from '../utils/journey'
import type { JourneyEnd } from '../types'

function End({ end }: { end: JourneyEnd }) {
  return <>{end.chain === 'Hydration' ? <HydrationBadge /> : <ChainBadge chain={end.chain} />}<JourneyEndPill end={end} /></>
}

// A cross-chain transfer by its message id. This is the page of one still under way: once
// Hydration holds it, it is an activity like any other and this page becomes that one.
export function Journey({ id }: { id: string }) {
  const { data, error, isLoading, refetch } = useJourney(id)
  const now = useNow()
  useDocumentTitle(`Cross-chain transfer ${shortMessageId(id)}`)
  const home = data?.activity ? paths.activityDetail('cross-chain', `${data.activity.blockHeight}-e${data.activity.eventIndex}`) : null
  useEffect(() => { if (home) redirect(home) }, [home])
  const url = vaaUrl(id)

  return (
    <div className="wrap">
      <div className="page-head">
        <Crumbs items={[{ label: 'Home', to: paths.dashboard() }, { label: 'Activity', to: '/activity?tab=xcm' }, { label: shortMessageId(id) }]} />
        <h1 className="page-title">Cross-chain transfer
          {data && <span className="sub">{data.from.chain} → {data.to.chain}</span>}
          {data && <JourneyTag journey={data} />}
        </h1>
      </div>
      {error && !data
        ? error instanceof ApiError && error.status === 404
          ? <div className="detail-card" style={{ padding: 32, textAlign: 'center', color: 'var(--text-medium)' }}>No cross-chain transfer with this id has been seen</div>
          : <LoadError title="Couldn’t load this transfer" onRetry={() => { void refetch() }} />
        : isLoading || !data || home ? <div className="detail-card"><SkeletonRows /></div> : <>
          <div className="detail-card"><JourneyTimeline journey={data} now={now} /></div>
          <h2 className="sec-title">Details</h2>
          <div className="detail-card"><div className="dl">
            {data.assets.map((a, i) => <Fragment key={i}>
              <div className="dt">{i ? '' : 'Amount'}</div>
              <div className="dd">{a.asset ? <><AssetChip asset={a.asset} /> <span className="mono"><ExactAmt raw={a.amount} dec={a.asset.decimals} /></span></> : <span className="muted">an asset Hydration does not list</span>}{a.valueUsd != null && <span className="muted mono"><Usd v={a.valueUsd} /></span>}</div>
            </Fragment>)}
            <div className="dt">From</div><div className="dd"><End end={data.from} /></div>
            <div className="dt">To</div><div className="dd"><End end={data.to} /></div>
            {data.bridge && <><div className="dt">Bridge</div><div className="dd">{data.bridge}</div></>}
            <div className="dt">Message ID</div>
            <div className="dd mono" style={{ overflowWrap: 'anywhere' }}>{url ? <a className="hash" href={url} target="_blank" rel="noopener">{data.messageId}</a> : data.messageId}</div>
          </div></div>
        </>}
    </div>
  )
}

import { Fragment, useEffect } from 'react'
import { useCrosschain } from '../hooks/useExplorerData'
import { useNow } from '../hooks/useNow'
import { useDocumentTitle } from '../hooks/useDocumentTitle'
import { journeyTitle } from '../pageTitles'
import { paths, redirect } from '../router'
import { ApiError } from '../api/explorer'
import { AddrPill, AssetChip, Crumbs, ExactAmt, LoadError, SkeletonRows, Usd } from '../components/ui'
import { ChainBadge, ExternalAccountPill, HydrationBadge } from '../components/ActivityTable'
import { JourneyTag } from '../components/JourneyChips'
import { JourneyEndPill, JourneyTimeline } from '../components/JourneyTimeline'
import { onwardNote, shortMessageId, vaaUrl } from '../utils/journey'
import type { JourneyEnd } from '../types'

function End({ end }: { end: JourneyEnd }) {
  return <>{end.chain === 'Hydration' ? <HydrationBadge /> : <ChainBadge chain={end.chain} />}<JourneyEndPill end={end} /></>
}

// A cross-chain transfer by its message id. This is the page of one still under way: once
// Hydration holds it, it is an activity like any other and this page becomes that one. A
// digest or a transaction's hash names the same transfer and leads to the same page.
export function Journey({ id }: { id: string }) {
  const { data: match, error, isLoading, refetch } = useCrosschain(id)
  const data = match?.journey
  const now = useNow()
  useDocumentTitle(journeyTitle(id))
  const home = match?.activity ? paths.activityDetail('cross-chain', `${match.activity.blockHeight}-e${match.activity.eventIndex}`)
    : data && data.id !== id ? paths.journey(data.id) : null
  useEffect(() => { if (home) redirect(home) }, [home])
  const url = vaaUrl(id)

  return (
    <div className="wrap">
      <div className="page-head">
        <Crumbs items={[{ label: 'Home', to: paths.dashboard() }, { label: 'Activity', to: '/activity?tab=xcm' }, { label: shortMessageId(id) }]} />
        <h1 className="page-title">Cross-chain transfer
          {data && <span className="sub">{data.from.chain} → {data.onward?.chain ? `${data.onward.chain} via ${data.to.chain}` : data.to.chain}</span>}
          {data && <JourneyTag journey={data} />}
        </h1>
      </div>
      {error && !match
        ? error instanceof ApiError && error.status === 404
          ? <div className="detail-card" style={{ padding: 32, textAlign: 'center', color: 'var(--text-medium)' }}>No cross-chain transfer found with this ID</div>
          : <LoadError title="Couldn’t load this transfer" onRetry={() => { void refetch() }} />
        : isLoading || !data || home ? <div className="detail-card"><SkeletonRows /></div> : <>
          <div className="detail-card"><JourneyTimeline journey={data} now={now} /></div>
          <h2 className="sec-title">Details</h2>
          <div className="detail-card"><div className="dl">
            {data.assets.map((a, i) => <Fragment key={i}>
              <div className="dt">{i ? '' : 'Amount'}</div>
              <div className="dd">{a.asset ? <><AssetChip asset={a.asset} /> <span className="mono"><ExactAmt raw={a.amount} dec={a.asset.decimals} /></span></> : <span className="muted">an asset not listed on Hydration</span>}{a.valueUsd != null && <span className="muted mono"><Usd v={a.valueUsd} /></span>}</div>
            </Fragment>)}
            <div className="dt">From</div><div className="dd"><End end={data.from} />{data.senderPending && <span className="muted">Reading the sender…</span>}</div>
            {data.onward?.chain && <><div className="dt">To</div><div className="dd"><ChainBadge chain={data.onward.chain} />{data.onward.account && <ExternalAccountPill account={data.onward.account} />}</div></>}
            <div className="dt">{data.onward?.chain ? 'Via' : 'To'}</div><div className="dd"><End end={data.to} />{data.onward?.chain && data.onward.status === undefined && <span className="muted">{onwardNote(data.onward.chain, data.to.chain)}</span>}</div>
            {data.onward && <><div className="dt">Sent through</div><div className="dd"><AddrPill account={data.onward.contract} /></div></>}
            {data.bridge && <><div className="dt">Bridge</div><div className="dd">{data.bridge}</div></>}
            <div className="dt">Message ID</div>
            <div className="dd mono" style={{ overflowWrap: 'anywhere' }}>{url ? <a className="hash" href={url} target="_blank" rel="noopener">{data.id}</a> : data.id}</div>
          </div></div>
        </>}
    </div>
  )
}

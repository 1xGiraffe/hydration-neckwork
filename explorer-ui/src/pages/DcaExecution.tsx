import { useEffect } from 'react'
import { useDcaExecution, useBlockStats } from '../hooks/useExplorerData'
import { useNow } from '../hooks/useNow'
import { useDocumentTitle } from '../hooks/useDocumentTitle'
import { rowTitle } from '../pageTitles'
import { Link, paths, redirect } from '../router'
import { Crumbs, Usd, AddrPill, AssetChip, AssetAmount, StatusBadge, FinalizedBadge, FailureReasonRow, SkeletonRows, MomentLink, AwaitingBlockCard } from '../components/ui'
import { isAwaitingBlock } from '../queryRetry'
import { DcaResolve } from './DcaSchedule'
import { RevenueRow } from '../components/RevenueRow'
import { canonicalDcaExecutionPath } from '../utils/dca'

// One DCA execution attempt: the block/time it ran, the swap it performed (or,
// for a failed attempt, the intended sell and the decoded failure reason), and
// a link up to its owning schedule.
export function DcaExecution({ height, eventIndex }: { height: number; eventIndex: number }) {
  const { data, isLoading, isError, failureReason } = useDcaExecution(height, eventIndex)
  const stats = useBlockStats(data?.blockHeight ?? null)
  const now = useNow()
  useDocumentTitle(rowTitle('DCA execution', `${height}-e${eventIndex}`))
  const canonical = canonicalDcaExecutionPath(height, eventIndex, data)
  useEffect(() => { if (canonical) redirect(canonical) }, [canonical])

  // An index past the block's last execution resolves to nothing — fall back to
  // the schedule resolver rather than dead-ending.
  //
  // Only a 404 the API itself described as "the block is not indexed yet" waits
  // here (queryRetry.ts), never the finality heuristic useAwaitingBlock also
  // applies: an unfinalized block IS readable from the pending layer, so the
  // resolver answers a legacy link right away, and making it wait for finality
  // instead would delay a page that was already correct.
  if (isAwaitingBlock(failureReason, height)) return <AwaitingBlockCard height={height} />
  if (isError) return <DcaResolve height={height} index={eventIndex} kind="event" />

  const crumbs = [
    { label: 'Home', to: paths.dashboard() },
    { label: 'Activity', to: paths.activity() + '?tab=trade' },
    ...(data ? [{ label: `DCA #${data.scheduleId}`, to: paths.dcaSchedule(data.scheduleId) }] : []),
    { label: `${height}-e${eventIndex}` },
  ]

  return (
    <div className="wrap">
      <div className="page-head">
        <Crumbs items={crumbs} />
        <h1 className="page-title">DCA execution <span className="num">{height}-e{eventIndex}</span>
          {data && <span className="sub">{data.status === 'failed' ? 'failed attempt' : 'executed'}</span>}
        </h1>
      </div>

      {isLoading || !data ? <div className="detail-card"><SkeletonRows rows={5} /></div> : (
        <div className="detail-card"><div className="dl">
          <div className="dt">Schedule</div><div className="dd"><Link to={paths.dcaSchedule(data.scheduleId)} className="hash">DCA #{data.scheduleId}</Link></div>
          <div className="dt">Result</div><div className="dd"><StatusBadge ok={data.status === 'executed'} /></div>
          {data.status === 'failed' && data.failureReason && <FailureReasonRow reason={data.failureReason} />}
          <div className="dt">{data.status === 'failed' ? 'Attempted' : 'Swap'}</div>
          <div className="dd"><span className="asset-flow">
            <AssetAmount asset={data.assetIn} raw={data.amountIn} />
            {data.amountOut != null && <> → <AssetAmount asset={data.assetOut} raw={data.amountOut} /></>}
          </span></div>
          {data.valueUsd != null && <><div className="dt">Value</div><div className="dd mono"><Usd v={data.valueUsd} /></div></>}
          <RevenueRow revenue={data.revenue} />
          {data.executionPrice != null && <>
            <div className="dt">Execution price</div>
            <div className="dd"><span className="asset-flow">
              <span className="trade-leg"><AssetChip asset={data.assetIn} /> <span className="mono">1</span></span>
              {' = '}
              <span className="trade-leg"><AssetChip asset={data.assetOut} /> <span className="mono">{data.executionPrice.toLocaleString('en-US', { maximumSignificantDigits: 6 })}</span></span>
            </span></div>
          </>}
          {data.who && <><div className="dt">Owner</div><div className="dd"><AddrPill account={data.who} /></div></>}
          {/* An execution the scheduler ran has no extrinsic of its own, so its
              moment links to the block it ran in. */}
          <div className="dt">When</div><div className="dd mono"><MomentLink at={data} now={now} /> {stats && <FinalizedBadge finalized={data.blockHeight <= stats.finalizedBlock} />}</div>
          <div className="dt">Event</div><div className="dd mono"><Link to={paths.event(`${data.blockHeight}-${data.eventIndex}`)} className="hash">{data.blockHeight}-{data.eventIndex}</Link></div>
          {data.extrinsicIndex != null && <><div className="dt">Extrinsic</div><div className="dd mono"><Link to={paths.extrinsic(`${data.blockHeight}-${data.extrinsicIndex}`)} className="hash">{data.blockHeight}-{data.extrinsicIndex}</Link></div></>}
        </div></div>
      )}
    </div>
  )
}

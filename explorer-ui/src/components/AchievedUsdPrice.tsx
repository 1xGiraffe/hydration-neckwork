import { F, PriceUsd } from './ui'
import type { AchievedUsd, AssetRef } from '../types'
import { achievedUsdOrder } from '../utils/achievedUsd'

/**
 * The "Avg price in $" row of a DCA (an old schedule or an intent): what each unit
 * bought cost and what each unit sold fetched, every trade valued at the hourly close
 * when it happened. Renders nothing before a priced trade.
 */
export function AchievedUsdPrice({ a, assetIn, assetOut }: { a: AchievedUsd | null | undefined; assetIn: AssetRef; assetOut: AssetRef }) {
  if (!a || (a.perOutUsd == null && a.perInUsd == null)) return null
  const bought = a.perOutUsd != null ? <><span className="mono"><PriceUsd v={a.perOutUsd} /></span> per {assetOut.symbol} bought</> : null
  const sold = a.perInUsd != null ? <><span className="mono"><PriceUsd v={a.perInUsd} /></span> per {assetIn.symbol} sold</> : null
  const [first, second] = achievedUsdOrder(a) === 'sold-first' ? [sold, bought] : [bought, sold]
  const partial = a.pricedShare < 0.995
  const title = `Every trade valued at the hourly close when it happened.\n${F.usd(a.spentUsd)} of ${assetIn.symbol} spent for ${F.usd(a.receivedUsd)} of ${assetOut.symbol}`
    + (partial ? `\nOnly ${(a.pricedShare * 100).toFixed(1)}% of the ${assetIn.symbol} traded was in hours with a price for both assets; the rest is left out.` : '')
  return (
    <>
      <div className="dt">Avg price in $</div>
      <div className="dd">
        {first}{first && second && <span className="muted"> · </span>}{second}
        <span className="muted" title={title}> · valued when each trade happened{partial ? `, over ${(a.pricedShare * 100).toFixed(0)}% of the amount traded` : ''}</span>
      </div>
    </>
  )
}

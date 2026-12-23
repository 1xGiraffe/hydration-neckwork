import { amountUnitSql, ANCHORED_LEG_WINDOW, freshCloseSql, priceAliasSql, priceSourceSql } from '../../services/valuation.ts'

// USD moved into and out of Hydration by XCM, Snowbridge included, over a rolling window.
// One transfer counts once, at its event-time value. Wormhole transfers are no XCM and are
// not in it.
//
// Both directions follow the activity feed's own reading of a transfer
// (explorerService buildOutboundXcmRows, xcmExecutedRowsForBlocks, xcmInboundCreditsForBlocks),
// restated in SQL because this surface may not import it:
//
//  * IN: `xcm_arrivals`, which stores the feed's inbound walk.
//  * OUT, a send whose event carries its message: the message states amounts but not our
//    asset ids, so a leg is the withdrawal of the same amount in the same extrinsic, or,
//    for an asset Hydration is the reserve of, the transfer into the destination's
//    sovereign account. One withdrawal backs one leg. The leg that only pays the XCM fee,
//    and a message that makes a remote call, move nothing of their own.
//  * OUT, a send through the XCM executor: its event is a bare hash, so the payload is the
//    account's last withdrawal in the extrinsic; the ones before it are fees and swaps.
//
// Left out is a transfer another chain pulled from here with no extrinsic of ours, unless
// its event carries the message. Over 30 days to 2026-12-22 that is 18 of 8,739 transfers
// and $471 of $29.0M; the rest agree with the feed row by row.

const SENT_WITH_MESSAGE = `'PolkadotXcm.Sent', 'XTokens.TransferredAssets', 'XTokens.TransferredMultiAssets'`
const SENT_BY_EXECUTOR = 'XcmpQueue.XcmpMessageSent'
/** modl / sibl / para: an account of the chain itself is never the one sending. */
const RESERVED_ACCOUNT = '^0x(6d6f646c|7369626c|70617261)'

const valuesOf = (assets: string): string => `arrayMap(a -> JSONExtractString(a, 'fun', 'value'), ${assets})`

export function buildXcmVolumeSql(): string {
  return `-- pub:webstats:xcm
WITH sent AS (
    SELECT block_height, ifNull(toInt64(extrinsic_index), -1) AS xi, event_index, name, args_json
    FROM price_data.raw_xcm_activity
    WHERE ${ANCHORED_LEG_WINDOW} AND source_kind = 'event'
      AND name IN (${SENT_WITH_MESSAGE}, '${SENT_BY_EXECUTOR}')
    LIMIT 1 BY block_height, event_index
  ),
  with_message AS (SELECT DISTINCT block_height, xi FROM sent WHERE name IN (${SENT_WITH_MESSAGE})),
  by_executor AS (
    SELECT DISTINCT block_height, xi FROM sent
    WHERE name = '${SENT_BY_EXECUTOR}' AND xi >= 0 AND (block_height, xi) NOT IN (SELECT block_height, xi FROM with_message)
  ),
  messages AS (
    SELECT block_height, xi, name,
           JSONExtractArrayRaw(args_json, 'message') AS program,
           if(name = 'PolkadotXcm.Sent',
              arrayDistinct(arrayFlatten(arrayMap(i -> multiIf(
                JSONExtractString(i, '__kind') IN ('WithdrawAsset', 'ReserveAssetDeposited'), ${valuesOf(`JSONExtractArrayRaw(i, 'value')`)},
                JSONExtractString(i, '__kind') = 'TransferReserveAsset', ${valuesOf(`JSONExtractArrayRaw(i, 'assets')`)},
                []), program))),
              ${valuesOf(`JSONExtractArrayRaw(args_json, 'assets')`)}) AS stated,
           if(name = 'PolkadotXcm.Sent',
              arrayMap(i -> JSONExtractString(i, 'fees', 'fun', 'value'), arrayFilter(i -> JSONExtractString(i, '__kind') = 'BuyExecution', program)),
              if(countEqual(stated, JSONExtractString(args_json, 'fee', 'fun', 'value')) = 1, [JSONExtractString(args_json, 'fee', 'fun', 'value')], [])) AS fees,
           arrayFilter(v -> NOT has(fees, v), stated) AS payload
    FROM sent
    WHERE name IN (${SENT_WITH_MESSAGE})
  ),
  stated_legs AS (
    SELECT block_height, xi, amount, count() AS legs
    FROM (
      SELECT block_height, xi, arrayJoin(if(length(stated) > 1 AND notEmpty(payload), payload, stated)) AS amount
      FROM messages
      WHERE NOT arrayExists(i -> JSONExtractString(i, '__kind') = 'Transact', program)
    )
    GROUP BY block_height, xi, amount
  ),
  sending_blocks AS (SELECT block_height FROM with_message UNION DISTINCT SELECT block_height FROM by_executor),
  left_here AS (
    SELECT block_height, ifNull(toInt64(extrinsic_index), -1) AS xi, event_index, block_timestamp AS at, asset_id, amount, who
    FROM price_data.xcm_event_activity
    WHERE event_name = 'Currencies.Withdrawn' AND ${ANCHORED_LEG_WINDOW} AND block_height IN (SELECT block_height FROM sending_blocks)
    LIMIT 1 BY block_height, event_index
    UNION ALL
    SELECT block_height, ifNull(toInt64(extrinsic_index), -1) AS xi, event_index, block_timestamp AS at, asset_id, amount, '' AS who
    FROM price_data.transfer_activity_by_time
    WHERE event_name = 'Currencies.Transferred' AND startsWith(to_account, '0x7369626c') AND ${ANCHORED_LEG_WINDOW}
      AND block_height IN (SELECT block_height FROM sending_blocks)
    LIMIT 1 BY block_height, event_index
  ),
  legs AS (
    SELECT at, asset_id, amount FROM (
      SELECT l.at AS at, l.asset_id AS asset_id, l.amount AS amount, s.legs AS legs,
             row_number() OVER (PARTITION BY l.block_height, l.xi, l.amount ORDER BY l.event_index) AS nth
      FROM left_here l INNER JOIN stated_legs s ON s.block_height = l.block_height AND s.xi = l.xi AND s.amount = l.amount
    ) WHERE nth <= legs
    UNION ALL
    SELECT last.1, last.2, last.3 FROM (
      SELECT argMax((at, asset_id, amount), event_index) AS last
      FROM left_here
      WHERE who != '' AND amount != '0' AND NOT match(who, '${RESERVED_ACCOUNT}') AND (block_height, xi) IN (SELECT block_height, xi FROM by_executor)
      GROUP BY block_height, xi, who
    )
    UNION ALL
    SELECT block_timestamp AS at, asset_id, amount
    FROM (SELECT block_timestamp, asset_id, amount FROM price_data.xcm_arrivals FINAL WHERE ${ANCHORED_LEG_WINDOW})
  )
SELECT toString(sum(toDecimal256(l.amount, 0) * toDecimal256(${freshCloseSql('p', 'l.at')}, 12) / ${amountUnitSql('l.asset_id')})) AS total_usd,
       count() AS transfers
FROM legs l
ASOF LEFT JOIN ${priceSourceSql()} p ON p.asset_id = ${priceAliasSql('l.asset_id')} AND p.price_time <= l.at`
}

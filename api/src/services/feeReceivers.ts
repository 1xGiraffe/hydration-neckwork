import type { ClickHouseClient } from '../db/client.ts'

// Which account a fee stream pays, block by block (clickhouse/schema/033_fee_receivers.sql).
//
// Governance can point a stream at an account of its own (`Parameters.FeeReceiverSet`) and
// back. The runtime's own receiver keeps counting while another one is set: a transaction
// fee the set receiver cannot take falls back to the treasury. So a reader accepts the
// runtime's account always, and the set receiver for the blocks it was in force.
//
// Omnipool's two streams (`OmnipoolAsset`, `OmnipoolProtocol`) need no reading here: each
// fee leg of a trade names its recipient itself.

export type FeeReceiverStream = 'Transaction' | 'IceMatched'

/** A receiver and the blocks it was in force in. Both ends count: the block of a change holds fees paid to either account. */
export interface FeeReceiverPeriod { stream: string; receiver: string; fromBlock: number; toBlock: number }

const OPEN_END = 4_294_967_295

/** One row per set receiver: `stream`, `receiver`, `from_block`, `to_block`. */
export const FEE_RECEIVER_PERIODS_SQL = `SELECT stream, receiver, block_height AS from_block, next_block AS to_block
    FROM (
      SELECT stream, receiver, block_height,
             leadInFrame(block_height, 1, toUInt32(${OPEN_END})) OVER (PARTITION BY stream ORDER BY block_height, event_index ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING) AS next_block
      FROM price_data.fee_receiver_changes FINAL
    )
    WHERE receiver != ''`

/** Whether `accountSql` is the stream's set receiver at `block_height` of the row being read. */
export function isSetFeeReceiverSql(stream: FeeReceiverStream, accountSql: string): string {
  return `arrayExists(p -> p.1 = ${accountSql} AND block_height BETWEEN p.2 AND p.3,
        (SELECT groupArray((receiver, from_block, to_block)) FROM (${FEE_RECEIVER_PERIODS_SQL}) WHERE stream = '${stream}'))`
}

/** CTE `fee_receivers`: every period as one array of (from, to, hash). The hash leaves out where a period ends, so closing one re-values no earlier hour. */
export const FEE_RECEIVER_INPUTS_CTE = `fee_receivers AS (
      SELECT groupArray((from_block, to_block, cityHash64(stream, receiver, from_block))) AS periods
      FROM (${FEE_RECEIVER_PERIODS_SQL})
    )`

/** One fingerprint of the receivers in force somewhere in the blocks `minSql`..`maxSql` (over FEE_RECEIVER_INPUTS_CTE), 0 for none. */
export function feeReceiversFingerprintSql(minSql: string, maxSql: string): string {
  return `arrayReduce('groupBitXor', arrayMap(p -> p.3, arrayFilter(p -> p.1 <= ${maxSql} AND p.2 >= ${minSql}, (SELECT periods FROM fee_receivers))))`
}

export async function loadFeeReceiverPeriods(client: ClickHouseClient): Promise<FeeReceiverPeriod[]> {
  const res = await client.query({ query: `-- fee-receiver-periods\n${FEE_RECEIVER_PERIODS_SQL}`, format: 'JSONEachRow' })
  return (await res.json<{ stream: string; receiver: string; from_block: number; to_block: number }>())
    .map(r => ({ stream: r.stream, receiver: r.receiver, fromBlock: Number(r.from_block), toBlock: Number(r.to_block) }))
}

/** The accounts governance had set for the stream in this block; empty while the runtime's own receiver stands alone. */
export function setFeeReceivers(periods: readonly FeeReceiverPeriod[], stream: FeeReceiverStream, block: number): Set<string> {
  return new Set(periods.filter(p => p.stream === stream && p.fromBlock <= block && block <= p.toBlock).map(p => p.receiver))
}

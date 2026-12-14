import type { ClickHouseClient } from '../../db/client.ts'
import { cached } from '../../services/cache.ts'

// The two heads the trade feed's cursor is judged against, from this process's own
// ClickHouse reads (both metadata-scale, held 2 s):
//   - `head`: the newest block raw ingestion has reached — no cursor can name a block
//     above it;
//   - `settled`: the newest block every source of the trade family has demonstrably
//     reached — the head clamped to the newest block raw_events and raw_evm_logs (the
//     concentrated-liquidity swaps' source, inserted on its own) each hold, over the last
//     2,000 blocks. The explorer applies the same watermark to the block ceilings it
//     accepts (activitySettledHead); a cursor within TRADE_CURSOR_LIVE_BLOCKS of it is
//     read from the live, head-keyed feed instead, where a row that lands late still
//     appears.
export interface TradeFeedHeads { head: number; settled: number }

export function tradeFeedHeads(client: ClickHouseClient): Promise<TradeFeedHeads> {
  return cached('public:trade-feed-heads', 2_000, async () => {
    const stateRes = await client.query({
      query: `SELECT argMax(last_block, updated_at) AS head FROM price_data.raw_ingestion_state WHERE pipeline_id = 'raw-live'`,
      format: 'JSONEachRow',
    })
    const head = Number((await stateRes.json<{ head: number | string | null }>())[0]?.head ?? 0)
    const lo = Math.max(0, head - 2_000)
    const res = await client.query({
      query: `SELECT (SELECT max(block_height) FROM price_data.raw_events WHERE block_height > {lo:UInt32} AND block_height <= {hi:UInt32}) AS ev,
                     (SELECT max(block_height) FROM price_data.raw_evm_logs WHERE block_height > {lo:UInt32} AND block_height <= {hi:UInt32}) AS evm`,
      query_params: { lo, hi: head }, format: 'JSONEachRow',
    })
    const row = (await res.json<{ ev: number | string | null; evm: number | string | null }>())[0]
    const ev = Number(row?.ev ?? 0), evm = Number(row?.evm ?? 0)
    return { head, settled: Math.min(head, ev > 0 ? ev : lo, evm > 0 ? evm : lo) }
  })
}

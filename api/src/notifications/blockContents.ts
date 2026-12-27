import type { ClickHouseClient } from '../db/client.ts'

// What a few new blocks hold, by event name and log topic: enough to tell which kinds of
// alert could have a row in them. Most blocks hold nothing but their own bookkeeping, and
// a head pass (evaluator.ts runHeadPass) runs on every one of them, so it asks this first
// and reads a source only when the blocks can hold one of its rows.

export interface BlockContents {
  /** The newest of the blocks whose events are visible; the window's start when none is. */
  to: number
  events: ReadonlySet<string>
  /** First topics of the EVM logs in the blocks. */
  topics: ReadonlySet<string>
}

// The events a block carries when nobody did anything in it.
const BOOKKEEPING_EVENTS: ReadonlySet<string> = new Set([
  'System.ExtrinsicSuccess', 'RelayChainInfo.CurrentBlockNumbers', 'Treasury.UpdatedInactive',
])

/** Whether anything happened in the blocks beyond their own bookkeeping. */
export const holdsActivity = (contents: BlockContents): boolean =>
  [...contents.events].some(name => !BOOKKEEPING_EVENTS.has(name))

export const holdsAny = (held: ReadonlySet<string>, wanted: Iterable<string>): boolean => {
  for (const name of wanted) if (held.has(name)) return true
  return false
}

export async function readBlockContents(client: ClickHouseClient, window: { from: number; to: number }): Promise<BlockContents> {
  const query_params = { from: window.from, to: window.to }
  const events = await client.query({
    query: `SELECT event_name, max(block_height) AS top
            FROM price_data.raw_events
            WHERE block_height > {from:UInt32} AND block_height <= {to:UInt32}
            GROUP BY event_name`,
    query_params, format: 'JSONEachRow',
  })
  const rows = await events.json<{ event_name: string; top: number | string }>()
  const names = new Set(rows.map(r => r.event_name))
  const contents = { to: rows.reduce((top, r) => Math.max(top, Number(r.top)), window.from), events: names }
  // Every log of the chain is an EVM.Log event of its block too.
  if (!names.has('EVM.Log')) return { ...contents, topics: new Set() }
  const logs = await client.query({
    query: `SELECT DISTINCT ifNull(topic0, '') AS topic0
            FROM price_data.raw_evm_logs
            WHERE block_height > {from:UInt32} AND block_height <= {to:UInt32}`,
    query_params, format: 'JSONEachRow',
  })
  return { ...contents, topics: new Set((await logs.json<{ topic0: string }>()).map(r => r.topic0)) }
}

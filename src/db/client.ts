import { createClient } from '@clickhouse/client'
import { config } from '../config.js'

/**
 * For a lone writer that never has two inserts into one table open, each already a whole
 * batch: the server's async-insert buffer (on by default) finds nothing to merge them with
 * and only holds each for its busy timeout (about 50 ms) before writing the same part. The
 * acknowledgement means the same either way: the rows are written.
 */
export const LONE_WRITER_SETTINGS = { async_insert: 0 } as const

/**
 * The workload the live followers run in: their statements and the views their inserts push
 * into go ahead of everything else when the server is short of CPU. Everything else names
 * none and runs in `default` (clickhouse/schema/032_workloads.sql). A server that defines
 * no workloads takes the name and does nothing with it.
 */
export const LIVE_WORKLOAD = { workload: 'live' } as const

export function createClickHouseClient(settings: Partial<typeof LONE_WRITER_SETTINGS & typeof LIVE_WORKLOAD> = {}) {
  return createClient({
    url: config.CLICKHOUSE_URL,
    database: config.CLICKHOUSE_DB,
    username: config.CLICKHOUSE_USER,
    password: config.CLICKHOUSE_PASSWORD,
    clickhouse_settings: {
      do_not_merge_across_partitions_select_final: 1,
      ...settings,
    },
  })
}

/**
 * Memory and thread ceilings for an ad-hoc pass over raw history.
 *
 * Every such query runs against the SAME ClickHouse the live deployment serves
 * from, so it has to be bounded BEFORE it is run — writing nothing does not make
 * it safe. Unbounded, a full-history pass over raw_extrinsics/raw_events reaches
 * most of the host's memory; the next container to allocate then trips the kernel's global OOM
 * killer, which takes ClickHouse and every service on the box with it. The same
 * work bounded stays near 3 GiB.
 *
 * These are the ceiling only — a caller still owes the query a partition- or
 * sort-key predicate and, for a full sweep, block-range chunking.
 */
export const BOUNDED_QUERY_SETTINGS = { max_memory_usage: '3000000000', max_threads: 4 } as const

export type { ClickHouseClient } from '@clickhouse/client'

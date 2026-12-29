import { AsyncLocalStorage } from 'node:async_hooks'
import { Readable } from 'node:stream'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { createClient, ResultSet, type ClickHouseClient } from '@clickhouse/client'
import { config } from '../config.ts'
import { assertQueryParamsFit } from './queryParams.ts'
import { queryTag } from '../services/queryTag.ts'
import { currentRequestLimiter, currentRouteTag } from './admission.ts'

// Every insert the api sends holds the whole batch it has to write and waits for it, so
// the server's insert queue has nothing to add to it: it would only hold the rows back
// until its flush timer runs out. `async_insert: 0` writes them at once.
const INSERT_SETTINGS = { async_insert: 0 } as const

// The per-query settings every API read runs under. Exported so a test can pin
// the limits the request paths depend on.
export const API_CLICKHOUSE_SETTINGS = {
  do_not_merge_across_partitions_select_final: 1,
  // Fairness under concurrency: the host runs multiple workloads, so one API
  // query must not fan out across every core or
  // build an unbounded join hash table. Well-formed API queries stay far
  // below both caps; the caps stop a regression from starving the host.
  max_threads: 8,
  max_memory_usage: '4000000000',
  max_execution_time: 20,
  max_result_rows: '100000',
  result_overflow_mode: 'throw',
  // A tag page interpolates its members' account list into SQL, 68 bytes each and
  // several copies per statement; the 730-member xyk-pools tag ran past the 256 KiB
  // default and answered 500. The accounts ranking names every Looper position with its
  // owner, some 250 bytes each. The ceiling only sizes the parser buffer.
  max_query_size: '16777216',
  ...INSERT_SETTINGS,
} as const

/** The settings of the maintenance client (createLongOpClickHouseClient). */
export const LONG_OP_CLICKHOUSE_SETTINGS = {
  max_threads: 4,
  max_insert_threads: '2',
  max_memory_usage: '3000000000',
  max_bytes_before_external_group_by: '1000000000',
  max_bytes_before_external_sort: '1000000000',
  max_execution_time: 3600,
  ...INSERT_SETTINGS,
} as const

export function createClickHouseClient() {
  return drainQueryResponses(createClient({
    url: config.clickhouse.url,
    database: config.clickhouse.database,
    username: config.clickhouse.user,
    password: config.clickhouse.password,
    request_timeout: 25_000,
    clickhouse_settings: { ...API_CLICKHOUSE_SETTINGS },
  }))
}

// For multi-minute maintenance statements (historical backfill INSERT…SELECTs):
// the default client's short request timeout would abort them mid-flight. These
// jobs still get hard memory/thread caps and spill large groups to disk so a
// background rebuild cannot starve live requests or indexers.
export function createLongOpClickHouseClient() {
  return drainQueryResponses(createClient({
    url: config.clickhouse.url,
    database: config.clickhouse.database,
    username: config.clickhouse.user,
    password: config.clickhouse.password,
    request_timeout: 3_600_000,
    clickhouse_settings: { ...LONG_OP_CLICKHOUSE_SETTINGS },
  }))
}

// For schema bootstrap on a fresh ClickHouse server: `000_database.sql` creates
// the `price_data` database and every schema statement is fully qualified with
// it, so bootstrap must connect without selecting `price_data` (it doesn't
// exist yet). Binds to ClickHouse's built-in `default` database instead.
export function createDefaultDatabaseClickHouseClient() {
  return drainQueryResponses(createClient({
    url: config.clickhouse.url,
    database: 'default',
    username: config.clickhouse.user,
    password: config.clickhouse.password,
  }))
}

// Every query response is read to its END before the ResultSet reaches the caller.
//
// The node client hands back a ResultSet over the live HTTP response, and the pooled
// socket under it (`max_open_connections`, 10 per process) returns to the pool only
// once that body has been consumed. The readers here await a Promise.all of a dozen
// queries and only then call .json() on each — so with the pool full, the responses
// that had already arrived sat unread and pinned exactly the sockets the remaining
// queries were queued for. Nothing moved until ClickHouse's keep_alive_timeout (10s)
// closed the idle connections: a cold block page measured 20.3s as three waves of
// four 4ms queries, ten seconds apart. And a result no caller ever read — the
// surviving siblings of a Promise.all whose one member threw — pinned its socket for
// good; six of those left the process a pool of four (179 "socket was closed or
// ended before the response was fully read" warnings in 26 hours).
//
// Draining here bounds a socket's life to the query's own duration, whatever the
// caller does with the result afterwards. The bytes are the ones .json() would have
// buffered anyway, and the result handed back is the library's own ResultSet over
// that buffer, so .json()/.text() — including the exception-at-end-of-body
// detection — behave exactly as before. Every read in this codebase is JSONEachRow
// through .json() and nothing calls .stream(), so no consumer needs the live stream.
// ClickHouse logs a parameterised statement in its formatted form, comments
// stripped, so a read's leading `-- tag` comment never reaches system.query_log.
// Every parameterised read carries it as `log_comment` instead, unless the caller
// named one itself. A read with no tag of its own takes the tag of the scope it runs
// in (withQueryLogComment), so a background pass's whole fan-out — cache fills it
// triggered included — can be attributed in the log.
const logCommentScope = new AsyncLocalStorage<string>()

/** Runs `fn` with every read it starts that names no tag of its own logged under `tag`. */
export function withQueryLogComment<T>(tag: string, fn: () => T): T {
  return logCommentScope.run(tag, fn)
}

// A read a request started is prefixed with its route (db/admission.ts
// registerRouteLogComment), `<route> | <tag>`, so `splitByString(' | ', log_comment)[1]`
// ranks reads by route and the statement's own tag still names it.
export function withLogComment<P extends { query: string; query_params?: unknown; clickhouse_settings?: object }>(params: P): P {
  const own = (params.clickhouse_settings as { log_comment?: string } | undefined)?.log_comment
  const tag = own || ((params.query_params == null ? undefined : queryTag(params.query)) ?? logCommentScope.getStore())
  const route = currentRouteTag()
  const comment = route ? (tag ? `${route} | ${tag}` : route) : tag
  if (!comment || comment === own) return params
  return { ...params, clickhouse_settings: { ...params.clickhouse_settings, log_comment: comment } }
}

//
// A large body of rows goes to the parser in slices with a turn of the event loop between
// them, so a result of many megabytes does not hold up every other request while it is
// parsed; the parser joins a row cut by a slice. One that ends in an exception (a carriage
// return before a line's end, which JSON always escapes) goes whole: the exception is read
// from the chunk that carries it.
const BODY_SLICE_BYTES = 256 * 1024
async function* bodySlices(text: string): AsyncGenerator<Buffer> {
  const body = Buffer.from(text, 'utf8')
  const step = text.includes('\r\n') ? Math.max(body.length, 1) : BODY_SLICE_BYTES
  yield body.subarray(0, step)
  for (let at = step; at < body.length; at += step) {
    await nextTurn()
    yield body.subarray(at, at + step)
  }
}
export function drainQueryResponses(client: ClickHouseClient): ClickHouseClient {
  const query = client.query.bind(client)
  client.query = (async (params: Parameters<ClickHouseClient['query']>[0]) => {
    assertQueryParamsFit(params.query_params)
    // A read a request started takes one of the request slots (db/admission.ts)
    // for as long as its socket is busy, which is until the body is drained.
    const release = await currentRequestLimiter()?.acquire()
    let text: string
    let live: Awaited<ReturnType<typeof query>>
    try {
      live = await query(withLogComment(params))
      text = await live.text()
    } finally {
      release?.()
    }
    return ResultSet.instance({
      stream: Readable.from(params.format === 'JSONEachRow' ? bodySlices(text) : [Buffer.from(text, 'utf8')]),
      format: params.format ?? 'JSON',
      query_id: live.query_id,
      response_headers: live.response_headers,
      log_error: error => console.error('[clickhouse] result set error', error.message),
    })
  }) as ClickHouseClient['query']
  // Commands bind parameters the same way (a DELETE … IN {gkeys:Array(String)}, an
  // INSERT … SELECT over a block range), so they get the same named, pre-send guard.
  if (typeof client.command === 'function') {
    const command = client.command.bind(client)
    client.command = (async (params: Parameters<ClickHouseClient['command']>[0]) => {
      assertQueryParamsFit(params.query_params)
      return command(params)
    }) as ClickHouseClient['command']
  }
  return client
}

export type { ClickHouseClient } from '@clickhouse/client'

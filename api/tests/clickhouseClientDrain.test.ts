import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { ResultSet, type ClickHouseClient } from '@clickhouse/client'
import { drainQueryResponses } from '../src/db/client.ts'

// The pooled socket under a query response goes back to the pool only when the
// body has been read to its end. Every caller in this codebase awaits a
// Promise.all of several queries and only THEN reads each result — so with the
// pool full, the responses that did arrive sat unread and pinned the sockets the
// remaining queries were queued for, until ClickHouse's 10s keep_alive_timeout
// closed them (measured live: a cold block page = an exact multiple of ten
// seconds). A result a caller never read at all pinned its socket for good.
//
// The source stream stands in for that socket: it must be fully read before the
// caller gets the result, and whatever the caller then does with it.
const rows = [{ block_height: 14330461, event_index: 6 }, { block_height: 14330461, event_index: 7 }]
const body = rows.map(r => JSON.stringify(r)).join('\n') + '\n'

function clientOver(source: Readable): ClickHouseClient {
  return {
    query: async (params: { format?: string }) =>
      ResultSet.instance({ stream: source, format: (params.format ?? 'JSON') as 'JSONEachRow', query_id: 'q-1', log_error: () => {}, response_headers: {} }),
  } as unknown as ClickHouseClient
}

describe('drainQueryResponses', () => {
  it('reads the whole response before the caller sees the result', async () => {
    const source = Readable.from([Buffer.from(body)])
    const client = drainQueryResponses(clientOver(source))
    const result = await client.query({ query: 'SELECT 1', format: 'JSONEachRow' })
    expect(source.readableEnded).toBe(true)
    expect(await result.json()).toEqual(rows)
  })

  it('drains the response even when the caller never reads it', async () => {
    const source = Readable.from([Buffer.from(body)])
    const client = drainQueryResponses(clientOver(source))
    await client.query({ query: 'SELECT 1', format: 'JSONEachRow' })
    expect(source.readableEnded).toBe(true)
  })

  it('keeps the result set\'s identity and raw text', async () => {
    const client = drainQueryResponses(clientOver(Readable.from([Buffer.from(body)])))
    const result = await client.query({ query: 'SELECT 1', format: 'JSONEachRow' })
    expect(result.query_id).toBe('q-1')
    expect(await result.text()).toBe(body)
  })
})

// A body of rows is handed to the library's parser in slices with a turn of the event loop
// between them: the rows, their order and a failed body must read as they do whole.
describe('a large body of rows', () => {
  const large = Array.from({ length: 30_000 }, (_, i) => ({ i, name: `zażółć 漢字 🌊\r\n"${i}"`, amount: String(10n ** 30n + BigInt(i)) }))
  const text = large.map(r => JSON.stringify(r)).join('\n') + '\n'
  const over = (sent: string, headers: Record<string, string> = {}) => {
    const set = () => ResultSet.instance({ stream: Readable.from([Buffer.from(sent)]), format: 'JSONEachRow', query_id: 'q-1', log_error: () => {}, response_headers: headers })
    const drained = drainQueryResponses({ query: async () => set() } as unknown as ClickHouseClient)
    return { whole: () => set().json(), sliced: async () => (await drained.query({ query: 'SELECT 1', format: 'JSONEachRow' })) }
  }

  it('parses to the same rows, letting other work run meanwhile', async () => {
    const result = await over(text).sliced()
    let turns = 0, done = false
    const other = () => { turns++; if (!done) setImmediate(other) }
    setImmediate(other)
    const got = await result.json()
    done = true
    expect(got).toEqual(large)
    expect(turns).toBeGreaterThan(5)
    await expect(result.json()).rejects.toThrow('already consumed')
  })

  it('reads as text byte for byte, and drops an unfinished last row as the library does', async () => {
    expect(await (await over(text).sliced()).text()).toBe(text)
    const cut = text.slice(0, -5)
    expect(await (await over(cut).sliced()).json()).toEqual(await over(cut).whole())
  })

  it('raises an exception the server wrote behind the rows', async () => {
    const tag = 'abcdefghijklmnop', message = 'Code: 241. DB::Exception: Memory limit exceeded. (MEMORY_LIMIT_EXCEEDED)\n'
    const failed = over(`${text}\r\n__exception__\r\n${tag}\n${message}${message.length} ${tag}\r\n__exception__\r\n`, { 'x-clickhouse-exception-tag': tag })
    const whole = await failed.whole().catch((e: Error) => e) as Error
    expect(whole).toBeInstanceOf(Error)
    await expect((await failed.sliced()).json()).rejects.toThrow(whole.message)
  })
})

describe('the param byte guard on commands', () => {
  it('refuses an oversized bound parameter before a command is sent, naming it', async () => {
    const sent: unknown[] = []
    const client = drainQueryResponses({ query: async () => null, command: async (p: unknown) => { sent.push(p); return {} } } as unknown as ClickHouseClient)
    const gkeys = Array.from({ length: 3_000 }, (_, i) => '0x' + i.toString(16).padStart(64, '0'))
    await expect(client.command({ query: 'DELETE FROM t WHERE gkey IN {gkeys:Array(String)}', query_params: { gkeys } })).rejects.toThrow(/"gkeys"/)
    expect(sent).toEqual([])
    await client.command({ query: 'DELETE FROM t WHERE gkey IN {gkeys:Array(String)}', query_params: { gkeys: gkeys.slice(0, 10) } })
    expect(sent).toHaveLength(1)
  })
})

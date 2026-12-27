// Cursor paging of the two live rivers (services/revenueService.ts getRevenueFlow
// and getUserRevenueFlow) over a tail of rows ordered by (block, event, leg).
//
// The cursor keeps TWO positions, because the tail's rows become visible in two
// ways: most with their block's ingest, the Uniswap v3 fee legs a few seconds
// later, when the uniswap_v3_legs derivation has written them. With one position,
// the rows served meanwhile would carry it past a leg that is not there yet, and
// that leg would never be served. A v3 row is served only up to `v3Ready`, the
// block below which no v3 leg is missing, so its own position never passes one
// either: every row is served once, whenever it lands.

/** A position in the tail: (block, event, leg); a row is after it when its triple is greater. */
export type FlowKey = readonly [block: number, event: number, leg: number]
/** The cursor's two positions: the rows visible with their block, and the late-written Uniswap v3 rows. */
export interface FlowCursor { main: FlowKey; v3: FlowKey }

/** What the paging reads of a row; block_timestamp is ClickHouse's UTC text. */
export interface FlowRow { stream: string; block_height: number; block_timestamp: string; event_index: number; leg_index: number }

const MAX_EVENT = 4_294_967_295
const MAX_LEG = 65_535
/** The position just before `block`: every row of the block (event 0 included) is after it. */
export const beforeBlock = (block: number): FlowKey => (block > 0 ? [block - 1, MAX_EVENT, MAX_LEG] : [0, 0, -1])

const KEY = String.raw`(\d{1,10})-(\d{1,10})-(\d{1,5})`
const formatKey = ([block, event, leg]: FlowKey): string => `${block}-${Math.max(0, event)}-${Math.max(0, leg)}`

/** The opaque cursor string "<prefix>.<block>-<event>-<leg>.<block>-<event>-<leg>" (main, then v3); the prefix tells the rivers' cursors apart. */
export const formatFlowCursor = (prefix: string, c: FlowCursor): string => `${prefix}.${formatKey(c.main)}.${formatKey(c.v3)}`

/** The cursor formatFlowCursor wrote under `prefix`; null for anything else. */
export function parseFlowCursor(prefix: string, s: string): FlowCursor | null {
  const m = new RegExp(`^${prefix}\\.${KEY}\\.${KEY}$`).exec(s)
  if (!m) return null
  const n = m.slice(1).map(Number)
  if (n[1] > MAX_EVENT || n[4] > MAX_EVENT || n[2] > MAX_LEG || n[5] > MAX_LEG) return null
  return { main: [n[0], n[1], n[2]], v3: [n[3], n[4], n[5]] }
}

/** A single position "<block>-<event>-<leg>", read as both: what a cursor with one position covered. */
export function parsePlainFlowCursor(s: string): FlowCursor | null {
  const m = new RegExp(`^${KEY}$`).exec(s)
  if (!m) return null
  const key: FlowKey = [Number(m[1]), Number(m[2]), Number(m[3])]
  return { main: key, v3: key }
}

const compareKeys = (a: FlowRow, b: FlowRow): number =>
  a.block_height - b.block_height || a.event_index - b.event_index || a.leg_index - b.leg_index

const afterKey = (row: FlowRow, [b, e, l]: FlowKey): boolean =>
  row.block_height !== b ? row.block_height > b : row.event_index !== e ? row.event_index > e : row.leg_index > l

const rowTime = (row: FlowRow): number => Math.floor(Date.parse(`${row.block_timestamp.replace(' ', 'T')}Z`) / 1000)

export interface FlowPageInput<R extends FlowRow> {
  rows: readonly R[]
  /** The tail's newest block time (unix s): the seed's anchor; null for an empty tail. */
  newestSeconds: number | null
  /** Null seeds the river with the `seedSeconds` before `newestSeconds`. */
  cursor: FlowCursor | null
  seedSeconds: number
  head: number
  /** The stream whose rows page on the v3 position. */
  v3Stream: string
  /** The highest block at or below which every v3 swap has its fee leg written. */
  v3Ready: number
  limit: number
}

/**
 * One page of rows and the next cursor (PURE). Without a cursor the river is
 * seeded from the tail's newest seconds — anchored on the tail's newest row, not
 * on the wall clock, since rows land most of a minute after their block — or, for
 * an empty tail, from just before the head block. Then: each row after the main
 * position, and each v3 row after the v3 position at or below `v3Ready`, in
 * (block, event, leg) order, the FIRST `limit` of them; rows sharing the last
 * one's triple (two streams of one event) come with it, since the cursor cannot
 * stand between them. Each position moves to the last row of its kind returned,
 * so nothing is skipped and nothing repeats.
 */
export function pageFlow<R extends FlowRow>(input: FlowPageInput<R>): { rows: R[]; cursor: FlowCursor } {
  const isV3 = (r: FlowRow): boolean => r.stream === input.v3Stream
  let cursor = input.cursor
  if (!cursor) {
    const floor = input.newestSeconds == null ? null : input.newestSeconds - input.seedSeconds
    const first = floor == null ? undefined : input.rows.find(r => rowTime(r) > floor)
    const start = beforeBlock(first ? first.block_height : input.head)
    cursor = { main: start, v3: start }
  }
  const { main, v3 } = cursor
  const eligible = input.rows
    .filter(r => (isV3(r) ? r.block_height <= input.v3Ready && afterKey(r, v3) : afterKey(r, main)))
    .sort((a, b) => compareKeys(a, b) || (a.stream < b.stream ? -1 : a.stream > b.stream ? 1 : 0))
  let end = Math.min(input.limit, eligible.length)
  while (end > 0 && end < eligible.length && compareKeys(eligible[end - 1], eligible[end]) === 0) end += 1
  const page = eligible.slice(0, end)
  const lastOf = (v3Kind: boolean): FlowKey | null => {
    for (let i = page.length - 1; i >= 0; i -= 1) {
      const r = page[i]
      if (isV3(r) === v3Kind) return [r.block_height, r.event_index, r.leg_index]
    }
    return null
  }
  return { rows: page, cursor: { main: lastOf(false) ?? main, v3: lastOf(true) ?? v3 } }
}

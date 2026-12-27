import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { BlockClock } from '../src/services/blockClock.ts'
import { MONDAY_ANCHOR_SEC, makeBucketing, type Bucketing } from '../src/services/bucketLadder.ts'
import { HOUR_CLOSE_SQL, balanceBucketsSql, hourCloseCut, hourCloseOf, hourClosesFit, reserveIndexBucketsSql, type HourCloseCut } from '../src/services/hourCloses.ts'

const H = 3_600
const T0 = 1_780_000_000 - (1_780_000_000 % (7 * 86_400)) // an hour mark, and a 7-day lattice point

/** bk.ofTs's SQL, evaluated: intDiv truncates toward zero, then clamps to [0, N]. */
const sqlBucket = (bk: Bucketing, ts: number): number => Math.min(bk.N, Math.max(0, Math.trunc((ts - bk.t0 - 1) / bk.step)))
const expectSqlIs = (bk: Bucketing, expr: string) => expect(bk.ofTs(expr)).toBe(
  `toUInt32(least(greatest(intDiv(toInt64(toUnixTimestamp(${expr})) - ${bk.t0} - 1, ${bk.step}), 0), ${bk.N}))`)

/** A chain of one block every `every` seconds from T0 - 30 days, its clock built as blockClock.load does. */
function chain(blocks: number, every: number, first = T0 - 30 * 86_400) {
  const ts = (h: number) => first + (h - 1) * every
  const hours: number[] = [], heights: number[] = [], atMark: number[] = []
  for (let h = 1; h <= blocks; h++) {
    const mark = Math.floor(ts(h) / H) * H
    if (hours[hours.length - 1] !== mark) { hours.push(mark); heights.push(h); atMark.push(0) }
    heights[heights.length - 1] = h
    if (ts(h) === mark) atMark[atMark.length - 1] = h
  }
  const clock: BlockClock = { hours, heights, atMark, lastTime: ts(blocks), builtAt: 0 }
  return { ts, clock, head: blocks }
}

describe('hour-close bucketing', () => {
  it('states the hour the views key by', () => {
    const schema = readFileSync(new URL('../../clickhouse/schema/027_hour_closes.sql', import.meta.url), 'utf8')
    expect(schema.match(new RegExp(`${HOUR_CLOSE_SQL.replace(/[()]/g, '\\$&')} AS hour`, 'g'))?.length).toBe(2)
    expect(HOUR_CLOSE_SQL).toBe('toStartOfHour(block_timestamp - toIntervalSecond(1))')
    expect(hourCloseOf(T0)).toBe(T0 - H)
    expect(hourCloseOf(T0 + 1)).toBe(T0)
    expect(hourCloseOf(T0 + H)).toBe(T0)
  })

  // Buckets are (start, end]: the observation stamped exactly on a boundary belongs to the
  // bucket that boundary ENDS. A close's bucket is its end instant's, so every observation
  // must land in the bucket of the hour it closes — at, just before and just after every mark.
  it('puts every observation in its own bucket at exact hour boundaries, on every ladder step', () => {
    for (const step of [H, 3 * H, 6 * H, 86_400, 5 * 86_400, 7 * 86_400]) {
      for (const anchorSec of [0, MONDAY_ANCHOR_SEC]) {
        const { clock } = chain(2, 6)
        const bk = makeBucketing(clock, T0 + 5 * H + 17, T0 + 40 * step + 123, 1, 10_000, H, { stepSec: step, anchorSec })
        expect(hourClosesFit(bk)).toBe(true)
        expectSqlIs(bk, 'hour + toIntervalHour(1)')
        let boundaryCases = 0
        for (let mark = bk.t0 - 3 * step; mark <= bk.t0 + (bk.N + 3) * step; mark += H) {
          for (const ts of [mark - 1, mark, mark + 1, mark + 1_799, mark + H - 1]) {
            const own = sqlBucket(bk, ts)
            expect(sqlBucket(bk, hourCloseOf(ts) + H), `${step}/${anchorSec}: ${ts}`).toBe(own)
            // The plain toStartOfHour key moves a mark-stamped observation into the NEXT bucket.
            if (ts === mark && (mark - bk.t0) % step === 0 && own < bk.N && mark > bk.t0) {
              expect(sqlBucket(bk, Math.floor(ts / H) * H + H)).toBe(own + 1)
              boundaryCases++
            }
          }
        }
        expect(boundaryCases).toBeGreaterThan(10)
      }
    }
  })

  it('refuses a grid whose boundaries are not hour marks', () => {
    const { clock } = chain(2, 6)
    const bk = makeBucketing(clock, T0, T0 + 10 * H, 1, 180, H, { stepSec: H, anchorSec: 1_800 })
    expect(hourClosesFit(bk)).toBe(false)
    expect(() => balanceBucketsSql("'a'", bk, 10, { sec: T0, height: 5 })).toThrow(RangeError)
    expect(() => reserveIndexBucketsSql(bk, 0, { sec: T0, height: 5 })).toThrow(RangeError)
    expect(balanceBucketsSql("'a'", bk, 10, null)).not.toContain('hour_closes')
  })
})

describe('hourCloseCut', () => {
  it('is the newest mark at or before the range end whose every block is at or below the cap', () => {
    const { ts, clock, head } = chain(20_000, 6)
    const end = ts(head)
    const lastIn = (mark: number) => Math.floor((mark - ts(1)) / 6) + 1
    const at = (mark: number) => ({ sec: mark, height: lastIn(mark) })
    expect(hourCloseCut(clock, end, head)).toEqual(at(Math.floor(end / H) * H))
    // A window ending mid-hour: the mark below its end block.
    expect(hourCloseCut(clock, ts(10_000), 10_000)).toEqual(at(Math.floor(ts(10_000) / H) * H))
    // A cap below the mark's at-or-before height walks back to the mark that fits.
    const capped = hourCloseCut(clock, end, 15_000)!
    expect(capped.height).toBe(lastIn(capped.sec))
    expect(capped.height).toBeLessThanOrEqual(15_000)
    expect(lastIn(capped.sec + H)).toBeGreaterThan(15_000)
    // A block stamped exactly on the mark is at or before it.
    const onMark = Math.floor(ts(12_345) / H) * H
    const h = (onMark - ts(1)) / 6 + 1
    expect(Number.isInteger(h)).toBe(true)
    expect(hourCloseCut(clock, onMark, h)).toEqual({ sec: onMark, height: h })
    expect(hourCloseCut(clock, onMark, h - 1)).toEqual({ sec: onMark - H, height: h - 600 })
  })

  it('never passes the clock\'s coverage, and is null with nothing to stand on', () => {
    const { ts, clock, head } = chain(2_000, 6)
    expect(hourCloseCut(clock, ts(head) + 10 * H, head + 5_000)?.sec).toBe(Math.floor(ts(head) / H) * H)
    expect(hourCloseCut({ hours: [], heights: [], builtAt: 0 }, T0, 100)).toBeNull()
    expect(hourCloseCut(clock, ts(1) - H, head)).toBeNull()
  })
})

// The readers' decomposition, evaluated in TS over a fixture: the old query (every
// observation at or below the cap, bucketed by its own timestamp, argMax per bucket)
// against the closes up to the cut (the view's argMax per hour over EVERY observation,
// later blocks and replays included) plus the observations after it, newest hour winning.
interface Obs { account: string; asset: string; block: number; ts: number; id: string; ingested: number; total: bigint }
const ver = (o: Obs) => [o.block, o.id, o.ingested] as const
const newer = (a: Obs, b: Obs): boolean => {
  const [x, y] = [ver(a), ver(b)]
  return x[0] !== y[0] ? x[0] > y[0] : x[1] !== y[1] ? x[1] > y[1] : x[2] > y[2]
}
function argMaxBy<K>(rows: Obs[], key: (o: Obs) => K): Map<string, Obs> {
  const out = new Map<string, Obs>()
  for (const o of rows) {
    const k = JSON.stringify(key(o))
    const cur = out.get(k)
    if (!cur || newer(o, cur)) out.set(k, o)
  }
  return out
}
const oldPath = (rows: Obs[], bk: Bucketing, maxb: number) => new Map([...argMaxBy(rows.filter(o => o.block <= maxb), o => [o.account, o.asset, sqlBucket(bk, o.ts)])]
  .map(([k, o]) => [k, o.total]))
function newPath(rows: Obs[], bk: Bucketing, maxb: number, cut: HourCloseCut | null) {
  const closes = [...argMaxBy(rows, o => [o.account, o.asset, hourCloseOf(o.ts)]).values()]
    .filter(o => cut != null && hourCloseOf(o.ts) < cut.sec)
  const tail = [...argMaxBy(rows.filter(o => (cut == null || (o.ts > cut.sec && o.block > cut.height)) && o.block <= maxb), o => [o.account, o.asset, hourCloseOf(o.ts)]).values()]
  const best = new Map<string, { hour: number; total: bigint }>()
  for (const o of [...closes, ...tail]) {
    const hour = hourCloseOf(o.ts)
    const k = JSON.stringify([o.account, o.asset, sqlBucket(bk, hour + H)])
    if (!best.has(k) || best.get(k)!.hour < hour) best.set(k, { hour, total: o.total })
  }
  return new Map([...best].map(([k, v]) => [k, v.total]))
}

describe('hour-close readers match the observation readers', () => {
  const { ts, clock, head } = chain(60_000, 6)
  // Two members of one tag, three assets; observations every ~7 blocks, several on exact
  // marks, several per block (the id breaks the tie), some past every cap, and the
  // replayed and corrected duplicates a raw re-ingest writes.
  const rows: Obs[] = []
  let n = 0
  for (let block = 2; block <= head; block += 7) {
    for (const account of ['a', 'b']) {
      if ((block + account.charCodeAt(0)) % 3 === 0) continue
      const asset = String(block % 3)
      rows.push({ account, asset, block, ts: ts(block), id: `event:${block % 5}`, ingested: 1, total: BigInt(++n) })
      if (block % 11 === 0) rows.push({ account, asset, block, ts: ts(block), id: `event:${(block % 5) + 1}`, ingested: 1, total: BigInt(++n) })
    }
  }
  for (let block = 601; block <= head; block += 600) { // on every hour mark (600 blocks of 6 s)
    expect(ts(block) % H).toBe(0)
    rows.push({ account: 'a', asset: '9', block, ts: ts(block), id: 'event:0', ingested: 1, total: BigInt(++n) })
  }
  const markAligned = rows.filter(o => o.ts % H === 0).length
  const replays = rows.filter((_, i) => i % 13 === 0).map(o => ({ ...o }))
  const corrections = rows.filter((_, i) => i % 17 === 0).map(o => ({ ...o, ingested: 2, total: o.total + 1_000_000n }))
  const all = [...rows, ...replays, ...corrections]

  it('has observations on exact hour marks', () => {
    expect(markAligned).toBeGreaterThan(50)
  })

  for (const [name, fromBlock, toBlock, budget] of [
    ['all-time to the head', 1, head, 180],
    ['a week ending mid-hour', 20_000, 20_000 + 7 * 14_400 / 10, 180],
    ['a day ending one block after a mark', 30_001, 44_402, 180],
    ['hourly buckets', 50_000, 59_999, 2_000],
  ] as const) {
    it(`${name}: identical buckets, the opening carry and the cap included`, () => {
      const maxb = Math.floor(toBlock)
      const bk = makeBucketing(clock, ts(fromBlock), ts(maxb), fromBlock, budget)
      const cut = hourCloseCut(clock, ts(maxb), maxb)
      expect(cut).not.toBeNull()
      const want = oldPath(all, bk, maxb)
      expect(newPath(all, bk, maxb, cut)).toEqual(want)
      // Raw alone (no cut) is the same reconstruction.
      expect(newPath(all, bk, maxb, null)).toEqual(want)
      // A replayed duplicate changes nothing; the correction is what both read.
      expect(newPath([...all, ...replays], bk, maxb, cut)).toEqual(want)
      expect(want.size).toBeGreaterThan(bk.N)
    })
  }

  it('builds the closes and raw arms on complementary bounds', () => {
    const bk = makeBucketing(clock, ts(1), ts(head), 1)
    const cut = { sec: T0, height: 4_321 }
    const sql = balanceBucketsSql("'a','b'", bk, head, cut)
    expect(sql).toContain(`hour < toDateTime(${T0})`)
    expect(sql).toContain(`block_timestamp > toDateTime(${T0}) AND block_height > 4321 AND block_height <= ${head}`)
    expect(sql).toContain(`${bk.ofTs('hour + toIntervalHour(1)')} AS b`)
    expect(sql).toContain(`${HOUR_CLOSE_SQL} AS hour`)
    expect(sql).toContain('argMax(bal, hour)')
    expect(sql).toContain('argMax(toUInt256OrZero(total), tuple(block_height, observation_id, ingested_at))')
    const raw = balanceBucketsSql("'a','b'", bk, head, null)
    expect(raw).not.toContain('account_balance_hour_closes')
    expect(raw).not.toContain('block_timestamp >')
    const res = reserveIndexBucketsSql(bk, 3, cut)
    expect(res).toContain(`toUInt32(greatest(3, ${bk.ofTs('hour + toIntervalHour(1)')}))`)
    expect(res).toContain(`hour < toDateTime(${T0})`)
    expect(res).toContain(`block_timestamp > toDateTime(${T0}) AND block_height > 4321`)
    // One merge per bucket, over the stored states and the tail's, on one ordering key.
    expect(res).toContain('toString(argMaxMerge(li)) AS liquidity_index')
    expect(res).toContain('hour, liquidity_index_state AS li')
    expect(res).toContain('argMaxState(liquidity_index, tuple(block_height, event_index, ingested_at)) AS li')
  })
})

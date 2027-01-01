import { isDeepStrictEqual } from 'node:util'
import { keccakAsHex } from '@polkadot/util-crypto'
import type { ClickHouseClient } from '../db/client.ts'
import { CORE_MM_MARKET, MM_MARKETS, assetIdFromMmAddress, displayDescriptor, isStableswapShareToken, priceAssetId, type ExplorerAsset } from './explorerAssets.ts'
import { cutoffHeightForWindow, indexedRawHead } from './explorerService.ts'
import { iso } from './isoTimestamp.ts'
import {
  DEVIATION_RULES, DeviationTracker, JITTER_RULES, jitterEpisodes,
  type FeedStep, type Movement, type Side,
} from './oracleBands.ts'
import { decodeIntentUpdate, decodeOracleUpdate, decodePriceUpdated, ORACLE_TOPICS } from './oracleDecode.ts'
import { GAS_RULES, oracleSenders, senderRow, type BalancePoint, type OracleSenderRow } from './oracleSenders.ts'
import { feedIdsOf, getOraclesOverview, parseFeedParam, type OraclesOverview, type OracleSourceRef } from './oracleService.ts'

// The oracle watch behind the "Oracle prices" of the security and oracles pages and the
// security alerts' `oracle`, `jitter`, `silent` and `gas` events: every price a money market
// or a pool's peg takes from an oracle against the price trades set, minute by minute, the
// back and forth of the feeds that are meant to be calm, the feeds in use that have stopped,
// and how long the gas of the accounts sending them lasts. What counts as out of line is
// oracleBands.ts, as low on gas oracleSenders.ts; this module feeds them.
//
// Everything is read from what is indexed — the oracle prices of every block a price
// moved in (`raw_money_market_oracle_prices`, plus an hourly row either way), the market
// prices of every block (`prices`) and the feeds' own logs — up to the newest block BOTH
// pipelines hold, and only minutes that have ended. So the history replayed at start and
// the tail read since are one series, and a restart ends in the state the last process
// was in. It holds no chain state and never reads the node.

/** The replayed history: a week to take the usual range from, and a week to judge. */
const HISTORY_SEC = 2 * DEVIATION_RULES.rangeSec
/** How long the prices and feeds to watch are kept before the overview names them again. */
const SUBJECTS_TTL_MS = 10 * 60_000
/** The tail is read at most this often. */
const REFRESH_MS = 15_000
const RETRY_MS = 60_000
/** The oracle table has a row per reserve at least hourly; past this the last one says nothing. */
const ORACLE_ROW_MAX_AGE_SEC = 2 * 3600
/** How often the senders' balances are read, and how far back. */
const SENDERS_EVERY_SEC = 300
const SENDERS_HISTORY_HOURS = 2 * GAS_RULES.rangeDays * 24
/** Blocks below the last cut a tail read starts at (the minute it lay in was still open). */
const TAIL_MARGIN_BLOCKS = 60
const MINUTE = 60

let client: ClickHouseClient | null = null
export function initOracleWatch(c: ClickHouseClient): void {
  client = c
}

/* ---------------- what is watched ---------------- */

export interface WatchedPrice {
  /** `<market>:<asset id>`, or `peg:<asset id>` for an asset only a pool takes an oracle price of. */
  id: string
  market: string
  /** Where the oracle price is read: a money market's reserve, or the feed itself. */
  oracle: { pool: string; reserve: string } | { feedId: string; decimals: number }
  asset: ExplorerAsset
  /** The price series trades set for it. */
  priceId: number
  /** The asset that series belongs to, when nobody trades this one here. */
  comparedWith: ExplorerAsset | null
  /**
   * The reserve this one is priced through: GDOT's oracle is a ratio times DOT/USD, and a
   * HOLLAR pool share's is quoted in HOLLAR, so the base's whole deviation shows in them
   * too. They are judged on what is left beside it, or one event would be reported a
   * dozen times.
   */
  baseId: string | null
  feedId: string | null
}
export interface WatchedFeed { feedId: string; label: string; assets: ExplorerAsset[] }
export interface WatchedSubjects {
  prices: WatchedPrice[]
  feeds: WatchedFeed[]
  /** Reserves that stand for no registry asset, so no market price can be looked up. */
  unpriced: ExplorerAsset[]
}

const WBTC = 19
const TBTC = 1000765
/** An asset that trades nowhere on Hydration is compared with the one that tracks the same coin. */
const STAND_IN: Readonly<Record<number, number>> = { [WBTC]: TBTC }
/** The EMA oracle's source for the rate Bifrost sends. */
const BIFROST_SOURCE = 'bifrosto'

/** Reserves whose feed is meant to stand still, beside every feed a pool is pegged to. */
const CALM_SYMBOLS = new Set(['USDC', 'USDT'])

/** The source tree's own node for a feed. */
const sourceOf = (ref: OracleSourceRef, feedId: string): OracleSourceRef | null =>
  ref.components?.map(c => sourceOf(c, feedId)).find(Boolean) ?? (ref.feedId === feedId ? ref : null)

/** The prices and feeds to watch, as the oracle overview wires them. */
export function watchedSubjects(o: Pick<OraclesOverview, 'markets' | 'pegs' | 'feeds'>): WatchedSubjects {
  const found: { subject: WatchedPrice; source: OracleSourceRef; assetId: number; traded: boolean }[] = []
  const unpriced: ExplorerAsset[] = []
  for (const m of o.markets) {
    const pool = MM_MARKETS.find(x => x.key === m.key)?.poolProxy
    if (!pool) continue
    for (const r of m.reserves) {
      const assetId = assetIdFromMmAddress(r.reserve)
      if (assetId == null) {
        unpriced.push(r.asset)
        continue
      }
      // One asset is one subject, by the first market that lists it (the primary one leads).
      if (found.some(f => f.assetId === assetId)) continue
      found.push({
        assetId, source: r.source, traded: r.marketPrice != null,
        subject: {
          id: `${m.key}:${assetId}`, market: m.key, oracle: { pool: pool.toLowerCase(), reserve: r.reserve.toLowerCase() },
          asset: r.asset, priceId: priceAssetId(assetId), comparedWith: null, baseId: null, feedId: r.source.feedId,
        },
      })
    }
  }
  for (const f of found) {
    const standIn = f.traded ? undefined : found.find(x => x.assetId === STAND_IN[f.assetId])?.subject
    if (standIn) Object.assign(f.subject, { priceId: standIn.priceId, comparedWith: standIn.asset })
  }
  // A pool's peg can follow a USD price no money market takes: that feed is the oracle price.
  for (const { asset, source } of o.pegs) {
    const { assetId } = asset, { feedId } = source
    const feed = o.feeds.find(f => f.feedId === feedId)
    if (!feed || !feedId || source.status === 'static' || !/\/USD$/i.test(source.label)) continue
    if (found.some(f => f.subject.priceId === priceAssetId(assetId))) continue
    found.push({
      assetId, source, traded: true,
      subject: {
        id: `peg:${assetId}`, market: 'peg', oracle: { feedId, decimals: feed.decimals },
        asset, priceId: priceAssetId(assetId), comparedWith: null, baseId: null, feedId,
      },
    })
  }
  const byFeed = new Map<string, WatchedPrice>()
  for (const { subject } of found) {
    if (subject.market === CORE_MM_MARKET.key && subject.feedId && !byFeed.has(subject.feedId)) byFeed.set(subject.feedId, subject)
  }
  const hollar = found.find(f => f.subject.asset.symbol === 'HOLLAR')?.subject
  for (const { subject, source, assetId } of found) {
    const usdLeg = (source.components ?? []).map(c => (c.feedId ? byFeed.get(c.feedId) : undefined)).find(b => b && b !== subject)
    subject.baseId = usdLeg?.id ?? (hollar && isStableswapShareToken(assetId) ? hollar.id : null)
  }

  const feeds = new Map<string, WatchedFeed>()
  const addFeed = (source: OracleSourceRef, feedId: string, asset: ExplorerAsset) => {
    const node = sourceOf(source, feedId)
    // A value set once by hand has no movement to watch.
    if (!node || node.status === 'static') return
    // The feed's own name, without the averaging period or the input it is multiplied with.
    const f = feeds.get(feedId) ?? { feedId, label: node.label.split(/ [·×] /)[0], assets: [] }
    if (!f.assets.some(a => a.symbol === asset.symbol)) f.assets.push(asset)
    feeds.set(feedId, f)
  }
  for (const p of o.pegs) for (const { feedId } of feedIdsOf(p.source)) addFeed(p.source, feedId, p.asset)
  for (const { subject, source } of found) {
    if (CALM_SYMBOLS.has(subject.asset.symbol) && subject.feedId) addFeed(source, subject.feedId, subject.asset)
  }
  return { prices: found.map(f => f.subject), feeds: [...feeds.values()], unpriced }
}

export interface OracleSilenceRow {
  feedId: string
  label: string
  /** What takes its price from the feed: reserves, and pools by their share token. */
  usedBy: ExplorerAsset[]
  updatedAt: string
  /** The longest it had gone without an update over the month before. */
  longestGapSec: number | null
  silent: boolean
}

/**
 * Every feed in use that is delivered from outside, and whether it has gone silent as of
 * the overview's own build. The averages of prices traded here move with trades, so a quiet
 * market is no silence; Bifrost's rate is an average too but arrives from its chain.
 */
export function feedSilence(o: Pick<OraclesOverview, 'feeds' | 'ema' | 'asOf'>): OracleSilenceRow[] {
  const now = Date.parse(o.asOf.now)
  const pushed = o.feeds.filter(f => f.status !== 'static').map(f => ({ ...f, label: f.pair, ...f.cadence }))
  const bifrost = o.ema.filter(s => s.source === BIFROST_SOURCE)
    .flatMap(s => s.pairRows.map(p => ({ ...p, label: `${s.label} ${p.assetB.symbol}/${p.assetA.symbol}` })))
  return [...pushed, ...bifrost].flatMap(({ feedId, label, updatedAt, longestGapSec, silentAfterSec, consumers }) => {
    if (!updatedAt || !consumers.length) return []
    const usedBy = new Map(consumers.map(c => (c.kind === 'peg' ? c.pool : c.asset)).map(a => [a.assetId, a]))
    return [{ feedId, label, usedBy: [...usedBy.values()], updatedAt, longestGapSec, silent: now - Date.parse(updatedAt) > silentAfterSec * 1000 }]
  })
}

/* ---------------- state ---------------- */

interface PriceState { subject: WatchedPrice; tracker: DeviationTracker; oracle: number | null; oracleAt: number; market: number | null }
interface FeedState { subject: WatchedFeed; steps: Map<string, FeedStep & { b: number; e: number }>; loaded: boolean }
/** The newest block both pipelines hold and the start of the minute it lies in. */
interface Cut { block: number; minute: number }

let prices = new Map<string, PriceState>()
let feeds = new Map<string, FeedState>()
let subjects: { at: number; value: WatchedSubjects } | null = null
let senders: { minute: number; rows: OracleSenderRow[] } | null = null
let cut: Cut | null = null
let nextRefreshAt = 0
let refreshing: Promise<void> | null = null
let view: OracleWatchView | null = null

export function resetOracleWatchForTests(): void {
  prices = new Map()
  feeds = new Map()
  subjects = null
  senders = null
  cut = null
  nextRefreshAt = 0
  refreshing = null
  view = null
  client = null
}

const freshPrice = (subject: WatchedPrice): PriceState => ({ subject, tracker: new DeviationTracker(), oracle: null, oracleAt: 0, market: null })

async function readRows<T>(tag: string, query: string, params: Record<string, unknown>): Promise<T[]> {
  const res = await client!.query({ query, query_params: params, format: 'JSONEachRow', clickhouse_settings: { log_comment: `oracle-watch:${tag}` } })
  return res.json<T>()
}

async function readCut(): Promise<Cut | null> {
  const head = await indexedRawHead()
  // `blocks` is written after a block's price rows, so its newest row has them all.
  const [row] = await readRows<{ b: number; t: number }>('head', `
    SELECT block_height AS b, toUnixTimestamp(block_timestamp) AS t FROM price_data.blocks
    WHERE block_height <= {head:UInt32} ORDER BY block_height DESC LIMIT 1`, { head })
  return row ? { block: Number(row.b), minute: Math.floor(Number(row.t) / MINUTE) * MINUTE } : null
}

type MinuteValue = [minute: number, value: number]
interface MinuteReads { market: ReadonlyMap<number, MinuteValue[]>; oracle: ReadonlyMap<string, MinuteValue[]> }

/** The market and money-market oracle price that stood at the end of each minute in a block range, for some subjects at once. */
async function readMinutes(list: readonly PriceState[], lo: number, to: Cut, from: number): Promise<MinuteReads> {
  const bounds = { lo, hi: to.block, from, to: to.minute }
  const read = list.flatMap(s => ('pool' in s.subject.oracle ? [s.subject.oracle] : []))
  const [markets, oracles] = await Promise.all([
    readRows<{ id: number; minutes: MinuteValue[] }>('market', `
      SELECT id, arraySort(groupArray((t, v))) AS minutes FROM (
        SELECT asset_id AS id, intDiv(toUnixTimestamp(block_timestamp), 60) * 60 AS t, toFloat64(argMax(usd_price, block_height)) AS v
        FROM price_data.prices
        WHERE asset_id IN {ids:Array(UInt32)} AND block_height > {lo:UInt32} AND block_height <= {hi:UInt32}
          AND block_timestamp >= toDateTime({from:UInt32}) AND block_timestamp < toDateTime({to:UInt32}) AND usd_price > 0
        GROUP BY id, t)
      GROUP BY id`, { ...bounds, ids: [...new Set(list.map(s => s.subject.priceId))] }),
    !read.length ? [] : readRows<{ pool: string; reserve: string; minutes: MinuteValue[] }>('oracle', `
      SELECT pool, reserve, arraySort(groupArray((t, v))) AS minutes FROM (
        SELECT pool_address AS pool, reserve_address AS reserve, intDiv(toUnixTimestamp(block_timestamp), 60) * 60 AS t,
          toFloat64(argMax(price, block_height)) / 1e8 AS v
        FROM price_data.raw_money_market_oracle_prices
        WHERE pool_address IN {pools:Array(String)} AND reserve_address IN {reserves:Array(String)}
          AND block_height > {lo:UInt32} AND block_height <= {hi:UInt32} AND block_timestamp < toDateTime({to:UInt32})
        GROUP BY pool, reserve, t)
      GROUP BY pool, reserve`, { ...bounds, pools: [...new Set(read.map(r => r.pool))], reserves: [...new Set(read.map(r => r.reserve))] }),
  ])
  return {
    market: new Map(markets.map(r => [Number(r.id), r.minutes])),
    oracle: new Map(oracles.map(r => [`${r.pool}:${r.reserve}`, r.minutes])),
  }
}

/** A feed's updates in order. */
const stepsOf = (steps: FeedState['steps'] | undefined): FeedStep[] =>
  [...(steps?.values() ?? [])].sort((a, b) => a.b - b.b || a.e - b.e)

/** The oracle price of each minute it changed or was written in. */
function oracleMinutes({ oracle: o }: WatchedPrice, reads: MinuteReads, feeds: ReadonlyMap<string, FeedState>): MinuteValue[] {
  if ('pool' in o) return reads.oracle.get(`${o.pool}:${o.reserve}`) ?? []
  return stepsOf(feeds.get(o.feedId)?.steps).map(s => [Math.floor(s.t / MINUTE) * MINUTE, s.value / 10 ** o.decimals])
}

/** Feeds one subject its minutes: the oracle price that stood in each against the market's, less its base's. */
function advancePrice(s: PriceState, reads: MinuteReads, feeds: ReadonlyMap<string, FeedState>, base: ReadonlyMap<number, number> | null): Map<number, number> {
  const oracle = oracleMinutes(s.subject, reads, feeds)
  // A feed's last update stands until the next; a money market's price is written at least hourly.
  const maxAge = 'feedId' in s.subject.oracle ? Infinity : ORACLE_ROW_MAX_AGE_SEC
  const total = new Map<number, number>()
  let i = 0
  for (const [minute, price] of reads.market.get(s.subject.priceId) ?? []) {
    const t = Number(minute)
    for (; i < oracle.length && Number(oracle[i][0]) <= t; i++) {
      s.oracleAt = Number(oracle[i][0])
      s.oracle = Number(oracle[i][1])
    }
    if (s.oracle == null || !(s.oracle > 0) || t - s.oracleAt > maxAge) continue
    s.market = Number(price)
    const deviation = s.oracle / s.market - 1
    total.set(t, deviation)
    const shared = s.subject.baseId ? base?.get(t) : 0
    if (shared != null) s.tracker.push(t, ((1 + deviation) / (1 + shared) - 1) * 100)
  }
  return total
}

/**
 * Brings prices up to `to`, over feeds that are there already. A tail is one read for all
 * of them; a replay reads one at a time, because it is CPU work and a request gets its turn in between.
 */
async function advancePrices(list: readonly PriceState[], feeds: ReadonlyMap<string, FeedState>, lo: number, to: Cut, from: number, replay: boolean): Promise<void> {
  if (!list.length) return
  const tail = replay ? null : await readMinutes(list, lo, to, from)
  const bases = new Set(list.map(s => s.subject.baseId))
  const totals = new Map<string, Map<number, number>>()
  // A base goes first, so what is priced through it finds its minutes.
  for (const s of [...list.filter(x => x.subject.baseId == null), ...list.filter(x => x.subject.baseId != null)]) {
    const reads = tail ?? await readMinutes([s], lo, to, from)
    const total = advancePrice(s, reads, feeds, s.subject.baseId ? totals.get(s.subject.baseId) ?? null : null)
    if (bases.has(s.subject.id)) totals.set(s.subject.id, total)
  }
}

/** Files the watched feeds' updates in a block range under their feed. */
async function readFeedSteps(list: readonly FeedState[], lo: number, hi: number): Promise<void> {
  const file = (f: FeedState | undefined, r: { b: number; e: number; t: number }, value: number) => {
    if (f && value > 0) f.steps.set(`${r.b}:${r.e}`, { b: Number(r.b), e: Number(r.e), t: Number(r.t), value })
  }
  // A DIA key is spelled out in one kind of log and only hashed in the other.
  const byLog = new Map<string, FeedState>()
  const contracts = new Set<string>()
  for (const f of list) {
    const p = parseFeedParam(f.subject.feedId)
    if (p?.kind === 'address') {
      byLog.set(p.address, f)
      contracts.add(p.address)
    } else if (p?.kind === 'dia') {
      const c = p.contract
      byLog.set(`${c}:${p.key}`, f)
      byLog.set(`${c}:${keccakAsHex(p.key)}`, f)
      contracts.add(c)
    } else if (p?.kind === 'ema') {
      const source = '0x' + Buffer.from(p.source, 'ascii').toString('hex')
      const steps = await readRows<{ b: number; e: number; t: number; v: number }>('ema', `
        SELECT block_height AS b, event_index AS e, toUnixTimestamp(block_timestamp) AS t, short_ratio AS v FROM price_data.ema_oracle_updates
        WHERE source = {source:String} AND asset_a = {a:UInt32} AND asset_b = {b:UInt32} AND block_height > {lo:UInt32} AND block_height <= {hi:UInt32}`,
      { source, a: Math.min(p.a, p.b), b: Math.max(p.a, p.b), lo, hi })
      for (const r of steps) file(f, r, Number(r.v))
    }
  }
  if (!contracts.size) return
  const logs = await readRows<{ b: number; e: number; t: number; c: string; topic0: string; topics: string[]; data: string }>('feeds', `
    SELECT block_height AS b, event_index AS e, toUnixTimestamp(block_timestamp) AS t, contract_address AS c, topic0, topics, data
    FROM price_data.oracle_feed_logs
    WHERE contract_address IN {contracts:Array(String)} AND block_height > {lo:UInt32} AND block_height <= {hi:UInt32}`,
  { contracts: [...contracts], lo, hi })
  for (const r of logs) {
    if (r.topic0 === ORACLE_TOPICS.priceUpdated) {
      const u = decodePriceUpdated(r.topics, r.data)
      if (u) file(byLog.get(r.c), r, Number(u.answer))
    } else if (r.topic0 === ORACLE_TOPICS.oracleUpdate) {
      const u = decodeOracleUpdate(r.data)
      if (u) file(byLog.get(`${r.c}:${u.key}`), r, Number(u.value))
    } else if (r.topic0 === ORACLE_TOPICS.intentUpdate) {
      const u = decodeIntentUpdate(r.topics, r.data)
      if (u) file(byLog.get(`${r.c}:${u.keyHash}`), r, Number(u.value))
    }
  }
}

/** The accounts delivering the feeds in use, with what their balances over the last weeks say about their gas. */
async function readSenders(overview: OraclesOverview, to: Cut): Promise<OracleSenderRow[]> {
  const list = oracleSenders(overview)
  if (!list.length) return []
  const lo = await cutoffHeightForWindow(SENDERS_HISTORY_HOURS, to.block)
  const rows = await readRows<{ account: string; asset: string; points: BalancePoint[] }>('senders', `
    SELECT account, asset, arraySort(groupArray((t, v))) AS points FROM (
      SELECT account_id AS account, asset_id AS asset, toUnixTimestamp(any(block_timestamp)) AS t, toFloat64OrZero(any(total)) AS v
      FROM price_data.account_balance_history
      WHERE account_id IN {accounts:Array(String)} AND asset_kind = 'substrate' AND block_height > {lo:UInt32} AND block_height <= {hi:UInt32}
      GROUP BY account, asset, block_height)
    GROUP BY account, asset`, { accounts: list.map(s => s.account.accountId), lo, hi: to.block })
  return list
    .map(s => senderRow(s, rows.filter(r => r.account === s.account.accountId)
      .map(r => ({ asset: displayDescriptor(Number(r.asset)), points: r.points.map(([t, v]): BalancePoint => [Number(t), Number(v)]) })), to.minute))
    .sort((a, b) => (a.daysLeft ?? Infinity) - (b.daysLeft ?? Infinity))
}

function currentSubjects(overview: OraclesOverview): WatchedSubjects | null {
  if (subjects && Date.now() - subjects.at < SUBJECTS_TTL_MS) return subjects.value
  const value = watchedSubjects(overview)
  // Before the first live read the overview names no reserve; that is not "nothing to watch".
  if (!value.prices.length) return subjects?.value ?? null
  subjects = { at: Date.now(), value }
  return value
}

/** What a subject's history was read from; another series starts it afresh. */
const seriesOf = ({ oracle, priceId, baseId }: WatchedPrice) => ({ oracle, priceId, baseId })

async function refresh(): Promise<void> {
  const overview = await getOraclesOverview()
  const watched = currentSubjects(overview)
  const to = watched && await readCut()
  if (!watched || !to || (cut && to.minute <= cut.minute)) return

  const nextPrices = new Map<string, PriceState>()
  for (const subject of watched.prices) {
    const held = prices.get(subject.id)
    const same = held && isDeepStrictEqual(seriesOf(held.subject), seriesOf(subject))
    nextPrices.set(subject.id, same ? { ...held, subject } : freshPrice(subject))
  }
  const nextFeeds = new Map<string, FeedState>()
  for (const subject of watched.feeds) {
    const held = feeds.get(subject.feedId)
    nextFeeds.set(subject.feedId, held ? { ...held, subject } : { subject, steps: new Map(), loaded: false })
  }

  const all = [...nextPrices.values()]
  const known = all.filter(s => prices.get(s.subject.id)?.tracker === s.tracker)
  const added = all.filter(s => !known.includes(s))
  const heldFeeds = [...nextFeeds.values()].filter(f => f.loaded)
  const addedFeeds = [...nextFeeds.values()].filter(f => !f.loaded)
  if (cut) {
    const tailFrom = cut.block - TAIL_MARGIN_BLOCKS
    if (heldFeeds.length) await readFeedSteps(heldFeeds, tailFrom, to.block)
    await advancePrices(known, nextFeeds, tailFrom, to, cut.minute, false)
  }
  if (added.length || addedFeeds.length) {
    const start = await cutoffHeightForWindow(HISTORY_SEC / 3600, to.block)
    // A newcomer's base is replayed beside it, for its minutes only, when it is not new itself.
    const lent = known.filter(k => added.some(a => a.subject.baseId === k.subject.id)).map(k => freshPrice(k.subject))
    if (addedFeeds.length) await readFeedSteps(addedFeeds, start, to.block)
    await advancePrices([...lent, ...added], nextFeeds, start, to, 0, true)
  }

  const oldest = to.minute - HISTORY_SEC
  for (const f of nextFeeds.values()) {
    f.loaded = true
    for (const [id, s] of f.steps) if (s.t < oldest) f.steps.delete(id)
  }
  if (!senders || to.minute - senders.minute >= SENDERS_EVERY_SEC) senders = { minute: to.minute, rows: await readSenders(overview, to) }
  prices = nextPrices
  feeds = nextFeeds
  cut = to
  view = buildView(to, watched.unpriced, feedSilence(overview), senders.rows)
}

/* ---------------- the view ---------------- */

export interface OracleDeviationRow {
  id: string
  market: string
  asset: ExplorerAsset
  /** The symbol, with its origin where two assets share it. */
  name: string
  feedId: string | null
  oraclePrice: number
  marketPrice: number
  /** Oracle over market, in percent; `deviationPct` is what is left of it beside `base`'s own. */
  totalPct: number
  deviationPct: number
  base: ExplorerAsset | null
  /** Whose market price it is held against, when nobody trades the asset itself here. */
  comparedWith: ExplorerAsset | null
  /** Null until a day of its prices has been seen. */
  usualPct: number | null
  bandPct: number | null
  /** The side it is out on right now, as an episode still open. */
  episode: { side: Side; startedAt: string; peakPct: number; peakDistancePct: number } | null
}
export interface OracleJitterRow {
  feedId: string
  label: string
  assets: ExplorerAsset[]
  now: Movement
  episode: { startedAt: string; peakPct: number; peak: Movement } | null
}
/** A crossing of the last week, newest first; `endedAt` null while it lasts. */
export type OracleWatchEvent =
  | { kind: 'deviation'; id: string; market: string; asset: ExplorerAsset; name: string; side: Side; peakPct: number; usualPct: number; bandPct: number; startedAt: string; endedAt: string | null }
  | { kind: 'jitter'; feedId: string; label: string; peakPct: number; startedAt: string; endedAt: string | null }
export interface OracleWatchView {
  asOf: string
  block: number
  deviations: OracleDeviationRow[]
  jitter: OracleJitterRow[]
  silence: OracleSilenceRow[]
  /** Who sends the prices in use, the one whose gas runs out first leading. */
  senders: OracleSenderRow[]
  /** Oracle prices in use that nothing is held against: no market price, or none lately. */
  unchecked: ExplorerAsset[]
  recent: OracleWatchEvent[]
  rules: { minBandPct: number; holdMinutes: number; rangeDays: number; jitterPct: number; jitterHours: number; jitterTurns: number; gasDays: number }
}

const isoS = (sec: number): string => iso(sec * 1000)

/** How far out a row is, in bands: 1 is the edge of its usual range. */
const strain = (r: OracleDeviationRow): number =>
  r.usualPct == null || r.bandPct == null ? -1 : Math.abs(r.deviationPct - r.usualPct) / r.bandPct

function buildView(to: Cut, unpriced: readonly ExplorerAsset[], silence: OracleSilenceRow[], senders: OracleSenderRow[]): OracleWatchView {
  const live = [...prices.values()].filter(s => s.oracle != null && s.market != null && s.tracker.valuePct != null
    && s.tracker.lastMinute > to.minute - ORACLE_ROW_MAX_AGE_SEC)
  // "USDC (Wormhole)" where two assets share a symbol: the registry name tells them apart in brackets.
  const nameOf = (a: ExplorerAsset) => {
    const origin = live.filter(s => s.subject.asset.symbol === a.symbol).length > 1 ? /\([^)]+\)/.exec(a.name ?? '')?.[0] : null
    return origin ? `${a.symbol} ${origin}` : a.symbol
  }
  const since = to.minute - DEVIATION_RULES.rangeSec
  const recent: OracleWatchEvent[] = []

  const deviations = live.map(({ subject, tracker, oracle, market: price }): OracleDeviationRow => {
    const { id, market, asset, feedId, baseId, comparedWith } = subject
    const name = nameOf(asset)
    for (const e of tracker.episodes) {
      if (!e.open && e.lastPastAt < since) continue
      recent.push({
        kind: 'deviation', id, market, asset, name, side: e.side, peakPct: e.peakPct, usualPct: e.usualPct, bandPct: e.bandPct,
        startedAt: isoS(e.startedAt), endedAt: e.open ? null : isoS(e.lastPastAt),
      })
    }
    const open = tracker.openEpisode('above') ?? tracker.openEpisode('below')
    return {
      id, market, asset, name, feedId, oraclePrice: oracle!, marketPrice: price!,
      totalPct: (oracle! / price! - 1) * 100, deviationPct: tracker.valuePct!,
      base: baseId ? prices.get(baseId)?.subject.asset ?? null : null, comparedWith,
      usualPct: tracker.range?.usualPct ?? null, bandPct: tracker.range?.bandPct ?? null,
      episode: open ? { side: open.side, startedAt: isoS(open.startedAt), peakPct: open.peakPct, peakDistancePct: open.peakDistancePct } : null,
    }
  })
  const jitter = [...feeds.values()].map(({ subject, steps }): OracleJitterRow => {
    const { now, episodes } = jitterEpisodes(stepsOf(steps), to.minute)
    for (const e of episodes) {
      if (!e.open && e.lastMoveAt < since) continue
      recent.push({ kind: 'jitter', feedId: subject.feedId, label: subject.label, peakPct: e.peakPct, startedAt: isoS(e.startedAt), endedAt: e.open ? null : isoS(e.lastMoveAt) })
    }
    const last = episodes.at(-1)
    return { ...subject, now, episode: last?.open ? { startedAt: isoS(last.startedAt), peakPct: last.peakPct, peak: last.peak } : null }
  })
  return {
    asOf: isoS(to.minute), block: to.block,
    deviations: deviations.sort((a, b) => Number(b.episode != null) - Number(a.episode != null) || strain(b) - strain(a)),
    jitter: jitter.sort((a, b) => b.now.jitterPct - a.now.jitterPct || a.label.localeCompare(b.label)),
    silence, senders,
    unchecked: [...[...prices.values()].filter(s => !live.includes(s)).map(s => s.subject.asset), ...unpriced],
    recent: recent.sort((a, b) => b.startedAt.localeCompare(a.startedAt)),
    rules: {
      minBandPct: DEVIATION_RULES.minBandPct, holdMinutes: DEVIATION_RULES.holdMinutes, rangeDays: DEVIATION_RULES.rangeSec / 86_400,
      jitterPct: JITTER_RULES.minPct, jitterHours: JITTER_RULES.windowSec / 3600, jitterTurns: JITTER_RULES.minTurns,
      gasDays: GAS_RULES.lowDays,
    },
  }
}

/**
 * The watch as of the newest ended minute, or null before the history has been replayed.
 * The replay runs behind the caller; a tail read is waited for. A failed refresh keeps the
 * last view, which says as of when it holds.
 */
export async function currentOracleWatch(): Promise<OracleWatchView | null> {
  if (!client) return null
  if (!refreshing && Date.now() >= nextRefreshAt) {
    nextRefreshAt = Date.now() + REFRESH_MS
    refreshing = refresh()
      .catch(err => {
        nextRefreshAt = Date.now() + RETRY_MS
        console.error('[oracle-watch] refresh failed', err)
      })
      .finally(() => { refreshing = null })
  }
  if (cut && refreshing) await refreshing
  return view
}

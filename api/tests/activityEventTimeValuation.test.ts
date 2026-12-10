import { beforeEach, describe, expect, it } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'
import {
  activityHistPick,
  activityRowMatchesFilters,
  applyHistoricalUsd,
  applyVoteTimeUsd,
  initExplorerService,
  type ActivityRow,
  type AssetRef,
} from '../src/services/explorerService.ts'

// A flow is worth what it was worth WHEN it happened. These pin the two halves of
// that rule for the FEED: which legs a row's value stands for, and that the value
// is the sum of those legs at their own block-time closes — never today's price,
// and never a partial sum standing in for an unpriced leg.

const ref = (assetId: number, decimals: number): AssetRef =>
  ({ assetId, iconAssetId: assetId, symbol: `A${assetId}`, name: null, decimals, parachainId: null, origin: null })

const TS = '2026-09-09 12:22:42'
const HOUR = '2026-09-09 12:00:00'
const LATER_TS = '2026-09-09 15:07:12'
const LATER_HOUR = '2026-09-09 15:00:00'

// Ids used only here, so the process-wide close cache cannot answer from another test.
const TOKEN0 = 990_001 // 10 decimals, floating
const TOKEN1 = 990_002 // 18 decimals, near par
const UNPRICED = 990_003
const UNPRICED_TOO = 990_004

const v3LpRow = (): ActivityRow => ({
  type: 'liquidity', blockHeight: 14_402_015, timestamp: TS, eventIndex: 42, extrinsicIndex: 2,
  who: null, to: null, asset: ref(TOKEN0, 10), amount: '21245733705342',
  assetIn: ref(TOKEN0, 10), assetOut: ref(TOKEN1, 18),
  amountIn: '21245733705342', amountOut: '2500000000000000000000',
  valueUsd: 4829.15, liqAction: 'Add', poolAddress: '0x5c6208a3c316a801f8996750aa7b6f45fc988548',
})

// A swap paying TOKEN0 for TOKEN1: `valueUsd` is the current-price placeholder a
// builder leaves before the block-time rewrite.
const tradeRow = (): ActivityRow => ({
  type: 'trade', blockHeight: 1, timestamp: TS, eventIndex: 1, extrinsicIndex: 1,
  who: null, to: null, asset: null, amount: null,
  assetIn: ref(TOKEN0, 10), assetOut: ref(TOKEN1, 18), amountIn: '1', amountOut: '2', valueUsd: 99,
})

// Answers the one ASOF read historicalCloses issues, from the (asset, hour) tuples
// the query itself carries.
function fakeClient(closes: Record<number, string>) {
  const queries: string[] = []
  const client = {
    query: async ({ query }: { query: string }) => {
      // The oracle fill's set (oracleFill.ts) is loaded first; no reserve needs it here.
      if (query.includes('-- oracle-fill:')) return { json: async () => [] }
      queries.push(query)
      return {
        json: async () => {
          if (!query.includes('price_data.ohlc_1h')) throw new Error(`Unexpected query: ${query}`)
          return [...query.matchAll(/\((\d+),'([^']+)'\)/g)]
            .map(([, id, ts]) => ({ asset_id: Number(id), ts, close: closes[Number(id)] }))
            .filter(row => row.close != null)
        },
      }
    },
  } as unknown as ClickHouseClient
  return { client, queries }
}

describe('activityHistPick', () => {
  it('names BOTH tokens of a concentrated-liquidity LP row', () => {
    expect(activityHistPick(v3LpRow())).toEqual([
      { assetId: TOKEN0, decimals: 10, raw: '21245733705342', ts: TS },
      { assetId: TOKEN1, decimals: 18, raw: '2500000000000000000000', ts: TS },
    ])
  })

  it('leaves an LP row with an incomplete pair unvalued rather than valuing one side', () => {
    expect(activityHistPick({ ...v3LpRow(), amountOut: null })).toBeNull()
  })

  it('names BOTH legs of an XYK add or remove, and neither when one is unrecovered', () => {
    // The pair shape xykPairLegs gives an XYK row: assetA's leg doubles as
    // `asset`/`amount`, and there is no pool contract to mark it by.
    const xyk: ActivityRow = { ...v3LpRow(), poolAddress: undefined, liqAction: 'Remove' }
    expect(activityHistPick(xyk)).toEqual([
      { assetId: TOKEN0, decimals: 10, raw: '21245733705342', ts: TS },
      { assetId: TOKEN1, decimals: 18, raw: '2500000000000000000000', ts: TS },
    ])
    expect(activityHistPick({ ...xyk, amountOut: null })).toBeNull()
    expect(activityHistPick({ ...xyk, amountIn: null })).toBeNull()
  })

  it('names a trade-like row\'s OUT leg first and its IN leg as the alternative', () => {
    // The OUT leg keeps its precedence so a row both of whose legs price never
    // moves; the IN leg stands in only when the OUT leg has no close.
    expect(activityHistPick(tradeRow())).toEqual({ alternatives: [
      { assetId: TOKEN1, decimals: 18, raw: '2', ts: TS },
      { assetId: TOKEN0, decimals: 10, raw: '1', ts: TS },
    ] })
    // OTC orders and fills carry both legs the same way.
    expect(activityHistPick({ ...tradeRow(), type: 'otc', otcAction: 'Fill' })).toEqual({ alternatives: [
      { assetId: TOKEN1, decimals: 18, raw: '2', ts: TS },
      { assetId: TOKEN0, decimals: 10, raw: '1', ts: TS },
    ] })
  })

  it('values a one-leg row on the leg it has: a moved asset, or a cross-chain swap\'s paid leg', () => {
    const transfer: ActivityRow = {
      type: 'transfer', blockHeight: 1, timestamp: TS, eventIndex: 1, extrinsicIndex: 1,
      who: null, to: null, asset: ref(TOKEN0, 10), amount: '7',
      assetIn: null, assetOut: null, amountIn: null, amountOut: null, valueUsd: null,
    }
    expect(activityHistPick(transfer)).toEqual({ assetId: TOKEN0, decimals: 10, raw: '7', ts: TS })
    // A cross-chain swap records only what the caller paid on Hydration; the
    // destination is not a registry asset, so there is no OUT leg to prefer.
    expect(activityHistPick({ ...tradeRow(), type: 'xcswap', assetOut: null, amountOut: null }))
      .toEqual({ assetId: TOKEN0, decimals: 10, raw: '1', ts: TS })
  })

  it('keeps a placed, cancelled or expired intent on its IN leg alone — its OUT leg is a limit, not an alternative', () => {
    for (const intentAction of ['Place', 'Cancel', 'Expire'] as const) {
      expect(activityHistPick({ ...tradeRow(), type: 'intent', intentAction }))
        .toEqual({ assetId: TOKEN0, decimals: 10, raw: '1', ts: TS })
    }
  })

  it('values an intent fill as the trade it is: OUT leg first, IN leg as the alternative', () => {
    // A fill, a partial fill and a DCA intent's trade all settled real amounts on
    // both legs — the same pick a swap or a DCA schedule's execution gets.
    for (const intentAction of ['Fill', 'PartialFill', 'DcaTrade'] as const) {
      expect(activityHistPick({ ...tradeRow(), type: 'intent', intentAction })).toEqual({ alternatives: [
        { assetId: TOKEN1, decimals: 18, raw: '2', ts: TS },
        { assetId: TOKEN0, decimals: 10, raw: '1', ts: TS },
      ] })
    }
    // A completion whose settlement legs could not be told apart has no amounts at
    // all, and so no value — never the order's limits.
    expect(activityHistPick({ ...tradeRow(), type: 'intent', intentAction: 'DcaTrade', amountIn: null, amountOut: null })).toBeNull()
  })

  it('leaves pool creation and destruction to their own builders', () => {
    expect(activityHistPick({ ...v3LpRow(), poolAddress: undefined, liqAction: 'Create' })).toBeNull()
    expect(activityHistPick({ ...v3LpRow(), poolAddress: undefined, liqAction: 'Destroy' })).toBeNull()
  })
})

describe('applyHistoricalUsd', () => {
  beforeEach(() => { initExplorerService(undefined as unknown as ClickHouseClient) })

  it('values a two-leg LP row as the sum of both legs at their block-time closes', async () => {
    const { client, queries } = fakeClient({ [TOKEN0]: '1.176707870000', [TOKEN1]: '0.999000000000' })
    initExplorerService(client)
    const row = v3LpRow()
    await applyHistoricalUsd([row], activityHistPick)
    // 2124.5733705342 × 1.17670787 + 2500 × 0.999 — not either leg alone, and not
    // the current-price sum the row was built with.
    expect(row.valueUsd).toBeCloseTo(2124.5733705342 * 1.17670787 + 2500 * 0.999, 6)
    expect(queries).toHaveLength(1)
    expect(queries[0]).toContain(`'${HOUR}'`)
  })

  it('judges a USD floor on the exact sum of both legs', async () => {
    initExplorerService(fakeClient({ [TOKEN0]: '1.176707870000', [TOKEN1]: '0.999000000000' }).client)
    const row = v3LpRow()
    await applyHistoricalUsd([row], activityHistPick)
    expect(activityRowMatchesFilters(row, { min: 4_996, unit: 'usd' })).toBe(true)
    expect(activityRowMatchesFilters(row, { min: 4_998, unit: 'usd' })).toBe(false)
  })

  it('leaves the row unvalued when one leg has no close, rather than showing the priced half', async () => {
    initExplorerService(fakeClient({ [TOKEN0]: '1.176707870000' }).client)
    const row = { ...v3LpRow(), assetOut: ref(UNPRICED, 18) }
    await applyHistoricalUsd([row], activityHistPick)
    expect(row.valueUsd).toBeNull()
  })

  it('values a trade on its OUT leg when both legs price, asking for both in one read', async () => {
    const { client, queries } = fakeClient({ [TOKEN0]: '1.176707870000', [TOKEN1]: '0.999000000000' })
    initExplorerService(client)
    // An hour of its own, so the process-wide close cache cannot answer for the read.
    const row = { ...tradeRow(), timestamp: LATER_TS, amountIn: '21245733705342', amountOut: '2500000000000000000000' }
    await applyHistoricalUsd([row], activityHistPick)
    // 2500 TOKEN1 × 0.999 — the OUT leg, not the IN leg and not their sum.
    expect(row.valueUsd).toBeCloseTo(2500 * 0.999, 6)
    expect(queries).toHaveLength(1)
    expect(queries[0]).toContain(`(${TOKEN0},'${LATER_HOUR}')`)
    expect(queries[0]).toContain(`(${TOKEN1},'${LATER_HOUR}')`)
  })

  it('falls back to the IN leg at ITS block-time close when the OUT leg has none, and filters on that leg', async () => {
    initExplorerService(fakeClient({ [TOKEN0]: '1.176707870000' }).client)
    // 1.0472472953 TOKEN0 paid for an asset with no candle.
    const row = { ...tradeRow(), amountIn: '10472472953', assetOut: ref(UNPRICED, 12), amountOut: '1500000000000000' }
    await applyHistoricalUsd([row], activityHistPick)
    expect(row.valueUsd).toBeCloseTo(1.0472472953 * 1.17670787, 9)
    // The USD floor judges the exact value of the leg the row displays.
    expect(activityRowMatchesFilters(row, { min: 1.23, unit: 'usd' })).toBe(true)
    expect(activityRowMatchesFilters(row, { min: 1.24, unit: 'usd' })).toBe(false)
  })

  it('values an intent fill whose sold asset has no candle on what it received, and a placement not at all', async () => {
    initExplorerService(fakeClient({ [TOKEN1]: '0.999000000000' }).client)
    // 1.5 UNPRICED sold for 2500 TOKEN1: a DCA intent's trade, then the same order's
    // placement. The trade is worth the TOKEN1 it received; the placement holds
    // only the unpriced asset and its OUT amount is a limit, so it stays unvalued.
    const legs = { assetIn: ref(UNPRICED, 12), amountIn: '1500000000000', amountOut: '2500000000000000000000' }
    const fill: ActivityRow = { ...tradeRow(), ...legs, type: 'intent', intentAction: 'DcaTrade', valueUsd: null }
    const placed: ActivityRow = { ...tradeRow(), ...legs, type: 'intent', intentAction: 'Place', valueUsd: null }
    await applyHistoricalUsd([fill, placed], activityHistPick)
    expect(fill.valueUsd).toBeCloseTo(2500 * 0.999, 6)
    expect(activityRowMatchesFilters(fill, { min: 2_497, unit: 'usd' })).toBe(true)
    expect(activityRowMatchesFilters(fill, { min: 2_498, unit: 'usd' })).toBe(false)
    expect(placed.valueUsd).toBeNull()
    expect(activityRowMatchesFilters(placed, { min: 0.01, unit: 'usd' })).toBe(false)
  })

  it('values an intent fill both of whose legs price on the leg it received, like a swap', async () => {
    initExplorerService(fakeClient({ [TOKEN0]: '1.176707870000', [TOKEN1]: '0.999000000000' }).client)
    const row: ActivityRow = { ...tradeRow(), type: 'intent', intentAction: 'Fill', amountIn: '21245733705342', amountOut: '2500000000000000000000', valueUsd: null }
    await applyHistoricalUsd([row], activityHistPick)
    expect(row.valueUsd).toBeCloseTo(2500 * 0.999, 6)
  })

  it('leaves a trade unvalued when neither leg has a close — never the placeholder', async () => {
    initExplorerService(fakeClient({}).client)
    const row = { ...tradeRow(), assetIn: ref(UNPRICED_TOO, 10), assetOut: ref(UNPRICED, 12) }
    await applyHistoricalUsd([row], activityHistPick)
    expect(row.valueUsd).toBeNull()
    expect(activityRowMatchesFilters(row, { min: 0.01, unit: 'usd' })).toBe(false)
  })
})

// A vote is valued on the HDX it locks, at the close it was cast under — on the Votes
// tabs exactly as in the feed, where the same vote is an activity row.
describe('applyVoteTimeUsd', () => {
  // Hours used only here, so the process-wide close cache cannot answer from another test.
  const HDX_CLOSES: Record<string, string> = { '2024-02-03 05:00:00': '0.010000000000', '2024-02-04 06:00:00': '0.020000000000' }
  function hdxClient() {
    const queries: string[] = []
    const client = {
      query: async ({ query }: { query: string }) => {
        // The oracle fill's set (oracleFill.ts) is loaded first; no reserve needs it here.
        if (query.includes('-- oracle-fill:')) return { json: async () => [] }
        queries.push(query)
        return {
          json: async () => [...query.matchAll(/\((\d+),'([^']+)'\)/g)]
            .map(([, id, ts]) => ({ asset_id: Number(id), ts, close: Number(id) === 0 ? HDX_CLOSES[ts] : undefined }))
            .filter(row => row.close != null),
        }
      },
    } as unknown as ClickHouseClient
    return { client, queries }
  }
  const HDX = ref(0, 12)
  const AMOUNT = '69986329297353987554'
  const vote = (timestamp: string, amount: string | null, valueUsd: number | null = 123) =>
    ({ timestamp, amount, valueUsd, conviction: 'Locked6x' })

  it('values each vote\'s capital at its own hour\'s close, and a stakeless vote not at all', async () => {
    const { client, queries } = hdxClient()
    initExplorerService(client)
    const early = vote('2024-02-03 05:41:07', AMOUNT)
    const late = vote('2024-02-04 06:02:00', AMOUNT)
    const collective = vote('2024-02-04 06:02:00', null, null)
    await applyVoteTimeUsd([early, late, collective], r => r.amount)
    expect(early.valueUsd).toBeCloseTo(69_986_329.297353987554 * 0.01, 6)
    expect(late.valueUsd).toBeCloseTo(69_986_329.297353987554 * 0.02, 6)
    expect(collective.valueUsd).toBeNull()
    expect(queries).toHaveLength(1)
  })

  it('reads the same value the feed gives the same vote as an activity row', async () => {
    initExplorerService(hdxClient().client)
    const tabRow = vote('2024-02-03 05:41:07', AMOUNT)
    const feedRow: ActivityRow = {
      type: 'vote', blockHeight: 1, timestamp: tabRow.timestamp, eventIndex: 1, extrinsicIndex: 1,
      who: null, to: null, asset: HDX, amount: AMOUNT, assetIn: null, assetOut: null, amountIn: null, amountOut: null, valueUsd: 7,
    }
    await applyVoteTimeUsd([tabRow], r => r.amount)
    await applyHistoricalUsd([feedRow], activityHistPick)
    expect(tabRow.valueUsd).toBe(feedRow.valueUsd)
  })

  it('leaves a vote unvalued when HDX had no close by then — never today\'s price', async () => {
    initExplorerService(hdxClient().client)
    const row = vote('2019-01-01 00:00:00', AMOUNT)
    await applyVoteTimeUsd([row], r => r.amount)
    expect(row.valueUsd).toBeNull()
  })
})

import { describe, expect, it } from 'vitest'
import { extractTradeVolumeFromSwaps } from '../../src/blocks/extractVolume.ts'
import {
  aggregateTradeRows,
  parseBlockList,
  repairChunk,
  aliasStateFromSnapshot,
  buildRepairedPriceRows,
  canonicalAssetId,
  chunked,
  decodeBlockTrades,
  parseArgs,
  resolveRange,
  rowsForTrade,
  type AliasState,
  type DecodedTrade,
  type PriceVolumeRow,
} from '../../src/scripts/repair-volume.ts'
import type { ClickHouseClient } from '../../src/db/client.ts'
import type { PriceRow } from '../../src/db/schema.ts'

type ExistingPriceRowFixture = PriceRow & {
  block_timestamp: string
  native_volume_buy: string
  native_volume_sell: string
  usd_volume_buy: string
  usd_volume_sell: string
  hops: number
}

describe('volume repair helpers', () => {
  // The repair walks raw rows the way the live extractor walks a block's
  // events: a routed Omnipool trade's two hub hops fold back into one trade, so
  // the repaired history books H2O only where H2O was actually traded.
  it('folds the hub hops of each block before making rows, block by block', () => {
    const swapped = (block_height: number, swapper: string, input: [number, string], output: [number, string]) => ({
      block_height,
      event_name: 'Broadcast.Swapped3',
      args_json: JSON.stringify({
        swapper, fillerType: { __kind: 'Omnipool' }, operation: { __kind: 'ExactIn' },
        inputs: [{ asset: input[0], amount: input[1] }], outputs: [{ asset: output[0], amount: output[1] }],
      }),
    })
    const trades = decodeBlockTrades([
      swapped(100, '0xalice', [5, '1000'], [1, '700']),
      swapped(100, '0xalice', [1, '697'], [10, '2000']),
      swapped(100, '0xrouter', [1, '1040'], [0, '731']),
      // The next block's out-of-hub hop must not pair with anything here.
      swapped(101, '0xalice', [0, '50'], [1, '3']),
    ])
    expect(trades.map(t => [t.blockHeight, t.trade.account, t.trade.inputs.map(l => l.assetId), t.trade.outputs.map(l => l.assetId)])).toEqual([
      [100, '0xalice', [5], [10]],
      [100, '0xrouter', [1], [0]],
      [101, '0xalice', [0], [1]],
    ])
  })

  // The repair books an ICE solution exactly as the live extractor does: a
  // solution serving several owners is booked to each owner's fill from its call,
  // its route legs keep their candle volume and lose their account row.
  it('books a several-owner solution\'s route that one intent paid for alone to its owner, as live does', () => {
    const pot = '0x6d6f646c6963655f696365230000000000000000000000000000000000000000'
    const a = '0x' + 'a'.repeat(64)
    const b = '0x' + 'b'.repeat(64)
    const route = (event_index: number, input: [number, string], output: [number, string]) => ({
      block_height: 100, extrinsic_index: 2, event_index, event_name: 'Broadcast.Swapped3',
      args_json: JSON.stringify({
        swapper: pot, fillerType: { __kind: 'Stableswap' }, operation: { __kind: 'ExactIn' },
        inputs: [{ asset: input[0], amount: input[1] }], outputs: [{ asset: output[0], amount: output[1] }],
      }),
    })
    const payout = (event_index: number, to: string, currencyId: number, amount: string) => ({
      block_height: 100, extrinsic_index: 2, event_index, event_name: 'Currencies.Transferred',
      args_json: JSON.stringify({ from: pot, to, currencyId, amount }),
    })
    const rows = [
      route(1, [1114, '4738'], [222, '4755']), route(2, [222, '4755'], [23, '4740']),
      route(3, [1115, '4'], [23, '4']),
      payout(4, a, 23, '4741'), payout(5, b, 23, '4'),
    ]
    const hop = (assetIn: number, assetOut: number) => ({ pool: { __kind: 'Stableswap' }, assetIn, assetOut })
    const call = {
      block_height: 100, extrinsic_index: 2,
      call_args_json: JSON.stringify({ solution: {
        resolvedIntents: [
          { id: '1', data: { __kind: 'Swap', value: { assetIn: 1114, assetOut: 23, amountIn: '4740', amountOut: '4741' } } },
          { id: '2', data: { __kind: 'Swap', value: { assetIn: 1115, assetOut: 23, amountIn: '4', amountOut: '4' } } },
        ],
        trades: [
          { direction: { __kind: 'ExactIn' }, amountIn: '4738', amountOut: '4740', route: [hop(1114, 222), hop(222, 23)] },
          { direction: { __kind: 'ExactIn' }, amountIn: '4', amountOut: '4', route: [hop(1115, 23)] },
        ],
      } }),
    }
    const trades = decodeBlockTrades(rows, new Map(), [call]).map(t => t.trade)
    // A's two route legs and B's one go to their owners beside the two exact fills.
    expect(trades.map(t => [t.account, !!t.bookedAsIceFills, !!t.iceFill])).toEqual([
      [a, false, false], [a, false, false], [b, false, false], [a, false, true], [b, false, true],
    ])
    const aliases: AliasState = { atokenToBase: new Map(), lpToDisplay: new Map(), decimals: new Map([[1114, 0], [1115, 0], [222, 0], [23, 0]]) }
    const prices = new Map([1114, 1115, 222, 23].map(id => [`100:${id}`, '1.000000000000']))
    const accountRows = aggregateTradeRows(trades.flatMap(t => rowsForTrade(t, 100, aliases, prices).tradeRows))
      .map(r => [r.account === a ? 'a' : 'b', r.asset_id, r.native_volume_sell, r.native_volume_buy])
      .sort((x, y) => String(x).localeCompare(String(y)))
    expect(accountRows).toEqual([
      ['a', 1114, '4740', '0'], ['a', 222, '4755', '4755'], ['a', 23, '0', '4741'],
      ['b', 1115, '4', '0'], ['b', 23, '0', '4'],
    ])
  })

  it('books a several-owner ICE solution to each owner\'s fill, from the solution call', () => {
    const pot = '0x6d6f646c6963655f696365230000000000000000000000000000000000000000'
    const a = '0x' + 'a'.repeat(64)
    const b = '0x' + 'b'.repeat(64)
    const route = (event_index: number, input: [number, string], output: [number, string]) => ({
      block_height: 100, extrinsic_index: 2, event_index, event_name: 'Broadcast.Swapped3',
      args_json: JSON.stringify({
        swapper: pot, fillerType: { __kind: 'Stableswap' }, operation: { __kind: 'ExactIn' },
        inputs: [{ asset: input[0], amount: input[1] }], outputs: [{ asset: output[0], amount: output[1] }],
      }),
    })
    const payout = (event_index: number, to: string, currencyId: number, amount: string) => ({
      block_height: 100, extrinsic_index: 2, event_index, event_name: 'Currencies.Transferred',
      args_json: JSON.stringify({ from: pot, to, currencyId, amount }),
    })
    const rows = [route(1, [222, '12'], [5, '13']), route(2, [10, '300'], [5, '350']), payout(3, a, 5, '363'), payout(4, b, 222, '320')]
    const call = {
      block_height: 100, extrinsic_index: 2,
      call_args_json: JSON.stringify({ solution: { resolvedIntents: [
        { id: '1', data: { __kind: 'Swap', value: { assetIn: 222, assetOut: 5, amountIn: '333', amountOut: '363' } } },
        { id: '2', data: { __kind: 'Swap', value: { assetIn: 10, assetOut: 222, amountIn: '300', amountOut: '320' } } },
      ] } }),
    }

    // Without the call the pot keeps the routes, as before.
    expect(decodeBlockTrades(rows).map(t => t.trade.account)).toEqual([pot, pot])

    const trades = decodeBlockTrades(rows, new Map(), [call]).map(t => t.trade)
    expect(trades.map(t => [t.account, !!t.bookedAsIceFills, !!t.iceFill])).toEqual([
      [pot, true, false], [pot, true, false], [a, false, true], [b, false, true],
    ])

    const aliases: AliasState = { atokenToBase: new Map(), lpToDisplay: new Map(), decimals: new Map([[5, 0], [10, 0], [222, 0]]) }
    const prices = new Map([['100:5', '1.000000000000'], ['100:10', '1.000000000000'], ['100:222', '1.000000000000']])
    const [routeRows, , fillRows] = trades.map(t => rowsForTrade(t, 100, aliases, prices))
    expect(routeRows.tradeRows).toEqual([])
    expect(routeRows.priceRows.map(r => r.asset_id).sort((x, y) => x - y)).toEqual([5, 222])
    expect(fillRows.priceRows).toEqual([])
    expect(fillRows.tradeRows.map(r => [r.account, r.asset_id, r.native_volume_sell, r.native_volume_buy])).toEqual([
      [a, 222, '333', '0'], [a, 5, '0', '363'],
    ])
  })

  // One solution, both extractors: the live one over the block's events and call,
  // the repair over the same block's raw rows and raw call. Shared booking means
  // the per-account rows must be identical — two owners booked their fills, a
  // second solution in the block with one owner keeps its routes on that owner,
  // and a zero-route solution in a third extrinsic books its owners too.
  // The route attribution, both extractors over the same solution: A's route runs
  // through an aToken (114, an alias of A's own 1114), HOLLAR and an Omnipool hop;
  // B's is a one-hop route. The rows must be identical, and A's alias of its own
  // input asset must be left to the fill like the asset itself.
  // Block ~17.7M on: the payouts exceed the call's floors, and only the Intent
  // events state them. Both extractors read the events and book the same fills.
  it('books fills from the Intent events\' amounts, as the live extractor does', () => {
    const pot = '0x6d6f646c6963655f696365230000000000000000000000000000000000000000'
    const [a, b] = ['a1', 'b2'].map(byte => '0x' + byte.repeat(32))
    const runtimeFor = (name: string) => ({
      events: { checkType: (eventName: string) => eventName === name },
      decodeJsonEventRecordArguments: (event: { args: unknown }) => event.args,
    })
    const event = (name: string, args: Record<string, unknown>) => ({ name, extrinsicIndex: 2, block: { _runtime: runtimeFor(name) }, args })
    const liveEvents = [
      event('Broadcast.Swapped3', { fillerType: { __kind: 'Stableswap' }, operation: { __kind: 'ExactIn' }, fees: [], swapper: pot, filler: 'pool', operationStack: [],
        inputs: [{ asset: 10, amount: 1000n }], outputs: [{ asset: 1115, amount: 999052n }] }),
      event('Broadcast.Swapped3', { fillerType: { __kind: 'Stableswap' }, operation: { __kind: 'ExactIn' }, fees: [], swapper: pot, filler: 'pool', operationStack: [],
        inputs: [{ asset: 34, amount: 40n }], outputs: [{ asset: 1115, amount: 596141n }] }),
      event('Currencies.Transferred', { from: pot, to: a, currencyId: 1115, amount: 999052n }),
      // The live runtime decodes a U128 id as a bigint; the call states it as a decimal string.
      event('Intent.IntentResolved', { id: 33140872386953638669946191887486n, amountIn: 1000n, amountOut: 999052n }),
      event('Currencies.Transferred', { from: pot, to: b, currencyId: 1115, amount: 596141n }),
      // A partial fill: less in than the call's figure, more out than its floor.
      event('Intent.IntentResovedPartially', { id: 33140858773256512272297099279478n, amountIn: 40n, amountOut: 596141n }),
    ]
    const args = { solution: { resolvedIntents: [
      { id: '33140872386953638669946191887486', data: { __kind: 'Swap', value: { assetIn: 10, assetOut: 1115, amountIn: '1000', amountOut: '999050' } } },
      { id: '33140858773256512272297099279478', data: { __kind: 'Swap', value: { assetIn: 34, assetOut: 1115, amountIn: '42', amountOut: '596079' } } },
    ], trades: [] } }
    const rawRows = liveEvents.map((e, i) => ({
      block_height: 100, extrinsic_index: 2, event_index: i, event_name: e.name,
      args_json: JSON.stringify(e.args, (_, v) => typeof v === 'bigint' ? v.toString() : v),
    }))
    const assets = [10, 34, 1115]
    const decimals = new Map(assets.map(id => [id, 0]))
    const live = extractTradeVolumeFromSwaps(liveEvents, 100, 443, new Map(assets.map(id => [id, '1.000000000000'])), decimals, undefined,
      { calls: [{ name: 'ICE.submit_solution', extrinsicIndex: 2, address: [], args }] })
    const aliases: AliasState = { atokenToBase: new Map(), lpToDisplay: new Map(), decimals }
    const trades = decodeBlockTrades(rawRows, new Map(), [{ block_height: 100, extrinsic_index: 2, call_args_json: JSON.stringify(args) }])
    const repaired = aggregateTradeRows(trades.flatMap(t => rowsForTrade(t.trade, 100, aliases, new Map(assets.map(id => [`100:${id}`, '1.000000000000']))).tradeRows))
    const key = (row: { account: string; asset_id: number }) => `${row.account}:${row.asset_id}`
    const sorted = <T extends { account: string; asset_id: number }>(rows: T[]) => [...rows].sort((x, y) => key(x).localeCompare(key(y)))
    expect(sorted(repaired)).toEqual(sorted(live))
    expect(sorted(live).map(r => [r.account === a ? 'a' : r.account === b ? 'b' : r.account, r.asset_id, r.native_volume_sell, r.native_volume_buy])).toEqual([
      ['a', 10, '1000', '0'], ['a', 1115, '0', '999052'], ['b', 1115, '0', '596141'], ['b', 34, '40', '0'],
    ])
  })

  it('books a route one intent paid for alone exactly as the live extractor does, aliases included', () => {
    const pot = '0x6d6f646c6963655f696365230000000000000000000000000000000000000000'
    const [a, b] = ['a1', 'b2'].map(byte => '0x' + byte.repeat(32))
    type Leg = { filler: string; input: [number, bigint]; output: [number, bigint] }
    const legs: Leg[] = [
      { filler: 'AAVE', input: [1114, 4738n], output: [114, 4738n] },
      { filler: 'Stableswap', input: [114, 4738n], output: [222, 4755n] },
      { filler: 'Omnipool', input: [222, 4755n], output: [1, 90n] },
      { filler: 'Omnipool', input: [1, 90n], output: [23, 4740n] },
      { filler: 'Stableswap', input: [1115, 4n], output: [23, 4n] },
    ]
    const payouts: Array<[string, number, bigint]> = [[a, 23, 4741n], [b, 23, 4n]]
    const hop = (pool: string, assetIn: number, assetOut: number) => ({ pool: { __kind: pool }, assetIn, assetOut })
    const args = { solution: {
      resolvedIntents: [
        { id: '1', data: { __kind: 'Swap', value: { assetIn: 1114, assetOut: 23, amountIn: '4740', amountOut: '4741' } } },
        { id: '2', data: { __kind: 'Swap', value: { assetIn: 1115, assetOut: 23, amountIn: '4', amountOut: '4' } } },
      ],
      trades: [
        { direction: { __kind: 'ExactIn' }, amountIn: '4738', amountOut: '4740', route: [hop('Aave', 1114, 114), hop('Stableswap', 114, 222), hop('Omnipool', 222, 23)] },
        { direction: { __kind: 'ExactIn' }, amountIn: '4', amountOut: '4', route: [hop('Stableswap', 1115, 23)] },
      ],
    } }
    const runtimeFor = (name: string) => ({
      events: { checkType: (eventName: string) => eventName === name },
      decodeJsonEventRecordArguments: (event: { args: unknown }) => event.args,
    })
    const liveEvents = [
      ...legs.map(leg => ({
        name: 'Broadcast.Swapped3', extrinsicIndex: 2, block: { _runtime: runtimeFor('Broadcast.Swapped3') },
        args: { fillerType: { __kind: leg.filler }, operation: { __kind: 'ExactIn' }, fees: [], swapper: pot, filler: 'pool', operationStack: [],
          inputs: [{ asset: leg.input[0], amount: leg.input[1] }], outputs: [{ asset: leg.output[0], amount: leg.output[1] }] },
      })),
      ...payouts.map(([to, currencyId, amount]) => ({
        name: 'Currencies.Transferred', extrinsicIndex: 2, block: { _runtime: runtimeFor('Currencies.Transferred') },
        args: { from: pot, to, currencyId, amount },
      })),
    ]
    const rawRows = liveEvents.map((event, i) => ({
      block_height: 100, extrinsic_index: 2, event_index: i, event_name: event.name,
      args_json: JSON.stringify(event.args, (_, v) => typeof v === 'bigint' ? v.toString() : v),
    }))
    const assets = [1, 23, 114, 222, 1114, 1115]
    const decimals = new Map(assets.map(id => [id, 0]))
    const live = extractTradeVolumeFromSwaps(liveEvents, 100, 443, new Map(assets.map(id => [id, '1.000000000000'])), decimals,
      id => (id === 114 ? 1114 : id), { calls: [{ name: 'ICE.submit_solution', extrinsicIndex: 2, address: [], args }] })
    const aliases: AliasState = { atokenToBase: new Map([[114, 1114]]), lpToDisplay: new Map(), decimals }
    const trades = decodeBlockTrades(rawRows, new Map(), [{ block_height: 100, extrinsic_index: 2, call_args_json: JSON.stringify(args) }])
    const repaired = aggregateTradeRows(trades.flatMap(t => rowsForTrade(t.trade, 100, aliases, new Map(assets.map(id => [`100:${id}`, '1.000000000000']))).tradeRows))

    const key = (row: { account: string; asset_id: number }) => `${row.account}:${row.asset_id}`
    const sorted = <T extends { account: string; asset_id: number }>(rows: T[]) => [...rows].sort((x, y) => key(x).localeCompare(key(y)))
    expect(sorted(repaired)).toEqual(sorted(live))
    expect(sorted(live).map(r => [r.account === a ? 'a' : 'b', r.asset_id, r.native_volume_sell, r.native_volume_buy])).toEqual([
      // A: its fill in 1114 (the aToken 114 is 1114 canonically: left to the fill) and 23; HOLLAR is the hop it gains.
      ['a', 1114, '4740', '0'], ['a', 222, '4755', '4755'], ['a', 23, '0', '4741'],
      ['b', 1115, '4', '0'], ['b', 23, '0', '4'],
    ])
  })

  it('books ICE solutions exactly as the live extractor does', () => {
    const pot = '0x6d6f646c6963655f696365230000000000000000000000000000000000000000'
    const [a, b, c, d] = ['a1', 'b2', 'c3', 'd4'].map(byte => '0x' + byte.repeat(32))
    type Item =
      | { kind: 'route'; x: number; input: [number, bigint]; output: [number, bigint] }
      | { kind: 'transfer'; x: number; name: string; from: string; to: string; asset: number; amount: bigint }
    const items: Item[] = [
      { kind: 'route', x: 2, input: [222, 12n], output: [5, 13n] },
      { kind: 'route', x: 2, input: [10, 300n], output: [5, 350n] },
      { kind: 'transfer', x: 2, name: 'Currencies.Transferred', from: pot, to: a, asset: 5, amount: 363n },
      { kind: 'transfer', x: 2, name: 'Currencies.Transferred', from: pot, to: b, asset: 222, amount: 320n },
      { kind: 'transfer', x: 3, name: 'Tokens.Transfer', from: c, to: pot, asset: 10, amount: 50n },
      { kind: 'route', x: 3, input: [10, 50n], output: [222, 49n] },
      { kind: 'transfer', x: 3, name: 'Currencies.Transferred', from: pot, to: c, asset: 222, amount: 49n },
      { kind: 'transfer', x: 4, name: 'Currencies.Transferred', from: pot, to: d, asset: 0, amount: 7n },
      { kind: 'transfer', x: 4, name: 'Currencies.Transferred', from: pot, to: a, asset: 10, amount: 8n },
    ]
    const solution = (intents: Array<[number, string, number, string]>) => ({ solution: { resolvedIntents: intents.map(([assetIn, amountIn, assetOut, amountOut], i) => ({
      id: String(i), data: { __kind: 'Swap', value: { assetIn, assetOut, amountIn, amountOut } },
    })), trades: [] } })
    const calls = new Map<number, unknown>([
      [2, solution([[222, '333', 5, '363'], [10, '300', 222, '320']])],
      [4, solution([[10, '8', 0, '7'], [0, '7', 10, '8']])],
    ])

    const runtimeFor = (name: string) => ({
      events: { checkType: (eventName: string) => eventName === name },
      decodeJsonEventRecordArguments: (event: { args: unknown }) => event.args,
    })
    const liveEvents = items.map(item => ({
      name: item.kind === 'route' ? 'Broadcast.Swapped3' : item.name,
      extrinsicIndex: item.x,
      block: { _runtime: runtimeFor(item.kind === 'route' ? 'Broadcast.Swapped3' : item.name) },
      args: item.kind === 'route'
        ? { fillerType: { __kind: 'Stableswap' }, operation: { __kind: 'ExactIn' }, fees: [], swapper: pot, filler: 'pool', operationStack: [],
          inputs: [{ asset: item.input[0], amount: item.input[1] }], outputs: [{ asset: item.output[0], amount: item.output[1] }] }
        : { from: item.from, to: item.to, currencyId: item.asset, amount: item.amount },
    }))
    const rawRows = items.map((item, i) => ({
      block_height: 100, extrinsic_index: item.x, event_index: i, event_name: liveEvents[i].name,
      args_json: JSON.stringify(liveEvents[i].args, (_, v) => typeof v === 'bigint' ? v.toString() : v),
    }))

    const assets = [0, 5, 10, 222]
    const livePrices = new Map(assets.map(id => [id, '1.000000000000']))
    const decimals = new Map(assets.map(id => [id, 0]))
    const live = extractTradeVolumeFromSwaps(liveEvents, 100, 443, livePrices, decimals, undefined, {
      calls: [...calls].map(([extrinsicIndex, args]) => ({ name: 'ICE.submit_solution', extrinsicIndex, address: [], args })),
    })

    const aliases: AliasState = { atokenToBase: new Map(), lpToDisplay: new Map(), decimals }
    const repairPrices = new Map(assets.map(id => [`100:${id}`, '1.000000000000']))
    const trades = decodeBlockTrades(rawRows, new Map(), [...calls].map(([extrinsic_index, args]) => ({
      block_height: 100, extrinsic_index, call_args_json: JSON.stringify(args),
    })))
    const repaired = aggregateTradeRows(trades.flatMap(t => rowsForTrade(t.trade, 100, aliases, repairPrices).tradeRows))

    const key = (row: { account: string; asset_id: number }) => `${row.account}:${row.asset_id}`
    const sorted = <T extends { account: string; asset_id: number }>(rows: T[]) => [...rows].sort((x, y) => key(x).localeCompare(key(y)))
    expect(sorted(repaired)).toEqual(sorted(live))
    expect(new Set(live.map(row => row.account))).toEqual(new Set([a, b, c, d]))
    expect(live.some(row => row.account === pot)).toBe(false)
  })

  // A route leg that fills an OTC order: the fills take the pot's side and the
  // maker keeps its mirrored one, in live and in repair alike.
  it('keeps the OTC maker of a fill-booked ICE route leg, exactly as the live extractor does', () => {
    const pot = '0x6d6f646c6963655f696365230000000000000000000000000000000000000000'
    const [a, b, maker] = ['a1', 'b2', 'c3'].map(byte => '0x' + byte.repeat(32))
    const swap = (fillerType: unknown, swapper: string, filler: string, input: [number, bigint], output: [number, bigint]) => ({
      name: 'Broadcast.Swapped3',
      args: { fillerType, operation: { __kind: 'ExactIn' }, fees: [], swapper, filler, operationStack: [],
        inputs: [{ asset: input[0], amount: input[1] }], outputs: [{ asset: output[0], amount: output[1] }] },
    })
    const items = [
      { name: 'OTC.PartiallyFilled', args: { orderId: 7, who: pot, amountIn: 12n, amountOut: 13n, fee: 0n } },
      swap({ __kind: 'OTC', value: 7 }, maker, pot, [222, 12n], [5, 13n]),
      swap({ __kind: 'Stableswap' }, pot, 'pool', [10, 300n], [5, 350n]),
      { name: 'Currencies.Transferred', args: { from: pot, to: a, currencyId: 5, amount: 363n } },
      { name: 'Currencies.Transferred', args: { from: pot, to: b, currencyId: 222, amount: 320n } },
    ]
    const call = { solution: { resolvedIntents: [
      { id: '0', data: { __kind: 'Swap', value: { assetIn: 222, assetOut: 5, amountIn: '333', amountOut: '363' } } },
      { id: '1', data: { __kind: 'Swap', value: { assetIn: 10, assetOut: 222, amountIn: '300', amountOut: '320' } } },
    ], trades: [] } }

    const liveEvents = items.map(item => ({
      ...item, extrinsicIndex: 2,
      block: { _runtime: {
        events: { checkType: (eventName: string) => eventName === item.name },
        decodeJsonEventRecordArguments: (event: { args: unknown }) => event.args,
      } },
    }))
    const assets = [5, 10, 222]
    const decimals = new Map(assets.map(id => [id, 0]))
    const live = extractTradeVolumeFromSwaps(liveEvents, 100, 443, new Map(assets.map(id => [id, '1.000000000000'])), decimals, undefined, {
      calls: [{ name: 'ICE.submit_solution', extrinsicIndex: 2, address: [], args: call }],
    })
    const rawRows = items.map((item, i) => ({
      block_height: 100, extrinsic_index: 2, event_index: i, event_name: item.name,
      args_json: JSON.stringify(item.args, (_, v) => typeof v === 'bigint' ? v.toString() : v),
    }))
    const trades = decodeBlockTrades(rawRows, new Map(), [{ block_height: 100, extrinsic_index: 2, call_args_json: JSON.stringify(call) }])
    const aliases: AliasState = { atokenToBase: new Map(), lpToDisplay: new Map(), decimals }
    const repaired = aggregateTradeRows(trades.flatMap(t =>
      rowsForTrade(t.trade, 100, aliases, new Map(assets.map(id => [`100:${id}`, '1.000000000000']))).tradeRows))

    const key = (row: { account: string; asset_id: number }) => `${row.account}:${row.asset_id}`
    const sorted = <T extends { account: string; asset_id: number }>(rows: T[]) => [...rows].sort((x, y) => key(x).localeCompare(key(y)))
    expect(sorted(repaired)).toEqual(sorted(live))
    expect(sorted(live.filter(row => row.account === maker)).map(row => [row.asset_id, row.native_volume_sell, row.native_volume_buy, row.counterparty]))
      .toEqual([[222, '0', '12', 1], [5, '13', '0', 1]])
    expect(live.some(row => row.account === pot)).toBe(false)
  })

  // A chunk's block list rides to ClickHouse as an HTTP query parameter, which
  // the server caps at 128 KiB: a busy 20,000-block chunk names more blocks than
  // fit. Key lists are therefore sent in slices.
  it('slices a key list into bounded batches, in order and without loss', () => {
    expect(chunked([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]])
    expect(chunked([1, 2], 5)).toEqual([[1, 2]])
    expect(chunked([], 3)).toEqual([])
  })

  it('builds generic canonical asset aliases from raw snapshots', () => {
    const aliases = aliasStateFromSnapshot(JSON.stringify({
      assets: {
        items: [
          { assetId: 5, decimals: 10 },
          { assetId: 1001, decimals: 10 },
          { assetId: 690, decimals: 18 },
          { assetId: 69, decimals: 18 },
        ],
        atoken_equivalences: [[5, 1001]],
        lp_equivalences: [[690, 69]],
      },
    }))

    expect(canonicalAssetId(1001, aliases)).toBe(5)
    expect(canonicalAssetId(690, aliases)).toBe(69)
    expect(aliases.decimals.get(1001)).toBe(10)
  })

  it('infers LP aliases from snapshot asset symbols when explicit equivalences are absent', () => {
    const aliases = aliasStateFromSnapshot(JSON.stringify({
      assets: {
        items: [
          { assetId: 69, symbol: 'GDOT', decimals: 18 },
          { assetId: 690, symbol: '2-Pool-GDOT', decimals: 18 },
        ],
      },
    }))

    expect(canonicalAssetId(690, aliases)).toBe(69)
  })

  // Live books with the snapshot's lists and nothing else: 2-Pool-HUSDT (115) is
  // no alias of HUSDT (1111) there, and its candle volume stays under 115.
  it('takes the snapshot\'s explicit equivalences as the whole alias state, guessing nothing', () => {
    const aliases = aliasStateFromSnapshot(JSON.stringify({
      assets: {
        items: [
          { assetId: 115, symbol: '2-Pool-HUSDT', decimals: 18 },
          { assetId: 1111, symbol: 'HUSDT', decimals: 18 },
          { assetId: 1115, symbol: 'HUSDT', decimals: 18 },
          { assetId: 5, symbol: 'DOT', decimals: 10 },
          { assetId: 1001, symbol: 'aDOT', decimals: 10 },
        ],
        atoken_equivalences: [[5, 1001]],
        lp_equivalences: [],
      },
    }))

    expect(canonicalAssetId(115, aliases)).toBe(115)
    expect(canonicalAssetId(1001, aliases)).toBe(5)
  })

  it('skips wrapper self-conversions before account and price aggregation', () => {
    const aliases: AliasState = {
      atokenToBase: new Map([[1001, 5]]),
      lpToDisplay: new Map(),
      decimals: new Map([
        [5, 10],
        [1001, 10],
        [10, 6],
      ]),
    }
    const prices = new Map([
      ['123:5', '2.000000000000'],
      ['123:1001', '2.000000000000'],
      ['123:10', '1.000000000000'],
    ])
    const wrap: DecodedTrade = {
      account: 'alice',
      inputs: [{ assetId: 5, amount: 1_000_000_0000n }],
      outputs: [{ assetId: 1001, amount: 1_000_000_0000n }],
    }
    const swap: DecodedTrade = {
      account: 'alice',
      inputs: [{ assetId: 1001, amount: 1_000_000_0000n }],
      outputs: [{ assetId: 10, amount: 20_000_000n }],
    }

    const first = rowsForTrade(wrap, 123, aliases, prices)
    const second = rowsForTrade(swap, 123, aliases, prices)

    expect(first.tradeRows).toEqual([])
    expect(first.priceRows).toEqual([])
    expect(second.tradeRows).toHaveLength(2)
    expect(second.tradeRows[0]).toMatchObject({
      asset_id: 5,
      native_volume_sell: '10000000000',
      usd_volume_sell: '2.000000000000',
      native_volume_buy: '0',
      usd_volume_buy: '0.000000000000',
    })
    expect(second.tradeRows[1]).toMatchObject({
      asset_id: 10,
      native_volume_buy: '20000000',
      usd_volume_buy: '20.000000000000',
    })
  })

  it('falls back to canonical prices for priced wrapper repair rows', () => {
    const aliases: AliasState = {
      atokenToBase: new Map(),
      lpToDisplay: new Map([[690, 69]]),
      decimals: new Map([
        [69, 18],
        [690, 18],
        [10, 6],
      ]),
    }
    const prices = new Map([
      ['123:69', '1.250000000000'],
      ['123:10', '1.000000000000'],
    ])
    const trade: DecodedTrade = {
      account: 'alice',
      inputs: [{ assetId: 690, amount: 2_000_000_000_000_000_000n }],
      outputs: [{ assetId: 10, amount: 2_500_000n }],
    }

    const result = rowsForTrade(trade, 123, aliases, prices)

    expect(result.tradeRows[0]).toMatchObject({
      asset_id: 69,
      native_volume_sell: '2000000000000000000',
      usd_volume_sell: '2.500000000000',
    })
    expect(result.priceRows[0]).toMatchObject({
      asset_id: 69,
      native_volume_sell: '2000000000000000000',
      usd_volume_sell: '2.500000000000',
    })
  })

  it('clears stale price volumes when a touched priced key has no corrected volume', () => {
    const existing: ExistingPriceRowFixture[] = [{
      asset_id: 5,
      block_height: 123,
      block_timestamp: '2026-06-21 00:00:00',
      usd_price: '2.000000000000',
      native_volume_buy: '10000000000',
      native_volume_sell: '10000000000',
      usd_volume_buy: '2.000000000000',
      usd_volume_sell: '2.000000000000',
      hops: 0,
    }]
    const corrected: PriceVolumeRow[] = []

    expect(buildRepairedPriceRows(existing, corrected)).toEqual([{
      asset_id: 5,
      block_height: 123,
      block_timestamp: '2026-06-21 00:00:00',
      usd_price: '2.000000000000',
      native_volume_buy: '0',
      native_volume_sell: '0',
      usd_volume_buy: '0.000000000000',
      usd_volume_sell: '0.000000000000',
      hops: 0,
    }])
  })

  // A scoped repair only writes the targeted assets' rows, so a leg of some
  // other asset that has no indexed price is booked unpriced and never counted
  // as a problem — its row is discarded anyway.
  it('values only the targeted assets when the repair is scoped', () => {
    // Asset 4200 has neither a price nor snapshot decimals here — the two
    // things a valuation demands and an out-of-scope leg may lack.
    const aliases: AliasState = { atokenToBase: new Map(), lpToDisplay: new Map(), decimals: new Map([[1, 12]]) }
    const prices = new Map([['123:1', '5.000000000000']])
    const trade: DecodedTrade = {
      account: 'alice',
      inputs: [{ assetId: 1, amount: 1_000_000_000_000n }],
      outputs: [{ assetId: 4200, amount: 7n }],
    }

    const scoped = rowsForTrade(trade, 123, aliases, prices, new Set([1]))
    expect(scoped.unpricedLegs).toBe(0)
    expect(scoped.priceRows.find(row => row.asset_id === 1)).toMatchObject({ native_volume_sell: '1000000000000', usd_volume_sell: '5.000000000000' })
    expect(scoped.priceRows.find(row => row.asset_id === 4200)).toMatchObject({ native_volume_buy: '7', usd_volume_buy: '0.000000000000' })
    expect(rowsForTrade(trade, 123, aliases, new Map([...prices, ['123:4200', '1.000000000000']]), new Set([1])).priceRows).toHaveLength(2)
  })

  // The live extractor books a leg whose asset has no price at event time as
  // no USD volume, and the live writer keeps no price row for it (a row priced
  // at 0 would put a 0 low into every candle of its bucket). A repair of that
  // block writes exactly what the live path wrote — nothing for the leg — and
  // says so, since a run that skips thousands of legs is a broken price load,
  // not a gap.
  it('books nothing for a targeted leg without an event-time price, like the live extractor, and reports it', () => {
    const aliases: AliasState = { atokenToBase: new Map(), lpToDisplay: new Map(), decimals: new Map([[1, 12], [0, 12]]) }
    const prices = new Map([['123:0', '0.010000000000']])
    const trade: DecodedTrade = {
      account: 'router',
      inputs: [{ assetId: 1, amount: 1_040_000_000_000n }],
      outputs: [{ assetId: 0, amount: 1_159_565_575_244_418n }],
    }

    const rows = rowsForTrade(trade, 123, aliases, prices, new Set([1]))
    expect(rows.unpricedLegs).toBe(1)
    // No price row for H2O at all — not a zero-priced one.
    expect(rows.priceRows.find(row => row.asset_id === 1)).toBeUndefined()
    // The counterparty leg was never in scope; its row carries on as before.
    expect(rows.priceRows.find(row => row.asset_id === 0)).toMatchObject({ native_volume_buy: '1159565575244418' })
    // The account's own ledger keeps the native amount, unpriced, as live does.
    expect(rows.tradeRows.find(row => row.asset_id === 1)).toMatchObject({ native_volume_sell: '1040000000000', usd_volume_sell: '0.000000000000' })

    // Missing decimals are the same kind of gap.
    const noDecimals: AliasState = { atokenToBase: new Map(), lpToDisplay: new Map(), decimals: new Map([[0, 12]]) }
    expect(rowsForTrade(trade, 123, noDecimals, new Map([...prices, ['123:1', '5.000000000000']]), new Set([1])).unpricedLegs).toBe(1)

    // An unscoped repair holds every leg to the same rule rather than aborting.
    const unscoped = rowsForTrade(trade, 123, aliases, prices)
    expect(unscoped.unpricedLegs).toBe(1)
    expect(unscoped.priceRows.map(row => row.asset_id)).toEqual([0])
  })

  it('fails when corrected volume has no positive indexed price', () => {
    const existing: ExistingPriceRowFixture[] = [{
      asset_id: 5,
      block_height: 123,
      block_timestamp: '2026-06-21 00:00:00',
      usd_price: '0',
      native_volume_buy: '10000000000',
      native_volume_sell: '0',
      usd_volume_buy: '0.000000000000',
      usd_volume_sell: '0.000000000000',
      hops: 0,
    }]
    const corrected: PriceVolumeRow[] = [{
      asset_id: 5,
      block_height: 123,
      native_volume_buy: '10000000000',
      native_volume_sell: '0',
      usd_volume_buy: '0.000000000000',
      usd_volume_sell: '0.000000000000',
    }]

    expect(() => buildRepairedPriceRows(existing, corrected)).toThrow('without a positive indexed USD price')
  })

  it('defaults --from-block repairs through the current safe tip', async () => {
    const client = {
      query: () => ({
        json: async () => [{ max_block: 1000 }],
      }),
    } as unknown as ClickHouseClient

    await expect(resolveRange(client, parseArgs(['--from-block=900']))).resolves.toEqual({
      from: 900,
      to: 900,
      safeTip: 900,
    })
  })

  it('parses asset filters for scoped repair runs', () => {
    const args = parseArgs(['--from-block=123', '--asset-ids=34,20,34'])

    expect([...(args.assetIds ?? [])]).toEqual([34, 20])
  })

  it('forces the ohlc target back on when --skip-ohlc is combined with an explicit prices target', () => {
    const args = parseArgs(['--from-block=123', '--targets=prices', '--skip-ohlc'])

    expect([...args.targets].sort()).toEqual(['ohlc', 'prices'])
  })

  it('forces the ohlc target back on when --skip-ohlc is combined with the default targets', () => {
    const args = parseArgs(['--from-block=123', '--skip-ohlc'])

    expect([...args.targets].sort()).toEqual(['ohlc', 'prices', 'trade-volume'])
  })

  it('honors --skip-ohlc when prices are not among the requested targets', () => {
    const args = parseArgs(['--from-block=123', '--targets=trade-volume', '--skip-ohlc'])

    expect([...args.targets]).toEqual(['trade-volume'])
  })
})

describe('volume repair: Uniswap v3 pool swaps', () => {
  const POOL = '0x5c6208a3c316a801f8996750aa7b6f45fc988548'
  const pools = new Map([[POOL, { token0AssetId: 1001, token1AssetId: 222 }]])
  const swapRow = (block_height: number, extrinsic_index: number) => ({
    block_height,
    extrinsic_index,
    event_name: 'EVM.Log',
    args_json: JSON.stringify({
      log: {
        address: POOL,
        topics: [
          '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67',
          '0x0000000000000000000000005a79de848626994c4099640ef5c48fd65dae4159',
          '0x0000000000000000000000006e896769ddecd994f63e5772218a820918e0ff6f',
        ],
        data: '0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffe6dbabd300000000000000000000000000000000000000000000000000a411a5b06516450000000000000000000000000000000000002a5f9ddcd191e225a5b8b880afcb0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002d5f3',
      },
    }),
  })
  const routedRow = (block_height: number, extrinsic_index: number) => ({
    block_height,
    extrinsic_index,
    event_name: 'Broadcast.Swapped3',
    args_json: JSON.stringify({
      swapper: '0xrouted', fillerType: { __kind: 'UniswapV3' }, operation: { __kind: 'ExactIn' },
      inputs: [{ asset: 222, amount: '46181299507238469' }], outputs: [{ asset: 1001, amount: '421811245' }],
    }),
  })

  // The repair reads the same raw rows the live extractor saw as events, so a
  // pool's Swap log is a trade of the recipient — and is dropped when the
  // extrinsic's Broadcast fill already booked the hop.
  it('decodes a direct swap from its EVM.Log row and skips the log of a routed one', () => {
    const trades = decodeBlockTrades([
      swapRow(14395782, 4),
      swapRow(14395790, 2), routedRow(14395790, 2),
      swapRow(14395791, 2), routedRow(14395791, 3),
    ], pools)
    expect(trades.map(t => [t.blockHeight, t.trade.account, t.trade.filler, t.trade.inputs, t.trade.outputs])).toEqual([
      [14395782, '0x455448006e896769ddecd994f63e5772218a820918e0ff6f0000000000000000', 'UniswapV3', [{ assetId: 222, amount: 46181299507238469n }], [{ assetId: 1001, amount: 421811245n }]],
      [14395790, '0xrouted', 'UniswapV3', [{ assetId: 222, amount: 46181299507238469n }], [{ assetId: 1001, amount: 421811245n }]],
      [14395791, '0x455448006e896769ddecd994f63e5772218a820918e0ff6f0000000000000000', 'UniswapV3', [{ assetId: 222, amount: 46181299507238469n }], [{ assetId: 1001, amount: 421811245n }]],
      [14395791, '0xrouted', 'UniswapV3', [{ assetId: 222, amount: 46181299507238469n }], [{ assetId: 1001, amount: 421811245n }]],
    ])
  })

  it('ignores EVM.Log rows without a pool index', () => {
    expect(decodeBlockTrades([swapRow(14395782, 4)])).toEqual([])
  })
})

describe('--block-list', () => {
  it('reads heights deduplicated and ascending, and refuses anything else', () => {
    expect(parseBlockList('18236378\n18236372, 18236378\n\n')).toEqual([18236372, 18236378])
    expect(() => parseBlockList('18236378 x')).toThrow(/not a block height/)
  })

  it('repairs trade volume only', () => {
    expect(() => parseArgs(['--block-list=f'])).toThrow(/--targets=trade-volume/)
    expect(parseArgs(['--block-list=f', '--targets=trade-volume'])).toMatchObject({ blockList: 'f' })
  })

  it('refuses a listed block whose trades rebuild no account row, before deleting anything', async () => {
    const commands: string[] = []
    const feeProcessor = '0x6d6f646c66656570726f632f0000000000000000000000000000000000000000'
    const client = {
      query: async ({ query }: { query: string }) => ({
        json: async () => query.includes('raw_events') ? [{
          block_height: 18236378, extrinsic_index: 1, event_index: 0, event_name: 'Broadcast.Swapped3',
          args_json: JSON.stringify({ swapper: feeProcessor, fillerType: { __kind: 'Omnipool' }, operation: { __kind: 'ExactIn' },
            inputs: [{ asset: 5, amount: '10' }], outputs: [{ asset: 0, amount: '20' }] }),
        }] : query.includes('raw_block_snapshots') ? [{ block_height: 18236378, payload_json: '{}' }] : [],
      }),
      command: async ({ query }: { query: string }) => { commands.push(query) },
      insert: async () => { commands.push('insert') },
    } as unknown as ClickHouseClient
    await expect(repairChunk(client, {
      from: 18236378, to: 18236378, unifiedSwapFromBlock: 0, targets: new Set(['trade-volume']),
      apply: true, uniswapV3Pools: new Map(), refuseEmpty: true,
    })).rejects.toThrow(/rebuilt no account row/)
    expect(commands).toEqual([])
  })

  it('refuses a listed block that decodes to no trade, before deleting anything', async () => {
    const commands: string[] = []
    const client = {
      query: async () => ({ json: async () => [] }),
      command: async ({ query }: { query: string }) => { commands.push(query) },
      insert: async () => { commands.push('insert') },
    } as unknown as ClickHouseClient
    await expect(repairChunk(client, {
      from: 18236378, to: 18236378, unifiedSwapFromBlock: 0, targets: new Set(['trade-volume']),
      apply: true, uniswapV3Pools: new Map(), refuseEmpty: true,
    })).rejects.toThrow(/decoded no trade/)
    expect(commands).toEqual([])
  })
})

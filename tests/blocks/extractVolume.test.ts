import { describe, it, expect, vi } from 'vitest';
import { TypeKind } from '@subsquid/substrate-runtime/lib/metadata';
import {
  calculateUsdVolume,
  extractTradeVolumeFromSwaps,
  extractVolumeFromSwaps,
  mergePriceAndVolumeRows,
} from '../../src/blocks/extractVolume.ts';
import type { PriceMap, AssetDecimals } from '../../src/price/types.ts';
import type { PriceRow } from '../../src/db/schema.ts';
import { isSwapEvent } from '../../src/registry/swapEvents.ts';
import { sts, type RuntimeCtx } from '../../src/types/support.ts';
import { broadcast } from '../../src/types/events.ts';
import { readFile } from 'node:fs/promises'
import { OTC_FILL_EVENT_NAMES } from '../../src/blocks/otcCounterparty.js'
import { ICE_SETTLEMENT_TRANSFER_EVENTS, ICE_SOLUTION_CALL, iceResolvedIntents, iceRouteIntents, iceRouteLegs, iceSolutionFills, iceSolutionRoutes, withStatedAmounts, ICE_FILL_EVENTS } from '../../src/blocks/icePotSettlement.js'
import { foldOmnipoolHubHops } from '../../src/blocks/hubHops.js'

function createMockEvent(name: string, args: unknown) {
  const runtime = {
    events: {
      checkType: (eventName: string) => eventName === name,
    },
    decodeJsonEventRecordArguments: (event: { args: unknown }) => event.args,
  };

  return {
    name,
    args,
    block: { _runtime: runtime },
  };
}

describe('calculateUsdVolume', () => {
  it('calculates USD volume from native amount with price', () => {
    const prices: PriceMap = new Map([[5, '2.000000000000']]);
    const decimals: AssetDecimals = new Map([[5, 12]]);

    // 1 token (12 decimals) * price 2.0 = 2.0 USDT
    const result = calculateUsdVolume(1000000000000n, 5, prices, decimals);
    expect(result).toBe('2.000000000000');
  });

  it('handles different decimals (USDT with 6 decimals)', () => {
    const prices: PriceMap = new Map([[10, '1.000000000000']]);
    const decimals: AssetDecimals = new Map([[10, 6]]);

    // 1 USDT (6 decimals) * price 1.0 = 1.0 USDT
    const result = calculateUsdVolume(1000000n, 10, prices, decimals);
    expect(result).toBe('1.000000000000');
  });

  it('returns zero when no price available', () => {
    const prices: PriceMap = new Map();
    const decimals: AssetDecimals = new Map([[5, 12]]);

    const result = calculateUsdVolume(1000000000000n, 5, prices, decimals);
    expect(result).toBe('0.000000000000');
  });

  it('returns zero for zero native amount', () => {
    const prices: PriceMap = new Map([[5, '2.000000000000']]);
    const decimals: AssetDecimals = new Map([[5, 12]]);

    const result = calculateUsdVolume(0n, 5, prices, decimals);
    expect(result).toBe('0.000000000000');
  });

  it('handles large amounts correctly', () => {
    const prices: PriceMap = new Map([[5, '50.000000000000']]);
    const decimals: AssetDecimals = new Map([[5, 12]]);

    // 1,000,000 tokens (12 decimals) * price 50.0 = 50,000,000 USDT
    const result = calculateUsdVolume(1000000000000000000n, 5, prices, decimals);
    expect(result).toBe('50000000.000000000000');
  });

  it('handles fractional results correctly', () => {
    const prices: PriceMap = new Map([[5, '3.000000000000']]);
    const decimals: AssetDecimals = new Map([[5, 12]]);

    // 0.5 tokens (12 decimals) * price 3.0 = 1.5 USDT
    const result = calculateUsdVolume(500000000000n, 5, prices, decimals);
    expect(result).toBe('1.500000000000');
  });

  it('normalizes compact price strings to 12 decimal places', () => {
    const prices: PriceMap = new Map([[5, '1.5']]);
    const decimals: AssetDecimals = new Map([[5, 12]]);

    expect(calculateUsdVolume(1_000_000_000_000n, 5, prices, decimals))
      .toBe('1.500000000000');
  });

  it('rejects malformed prices instead of silently mis-scaling volume', () => {
    const prices: PriceMap = new Map([[5, '1.2.3']]);
    const decimals: AssetDecimals = new Map([[5, 12]]);

    expect(() => calculateUsdVolume(1_000_000_000_000n, 5, prices, decimals))
      .toThrow('Invalid non-negative USD price');
  });

  it('returns zero when asset decimals are unknown', () => {
    const prices: PriceMap = new Map([[5, '1.000000000000']]);
    const decimals: AssetDecimals = new Map(); // Asset 5 not in map

    const result = calculateUsdVolume(1000000000000n, 5, prices, decimals);
    expect(result).toBe('0.000000000000');
  });
});

describe('mergePriceAndVolumeRows', () => {
  it('returns price rows unchanged when no volume rows', () => {
    const priceRows: PriceRow[] = [
      { asset_id: 5, block_height: 100, usd_price: '2.000000000000' },
      { asset_id: 10, block_height: 100, usd_price: '1.500000000000' },
    ];
    const volumeRows: PriceRow[] = [];

    const result = mergePriceAndVolumeRows(priceRows, volumeRows);

    expect(result).toEqual(priceRows);
  });

  it('returns volume rows unchanged when no price rows', () => {
    const priceRows: PriceRow[] = [];
    const volumeRows: PriceRow[] = [
      {
        asset_id: 5,
        block_height: 100,
        usd_price: '0',
        native_volume_sell: '1000',
        usd_volume_sell: '2.000000000000',
        native_volume_buy: '0',
        usd_volume_buy: '0.000000000000',
      },
    ];

    const result = mergePriceAndVolumeRows(priceRows, volumeRows);

    expect(result).toEqual(volumeRows);
  });

  it('merges volume into matching price row', () => {
    const priceRows: PriceRow[] = [
      { asset_id: 5, block_height: 100, usd_price: '2.000000000000' },
    ];
    const volumeRows: PriceRow[] = [
      {
        asset_id: 5,
        block_height: 100,
        usd_price: '0',
        native_volume_sell: '1000',
        usd_volume_sell: '2.500000000000',
        native_volume_buy: '0',
        usd_volume_buy: '0.000000000000',
      },
    ];

    const result = mergePriceAndVolumeRows(priceRows, volumeRows);

    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      asset_id: 5,
      block_height: 100,
      usd_price: '2.000000000000', // Price preserved from price row
      native_volume_sell: '1000',
      usd_volume_sell: '2.500000000000',
      native_volume_buy: '0',
      usd_volume_buy: '0.000000000000',
    });
  });

  it('creates standalone row for non-matching volume', () => {
    const priceRows: PriceRow[] = [
      { asset_id: 5, block_height: 100, usd_price: '2.000000000000' },
    ];
    const volumeRows: PriceRow[] = [
      {
        asset_id: 10,
        block_height: 100,
        usd_price: '0',
        native_volume_buy: '500',
        usd_volume_buy: '1.000000000000',
        native_volume_sell: '0',
        usd_volume_sell: '0.000000000000',
      },
    ];

    const result = mergePriceAndVolumeRows(priceRows, volumeRows);

    expect(result).toHaveLength(2);
    expect(result[0]).toEqual(priceRows[0]); // Original price row unchanged
    expect(result[1]).toEqual(volumeRows[0]); // Volume row added
  });

  it('sums volumes from multiple swaps for same asset', () => {
    const priceRows: PriceRow[] = [];
    const volumeRows: PriceRow[] = [
      {
        asset_id: 5,
        block_height: 100,
        usd_price: '0',
        native_volume_sell: '100',
        usd_volume_sell: '1.000000000000',
        native_volume_buy: '0',
        usd_volume_buy: '0.000000000000',
      },
      {
        asset_id: 5,
        block_height: 100,
        usd_price: '0',
        native_volume_sell: '200',
        usd_volume_sell: '2.000000000000',
        native_volume_buy: '50',
        usd_volume_buy: '0.500000000000',
      },
    ];

    const result = mergePriceAndVolumeRows(priceRows, volumeRows);

    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      asset_id: 5,
      block_height: 100,
      usd_price: '0',
      native_volume_sell: '300', // 100 + 200
      usd_volume_sell: '3.000000000000', // 1.0 + 2.0
      native_volume_buy: '50',
      usd_volume_buy: '0.500000000000',
    });
  });

  it('handles mixed scenario: some assets have price+volume, some only price, some only volume', () => {
    const priceRows: PriceRow[] = [
      { asset_id: 5, block_height: 100, usd_price: '2.000000000000' },
      { asset_id: 10, block_height: 100, usd_price: '1.500000000000' },
    ];
    const volumeRows: PriceRow[] = [
      {
        asset_id: 5, // Has matching price row
        block_height: 100,
        usd_price: '0',
        native_volume_sell: '1000',
        usd_volume_sell: '3.000000000000',
        native_volume_buy: '0',
        usd_volume_buy: '0.000000000000',
      },
      {
        asset_id: 15, // No matching price row
        block_height: 100,
        usd_price: '0',
        native_volume_buy: '500',
        usd_volume_buy: '1.000000000000',
        native_volume_sell: '0',
        usd_volume_sell: '0.000000000000',
      },
    ];

    const result = mergePriceAndVolumeRows(priceRows, volumeRows);

    expect(result).toHaveLength(3);

    // Asset 5: price + volume merged
    const asset5 = result.find(r => r.asset_id === 5);
    expect(asset5).toEqual({
      asset_id: 5,
      block_height: 100,
      usd_price: '2.000000000000',
      native_volume_sell: '1000',
      usd_volume_sell: '3.000000000000',
      native_volume_buy: '0',
      usd_volume_buy: '0.000000000000',
    });

    // Asset 10: price only (no volume)
    const asset10 = result.find(r => r.asset_id === 10);
    expect(asset10).toEqual({
      asset_id: 10,
      block_height: 100,
      usd_price: '1.500000000000',
    });

    // Asset 15: volume only (no price)
    const asset15 = result.find(r => r.asset_id === 15);
    expect(asset15).toEqual({
      asset_id: 15,
      block_height: 100,
      usd_price: '0',
      native_volume_buy: '500',
      usd_volume_buy: '1.000000000000',
      native_volume_sell: '0',
      usd_volume_sell: '0.000000000000',
    });
  });

  it('sums volumes correctly when multiple swaps and price row both exist', () => {
    const priceRows: PriceRow[] = [
      { asset_id: 5, block_height: 100, usd_price: '2.000000000000' },
    ];
    const volumeRows: PriceRow[] = [
      {
        asset_id: 5,
        block_height: 100,
        usd_price: '0',
        native_volume_sell: '100',
        usd_volume_sell: '1.500000000000',
        native_volume_buy: '50',
        usd_volume_buy: '0.250000000000',
      },
      {
        asset_id: 5,
        block_height: 100,
        usd_price: '0',
        native_volume_sell: '200',
        usd_volume_sell: '2.500000000000',
        native_volume_buy: '75',
        usd_volume_buy: '0.750000000000',
      },
    ];

    const result = mergePriceAndVolumeRows(priceRows, volumeRows);

    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      asset_id: 5,
      block_height: 100,
      usd_price: '2.000000000000',
      native_volume_sell: '300', // 100 + 200
      usd_volume_sell: '4.000000000000', // 1.5 + 2.5
      native_volume_buy: '125', // 50 + 75
      usd_volume_buy: '1.000000000000', // 0.25 + 0.75
    });
  });
});

describe('isSwapEvent', () => {
  it('uses legacy swap events before unified runtime support', () => {
    expect(isSwapEvent('Omnipool.SellExecuted', 201)).toBe(true);
    expect(isSwapEvent('Broadcast.Swapped3', 201)).toBe(false);
  });

  it('switches to unified broadcast events from spec 282 onward', () => {
    expect(isSwapEvent('Omnipool.SellExecuted', 282)).toBe(false);
    expect(isSwapEvent('Broadcast.Swapped3', 323)).toBe(true);
  });
});

describe('extractVolumeFromSwaps', () => {
  const prices: PriceMap = new Map([
    [5, '2.000000000000'],
    [10, '1.500000000000'],
  ]);
  const decimals: AssetDecimals = new Map([
    [5, 12],
    [10, 12],
  ]);

  it('extracts legacy swap events before the unified swap cutoff', () => {
    const event = createMockEvent('Omnipool.SellExecuted', {
      assetIn: 5,
      assetOut: 10,
      amountIn: 1000000000000n,
      amountOut: 2000000000000n,
    });

    const rows = extractVolumeFromSwaps([event], 100, 201, prices, decimals);

    expect(rows).toHaveLength(2);
    expect(rows[0].asset_id).toBe(5);
    expect(rows[0].native_volume_sell).toBe('1000000000000');
    expect(rows[1].asset_id).toBe(10);
    expect(rows[1].native_volume_buy).toBe('2000000000000');
  });

  // LBP.BuyExecuted is (amount = paid, buyPrice = received) — the reverse of
  // XYK.BuyExecuted — so the paid leg is the SELL side of the paid asset.
  it('books legacy LBP fills with the pallet\'s own buy field order', () => {
    const buy = createMockEvent('LBP.BuyExecuted', {
      who: '0xbuyer', assetOut: 10, assetIn: 5, amount: '3000000000000', buyPrice: '7000000000000', feeAsset: 5, feeAmount: '1',
    });
    const sell = createMockEvent('LBP.SellExecuted', {
      who: '0xseller', assetIn: 5, assetOut: 10, amount: '1000000000000', salePrice: '2000000000000', feeAsset: 5, feeAmount: '1',
    });

    const rows = extractVolumeFromSwaps([buy, sell], 100, 183, prices, decimals);

    expect(rows.map(r => [r.asset_id, r.native_volume_sell, r.native_volume_buy])).toEqual([
      [5, '3000000000000', '0'],
      [10, '0', '7000000000000'],
      [5, '1000000000000', '0'],
      [10, '0', '2000000000000'],
    ]);
    expect(extractVolumeFromSwaps([buy], 100, 282, prices, decimals)).toEqual([]);
  });

  it('ignores legacy swap events after the unified swap cutoff', () => {
    const event = createMockEvent('Omnipool.SellExecuted', {
      assetIn: 5,
      assetOut: 10,
      amountIn: 1000000000000n,
      amountOut: 2000000000000n,
    });

    const rows = extractVolumeFromSwaps([event], 100, 282, prices, decimals);

    expect(rows).toEqual([]);
  });

  it('extracts unified broadcast swap events after the cutoff', () => {
    const event = createMockEvent('Broadcast.Swapped3', {
      fillerType: { __kind: 'Omnipool' },
      operation: { __kind: 'ExactIn' },
      inputs: [{ asset: 5, amount: 1000000000000n }],
      outputs: [{ asset: 10, amount: 2000000000000n }],
      fees: [],
      swapper: 'alice',
      filler: 'pool',
      operationStack: [],
    });

    const rows = extractVolumeFromSwaps([event], 100, 323, prices, decimals);

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      asset_id: 5,
      native_volume_sell: '1000000000000',
      usd_volume_sell: '2.000000000000',
    });
    expect(rows[1]).toMatchObject({
      asset_id: 10,
      native_volume_buy: '2000000000000',
      usd_volume_buy: '3.000000000000',
    });
  });

  // A routed Omnipool trade is two broadcast hops through the hub asset. The
  // pallet event beside them names the user's two assets; the hub leg is the
  // pool's plumbing and must not read as H2O volume.
  it('books a two-hop Omnipool trade to its two user assets and nothing to the hub asset', () => {
    const pallet = createMockEvent('Omnipool.SellExecuted', {
      who: 'router', assetIn: 5, assetOut: 10, amountIn: 1000000000000n, amountOut: 2000000000000n,
      hubAmountIn: 700000000000n, hubAmountOut: 697000000000n, assetFeeAmount: 0n, protocolFeeAmount: 0n,
    });
    const hopOut = createMockEvent('Broadcast.Swapped3', {
      fillerType: { __kind: 'Omnipool' }, operation: { __kind: 'ExactIn' },
      inputs: [{ asset: 5, amount: 1000000000000n }], outputs: [{ asset: 1, amount: 700000000000n }],
      fees: [], swapper: 'alice', filler: 'pool', operationStack: [],
    });
    const hopIn = createMockEvent('Broadcast.Swapped3', {
      fillerType: { __kind: 'Omnipool' }, operation: { __kind: 'ExactIn' },
      inputs: [{ asset: 1, amount: 697000000000n }], outputs: [{ asset: 10, amount: 2000000000000n }],
      fees: [], swapper: 'alice', filler: 'pool', operationStack: [],
    });
    const hubPrices: PriceMap = new Map([...prices, [1, '5.000000000000']]);
    const hubDecimals: AssetDecimals = new Map([...decimals, [1, 12]]);

    const rows = extractVolumeFromSwaps([pallet, hopOut, hopIn], 100, 323, hubPrices, hubDecimals);

    expect(rows.map(r => r.asset_id)).toEqual([5, 10]);
    expect(rows[0]).toMatchObject({ asset_id: 5, native_volume_sell: '1000000000000', usd_volume_sell: '2.000000000000' });
    expect(rows[1]).toMatchObject({ asset_id: 10, native_volume_buy: '2000000000000', usd_volume_buy: '3.000000000000' });
  });

  it('still books a lone hop that sells or buys the hub asset itself', () => {
    const sellHub = createMockEvent('Broadcast.Swapped3', {
      fillerType: { __kind: 'Omnipool' }, operation: { __kind: 'ExactIn' },
      inputs: [{ asset: 1, amount: 1040000000000n }], outputs: [{ asset: 5, amount: 2000000000000n }],
      fees: [], swapper: 'router', filler: 'pool', operationStack: [],
    });
    const hubPrices: PriceMap = new Map([...prices, [1, '5.000000000000']]);
    const hubDecimals: AssetDecimals = new Map([...decimals, [1, 12]]);

    const rows = extractVolumeFromSwaps([sellHub], 100, 323, hubPrices, hubDecimals);

    expect(rows.map(r => r.asset_id)).toEqual([1, 5]);
    expect(rows[0]).toMatchObject({ asset_id: 1, native_volume_sell: '1040000000000', usd_volume_sell: '5.200000000000' });
  });

  it('applies the v282 Broadcast.Swapped exact-out XYK amount correction', () => {
    const event = createMockEvent('Broadcast.Swapped', {
      fillerType: { __kind: 'XYK', value: 123 },
      operation: { __kind: 'ExactOut' },
      inputs: [{ asset: 5, amount: 1000000000000n }],
      outputs: [{ asset: 10, amount: 2000000000000n }],
      fees: [],
      swapper: 'alice',
      filler: 'pool',
      operationStack: [],
    });

    const rows = extractVolumeFromSwaps([event], 100, 282, prices, decimals);

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      asset_id: 5,
      native_volume_sell: '2000000000000',
      usd_volume_sell: '4.000000000000',
    });
    expect(rows[1]).toMatchObject({
      asset_id: 10,
      native_volume_buy: '1000000000000',
      usd_volume_buy: '1.500000000000',
    });
  });

  it('canonicalizes wrapper assets before aggregation and skips wrapper self-conversions', () => {
    const routeWrap = createMockEvent('Broadcast.Swapped3', {
      fillerType: { __kind: 'AAVE' },
      operation: { __kind: 'ExactIn' },
      inputs: [{ asset: 5, amount: 1000000000000n }],
      outputs: [{ asset: 1001, amount: 1000000000000n }],
      fees: [],
      swapper: 'alice',
      filler: 'aave',
      operationStack: [],
    });
    const routeSwap = createMockEvent('Broadcast.Swapped3', {
      fillerType: { __kind: 'Omnipool' },
      operation: { __kind: 'ExactIn' },
      inputs: [{ asset: 1001, amount: 1000000000000n }],
      outputs: [{ asset: 10, amount: 2000000000000n }],
      fees: [],
      swapper: 'alice',
      filler: 'pool',
      operationStack: [],
    });
    const wrapperPrices: PriceMap = new Map([
      [5, '2.000000000000'],
      [1001, '2.000000000000'],
      [10, '1.500000000000'],
    ]);
    const wrapperDecimals: AssetDecimals = new Map([
      [5, 12],
      [1001, 12],
      [10, 12],
    ]);
    const canonicalize = (assetId: number) => assetId === 1001 ? 5 : assetId;

    const rows = extractVolumeFromSwaps([routeWrap, routeSwap], 100, 323, wrapperPrices, wrapperDecimals, canonicalize);

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      asset_id: 5,
      native_volume_sell: '1000000000000',
      usd_volume_sell: '2.000000000000',
      native_volume_buy: '0',
      usd_volume_buy: '0.000000000000',
    });
    expect(rows[1]).toMatchObject({
      asset_id: 10,
      native_volume_buy: '2000000000000',
      usd_volume_buy: '3.000000000000',
    });
  });

  it('uses the canonical asset price when a wrapper leg has no direct price', () => {
    const event = createMockEvent('Broadcast.Swapped3', {
      fillerType: { __kind: 'Stableswap', value: 690 },
      operation: { __kind: 'LiquidityRemove' },
      inputs: [{ asset: 690, amount: 2000000000000000000n }],
      outputs: [{ asset: 10, amount: 2500000n }],
      fees: [],
      swapper: 'alice',
      filler: 'pool',
      operationStack: [],
    });
    const wrapperPrices: PriceMap = new Map([
      [69, '1.250000000000'],
      [10, '1.000000000000'],
    ]);
    const wrapperDecimals: AssetDecimals = new Map([
      [69, 18],
      [690, 18],
      [10, 6],
    ]);
    const canonicalize = (assetId: number) => assetId === 690 ? 69 : assetId;

    const rows = extractVolumeFromSwaps([event], 100, 323, wrapperPrices, wrapperDecimals, canonicalize);

    expect(rows[0]).toMatchObject({
      asset_id: 69,
      native_volume_sell: '2000000000000000000',
      usd_volume_sell: '2.500000000000',
    });
  });
});

// Broadcast.Swapped3's argument types as a block's metadata lays them out, with the
// Filler enum parameterised: `.is()` matches a typegen arm structurally against this,
// so an event built over the spec-443 table selects an arm the way a real block does.
const FILLER_323 = ['AAVE', 'HSM', 'LBP', 'OTC', 'Omnipool', 'Stableswap', 'XYK'];
const FILLER_443 = [...FILLER_323, 'UniswapV3'];
const SWAPPED3_ARGS_TI = 15;

function swapped3Metadata(fillerVariants: string[]): sts.ScaleType[] {
  const U32 = 0, U128 = 1, ACCOUNT = 2, FILLER = 3, OPERATION = 4, ASSET = 5, ASSETS = 6,
    DESTINATION = 7, FEE = 8, FEES = 9, U32_PAIR = 10, BYTES = 11, XCM_KEY = 12, EXECUTION = 13, STACK = 14;
  const variants = (names: string[], payload: Record<string, number> = {}) => ({
    kind: TypeKind.Variant as const,
    variants: names.map((name, index) => ({ index, name, fields: name in payload ? [{ type: payload[name] }] : [] })),
  });
  const composite = (fields: Record<string, number>) => ({
    kind: TypeKind.Composite as const,
    fields: Object.entries(fields).map(([name, type]) => ({ name, type })),
  });
  return [
    { kind: TypeKind.Primitive, primitive: 'U32' },
    { kind: TypeKind.Primitive, primitive: 'U128' },
    { kind: TypeKind.HexBytesArray, len: 32 },
    variants(fillerVariants, { OTC: U32, Stableswap: U32, XYK: U32 }),
    variants(['ExactIn', 'ExactOut', 'Limit', 'LiquidityAdd', 'LiquidityRemove']),
    composite({ asset: U32, amount: U128 }),
    { kind: TypeKind.Sequence, type: ASSET },
    variants(['Account', 'Burned'], { Account: ACCOUNT }),
    composite({ asset: U32, amount: U128, destination: DESTINATION }),
    { kind: TypeKind.Sequence, type: FEE },
    { kind: TypeKind.Tuple, tuple: [U32, U32] },
    { kind: TypeKind.HexBytes },
    { kind: TypeKind.Tuple, tuple: [BYTES, U32] },
    variants(['Batch', 'DCA', 'Omnipool', 'Router', 'Xcm', 'XcmExchange'],
      { Batch: U32, DCA: U32_PAIR, Omnipool: U32, Router: U32, Xcm: XCM_KEY, XcmExchange: U32 }),
    { kind: TypeKind.Sequence, type: EXECUTION },
    composite({
      swapper: ACCOUNT, filler: ACCOUNT, fillerType: FILLER, operation: OPERATION,
      inputs: ASSETS, outputs: ASSETS, fees: FEES, operationStack: STACK,
    }),
  ];
}

// A runtime stub that does what EACRegistry.checkType does: match the arm's sts type
// against the event's metadata type. Unlike createMockEvent it can decline an arm.
function metadataEvent(name: string, args: unknown, types: sts.ScaleType[]) {
  const runtime = {
    specVersion: 443,
    events: {
      checkType: (eventName: string, type: sts.Type) =>
        eventName === name && type.match(sts.getTypeChecker(types), types[SWAPPED3_ARGS_TI]),
    },
    decodeJsonEventRecordArguments: (event: { args: unknown }) => event.args,
  };
  return { name, args, block: { _runtime: runtime as unknown as RuntimeCtx['_runtime'] } };
}

// Runtime 443 added the UniswapV3 filler. These cases pin arm selection over the
// spec-443 metadata, the flow of a UniswapV3 fill into volume rows, and the
// metadata-driven fallback for an event no arm recognises.
describe('decodeTradeEvent under runtime 443', () => {
  const uniswapArgs = {
    swapper: '0x169858b96fc71cedfcaff0542dfbfd9e4fa824f9afad4c3e304f9ab529bf7d5f',
    filler: '0x4554480069003a65189f6ed993d3bd3e2b74f1db39f405ce0000000000000000',
    fillerType: { __kind: 'UniswapV3' },
    operation: { __kind: 'ExactIn' },
    inputs: [{ asset: 10, amount: 1000000n }],
    outputs: [{ asset: 5, amount: 250000000000n }],
    fees: [],
    operationStack: [{ __kind: 'Router', value: 11029407 }],
  };

  it('decodes a UniswapV3 fill through the v443 arm', () => {
    const event = metadataEvent('Broadcast.Swapped3', uniswapArgs, swapped3Metadata(FILLER_443));
    expect(broadcast.swapped3.v443.is(event)).toBe(true);
    expect(broadcast.swapped3.v323.is(event)).toBe(false);
    expect(broadcast.swapped3.v313.is(event)).toBe(false);

    const prices: PriceMap = new Map([[10, '1.000000000000'], [5, '4.000000000000']]);
    const decimals: AssetDecimals = new Map([[10, 6], [5, 12]]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const rows = extractVolumeFromSwaps([event], 14362843, 443, prices, decimals, id => id);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.find(r => r.asset_id === 10)?.usd_volume_sell).toBe('1.000000000000');
      // the arm decoded it: the metadata fallback would produce the same rows, but warns
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('still selects the v323 arm, and not v443, over the spec-323 metadata', () => {
    const event = metadataEvent('Broadcast.Swapped3', uniswapArgs, swapped3Metadata(FILLER_323));
    expect(broadcast.swapped3.v323.is(event)).toBe(true);
    expect(broadcast.swapped3.v443.is(event)).toBe(false);
  });

  it('falls back to the block metadata decode when no typegen arm matches', () => {
    const runtime = {
      events: { checkType: () => false },
      decodeJsonEventRecordArguments: (e: { args: unknown }) => e.args,
    };
    const event = { name: 'Broadcast.Swapped3', args: uniswapArgs, block: { _runtime: runtime } };
    const prices: PriceMap = new Map([[10, '1.000000000000'], [5, '4.000000000000']]);
    const decimals: AssetDecimals = new Map([[10, 6], [5, 12]]);
    const rows = extractVolumeFromSwaps([event], 14362843, 999, prices, decimals, id => id);
    expect(rows.find(r => r.asset_id === 10)?.usd_volume_sell).toBe('1.000000000000');
  });

  it('does not fall back for a payload missing the swap fields', () => {
    const runtime = {
      events: { checkType: () => false },
      decodeJsonEventRecordArguments: () => ({ something: 'else' }),
    };
    const event = { name: 'Broadcast.Swapped3', args: {}, block: { _runtime: runtime } };
    const rows = extractVolumeFromSwaps([event], 14362843, 999, new Map(), new Map(), id => id);
    expect(rows).toEqual([]);
  });
});

describe('extractTradeVolumeFromSwaps', () => {
  const prices: PriceMap = new Map([
    [5, '2.000000000000'],
    [10, '1.500000000000'],
  ]);
  const decimals: AssetDecimals = new Map([
    [5, 12],
    [10, 12],
  ]);

  it('preserves legacy trader accounts in per-account volume rows', () => {
    const event = createMockEvent('Omnipool.SellExecuted', {
      who: 'alice',
      assetIn: 5,
      assetOut: 10,
      amountIn: 1000000000000n,
      amountOut: 2000000000000n,
    });

    const rows = extractTradeVolumeFromSwaps([event], 100, 201, prices, decimals);

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      asset_id: 5,
      account: 'alice',
      native_volume_sell: '1000000000000',
      usd_volume_sell: '2.000000000000',
      trade_count: 1,
    });
    expect(rows[1]).toMatchObject({
      asset_id: 10,
      account: 'alice',
      native_volume_buy: '2000000000000',
      usd_volume_buy: '3.000000000000',
      trade_count: 1,
    });
  });

  it('counts a two-hop Omnipool trade once per user asset, with no hub-asset row for the account', () => {
    const hopOut = createMockEvent('Broadcast.Swapped3', {
      fillerType: { __kind: 'Omnipool' }, operation: { __kind: 'ExactIn' },
      inputs: [{ asset: 5, amount: 1000000000000n }], outputs: [{ asset: 1, amount: 700000000000n }],
      fees: [], swapper: 'alice', filler: 'pool', operationStack: [],
    });
    const hopIn = createMockEvent('Broadcast.Swapped3', {
      fillerType: { __kind: 'Omnipool' }, operation: { __kind: 'ExactIn' },
      inputs: [{ asset: 1, amount: 697000000000n }], outputs: [{ asset: 10, amount: 2000000000000n }],
      fees: [], swapper: 'alice', filler: 'pool', operationStack: [],
    });
    const hubPrices: PriceMap = new Map([...prices, [1, '5.000000000000']]);
    const hubDecimals: AssetDecimals = new Map([...decimals, [1, 12]]);

    const rows = extractTradeVolumeFromSwaps([hopOut, hopIn], 100, 323, hubPrices, hubDecimals);

    expect(rows.map(r => [r.asset_id, r.account, r.trade_count])).toEqual([[5, 'alice', 1], [10, 'alice', 1]]);
  });

  it('aggregates repeated broadcast trades by asset, block, and account', () => {
    const first = createMockEvent('Broadcast.Swapped3', {
      fillerType: { __kind: 'Omnipool' },
      operation: { __kind: 'ExactIn' },
      inputs: [{ asset: 5, amount: 1000000000000n }],
      outputs: [{ asset: 10, amount: 2000000000000n }],
      fees: [],
      swapper: 'bob',
      filler: 'pool',
      operationStack: [],
    });
    const second = createMockEvent('Broadcast.Swapped3', {
      fillerType: { __kind: 'Omnipool' },
      operation: { __kind: 'ExactIn' },
      inputs: [{ asset: 5, amount: 500000000000n }],
      outputs: [{ asset: 10, amount: 1000000000000n }],
      fees: [],
      swapper: 'bob',
      filler: 'pool',
      operationStack: [],
    });

    const rows = extractTradeVolumeFromSwaps([first, second], 100, 323, prices, decimals);

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      asset_id: 5,
      account: 'bob',
      native_volume_sell: '1500000000000',
      usd_volume_sell: '3.000000000000',
      trade_count: 2,
    });
    expect(rows[1]).toMatchObject({
      asset_id: 10,
      account: 'bob',
      native_volume_buy: '3000000000000',
      usd_volume_buy: '4.500000000000',
      trade_count: 2,
    });
  });

  it('counts a trade once per account and asset when duplicate legs are present', () => {
    const event = createMockEvent('Broadcast.Swapped3', {
      fillerType: { __kind: 'Omnipool' },
      operation: { __kind: 'ExactIn' },
      inputs: [
        { asset: 5, amount: 1000000000000n },
        { asset: 5, amount: 500000000000n },
      ],
      outputs: [{ asset: 5, amount: 250000000000n }],
      fees: [],
      swapper: 'carol',
      filler: 'pool',
      operationStack: [],
    });

    const rows = extractTradeVolumeFromSwaps([event], 100, 323, prices, decimals);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      asset_id: 5,
      account: 'carol',
      native_volume_sell: '1500000000000',
      usd_volume_sell: '3.000000000000',
      native_volume_buy: '250000000000',
      usd_volume_buy: '0.500000000000',
      trade_count: 1,
    });
  });

  it('does not create same-account buy and sell rows for wrapper conversions', () => {
    const routeWrap = createMockEvent('Broadcast.Swapped3', {
      fillerType: { __kind: 'AAVE' },
      operation: { __kind: 'ExactIn' },
      inputs: [{ asset: 5, amount: 1000000000000n }],
      outputs: [{ asset: 1001, amount: 1000000000000n }],
      fees: [],
      swapper: 'dave',
      filler: 'aave',
      operationStack: [],
    });
    const routeSwap = createMockEvent('Broadcast.Swapped3', {
      fillerType: { __kind: 'Omnipool' },
      operation: { __kind: 'ExactIn' },
      inputs: [{ asset: 1001, amount: 1000000000000n }],
      outputs: [{ asset: 10, amount: 2000000000000n }],
      fees: [],
      swapper: 'dave',
      filler: 'pool',
      operationStack: [],
    });
    const wrapperPrices: PriceMap = new Map([
      [5, '2.000000000000'],
      [1001, '2.000000000000'],
      [10, '1.500000000000'],
    ]);
    const wrapperDecimals: AssetDecimals = new Map([
      [5, 12],
      [1001, 12],
      [10, 12],
    ]);
    const canonicalize = (assetId: number) => assetId === 1001 ? 5 : assetId;

    const rows = extractTradeVolumeFromSwaps([routeWrap, routeSwap], 100, 323, wrapperPrices, wrapperDecimals, canonicalize);

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      asset_id: 5,
      account: 'dave',
      native_volume_sell: '1000000000000',
      usd_volume_sell: '2.000000000000',
      native_volume_buy: '0',
      usd_volume_buy: '0.000000000000',
      trade_count: 1,
    });
    expect(rows[1]).toMatchObject({
      asset_id: 10,
      account: 'dave',
      native_volume_buy: '2000000000000',
      usd_volume_buy: '3.000000000000',
      trade_count: 1,
    });
  });
});

describe('Uniswap v3 pool swaps in EVM.Log', () => {
  // The aDOT/HOLLAR pool's first swap (block 14395782, extrinsic 4) exactly as
  // the block stream carries it: HOLLAR in, aDOT out, to recipient 0x6e8967….
  const POOL = '0x5c6208a3c316a801f8996750aa7b6f45fc988548';
  const swapLog = {
    log: {
      address: POOL,
      topics: [
        '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67',
        '0x0000000000000000000000005a79de848626994c4099640ef5c48fd65dae4159',
        '0x0000000000000000000000006e896769ddecd994f63e5772218a820918e0ff6f',
      ],
      data: '0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffe6dbabd300000000000000000000000000000000000000000000000000a411a5b06516450000000000000000000000000000000000002a5f9ddcd191e225a5b8b880afcb0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002d5f3',
    },
  };
  const pools = new Map([[POOL, { token0AssetId: 1001, token1AssetId: 222 }]]);
  const prices: PriceMap = new Map([[5, '1.180000000000'], [1001, '1.180000000000'], [222, '1.000000000000']]);
  const decimals: AssetDecimals = new Map([[5, 10], [1001, 10], [222, 18]]);
  const evmLog = (extrinsicIndex: number) => ({ ...createMockEvent('EVM.Log', swapLog), extrinsicIndex });
  const routedFill = (extrinsicIndex: number) => ({
    ...createMockEvent('Broadcast.Swapped3', {
      swapper: '0x455448006e896769ddecd994f63e5772218a820918e0ff6f0000000000000000',
      filler: '0x4554480069003a65189f6ed993d3bd3e2b74f1db39f405ce0000000000000000',
      fillerType: { __kind: 'UniswapV3' },
      operation: { __kind: 'ExactIn' },
      inputs: [{ asset: 222, amount: 46181299507238469n }],
      outputs: [{ asset: 1001, amount: 421811245n }],
      fees: [],
      operationStack: [],
    }),
    extrinsicIndex,
  });

  it('books a direct-EVM swap on a known pool as volume in both directions, canonicalised like any trade', () => {
    const canonical = (id: number) => (id === 1001 ? 5 : id);
    const rows = extractVolumeFromSwaps([evmLog(4)], 14395782, 443, prices, decimals, canonical, { uniswapV3Pools: pools });

    expect(rows).toEqual([
      expect.objectContaining({ asset_id: 222, native_volume_sell: '46181299507238469', usd_volume_sell: '0.046181299507' }),
      expect.objectContaining({ asset_id: 5, native_volume_buy: '421811245', usd_volume_buy: '0.049773726910' }),
    ]);

    const accountRows = extractTradeVolumeFromSwaps([evmLog(4)], 14395782, 443, prices, decimals, canonical, { uniswapV3Pools: pools });
    expect(accountRows.map(r => [r.asset_id, r.account, r.trade_count])).toEqual([
      [222, '0x455448006e896769ddecd994f63e5772218a820918e0ff6f0000000000000000', 1],
      [5, '0x455448006e896769ddecd994f63e5772218a820918e0ff6f0000000000000000', 1],
    ]);
  });

  it('books a router-routed v3 hop once: the Broadcast fill counts, the pool log in the same extrinsic does not', () => {
    const rows = extractVolumeFromSwaps([evmLog(4), routedFill(4)], 14395782, 443, prices, decimals, id => id, { uniswapV3Pools: pools });
    expect(rows.map(r => [r.asset_id, r.native_volume_sell, r.native_volume_buy])).toEqual([
      [222, '46181299507238469', '0'],
      [1001, '0', '421811245'],
    ]);

    const accountRows = extractTradeVolumeFromSwaps([evmLog(4), routedFill(4)], 14395782, 443, prices, decimals, id => id, { uniswapV3Pools: pools });
    expect(accountRows.map(r => r.trade_count)).toEqual([1, 1]);
  });

  it('keeps a direct swap when the routed fill belongs to a different extrinsic', () => {
    const rows = extractVolumeFromSwaps([evmLog(3), routedFill(4)], 14395782, 443, prices, decimals, id => id, { uniswapV3Pools: pools });
    // two trades, two rows each; the block's merge step sums them per asset
    expect(mergePriceAndVolumeRows([], rows).map(r => [r.asset_id, r.native_volume_sell, r.native_volume_buy])).toEqual([
      [222, '92362599014476938', '0'],
      [1001, '0', '843622490'],
    ]);
  });

  it('reads no pool logs without a pool index, on an unknown pool, or for a non-swap log', () => {
    expect(extractVolumeFromSwaps([evmLog(4)], 14395782, 443, prices, decimals)).toEqual([]);
    expect(extractVolumeFromSwaps([evmLog(4)], 14395782, 443, prices, decimals, id => id, { uniswapV3Pools: new Map() })).toEqual([]);
    const otherPool = new Map([['0x1111111111111111111111111111111111111111', { token0AssetId: 1001, token1AssetId: 222 }]]);
    expect(extractVolumeFromSwaps([evmLog(4)], 14395782, 443, prices, decimals, id => id, { uniswapV3Pools: otherPool })).toEqual([]);
    const transfer = createMockEvent('EVM.Log', { log: { address: POOL, topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', `0x${'0'.repeat(64)}`, `0x${'0'.repeat(64)}`], data: `0x${'0'.repeat(64)}` } });
    expect(extractVolumeFromSwaps([transfer], 14395782, 443, prices, decimals, id => id, { uniswapV3Pools: pools })).toEqual([]);
  });
});

// An OTC fill's Broadcast event is internally inconsistent, and booking it naively
// puts the wrong account on the wrong side of a trade. Measured over every OTC fill
// on chain (796, across Broadcast.Swapped/Swapped2/Swapped3):
//
//  * `inputs`/`outputs` are ALWAYS the ORDER's direction, which is the TAKER's:
//    the order's input is what the taker pays, its output what the taker receives.
//  * `swapper` names the order's MAKER in 620 of them and the taker in the other
//    176 — the same two accounts swap roles between blocks — so the legs cannot be
//    booked against `swapper`.
//  * the taker is ALWAYS one of {swapper, filler} (0 of 796 name neither), and the
//    `OTC.Filled`/`OTC.PartiallyFilled` sitting at exactly `event_index - 1`
//    (796 of 796) says which. The maker is then the other one.
//
// A maker really did trade, so both counterparties are booked — the taker with the
// legs as they stand, the maker with them mirrored. Only the taker's row counts
// toward a candle's volume (`counterparty: 0`); the maker's carries `counterparty:
// 1` so cross-account sums do not count the same tokens twice.
describe('OTC fills book both counterparties on their true sides', () => {
  const prices: PriceMap = new Map([
    [0, '0.008000000000'],
    [22, '1.000000000000'],
  ]);
  const decimals: AssetDecimals = new Map([
    [0, 12],
    [22, 6],
  ]);

  // Order 1587's shape: the maker reserved HDX (asset 0) and asked for USDC (22),
  // so the order's input is USDC and its output HDX. The taker pays the USDC.
  const otcFill = (who: string) => createMockEvent('OTC.PartiallyFilled', {
    orderId: 1587, who, amountIn: 800000n, amountOut: 100000000000000n, fee: 100000000000n,
  });
  const broadcastFill = (swapper: string, filler: string) => createMockEvent('Broadcast.Swapped3', {
    fillerType: { __kind: 'OTC', value: 1587 },
    operation: { __kind: 'ExactIn' },
    inputs: [{ asset: 22, amount: 800000n }],
    outputs: [{ asset: 0, amount: 100000000000000n }],
    fees: [], swapper, filler, operationStack: [],
  });

  const rowFor = (rows: ReturnType<typeof extractTradeVolumeFromSwaps>, account: string, assetId: number) =>
    rows.find(row => row.account === account && row.asset_id === assetId);

  // The 620-fill majority: `swapper` is the maker, so the legs belong to `filler`.
  it('credits the taker with the legs when swapper is the maker', () => {
    const rows = extractTradeVolumeFromSwaps(
      [otcFill('taker'), broadcastFill('maker', 'taker')], 100, 323, prices, decimals,
    );

    // The taker paid USDC and received HDX.
    expect(rowFor(rows, 'taker', 22)).toMatchObject({ native_volume_sell: '800000', native_volume_buy: '0', counterparty: 0 });
    expect(rowFor(rows, 'taker', 0)).toMatchObject({ native_volume_buy: '100000000000000', native_volume_sell: '0', counterparty: 0 });
    // The maker gave up the HDX and received the USDC — the mirror image, and
    // flagged so a cross-account sum counts these tokens once.
    expect(rowFor(rows, 'maker', 0)).toMatchObject({ native_volume_sell: '100000000000000', native_volume_buy: '0', counterparty: 1 });
    expect(rowFor(rows, 'maker', 22)).toMatchObject({ native_volume_buy: '800000', native_volume_sell: '0', counterparty: 1 });
  });

  // The 176-fill remainder: `swapper` already IS the taker, so the legs stay put
  // and the maker is `filler`. Same output as above — which is the point.
  it('resolves the same sides when swapper is already the taker', () => {
    const rows = extractTradeVolumeFromSwaps(
      [otcFill('taker'), broadcastFill('taker', 'maker')], 100, 323, prices, decimals,
    );

    expect(rowFor(rows, 'taker', 22)).toMatchObject({ native_volume_sell: '800000', counterparty: 0 });
    expect(rowFor(rows, 'taker', 0)).toMatchObject({ native_volume_buy: '100000000000000', counterparty: 0 });
    expect(rowFor(rows, 'maker', 0)).toMatchObject({ native_volume_sell: '100000000000000', counterparty: 1 });
    expect(rowFor(rows, 'maker', 22)).toMatchObject({ native_volume_buy: '800000', counterparty: 1 });
  });

  // The candle's own volume comes from the `prices` rows, so it must stay
  // single-counted: one fill moved one lot of HDX, whatever its two sides.
  it('leaves the candle volume rows single-counted', () => {
    const rows = extractVolumeFromSwaps(
      [otcFill('taker'), broadcastFill('maker', 'taker')], 100, 323, prices, decimals,
    );

    expect(rows).toHaveLength(2);
    expect(rows.filter(row => row.asset_id === 0)).toHaveLength(1);
    expect(rows.filter(row => row.asset_id === 22)).toHaveLength(1);
    expect(rows.find(row => row.asset_id === 0)).toMatchObject({ native_volume_buy: '100000000000000' });
    expect(rows.find(row => row.asset_id === 22)).toMatchObject({ native_volume_sell: '800000' });
  });

  // Without the sibling OTC event there is nothing that names the taker, so the
  // trade stays booked exactly as before rather than guessing which side is which.
  it('books only the swapper when the OTC event is not in the block', () => {
    const rows = extractTradeVolumeFromSwaps([broadcastFill('maker', 'taker')], 100, 323, prices, decimals);

    expect(rows.every(row => row.account === 'maker')).toBe(true);
    expect(rows.every(row => (row.counterparty ?? 0) === 0)).toBe(true);
  });

  // A non-OTC fill is untouched: the pool is not an account and gets no row.
  it('leaves a pool-venue fill with one account', () => {
    const rows = extractTradeVolumeFromSwaps([createMockEvent('Broadcast.Swapped3', {
      fillerType: { __kind: 'Omnipool' }, operation: { __kind: 'ExactIn' },
      inputs: [{ asset: 22, amount: 800000n }], outputs: [{ asset: 0, amount: 100000000000000n }],
      fees: [], swapper: 'alice', filler: 'pool', operationStack: [],
    })], 100, 323, prices, decimals);

    expect([...new Set(rows.map(row => row.account))]).toEqual(['alice']);
    expect(rows.every(row => (row.counterparty ?? 0) === 0)).toBe(true);
  });
});

describe('the OTC side rule needs its source events subscribed', () => {
  it('the processor fetches the OTC fill events the rule reads', async () => {
    // The rule reads the pallet fill event sitting before the Broadcast fill. If the
    // processor does not request it, `block.events` never holds it and every fill is
    // booked against whichever account the Broadcast happened to name — the exact
    // regression this pins, found live after the rule itself was already correct.
    const source = await readFile(new URL('../../src/processor.ts', import.meta.url), 'utf8')
    for (const name of OTC_FILL_EVENT_NAMES) expect(source).toContain(`'${name}'`)
  })
})

describe('an ICE settlement is the intent owner\'s trade, not the pot\'s', () => {
  const ICE_POT = '0x6d6f646c6963655f696365230000000000000000000000000000000000000000';
  const ROUTER_POT = '0x6d6f646c726f7574657265780000000000000000000000000000000000000000';
  const FEE_PROCESSOR = '0x6d6f646c66656570726f632f0000000000000000000000000000000000000000';
  const OWNER = '0x45544800553f022201fa7c88e6cc10d1c688b157d6fa77750000000000000000';

  const prices: PriceMap = new Map([
    [0, '0.008000000000'],
    [22, '1.000000000000'],
  ]);
  const decimals: AssetDecimals = new Map([
    [0, 12],
    [22, 6],
  ]);

  const withExtrinsic = (event: ReturnType<typeof createMockEvent>, extrinsicIndex: number) =>
    ({ ...event, extrinsicIndex });

  // The solution's AMM route: the solver submits it, so the pot is the swapper.
  const routeLeg = (extrinsicIndex = 2) => withExtrinsic(createMockEvent('Broadcast.Swapped3', {
    fillerType: { __kind: 'Omnipool' }, operation: { __kind: 'ExactIn' },
    inputs: [{ asset: 22, amount: 800000n }], outputs: [{ asset: 0, amount: 100000000000000n }],
    fees: [], swapper: ICE_POT, filler: 'pool', operationStack: [],
  }), extrinsicIndex);

  const transferLeg = (name: string, from: string, to: string, extrinsicIndex = 2) =>
    withExtrinsic(createMockEvent(name, { from, to, currencyId: 22, amount: 800000n }), extrinsicIndex);

  const accounts = (rows: ReturnType<typeof extractTradeVolumeFromSwaps>) =>
    [...new Set(rows.map(row => row.account))];

  it('books the route to the owner the pot moved funds with', () => {
    const rows = extractTradeVolumeFromSwaps([
      transferLeg('Currencies.Transferred', OWNER, ICE_POT),
      routeLeg(),
      transferLeg('Tokens.Transfer', ICE_POT, OWNER),
    ], 100, 443, prices, decimals);

    expect(accounts(rows)).toEqual([OWNER]);
    expect(rows.find(row => row.asset_id === 22)).toMatchObject({ native_volume_sell: '800000' });
    expect(rows.find(row => row.asset_id === 0)).toMatchObject({ native_volume_buy: '100000000000000' });
  });

  // 15 of the 150 settlements on chain move an aToken, whose only transfer event
  // is Currencies.Transferred — reading Tokens.Transfer alone leaves them on the pot.
  it('names the owner from a Currencies.Transferred leg alone', () => {
    const rows = extractTradeVolumeFromSwaps([
      routeLeg(), transferLeg('Currencies.Transferred', ICE_POT, OWNER),
    ], 100, 443, prices, decimals);

    expect(accounts(rows)).toEqual([OWNER]);
  });

  // 211 of the pot's 717 legs face another module account. Counting those as
  // owners would make every such solution look multi-owner and attribute none.
  it('ignores module accounts on the other side of a pot leg', () => {
    const rows = extractTradeVolumeFromSwaps([
      transferLeg('Tokens.Transfer', ROUTER_POT, ICE_POT),
      routeLeg(),
      transferLeg('Tokens.Transfer', ICE_POT, OWNER),
      transferLeg('Tokens.Transfer', ICE_POT, FEE_PROCESSOR),
    ], 100, 443, prices, decimals);

    expect(accounts(rows)).toEqual([OWNER]);
  });

  it('leaves the pot booked when the extrinsic names no single owner', () => {
    const other = '0x45544800aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0000000000000000';
    // Two owners in one solution: the route cannot be divided without guessing.
    expect(accounts(extractTradeVolumeFromSwaps([
      routeLeg(), transferLeg('Tokens.Transfer', ICE_POT, OWNER), transferLeg('Tokens.Transfer', ICE_POT, other),
    ], 100, 443, prices, decimals))).toEqual([ICE_POT]);
    // No leg at all — nothing names an owner.
    expect(accounts(extractTradeVolumeFromSwaps([routeLeg()], 100, 443, prices, decimals))).toEqual([ICE_POT]);
  });

  it('only takes legs from the settlement\'s own extrinsic', () => {
    const rows = extractTradeVolumeFromSwaps([
      routeLeg(2), transferLeg('Tokens.Transfer', ICE_POT, OWNER, 3),
    ], 100, 443, prices, decimals);

    expect(accounts(rows)).toEqual([ICE_POT]);
  });

  it('leaves the candle volume alone — only the per-account breakdown moves', () => {
    const events = [routeLeg(), transferLeg('Tokens.Transfer', ICE_POT, OWNER)];
    const withOwner = extractVolumeFromSwaps(events, 100, 443, prices, decimals);
    const withoutLegs = extractVolumeFromSwaps([routeLeg()], 100, 443, prices, decimals);

    expect(withOwner).toEqual(withoutLegs);
  });

  it('gives the fee processor no per-account row, having nobody to name', () => {
    const rows = extractTradeVolumeFromSwaps([withExtrinsic(createMockEvent('Broadcast.Swapped3', {
      fillerType: { __kind: 'Omnipool' }, operation: { __kind: 'ExactIn' },
      inputs: [{ asset: 22, amount: 800000n }], outputs: [{ asset: 0, amount: 100000000000000n }],
      fees: [], swapper: FEE_PROCESSOR, filler: 'pool', operationStack: [],
    }), 2)], 100, 443, prices, decimals);

    expect(rows).toEqual([]);
  });
})

// The shape of an on-chain solution with two owners: A sold HOLLAR (222) for
// DOT (5) and B sold USDC (22 here) for HOLLAR; ICE matched B's HOLLAR against
// A's and routed the rest, so the routes mix the two owners' funds.
describe('an ICE solution serving several owners books each owner\'s fill', () => {
  const ICE_POT = '0x6d6f646c6963655f696365230000000000000000000000000000000000000000';
  const ROUTER_POT = '0x6d6f646c726f7574657265780000000000000000000000000000000000000000';
  const ICE_FEE = '0x6d6f646c6963655f666565230000000000000000000000000000000000000000';
  const A = '0x' + 'a1'.repeat(32);
  const B = '0x45544800' + 'b2'.repeat(20) + '0000000000000000';

  const prices: PriceMap = new Map([[5, '4.000000000000'], [22, '1.000000000000'], [222, '1.000000000000']]);
  const decimals: AssetDecimals = new Map([[5, 10], [22, 6], [222, 18]]);

  const at = <T extends object>(item: T, extrinsicIndex = 2) => ({ ...item, extrinsicIndex });
  const routeLeg = (assetIn: number, amountIn: bigint, assetOut: number, amountOut: bigint) => at(createMockEvent('Broadcast.Swapped3', {
    fillerType: { __kind: 'Stableswap' }, operation: { __kind: 'ExactIn' },
    inputs: [{ asset: assetIn, amount: amountIn }], outputs: [{ asset: assetOut, amount: amountOut }],
    fees: [], swapper: ICE_POT, filler: 'pool', operationStack: [],
  }));
  const transfer = (from: string, to: string, currencyId: number, amount: bigint) =>
    at(createMockEvent('Currencies.Transferred', { from, to, currencyId, amount }));
  const solution = (intents: Array<[number, string, number, string]>, extrinsicIndex = 2) => ({
    name: 'ICE.submit_solution', extrinsicIndex, address: [],
    args: { solution: { resolvedIntents: intents.map(([assetIn, amountIn, assetOut, amountOut], i) => ({
      id: String(i), data: { __kind: 'Swap', value: { assetIn, assetOut, amountIn, amountOut, partial: { __kind: 'No' } } },
    })), trades: [], score: '0' } },
  });

  const events = [
    routeLeg(222, 12_000000000000000000n, 5, 1310_0000000000n),
    routeLeg(22, 300_000000n, 222, 321_000000000000000000n),
    routeLeg(222, 321_000000000000000000n, 5, 35050_000000000n),
    transfer(ROUTER_POT, ICE_POT, 5, 3636_2000000000n),
    transfer(ICE_POT, A, 5, 3636_1000000000n),
    transfer(ICE_POT, B, 222, 320_000000000000000000n),
    transfer(ICE_POT, ICE_FEE, 222, 1_000000000000000000n),
  ];
  const calls = [solution([
    [222, '333000000000000000000', 5, '36361000000000'],
    [22, '300000000', 222, '320000000000000000000'],
  ])];

  const byAccount = (rows: ReturnType<typeof extractTradeVolumeFromSwaps>) =>
    Object.fromEntries(rows.map(row => [`${row.account}:${row.asset_id}`, [row.native_volume_sell, row.native_volume_buy]]));

  it('books each owner exactly what the solution resolved for them, and nothing to the pot', () => {
    const rows = extractTradeVolumeFromSwaps(events, 100, 443, prices, decimals, undefined, { calls });

    expect(byAccount(rows)).toEqual({
      [`${A}:222`]: ['333000000000000000000', '0'],
      [`${A}:5`]: ['0', '36361000000000'],
      [`${B}:22`]: ['300000000', '0'],
      [`${B}:222`]: ['0', '320000000000000000000'],
    });
    // USD is the block's price, as for any other booking: 333 HOLLAR at $1, 3,636.1 DOT at $4.
    expect(rows.find(row => row.account === A && row.asset_id === 5)).toMatchObject({ usd_volume_buy: '14544.400000000000' });
  });

  it('leaves the candle volume as the routes traded it', () => {
    expect(extractVolumeFromSwaps(events, 100, 443, prices, decimals, undefined, { calls }))
      .toEqual(extractVolumeFromSwaps(events, 100, 443, prices, decimals));
  });

  it('keeps the pot when the block\'s solution call was not read', () => {
    const rows = extractTradeVolumeFromSwaps(events, 100, 443, prices, decimals);
    expect([...new Set(rows.map(row => row.account))]).toEqual([ICE_POT]);
  });

  it('keeps the pot when a resolved intent has no payout to name its owner', () => {
    // B's intent buys an asset (10) the pot paid nobody.
    const unpaid = [solution([
      [222, '333000000000000000000', 5, '36361000000000'],
      [22, '300000000', 10, '999'],
    ])];
    const rows = extractTradeVolumeFromSwaps(events, 100, 443, prices, decimals, undefined, { calls: unpaid });
    expect([...new Set(rows.map(row => row.account))]).toEqual([ICE_POT]);
  });

  it('reads only the solution of the route legs\' own extrinsic', () => {
    const elsewhere = [{ ...calls[0], extrinsicIndex: 3 }];
    const rows = extractTradeVolumeFromSwaps(events, 100, 443, prices, decimals, undefined, { calls: elsewhere });
    expect([...new Set(rows.map(row => row.account))]).toEqual([ICE_POT]);
  });

  // Three solutions on chain matched their intents whole: no route, so no swap
  // event, and the call and the payouts are all there is.
  it('books a solution with no route at all to its owners, and adds no candle volume', () => {
    const matched = [
      transfer(ICE_POT, A, 222, 9_000000000000000000n),
      transfer(ICE_POT, B, 5, 2_0000000000n),
    ];
    const pureMatch = [solution([[5, '20000000000', 222, '9000000000000000000'], [222, '9000000000000000000', 5, '20000000000']])];
    // Each payout names the owner of the intent whose amountOut it is.
    const rows = extractTradeVolumeFromSwaps(matched, 100, 443, prices, decimals, undefined, { calls: pureMatch });
    expect(byAccount(rows)).toEqual({
      [`${A}:5`]: ['20000000000', '0'],
      [`${A}:222`]: ['0', '9000000000000000000'],
      [`${B}:222`]: ['9000000000000000000', '0'],
      [`${B}:5`]: ['0', '20000000000'],
    });
    expect(extractVolumeFromSwaps(matched, 100, 443, prices, decimals, undefined, { calls: pureMatch })).toEqual([]);
  });

  // The fold that merges an Omnipool route's two hub hops spreads the first
  // hop, so a route leg marked as booked by fills stays marked after it.
  it('keeps hub-hop route legs out of the per-account rows once folded', () => {
    const hop = (assetIn: number, amountIn: bigint, assetOut: number, amountOut: bigint) => at(createMockEvent('Broadcast.Swapped3', {
      fillerType: { __kind: 'Omnipool' }, operation: { __kind: 'ExactIn' },
      inputs: [{ asset: assetIn, amount: amountIn }], outputs: [{ asset: assetOut, amount: amountOut }],
      fees: [], swapper: ICE_POT, filler: 'pool', operationStack: [],
    }));
    const hubRoute = [hop(222, 12_000000000000000000n, 1, 5_000000000000n), hop(1, 5_000000000000n, 5, 1310_0000000000n), ...events.slice(1)];
    const rows = extractTradeVolumeFromSwaps(hubRoute, 100, 443, prices, decimals, undefined, { calls });
    expect([...new Set(rows.map(row => row.account))].sort()).toEqual([B, A].sort());
  });

  // A route leg that fills an OTC order traded with its maker, who is no pool:
  // the fills take the pot's side, the maker keeps its own, as repair books it.
  it('keeps the OTC maker\'s side of a route leg the fills booked', () => {
    const MAKER = '0x' + 'c3'.repeat(32);
    const otcLeg = [
      at(createMockEvent('OTC.PartiallyFilled', {
        orderId: 7, who: ICE_POT, amountIn: 12_000000000000000000n, amountOut: 1310_0000000000n, fee: 0n,
      })),
      at(createMockEvent('Broadcast.Swapped3', {
        fillerType: { __kind: 'OTC', value: 7 }, operation: { __kind: 'ExactIn' },
        inputs: [{ asset: 222, amount: 12_000000000000000000n }], outputs: [{ asset: 5, amount: 1310_0000000000n }],
        fees: [], swapper: MAKER, filler: ICE_POT, operationStack: [],
      })),
    ];
    const rows = extractTradeVolumeFromSwaps([...otcLeg, ...events.slice(1)], 100, 443, prices, decimals, undefined, { calls });

    expect(byAccount(rows)).toEqual({
      [`${A}:222`]: ['333000000000000000000', '0'],
      [`${A}:5`]: ['0', '36361000000000'],
      [`${B}:22`]: ['300000000', '0'],
      [`${B}:222`]: ['0', '320000000000000000000'],
      [`${MAKER}:5`]: ['13100000000000', '0'],
      [`${MAKER}:222`]: ['0', '12000000000000000000'],
    });
    expect(rows.filter(row => row.account === MAKER).map(row => row.counterparty)).toEqual([1, 1]);
  });
});

// The on-chain shape the rule was written for (a solution of 2026-12-17): A sold
// HUSDC (1114) for USDT (23) through HOLLAR (222), B sold a few HUSDT (1115) for
// USDT on its own route. A's route spent only A's input and ends in A's asset, so
// its HOLLAR hop is A's trade even though the solution served two owners.
describe('a several-owner ICE solution books a route one intent paid for alone to its owner', () => {
  const ICE_POT = '0x6d6f646c6963655f696365230000000000000000000000000000000000000000';
  const A = '0x' + 'a1'.repeat(32);
  const B = '0x' + 'b2'.repeat(32);
  const prices: PriceMap = new Map([[1114, '1.000000000000'], [114, '1.000000000000'], [222, '1.000000000000'], [1023, '1.000000000000'], [23, '1.000000000000'], [1115, '1.000000000000'], [115, '1.000000000000']]);
  const decimals: AssetDecimals = new Map([[1114, 0], [114, 0], [222, 0], [1023, 0], [23, 0], [1115, 0], [115, 0]]);

  const at = <T extends object>(item: T, extrinsicIndex = 2) => ({ ...item, extrinsicIndex });
  const leg = (filler: string, assetIn: number, amountIn: bigint, assetOut: number, amountOut: bigint) => at(createMockEvent('Broadcast.Swapped3', {
    fillerType: { __kind: filler }, operation: { __kind: 'ExactIn' },
    inputs: [{ asset: assetIn, amount: amountIn }], outputs: [{ asset: assetOut, amount: amountOut }],
    fees: [], swapper: ICE_POT, filler: 'pool', operationStack: [],
  }));
  const payout = (to: string, currencyId: number, amount: bigint) =>
    at(createMockEvent('Currencies.Transferred', { from: ICE_POT, to, currencyId, amount }));
  const hop = (pool: string, assetIn: number, assetOut: number) => ({ pool: { __kind: pool }, assetIn, assetOut });
  const call = (trades: unknown[], intents: Array<[number, string, number, string]> = [[1114, '4740', 23, '4741'], [1115, '4', 23, '4']]) => [{
    name: 'ICE.submit_solution', extrinsicIndex: 2, address: [],
    args: { solution: {
      resolvedIntents: intents.map(([assetIn, amountIn, assetOut, amountOut], i) => ({
        id: String(i), data: { __kind: 'Swap', value: { assetIn, assetOut, amountIn, amountOut, partial: { __kind: 'No' } } },
      })),
      trades, score: '0',
    } },
  }];
  const routeA = { direction: { __kind: 'ExactIn' }, amountIn: '4738', amountOut: '4740', route: [hop('Aave', 1114, 114), hop('Stableswap', 114, 222), hop('Stableswap', 222, 1023), hop('Aave', 1023, 23)] };
  const routeB = { direction: { __kind: 'ExactIn' }, amountIn: '4', amountOut: '4', route: [hop('Aave', 1115, 115), hop('Stableswap', 115, 1023), hop('Aave', 1023, 23)] };
  const events = [
    leg('AAVE', 1114, 4738n, 114, 4738n),
    leg('Stableswap', 114, 4738n, 222, 4755n),
    leg('Stableswap', 222, 4755n, 1023, 4740n),
    leg('AAVE', 1023, 4740n, 23, 4740n),
    leg('AAVE', 1115, 4n, 115, 4n),
    leg('Stableswap', 115, 4n, 1023, 4n),
    leg('AAVE', 1023, 4n, 23, 4n),
    payout(A, 23, 4741n),
    payout(B, 23, 4n),
  ];
  const byAccount = (rows: ReturnType<typeof extractTradeVolumeFromSwaps>) =>
    Object.fromEntries(rows.map(row => [`${row.account === A ? 'A' : row.account === B ? 'B' : row.account}:${row.asset_id}`, [row.native_volume_sell, row.native_volume_buy]]));

  it('books each route\'s intermediate hops to its owner beside the owner\'s exact fill', () => {
    const rows = extractTradeVolumeFromSwaps(events, 100, 443, prices, decimals, undefined, { calls: call([routeA, routeB]) });
    expect(byAccount(rows)).toEqual({
      // The two assets of each intent are its fill's (4,740 in, 4,741 out), never the route's.
      'A:1114': ['4740', '0'],
      'A:114': ['4738', '4738'],
      'A:222': ['4755', '4755'],
      'A:1023': ['4740', '4740'],
      'A:23': ['0', '4741'],
      'B:1115': ['4', '0'],
      'B:115': ['4', '4'],
      'B:1023': ['4', '4'],
      'B:23': ['0', '4'],
    });
  });

  it('leaves the candle volume as the routes traded it', () => {
    expect(extractVolumeFromSwaps(events, 100, 443, prices, decimals, undefined, { calls: call([routeA, routeB]) }))
      .toEqual(extractVolumeFromSwaps(events, 100, 443, prices, decimals));
  });

  it('falls back to the fills alone when the legs do not walk the stated routes', () => {
    const rows = extractTradeVolumeFromSwaps(events, 100, 443, prices, decimals, undefined, { calls: call([routeB, routeA]) });
    expect(Object.keys(byAccount(rows)).sort()).toEqual(['A:1114', 'A:23', 'B:1115', 'B:23']);
  });

  // The fill-only booking per account and asset, with each row's trade count.
  it('keeps every row of the owners\' fills exactly as the fill-only booking had them', () => {
    const counts = (rows: ReturnType<typeof extractTradeVolumeFromSwaps>) => rows
      .filter(row => [1114, 1115, 23].includes(row.asset_id))
      .map(row => [row.account, row.asset_id, row.native_volume_sell, row.native_volume_buy, row.trade_count]);
    expect(counts(extractTradeVolumeFromSwaps(events, 100, 443, prices, decimals, undefined, { calls: call([routeA, routeB]) })))
      .toEqual(counts(extractTradeVolumeFromSwaps(events, 100, 443, prices, decimals, undefined, { calls: call([]) })));
  });

  it('leaves a route unattributed when another intent bought its input', () => {
    // B now sells USDT for HUSDC: HUSDC may have entered the pot by matching, so
    // A's route could be spending B's funds.
    const rows = extractTradeVolumeFromSwaps(
      [...events.slice(0, 4), payout(A, 23, 4741n), payout(B, 1114, 3n)], 100, 443, prices, decimals, undefined,
      { calls: call([routeA], [[1114, '4740', 23, '4741'], [23, '3', 1114, '3']]) },
    );
    expect(Object.keys(byAccount(rows)).sort()).toEqual(['A:1114', 'A:23', 'B:1114', 'B:23']);
  });

  // Another account's Omnipool hop between the solution's own legs: booking the
  // pot's legs to A would let the hub fold pair one of them with it.
  it('keeps the routes unattributed when another account\'s Omnipool leg sits between them', () => {
    const omni = { direction: { __kind: 'ExactIn' }, amountIn: '4738', amountOut: '4740', route: [hop('Omnipool', 1114, 23)] };
    const stranger = at(createMockEvent('Broadcast.Swapped3', {
      fillerType: { __kind: 'Omnipool' }, operation: { __kind: 'ExactIn' },
      inputs: [{ asset: 1, amount: 50n }], outputs: [{ asset: 9, amount: 7n }],
      fees: [], swapper: A, filler: 'pool', operationStack: [],
    }), 3);
    const interleaved = [leg('Omnipool', 1114, 4738n, 1, 50n), stranger, leg('Omnipool', 1, 50n, 23, 4740n), ...events.slice(4)];
    const opts = { calls: call([omni, routeB]) };
    expect(extractVolumeFromSwaps(interleaved, 100, 443, prices, decimals, undefined, opts))
      .toEqual(extractVolumeFromSwaps(interleaved, 100, 443, prices, decimals));
    const rows = extractTradeVolumeFromSwaps(interleaved, 100, 443, prices, decimals, undefined, opts);
    expect(rows.filter(row => row.account === B).map(row => row.asset_id).sort((x, y) => x - y)).toEqual([23, 1115]);
  });

  it('keeps the routes unattributed when any trade splits an Omnipool hop\'s two legs', () => {
    const omni = { direction: { __kind: 'ExactIn' }, amountIn: '4738', amountOut: '4740', route: [hop('Omnipool', 1114, 23)] };
    const xyk = at(createMockEvent('Broadcast.Swapped3', {
      fillerType: { __kind: 'XYK' }, operation: { __kind: 'ExactIn' },
      inputs: [{ asset: 5, amount: 50n }], outputs: [{ asset: 9, amount: 7n }],
      fees: [], swapper: A, filler: 'pool', operationStack: [],
    }), 3);
    const split = [leg('Omnipool', 1114, 4738n, 1, 50n), xyk, leg('Omnipool', 1, 50n, 23, 4740n), ...events.slice(4)];
    const rows = extractTradeVolumeFromSwaps(split, 100, 443, prices, decimals, undefined, { calls: call([omni, routeB]) });
    expect(rows.some(row => row.asset_id === 1)).toBe(false);
    expect(rows.filter(row => row.account === B).map(row => row.asset_id).sort((x, y) => x - y)).toEqual([23, 1115]);
  });

  it('reads an Omnipool hop as its two hub legs', () => {
    const omni = { direction: { __kind: 'ExactIn' }, amountIn: '4738', amountOut: '4740', route: [hop('Omnipool', 1114, 23)] };
    const rows = extractTradeVolumeFromSwaps(
      [leg('Omnipool', 1114, 4738n, 1, 50n), leg('Omnipool', 1, 50n, 23, 4740n), ...events.slice(4)], 100, 443, prices, decimals, undefined,
      { calls: call([omni, routeB]) },
    );
    // Folded into one trade in A's two own assets: the fill books both, the hop adds nothing.
    expect(byAccount(rows)).toMatchObject({ 'A:1114': ['4740', '0'], 'A:23': ['0', '4741'] });
    expect(Object.keys(byAccount(rows))).not.toContain('A:1');
  });
});

describe('ICE route attribution helpers', () => {
  const intent = (assetIn: number, amountIn: bigint, assetOut: number, amountOut: bigint) => ({ assetIn, amountIn, assetOut, amountOut });
  const route = (amountIn: bigint, amountOut: bigint, ...assets: number[]) => ({
    amountIn, amountOut, hops: assets.slice(1).map((assetOut, i) => ({ pool: 'Stableswap', assetIn: assets[i], assetOut })),
  });

  it('gives a route only to the one intent that alone sold its input and buys its output', () => {
    const intents = [intent(1114, 10n, 23, 10n), intent(1115, 4n, 23, 4n), intent(222, 5n, 21, 5n)];
    expect(iceRouteIntents(intents, [
      route(10n, 10n, 1114, 222, 23), // A's
      route(4n, 4n, 1115, 23), // B's
      route(2n, 2n, 222, 23), // C sold 222 but buys 21: mixed
    ])).toEqual([0, 1, null]);
    // Two intents selling the same asset: whose input it was is not stated.
    expect(iceRouteIntents([intent(5, 1n, 0, 1n), intent(5, 1n, 0, 1n)], [route(2n, 2n, 5, 0)])).toEqual([null]);
    // Routes selling more than the intent put in are not its alone.
    expect(iceRouteIntents([intent(5, 1n, 0, 1n)], [route(1n, 1n, 5, 0), route(1n, 1n, 5, 0)])).toEqual([null, null]);
  });

  it('walks the legs through the routes in order, and nothing else', () => {
    const legs = (...pairs: Array<[number, number]>) => pairs.map(([i, o]) => ({ inputs: [{ assetId: i }], outputs: [{ assetId: o }] }));
    const routes = [route(1n, 1n, 5, 222, 0), route(1n, 1n, 10, 0)];
    const stable = (...pairs: Array<[number, number]>) => legs(...pairs).map(leg => ({ ...leg, filler: 'Stableswap' }));
    expect(iceRouteLegs(stable([5, 222], [222, 0], [10, 0]), routes)).toEqual([0, 0, 1]);
    expect(iceRouteLegs(legs([5, 222], [222, 0]), routes)).toBeNull();
    expect(iceRouteLegs(legs([5, 222], [222, 0], [10, 0], [0, 5]), routes)).toBeNull();
    // A leg on another venue than the hop states.
    expect(iceRouteLegs(legs([5, 222], [222, 0], [10, 0]).map((leg, i) => ({ ...leg, filler: i === 2 ? 'XYK' : 'Stableswap' })), routes)).toBeNull();
    // A route starting or ending in the hub asset could change what the hub-hop fold pairs.
    const omni = (...assets: number[]) => ({ ...route(1n, 1n, ...assets), hops: route(1n, 1n, ...assets).hops.map(h => ({ ...h, pool: 'Omnipool' })) });
    const omniLegs = (...pairs: Array<[number, number]>) => legs(...pairs).map(leg => ({ ...leg, filler: 'Omnipool' }));
    expect(iceRouteLegs(omniLegs([5, 1], [1, 0]), [omni(5, 0)])).toEqual([0, 0]);
    expect(iceRouteLegs(omniLegs([5, 1]), [omni(5, 1)])).toBeNull();
    expect(iceRouteLegs(omniLegs([1, 0]), [omni(1, 0)])).toBeNull();
  });

  it('refuses a route when another route refilled its input or spent it elsewhere', () => {
    // A sells 5 for 0, B sells 10 for 20. The solver turns A's 5 into B's 20,
    // refills 5 from B's 10 and routes that to A's 0: the last route spent B's money.
    const intents = [intent(5, 100n, 0, 100n), intent(10, 100n, 20, 100n)];
    expect(iceRouteIntents(intents, [route(100n, 100n, 5, 20), route(100n, 100n, 10, 5), route(100n, 100n, 5, 7, 0)]))
      .toEqual([null, null, null]);
    // A's input also spent on a route to another asset: none of A's routes is A's alone.
    expect(iceRouteIntents([intent(5, 100n, 0, 100n), intent(10, 1n, 20, 1n)], [route(50n, 50n, 5, 0), route(50n, 50n, 5, 20)]))
      .toEqual([null, null]);
  });

  it('reads the call\'s routes and refuses a direction it does not know', () => {
    const trade = { direction: { __kind: 'ExactIn' }, amountIn: '4', amountOut: '3', route: [{ pool: { __kind: 'Omnipool' }, assetIn: 5, assetOut: 0 }] };
    expect(iceSolutionRoutes({ solution: { trades: [trade] } })).toEqual([{ amountIn: 4n, amountOut: 3n, hops: [{ pool: 'Omnipool', assetIn: 5, assetOut: 0 }] }]);
    expect(iceSolutionRoutes({ solution: { trades: [{ ...trade, direction: { __kind: 'ExactOut' } }] } })).toBeNull();
    expect(iceSolutionRoutes({ solution: {} })).toBeNull();
  });
});

describe('foldOmnipoolHubHops', () => {
  it('carries a trade\'s own flags through the fold', () => {
    const hop = (assetIn: number, assetOut: number) => ({
      filler: 'Omnipool', trader: 'pot', bookedAsIceFills: true,
      inputs: [{ assetId: assetIn, amount: 1n }], outputs: [{ assetId: assetOut, amount: 1n }],
    });
    const folded = foldOmnipoolHubHops([hop(5, 1), hop(1, 0)], trade => trade.trader);
    expect(folded).toHaveLength(1);
    expect(folded[0]).toMatchObject({ bookedAsIceFills: true, inputs: [{ assetId: 5 }], outputs: [{ assetId: 0 }] });
  });
});

describe('iceSolutionFills', () => {
  const ICE_POT = '0x6d6f646c6963655f696365230000000000000000000000000000000000000000';
  const A = '0x' + 'a'.repeat(64);
  const B = '0x' + 'b'.repeat(64);
  const C = '0x' + 'c'.repeat(64);
  const payout = (to: string, assetId: number, amount: bigint) => ({ event: 'Currencies.Transferred', from: ICE_POT, to, assetId, amount });
  const intent = (assetIn: number, amountIn: bigint, assetOut: number, amountOut: bigint) => ({ assetIn, amountIn, assetOut, amountOut });

  it('assigns two identical intents paid to two owners one each', () => {
    const fills = iceSolutionFills(
      [intent(44, 10n, 222, 7n), intent(44, 10n, 222, 7n)],
      [payout(A, 222, 7n), payout(B, 222, 7n)],
    );
    expect(fills?.map(fill => fill.owner).sort()).toEqual([A, B]);
  });

  it('refuses two different intents whose payouts cannot tell them apart', () => {
    expect(iceSolutionFills(
      [intent(44, 10n, 222, 7n), intent(5, 99n, 222, 7n)],
      [payout(A, 222, 7n), payout(B, 222, 7n)],
    )).toBeNull();
  });

  it('refuses a payout count that does not match the intents', () => {
    expect(iceSolutionFills([intent(44, 10n, 222, 7n)], [payout(A, 222, 7n), payout(B, 222, 7n)])).toBeNull();
    expect(iceSolutionFills([intent(44, 10n, 222, 7n)], [])).toBeNull();
  });

  it('never names a module account, nor reads a transfer that is not a payout', () => {
    const module = '0x6d6f646c' + '0'.repeat(56);
    expect(iceSolutionFills([intent(44, 10n, 222, 7n)], [payout(module, 222, 7n)])).toBeNull();
    expect(iceSolutionFills([intent(44, 10n, 222, 7n)], [{ ...payout(A, 222, 7n), event: 'Tokens.Transfer' }])).toBeNull();
    expect(iceSolutionFills([intent(44, 10n, 222, 7n)], [{ ...payout(A, 222, 7n), from: A, to: ICE_POT }])).toBeNull();
  });

  // Since block ~17.7M the pot pays what the route delivered, above the call's
  // floor: the Intent event states it, and a DcaCompleted states nothing.
  it('matches a payout by the Intent event\'s amounts, not the call\'s floor', () => {
    const floors = [{ id: 'a', ...intent(10, 1000n, 1115, 999050n) }, { id: 'b', ...intent(34, 42n, 1000766, 596079n) }];
    const stated = withStatedAmounts(floors, [{ id: 'a', amountIn: 1000n, amountOut: 999052n }, { id: 'b', amountIn: 42n, amountOut: 596141n }]);
    const fills = iceSolutionFills(stated, [payout(A, 1115, 999052n), payout(B, 1000766, 596141n)]);
    expect(fills?.map(fill => [fill.owner, fill.amountOut])).toEqual([[A, 999052n], [B, 596141n]]);
    // The call's floors alone match neither payout exactly.
    expect(iceSolutionFills(floors, [payout(A, 1115, 999052n), payout(A, 1115, 1n), payout(B, 1000766, 596141n)])).toBeNull();
  });

  it('gives an intent no event states the one payout left in its asset at or above its floor', () => {
    const intents = withStatedAmounts(
      [{ id: 'dca', ...intent(222, 555n, 420, 375355n) }, { id: 'r', ...intent(1003, 75n, 1110, 7359n) }],
      [{ id: 'r', amountIn: 75n, amountOut: 7360n }],
    );
    const fills = iceSolutionFills(intents, [payout(A, 420, 375395n), payout(B, 1110, 7360n)]);
    expect(fills?.map(fill => [fill.owner, fill.amountIn, fill.amountOut])).toEqual([[A, 555n, 375395n], [B, 75n, 7360n]]);
    expect(fills?.some(fill => 'floor' in fill)).toBe(false);
    // Below the floor, or two candidates: not stated, so refused.
    expect(iceSolutionFills(intents, [payout(A, 420, 375000n), payout(B, 1110, 7360n)])).toBeNull();
    expect(iceSolutionFills(intents, [payout(A, 420, 375395n), payout(C, 420, 375400n), payout(B, 1110, 7360n)])).toBeNull();
  });

  it('never lets a floor read take a payout another intent owns', () => {
    // Two floor intents in one asset: A's floor 100 paid 110, B's floor 110 paid
    // 120. B's floor equals A's payout, so "at least" cannot tell them apart.
    const two = withStatedAmounts([{ id: 'a', ...intent(5, 1n, 9, 100n) }, { id: 'b', ...intent(6, 1n, 9, 110n) }], []);
    expect(iceSolutionFills(two, [payout(A, 9, 110n), payout(B, 9, 120n)])).toBeNull();
    // Exact matches for both floors, but a third payout in the asset could be either's.
    const exact = withStatedAmounts([{ id: 'a', ...intent(5, 1n, 9, 100n) }, { id: 'b', ...intent(6, 1n, 9, 110n) }], []);
    expect(iceSolutionFills(exact, [payout(A, 9, 120n), payout(B, 9, 110n), payout(C, 9, 100n)])).toBeNull();
    expect(iceSolutionFills(exact, [payout(B, 9, 110n), payout(C, 9, 100n)])?.map(fill => fill.owner)).toEqual([C, B]);
    // One floor intent, but an unrelated payout in its asset is also at least the floor.
    const one = withStatedAmounts([{ id: 'a', ...intent(5, 1n, 9, 100n) }], []);
    expect(iceSolutionFills(one, [payout(A, 9, 120n), payout(B, 9, 100n)])).toBeNull();
    // A stated intent claims its own payout first, even when it equals the floor.
    const mixed = withStatedAmounts(
      [{ id: 's', ...intent(5, 1n, 9, 90n) }, { id: 'f', ...intent(6, 1n, 9, 110n) }],
      [{ id: 's', amountIn: 1n, amountOut: 110n }],
    );
    expect(iceSolutionFills(mixed, [payout(A, 9, 110n), payout(B, 9, 130n)])?.map(fill => [fill.owner, fill.amountOut]))
      .toEqual([[A, 110n], [B, 130n]]);
  });

  it('reads the call\'s JSON form and refuses an intent kind it does not know', () => {
    const swap = { id: '1', data: { __kind: 'Swap', value: { assetIn: 44, assetOut: 222, amountIn: '10', amountOut: '7' } } };
    expect(iceResolvedIntents({ solution: { resolvedIntents: [swap] } })).toEqual([{ id: '1', ...intent(44, 10n, 222, 7n) }]);
    expect(iceResolvedIntents({ solution: { resolvedIntents: [swap, { id: '2', data: { __kind: 'Other', value: {} } }] } })).toBeNull();
    expect(iceResolvedIntents({ solution: { resolvedIntents: [] } })).toBeNull();
  });
});

describe('the ICE settlement rule needs its source events subscribed', () => {
  it('the processor fetches the transfer events that name the intent owner', async () => {
    // Same regression the OTC rule shipped once: a rule reading events the
    // processor never asked for is silently a no-op on the live path.
    const source = await readFile(new URL('../../src/processor.ts', import.meta.url), 'utf8')
    for (const name of ICE_SETTLEMENT_TRANSFER_EVENTS) expect(source).toContain(`'${name}'`)
    // And the Intent events that state what each intent actually settled.
    for (const name of ICE_FILL_EVENTS) expect(source).toContain(`'${name}'`)
  })

  it('the processor fetches the solution call that books a several-owner solution', async () => {
    const source = await readFile(new URL('../../src/processor.ts', import.meta.url), 'utf8')
    const calls = source.slice(source.indexOf('.addCall('), source.indexOf('.includeAllBlocks('))
    expect(calls).toContain(`'${ICE_SOLUTION_CALL}'`)
  })
})

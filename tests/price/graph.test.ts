import { describe, it, expect } from 'vitest';
import { resolvePrices, priceTo24, price24ToString, buildGraph, resolveGraphPricesByWeightedMedian, computeLpNavPrices, collectUnpricedConnectedAssets } from '../../src/price/graph.ts';
import type { OmnipoolAssetState, XYKPool, StableswapPool, AssetDecimals, PriceMap, GraphEdge } from '../../src/price/types.ts';

describe('priceTo24', () => {
  it('converts "1.000000000000" to 10^24', () => {
    expect(priceTo24('1.000000000000')).toBe(1000000000000000000000000n);
  });

  it('converts "50.000000000000" to 50 * 10^24', () => {
    expect(priceTo24('50.000000000000')).toBe(50000000000000000000000000n);
  });

  it('converts "0.500000000000" to 0.5 * 10^24', () => {
    expect(priceTo24('0.500000000000')).toBe(500000000000000000000000n);
  });

  it('converts "0.020000000000" correctly', () => {
    expect(priceTo24('0.020000000000')).toBe(20000000000000000000000n);
  });
});

describe('price24ToString', () => {
  it('converts 10^24 to "1.000000000000"', () => {
    expect(price24ToString(1000000000000000000000000n)).toBe('1.000000000000');
  });

  it('converts 50 * 10^24 to "50.000000000000"', () => {
    expect(price24ToString(50000000000000000000000000n)).toBe('50.000000000000');
  });

  it('converts 0n to "0.000000000000"', () => {
    expect(price24ToString(0n)).toBe('0.000000000000');
  });

  it('roundtrips "1.000000000000"', () => {
    expect(price24ToString(priceTo24('1.000000000000'))).toBe('1.000000000000');
  });

  it('roundtrips "50.000000000000"', () => {
    expect(price24ToString(priceTo24('50.000000000000'))).toBe('50.000000000000');
  });

  it('roundtrips "0.020000000000"', () => {
    expect(price24ToString(priceTo24('0.020000000000'))).toBe('0.020000000000');
  });
});

describe('resolvePrices', () => {
  it('resolves full price graph with all pool types', () => {
    // USDT in Omnipool
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [10, { // USDT (6 decimals)
        hubReserve: 1000000000000n,   // 1 H2O
        reserve: 1000000n,             // 1 USDT
        shares: 0n,
        protocolShares: 0n,
        cap: 0n,
        tradable: 0,
      }],
      [0, { // HDX (12 decimals)
        hubReserve: 50000000000000n,     // 50 H2O
        reserve: 100000000000000000n,    // 100,000 HDX
        shares: 0n,
        protocolShares: 0n,
        cap: 0n,
        tradable: 0,
      }],
      [5, { // DOT (10 decimals)
        hubReserve: 5000000000000000n,   // 5000 H2O
        reserve: 1000000000000n,         // 100 DOT
        shares: 0n,
        protocolShares: 0n,
        cap: 0n,
        tradable: 0,
      }],
    ]);

    // XYK pool: DOT/GLMR
    const xykPools: XYKPool[] = [
      {
        assetA: 5,  // DOT (10 decimals)
        assetB: 2,  // GLMR (12 decimals)
        reserveA: 100000000000n,         // 10 DOT
        reserveB: 50000000000000000n,    // 50,000 GLMR
      },
    ];

    // Stableswap: USDT/USDC (both 6 decimals)
    const stableswapPools: StableswapPool[] = [
      {
        poolId: 1,
        assets: [10, 22],
        reserves: [1000000n, 1000000n],  // 1 USDT, 1 USDC (both 6 decimals)
        amplification: 100n,
        fee: 400,
      },
    ];

    const decimals = new Map<number, number>([
      [0, 12],   // HDX
      [2, 12],   // GLMR
      [5, 10],   // DOT
      [10, 6],   // USDT
      [22, 6],   // USDC
    ]);

    const { prices } = resolvePrices(omnipoolAssets, xykPools, stableswapPools, decimals);

    // Should have prices for: USDT, H2O, HDX, DOT, GLMR, USDC
    expect(prices.size).toBeGreaterThanOrEqual(5);
    expect(prices.has(10)).toBe(true);  // USDT
    expect(prices.has(1)).toBe(true);   // H2O
    expect(prices.has(0)).toBe(true);   // HDX
    expect(prices.has(5)).toBe(true);   // DOT
    expect(prices.has(2)).toBe(true);   // GLMR
    expect(prices.has(22)).toBe(true);  // USDC

    // USDT should be exactly 1.0
    expect(prices.get(10)).toBe('1.000000000000');

    // All prices should be valid numbers
    for (const price of prices.values()) {
      expect(parseFloat(price)).toBeGreaterThan(0);
      expect(parseFloat(price)).toBeLessThan(1000000);
    }
  });

  it('handles iterative resolution across multiple XYK hops', () => {
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [10, { // USDT (6 decimals)
        hubReserve: 1000000000000n,      // 1 H2O
        reserve: 1000000n,                // 1 USDT
        shares: 0n,
        protocolShares: 0n,
        cap: 0n,
        tradable: 0,
      }],
      [5, { // DOT (10 decimals)
        hubReserve: 5000000000000000n,   // 5000 H2O
        reserve: 1000000000000n,         // 100 DOT
        shares: 0n,
        protocolShares: 0n,
        cap: 0n,
        tradable: 0,
      }],
    ]);

    // Chain: DOT -> GLMR -> KSM (requires 2 iterations)
    const xykPools: XYKPool[] = [
      {
        assetA: 5,  // DOT (10 decimals, priced via Omnipool)
        assetB: 2,  // GLMR (12 decimals, unknown)
        reserveA: 100000000000n,         // 10 DOT
        reserveB: 50000000000000000n,    // 50,000 GLMR
      },
      {
        assetA: 2,  // GLMR (12 decimals, priced in iteration 1)
        assetB: 4,  // KSM (12 decimals, unknown)
        reserveA: 50000000000000000n,    // 50,000 GLMR
        reserveB: 200000000000n,         // 0.2 KSM
      },
    ];

    const decimals = new Map<number, number>([
      [2, 12],
      [4, 12],
      [5, 10],
      [10, 6],
    ]);

    const { prices } = resolvePrices(omnipoolAssets, xykPools, [], decimals);

    // Should resolve DOT, GLMR, and KSM
    expect(prices.has(5)).toBe(true);   // DOT
    expect(prices.has(2)).toBe(true);   // GLMR
    expect(prices.has(4)).toBe(true);   // KSM

    // All should have valid prices
    expect(parseFloat(prices.get(5)!)).toBeGreaterThan(0);
    expect(parseFloat(prices.get(2)!)).toBeGreaterThan(0);
    expect(parseFloat(prices.get(4)!)).toBeGreaterThan(0);
  });

  it('seeds the USD reference when USDT is not in Omnipool and no fallback exists', () => {
    const omnipoolAssets = new Map<number, OmnipoolAssetState>();
    const xykPools: XYKPool[] = [];
    const stableswapPools: StableswapPool[] = [];
    const decimals = new Map<number, number>([[10, 6]]);

    const { prices } = resolvePrices(omnipoolAssets, xykPools, stableswapPools, decimals);

    expect(prices.size).toBe(1);
    expect(prices.get(10)).toBe('1.000000000000');
  });

  it('honors zero-decimal USD reference assets', () => {
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([[
      10,
      {
        hubReserve: 1_000_000_000_000n,
        reserve: 2n,
        shares: 0n,
        protocolShares: 0n,
        cap: 0n,
        tradable: 0,
      },
    ]]);

    const { prices } = resolvePrices(
      omnipoolAssets,
      [],
      [],
      new Map([[10, 0]]),
    );

    expect(prices.get(1)).toBe('2.000000000000');
  });

  it('handles empty inputs gracefully while preserving the USD reference seed', () => {
    const omnipoolAssets = new Map<number, OmnipoolAssetState>();
    const xykPools: XYKPool[] = [];
    const stableswapPools: StableswapPool[] = [];
    const decimals = new Map<number, number>([[10, 6]]);

    const { prices } = resolvePrices(omnipoolAssets, xykPools, stableswapPools, decimals);

    expect(prices.size).toBe(1);
    expect(prices.get(10)).toBe('1.000000000000');
  });

  it('uses custom USDT and H2O asset IDs', () => {
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [100, { // Custom USDT ID (6 decimals)
        hubReserve: 1000000000000n,      // 1 H2O
        reserve: 1000000n,                // 1 USDT
        shares: 0n,
        protocolShares: 0n,
        cap: 0n,
        tradable: 0,
      }],
    ]);

    const decimals = new Map<number, number>([[100, 6]]);

    const { prices } = resolvePrices(
      omnipoolAssets,
      [],
      [],
      decimals,
      100,  // Custom USDT ID
      999,  // Custom H2O ID
      [100] // Custom anchor
    );

    expect(prices.has(100)).toBe(true);  // Custom USDT
    expect(prices.has(999)).toBe(true);  // Custom H2O
    expect(prices.get(100)).toBe('1.000000000000');
  });

  it('caps resolution at 3 hops depth (BFS hop limit)', () => {
    // Create a 15-link chain starting from HDX (depth 0)
    // BFS should price assets at depth 1, 2, 3 but NOT depth 4+
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [10, { // USDT (6 decimals)
        hubReserve: 1000000000000n,      // 1 H2O
        reserve: 1000000n,                // 1 USDT
        shares: 0n,
        protocolShares: 0n,
        cap: 0n,
        tradable: 0,
      }],
      [0, { // HDX (12 decimals)
        hubReserve: 50000000000000n,     // 50 H2O
        reserve: 100000000000000000n,    // 100,000 HDX
        shares: 0n,
        protocolShares: 0n,
        cap: 0n,
        tradable: 0,
      }],
    ]);

    // Create long chain: HDX(0) -> 100 -> 101 -> 102 -> 103 -> ... -> 114
    const xykPools: XYKPool[] = [];
    for (let i = 0; i < 15; i++) {
      xykPools.push({
        assetA: i === 0 ? 0 : 100 + i - 1,
        assetB: 100 + i,
        reserveA: 1000000000000n,
        reserveB: 1000000000000n,
      });
    }

    const decimals = new Map<number, number>([
      [0, 12],
      [10, 6],
      ...Array.from({ length: 15 }, (_, i) => [100 + i, 12] as [number, number]),
    ]);

    const { prices } = resolvePrices(omnipoolAssets, xykPools, [], decimals);

    // BFS caps at 3 hops: USDT(10) + H2O(1) + HDX(0) + assets 100, 101, 102 = 6 total
    expect(prices.size).toBe(6);

    // Depth 1, 2, 3 should be priced
    expect(prices.has(100)).toBe(true);  // depth 1
    expect(prices.has(101)).toBe(true);  // depth 2
    expect(prices.has(102)).toBe(true);  // depth 3

    // Depth 4+ should NOT be priced (capped)
    expect(prices.has(103)).toBe(false); // depth 4 — capped
    expect(prices.has(114)).toBe(false); // depth 15 — far beyond cap
  });

  it('prefers Omnipool prices over XYK when asset appears in both', () => {
    // DOT appears in both Omnipool and XYK with different price ratios
    // Omnipool should win (most liquid route)
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [10, { // USDT (6 decimals)
        hubReserve: 1000000000000n,   // 1 H2O
        reserve: 1000000n,             // 1 USDT
        shares: 0n,
        protocolShares: 0n,
        cap: 0n,
        tradable: 0,
      }],
      [5, { // DOT (10 decimals) - priced at $50 via Omnipool
        hubReserve: 5000000000000000n,   // 5000 H2O
        reserve: 1000000000000n,         // 100 DOT
        shares: 0n,
        protocolShares: 0n,
        cap: 0n,
        tradable: 0,
      }],
    ]);

    // XYK pool: DOT/GLMR with different DOT price (would be different if calculated via GLMR)
    const xykPools: XYKPool[] = [
      {
        assetA: 5,  // DOT (10 decimals)
        assetB: 2,  // GLMR (12 decimals, unknown)
        reserveA: 200000000000n,         // 20 DOT
        reserveB: 50000000000000000n,    // 50,000 GLMR
      },
    ];

    const decimals = new Map<number, number>([
      [2, 12],
      [5, 10],
      [10, 6],
    ]);

    const { prices } = resolvePrices(omnipoolAssets, xykPools, [], decimals);

    // DOT should be priced via Omnipool
    expect(prices.has(5)).toBe(true);

    // Calculate expected Omnipool price for DOT with decimal normalization:
    // H2O price from USDT: (1 USDT / 1 H2O) = 1.0
    // DOT price: (5000 H2O / 100 DOT) * 1.0 = 50.0
    const dotPrice = parseFloat(prices.get(5)!);
    expect(dotPrice).toBeCloseTo(50.0, 1); // Should be ~50.0

    // GLMR should be priced via XYK using DOT's Omnipool price
    // (20 DOT / 50,000 GLMR) * $50 = $0.02
    expect(prices.has(2)).toBe(true);
    const glmrPrice = parseFloat(prices.get(2)!);
    expect(glmrPrice).toBeGreaterThan(0);
  });

  it('prefers direct aToken-backed stable routes over lower-quality multi-hop stable routes', () => {
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [10, {
        hubReserve: 1_000_000_000000n,
        reserve: 1_000_000n,
        shares: 0n,
        protocolShares: 0n,
        cap: 0n,
        tradable: 0,
      }],
    ]);

    const stableswapPools: StableswapPool[] = [
      {
        poolId: 100,
        assets: [10, 18, 21, 23],
        reserves: [
          41_681_324_477n,
          22_921_469_584_006_683_293_354n,
          1_650_693_048n,
          20_951_574_085n,
        ],
        amplification: 222n,
        fee: 400,
      },
      {
        poolId: 105,
        assets: [21, 23, 222],
        reserves: [
          203_408_205_640n,
          196_605_335_095n,
          200_565_529_848_829_528_030_425n,
        ],
        amplification: 222n,
        fee: 400,
      },
      {
        poolId: 111,
        assets: [222, 1002],
        reserves: [
          2_615_020_525_325_694_170_244_965n,
          2_630_635_074_770n,
        ],
        amplification: 222n,
        fee: 400,
      },
    ];

    const atokenEquivalences: [number, number][] = [[10, 1002]];
    const decimals = new Map<number, number>([
      [10, 6],
      [18, 18],
      [21, 6],
      [23, 6],
      [222, 18],
      [1002, 6],
    ]);

    const { prices, hopCounts } = resolvePrices(
      omnipoolAssets,
      [],
      stableswapPools,
      decimals,
      10,
      1,
      [10],
      atokenEquivalences,
    );

    expect(parseFloat(prices.get(21)!)).toBeGreaterThan(0.99);
    expect(parseFloat(prices.get(21)!)).toBeLessThan(1.01);
    expect(parseFloat(prices.get(222)!)).toBeGreaterThan(0.99);
    expect(parseFloat(prices.get(222)!)).toBeLessThan(1.01);
    expect(hopCounts.get(222)).toBe(1);
  });

  it('filters thin graph paths before they price downstream assets', () => {
    const xykPools: XYKPool[] = [
      {
        assetA: 10,
        assetB: 1000081,
        reserveA: 500_000000n,
        reserveB: 1000_000000000000000000n,
      },
      {
        assetA: 1000081,
        assetB: 1007,
        reserveA: 1000_000000000000000000n,
        reserveB: 1_000000000000000000n,
      },
    ];
    const decimals = new Map<number, number>([
      [10, 6],
      [34, 18],
      [1007, 18],
      [1000081, 18],
    ]);

    const { prices } = resolvePrices(
      new Map(),
      xykPools,
      [],
      decimals,
      10,
      1,
      [10],
      [[34, 1007]],
      new Map(),
      [[10]],
      { minGraphPathLiquidityUsd: 12_000 },
    );

    expect(prices.get(10)).toBe('1.000000000000');
    expect(prices.has(1000081)).toBe(false);
    expect(prices.has(1007)).toBe(false);
    expect(prices.has(34)).toBe(false);
  });

  it('uses LP display aliases as exact graph seeds for underlying assets', () => {
    const one6 = 10n ** 6n;
    const one18 = 10n ** 18n;

    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [10, { hubReserve: 1_000000000000n, reserve: one6, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0 }],
      [420, { hubReserve: 2_000000000000000n, reserve: one18, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0 }],
    ]);

    const xykPools: XYKPool[] = [
      { assetA: 1007, assetB: 20, reserveA: 100n * one18, reserveB: 100n * one18 },
    ];

    const stableswapPools: StableswapPool[] = [
      {
        poolId: 4200,
        assets: [1007, 1000809],
        reserves: [50n * one18, 50n * one18],
        amplification: 2000n,
        fee: 400,
        totalIssuance: 100n * one18,
      },
    ];

    const decimals = new Map<number, number>([
      [10, 6],
      [20, 18],
      [34, 18],
      [420, 18],
      [1007, 18],
      [4200, 18],
      [1000809, 18],
    ]);

    const { prices } = resolvePrices(
      omnipoolAssets,
      xykPools,
      stableswapPools,
      decimals,
      10,
      1,
      [10],
      [[34, 1007]],
      new Map([[4200, 100n * one18]]),
      [[10]],
      {
        minGraphPathLiquidityUsd: 12_000,
        lpEquivalences: new Map([[4200, 420]]),
      },
    );

    expect(prices.get(4200)).toBe(prices.get(420));
    expect(prices.get(1007)).toBeDefined();
    expect(prices.get(34)).toBe(prices.get(1007));
    expect(prices.get(20)).toBeDefined();
  });
});

describe('resolveGraphPricesByWeightedMedian', () => {
  it('uses weighted median across sufficiently liquid graph observations', () => {
    const usd18 = (value: number): bigint => BigInt(value) * (10n ** 18n);
    const graph: Map<number, GraphEdge[]> = new Map([
      [10, [
        {
          toAsset: 99,
          poolId: 1,
          kind: 'xyk',
          liquidity: 1n,
          computePrice: () => priceTo24('1.000000000000'),
          computeLiquidityUsd: () => usd18(1_000),
        },
        {
          toAsset: 99,
          poolId: 2,
          kind: 'xyk',
          liquidity: 1n,
          computePrice: () => priceTo24('1.020000000000'),
          computeLiquidityUsd: () => usd18(3_000),
        },
        {
          toAsset: 99,
          poolId: 3,
          kind: 'xyk',
          liquidity: 1n,
          computePrice: () => priceTo24('10.000000000000'),
          computeLiquidityUsd: () => usd18(1_000),
        },
      ]],
    ]);

    const result = resolveGraphPricesByWeightedMedian(
      new Map([[10, priceTo24('1.000000000000')]]),
      new Set([10]),
      graph,
      { minGraphPathLiquidityUsd: 500 },
    );

    expect(price24ToString(result.get(99)!.priceBigint)).toBe('1.020000000000');
  });
});

describe('buildGraph', () => {
  it('XYK pool produces bidirectional edges with correct toAsset values', () => {
    const xykPools: XYKPool[] = [
      { assetA: 5, assetB: 2, reserveA: 100000000000n, reserveB: 50000000000000000n },
    ];
    const decimals: AssetDecimals = new Map([[5, 10], [2, 12]]);

    const graph = buildGraph(xykPools, [], [], decimals);

    expect(graph.size).toBe(2);
    expect(graph.has(5)).toBe(true);
    expect(graph.has(2)).toBe(true);
    expect(graph.get(5)!.length).toBe(1);
    expect(graph.get(5)![0].toAsset).toBe(2);
    expect(graph.get(2)![0].toAsset).toBe(5);
    expect(graph.get(5)![0].kind).toBe('xyk');
  });

  it('XYK pool with zero reserve is skipped (graph empty)', () => {
    const xykPools: XYKPool[] = [
      { assetA: 5, assetB: 2, reserveA: 0n, reserveB: 50000000000000000n },
    ];
    const decimals: AssetDecimals = new Map([[5, 10], [2, 12]]);

    const graph = buildGraph(xykPools, [], [], decimals);

    expect(graph.size).toBe(0);
  });

  it('Stableswap 3-asset pool produces 6 edges (3 assets x 2 directions each)', () => {
    const stableswapPools: StableswapPool[] = [
      {
        poolId: 1,
        assets: [10, 22, 33],
        reserves: [1000000n, 1000000n, 1000000n],
        amplification: 100n,
        fee: 400,
      },
    ];
    const decimals: AssetDecimals = new Map([[10, 6], [22, 6], [33, 6]]);

    const graph = buildGraph([], stableswapPools, [], decimals);

    expect(graph.size).toBe(3);
    expect(graph.get(10)!.length).toBe(2);
    expect(graph.get(22)!.length).toBe(2);
    expect(graph.get(33)!.length).toBe(2);
    // Total edges = 6
    const totalEdges = [...graph.values()].reduce((sum, edges) => sum + edges.length, 0);
    expect(totalEdges).toBe(6);
  });

  it('LP to underlying edges invert NAV using stableswap spot ratios', () => {
    const one18 = 10n ** 18n;
    const stableswapPools: StableswapPool[] = [
      {
        poolId: 4200,
        assets: [1007, 1000809],
        reserves: [800n * one18, 600n * one18],
        amplification: 100000n,
        fee: 0,
        totalIssuance: 2000n * one18,
        pegMultipliers: [
          [1n, 1n],
          [2n, 1n],
        ],
      },
    ];
    const decimals: AssetDecimals = new Map([
      [1007, 18],
      [4200, 18],
      [1000809, 18],
    ]);
    const totalIssuances = new Map([[4200, 2000n * one18]]);

    const graph = buildGraph([], stableswapPools, [], decimals, totalIssuances);
    const lpEdges = graph.get(4200)!;
    const aEthPrice = lpEdges.find(edge => edge.toAsset === 1007)!.computePrice(priceTo24('1.000000000000'), 24);
    const wstEthPrice = lpEdges.find(edge => edge.toAsset === 1000809)!.computePrice(priceTo24('1.000000000000'), 24);

    expect(parseFloat(price24ToString(aEthPrice))).toBeCloseTo(1, 3);
    expect(parseFloat(price24ToString(wstEthPrice))).toBeCloseTo(2, 3);
  });

  it('aToken equivalence produces bidirectional edges with kind "atoken"', () => {
    const atokenEquivalences: [number, number][] = [[5, 105]];
    const decimals: AssetDecimals = new Map([[5, 10], [105, 10]]);

    const graph = buildGraph([], [], atokenEquivalences, decimals);

    expect(graph.size).toBe(2);
    expect(graph.has(5)).toBe(true);
    expect(graph.has(105)).toBe(true);
    expect(graph.get(5)![0].kind).toBe('atoken');
    expect(graph.get(105)![0].kind).toBe('atoken');
    expect(graph.get(5)![0].toAsset).toBe(105);
    expect(graph.get(105)![0].toAsset).toBe(5);
  });

  it('aToken edges outrank pool routes by liquidity', () => {
    const xykPools: XYKPool[] = [
      { assetA: 5, assetB: 2, reserveA: 1_000_000_000000n, reserveB: 1_000_000_000000n },
    ];
    const atokenEquivalences: [number, number][] = [[5, 105]];
    const decimals: AssetDecimals = new Map([[2, 12], [5, 12], [105, 12]]);

    const graph = buildGraph(xykPools, [], atokenEquivalences, decimals);
    const edges = graph.get(5)!;

    expect(edges[0].kind).toBe('atoken');
    expect(edges[0].toAsset).toBe(105);
    expect(edges[0].liquidity).toBeGreaterThan(edges[1].liquidity);
  });

  it('edge sorting: higher-liquidity edge appears first in adjacency list', () => {
    // Two XYK pools for asset 5: one with large reserves, one small
    const xykPools: XYKPool[] = [
      { assetA: 5, assetB: 2, reserveA: 1000000000000n, reserveB: 1000000000000n },     // small
      { assetA: 5, assetB: 3, reserveA: 100000000000000000n, reserveB: 100000000000000000n }, // large
    ];
    const decimals: AssetDecimals = new Map([[5, 12], [2, 12], [3, 12]]);

    const graph = buildGraph(xykPools, [], [], decimals);

    const edges5 = graph.get(5)!;
    expect(edges5.length).toBe(2);
    // Higher liquidity edge (to asset 3) should come first
    expect(edges5[0].toAsset).toBe(3);
    expect(edges5[1].toAsset).toBe(2);
  });

  it('XYK computePrice produces correct 24-decimal result: DOT at $50, pool 10 DOT / 50000 GLMR => GLMR ~$0.01', () => {
    // DOT: 10 decimals, GLMR: 12 decimals
    // Pool: 10 DOT / 50000 GLMR => ratio = 10/50000 = 0.0002 DOT per GLMR
    // If DOT = $50, GLMR = $50 * 0.0002 = $0.01
    const xykPools: XYKPool[] = [
      {
        assetA: 5,   // DOT (10 decimals)
        assetB: 2,   // GLMR (12 decimals)
        reserveA: 100000000000n,         // 10 DOT (10 decimals = 10 * 10^10)
        reserveB: 50000000000000000n,    // 50,000 GLMR (12 decimals = 50000 * 10^12)
      },
    ];
    const decimals: AssetDecimals = new Map([[5, 10], [2, 12]]);

    const graph = buildGraph(xykPools, [], [], decimals);

    // Edge from DOT to GLMR: knowing DOT price, compute GLMR price
    const dotToGlmrEdge = graph.get(5)!.find(e => e.toAsset === 2)!;
    expect(dotToGlmrEdge).toBeDefined();

    const dotPrice24 = priceTo24('50.000000000000'); // $50 in 24-decimal
    const glmrPrice24 = dotToGlmrEdge.computePrice(dotPrice24, 24);

    // Expected: ~$0.01 => 0.01 * 10^24 = 10000000000000000000000n
    // Allow ~1% tolerance due to integer division
    const expected = priceTo24('0.010000000000');
    const tolerance = expected / 100n; // 1%
    const diff = glmrPrice24 > expected ? glmrPrice24 - expected : expected - glmrPrice24;
    expect(diff).toBeLessThanOrEqual(tolerance);
  });

  it('priceTo24 and price24ToString roundtrip for various inputs', () => {
    const inputs = ['1.000000000000', '50.000000000000', '0.020000000000'];
    for (const input of inputs) {
      expect(price24ToString(priceTo24(input))).toBe(input);
    }
  });
});

describe('resolvePrices graph expansion', () => {
  it('aToken equivalences do not increment hop count', () => {
    // Setup: Omnipool prices HDX(0). XYK: HDX(0) -> AssetA(50).
    // aToken: [50, 150] (AssetA and its aToken).
    // XYK: AssetA-aToken(150) -> AssetB(60).
    // Path: HDX(0) ->XYK-> AssetA(50) ->aToken-> aToken(150) ->XYK-> AssetB(60)
    // Real hops: HDX->AssetA = 1, aToken->AssetB = 2. aToken crossing = 0.
    // So AssetB should be at depth 2, not depth 3.
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [10, { hubReserve: 1000000000000n, reserve: 1000000n, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0 }],
      [0,  { hubReserve: 50000000000000n, reserve: 100000000000000000n, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0 }],
    ]);

    const xykPools: XYKPool[] = [
      { assetA: 0,   assetB: 50,  reserveA: 1000000000000n, reserveB: 1000000000000n },
      { assetA: 150, assetB: 60,  reserveA: 1000000000000n, reserveB: 1000000000000n },
    ];

    const atokenEquivalences: [number, number][] = [[50, 150]];

    const decimals = new Map<number, number>([
      [0, 12], [10, 6], [50, 12], [60, 12], [150, 12],
    ]);

    const { prices, hopCounts } = resolvePrices(omnipoolAssets, xykPools, [], decimals, 10, 1, [10], atokenEquivalences);

    // All 4 custom assets should be priced
    expect(prices.has(50)).toBe(true);   // AssetA (depth 1)
    expect(prices.has(150)).toBe(true);  // aToken (depth 1, zero-cost)
    expect(prices.has(60)).toBe(true);   // AssetB (depth 2, not depth 3)

    expect(hopCounts.get(50)).toBe(1);
    // The aToken crossing from AssetA costs no hop.
    expect(hopCounts.get(150)).toBe(1);
    expect(hopCounts.get(60)).toBe(2);
  });

  it('liquidity tiebreaker picks the higher-liquidity path', () => {
    // Two XYK pools both connecting HDX(0) to AssetX(99):
    // Pool 1 (low liq): 1000 HDX / 500 AssetX => price ratio 2:1
    // Pool 2 (high liq): 10000 HDX / 2000 AssetX => price ratio 5:1
    // BFS picks Pool 2 (higher liquidity) so AssetX = HDX_price * 5
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [10, { hubReserve: 1000000000000n, reserve: 1000000n, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0 }],
      [0,  { // HDX: H2O=50, reserve=100,000 HDX => price ≈ $0.0005 per HDX
             hubReserve: 50000000000000n, reserve: 100000000000000000n, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0 }],
    ]);

    const xykPools: XYKPool[] = [
      // Pool 1 (low liq): 1000 HDX / 500 AssetX — price ratio: 1 AssetX = 2 HDX
      { assetA: 0, assetB: 99, reserveA: 1000000000000n, reserveB: 500000000000n },
      // Pool 2 (high liq): 10000 HDX / 2000 AssetX — price ratio: 1 AssetX = 5 HDX
      { assetA: 0, assetB: 99, reserveA: 10000000000000n, reserveB: 2000000000000n },
    ];

    const decimals = new Map<number, number>([[0, 12], [10, 6], [99, 12]]);

    const { prices } = resolvePrices(omnipoolAssets, xykPools, [], decimals);

    expect(prices.has(99)).toBe(true);

    // Expected: AssetX price from Pool 2 (higher liquidity, 5:1 ratio)
    const hdxPrice = parseFloat(prices.get(0)!);
    const assetXPrice = parseFloat(prices.get(99)!);
    const pool1DerivedPrice = hdxPrice * 2; // Pool 1: AssetX = 2 HDX
    const pool2DerivedPrice = hdxPrice * 5; // Pool 2: AssetX = 5 HDX

    // Should match Pool 2 (higher liquidity), not Pool 1
    expect(assetXPrice).toBeCloseTo(pool2DerivedPrice, 5);
    expect(Math.abs(assetXPrice - pool1DerivedPrice)).toBeGreaterThan(Math.abs(assetXPrice - pool2DerivedPrice));
  });

  it('24-decimal precision preserves accuracy in multi-hop chains', () => {
    // Chain: USDT -> A -> B via two XYK pools
    // Use very small price ratios to test that 24-decimal intermediates avoid precision loss
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [10, { // USDT (6 decimals) at $1
        hubReserve: 1000000000000n, reserve: 1000000n, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0,
      }],
    ]);

    // Pool 1: USDT(10, 6dec) <-> AssetA(50, 18dec)
    // 1 USDT = 1,000,000 AssetA => AssetA price = $0.000001
    const xykPools: XYKPool[] = [
      {
        assetA: 10,  // USDT (6 decimals)
        assetB: 50,  // AssetA (18 decimals)
        reserveA: 1000000n,                        // 1 USDT (6dec)
        reserveB: 1000000000000000000000000n,       // 1,000,000 AssetA (18dec)
      },
      {
        assetA: 50,  // AssetA (18 decimals)
        assetB: 60,  // AssetB (18 decimals)
        reserveA: 1000000000000000000000000n,       // 1,000,000 AssetA
        reserveB: 500000000000000000000000n,        // 500,000 AssetB
      },
    ];

    const decimals = new Map<number, number>([
      [10, 6],
      [50, 18],
      [60, 18],
    ]);

    const { prices } = resolvePrices(omnipoolAssets, xykPools, [], decimals);

    // AssetA should be priced (depth 1 from USDT)
    expect(prices.has(50)).toBe(true);
    const assetAPrice = parseFloat(prices.get(50)!);
    expect(assetAPrice).toBeGreaterThan(0);

    // AssetB should be priced (depth 2 from USDT via AssetA)
    expect(prices.has(60)).toBe(true);
    const assetBPrice = parseFloat(prices.get(60)!);
    expect(assetBPrice).toBeGreaterThan(0);

    // AssetB = AssetA * (reserveA / reserveB) = AssetA * 2
    // So AssetB price should be approximately 2x AssetA price
    expect(assetBPrice).toBeCloseTo(assetAPrice * 2, 5);
  });

  it('Omnipool prices are not overridden by graph expansion', () => {
    // DOT (5) is priced in Omnipool at $50.
    // There's also an XYK pool that would imply a different DOT price.
    // BFS must NOT override the Omnipool price for DOT.
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [10, { hubReserve: 1000000000000n, reserve: 1000000n, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0 }],
      [5,  { // DOT: priced at $50 via Omnipool (5000 H2O / 100 DOT)
             hubReserve: 5000000000000000n, reserve: 1000000000000n, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0 }],
    ]);

    // XYK pool: DOT/GLMR — if BFS tried to compute DOT from GLMR, it would get a different value
    // DOT reserves: 50 DOT, GLMR reserves: 500 GLMR => 1 DOT = 10 GLMR
    const xykPools: XYKPool[] = [
      { assetA: 5, assetB: 2, reserveA: 500000000000n, reserveB: 5000000000000000n },
      // Second pool: GLMR/AssetZ to create chain back
      { assetA: 2, assetB: 99, reserveA: 5000000000000000n, reserveB: 1000000000000n },
    ];

    const decimals = new Map<number, number>([
      [5, 10], [10, 6], [2, 12], [99, 12],
    ]);

    const { prices } = resolvePrices(omnipoolAssets, xykPools, [], decimals);

    // DOT should be priced
    expect(prices.has(5)).toBe(true);

    // DOT price must be the Omnipool price (~$50), NOT any BFS-derived price
    const dotPrice = parseFloat(prices.get(5)!);
    expect(dotPrice).toBeCloseTo(50.0, 1);

    // GLMR and AssetZ should be priced via BFS (from DOT's Omnipool price)
    expect(prices.has(2)).toBe(true);
    expect(prices.has(99)).toBe(true);
  });
});

describe('computeLpNavPrices', () => {
  it('computes NAV price for stableswap LP token (basic case)', () => {
    // TVL = (1000 units * $1) + (1000 units * $1) = $2000
    // NAV = $2000 / 2000 LP tokens = $1.00
    const prices = new Map<number, string>([
      [10, '1.000000000000'], [22, '1.000000000000'],
    ]);
    const pools: StableswapPool[] = [{
      poolId: 100, assets: [10, 22],
      reserves: [1000_000000n, 1000_000000n], // 1000 units each, 6 decimals
      amplification: 100n, fee: 400,
    }];
    const totalIssuances = new Map([[100, 2000_000000000000000000n]]); // 2000 LP at 18 dec
    const decimals = new Map([[10, 6], [22, 6], [100, 18]]);
    const graph = new Map<number, any[]>();
    const omnipoolPriced = new Set<number>();
    computeLpNavPrices(prices, pools, totalIssuances, decimals, graph, omnipoolPriced);
    expect(prices.has(100)).toBe(true);
    const lpPrice = parseFloat(prices.get(100)!);
    expect(lpPrice).toBeCloseTo(1.0, 2);
  });

  it('skips LP token when any underlying is unpriced (all-or-nothing guard)', () => {
    // Asset 22 is NOT in prices — pool must be skipped entirely
    const prices = new Map<number, string>([[10, '1.000000000000']]); // asset 22 NOT priced
    const pools: StableswapPool[] = [{
      poolId: 100, assets: [10, 22],
      reserves: [1000_000000n, 1000_000000n],
      amplification: 100n, fee: 400,
    }];
    const totalIssuances = new Map([[100, 2000_000000000000000000n]]);
    const decimals = new Map([[10, 6], [22, 6], [100, 18]]);
    computeLpNavPrices(prices, pools, totalIssuances, decimals, new Map(), new Set());
    expect(prices.has(100)).toBe(false);
  });

  it('skips LP token with zero totalSupply (avoids division by zero)', () => {
    const prices = new Map<number, string>([[10, '1.000000000000'], [22, '1.000000000000']]);
    const pools: StableswapPool[] = [{
      poolId: 100, assets: [10, 22],
      reserves: [1000_000000n, 1000_000000n],
      amplification: 100n, fee: 400,
    }];
    const totalIssuances = new Map([[100, 0n]]); // zero supply
    const decimals = new Map([[10, 6], [22, 6], [100, 18]]);
    computeLpNavPrices(prices, pools, totalIssuances, decimals, new Map(), new Set());
    expect(prices.has(100)).toBe(false);
  });

  it('newly priced LP tokens seed second BFS pass to price downstream assets', () => {
    // LP token 100 is priced via NAV. An XYK pool connects LP token 100 to asset 200.
    // After computeLpNavPrices, asset 200 should also be priced via the second BFS pass.
    const prices = new Map<number, string>([
      [10, '1.000000000000'], [22, '1.000000000000'],
    ]);
    const pools: StableswapPool[] = [{
      poolId: 100, assets: [10, 22],
      reserves: [1000_000000n, 1000_000000n], // 1000 units each at $1
      amplification: 100n, fee: 400,
    }];
    const totalIssuances = new Map([[100, 2000_000000000000000000n]]); // 2000 LP at 18 dec
    const decimals: AssetDecimals = new Map([[10, 6], [22, 6], [100, 18], [200, 18]]);

    // Build graph with XYK pool: LP token 100 <-> asset 200 (equal reserves => 1:1 price)
    const xykPools: XYKPool[] = [{
      assetA: 100, assetB: 200,
      reserveA: 1000_000000000000000000n, // 1000 LP tokens (18 dec)
      reserveB: 1000_000000000000000000n, // 1000 asset 200 (18 dec)
    }];
    const graph = buildGraph(xykPools, [], [], decimals);
    const omnipoolPriced = new Set<number>();

    computeLpNavPrices(prices, pools, totalIssuances, decimals, graph, omnipoolPriced);

    // LP token 100 should be priced via NAV
    expect(prices.has(100)).toBe(true);
    // Asset 200 should be priced via the second BFS pass seeded by LP token 100
    expect(prices.has(200)).toBe(true);
    const asset200Price = parseFloat(prices.get(200)!);
    expect(asset200Price).toBeGreaterThan(0);
  });

  it('does not override already-priced LP token (e.g., priced via Omnipool)', () => {
    // LP token 100 is already in PriceMap at $5. computeLpNavPrices must not override it.
    const prices = new Map<number, string>([
      [10, '1.000000000000'], [22, '1.000000000000'],
      [100, '5.000000000000'], // pre-priced
    ]);
    const pools: StableswapPool[] = [{
      poolId: 100, assets: [10, 22],
      reserves: [1000_000000n, 1000_000000n],
      amplification: 100n, fee: 400,
    }];
    const totalIssuances = new Map([[100, 2000_000000000000000000n]]);
    const decimals = new Map([[10, 6], [22, 6], [100, 18]]);
    computeLpNavPrices(prices, pools, totalIssuances, decimals, new Map(), new Set());
    // Price must remain unchanged at $5
    expect(prices.get(100)).toBe('5.000000000000');
  });

  it('computes correct NAV for pool with mixed-decimal assets (6 and 18 decimals)', () => {
    // Asset A: 6 decimals, 1_000_000 raw units = 1 whole token, priced at $1
    // Asset B: 18 decimals, 1_000_000_000_000_000_000 raw units = 1 whole token, priced at $1
    // TVL = $1 + $1 = $2
    // Total supply: 2_000_000_000_000_000_000 LP tokens (18 dec) = 2 whole LP tokens
    // NAV = $2 / 2 = $1.00
    const prices = new Map<number, string>([
      [10, '1.000000000000'], // 6 decimals
      [20, '1.000000000000'], // 18 decimals
    ]);
    const pools: StableswapPool[] = [{
      poolId: 100, assets: [10, 20],
      reserves: [1_000_000n, 1_000_000_000_000_000_000n], // 1 unit each
      amplification: 100n, fee: 400,
    }];
    const totalIssuances = new Map([[100, 2_000_000_000_000_000_000n]]); // 2 LP at 18 dec
    const decimals = new Map([[10, 6], [20, 18], [100, 18]]);
    computeLpNavPrices(prices, pools, totalIssuances, decimals, new Map(), new Set());
    expect(prices.has(100)).toBe(true);
    const lpPrice = parseFloat(prices.get(100)!);
    expect(lpPrice).toBeCloseTo(1.0, 2);
  });
});

describe('resolvePrices hopCounts', () => {
  it('returns hopCounts with 0 for Omnipool-priced assets', () => {
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [10, { hubReserve: 1000000000000n, reserve: 1000000n, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0 }],
      [0,  { hubReserve: 50000000000000n, reserve: 100000000000000000n, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0 }],
    ]);
    const decimals = new Map<number, number>([[0, 12], [10, 6]]);

    const { hopCounts } = resolvePrices(omnipoolAssets, [], [], decimals);

    // Omnipool assets get hopCount 0
    expect(hopCounts.get(10)).toBe(0);
    expect(hopCounts.get(0)).toBe(0);
  });

  it('returns BFS-resolved asset hop counts matching their BFS depth (1, 2, 3)', () => {
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [10, { hubReserve: 1000000000000n, reserve: 1000000n, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0 }],
      [0,  { hubReserve: 50000000000000n, reserve: 100000000000000000n, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0 }],
    ]);

    // Chain: HDX(0) -> 100 -> 101 -> 102
    const xykPools: XYKPool[] = [
      { assetA: 0, assetB: 100, reserveA: 1000000000000n, reserveB: 1000000000000n },
      { assetA: 100, assetB: 101, reserveA: 1000000000000n, reserveB: 1000000000000n },
      { assetA: 101, assetB: 102, reserveA: 1000000000000n, reserveB: 1000000000000n },
    ];
    const decimals = new Map<number, number>([[0, 12], [10, 6], [100, 12], [101, 12], [102, 12]]);

    const { hopCounts } = resolvePrices(omnipoolAssets, xykPools, [], decimals);

    expect(hopCounts.get(100)).toBe(1);
    expect(hopCounts.get(101)).toBe(2);
    expect(hopCounts.get(102)).toBe(3);
  });

  it('LP NAV-priced tokens have hop count 0', () => {
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [10, { hubReserve: 1000000000000n, reserve: 1000000n, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0 }],
    ]);
    const stableswapPools: StableswapPool[] = [{
      poolId: 100, assets: [10, 22],
      reserves: [1000_000000n, 1000_000000n],
      amplification: 100n, fee: 400,
    }];
    const decimals = new Map<number, number>([[10, 6], [22, 6], [100, 18]]);
    const totalIssuances = new Map([[100, 2000_000000000000000000n]]);

    const { hopCounts, prices } = resolvePrices(
      omnipoolAssets, [], stableswapPools, decimals, 10, 1, [10], [], totalIssuances
    );

    // LP token priced via NAV should have hops = 0
    expect(prices.has(100)).toBe(true);
    expect(hopCounts.get(100)).toBe(0);
  });

  it('second-pass BFS assets (seeded from LP tokens) have their actual BFS hop count', () => {
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [10, { hubReserve: 1000000000000n, reserve: 1000000n, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0 }],
    ]);
    const stableswapPools: StableswapPool[] = [{
      poolId: 100, assets: [10, 22],
      reserves: [1000_000000n, 1000_000000n],
      amplification: 100n, fee: 400,
    }];
    // XYK pool connecting LP token 100 to asset 200
    const xykPools: XYKPool[] = [{
      assetA: 100, assetB: 200,
      reserveA: 1000_000000000000000000n, reserveB: 1000_000000000000000000n,
    }];
    const decimals = new Map<number, number>([[10, 6], [22, 6], [100, 18], [200, 18]]);
    const totalIssuances = new Map([[100, 2000_000000000000000000n]]);

    const { hopCounts, prices } = resolvePrices(
      omnipoolAssets, xykPools, stableswapPools, decimals, 10, 1, [10], [], totalIssuances
    );

    // Asset 200 priced via second BFS pass, 1 hop from LP token 100
    expect(prices.has(200)).toBe(true);
    expect(hopCounts.get(200)).toBe(1);
  });
});

describe('collectUnpricedConnectedAssets', () => {
  it('returns asset IDs that have graph edges but no price', () => {
    const graph = buildGraph(
      [{ assetA: 5, assetB: 99, reserveA: 1000000000000n, reserveB: 1000000000000n }],
      [], [], new Map([[5, 10], [99, 12]])
    );
    const prices: PriceMap = new Map([[5, '50.000000000000']]);

    const unpriced = collectUnpricedConnectedAssets(graph, prices);

    expect(unpriced).toEqual([99]);
  });

  it('returns empty array when all connected assets are priced', () => {
    const graph = buildGraph(
      [{ assetA: 5, assetB: 99, reserveA: 1000000000000n, reserveB: 1000000000000n }],
      [], [], new Map([[5, 10], [99, 12]])
    );
    const prices: PriceMap = new Map([
      [5, '50.000000000000'],
      [99, '1.000000000000'],
    ]);

    const unpriced = collectUnpricedConnectedAssets(graph, prices);

    expect(unpriced).toEqual([]);
  });
});

describe('computeLpNavPrices - pegged pools (spot-price-based)', () => {
  it('uses stableswap spot price for pegged pool instead of market prices', () => {
    // Pool 690: vDOT(15) + aDOT(1001), peg vDOT=1.6, aDOT=1.0
    // vDOT market price = $8.00, aDOT = DOT = $5.00
    // Without peg-aware NAV: TVL = 100k * $8 + 100k * $5 = $1.3M
    // With spot-price NAV: converts vDOT to aDOT-equiv using stableswap spot (~1.6x)
    //   = 100k * 1.6 * $5 + 100k * $5 = $1.3M (similar TVL but different derivation)
    // The key difference: when vDOT market price spikes to $9, old NAV jumps,
    // but spot-price NAV stays stable because the stableswap spot barely changes.
    const prices = new Map<number, string>([
      [15, '8.000000000000'],    // vDOT market price
      [1001, '5.000000000000'],  // aDOT = DOT price
    ]);
    const pools: StableswapPool[] = [{
      poolId: 690,
      assets: [15, 1001],
      reserves: [100000_0000000000n, 100000_000000000000000000n], // 100k each (10 dec, 18 dec)
      amplification: 22n,
      fee: 600,
      pegMultipliers: [
        [16n, 10n], // vDOT peg = 1.6
        [1n, 1n],   // aDOT peg = 1.0
      ],
    }];
    const totalIssuances = new Map([[690, 260000_000000000000000000n]]); // 260k LP tokens (18 dec)
    const decimals = new Map([[15, 10], [1001, 18], [690, 18]]);
    const graph = new Map<number, any[]>();
    const omnipoolPriced = new Set<number>();

    computeLpNavPrices(prices, pools, totalIssuances, decimals, graph, omnipoolPriced);

    expect(prices.has(690)).toBe(true);
    const lpPrice = parseFloat(prices.get(690)!);

    // LP price should be based on spot-price conversion, not market price
    // With spot price ≈ 1.6: totalBaseEquiv ≈ 100k*1.6 + 100k = 260k aDOT
    // lpPrice ≈ 260k * $5 / 260k = $5.00 (≈ DOT price)
    expect(lpPrice).toBeGreaterThan(4.5);
    expect(lpPrice).toBeLessThan(5.5);
  });

  it('unpegged pool still uses standard NAV', () => {
    // Same pool structure but no pegMultipliers
    const prices = new Map<number, string>([
      [10, '1.000000000000'],
      [22, '1.000000000000'],
    ]);
    const pools: StableswapPool[] = [{
      poolId: 100,
      assets: [10, 22],
      reserves: [500_000000n, 500_000000n], // 500 each, 6 dec
      amplification: 100n,
      fee: 400,
      // no pegMultipliers
    }];
    const totalIssuances = new Map([[100, 1000_000000000000000000n]]); // 1000 LP (18 dec)
    const decimals = new Map([[10, 6], [22, 6], [100, 18]]);

    computeLpNavPrices(prices, pools, totalIssuances, decimals, new Map(), new Set());

    expect(prices.has(100)).toBe(true);
    const lpPrice = parseFloat(prices.get(100)!);
    // Standard NAV: TVL = 500*$1 + 500*$1 = $1000, LP = $1000/1000 = $1.00
    expect(lpPrice).toBeCloseTo(1.0, 2);
  });

  it('pegged LP price is stable when market price of staking asset changes', () => {
    // Simulate vDOT market price at two different points
    // The spot-price NAV should produce similar LP prices because the
    // stableswap spot price doesn't change with the Omnipool
    const pool: StableswapPool = {
      poolId: 690,
      assets: [15, 1001],
      reserves: [100000_0000000000n, 100000_000000000000000000n],
      amplification: 22n,
      fee: 600,
      pegMultipliers: [[16n, 10n], [1n, 1n]],
    };
    const totalIssuances = new Map([[690, 260000_000000000000000000n]]);
    const decimals = new Map([[15, 10], [1001, 18], [690, 18]]);

    // Price point 1: vDOT = $8.00, DOT = $5.00
    const prices1 = new Map<number, string>([
      [15, '8.000000000000'], [1001, '5.000000000000'],
    ]);
    computeLpNavPrices(prices1, [pool], totalIssuances, decimals, new Map(), new Set());
    const lp1 = parseFloat(prices1.get(690)!);

    // Price point 2: vDOT spikes to $9.00 (12.5% up), DOT stays at $5.00
    const prices2 = new Map<number, string>([
      [15, '9.000000000000'], [1001, '5.000000000000'],
    ]);
    computeLpNavPrices(prices2, [pool], totalIssuances, decimals, new Map(), new Set());
    const lp2 = parseFloat(prices2.get(690)!);

    // LP prices should be very close — the spot price doesn't change
    // with market price, only the base asset (aDOT) price matters
    const lpChange = Math.abs(lp2 - lp1) / lp1;
    expect(lpChange).toBeLessThan(0.01); // < 1% change despite 12.5% vDOT move
  });
});

describe('Fallback 2: non-USDT anchor with stableswap spot price', () => {
  it('treats USDT and USDC as a peer USD basket when both are references', () => {
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [10, { // USDT in Omnipool
        hubReserve: 1000000000000n,
        reserve: 1000000n,
        shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0,
      }],
      [0, {
        hubReserve: 50000000000000n,
        reserve: 100000000000000000n,
        shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0,
      }],
    ]);

    const stableswapPools: StableswapPool[] = [{
      poolId: 100,
      assets: [10, 22],
      reserves: [
        550000_000000n,
        500000_000000n,
      ],
      amplification: 2000n,
      fee: 5000,
    }];

    const decimals = new Map<number, number>([
      [0, 12], [10, 6], [22, 6],
    ]);

    const { prices } = resolvePrices(
      omnipoolAssets, [], stableswapPools, decimals,
      10, 1, [10, 22, 222], [], new Map(), [[10, 22]],
    );

    const usdtPrice = parseFloat(prices.get(10)!);
    const usdcPrice = parseFloat(prices.get(22)!);

    expect(Math.abs(((usdtPrice + usdcPrice) / 2) - 1)).toBeLessThan(0.000001);
    expect(Math.abs(usdtPrice - usdcPrice)).toBeGreaterThan(0.000001);
  });

  it('uses stableswap spot price to derive anchor USD value instead of assuming $1', () => {
    // HOLLAR (222, 18 dec) is the only anchor in Omnipool.
    // Stableswap pool 100 contains both HOLLAR and USDT (10, 6 dec).
    // HOLLAR has depegged to ~$0.95 in the stableswap pool.
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [222, { // HOLLAR in Omnipool
        hubReserve: 100000_000000000000n,  // 100k H2O
        reserve: 1000000_000000000000000000n, // 1M HOLLAR (18 dec)
        shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0,
      }],
      [0, { // HDX in Omnipool
        hubReserve: 50000_000000000000n,     // 50k H2O
        reserve: 5000000_000000000000n,      // 5M HDX (12 dec)
        shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0,
      }],
    ]);

    // Stableswap pool with imbalanced reserves simulating HOLLAR depeg
    // More HOLLAR than USDT = HOLLAR is worth less than USDT
    const stableswapPools: StableswapPool[] = [{
      poolId: 100,
      assets: [10, 222],  // USDT, HOLLAR
      reserves: [
        500000_000000n,                // 500k USDT (6 dec)
        600000_000000000000000000n,    // 600k HOLLAR (18 dec) — more HOLLAR = depeg
      ],
      amplification: 2000n,
      fee: 5000,
    }];

    const decimals = new Map<number, number>([
      [0, 12], [10, 6], [222, 18], [100, 18],
    ]);

    const { prices } = resolvePrices(
      omnipoolAssets, [], stableswapPools, decimals,
      10, 1, [10, 22, 222], [], new Map(), [[10, 22]],
    );

    // HOLLAR should NOT be $1.00 — it should reflect the depeg
    const hollarPrice = parseFloat(prices.get(222)!);
    expect(hollarPrice).toBeLessThan(1.0);
    expect(hollarPrice).toBeGreaterThan(0.80); // reasonable depeg range

    // USDT should still be $1
    expect(prices.get(10)).toBe('1.000000000000');

    // HDX should be priced and reasonable
    expect(prices.has(0)).toBe(true);
  });

  it('does not anchor H2O from an Omnipool stable LP token when HOLLAR is quoted through aUSDT', () => {
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [102, { // 2-Pool LP in Omnipool must not become a synthetic $1 anchor.
        hubReserve: 100_000000000000n,
        reserve: 1450_000000000000000000n,
        shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0,
      }],
      [222, { // HOLLAR in Omnipool, fair H2O anchor should come from here
        hubReserve: 100_000000000000n,
        reserve: 1400_000000000000000000n,
        shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0,
      }],
      [0, { // HDX
        hubReserve: 50_000000000000n,
        reserve: 5000_000000000000n,
        shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0,
      }],
    ]);

    const stableswapPools: StableswapPool[] = [
      {
        poolId: 102,
        assets: [10, 22],
        reserves: [
          500000_000000n,
          500000_000000n,
        ],
        amplification: 2000n,
        fee: 5000,
      },
      {
        poolId: 110,
        assets: [1002, 222],
        reserves: [
          500000_000000n,
          500000_000000000000000000n,
        ],
        amplification: 2000n,
        fee: 5000,
      },
    ];

    const decimals = new Map<number, number>([
      [0, 12], [10, 6], [22, 6], [102, 18], [222, 18], [1002, 6],
    ]);

    const { prices } = resolvePrices(
      omnipoolAssets, [], stableswapPools, decimals,
      10, 1, [10, 22, 222], [[10, 1002]], new Map(), [[10, 22]],
    );

    const h2oPrice = parseFloat(prices.get(1)!);
    const hollarPrice = parseFloat(prices.get(222)!);

    expect(h2oPrice).toBeGreaterThan(13.9);
    expect(h2oPrice).toBeLessThan(14.1);
    expect(hollarPrice).toBeGreaterThan(0.99);
    expect(hollarPrice).toBeLessThan(1.01);
    expect(prices.get(102)).not.toBe('1.000000000000');
  });

  it('uses a stable LP NAV bridge when direct USD references leave Omnipool', () => {
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [102, {
        hubReserve: 100_000000000000n,
        reserve: 1400_000000000000000000n,
        shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0,
      }],
      [5, {
        hubReserve: 40_000000000000n,
        reserve: 50_0000000000n,
        shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0,
      }],
    ]);

    const stableswapPools: StableswapPool[] = [{
      poolId: 102,
      assets: [10, 22],
      reserves: [
        400000_000000n,
        400000_000000n,
      ],
      amplification: 2000n,
      fee: 5000,
      totalIssuance: 1000000_000000000000000000n,
    }];

    const decimals = new Map<number, number>([
      [5, 10], [10, 6], [22, 6], [102, 18],
    ]);

    const { prices } = resolvePrices(
      omnipoolAssets, [], stableswapPools, decimals,
      10, 1, [10, 22, 222], [], new Map(), [[10, 22]],
    );

    expect(prices.get(102)).toBe('0.800000000000');
    expect(prices.has(1)).toBe(true);
    expect(prices.has(5)).toBe(true);
    expect(parseFloat(prices.get(5)!)).toBeGreaterThan(7);
    expect(parseFloat(prices.get(5)!)).toBeLessThan(9);
  });

  it('keeps the USD references even when only a non-reference bridge exists and no anchor path is available', () => {
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [222, {
        hubReserve: 100000_000000000000n,
        reserve: 1000000_000000000000000000n,
        shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0,
      }],
    ]);

    const decimals = new Map<number, number>([[222, 18], [10, 6]]);

    // No stableswap pools at all
    const { prices } = resolvePrices(
      omnipoolAssets, [], [], decimals,
      10, 1, [222], [], new Map(), [[10, 22]],
    );

    expect(prices.size).toBe(2);
    expect(prices.get(10)).toBe('1.000000000000');
    expect(prices.get(22)).toBe('1.000000000000');
    expect(prices.has(1)).toBe(false);
    expect(prices.has(222)).toBe(false);
  });

  it('seeds USD references even when no Omnipool anchor exists yet', () => {
    const omnipoolAssets = new Map<number, OmnipoolAssetState>();

    const xykPools: XYKPool[] = [{
      assetA: 10,
      assetB: 5,
      reserveA: 1000000n,
      reserveB: 10000000000n,
    }];

    const stableswapPools: StableswapPool[] = [{
      poolId: 100,
      assets: [10, 22],
      reserves: [500000_000000n, 500000_000000n],
      amplification: 2000n,
      fee: 5000,
    }];

    const decimals = new Map<number, number>([
      [5, 10], [10, 6], [22, 6],
    ]);

    const { prices } = resolvePrices(
      omnipoolAssets, xykPools, stableswapPools, decimals,
      10, 1, [10, 22, 222], [], new Map(), [[10, 22]],
    );

    expect(prices.get(10)).toBeDefined();
    expect(prices.get(22)).toBeDefined();
    expect(prices.has(5)).toBe(true);
    expect(prices.has(1)).toBe(false);
  });

  it('forces an Omnipool-priced aToken back to its base price before LP NAV pricing', () => {
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [10, {
        hubReserve: 100_000000000000n,
        reserve: 100_000000n,
        shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0,
      }],
      [5, {
        hubReserve: 100_000000000000n,
        reserve: 53_9000000000n,
        shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0,
      }],
      [15, {
        hubReserve: 100_000000000000n,
        reserve: 34_4000000000n,
        shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0,
      }],
      [1001, {
        hubReserve: 100_000000000000n,
        reserve: 53_6800000000n,
        shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0,
      }],
    ]);

    const stableswapPools: StableswapPool[] = [{
      poolId: 690,
      assets: [15, 1001],
      reserves: [
        53_376831020814900n,
        31_712098211339538n,
      ],
      amplification: 2000n,
      fee: 5000,
      totalIssuance: 11_074035652408871725027224n,
      pegMultipliers: [
        [269525411758856986134707303700258859773n, 169177326230681708477916662131920746817n],
        [1n, 1n],
      ],
    }];

    const decimals = new Map<number, number>([
      [1, 12], [5, 10], [10, 6], [15, 10], [1001, 10], [690, 18],
    ]);

    const { prices } = resolvePrices(
      omnipoolAssets, [], stableswapPools, decimals,
      10, 1, [10, 22, 222], [[5, 1001]], new Map([[690, 11_074035652408871725027224n]]), [[10, 22]],
    );

    expect(prices.get(5)).toBeDefined();
    expect(prices.get(1001)).toBe(prices.get(5));
    expect(prices.get(690)).toBeDefined();
    expect(parseFloat(prices.get(690)!)).toBeLessThan(parseFloat(prices.get(15)!));
  });

  it('canonicalizes exact wrapper pairs even when only one side is directly seeded', () => {
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [10, {
        hubReserve: 100_000000000000n,
        reserve: 100_000000n,
        shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0,
      }],
      [15, {
        hubReserve: 100_000000000000n,
        reserve: 32_6844254400n,
        shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0,
      }],
      [1001, {
        hubReserve: 100_000000000000n,
        reserve: 51_0268520000n,
        shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0,
      }],
      [222, {
        hubReserve: 100_000000000000n,
        reserve: 99_000000000000000000000n,
        shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0,
      }],
    ]);

    const xykPools: XYKPool[] = [{
      assetA: 5,
      assetB: 10,
      reserveA: 981_0000000000n,
      reserveB: 19_240_000000n,
    }];

    const stableswapPools: StableswapPool[] = [
      {
        poolId: 100,
        assets: [10, 22],
        reserves: [500_000000n, 500_000000n],
        amplification: 2000n,
        fee: 5000,
      },
      {
        poolId: 690,
        assets: [15, 1001],
        reserves: [
          53_376831020814900n,
          31_712098211339538n,
        ],
        amplification: 2000n,
        fee: 5000,
        totalIssuance: 11_074035652408871725027224n,
        pegMultipliers: [
          [269525411758856986134707303700258859773n, 169177326230681708477916662131920746817n],
          [1n, 1n],
        ],
      },
    ];

    const decimals = new Map<number, number>([
      [1, 12], [5, 10], [10, 6], [15, 10], [22, 6], [1001, 10], [222, 18], [690, 18],
    ]);

    const { prices, hopCounts } = resolvePrices(
      omnipoolAssets, xykPools, stableswapPools, decimals,
      10, 1, [10, 22, 222], [[5, 1001]], new Map([[690, 11_074035652408871725027224n]]), [[10, 22]],
    );

    expect(prices.get(1001)).toBeDefined();
    expect(prices.get(5)).toBe(prices.get(1001));
    expect(hopCounts.get(5)).toBe(0);
    expect(prices.get(690)).toBeDefined();
    expect(prices.get(69)).toBeUndefined();
  });
});

describe('USD reference basket preference', () => {
  const state = (hubReserve: bigint, reserve: bigint): OmnipoolAssetState => ({
    hubReserve, reserve, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0,
  });
  // 12-decimal HDX, 18-decimal DAI, 10-decimal DOT, 6-decimal USDT/USDC.
  const decimals: AssetDecimals = new Map([[0, 12], [1, 12], [2, 18], [5, 10], [10, 6], [22, 6]]);
  const canonicalThenDai: number[][] = [[10, 22], [2]];

  it('anchors on the canonical basket whenever a member is in the Omnipool, exactly as without later baskets', () => {
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [10, state(1_000_000_000_000_000n, 1_000_000_000n)],          // 1000 H2O : 1000 USDT
      [2, state(1_000_000_000_000_000n, 1_050_000_000_000_000_000_000n)], // 1000 H2O : 1050 DAI (off peg)
      [5, state(1_000_000_000_000_000n, 40_000_000_000_000n)],       // 1000 H2O : 4000 DOT
    ]);

    const withFallback = resolvePrices(omnipoolAssets, [], [], decimals, 10, 1, [10, 22, 222], [], new Map(), canonicalThenDai);
    const canonicalOnly = resolvePrices(omnipoolAssets, [], [], decimals, 10, 1, [10, 22, 222], [], new Map(), [[10, 22]]);

    expect(withFallback.prices).toEqual(canonicalOnly.prices);
    expect(withFallback.hopCounts).toEqual(canonicalOnly.hopCounts);
    expect(withFallback.unpricedConnected).toEqual(canonicalOnly.unpricedConnected);
    // DAI is an ordinary Omnipool asset here: priced by the pool, never seeded at $1.
    expect(withFallback.prices.get(1)).toBe('1.000000000000');
    expect(withFallback.prices.get(2)).toBe('0.952380952380');
    expect(withFallback.prices.get(5)).toBe('0.250000000000');
  });

  it('anchors on the next basket while no member of an earlier one is in the Omnipool', () => {
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [0, state(1_000_000_000_000_000n, 6_500_000_000_000_000_000n)],    // 1000 H2O : 6.5M HDX
      [2, state(1_000_000_000_000_000n, 26_000_000_000_000_000_000_000n)], // 1000 H2O : 26000 DAI
      [5, state(1_000_000_000_000_000n, 40_000_000_000_000n)],           // 1000 H2O : 4000 DOT
    ]);

    const { prices, hopCounts } = resolvePrices(omnipoolAssets, [], [], decimals, 10, 1, [10, 22, 222], [], new Map(), canonicalThenDai);

    expect(prices.get(2)).toBe('1.000000000000');
    expect(prices.get(1)).toBe('26.000000000000');
    expect(prices.get(5)).toBe('6.500000000000');
    expect(prices.get(0)).toBe('0.004000000000');
    expect(hopCounts.get(2)).toBe(0);
    expect(hopCounts.get(5)).toBe(0);
    // The absent canonical basket is not seeded: a $1 row for an asset the pool
    // does not hold would be a fabricated price.
    expect(prices.has(10)).toBe(false);
    expect(prices.has(22)).toBe(false);
  });

  it('with no basket in the Omnipool, still seeds the canonical basket and leaves H2O unpriced', () => {
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [0, state(1_000_000_000_000_000n, 6_500_000_000_000_000_000n)],
      [5, state(1_000_000_000_000_000n, 40_000_000_000_000n)],
    ]);

    const { prices } = resolvePrices(omnipoolAssets, [], [], decimals, 10, 1, [10, 22, 222], [], new Map(), canonicalThenDai);

    expect(prices.get(10)).toBe('1.000000000000');
    expect(prices.get(22)).toBe('1.000000000000');
    expect(prices.has(1)).toBe(false);
    expect(prices.has(2)).toBe(false);
    expect(prices.has(5)).toBe(false);
  });
});

describe('Uniswap v3 edges', () => {
  // The aDOT/HOLLAR pool at its 2026-09-09 state, flattened to virtual reserves:
  // √P = 862203316974439708502410565924684, L = 2118967809806757 → x0/x1 below.
  const v3Pool = {
    poolAddress: '0x5c6208a3c316a801f8996750aa7b6f45fc988548',
    assetA: 1001,
    assetB: 222,
    reserveA: 194712688634n,
    reserveB: 23059743103956470264n,
  };
  const decimals: AssetDecimals = new Map([[5, 10], [1001, 10], [222, 18], [10, 6]]);

  it('buildGraph gives a concentrated-liquidity pool bidirectional edges of its own kind', () => {
    const graph = buildGraph([], [], [], decimals, new Map(), [v3Pool]);

    expect(graph.get(1001)!.map(e => [e.toAsset, e.kind])).toEqual([[222, 'uniswapv3']]);
    expect(graph.get(222)!.map(e => [e.toAsset, e.kind])).toEqual([[1001, 'uniswapv3']]);
    // knowing aDOT at $1.18, HOLLAR comes out at ≈ $0.9964 (24-decimal)
    const hollar24 = graph.get(1001)![0].computePrice(1_180_000_000_000_000_000_000_000n, 24);
    expect(hollar24).toBe(996372646270715880315549n);
    // and the edge weighs the pool's virtual depth, not an unbounded path
    expect(graph.get(1001)![0].computeLiquidityUsd!(1_180_000_000_000_000_000_000_000n, hollar24)).toBeGreaterThan(22n * 10n ** 18n);
  });

  it('a pool with no in-range liquidity or an unknown decimal is no edge', () => {
    expect(buildGraph([], [], [], decimals, new Map(), [{ ...v3Pool, reserveA: 0n }]).size).toBe(0);
    expect(buildGraph([], [], [], decimals, new Map(), [{ ...v3Pool, assetB: 4242 }]).size).toBe(0);
  });

  it('resolvePrices prices an otherwise unconnected token through the v3 edge, one hop from its seed', () => {
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [10, { hubReserve: 1000000000000n, reserve: 1000000n, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0 }],
      [5, { hubReserve: 1180000000000n, reserve: 10000000000n, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0 }],
    ]);
    const { prices, hopCounts } = resolvePrices(
      omnipoolAssets, [], [], decimals, 10, 1, [10], [[5, 1001]], new Map(), [[10]],
      { uniswapV3Pools: [v3Pool] },
    );

    expect(prices.get(5)).toBe('1.180000000000');
    expect(prices.get(1001)).toBe('1.180000000000');
    expect(prices.get(222)).toBe('0.996372646270');
    expect(hopCounts.get(222)).toBe(1);
  });

  it('never overrides an Omnipool-priced asset and honours the path-liquidity floor like an XYK edge', () => {
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [10, { hubReserve: 1000000000000n, reserve: 1000000n, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0 }],
      [5, { hubReserve: 1180000000000n, reserve: 10000000000n, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0 }],
      // HOLLAR priced by the Omnipool at $1.00 — the v3 edge must not move it
      [222, { hubReserve: 1000000000000n, reserve: 1000000000000000000n, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0 }],
    ]);
    const guarded = resolvePrices(
      omnipoolAssets, [], [], decimals, 10, 1, [10], [[5, 1001]], new Map(), [[10]],
      { uniswapV3Pools: [v3Pool] },
    );
    expect(guarded.prices.get(222)).toBe('1.000000000000');
    expect(guarded.hopCounts.get(222)).toBe(0);

    // A $46-deep virtual pool is under a $1,000 floor: the token stays unpriced.
    const withoutHollar = new Map([...omnipoolAssets].filter(([id]) => id !== 222));
    const thin = resolvePrices(
      withoutHollar, [], [], decimals, 10, 1, [10], [[5, 1001]], new Map(), [[10]],
      { uniswapV3Pools: [v3Pool], minGraphPathLiquidityUsd: 1000 },
    );
    expect(thin.prices.has(222)).toBe(false);
    expect(thin.unpricedConnected).toEqual([222]);
  });
});

describe('Uniswap v3 edge as the only market for a wrapper', () => {
  // aDOT (1001) is DOT's (5) aToken: an exact 1:1 wrapper pair from Aave's
  // reserves, independent of where either trades. The scenario: the Omnipool has
  // no aDOT/DOT position any more, HOLLAR is priced, and the only venue touching
  // aDOT is the concentrated-liquidity aDOT/HOLLAR pool.
  const v3Pool = {
    poolAddress: '0x5c6208a3c316a801f8996750aa7b6f45fc988548',
    assetA: 1001,
    assetB: 222,
    reserveA: 194712688634n,
    reserveB: 23059743103956470264n,
  };
  const decimals: AssetDecimals = new Map([[5, 10], [1001, 10], [222, 18], [10, 6]]);
  const usdt = { hubReserve: 1000000000000n, reserve: 1000000n, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0 };

  it('prices DOT through its aToken’s v3 edge: HOLLAR price × pool price, one hop, and the aToken stays an alias', () => {
    // HOLLAR at $1.00 as an Omnipool member; no DOT and no aDOT anywhere else.
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [10, usdt],
      [222, { hubReserve: 1000000000000n, reserve: 1000000000000000000n, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0 }],
    ]);
    const { prices, hopCounts, unpricedConnected } = resolvePrices(
      omnipoolAssets, [], [], decimals, 10, 1, [10], [[5, 1001]], new Map(), [[10]],
      { uniswapV3Pools: [v3Pool] },
    );

    // pool price: 23059743103956470264 / 194712688634 raw → 1.1842958600 HOLLAR per aDOT
    expect(prices.get(222)).toBe('1.000000000000');
    expect(prices.get(1001)).toBe('1.184295860004');
    expect(prices.get(5)).toBe('1.184295860004');
    expect(hopCounts.get(5)).toBe(1);
    expect(hopCounts.get(1001)).toBe(1);
    expect(unpricedConnected).toEqual([]);
    // 1001 is still the alias of 5 — the indexer's row filter (atokenIds) keeps
    // it out of price_data.prices exactly as when aDOT sat in the Omnipool.
  });

  it('prices DOT the same way when HOLLAR is only a stable reference, and the price scales with HOLLAR’s', () => {
    // No Omnipool at all: HOLLAR is a member of the USD reference basket.
    const { prices, hopCounts } = resolvePrices(
      new Map(), [], [], decimals, 222, 1, [222], [[5, 1001]], new Map(), [[222]],
      { uniswapV3Pools: [v3Pool] },
    );
    expect(prices.get(222)).toBe('1.000000000000');
    expect(prices.get(5)).toBe('1.184295860004');
    expect(hopCounts.get(5)).toBe(1);

    // HOLLAR at $0.99 → DOT at 0.99 × 1.18429586
    const stable = { hubReserve: 990000000000n, reserve: 1000000000000000000n, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0 };
    const cheaper = resolvePrices(
      new Map<number, OmnipoolAssetState>([[10, usdt], [222, stable]]), [], [], decimals, 10, 1, [10], [[5, 1001]], new Map(), [[10]],
      { uniswapV3Pools: [v3Pool] },
    );
    expect(cheaper.prices.get(222)).toBe('0.990000000000');
    expect(cheaper.prices.get(5)).toBe('1.172452901404');
  });

  it('mirror: HOLLAR priced only through the v3 edge when DOT/aDOT are priced elsewhere', () => {
    const omnipoolAssets = new Map<number, OmnipoolAssetState>([
      [10, usdt],
      [5, { hubReserve: 1180000000000n, reserve: 10000000000n, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0 }],
    ]);
    const { prices, hopCounts } = resolvePrices(
      omnipoolAssets, [], [], decimals, 10, 1, [10], [[5, 1001]], new Map(), [[10]],
      { uniswapV3Pools: [v3Pool] },
    );
    expect(prices.get(5)).toBe('1.180000000000');
    expect(prices.get(1001)).toBe('1.180000000000');
    expect(hopCounts.get(1001)).toBe(0);
    // 1.18 / 1.18429586 = 0.99637…
    expect(prices.get(222)).toBe('0.996372646270');
    expect(hopCounts.get(222)).toBe(1);
  });
});

describe('the market-pool floor', () => {
  const omni = (hubReserve: bigint, reserve: bigint): OmnipoolAssetState => ({ hubReserve, reserve, shares: 0n, protocolShares: 0n, cap: 0n, tradable: 0 });
  // USDT (10) at $1 is the only seed; every token has 6 decimals.
  const omnipoolAssets = new Map([[10, omni(1_000_000_000_000n, 1_000_000n)]]);
  const decimals: AssetDecimals = new Map([10, 25, 77, 100, 21].map(id => [id, 6]));
  const usd = (n: number) => BigInt(n) * 1_000_000n;
  const resolve = (xyk: XYKPool[], stable: StableswapPool[] = [], minMarketPoolUsd = 1_000) =>
    resolvePrices(omnipoolAssets, xyk, stable, decimals, 10, 1, [10], [], new Map(), [[10]], { minMarketPoolUsd }).prices;

  it('judges what the pool holds on both sides, the bound itself included', () => {
    expect(resolve([{ assetA: 10, assetB: 25, reserveA: usd(500), reserveB: usd(2_000) }]).get(25)).toBe('0.250000000000');
    expect(resolve([{ assetA: 10, assetB: 25, reserveA: usd(499), reserveB: usd(1_996) }]).has(25)).toBe(false);
  });

  it('drops an asset reachable only through a dust pool behind a real market', () => {
    const market = { assetA: 10, assetB: 25, reserveA: usd(1_068), reserveB: usd(4_272) };
    const dust = { assetA: 25, assetB: 77, reserveA: usd(4), reserveB: usd(1) };
    const floored = resolve([market, dust]);
    expect(floored.get(25)).toBe('0.250000000000');
    expect(floored.has(77)).toBe(false);
    expect(resolve([market, dust], [], 0).get(77)).toBe('1.000000000000');
  });

  it('keeps a thin stableswap pool pricing its legs', () => {
    const pool: StableswapPool = { poolId: 100, assets: [10, 21], reserves: [usd(180), usd(200)], amplification: 320n, fee: 200, totalIssuance: usd(380) };
    expect(Number(resolve([], [pool]).get(21))).toBeCloseTo(1, 2);
  });
});

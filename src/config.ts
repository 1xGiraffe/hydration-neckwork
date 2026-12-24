import {
  integerFromEnvironment,
  minutesFromEnvironment,
  optionalStringFromEnvironment,
  stringFromEnvironment,
} from './util/env.js'

// The project's own unthrottled Hydration archive. One endpoint serves every
// service: Hydration answers the substrate calls and the Money-Market `eth_call`
// reads on the same port, so there is no separate EVM endpoint to configure.
export const DEFAULT_RPC_URL = 'https://hydration-rpc.neckwork.net'

export interface Config {
  // Subsquid Network gateway for Hydration mainnet
  SQD_GATEWAY: string
  SQD_GATEWAY_API_KEY?: string

  // RPC endpoint for live data and finalization checks
  RPC_URL: string
  RPC_RATE_LIMIT: number
  RPC_CAPACITY: number
  RPC_HEAD_POLL_MS: number

  // Non-Hydration identity sources, `key=url[@block]` and highest priority first.
  IDENTITY_CHAINS: string

  // ClickHouse connection settings
  CLICKHOUSE_URL: string
  CLICKHOUSE_DB: string
  // 'default' everywhere but governance-content-sync, which runs as its own
  // forum-only user (see the service in docker-compose.yml).
  CLICKHOUSE_USER: string
  CLICKHOUSE_PASSWORD: string

  // Processing parameters
  BATCH_SIZE: number
  SNAPSHOT_INTERVAL_MINUTES: number
  RAW_FLUSH_BLOCKS: number
  RAW_FLUSH_INTERVAL_MS: number

  // Hydration chain constants
  H2O_ASSET_ID: number
  // Assets that can bridge Omnipool state into USD pricing.
  OMNIPOOL_BRIDGE_IDS: number[]
  // Dollar references that anchor Omnipool pricing, as peer baskets in falling preference.
  USD_REFERENCE_BASKETS: number[][]
  // Minimum bottleneck liquidity for non-Omnipool graph paths to be used as price observations.
  GRAPH_MIN_PATH_LIQUIDITY_USD: number
  // What a two-asset market pool must hold (both sides) to price an asset.
  GRAPH_MIN_MARKET_POOL_USD: number
}

export const config: Config = {
  // SQD Network gateway for Hydration mainnet (50-100x faster than RPC)
  // SQD archives use the original chain name 'hydradx'
  SQD_GATEWAY: stringFromEnvironment('SQD_GATEWAY', 'https://v2.archive.subsquid.io/network/hydradx'),
  SQD_GATEWAY_API_KEY: optionalStringFromEnvironment('SQD_GATEWAY_API_KEY'),

  // RPC endpoint (falls back to the project's own unthrottled Hydration archive)
  RPC_URL: stringFromEnvironment('RPC_URL', DEFAULT_RPC_URL),
  RPC_RATE_LIMIT: integerFromEnvironment('RPC_RATE_LIMIT', 100), // requests per second
  RPC_CAPACITY: integerFromEnvironment('RPC_CAPACITY', 20), // max concurrent RPC requests
  // How often the SQD live follower polls the chain for a new head (the RPC
  // endpoints are HTTPS, so heads arrive by polling, not subscription). The
  // upstream default of 5000ms was the single largest controllable slice of
  // block-to-explorer latency; a chain_getHeader every 750ms is trivial load on
  // an RPC that runs on the same host (measured: 0 errors/retries in 6h at 2000ms,
  // and the poll does not appear in raw-live's cost at all — its per-block wall
  // time is ClickHouse insert round-trips).
  // 750ms rather than 2000ms because the poll interval has to stay well under a
  // block: at a 2s block time 2000ms is exactly one poll per block, so any jitter
  // costs a full block of lag and a missed poll is invisible. At the 6s the chain
  // ran before runtime 440 it oversampled 8:1; at ~2s it still samples ~3:1.
  RPC_HEAD_POLL_MS: integerFromEnvironment('RPC_HEAD_POLL_MS', 750),

  // Identity sources beyond Hydration, in falling display priority. The People
  // chains are where Polkadot and Kusama identities actually live — both relay
  // chains migrated theirs in 2024 and no Asset Hub ever carried the pallet.
  // No testnet: its names are free to mint, and the api never shows one.
  // Set IDENTITY_CHAINS to an empty string to use Hydration alone.
  IDENTITY_CHAINS: process.env.IDENTITY_CHAINS ?? [
    'polkadot-people=https://polkadot-people-rpc.polkadot.io',
    'kusama-people=https://kusama-people-rpc.polkadot.io',
  ].join(','),

  // ClickHouse connection
  CLICKHOUSE_URL: stringFromEnvironment('CLICKHOUSE_HOST', 'http://localhost:18123'),
  CLICKHOUSE_DB: 'price_data',
  CLICKHOUSE_USER: process.env.CLICKHOUSE_USER?.trim() || 'default',
  CLICKHOUSE_PASSWORD: process.env.CLICKHOUSE_PASSWORD ?? '',

  // Processing tuning parameters
  BATCH_SIZE: integerFromEnvironment('BATCH_SIZE', 50_000), // rows per ClickHouse insert (tunable based on performance)
  // Chain time between full asset registry scans in live mode. Measured in the
  // blocks' own timestamps rather than a block count, so the scan rate is fixed
  // through a block-time change.
  SNAPSHOT_INTERVAL_MINUTES: minutesFromEnvironment('SNAPSHOT_INTERVAL_MINUTES', 100),
  // Raw flush accumulation while behind chain head — see src/raw/flushPolicy.ts.
  // At head every batch still flushes immediately, so these only shape catch-up
  // and backfill, where the small-part churn actually accumulates.
  RAW_FLUSH_BLOCKS: integerFromEnvironment('RAW_FLUSH_BLOCKS', 10, { min: 1 }),
  RAW_FLUSH_INTERVAL_MS: integerFromEnvironment('RAW_FLUSH_INTERVAL_MS', 5_000, { min: 0 }),

  // Hydration chain asset IDs
  H2O_ASSET_ID: 1,   // H2O is the Omnipool hub token
  // Assets that can bridge Omnipool pricing into the stable basket.
  // 222 is deliberately treated as a bridge, not as a canonical USD reference.
  OMNIPOOL_BRIDGE_IDS: [10, 22, 222],
  // The block's dollar anchor is the deepest Omnipool member of the first basket
  // that has one. Members of a basket are peers: it stays centered on $1, and any
  // 10/22 deviation is split across both assets instead of privileging 10. A later
  // basket anchors — and is seeded at $1 — only while no member of an earlier one
  // is in the Omnipool: DAI (Acala Wormhole, 2) was the pool's only dollar asset
  // from launch until USDT joined, and is thinly traded today, so it must never
  // carry a $1 seed while USDT/USDC are present.
  USD_REFERENCE_BASKETS: [[10, 22], [2]],
  // 0 (no gate) on purpose: this one judges every kind of pool on the path, so a floor
  // here also unprices assets whose real market is shallow (PEN, NEURO, UNQ) and the older
  // bridged USDC and USDT, which a thin stableswap pool prices at their dollar. Dust
  // markets are the next floor's job.
  GRAPH_MIN_PATH_LIQUIDITY_USD: integerFromEnvironment('GRAPH_MIN_PATH_LIQUIDITY_USD', 0, { min: 0 }),
  // A pool holding a few dollars prices nothing: its rate is whatever its last trade
  // left, which can be far off the market. An asset with no market above the floor has
  // no price, which every surface shows as such. Low enough to keep each asset that has
  // a market of its own.
  GRAPH_MIN_MARKET_POOL_USD: integerFromEnvironment('GRAPH_MIN_MARKET_POOL_USD', 1_000, { min: 0 }),
}

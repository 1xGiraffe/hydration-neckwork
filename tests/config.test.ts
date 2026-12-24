import { afterEach, describe, expect, it, vi } from 'vitest'

const ENV_KEYS = [
  'RPC_URL',
  'CLICKHOUSE_HOST',
  'RPC_RATE_LIMIT',
  'RPC_CAPACITY',
  'BATCH_SIZE',
  'SNAPSHOT_INTERVAL_MINUTES',
  'RPC_HEAD_POLL_MS',
  'GRAPH_MIN_PATH_LIQUIDITY_USD',
  'GRAPH_MIN_MARKET_POOL_USD',
  'IDENTITY_CHAINS',
] as const
const originalEnv = new Map(ENV_KEYS.map(key => [key, process.env[key]]))

afterEach(() => {
  for (const [key, value] of originalEnv) {
    if (value == null) delete process.env[key]
    else process.env[key] = value
  }
  vi.resetModules()
})

describe('indexer numeric configuration', () => {
  it('uses strict positive integers for concurrency and batch settings', async () => {
    process.env.RPC_RATE_LIMIT = '20junk'
    process.env.RPC_CAPACITY = '-1'
    process.env.BATCH_SIZE = '0'
    process.env.SNAPSHOT_INTERVAL_MINUTES = '1.5'

    const { config } = await import('../src/config.ts')

    expect(config.RPC_RATE_LIMIT).toBe(100)
    expect(config.RPC_CAPACITY).toBe(20)
    expect(config.BATCH_SIZE).toBe(50_000)
    expect(config.SNAPSHOT_INTERVAL_MINUTES).toBe(100)
  })

  it('reads the registry scan interval in minutes of chain time', async () => {
    process.env.SNAPSHOT_INTERVAL_MINUTES = '240'

    const { config } = await import('../src/config.ts')

    expect(config.SNAPSHOT_INTERVAL_MINUTES).toBe(240)
  })

  // At a 2s block time a 2000ms head poll is exactly one poll per block, so any
  // jitter costs a whole block of lag. The default has to stay well inside a block.
  it('polls for a new head several times per block at any planned cadence', async () => {
    const { config } = await import('../src/config.ts')

    expect(config.RPC_HEAD_POLL_MS).toBe(750)
    expect(config.RPC_HEAD_POLL_MS).toBeLessThan(2_000 / 2)
  })

  it('allows zero only for the optional graph liquidity threshold', async () => {
    process.env.GRAPH_MIN_PATH_LIQUIDITY_USD = '0'

    const { config } = await import('../src/config.ts')

    expect(config.GRAPH_MIN_PATH_LIQUIDITY_USD).toBe(0)
  })

  it('keeps dust pools from pricing an asset by default, and zero turns that off', async () => {
    delete process.env.GRAPH_MIN_MARKET_POOL_USD
    expect((await import('../src/config.ts')).config.GRAPH_MIN_MARKET_POOL_USD).toBe(1_000)

    vi.resetModules()
    process.env.GRAPH_MIN_MARKET_POOL_USD = '0'
    expect((await import('../src/config.ts')).config.GRAPH_MIN_MARKET_POOL_USD).toBe(0)
  })

  it('does not accept empty service endpoints', async () => {
    process.env.RPC_URL = ''
    process.env.CLICKHOUSE_HOST = ''

    const { config } = await import('../src/config.ts')

    expect(config.RPC_URL).toBe('https://hydration-rpc.neckwork.net')
    expect(config.CLICKHOUSE_URL).toBe('http://localhost:18123')
  })
})

describe('identity sources', () => {
  it('adds only the Polkadot and Kusama People chains to Hydration by default, never a testnet', async () => {
    delete process.env.IDENTITY_CHAINS
    const { config } = await import('../src/config.ts')

    expect(config.IDENTITY_CHAINS.split(',').map(entry => entry.split('=')[0])).toEqual(['polkadot-people', 'kusama-people'])
  })
})

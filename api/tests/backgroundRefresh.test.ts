import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// The scheduler imports the three refresh functions; stub them so the test
// exercises only the cadence/serialization logic, not the heavy service graph.
const hdx = vi.fn(async () => {})
const proxy = vi.fn(async () => {})
const erc20 = vi.fn(async () => {})
const contractCode = vi.fn(async () => {})
const wormhole = vi.fn(async () => {})
vi.mock('../src/services/hdxService.ts', () => ({ refreshHdxSnapshot: () => hdx(), refreshHdxHistory: async () => {} }))
vi.mock('../src/services/proxyMultisigService.ts', () => ({ refreshProxyMultisig: () => proxy() }))
vi.mock('../src/services/erc20WalletService.ts', () => ({ refreshErc20Wallets: () => erc20() }))
const contractDiscovery = vi.fn(async () => {})
vi.mock('../src/services/contractRegistryService.ts', () => ({ refreshContractCode: () => contractCode(), discoverContracts: () => contractDiscovery() }))
vi.mock('../src/services/wormholeNttService.ts', () => ({ refreshWormholeBacking: () => wormhole() }))
const lmRewards = vi.fn(async () => {})
vi.mock('../src/services/lmRewardService.ts', () => ({ refreshLmRewards: () => lmRewards() }))
const mmIncentives = vi.fn(async () => {})
vi.mock('../src/services/mmIncentiveService.ts', () => ({ refreshMmIncentives: () => mmIncentives() }))

const { startBackgroundRefresh, stopBackgroundRefresh, dueTasks, initialPass } = await import('../src/services/backgroundRefresh.ts')

describe('dueTasks cadence', () => {
  const tasks = [
    { name: 'a', everyTicks: 1, run: async () => {} },
    { name: 'b', everyTicks: 3, run: async () => {} },
  ]
  it('runs every-tick tasks each tick and every-3rd tasks only on multiples of 3', () => {
    expect(dueTasks(1, tasks).map(t => t.name)).toEqual(['a'])
    expect(dueTasks(2, tasks).map(t => t.name)).toEqual(['a'])
    expect(dueTasks(3, tasks).map(t => t.name)).toEqual(['a', 'b'])
    expect(dueTasks(6, tasks).map(t => t.name)).toEqual(['a', 'b'])
  })

  it('discovers new contracts every tick and runs the full contract-code snapshot every 15th (~15 min)', () => {
    for (const tick of [1, 2, 14, 15]) expect(dueTasks(tick).map(t => t.name)).toContain('contract-discovery')
    expect(dueTasks(14).map(t => t.name)).not.toContain('contract-code')
    expect(dueTasks(15).map(t => t.name)).toContain('contract-code')
    expect(dueTasks(30).map(t => t.name)).toContain('contract-code')
  })

  // A backing shortfall is the one finding on this scheduler worth minutes
  // rather than an hour, so the cycle runs at the base cadence.
  it('schedules the Wormhole backing check on every tick (~60s)', () => {
    for (const tick of [1, 2, 3, 4]) expect(dueTasks(tick).map(t => t.name), `tick ${tick}`).toContain('wormhole-backing')
  })
})

describe('oracle-state cadence', () => {
  it('reads the oracle page’s live state every 5th tick (~300s)', () => {
    expect(dueTasks(4).map(t => t.name)).not.toContain('oracle-state')
    expect(dueTasks(5).map(t => t.name)).toContain('oracle-state')
    expect(dueTasks(10).map(t => t.name)).toContain('oracle-state')
  })
})

describe('lm-rewards cadence', () => {
  it('reads the reward snapshot every 2nd tick (~120s)', () => {
    expect(dueTasks(1).map(t => t.name)).not.toContain('lm-rewards')
    expect(dueTasks(2).map(t => t.name)).toContain('lm-rewards')
    expect(dueTasks(4).map(t => t.name)).toContain('lm-rewards')
  })
})

describe('mm-incentives cadence', () => {
  // ~12–24s of node-full per cycle, so every 5th tick; 300s stays three cycles inside
  // the 15-minute staleness gate (MM_INCENTIVE_MAX_AGE_SECONDS) the readers apply.
  it('reads the incentive snapshot every 5th tick (~300s), inside the staleness gate', async () => {
    const { MM_INCENTIVE_MAX_AGE_SECONDS } = await import('../src/services/mmIncentiveSnapshot.ts')
    expect(dueTasks(4).map(t => t.name)).not.toContain('mm-incentives')
    expect(dueTasks(5).map(t => t.name)).toContain('mm-incentives')
    expect(dueTasks(10).map(t => t.name)).toContain('mm-incentives')
    expect(5 * 60 * 3).toBeLessThanOrEqual(MM_INCENTIVE_MAX_AGE_SECONDS)
  })
})

describe('startBackgroundRefresh scheduling', () => {
  beforeEach(() => { vi.useFakeTimers(); hdx.mockClear(); proxy.mockClear(); erc20.mockClear(); wormhole.mockClear() })
  afterEach(() => { stopBackgroundRefresh(); vi.useRealTimers() })

  it('runs an initial pass of all tasks once, then proxy every 60s, erc20 every 180s and locks every 300s', async () => {
    startBackgroundRefresh()
    await vi.advanceTimersByTimeAsync(0)
    // initial pass: all three once
    expect(hdx).toHaveBeenCalledTimes(1)
    expect(proxy).toHaveBeenCalledTimes(1)
    expect(erc20).toHaveBeenCalledTimes(1)

    // ticks 1 and 2 (60s, 120s): proxy + wormhole each tick, the locks wait
    await vi.advanceTimersByTimeAsync(60_000)
    expect(wormhole).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(hdx).toHaveBeenCalledTimes(1)
    expect(proxy).toHaveBeenCalledTimes(3)
    expect(erc20).toHaveBeenCalledTimes(1)
    expect(wormhole).toHaveBeenCalledTimes(3)

    // tick 3 (180s): erc20 joins
    await vi.advanceTimersByTimeAsync(60_000)
    expect(hdx).toHaveBeenCalledTimes(1)
    expect(erc20).toHaveBeenCalledTimes(2)

    // tick 5 (300s): the locks join
    await vi.advanceTimersByTimeAsync(60_000)
    expect(hdx).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(hdx).toHaveBeenCalledTimes(2)
    expect(proxy).toHaveBeenCalledTimes(6)
  })

  // A bridge row names its far token from the peers this task reads.
  it('reads the Wormhole peers first at startup, then every other task in its order', async () => {
    const first = initialPass().map(t => t.name)
    expect(first[0]).toBe('wormhole-backing')
    expect(first.slice(1)).toEqual(dueTasks(0).map(t => t.name).filter(name => name !== 'wormhole-backing'))
    let release: () => void = () => {}
    wormhole.mockImplementationOnce(() => new Promise<void>(r => { release = r }))
    startBackgroundRefresh() // returns at once: nothing waits for the pass
    await vi.advanceTimersByTimeAsync(0)
    expect([wormhole.mock.calls.length, hdx.mock.calls.length]).toEqual([1, 0])
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(hdx).toHaveBeenCalledTimes(1)
  })

  it('serializes the batch and skips a tick while it is still running (no pile-up)', async () => {
    let release: () => void = () => {}
    hdx.mockImplementationOnce(() => new Promise<void>(r => { release = r }))
    startBackgroundRefresh()
    // initial pass entered hdx and blocks; proxy waits behind it (sequential)
    await vi.advanceTimersByTimeAsync(0)
    expect(hdx).toHaveBeenCalledTimes(1)
    expect(proxy).toHaveBeenCalledTimes(0)
    // a tick fires while the batch is still in flight → skipped, no new hdx run
    await vi.advanceTimersByTimeAsync(60_000)
    expect(hdx).toHaveBeenCalledTimes(1)
    // unblock: the initial batch drains its remaining tasks in order
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(proxy).toHaveBeenCalledTimes(1)
    expect(erc20).toHaveBeenCalledTimes(1)
    // the next tick then resumes the normal cadence
    await vi.advanceTimersByTimeAsync(60_000)
    expect(proxy).toHaveBeenCalledTimes(2)
    expect(hdx).toHaveBeenCalledTimes(1)
  })

  it('isolates a failing task so the rest of the batch still runs', async () => {
    proxy.mockRejectedValueOnce(new Error('boom'))
    startBackgroundRefresh()
    await vi.advanceTimersByTimeAsync(0)
    expect(hdx).toHaveBeenCalledTimes(1)
    expect(proxy).toHaveBeenCalledTimes(1)
    expect(erc20).toHaveBeenCalledTimes(1) // ran despite proxy throwing
  })
})

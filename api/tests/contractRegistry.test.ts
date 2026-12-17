import { describe, it, expect } from 'vitest'
import {
  buildContractRegistry, pageContracts, deployerWhitelistFromEvents,
  initContractRegistryService, loadContractRegistry, creationFrames,
  contractByH160, isContractAccount, allContracts, proxyOf, proxiesOfImplementation, UPGRADED_TOPIC,
  type ContractRegistryInputs, type ContractRegistryEntry,
  type NewAccountRow, type InnerExecutedRow, type EthExecutedRow, type ExtrinsicSignerRow,
} from '../src/services/contractRegistryService.ts'
import { accountRef, getContracts, sortContractsByMetric, sortContractsByName, dueContractActivityCounts, type ContractMetrics, type ContractActivityEntry } from '../src/services/explorerService.ts'
import { initContractVerificationService, loadVerifiedContracts } from '../src/services/contractVerificationService.ts'
import type { ClickHouseClient } from '../src/db/client.ts'

const HOLLAR = '0x531a654d1696ed52e7275a8cede955e82620f99a'
const ATOKEN = '0x02639ec01313c8775fae74f2dad1118c8a8a86da'
const FACTORY = '0x1b02e051683b5cfac5929c25e84adb26ecf87b38'
const DEPLOYER = '0x45544800aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0000000000000000'

const snap = (address: string, destroyed = 0) =>
  ({ address, kind: 'contract', code_hash: '0x' + 'ab'.repeat(32), code_size: 100, destroyed })

function inputs(over: Partial<ContractRegistryInputs> = {}): ContractRegistryInputs {
  return {
    snapshot: [], creates: [], createExecuted: [],
    executedStats: [], palletCallStats: [], logStats: [], firstLogExecuted: [],
    deployerWhitelist: new Set(),
    ...over,
  }
}

// The registry merge is the single source of contract identity for the
// directory, the account page and the tag — it must join creations by chain
// evidence only, never invent a deployer, and stay exact under replayed rows.
describe('buildContractRegistry', () => {
  it('joins a successful create to its Ethereum.Executed row (Succeed only)', () => {
    const { entries, warnings } = buildContractRegistry(inputs({
      snapshot: [snap(HOLLAR)],
      creates: [{ block_height: 100, extrinsic_index: 2, block_timestamp: '2024-01-01 00:00:00', deployer: DEPLOYER, success: 1 }],
      createExecuted: [{ to_address: HOLLAR, block_height: 100, extrinsic_index: 2, tx_hash: '0xabc', exit_kind: 'Succeed', block_timestamp: '2024-01-01 00:00:00' }],
    }))
    const entry = entries.get(HOLLAR)!
    expect(entry.creation).toEqual({
      method: 'create', deployer: DEPLOYER, deployerWhitelisted: false,
      blockHeight: 100, extrinsicIndex: 2, timestamp: '2024-01-01 00:00:00', txHash: '0xabc',
    })
    expect(warnings).toEqual([])
  })

  it('ignores creates whose Executed exit is not Succeed or whose extrinsic failed', () => {
    const { entries, warnings } = buildContractRegistry(inputs({
      snapshot: [snap(HOLLAR)],
      creates: [
        { block_height: 200, extrinsic_index: 1, block_timestamp: '2024-01-02 00:00:00', deployer: DEPLOYER, success: 1 },
        { block_height: 201, extrinsic_index: 1, block_timestamp: '2024-01-02 00:01:00', deployer: DEPLOYER, success: 0 },
      ],
      createExecuted: [
        { to_address: HOLLAR, block_height: 200, extrinsic_index: 1, tx_hash: '0xdead', exit_kind: 'Reverted', block_timestamp: '2024-01-02 00:00:00' },
        { to_address: HOLLAR, block_height: 201, extrinsic_index: 1, tx_hash: '0xbeef', exit_kind: 'Succeed', block_timestamp: '2024-01-02 00:01:00' },
      ],
    }))
    expect(entries.get(HOLLAR)!.creation).toEqual({ method: 'unknown' })
    // A reverted create is not a conservation violation.
    expect(warnings).toEqual([])
  })

  it('warns (and never synthesizes a row) when a successful create is missing from the snapshot', () => {
    const { entries, warnings } = buildContractRegistry(inputs({
      creates: [{ block_height: 300, extrinsic_index: 0, block_timestamp: '2024-01-03 00:00:00', deployer: DEPLOYER, success: 1 }],
      createExecuted: [{ to_address: ATOKEN, block_height: 300, extrinsic_index: 0, tx_hash: '0xfeed', exit_kind: 'Succeed', block_timestamp: '2024-01-03 00:00:00' }],
    }))
    expect(entries.size).toBe(0)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(ATOKEN)
  })

  it('marks the whitelisted deployer annotation from the reconstructed ContractDeployer set', () => {
    const { entries } = buildContractRegistry(inputs({
      snapshot: [snap(HOLLAR)],
      creates: [{ block_height: 100, extrinsic_index: 2, block_timestamp: '2024-01-01 00:00:00', deployer: DEPLOYER, success: 1 }],
      createExecuted: [{ to_address: HOLLAR, block_height: 100, extrinsic_index: 2, tx_hash: '0xabc', exit_kind: 'Succeed', block_timestamp: '2024-01-01 00:00:00' }],
      deployerWhitelist: new Set(['0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa']),
    }))
    const creation = entries.get(HOLLAR)!.creation
    expect(creation.method).toBe('create')
    expect(creation.method === 'create' && creation.deployerWhitelisted).toBe(true)
  })

  it('attributes factory children from the first log, labelled first-log', () => {
    const { entries } = buildContractRegistry(inputs({
      snapshot: [snap(ATOKEN)],
      logStats: [{ address: ATOKEN, c: 7, first_ts: '2024-02-01 00:00:00', last_ts: '2024-03-01 00:00:00', first_block: 500 }],
      firstLogExecuted: [{ address: ATOKEN, to_address: FACTORY, tx_hash: '0xdef', block_height: 500, block_timestamp: '2024-02-01 00:00:00' }],
    }))
    expect(entries.get(ATOKEN)!.creation).toEqual({
      method: 'factory', factory: FACTORY, caller: null, attribution: 'first-log',
      blockHeight: 500, extrinsicIndex: null, timestamp: '2024-02-01 00:00:00', txHash: '0xdef',
    })
  })

  it('prefers the creation frame over first-log evidence, naming the factory, its caller and the creating extrinsic', () => {
    const CALLER = '0x45544800' + '5e'.repeat(20) + '0'.repeat(16)
    const { entries } = buildContractRegistry(inputs({
      snapshot: [snap(ATOKEN)],
      firstLogExecuted: [{ address: ATOKEN, to_address: HOLLAR, tx_hash: '0xdef', block_height: 900, block_timestamp: '2024-03-01 00:00:00' }],
      creationFrames: [{ address: ATOKEN, factory: FACTORY, caller: CALLER, block_height: 500, extrinsic_index: 4, block_timestamp: '2024-02-01 00:00:00', tx_hash: '0xabc' }],
    }))
    expect(entries.get(ATOKEN)!.creation).toEqual({
      method: 'factory', factory: FACTORY, caller: CALLER, attribution: 'new-account',
      blockHeight: 500, extrinsicIndex: 4, timestamp: '2024-02-01 00:00:00', txHash: '0xabc',
    })
  })

  it('keeps method unknown when the first-log tx targeted the contract itself, or when no evidence exists', () => {
    const { entries } = buildContractRegistry(inputs({
      snapshot: [snap(ATOKEN), snap(HOLLAR)],
      logStats: [{ address: ATOKEN, c: 1, first_ts: '2024-02-01 00:00:00', last_ts: '2024-02-01 00:00:00', first_block: 500 }],
      // to == self: the contract already existed when it first logged.
      firstLogExecuted: [{ address: ATOKEN, to_address: ATOKEN, tx_hash: '0xdef', block_height: 500, block_timestamp: '2024-02-01 00:00:00' }],
    }))
    expect(entries.get(ATOKEN)!.creation).toEqual({ method: 'unknown' })
    expect(entries.get(HOLLAR)!.creation).toEqual({ method: 'unknown' })
  })

  it('keeps destroyed contracts in the registry, flagged', () => {
    const { entries } = buildContractRegistry(inputs({ snapshot: [snap(ATOKEN, 1)] }))
    expect(entries.get(ATOKEN)!.destroyed).toBe(true)
  })

  it('merges tx/log counts and activity bounds across the three sources', () => {
    const { entries } = buildContractRegistry(inputs({
      snapshot: [snap(HOLLAR)],
      executedStats: [{ address: HOLLAR, c: 3, first_ts: '2024-01-01 00:00:00', last_ts: '2024-01-02 00:00:00' }],
      palletCallStats: [{ address: HOLLAR, c: 2, first_ts: '2024-01-03 00:00:00', last_ts: '2024-01-05 00:00:00' }],
      logStats: [{ address: HOLLAR, c: 7, first_ts: '2024-01-01 12:00:00', last_ts: '2024-01-04 00:00:00', first_block: 10 }],
    }))
    const e = entries.get(HOLLAR)!
    expect(e.txCount).toBe(5)
    expect(e.logCount).toBe(7)
    expect(e.firstActivity).toBe('2024-01-01 00:00:00')
    expect(e.lastActivity).toBe('2024-01-05 00:00:00')
  })

  it('leaves counts and creations unchanged under replay-duplicated inputs', () => {
    const base = inputs({
      snapshot: [snap(HOLLAR)],
      creates: [{ block_height: 100, extrinsic_index: 2, block_timestamp: '2024-01-01 00:00:00', deployer: DEPLOYER, success: 1 }],
      createExecuted: [{ to_address: HOLLAR, block_height: 100, extrinsic_index: 2, tx_hash: '0xabc', exit_kind: 'Succeed', block_timestamp: '2024-01-01 00:00:00' }],
      executedStats: [{ address: HOLLAR, c: 3, first_ts: '2024-01-01 00:00:00', last_ts: '2024-01-02 00:00:00' }],
    })
    const doubled = inputs({
      snapshot: [...base.snapshot, ...base.snapshot],
      creates: [...base.creates, ...base.creates],
      createExecuted: [...base.createExecuted, ...base.createExecuted],
      executedStats: [...base.executedStats, ...base.executedStats],
    })
    const a = buildContractRegistry(base)
    const b = buildContractRegistry(doubled)
    expect([...b.entries.entries()]).toEqual([...a.entries.entries()])
    expect(b.warnings).toEqual(a.warnings)
  })
})

describe('deployerWhitelistFromEvents', () => {
  it('applies adds and removes in order', () => {
    const set = deployerWhitelistFromEvents([
      { event_name: 'EVMAccounts.DeployerAdded', who: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      { event_name: 'EVMAccounts.DeployerAdded', who: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
      { event_name: 'EVMAccounts.DeployerRemoved', who: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    ])
    expect(set).toEqual(new Set(['0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb']))
  })
})

// The creating extrinsic of a factory child as the chain records it: an Ethereum
// transaction to the dispatch precompile running three pallet-evm calls (two
// approvals, then the factory). The child's NewAccount (event 39) sits inside the
// third call, which EVM.Executed closes at event 76.
describe('creationFrames', () => {
  const CHILD = '0x' + 'c1'.repeat(20)
  const FACTORY_C = '0x' + 'fa'.repeat(20)
  const SIGNER = '0x45544800' + '5e'.repeat(20) + '0'.repeat(16)
  const B = 18_000_000
  const na = (over: Partial<NewAccountRow> = {}): NewAccountRow => ({ address: CHILD, block_height: B, extrinsic_index: 4, event_index: 39, ts: '2026-01-01 00:00:00', ...over })
  const inner: InnerExecutedRow[] = [
    { block_height: B, extrinsic_index: 4, event_index: 29, address: '0x000000000000000000000000000000010000002b' },
    { block_height: B, extrinsic_index: 4, event_index: 36, address: '0x0000000000000000000000000000000100000000' },
    { block_height: B, extrinsic_index: 4, event_index: 76, address: FACTORY_C },
  ]
  const eth: EthExecutedRow[] = [{ block_height: B, extrinsic_index: 4, to_address: '0x0000000000000000000000000000000000000401', tx_hash: '0x6f31' }]
  const signers: ExtrinsicSignerRow[] = [{ block_height: B, extrinsic_index: 4, signer: SIGNER }]

  it('names the call frame enclosing the NewAccount, not the dispatch precompile the transaction entered', () => {
    expect(creationFrames([na()], inner, eth, signers)).toEqual([{
      address: CHILD, factory: FACTORY_C, caller: SIGNER, block_height: B, extrinsic_index: 4, block_timestamp: '2026-01-01 00:00:00', tx_hash: '0x6f31',
    }])
  })

  it('falls back to the Ethereum transaction target when the extrinsic has no inner frames', () => {
    const direct = [{ ...eth[0], to_address: FACTORY_C }]
    expect(creationFrames([na()], [], direct, signers)[0]).toMatchObject({ factory: FACTORY_C, caller: SIGNER })
  })

  it('states no frame for a hook, a runtime target, the contract itself or an extrinsic without EVM execution', () => {
    expect(creationFrames([na({ extrinsic_index: null })], inner, eth, signers)).toEqual([])
    expect(creationFrames([na()], [], eth, signers)).toEqual([])                       // precompile only
    expect(creationFrames([na()], [{ ...inner[2], address: CHILD }], [], signers)).toEqual([])
    expect(creationFrames([na()], [], [], signers)).toEqual([])                        // funded by a plain transfer
  })

  it('reads an H160-form signer as its truncated account', () => {
    const h160Signer = [{ ...signers[0], signer: '0x' + '5e'.repeat(20) }]
    expect(creationFrames([na()], inner, eth, h160Signer)[0].caller).toBe(SIGNER)
  })
})

describe('pageContracts', () => {
  const entry = (address: string, over: Partial<ContractRegistryEntry> = {}): ContractRegistryEntry => ({
    address, codeHash: '0x00', codeSize: 1, destroyed: false,
    creation: { method: 'unknown' }, txCount: 0, logCount: 0, firstActivity: null, lastActivity: null,
    ...over,
  })
  const a = entry('0x' + 'aa'.repeat(20), { txCount: 5, logCount: 1, lastActivity: '2024-01-01 00:00:00', creation: { method: 'create', deployer: null, deployerWhitelisted: false, blockHeight: 10, extrinsicIndex: 0, timestamp: '2023-01-01 00:00:00', txHash: '0x1' } })
  const b = entry('0x' + 'bb'.repeat(20), { txCount: 5, logCount: 9, lastActivity: '2024-06-01 00:00:00', creation: { method: 'factory', factory: '0x' + 'cc'.repeat(20), caller: null, attribution: 'first-log', blockHeight: 20, extrinsicIndex: null, timestamp: '2023-06-01 00:00:00', txHash: '0x2' } })
  const c = entry('0x' + 'cc'.repeat(20), { txCount: 2, logCount: 3 })

  it('sorts by tx count with a deterministic address-asc tiebreak', () => {
    const { rows, total } = pageContracts([c, b, a], 0, 10, 'txs')
    expect(rows.map(r => r.address)).toEqual([a.address, b.address, c.address])
    expect(total).toBe(3)
  })

  it('sorts created (newest first, unknown last) and active (latest first, never-active last)', () => {
    expect(pageContracts([a, b, c], 0, 10, 'created').rows.map(r => r.address)).toEqual([b.address, a.address, c.address])
    expect(pageContracts([a, b, c], 0, 10, 'active').rows.map(r => r.address)).toEqual([b.address, a.address, c.address])
    expect(pageContracts([a, b, c], 0, 10, 'logs').rows.map(r => r.address)).toEqual([b.address, c.address, a.address])
  })

  it('slices offset/limit while reporting the full total', () => {
    const { rows, total } = pageContracts([a, b, c], 1, 1, 'txs')
    expect(rows.map(r => r.address)).toEqual([b.address])
    expect(total).toBe(3)
  })

  // value/volume/activity rank on the display layer's metrics map, so the
  // registry's own comparator never sees them; it must still return a stable
  // page rather than an undefined-comparator crash.
  it('falls back to the created ordering for the metric sorts it does not own', () => {
    expect(pageContracts([a, b, c], 0, 10, 'value').rows.map(r => r.address))
      .toEqual(pageContracts([a, b, c], 0, 10, 'created').rows.map(r => r.address))
  })
})

// The account-shaped sorts rank the WHOLE registry on the metrics map. A metric
// nobody established must not drop the contract from the directory — the row set
// is always the registry itself.
describe('sortContractsByMetric', () => {
  const row = (address: string) => ({ address })
  const A = '0x' + 'aa'.repeat(20), B = '0x' + 'bb'.repeat(20), C = '0x' + 'cc'.repeat(20)
  const metrics: Record<string, ContractMetrics> = {
    [A]: { portfolioUsd: 5, activityCount: 2 },
    [B]: { portfolioUsd: 90, tradingVolumeUsd: 7 },
    [C]: {},
  }
  const metricsFor = (address: string) => metrics[address] ?? {}

  it('ranks descending on the metric and keeps unmeasured contracts last, address-asc', () => {
    expect(sortContractsByMetric([row(A), row(B), row(C)], metricsFor, 'value').map(r => r.address)).toEqual([B, A, C])
    expect(sortContractsByMetric([row(C), row(A), row(B)], metricsFor, 'volume').map(r => r.address)).toEqual([B, A, C])
    expect(sortContractsByMetric([row(C), row(B), row(A)], metricsFor, 'activity').map(r => r.address)).toEqual([A, B, C])
  })

  it('never drops a row, so every page stays deterministic across sorts', () => {
    for (const sort of ['value', 'volume', 'activity'] as const) {
      expect(sortContractsByMetric([row(A), row(B), row(C)], metricsFor, sort)).toHaveLength(3)
    }
  })

  it('leaves a registry-owned sort untouched for the registry comparator', () => {
    expect(sortContractsByMetric([row(C), row(A)], metricsFor, 'txs').map(r => r.address)).toEqual([C, A])
  })
})

// End-to-end load: the five bounded queries land in the accessors, and the
// contract flag answers in BOTH address forms (H160 and ETH-prefixed
// truncated AccountId32) so accountRef can flag any list row for free.
describe('loadContractRegistry + accessors', () => {
  const truncated = '0x45544800531a654d1696ed52e7275a8cede955e82620f99a0000000000000000'

  function fakeClient(): ClickHouseClient {
    return {
      query: async ({ query }: { query: string }) => ({
        json: async () => {
          if (query.includes('evm_contract_code_snapshot')) {
            return [{ address: HOLLAR, kind: 'contract', code_hash: '0x' + 'ab'.repeat(32), code_size: 10719, destroyed: hollarDestroyed }]
          }
          if (query.includes('evm_create_transactions FINAL')) {
            return [{ block_height: 100, extrinsic_index: 2, block_timestamp: '2024-01-01 00:00:00', deployer: DEPLOYER, success: 1 }]
          }
          if (query.includes('SELECT DISTINCT to_address')) {
            return [{ to_address: HOLLAR, block_height: 100, extrinsic_index: 2, tx_hash: '0xabc', exit_kind: 'Succeed', block_timestamp: '2024-01-01 00:00:00' }]
          }
          if (query.includes('FROM price_data.evm_executed') && query.includes('uniqExact')) {
            return [{ address: HOLLAR, c: 42, first_ts: '2024-01-01 00:00:00', last_ts: '2024-05-01 00:00:00' }]
          }
          if (query.includes('evm_pallet_calls')) {
            return [{ address: HOLLAR, c: 8, first_ts: '2024-02-01 00:00:00', last_ts: '2024-06-01 00:00:00' }]
          }
          if (query.includes('evm_contract_log_stats')) {
            return [{ address: HOLLAR, c: 900, first_ts: '2024-01-01 00:00:00', last_ts: '2024-05-15 00:00:00', first_block: 100 }]
          }
          // The deployer allow-list rides the rare-event ledger, which names its
          // family in a query parameter and asks the head for its settled floor.
          if (query.includes('max(block_height)')) return [{ h: 1_000 }]
          if (query.includes('AS who')) return []
          // ERC-1967 upgrades: none in this fixture unless a test supplies them.
          if (query.includes('evm_logs_by_contract')) return upgrades
          throw new Error(`Unexpected query: ${query}`)
        },
      }),
    } as unknown as ClickHouseClient
  }
  let upgrades: unknown[] = []
  let hollarDestroyed = 0

  // An upgrade event alone (the slot read has not run) makes HOLLAR a proxy, and
  // the implementation it names answers with HOLLAR as its current proxy.
  it('links a proxy to its implementation from an upgrade event, both ways', async () => {
    const impl = '0xfddb5acb121a6abab4919cfc1672250697163bed'
    upgrades = [{ proxy: HOLLAR, block_height: 200, event_index: 1, topic0: UPGRADED_TOPIC, target_word: '0x' + '0'.repeat(24) + impl.slice(2), ts: '2024-02-01 00:00:00' }]
    try {
      initContractRegistryService(fakeClient())
      await loadContractRegistry()
      expect(proxyOf(HOLLAR)).toMatchObject({ implementation: impl, beacon: null })
      expect(proxiesOfImplementation(impl)).toEqual({ current: [HOLLAR], former: [] })
    } finally {
      upgrades = []
    }
  })

  it('does not revive a destroyed proxy from its old upgrade events', async () => {
    const impl = '0xfddb5acb121a6abab4919cfc1672250697163bed'
    upgrades = [{ proxy: HOLLAR, block_height: 200, event_index: 1, topic0: UPGRADED_TOPIC, target_word: '0x' + '0'.repeat(24) + impl.slice(2), ts: '2024-02-01 00:00:00' }]
    hollarDestroyed = 1
    try {
      initContractRegistryService(fakeClient())
      await loadContractRegistry()
      expect(proxyOf(HOLLAR)).toBeNull()
      expect(proxiesOfImplementation(impl)).toEqual({ current: [], former: [] })
    } finally {
      upgrades = []
      hollarDestroyed = 0
    }
  })

  it('loads the registry and answers accessors in both address forms', async () => {
    initContractRegistryService(fakeClient())
    await loadContractRegistry()
    expect(allContracts()).toHaveLength(1)
    const entry = contractByH160(HOLLAR)!
    expect(entry.txCount).toBe(50)
    expect(entry.creation.method).toBe('create')
    expect(isContractAccount(HOLLAR)).toBe(true)
    expect(isContractAccount(truncated)).toBe(true)
    expect(isContractAccount('0x' + 'aa'.repeat(20))).toBe(false)
  })

  it('flags accountRef for contract accounts and leaves others untouched', async () => {
    initContractRegistryService(fakeClient())
    await loadContractRegistry()
    expect(accountRef(truncated).isContract).toBe(true)
    // A random substrate account and a non-contract EVM account stay unflagged.
    expect(accountRef('0x' + '11'.repeat(32)).isContract).toBeUndefined()
    expect(accountRef('0x45544800' + 'aa'.repeat(20) + '0000000000000000').isContract).toBeUndefined()
  })

  // The verification service answers the same load queries from its own two
  // tables; empty answers model an unverified corpus.
  function verifiedClient(rows: { abis: unknown[]; counts: unknown[] }): ClickHouseClient {
    return {
      query: async ({ query }: { query: string }) => ({
        json: async () => {
          if (query.includes('contract_abis')) return rows.abis
          if (query.includes('contract_sources')) return rows.counts
          throw new Error(`Unexpected query: ${query}`)
        },
      }),
    } as unknown as ClickHouseClient
  }

  it('serves directory rows with account refs, creation evidence and explicit unverified status', async () => {
    initContractRegistryService(fakeClient())
    initContractVerificationService(verifiedClient({ abis: [], counts: [] }))
    await Promise.all([loadContractRegistry(), loadVerifiedContracts()])
    const { contracts, total } = getContracts(0, 10, 'txs')
    expect(total).toBe(1)
    const row = contracts[0]
    expect(row.address).toBe(HOLLAR)
    expect(row.account.isContract).toBe(true)
    expect(row.account.address).toBe(HOLLAR)   // contract pills display the H160
    expect(row.verified).toBeNull()
    expect(row.verification).toEqual({ status: 'unverified' })
    expect(row.creation.method).toBe('create')
    expect(row.creation.deployer?.accountId).toBe(DEPLOYER)
    expect(row.creation.txHash).toBe('0xabc')
    expect(row).toMatchObject({ codeSize: 10719, destroyed: false, txCount: 50, logCount: 900 })
  })

  it('fills the verified chip and verification card from the verified-contract map', async () => {
    initContractRegistryService(fakeClient())
    initContractVerificationService(verifiedClient({
      abis: [{
        address: HOLLAR, contract_name: 'GhoToken', compiler_version: 'v0.8.10+commit.fc410830',
        match_type: 'FULL', source: 'verified', code_hash: '0x' + 'ab'.repeat(32),
        verified_at: '2026-08-04 10:00:00', abi_present: 1,
      }],
      counts: [{ address: HOLLAR, c: 2 }],
    }))
    await Promise.all([loadContractRegistry(), loadVerifiedContracts()])
    const row = getContracts(0, 10, 'txs').contracts[0]
    expect(row.verified).toEqual({ status: 'verified', name: 'GhoToken', matchType: 'exact_match' })
    expect(row.verification).toMatchObject({
      status: 'verified',
      compilerVersion: 'v0.8.10+commit.fc410830',
      source: 'verified',
      abiPresent: true,
      sourceFileCount: 2,
      // The registry snapshot hash equals the one recorded at verification time.
      supersededBytecode: false,
    })
    // Reset the module map so test order never leaks a verified corpus.
    initContractVerificationService(verifiedClient({ abis: [], counts: [] }))
    await loadVerifiedContracts()
  })
})

// A whole-history activity count is the API's most expensive read, so the
// contracts directory recounts only a few per pass. The sweep is only honest if
// every contract reaches the front of the queue well inside the entry TTL —
// otherwise some rows would show a number that never refreshes.
describe('dueContractActivityCounts', () => {
  const HOUR = 3_600_000
  const NOW = Date.parse('2026-08-04T12:00:00.000Z')
  const counted = (hoursAgo: number, total: number | null = 1): ContractActivityEntry =>
    ({ total, complete: true, countedAt: new Date(NOW - hoursAgo * HOUR).toISOString() })

  it('counts the never-counted first, then the most overdue', () => {
    const entries = new Map<string, ContractActivityEntry>([['b', counted(9)], ['c', counted(7)]])
    expect(dueContractActivityCounts(['a', 'b', 'c'], entries, NOW, 3, 6 * HOUR)).toEqual(['a', 'b', 'c'])
  })

  it('leaves entries inside the TTL alone', () => {
    const entries = new Map<string, ContractActivityEntry>([['a', counted(1)], ['b', counted(9)]])
    expect(dueContractActivityCounts(['a', 'b'], entries, NOW, 5, 6 * HOUR)).toEqual(['b'])
  })

  it('stores a contract that could not be counted, so it does not hog a slot every pass', () => {
    const entries = new Map<string, ContractActivityEntry>([['a', counted(1, null)]])
    expect(dueContractActivityCounts(['a'], entries, NOW, 5, 6 * HOUR)).toEqual([])
  })

  it('sweeps the whole registry well inside the TTL at the shipped cadence', () => {
    // 6 per five-minute pass over 375 contracts: full coverage in ~5.2h, so every
    // entry is refreshed roughly twice per 12h TTL. If either number changes, this
    // is what says whether the column can still stay current.
    const addresses = Array.from({ length: 375 }, (_, i) => `0x${i}`)
    const entries = new Map<string, ContractActivityEntry>()
    let passes = 0
    let clock = NOW
    while (entries.size < addresses.length && passes < 500) {
      for (const a of dueContractActivityCounts(addresses, entries, clock, 6, 12 * HOUR)) {
        entries.set(a, { total: 0, complete: true, countedAt: new Date(clock).toISOString() })
      }
      passes++
      clock += 5 * 60_000
    }
    expect(entries.size).toBe(375)
    const sweepMs = passes * 5 * 60_000
    expect(sweepMs).toBeLessThan(12 * HOUR / 2)
  })
})

// The Contract column's sort: the only ascending one here, because a name is read
// alphabetically while every metric is read largest-first.
describe('sortContractsByName', () => {
  const row = (address: string) => ({ address })
  const A = '0x' + 'aa'.repeat(20), B = '0x' + 'bb'.repeat(20)
  const C = '0x' + 'cc'.repeat(20), D = '0x' + 'dd'.repeat(20)
  const names: Record<string, string> = { [A]: 'NttManager', [B]: 'AToken', [C]: 'aaveOracle' }
  const nameFor = (address: string) => names[address] ?? ''

  it('puts named contracts first, alphabetically, case-insensitively', () => {
    expect(sortContractsByName([row(A), row(B), row(C), row(D)], nameFor).map(r => r.address))
      .toEqual([C, B, A, D])   // aaveOracle, AToken, NttManager, then the unnamed one
  })

  it('leaves unnamed contracts in address order rather than ranking them on the empty string', () => {
    const unnamed = [row(D), row(A), row('0x' + '11'.repeat(20))]
    expect(sortContractsByName(unnamed, () => '').map(r => r.address))
      .toEqual(['0x' + '11'.repeat(20), A, D])
  })

  it('breaks a shared name by address, so paging stays deterministic', () => {
    // Sixteen addresses on this chain are called ERC1967Proxy.
    const same = [row(D), row(B), row(A)]
    expect(sortContractsByName(same, () => 'ERC1967Proxy').map(r => r.address)).toEqual([A, B, D])
  })
})

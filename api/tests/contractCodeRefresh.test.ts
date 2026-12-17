import { describe, it, expect, vi, beforeEach } from 'vitest'
import { keccakAsHex } from '@polkadot/util-crypto'
import type { ClickHouseClient } from '../src/db/client.ts'

// The snapshot refresher is the only writer of evm_contract_code_snapshot.
// The failures pinned here: a truncated enumeration mass-flagging destruction,
// a planted 0x00 code entering the registry as a contract, and a redeploy
// keeping its stale destroyed flag.
const allKeys = vi.fn<(prefix: string) => Promise<string[]>>()
const storageBatch = vi.fn<(keys: string[]) => Promise<(string | null | undefined)[]>>()
// Every read of a cycle must name the cycle's ONE pinned block hash.
const readsAt: (string | null | undefined)[] = []
vi.mock('../src/services/substrateRpc.ts', () => ({
  substrateAllKeys: (prefix: string, _pages?: number, _size?: number, at?: string | null) => { readsAt.push(at); return allKeys(prefix) },
  substrateStorageBatch: (keys: string[], at?: string | null) => { readsAt.push(at); return storageBatch(keys) },
  // undefined = unanswered; an unmocked read answers every key as absent.
  substrateStorageBatchResults: async (keys: string[], at?: string | null) => { readsAt.push(at); return (await storageBatch(keys)) ?? keys.map(() => null) },
}))
const PIN = { block: 15_600_000, blockHash: '0x' + 'ab'.repeat(32), indexedHead: 15_600_002, finalizedHead: 15_600_000 }
vi.mock('../src/services/pinnedBlock.ts', () => ({ loadPinnedSubstrateBlock: async () => PIN }))

const { refreshContractCode, discoverContracts, initContractRegistryService } = await import('../src/services/contractRegistryService.ts')

const HOLLAR = '0x531a654d1696ed52e7275a8cede955e82620f99a'
const ATOKEN = '0x02639ec01313c8775fae74f2dad1118c8a8a86da'
const ASSET_PRECOMPILE = '0x0000000000000000000000000000000100000005'
const PLANTED = '0x1234567890abcdef1234567890abcdef12345678'

const storageKey = (h160: string) => '0x' + 'f'.repeat(96) + h160.slice(2)

type SnapRow = { address: string; kind: string; code_hash: string; code_size: number; destroyed: number; clone_of?: string }

function fakeClient(prevSnapshot: SnapRow[]) {
  const inserts: { table: string; values: Record<string, unknown>[] }[] = []
  const client = {
    inserts,
    query: async ({ query }: { query: string }) => ({
      json: async () => {
        if (query.includes('evm_contract_code_snapshot')) {
          // The loader's own snapshot read filters to contracts; the refresher
          // reads every kind to know which addresses are already snapshotted.
          if (query.includes("kind = 'contract'")) return prevSnapshot.filter(r => r.kind === 'contract')
          return prevSnapshot
        }
        return []
      },
    }),
    insert: async ({ table, values }: { table: string; values: Record<string, unknown>[] }) => { inserts.push({ table, values }) },
  }
  return client as unknown as ClickHouseClient & { inserts: typeof inserts }
}

const snapshotRows = (client: { inserts: { table: string; values: Record<string, unknown>[] }[] }) =>
  client.inserts.filter(i => i.table === 'price_data.evm_contract_code_snapshot').flatMap(i => i.values)

beforeEach(() => {
  allKeys.mockReset()
  storageBatch.mockReset()
  readsAt.length = 0
})

describe('refreshContractCode', () => {
  it('keeps the previous snapshot when enumeration throws (truncation) or returns empty', async () => {
    const client = fakeClient([{ address: HOLLAR, kind: 'contract', code_hash: '0xaa', code_size: 3, destroyed: 0 }])
    initContractRegistryService(client)
    allKeys.mockRejectedValueOnce(new Error('state_getKeysPaged failed'))
    await refreshContractCode()
    expect(snapshotRows(client)).toHaveLength(0)

    allKeys.mockResolvedValueOnce([])
    await refreshContractCode()
    expect(snapshotRows(client)).toHaveLength(0)
  })

  it('classifies and hashes newly enumerated addresses, planted 0x00 never becoming a contract', async () => {
    const client = fakeClient([])
    initContractRegistryService(client)
    allKeys.mockResolvedValueOnce([storageKey(HOLLAR), storageKey(ASSET_PRECOMPILE), storageKey(PLANTED)])
    storageBatch.mockResolvedValueOnce(['0x0c600080', '0x0400', '0x0400'])
    await refreshContractCode()
    const rows = snapshotRows(client)
    expect(rows).toHaveLength(3)
    const byAddr = new Map(rows.map(r => [r.address, r]))
    expect(byAddr.get(HOLLAR)).toMatchObject({
      kind: 'contract', code_size: 3, code_hash: keccakAsHex(new Uint8Array([0x60, 0x00, 0x80])), destroyed: 0,
    })
    expect(byAddr.get(ASSET_PRECOMPILE)).toMatchObject({ kind: 'asset-erc20', code_size: 1 })
    expect(byAddr.get(PLANTED)).toMatchObject({ kind: 'planted-unknown', code_size: 1 })
  })

  it('reads the enumeration and every code value at one pinned block and stamps each row with it', async () => {
    const client = fakeClient([{ address: ATOKEN, kind: 'contract', code_hash: '0xbb', code_size: 9, destroyed: 0 }])
    initContractRegistryService(client)
    allKeys.mockResolvedValueOnce([storageKey(HOLLAR)])
    storageBatch.mockResolvedValueOnce(['0x0c600080'])
    await refreshContractCode()
    // The enumeration, the new code value and the ERC-1967 slots: all at the pin.
    expect(readsAt).toEqual([PIN.blockHash, PIN.blockHash, PIN.blockHash])
    const rows = snapshotRows(client)
    expect(rows).toHaveLength(2) // HOLLAR new, ATOKEN tombstoned
    for (const r of rows) expect(r.snapshot_block).toBe(PIN.block)
  })

  it('stores the ERC-1967 implementation and beacon slots of every contract', async () => {
    const impl = '0xfddb5acb121a6abab4919cfc1672250697163bed'
    const client = fakeClient([{ address: ATOKEN, kind: 'contract', code_hash: '0xbb', code_size: 9, destroyed: 0 }])
    initContractRegistryService(client)
    allKeys.mockResolvedValueOnce([storageKey(ATOKEN)])
    // ATOKEN is already snapshotted, so the only storage read is its two slots.
    storageBatch.mockResolvedValueOnce(['0x' + '0'.repeat(24) + impl.slice(2), null])
    await refreshContractCode()
    expect(snapshotRows(client)[0]).toMatchObject({ address: ATOKEN, implementation: impl, beacon: '' })
  })

  it('writes no row for a contract whose slot read went unanswered, keeping its previous links', async () => {
    const client = fakeClient([
      { address: ATOKEN, kind: 'contract', code_hash: '0xbb', code_size: 9, destroyed: 0 },
      { address: HOLLAR, kind: 'contract', code_hash: '0xaa', code_size: 3, destroyed: 0 },
    ])
    initContractRegistryService(client)
    allKeys.mockResolvedValueOnce([storageKey(ATOKEN), storageKey(HOLLAR)])
    // ATOKEN's implementation slot is unanswered; HOLLAR's slots are genuinely empty.
    storageBatch.mockResolvedValueOnce([undefined, null, null, null])
    await refreshContractCode()
    const rows = snapshotRows(client)
    expect(rows.map(r => r.address)).toEqual([HOLLAR])
    expect(rows[0]).toMatchObject({ implementation: '', beacon: '' })
  })

  it('does not refetch code for addresses already snapshotted, and skips new ones whose read failed', async () => {
    const client = fakeClient([{ address: HOLLAR, kind: 'contract', code_hash: '0xaa', code_size: 3, destroyed: 0 }])
    initContractRegistryService(client)
    allKeys.mockResolvedValueOnce([storageKey(HOLLAR), storageKey(ATOKEN)])
    storageBatch.mockImplementationOnce(async keys => {
      // Only the new address is fetched; its read fails this pass.
      expect(keys).toEqual([storageKey(ATOKEN)])
      return [null]
    })
    await refreshContractCode()
    const rows = snapshotRows(client)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ address: HOLLAR, kind: 'contract', code_hash: '0xaa', code_size: 3, destroyed: 0 })
  })

  it('flags addresses absent from a fully successful enumeration as destroyed, preserving code identity', async () => {
    const client = fakeClient([
      { address: HOLLAR, kind: 'contract', code_hash: '0xaa', code_size: 3, destroyed: 0 },
      { address: ATOKEN, kind: 'contract', code_hash: '0xbb', code_size: 9, destroyed: 0 },
    ])
    initContractRegistryService(client)
    allKeys.mockResolvedValueOnce([storageKey(HOLLAR)])
    storageBatch.mockResolvedValue([])
    await refreshContractCode()
    const rows = snapshotRows(client)
    const gone = rows.find(r => r.address === ATOKEN)
    expect(gone).toMatchObject({ kind: 'contract', code_hash: '0xbb', code_size: 9, destroyed: 1 })
  })

  it('flips a destroyed address back with a fresh code hash on redeploy', async () => {
    const client = fakeClient([{ address: ATOKEN, kind: 'contract', code_hash: '0xbb', code_size: 9, destroyed: 1 }])
    initContractRegistryService(client)
    allKeys.mockResolvedValueOnce([storageKey(ATOKEN)])
    storageBatch.mockResolvedValueOnce(['0x0c600080'])
    await refreshContractCode()
    const rows = snapshotRows(client)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      address: ATOKEN, kind: 'contract', code_size: 3,
      code_hash: keccakAsHex(new Uint8Array([0x60, 0x00, 0x80])), destroyed: 0,
    })
  })
})

// An EIP-1167 clone's AccountCodes value: SCALE compact length 45 (0xb4), then the stub.
const CLONE = '0x' + 'c1'.repeat(20)
const IMPL = '0xfddb5acb121a6abab4919cfc1672250697163bed'
const cloneCode = '0xb4' + '363d3d373d3d3d363d73' + IMPL.slice(2) + '5af43d82803e903d91602b57fd5bf3'

describe('discoverContracts', () => {
  it('writes only addresses new to the snapshot — code, their slots and clone link — and never tombstones', async () => {
    const client = fakeClient([
      { address: HOLLAR, kind: 'contract', code_hash: '0xaa', code_size: 3, destroyed: 0 },
      { address: ATOKEN, kind: 'contract', code_hash: '0xbb', code_size: 9, destroyed: 0 },
    ])
    initContractRegistryService(client)
    // ATOKEN is missing from this enumeration: only a full pass may call it destroyed.
    allKeys.mockResolvedValueOnce([storageKey(HOLLAR), storageKey(CLONE)])
    storageBatch.mockImplementationOnce(async keys => { expect(keys).toEqual([storageKey(CLONE)]); return [cloneCode] })
    storageBatch.mockImplementationOnce(async keys => { expect(keys).toHaveLength(2); return [null, null] }) // CLONE's slots only
    await discoverContracts()
    const rows = snapshotRows(client)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ address: CLONE, kind: 'contract', code_size: 45, clone_of: IMPL, implementation: '', beacon: '', destroyed: 0, snapshot_block: PIN.block })
  })

  it('reads nothing past the enumeration and writes nothing when no address is new', async () => {
    const client = fakeClient([{ address: HOLLAR, kind: 'contract', code_hash: '0xaa', code_size: 3, destroyed: 0 }])
    initContractRegistryService(client)
    allKeys.mockResolvedValueOnce([storageKey(HOLLAR)])
    await discoverContracts()
    expect(storageBatch).not.toHaveBeenCalled()
    expect(snapshotRows(client)).toEqual([])
  })
})

describe('refreshContractCode clone links', () => {
  it('reads the code of a clone-sized contract snapshotted before its link was read, keeping its stored identity', async () => {
    const client = fakeClient([{ address: CLONE, kind: 'contract', code_hash: '0xcc', code_size: 45, destroyed: 0 }])
    initContractRegistryService(client)
    allKeys.mockResolvedValueOnce([storageKey(CLONE)])
    storageBatch.mockResolvedValueOnce([cloneCode])   // its code
    storageBatch.mockResolvedValueOnce([null, null])  // its ERC-1967 slots
    await refreshContractCode()
    expect(snapshotRows(client)[0]).toMatchObject({ address: CLONE, code_hash: '0xcc', code_size: 45, clone_of: IMPL })
  })

  it('carries a stored clone link without reading the code again', async () => {
    const client = fakeClient([{ address: CLONE, kind: 'contract', code_hash: '0xcc', code_size: 45, destroyed: 0, clone_of: IMPL }])
    initContractRegistryService(client)
    allKeys.mockResolvedValueOnce([storageKey(CLONE)])
    storageBatch.mockImplementationOnce(async keys => { expect(keys).toHaveLength(2); return [null, null] }) // slots only
    await refreshContractCode()
    expect(snapshotRows(client)[0]).toMatchObject({ address: CLONE, clone_of: IMPL })
  })
})

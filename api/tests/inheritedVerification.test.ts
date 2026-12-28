import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'
import { resetCacheForTests } from '../src/services/cache.ts'

// A contract nobody submitted a source for is verified all the same when its code is a
// verified contract's: a minimal proxy of one, or a deployment of the same bytes.
const IMPL = '0x' + '11'.repeat(20), CLONE = '0x' + '22'.repeat(20), TWIN = '0x' + '33'.repeat(20)
const OTHER = '0x' + '44'.repeat(20), UPGRADEABLE = '0x' + '55'.repeat(20), IMPORTED = '0x' + '66'.repeat(20), IMPORT_TWIN = '0x' + '77'.repeat(20)
const code = new Map([[IMPL, '0xaa'], [CLONE, '0xcc'], [TWIN, '0xaa'], [OTHER, '0xdd'], [UPGRADEABLE, '0xee'], [IMPORTED, '0xff'], [IMPORT_TWIN, '0xff']])
const proxies = new Map([[CLONE, { kind: 'eip1167', implementation: IMPL }], [UPGRADEABLE, { kind: 'erc1967', implementation: IMPL }]])
vi.mock('../src/services/contractRegistryService.ts', async original => ({
  ...await original<object>(),
  contractByH160: (a: string) => code.has(a) ? { address: a, codeHash: code.get(a) } : null,
  proxyOf: (a: string) => proxies.get(a) ?? null,
}))
const { allVerifiedContracts, getContractAbiPayload, getContractSourcesPayload, getVerifiedContract, initContractVerificationService, loadVerifiedContracts, verificationDisplay, verifiedCodeIndex, verifiedContractInfo } =
  await import('../src/services/contractVerificationService.ts')

const abiRow = (address: string, extra = {}) => ({ address, contract_name: 'Position', compiler_version: 'v0.8.22', match_type: 'PARTIAL', creation_match_type: 'FULL', source: 'verified', code_hash: code.get(address), verified_at: '2026-11-27 20:50:36', abi_present: 1, ...extra })
let asked: string[] = []
const client = {
  query: async ({ query, query_params }: { query: string; query_params?: { address: string } }) => ({
    json: async () => {
      if (query_params) asked.push(query_params.address)
      if (query.includes('GROUP BY address')) return [{ address: IMPL, c: 2 }]
      if (query.includes('abi_json, contract_name')) return [{ abi_json: '[{"type":"function","name":"withdraw"}]', contract_name: 'Position', source: 'verified' }]
      if (query.includes('path, content')) return [{ path: 'Position.sol', content: 'contract Position {}', evm_version: 'paris', optimizer_enabled: 1, optimizer_runs: 200, constructor_arguments: '0xabcd', compiler_settings: '' }]
      return [abiRow(IMPL), abiRow(IMPORTED, { source: 'import:blockscout' })]
    },
  }),
} as unknown as ClickHouseClient

beforeEach(async () => {
  asked = []
  code.set(IMPL, '0xaa')
  resetCacheForTests()
  initContractVerificationService(client)
  await loadVerifiedContracts()
})

describe('a verification a contract inherits', () => {
  it('covers a minimal proxy of a verified contract', () => {
    expect(verifiedContractInfo(CLONE)).toMatchObject({ address: CLONE, name: 'Position', matchType: 'PARTIAL', creationMatchType: '', codeHash: '0xcc', inheritedFrom: { address: IMPL, kind: 'clone' } })
    expect(verificationDisplay(verifiedContractInfo(CLONE), '0xcc')).toMatchObject({ status: 'verified', supersededBytecode: false, inheritedFrom: { address: IMPL, kind: 'clone' } })
  })

  it('covers a contract of the same code', () => {
    expect(verifiedContractInfo(TWIN)?.inheritedFrom).toEqual({ address: IMPL, kind: 'same-code' })
  })

  it('covers a proxy of a contract of the same code', () => {
    proxies.set(OTHER, { kind: 'eip1167', implementation: TWIN })
    expect(verifiedContractInfo(OTHER)?.inheritedFrom).toEqual({ address: TWIN, kind: 'clone' })
    proxies.delete(OTHER)
  })

  it('covers nothing else', () => {
    expect(verifiedContractInfo(OTHER)).toBeNull()
    // An upgradeable proxy's code is its own; what it points at can change.
    expect(verifiedContractInfo(UPGRADEABLE)).toBeNull()
    // An imported ABI was never compared with the bytecode here.
    expect(verifiedContractInfo(IMPORT_TWIN)).toBeNull()
    expect(verifiedContractInfo(IMPL)?.inheritedFrom).toBeUndefined()
  })

  it('ends when the contract behind a proxy no longer runs the verified code', () => {
    code.set(IMPL, '0xb0')
    expect(verifiedContractInfo(CLONE)).toBeNull()
  })

  it('serves the source and interface filed for the verified contract, without its constructor arguments', async () => {
    expect((await getContractAbiPayload(CLONE))?.address).toBe(CLONE)
    const sources = await getContractSourcesPayload(TWIN)
    expect(sources?.files).toHaveLength(1)
    expect(sources?.compiler.constructorArguments).toBe('')
    expect((await getContractSourcesPayload(IMPL))?.compiler.constructorArguments).toBe('0xabcd')
    expect(new Set(asked)).toEqual(new Set([IMPL]))
  })

  it('leaves a contract open to a verification of its own', async () => {
    expect(await getVerifiedContract(CLONE)).toBeNull()
    expect(allVerifiedContracts().has(CLONE)).toBe(false)
  })

  it('takes a full match before a partial one, whatever the order', () => {
    const info = (address: string, matchType: 'FULL' | 'PARTIAL', verifiedAt: string) => ({ ...verifiedContractInfo(IMPL)!, address, matchType, verifiedAt })
    const rows = [info(OTHER, 'PARTIAL', '2026-01-01'), info(TWIN, 'FULL', '2026-03-01'), info(CLONE, 'FULL', '2026-02-01')]
    expect(verifiedCodeIndex(rows).get('0xaa')?.address).toBe(CLONE)
    expect(verifiedCodeIndex(rows.reverse()).get('0xaa')?.address).toBe(CLONE)
  })
})

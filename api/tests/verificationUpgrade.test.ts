import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  verifyStandardJson: vi.fn(),
  fetchDeployedBytecode: vi.fn(),
  resolveCreationTransaction: vi.fn(),
}))
vi.mock('../src/services/verifierClient.ts', () => mocks)

const { initContractVerificationService, loadVerifiedContracts, submitVerification, getJob } = await import('../src/services/contractVerificationService.ts')

const ADDRESS = '0x' + 'ab'.repeat(20)
const CREATION_TX = '0x' + '11'.repeat(32)

// The stored record the service loads from `contract_abis`; null means none.
let stored: { match_type: string; creation_match_type: string; source: string } | null = null

const fakeClient = {
  insert: vi.fn(async (_args: { table: string; values: unknown[] }) => undefined),
  query: vi.fn(async ({ query }: { query: string }) => ({
    json: async () => {
      if (stored && query.includes('FROM price_data.contract_abis')) {
        return [{ address: ADDRESS, contract_name: 'Position', compiler_version: '0.8.24+commit.e11b9ed9', code_hash: '', verified_at: '2026-11-27 21:00:00', abi_present: 1, ...stored }]
      }
      return []
    },
  })),
}

const input = (creationTransactionHash?: string) => ({
  address: ADDRESS,
  chainId: '222222',
  compilerVersion: '0.8.24+commit.e11b9ed9',
  contractIdentifier: 'src/Position.sol:Position',
  stdJsonInput: { language: 'Solidity', sources: { 'src/Position.sol': { content: 'contract Position {}' } } },
  creationTransactionHash,
})

const matched = (matchType: 'FULL' | 'PARTIAL') => ({
  ok: true,
  matchType,
  contractName: 'Position',
  abi: '[]',
  compilerVersion: '0.8.24+commit.e11b9ed9',
  compilerSettings: '{}',
  constructorArguments: '',
  sourceFiles: { 'src/Position.sol': 'contract Position {}' },
})

const abiInserts = () => fakeClient.insert.mock.calls.filter(([args]) => args.table === 'price_data.contract_abis')

async function seed(record: typeof stored) {
  stored = record
  await loadVerifiedContracts()
}

// A job turns verified before its records are written, so record checks wait for the insert.
async function settled(verificationId: string) {
  await vi.waitFor(async () => expect((await getJob(verificationId))?.status).not.toBe('pending'))
  return (await getJob(verificationId))!
}

describe('resubmitting an already verified contract', () => {
  beforeEach(() => {
    initContractVerificationService(fakeClient as never)
    fakeClient.insert.mockClear()
    mocks.verifyStandardJson.mockReset()
    mocks.fetchDeployedBytecode.mockReset().mockResolvedValue('0x6080')
    mocks.resolveCreationTransaction.mockReset().mockResolvedValue({ ok: true, creation: { txHash: CREATION_TX, initCode: '0x6000' } })
  })

  it('refuses an exact match before anything reaches the verifier', async () => {
    await seed({ match_type: 'FULL', creation_match_type: '', source: 'verified' })
    await expect(submitVerification(input())).resolves.toMatchObject({ ok: false, code: 'already_verified' })
    expect(mocks.verifyStandardJson).not.toHaveBeenCalled()
  })

  it('counts a creation exact match as exact and refuses that too', async () => {
    await seed({ match_type: 'PARTIAL', creation_match_type: 'FULL', source: 'verified' })
    await expect(submitVerification(input())).resolves.toMatchObject({ ok: false, code: 'already_verified' })
  })

  it('upgrades a partial match when the resubmission matches exactly', async () => {
    await seed({ match_type: 'PARTIAL', creation_match_type: '', source: 'verified' })
    mocks.verifyStandardJson.mockResolvedValue(matched('FULL'))
    const outcome = await submitVerification(input())
    expect(outcome.ok).toBe(true)
    const job = await settled((outcome as { verificationId: string }).verificationId)
    expect(job).toMatchObject({ status: 'verified', matchType: 'FULL' })
    await vi.waitFor(() => expect(abiInserts()).toHaveLength(1))
    expect(abiInserts()[0][0].values[0]).toMatchObject({ address: ADDRESS, match_type: 'FULL', source: 'verified' })
  })

  it('upgrades a partial match on an exact creation match alone', async () => {
    await seed({ match_type: 'PARTIAL', creation_match_type: '', source: 'verified' })
    mocks.verifyStandardJson.mockResolvedValueOnce(matched('PARTIAL')).mockResolvedValueOnce(matched('FULL'))
    const outcome = await submitVerification(input(CREATION_TX))
    const job = await settled((outcome as { verificationId: string }).verificationId)
    expect(job).toMatchObject({ status: 'verified', matchType: 'PARTIAL', creationMatchType: 'FULL' })
    await vi.waitFor(() => expect(abiInserts()).toHaveLength(1))
  })

  it('keeps the partial record when the resubmission is partial again', async () => {
    await seed({ match_type: 'PARTIAL', creation_match_type: '', source: 'verified' })
    mocks.verifyStandardJson.mockResolvedValue(matched('PARTIAL'))
    const outcome = await submitVerification(input())
    const job = await settled((outcome as { verificationId: string }).verificationId)
    expect(job).toMatchObject({ status: 'failed', errorCode: 'already_verified' })
    expect(abiInserts()).toHaveLength(0)
  })

  it('keeps the record when a job ahead in the queue upgraded it first', async () => {
    await seed({ match_type: 'PARTIAL', creation_match_type: '', source: 'verified' })
    let release!: () => void
    mocks.verifyStandardJson.mockImplementation(() => new Promise(resolve => { release = () => resolve(matched('FULL')) }))
    const outcome = await submitVerification(input())
    await vi.waitFor(() => expect(mocks.verifyStandardJson).toHaveBeenCalled())
    await seed({ match_type: 'FULL', creation_match_type: '', source: 'verified' })
    release()
    const job = await settled((outcome as { verificationId: string }).verificationId)
    expect(job).toMatchObject({ status: 'failed', errorCode: 'already_verified' })
    expect(abiInserts()).toHaveLength(0)
  })

  it('still lets a real verification replace an imported record', async () => {
    await seed({ match_type: 'FULL', creation_match_type: '', source: 'import:blockscout' })
    mocks.verifyStandardJson.mockResolvedValue(matched('PARTIAL'))
    const outcome = await submitVerification(input())
    const job = await settled((outcome as { verificationId: string }).verificationId)
    expect(job).toMatchObject({ status: 'verified', matchType: 'PARTIAL' })
    await vi.waitFor(() => expect(abiInserts()).toHaveLength(1))
  })
})

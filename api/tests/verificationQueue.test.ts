import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createSerialQueue } from '../src/services/verifierQueue.ts'

const mocks = vi.hoisted(() => ({
  verifyStandardJson: vi.fn(),
  fetchDeployedBytecode: vi.fn(),
  resolveCreationTransaction: vi.fn(),
}))
vi.mock('../src/services/verifierClient.ts', () => mocks)

const { initContractVerificationService, submitVerification, MAX_WAITING_VERIFICATIONS } = await import('../src/services/contractVerificationService.ts')

const fakeClient = {
  insert: vi.fn(async () => undefined),
  query: vi.fn(async () => ({ json: async () => [] })),
}

const address = (i: number) => `0x${i.toString(16).padStart(40, '0')}`
const input = (i: number, creationTransactionHash?: string) => ({
  address: address(i),
  chainId: '222222',
  compilerVersion: '0.8.10+commit.fc410830',
  contractIdentifier: 'src/A.sol:A',
  stdJsonInput: { language: 'Solidity', sources: { 'src/A.sol': { content: 'contract A {}' } } },
  creationTransactionHash,
})
const flush = () => new Promise(resolve => setTimeout(resolve, 0))

describe('createSerialQueue', () => {
  it('runs one task at a time in order, refuses beyond the wait list, and survives a failed task', async () => {
    const queue = createSerialQueue(1)
    const order: string[] = []
    let releaseA!: () => void
    const a = queue.tryRun(() => new Promise<void>(resolve => { order.push('a start'); releaseA = () => { order.push('a end'); resolve() } }))
    const b = queue.tryRun(async () => { order.push('b'); throw new Error('b failed') })
    expect(queue.full).toBe(true)
    expect(queue.tryRun(async () => 'c')).toBeNull()
    await flush()
    expect(order).toEqual(['a start'])
    releaseA()
    await a
    await expect(b).rejects.toThrow('b failed')
    expect(order).toEqual(['a start', 'a end', 'b'])
    expect(queue.size).toBe(0)
    await expect(queue.tryRun(async () => 'd')).resolves.toBe('d')
  })
})

describe('submitVerification against the verifier queue', () => {
  beforeEach(() => {
    initContractVerificationService(fakeClient as never)
    mocks.verifyStandardJson.mockReset()
    mocks.fetchDeployedBytecode.mockReset().mockResolvedValue('0x6080')
    mocks.resolveCreationTransaction.mockReset().mockResolvedValue({ ok: true, creation: { txHash: '0x' + '11'.repeat(32), initCode: '0x6000' } })
  })

  it('compiles the runtime and the creation comparison one after the other, never side by side', async () => {
    let inFlight = 0
    let maxInFlight = 0
    mocks.verifyStandardJson.mockImplementation(async () => {
      maxInFlight = Math.max(maxInFlight, ++inFlight)
      await flush()
      inFlight--
      return { ok: false, code: 'no_match', message: 'mismatch' }
    })
    const first = await submitVerification(input(1, '0x' + '11'.repeat(32)))
    const second = await submitVerification(input(2, '0x' + '11'.repeat(32)))
    expect(first.ok && second.ok).toBe(true)
    await vi.waitFor(() => expect(mocks.verifyStandardJson).toHaveBeenCalledTimes(2))
    await flush()
    expect(maxInFlight).toBe(1)
    // A runtime mismatch fails the job, so no creation compile follows it.
    expect(mocks.verifyStandardJson.mock.calls.every(([call]) => call.bytecodeType === undefined)).toBe(true)
  })

  it('refuses a submit as busy once one job runs and the wait list is full', async () => {
    const releases: Array<() => void> = []
    mocks.verifyStandardJson.mockImplementation(() => new Promise(resolve => {
      releases.push(() => resolve({ ok: false, code: 'no_match', message: 'mismatch' }))
    }))
    const accepted = []
    for (let i = 0; i <= MAX_WAITING_VERIFICATIONS; i++) accepted.push(await submitVerification(input(100 + i)))
    expect(accepted.every(o => o.ok)).toBe(true)
    const refused = await submitVerification(input(999))
    expect(refused).toMatchObject({ ok: false, code: 'verifier_busy' })
    // Only the running job is in the verifier.
    await vi.waitFor(() => expect(releases).toHaveLength(1))
    while (releases.length) {
      releases.shift()!()
      await flush()
      await flush()
    }
    await expect(submitVerification(input(1000))).resolves.toMatchObject({ ok: true })
  })
})

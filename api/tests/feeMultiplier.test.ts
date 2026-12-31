import { describe, expect, it } from 'vitest'
import { readFeeMultiplier } from '../src/services/feeMultiplier.ts'
import type { RpcFn } from '../src/services/pinnedBlock.ts'

const HASH = '0x' + 'ab'.repeat(32)
/** A FixedU128 as the node stores it: 16 little-endian bytes. */
const fixed = (value: bigint): string =>
  '0x' + (value.toString(16).padStart(32, '0').match(/../g) ?? []).reverse().join('')
const node = (stored: string | null, head: string | null = HASH) => {
  const calls: { method: string; params: unknown[] }[] = []
  const fn = (async (method: string, params: unknown[]) => {
    calls.push({ method, params })
    return method === 'chain_getFinalizedHead' ? head : stored
  }) as RpcFn
  return { fn, calls }
}

describe('the network fee multiplier', () => {
  it('reads TransactionPayment.NextFeeMultiplier at the finalized head', async () => {
    const { fn, calls } = node(fixed(1_000_000_000_000_000n))
    expect(await readFeeMultiplier(fn)).toBe(0.001)
    expect(calls[1]).toEqual({
      method: 'state_getStorage',
      params: ['0x3f1467a096bcd71a5b6a0c8155e208103f2edf3bdf381debe331ab7446addfdc', HASH],
    })
    expect(await readFeeMultiplier(node(fixed(320n * 10n ** 18n)).fn)).toBe(320)
  })

  it('answers null for a node that has no head, no value or a malformed one', async () => {
    expect(await readFeeMultiplier(node(fixed(1n), null).fn)).toBeNull()
    expect(await readFeeMultiplier(node(null).fn)).toBeNull()
    expect(await readFeeMultiplier(node('0x00').fn)).toBeNull()
  })

  it('does not wait for a node that never answers', async () => {
    expect(await readFeeMultiplier((() => new Promise(() => {})) as RpcFn, 10)).toBeNull()
  })
})

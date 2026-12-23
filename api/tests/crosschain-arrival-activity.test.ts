import { beforeEach, describe, expect, it, vi } from 'vitest'

const at = vi.hoisted(() => ({ head: 0, blocks: new Map<number, string>() }))
vi.mock('../src/services/explorerService.ts', async original => ({
  ...await original<object>(),
  indexedRawHead: async () => at.head,
  getBlockActivity: async (block: number) => at.blocks.has(block) ? [{ type: 'xcm', blockHeight: block, eventIndex: 1, messageId: at.blocks.get(block) }] : [],
}))
const { activityOf } = await import('../src/services/crosschainFlights.ts')
type Journey = Parameters<typeof activityOf>[0]

const id = '0x' + 'ab'.repeat(32)
const arrival = (height: number) => ({ id, protocol: 'xcm', origin: 'polkadot:1000', dest: 'polkadot:2034', sent: { atMs: 0, height: 5 }, received: { height } }) as unknown as Journey

const table = (...held: [string, number][]) => async () => new Map(held)

describe('the activity a delivered transfer became', () => {
  beforeEach(() => { at.head = 100; at.blocks = new Map() })

  it('is found in the block the reader saw it in, before the arrivals table holds it', async () => {
    at.blocks.set(100, id)
    expect(await activityOf(arrival(100), table())).toMatchObject({ blockHeight: 100, eventIndex: 1 })
  })
  it('waits for a block our index does not hold yet', async () => {
    at.blocks.set(101, id)
    expect(await activityOf(arrival(101), table())).toBeNull()
  })
  it('follows the arrivals table when the reader\'s block does not hold the message', async () => {
    at.blocks.set(98, id).set(99, '0x' + 'cd'.repeat(32))
    expect(await activityOf(arrival(99), table([id, 98]))).toMatchObject({ blockHeight: 98 })
  })
})

import { describe, expect, it } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'
import { polkadotAddress } from '../src/services/omniwatchIdentity.ts'

// The suffix index derives an SS58 address per known account (~117k): done in one
// synchronous loop it holds the event loop for seconds, stalling every request in
// flight. The build must yield, and still index every account.

const hex = (i: number) => `0x${(i + 1).toString(16).padStart(64, '0')}`

describe('account suffix index', () => {
  it('yields to the event loop while it builds, and indexes every account', async () => {
    const ids = Array.from({ length: 5_000 }, (_, i) => hex(i))
    const client = {
      query: async () => ({ json: async () => ids.map(account_id => ({ account_id })), text: async () => '' }),
      insert: async () => {}, command: async () => {}, close: async () => {},
    } as unknown as ClickHouseClient
    const { initExplorerService, loadAccountSuffixIndex, accountsBySuffix } = await import('../src/services/explorerService.ts')
    initExplorerService(client)
    let ticked = false
    const load = loadAccountSuffixIndex()
    setImmediate(() => { ticked = true })
    // Resolve the query's microtasks, then see whether the build let the tick run.
    let tickedBeforeDone = false
    await Promise.race([load.then(() => { tickedBeforeDone = ticked }), new Promise(r => setTimeout(r, 5_000))])
    expect(tickedBeforeDone).toBe(true)
    const probe = ids[1234]
    expect(accountsBySuffix(polkadotAddress(probe).slice(-3))).toContain(probe)
  })
})

import { expect, it, vi } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'

const ADDRESS = `0x${'ab'.repeat(20)}`
vi.mock('../src/services/contractRegistryService.ts', async original => ({
  ...await original<typeof import('../src/services/contractRegistryService.ts')>(),
  allContracts: () => [{ address: ADDRESS, creation: { method: 'create' }, observedNames: [] }],
}))

// /contracts has no full-portfolio series, so its rows' sparkline is the wallet-only one:
// the directory asks for that series only where the full one is missing, and this pass
// must keep asking for it on every row.
it('gives a contract holding something its wallet-only sparkline', async () => {
  const { getContracts, initExplorerService, SPARK_WEEKS, startContractMetricsRefresh, stopExplorerBackgroundTasks } = await import('../src/services/explorerService.ts')
  const { initErc20WalletService } = await import('../src/services/erc20WalletService.ts')
  const account = `0x45544800${ADDRESS.slice(2)}0000000000000000`
  const answer = (query: string): unknown[] => {
    if (query.includes('AS usd') && query.includes('erc20_wallet_balances')) return [{ account_id: account, usd: 5 }]
    if (query.includes('account_balance_weekly')) return [{ row: 0, asset_id: '5', b: -1, bal: '30000000000' }]
    if (query.includes("dateDiff('week'") && query.includes('AS close')) return [{ asset_id: '5', b: 0, close: 2 }]
    return []
  }
  const client = {
    query: async ({ query }: { query: string }) => ({ json: async () => answer(query), text: async () => '' }),
    insert: async () => {}, command: async () => {}, close: async () => {},
  } as unknown as ClickHouseClient
  initExplorerService(client)
  initErc20WalletService(client)
  startContractMetricsRefresh()
  await vi.waitFor(() => expect(getContracts(0, 10, 'value').contracts[0]?.sparkline).toHaveLength(SPARK_WEEKS))
  stopExplorerBackgroundTasks()
})

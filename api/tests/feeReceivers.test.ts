import { describe, expect, it } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'
import { feeReceiversFingerprintSql, isSetFeeReceiverSql, loadFeeReceiverPeriods, setFeeReceivers } from '../src/services/feeReceivers.ts'
import { TREASURY_ACCOUNT, buildRevenueEventRowsSql } from '../src/services/revenueStreams.ts'

const A = '0x' + 'aa'.repeat(32), B = '0x' + 'bb'.repeat(32)

describe('fee receivers', () => {
  const periods = [
    { stream: 'Transaction', receiver: A, fromBlock: 100, toBlock: 200 },
    { stream: 'Transaction', receiver: B, fromBlock: 200, toBlock: 4_294_967_295 },
    { stream: 'IceMatched', receiver: B, fromBlock: 150, toBlock: 160 },
  ]

  it('names the receiver of a block, both of them in the block of a change', () => {
    expect([...setFeeReceivers(periods, 'Transaction', 99)]).toEqual([])
    expect([...setFeeReceivers(periods, 'Transaction', 100)]).toEqual([A])
    expect([...setFeeReceivers(periods, 'Transaction', 200)]).toEqual([A, B])
    expect([...setFeeReceivers(periods, 'Transaction', 201)]).toEqual([B])
    expect([...setFeeReceivers(periods, 'IceMatched', 161)]).toEqual([])
  })

  it('reads the periods from the change table', async () => {
    const client = { query: async () => ({ json: async () => [{ stream: 'Transaction', receiver: A, from_block: 100, to_block: 200 }] }) } as unknown as ClickHouseClient
    expect(await loadFeeReceiverPeriods(client)).toEqual([periods[0]])
  })

  it('matches a row by its own block', () => {
    expect(isSetFeeReceiverSql('Transaction', 'who').replace(/\s+/g, ' ')).toContain('p.1 = who AND block_height BETWEEN p.2 AND p.3')
    expect(feeReceiversFingerprintSql('lo', 'hi')).toContain('p.1 <= hi AND p.2 >= lo')
  })

  it('counts network fees paid to the treasury or the set receiver, and XCM fees to the treasury alone', () => {
    const network = buildRevenueEventRowsSql('network_fee')
    expect(network).toContain(`(JSONExtractString(args_json, 'who') = '${TREASURY_ACCOUNT}' OR ${isSetFeeReceiverSql('Transaction', "JSONExtractString(args_json, 'who')")})`)
    expect(network).toContain('FROM gas_deposits WHERE to_treasury')
    expect(buildRevenueEventRowsSql('xcm_execution_fee')).not.toContain('fee_receiver_changes')
  })
})

import { beforeEach, describe, expect, it } from 'vitest'
import { getRecentActivity, initExplorerService, xcmTokenSendKeysSql } from '../src/services/explorerService.ts'
import { resetCacheForTests } from '../src/services/cache.ts'
import type { ClickHouseClient } from '../src/db/client.ts'

const SENDER = `0x${'0a'.repeat(32)}`
const TO_MOONBEAM = { parents: 1, interior: { __kind: 'X1', value: [{ __kind: 'Parachain', value: 2004 }] } }
const AMOUNT = '1000000000000000000'
const payload = JSON.stringify({ sender: SENDER, assets: [{ fun: { __kind: 'Fungible', value: AMOUNT } }], dest: TO_MOONBEAM })
const transact = JSON.stringify({
  origin: { interior: { __kind: 'X1', value: [{ __kind: 'AccountId32', id: SENDER }] } },
  destination: TO_MOONBEAM, message: [{ __kind: 'Transact' }],
})
const at = { ts: '2026-03-06 07:30:12', extrinsic_index: 4 }

// A remote call and the send that funded it, at the two sides of a page's end.
describe('a page of outbound sends that ends inside an extrinsic', () => {
  const pages: string[] = []
  const client = {
    query: async ({ query, query_params }: { query: string; query_params?: { limit?: number; blocks?: number[] } }) => {
      const rows = (() => {
        if (query.includes('name, args_json') && query.includes('raw_xcm_activity') && query.includes('LIMIT {limit:UInt32}')) {
          if (/WHERE block_height = 100 AND extrinsic_index = 4 AND event_index < 92/.test(query)) return [{ ...at, block_height: 100, event_index: 80, name: 'XTokens.TransferredAssets', args_json: payload }]
          pages.push(query)
          if (pages.length > 1) return []
          return Array.from({ length: query_params!.limit! }, (_, i, last = query_params!.limit! - 1) => i < last
            ? { ...at, block_height: 10_000 - i, event_index: 1, name: 'PolkadotXcm.Sent', args_json: '{}' }
            : { ...at, block_height: 100, event_index: 92, name: 'PolkadotXcm.Sent', args_json: transact })
        }
        if (query_params?.blocks?.includes(100) && query.includes("event_name='Currencies.Withdrawn'")) return [{ block_height: 100, extrinsic_index: 4, cid: 16, amount: AMOUNT }]
        return []
      })()
      return { json: async () => rows }
    },
  } as unknown as ClickHouseClient

  beforeEach(() => { resetCacheForTests(); pages.length = 0; initExplorerService(client) })

  it('still says the send paid for the remote call beside it, and goes on below both', async () => {
    const rows = await getRecentActivity(25, undefined, undefined, 0, 'xcm', {}, undefined, { revenue: false, finalizedOnly: true })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ blockHeight: 100, eventIndex: 80, amount: AMOUNT, xcmFees: [{ kind: 'delivery', amount: AMOUNT }] })
    expect(pages).toHaveLength(2)
    expect(pages[1]).toContain('block_height < 100 OR (block_height = 100 AND event_index < 80)')
  })
})

describe('the sends that can show a token', () => {
  const sql = xcmTokenSendKeysSql([5, 1000085], 'name = 1', 'block_height <= 9')
  it('name the amount of a leg of the token, or are a remote call beside one', () => {
    expect(sql).toContain(`position(s.args_json, concat('"value":"', l.amount, '"')) > 0 OR position(s.args_json, '"Transact"') > 0`)
    expect(sql.match(/toUInt32\(asset_id\) IN \(5,1000085\)/g)).toHaveLength(2)
    expect(sql).toContain("event_name = 'Currencies.Withdrawn'")
    expect(sql).toContain("startsWith(to_account, '0x7369626c')")
  })
  it('match a leg outside any extrinsic with a send outside any', () => {
    expect(sql.match(/ifNull\(extrinsic_index, 4294967295\) AS extrinsic_key/g)!.length).toBeGreaterThanOrEqual(3)
  })
})

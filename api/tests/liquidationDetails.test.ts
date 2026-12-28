import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it } from 'vitest'
import { getExtrinsicActivity, initExplorerService, withLiquidationDetails, type ActivityRow } from '../src/services/explorerService.ts'
import { resetCacheForTests } from '../src/services/cache.ts'
import { initErc20WalletService } from '../src/services/erc20WalletService.ts'
import type { ClickHouseClient } from '../src/db/client.ts'

const explorerService = readFileSync(new URL('../src/services/explorerService.ts', import.meta.url), 'utf8')

// A GIGAHDX liquidation as one extrinsic holds it, and an ordinary keeper's liquidation
// in the core market. Reserve addresses are the precompile form, so they resolve to their
// asset ids without a registry.
const BLOCK = 900_400
const TS = '2026-12-17 01:27:36'
const TREASURY_H160 = '0x6d6f646c70792f74727372790000000000000000'
const USER_H160 = '0x' + 'f6'.repeat(20)
const KEEPER_H160 = '0x' + '4b'.repeat(20)
const evmAccount = (h160: string) => `0x45544800${h160.slice(2)}0000000000000000`
const DEBT_RESERVE = '0x' + '0'.repeat(30) + '01' + (10).toString(16).padStart(8, '0') // asset 10
const COLLATERAL_RESERVE = '0x' + '0'.repeat(30) + '01' + (5).toString(16).padStart(8, '0') // asset 5
const DEBT = '56936810'
const CORE_POOL = '0x1b02e051683b5cfac5929c25e84adb26ecf87b38'
const GIGAHDX_POOL = '0x2ce2cfff743cdb6637f4b5d351937a541b8c8923'
const CLOSE = '0.99766222154'

const mmRow = (eventIndex: number, mmAction: string, who: string, extra: Partial<ActivityRow> = {}): ActivityRow => ({
  type: 'mm', blockHeight: BLOCK, timestamp: TS, eventIndex, extrinsicIndex: 2,
  who: { accountId: who } as ActivityRow['who'], to: null, asset: null, assetIn: null, assetOut: null,
  amount: '1', amountIn: null, amountOut: null, valueUsd: 0.05,
  mmAction, mmMarketKey: 'gigahdx', mmMarket: 'GIGAHDX', ...extra,
})

const liqArgs = (user: string, liquidator: string) => JSON.stringify({
  collateralAsset: COLLATERAL_RESERVE, debtAsset: DEBT_RESERVE, user, debtToCover: DEBT,
  liquidatedCollateralAmount: '14029956216104', liquidator, receiveAToken: true,
})

// Two extrinsics of one block: #2 a GIGAHDX liquidation (with the pallet's report), #3 a
// keeper's core-market liquidation of the same user.
const contextRows = [
  { kind: 'LiquidationCall', block_height: BLOCK, event_index: 20, args: liqArgs(USER_H160, TREASURY_H160), extrinsic_index: 2 },
  { kind: 'GigaHdxLiquidated', block_height: BLOCK, event_index: 24, args: JSON.stringify({ user: USER_H160, debtRepaid: DEBT, hdxSeized: '14282948076083', gigahdxSeized: '14029956216104' }), extrinsic_index: 2 },
  { kind: 'LiquidationCall', block_height: BLOCK, event_index: 40, args: liqArgs(USER_H160, KEEPER_H160), extrinsic_index: 3 },
]

interface Fake { client: ClickHouseClient; contextReads: () => number }
function fakeClient(extra: (query: string) => unknown[] | null = () => null): Fake {
  let contextReads = 0
  const client = {
    query: async (opts: { query: string }) => ({
      json: async () => {
        const q = opts.query
        if (q.includes('Liquidation.GigaHdxLiquidated')) { contextReads++; return contextRows }
        // The event-time close of every (asset, hour) asked for.
        if (q.includes('ASOF LEFT JOIN')) return [...q.matchAll(/\((\d+),'([^']+)'\)/g)].map(m => ({ asset_id: Number(m[1]), ts: m[2], close: CLOSE }))
        return extra(q) ?? []
      },
    }),
  } as unknown as ClickHouseClient
  return { client, contextReads: () => contextReads }
}

describe('withLiquidationDetails', () => {
  beforeEach(() => resetCacheForTests())

  it('completes a GIGAHDX liquidation with its debt and HDX seized, and no liquidator', async () => {
    initExplorerService(fakeClient().client)
    const [row] = await withLiquidationDetails([mmRow(20, 'LiquidationCall', evmAccount(USER_H160))])

    expect(row.mmDebtAsset?.assetId).toBe(10)
    expect(row.mmDebtAmount).toBe(DEBT)
    expect(row.mmHdxSeized).toBe('14282948076083')
    // Always the protocol's Treasury: not named.
    expect(row.mmLiquidator).toBeUndefined()
    // At event time, by the row's own valuation path: the debt asset's close for the hour.
    const decimals = row.mmDebtAsset!.decimals
    expect(row.mmDebtValueUsd).toBeCloseTo(Number(DEBT) / 10 ** decimals * Number(CLOSE), 9)
    // The row's own legs are untouched.
    expect(row.amount).toBe('1')
    expect(row.valueUsd).toBe(0.05)
  })

  it('names a core-market liquidator', async () => {
    initExplorerService(fakeClient().client)
    const [row] = await withLiquidationDetails([mmRow(40, 'LiquidationCall', evmAccount(USER_H160), { mmMarketKey: 'core', mmMarket: 'Money Market' })])
    expect(row.mmLiquidator?.accountId).toBe(evmAccount(KEEPER_H160))
    expect(row.mmHdxSeized).toBeUndefined()
  })

  it('never adds, drops or reorders a row, and leaves other actions alone', async () => {
    initExplorerService(fakeClient().client)
    const rows = [
      mmRow(50, 'Supply', evmAccount(KEEPER_H160)),
      mmRow(40, 'LiquidationCall', evmAccount(USER_H160), { mmMarketKey: 'core' }),
      mmRow(31, 'Borrow', evmAccount(KEEPER_H160)),
      mmRow(20, 'LiquidationCall', evmAccount(USER_H160)),
      { ...mmRow(12, 'Transfer', evmAccount(KEEPER_H160)), type: 'transfer' as const, mmAction: undefined },
    ]
    const before = rows.map(r => `${r.type}:${r.eventIndex}`)
    const out = await withLiquidationDetails(rows)
    expect(out).toBe(rows)
    expect(out.map(r => `${r.type}:${r.eventIndex}`)).toEqual(before)
    expect(out[2].mmDebtAsset).toBeUndefined()
  })

  it('reads nothing for a page without a liquidation', async () => {
    const fake = fakeClient()
    initExplorerService(fake.client)
    await withLiquidationDetails([mmRow(50, 'Supply', evmAccount(KEEPER_H160)), mmRow(51, 'Borrow', evmAccount(KEEPER_H160))])
    expect(fake.contextReads()).toBe(0)
  })

  it('leaves the rows as built when the read fails', async () => {
    initExplorerService({ query: async () => { throw new Error('unavailable') } } as unknown as ClickHouseClient)
    const [row] = await withLiquidationDetails([mmRow(20, 'LiquidationCall', evmAccount(USER_H160))])
    expect(row.mmDebtAsset).toBeUndefined()
    expect(row.amount).toBe('1')
  })
})

describe('the extrinsic page completes its liquidation row', () => {
  beforeEach(() => resetCacheForTests())

  it('states the debt repaid and the HDX seized', async () => {
    const evmLog = (eventIndex: number) => ({
      block_height: BLOCK, ts: TS, event_index: eventIndex, extrinsic_index: 2, event_name: 'EVM.Log', call_address: '',
      args_json: JSON.stringify({ log: { address: GIGAHDX_POOL, topics: ['0x' + '00'.repeat(32)], data: '0x' } }),
    })
    const fake = fakeClient(q => {
      if (q.includes('FROM price_data.raw_events') && q.includes('extrinsic_index = {i:UInt32}')) return [evmLog(11), evmLog(20)]
      if (q.includes('FROM price_data.raw_money_market_events') && q.includes('event_index IN')) {
        return [
          { block_height: BLOCK, event_index: 11, ts: TS, event_name: 'Borrow', account_id: evmAccount(TREASURY_H160), asset_address: DEBT_RESERVE, pool_address: CORE_POOL, amount_eff: DEBT },
          { block_height: BLOCK, event_index: 20, ts: TS, event_name: 'LiquidationCall', account_id: evmAccount(USER_H160), asset_address: COLLATERAL_RESERVE, pool_address: GIGAHDX_POOL, amount_eff: '14029956216104' },
        ]
      }
      return null
    })
    initExplorerService(fake.client)
    initErc20WalletService(fake.client)
    const rows = (await getExtrinsicActivity(BLOCK, 2, { revenue: false })).filter(r => r.type === 'mm')

    // The Treasury's own borrow is a module account's and stays off the page, as before.
    expect(rows.map(r => r.mmAction)).toEqual(['LiquidationCall'])
    const [liq] = rows
    expect(liq.asset?.assetId).toBe(5)
    expect(liq.amount).toBe('14029956216104')
    expect(liq.mmMarketKey).toBe('gigahdx')
    expect(liq.mmDebtAsset?.assetId).toBe(10)
    expect(liq.mmDebtAmount).toBe(DEBT)
    expect(liq.mmLiquidator).toBeUndefined()
    expect(liq.mmHdxSeized).toBe('14282948076083')
  })
})

// The trades an extrinsic page lists, from raw events as the page reads them.
describe('the trades of an extrinsic without a trader of its own', () => {
  beforeEach(() => resetCacheForTests())
  const HSM = '0x' + '6d6f646c70792f68736d6f64' + '0'.repeat(40)
  const event = (eventIndex: number, name: string, args: object) => ({
    block_height: BLOCK, ts: TS, event_index: eventIndex, extrinsic_index: 2, event_name: name, call_address: '', args_json: JSON.stringify(args),
  })
  const swap = event(9, 'Omnipool.SellExecuted', { who: HSM, assetIn: 5, assetOut: 10, amountIn: '100', amountOut: '200' })
  const trades = async (events: object[], liquidations: object[] = []) => {
    const fake = fakeClient(q => q.includes('FROM price_data.liquidation_extrinsics') ? liquidations
      : q.includes('FROM price_data.raw_events') && q.includes('extrinsic_index = {i:UInt32}') ? events : null)
    initExplorerService(fake.client)
    initErc20WalletService(fake.client)
    return (await getExtrinsicActivity(BLOCK, 2, { revenue: false })).filter(r => r.type === 'trade')
  }

  it('leaves out the sale inside a liquidation, as the feeds do', async () => {
    expect(await trades([swap], [{ block_height: BLOCK, extrinsic_index: 2 }])).toEqual([])
  })

  it('names who an unsigned swap traded for', async () => {
    const [trade] = await trades([swap])
    expect(trade.who?.accountId).toBe(HSM)
  })
})

// Every activity surface leaves through one wrapper, and every wrapper completes the
// liquidations: the global feed and its windows, block and extrinsic pages (which the
// activity detail page reads), the pool, asset, account, tag and list-tag feeds.
describe('every activity surface completes its liquidations', () => {
  it('applies withLiquidationDetails in each exported wrapper', () => {
    expect(explorerService.match(/const finishedRows = [^]*?\n\n/)?.[0]).toContain('withLooperOwners(await withLiquidationDetails(withBondSaleTrades(withRemoteTokens(rows))))')
    const surfaces = ['getRecentActivity', 'getExtrinsicActivity', 'getBlockActivity', 'getPoolSwaps', 'getAssetActivity', 'getAddressActivity', 'getTagActivity', 'getListTagActivity']
    for (const name of surfaces) {
      const body = explorerService.match(new RegExp(`export async function ${name}\\([^]*?\\n}`))?.[0] ?? ''
      expect(body, name).toContain(`${name}Unmarked(`)
      expect(body, name).toContain('finishedRows(rows)')
    }
  })
})

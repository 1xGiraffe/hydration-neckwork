import { afterEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import type { ClickHouseClient } from '../../src/db/client.ts'
import { resetCacheForTests } from '../../src/services/cache.ts'
import { looperHoldings } from '../../src/services/looper.ts'
import { intervalStartOf } from '../../src/data/services/accountsCore.ts'
import { accountEarnings, looperDays } from '../../src/data/services/earnings.ts'
import { AUTH, fakeDataClient, freshDataApp, looperLogs, type FakeDataClient, type QueryHandler } from './helpers.ts'

// The Looper positions an address holds are part of its money on every account figure: what
// they hold and owe now, and their history, trades, fees and earnings for the blocks it held
// them. A position asked for by its own contract states itself, and a market's health factor
// is always one holder's.

const OWNER = `0x${'a1'.repeat(20)}`, BUYER = `0x${'b0'.repeat(20)}`, POSITION = `0x${'c7'.repeat(20)}`
const form = (h160: string) => `0x45544800${h160.slice(2)}0000000000000000`
const REF = { id: '12', contract: POSITION }
const WHOLE = [{ holder: OWNER, block: 1_500_000, time: '2026-08-02T10:00:00Z' }]
const SOLD = [...WHOLE, { holder: BUYER, block: 1_600_000, time: '2026-08-04T10:00:00Z' }]

const RAY = 10n ** 27n
const CORE = '0x1b02e051683b5cfac5929c25e84adb26ecf87b38'
const DOT = '0x0000000000000000000000000000000100000005'
const ATOKEN = `0x${'a5'.repeat(20)}`, VDEBT = `0x${'d5'.repeat(20)}`
const now = () => new Date().toISOString().slice(0, 19).replace('T', ' ')
const H = 3_600
const CLOCK_START = Date.UTC(2026, 6, 1) / 1000
const CLOCK_ROWS = Array.from({ length: (Date.UTC(2026, 7, 28, 12) / 1000 - CLOCK_START) / H + 1 }, (_, i) => ({ h: CLOCK_START + i * H, top: 1_000_000 + i * 1000 + 999, at_mark: 1_000_000 + i * 1000 }))

/** The owner supplies 1 DOT and owes nothing; the position supplies 10, owes 6 and holds 3 HDX. */
const MONEY: QueryHandler[] = [
  query => (query.includes('max(block_height) AS top') && !query.includes('account_trade_volume') ? CLOCK_ROWS : undefined),
  (query, params) => (query.includes('-- data:accounts:balances-substrate')
    ? [{ account_id: form(OWNER), asset_id: '0', total: '1', free: '1', reserved: '0' }, { account_id: form(POSITION), asset_id: '0', total: '3', free: '3', reserved: '0' }]
        .filter(r => (params.accounts as string[]).includes(r.account_id))
    : undefined),
  query => (query.includes('-- data:accounts:balances-erc20') ? [] : undefined),
  query => (query.includes('-- data:accounts:atoken-anchor-block') ? [{ b0: 8_200_000 }] : undefined),
  query => (query.includes('-- data:accounts:atoken-map') ? [{ asset_address: DOT, atoken: ATOKEN, vdebt: VDEBT, pool_proxy: CORE, market_key: 'core' }] : undefined),
  query => (query.includes('-- data:accounts:reserve-indices') ? [{ pool_address: CORE, reserve_address: DOT, liq: String(RAY), vbi: String(RAY) }] : undefined),
  (query, params) => (query.includes('-- data:accounts:atoken-scaled')
    ? [
        { holder: OWNER, contract: ATOKEN, scaled: '1000000000000' },
        { holder: POSITION, contract: ATOKEN, scaled: '10000000000000' },
        { holder: POSITION, contract: VDEBT, scaled: '6000000000000' },
      ].filter(r => (params.hs as string[]).includes(r.holder))
    : undefined),
  (query, params) => (query.includes('-- data:accounts:mm-positions')
    ? [[OWNER, '0', '9999'], [POSITION, '1200000000', '1300000000000000000']].filter(([h]) => (params.hs as string[]).includes(h)).map(([user_address, total_debt_base, health_factor]) => ({
        user_address, pool_address: CORE, total_collateral_base: '2000000000', total_debt_base, available_borrows_base: '0', liquidation_threshold: '8000', ltv: '7500', health_factor, block_height: 8_990_000, ts: '2026-08-28 10:00:00',
      }))
    : undefined),
  query => (query.includes('-- data:accounts:mm-activity') ? [] : undefined),
  query => (query.includes('-- mm:collateral-flags-current') || query.includes('-- mm:emode-current') || query.includes('-- mm:incentive-snapshot-state') ? [] : undefined),
  query => (query.includes('-- data:assets:current-prices') ? [{ asset_id: 5, price: '2', block: 8_999_000, ts: now() }] : undefined),
]

let app: FastifyInstance | undefined
afterEach(async () => {
  await app?.close()
  app = undefined
})
async function get(client: FakeDataClient, url: string) {
  await app?.close()
  app = await freshDataApp(client)
  const res = await app.inject({ url, headers: AUTH })
  expect(res.statusCode).toBe(200)
  return res.json()
}
const seen = (client: FakeDataClient, tag: string) => client.seen.find(s => s.query.includes(tag))!

describe('what an address and its positions hold now', () => {
  it('lists a held position\'s balances as items of their own and counts them in the totals', async () => {
    const { items, totals } = await get(fakeDataClient(looperLogs(12, POSITION, WHOLE), ...MONEY), `/v1/accounts/${OWNER}/balances`)
    const dot = items.filter((i: { assetId: string }) => i.assetId === '5')
    expect(dot.map((i: { kind: string; amount: string; looper?: unknown }) => [i.kind, i.amount, i.looper])).toEqual([
      ['atoken', '10000000000000', REF], ['vdebt', '6000000000000', REF], ['atoken', '1000000000000', undefined],
    ])
    expect(totals).toEqual({ assetsUsd: '22.00', debtUsd: '12.00', netUsd: '10.00' })
  })

  it('states the contract alone when asked for the position\'s own address, and a sold one for its buyer only', async () => {
    const own = await get(fakeDataClient(looperLogs(12, POSITION, WHOLE), ...MONEY), `/v1/accounts/${POSITION}/balances`)
    expect(own.totals).toEqual({ assetsUsd: '20.00', debtUsd: '12.00', netUsd: '8.00' })
    expect(own.items.every((i: object) => !('looper' in i))).toBe(true)
    const sold = await get(fakeDataClient(looperLogs(12, POSITION, SOLD), ...MONEY), `/v1/accounts/${OWNER}/balances`)
    expect(sold.totals).toEqual({ assetsUsd: '2.00', debtUsd: '0.00', netUsd: '2.00' })
    const bought = await get(fakeDataClient(looperLogs(12, POSITION, SOLD), ...MONEY), `/v1/accounts/${BUYER}/balances`)
    expect(bought.totals).toEqual({ assetsUsd: '20.00', debtUsd: '12.00', netUsd: '8.00' })
  })

  it('keeps each position a market entry with a health factor of its own', async () => {
    const body = await get(fakeDataClient(looperLogs(12, POSITION, WHOLE), ...MONEY), `/v1/accounts/${OWNER}/money-market/positions`)
    expect(body.markets.map((m: { looper?: unknown; marketKey: string; observation: { healthFactor: string } }) => [m.looper, m.marketKey, m.observation.healthFactor])).toEqual([
      [undefined, 'core', '9999'], [REF, 'core', '1300000000000000000'],
    ])
    expect(body.totals).toMatchObject({ suppliedUsd: '22.00', borrowedUsd: '12.00' })
    const pools = await get(fakeDataClient(looperLogs(12, POSITION, WHOLE), ...MONEY), `/v1/accounts/${OWNER}/money-market`)
    expect(pools.positions.map((p: { looper?: unknown; healthFactor: string }) => [p.looper, p.healthFactor])).toEqual([[undefined, '9999'], [REF, '1300000000000000000']])
  })
})

describe('the flows of an address and its positions', () => {
  const flows = (holders: typeof SOLD) => fakeDataClient(
    looperLogs(12, POSITION, holders),
    query => (query.includes('max(block_height) AS top') && !query.includes('account_trade_volume') ? CLOCK_ROWS : undefined),
    query => (query.includes('-- data:accounts:volume:as-of') ? [] : undefined),
    query => (query.includes('-- data:accounts:volume') || query.includes('-- data:accounts:fees') ? [] : undefined),
    query => (query.includes('-- data:accounts:liquidations')
      ? [{ account_id: form(POSITION), block_height: 1_550_000, event_index: 12, ts: '2026-08-03 00:00:00', pool_address: CORE, asset_address: DOT, liquidated_collateral_amount: '999' }]
      : undefined),
  )
  const VOLUME = 'volume?fromTime=2026-08-01T00:00:00Z&toTime=2026-08-05T12:00:00Z'

  it('reads a position held since it was opened like any account of the address', async () => {
    for (const [path, tag] of [[VOLUME, '-- data:accounts:volume\n'], ['fees', '-- data:accounts:fees'], ['liquidations', '-- data:accounts:liquidations']]) {
      const client = flows(WHOLE)
      await get(client, `/v1/accounts/${OWNER}/${path}`)
      const read = seen(client, tag)
      expect(read.params.accounts).toEqual(expect.arrayContaining([form(OWNER), form(POSITION)]))
      expect(read.query).not.toContain(' OR ')
    }
  })

  it('splits a sold position at the block, or the month, it changed hands in', async () => {
    for (const [holder, block, month] of [
      [OWNER, 'block_height >= 1500000 AND block_height < 1600000', 'month >= 202608 AND month < 202608'],
      [BUYER, 'block_height >= 1600000)', 'month >= 202608)'],
    ]) {
      const client = flows(SOLD)
      await get(client, `/v1/accounts/${holder}/${VOLUME}`)
      for (const tag of ['-- data:accounts:volume\n', '-- data:accounts:volume:totals']) {
        expect(seen(client, tag).params.accounts).toContain(form(holder))
        expect(seen(client, tag).params.accounts).not.toContain(form(POSITION))
        expect(seen(client, tag).query).toContain(`(account = '${form(POSITION)}' AND ${block}`)
      }
      const fees = flows(SOLD)
      await get(fees, `/v1/accounts/${holder}/fees`)
      expect(seen(fees, '-- data:accounts:fees').query).toContain(`(account = '${form(POSITION)}' AND ${month}`)
    }
  })

  it('names the position a liquidation was of', async () => {
    const { items } = await get(flows(SOLD), `/v1/accounts/${OWNER}/liquidations`)
    expect(items[0]).toMatchObject({ liquidatedCollateralAmount: '999', looper: REF })
  })

  it('reads no other account for an address without positions, nor for a position itself', async () => {
    for (const address of [`0x${'77'.repeat(20)}`, POSITION]) {
      const client = flows(SOLD)
      await get(client, `/v1/accounts/${address}/${VOLUME}`)
      const read = seen(client, '-- data:accounts:volume\n')
      expect(read.params.accounts).toContain(form(address))
      if (address !== POSITION) expect(read.params.accounts).not.toContain(form(POSITION))
      expect(read.query).toContain('WHERE account IN ({accounts:Array(String)}) AND block_height >')
    }
  })
})

describe('the balance history of an address and its positions', () => {
  it('starts an interval after the instant that closes the one before', () => {
    const at = (time: string) => Date.parse(time) / 1000
    expect(intervalStartOf('hour', at('2026-08-04T10:00:00Z'))).toBe(at('2026-08-04T09:00:00Z'))
    expect(intervalStartOf('hour', at('2026-08-04T10:00:01Z'))).toBe(at('2026-08-04T10:00:00Z'))
    expect(intervalStartOf('day', at('2026-08-04T10:00:00Z'))).toBe(at('2026-08-04T00:00:00Z'))
    // Tuesday's week starts on the Monday; the Monday's own midnight closes the week before.
    expect(intervalStartOf('week', at('2026-08-04T10:00:00Z'))).toBe(at('2026-08-03T00:00:00Z'))
    expect(intervalStartOf('week', at('2026-08-03T00:00:00Z'))).toBe(at('2026-07-27T00:00:00Z'))
  })

  it('sums the balances of every position over the intervals it was held at the end of', async () => {
    const read = async (holders: typeof SOLD, address: string) => {
      const client = fakeDataClient(looperLogs(12, POSITION, holders), query => (query.includes('-- data:accounts:balance-history') ? [{ ts: '2026-08-04 00:00:00', balance: '7', last_block: 5 }] : undefined))
      const body = await get(client, `/v1/accounts/${address}/balances/history?asset=0&bucket=day`)
      expect(body.items).toEqual([{ intervalStart: '2026-08-04T00:00:00.000Z', balance: '7', lastBlock: 5 }])
      return seen(client, '-- data:accounts:balance-history')
    }
    const whole = await read(WHOLE, OWNER)
    expect(whole.params.holders).toEqual([form(OWNER), form(POSITION)])
    expect(whole.query).not.toContain('UNION ALL')
    const day = (d: string) => `toDateTime(${Date.parse(d) / 1000})`
    const seller = await read(SOLD, OWNER), buyer = await read(SOLD, BUYER)
    expect(seller.params).toMatchObject({ holders: [form(OWNER)], accounts: [form(OWNER), form(POSITION)] })
    // The seller's leave on the day the buyer's enter.
    expect(seller.query).toContain(`ts > ${day('2026-08-02')} AND ts < ${day('2026-08-04')}`)
    expect(seller.query).toContain(`${day('2026-08-04')} AS passed, toInt256(0) AS held`)
    expect(buyer.query).toContain(`${day('2026-08-04')} AS entered`)
    expect(buyer.query).not.toContain('AS passed')
    // No position: the plain key-range read.
    const none = await read(SOLD, POSITION)
    expect(none.query).toContain('WHERE account_id = {account:String} AND asset_id = {asset:String}')
    expect(none.query).not.toContain('OVER')
  })
})

describe('the earnings of an address and its positions', () => {
  it('counts a sold position\'s days for each holder once', async () => {
    const T = Date.UTC(2026, 7, 1) / 1000
    const rows = (net: string) => [{ t: String(T), stream: 'mm_supply_interest', holder_class: 'user', earned: net, paid: '0', net, unpriced: '0', h_earned: '0', h_paid: '0', h_net: '0' }]
    const client = fakeDataClient(looperLogs(12, POSITION, SOLD), (query, params) => (query.includes('-- ur:account-buckets') ? rows((params.accounts as string[]).includes(form(POSITION)) ? '10' : '1') : undefined))
    resetCacheForTests()
    const ch = client as unknown as ClickHouseClient
    const opts = { grain: 'month' as const, fromDay: '2026-08-01', toDay: '2026-08-31' }
    const days = async (holder: string) => {
      const held = await looperHoldings(ch, new Set([holder]))
      const [row] = await accountEarnings(ch, [form(holder)], held, opts)
      expect(row.net).toBe(11n * 10n ** 12n)
      return looperDays(held[0], opts.fromDay, opts.toDay)
    }
    expect(await days(OWNER)).toEqual({ fromDay: '2026-08-02', toDay: '2026-08-03' })
    expect(await days(BUYER)).toEqual({ fromDay: '2026-08-04', toDay: '2026-08-31' })
    const read = client.seen.filter(s => s.query.includes('-- ur:account-buckets')).map(s => [s.params.accounts, s.params.from, s.params.to])
    expect(read).toEqual([
      [[form(OWNER)], '2026-08-01', '2026-08-31'], [[form(POSITION)], '2026-08-02', '2026-08-03'],
      [[form(BUYER)], '2026-08-01', '2026-08-31'], [[form(POSITION)], '2026-08-04', '2026-08-31'],
    ])
  })
})

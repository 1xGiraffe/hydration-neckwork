import { beforeEach, describe, expect, it } from 'vitest'
import { createLimiter, currentRequestLimiter, inQueryLane, withReadsCapped } from '../src/db/admission.ts'
import { drainQueryResponses, type ClickHouseClient } from '../src/db/client.ts'
import { resetCacheForTests } from '../src/services/cache.ts'
import { initErc20WalletService } from '../src/services/erc20WalletService.ts'
import { getAddress, getAddressHistory, initExplorerService } from '../src/services/explorerService.ts'
import { initVolumeHistory } from '../src/services/volumeHistory.ts'

// Each test asks for an account of its own: a read started ahead can outlive the page.
let accounts = 0xa0
const nextAccount = () => `0x${(accounts++).toString(16).repeat(32)}`
const tick = () => new Promise(resolve => setTimeout(resolve, 1))

// Every read answers with no rows, a millisecond later, except the ones a test names.
function chain(answer: (query: string) => unknown[] | Error | undefined = () => undefined) {
  const state = { running: 0, peak: 0, asked: 0 }
  const client = {
    query: async ({ query }: { query: string }) => {
      state.asked++
      state.peak = Math.max(state.peak, ++state.running)
      await tick()
      state.running--
      const rows = answer(query) ?? []
      if (rows instanceof Error) throw rows
      return { text: async () => rows.map(r => `${JSON.stringify(r)}\n`).join(''), query_id: '', response_headers: {} }
    },
  } as unknown as ClickHouseClient
  const drained = drainQueryResponses(client)
  initExplorerService(drained)
  initVolumeHistory(drained)
  initErc20WalletService(drained)
  return state
}
// The block range of the account's balances, without which it has no history to build.
const range = (query: string) => query.includes('AS minb') ? [{ minb: 100, maxb: 5_000, mint: 1_700_000_000, maxt: 1_700_050_000 }] : undefined

describe('the reads of one account page', () => {
  beforeEach(() => { resetCacheForTests() })

  it('overlaps them, within their cap', async () => {
    const page = chain()
    await getAddress(nextAccount())
    expect(page.peak).toBeGreaterThan(1)
    expect(page.peak).toBeLessThanOrEqual(3)
  })

  it('leaves request slots to other readers while the page and its history load together', async () => {
    const state = chain(range)
    const account = nextAccount()
    const lane = createLimiter(7, 10_000, 400)
    await inQueryLane(lane, () => Promise.all([getAddress(account), getAddressHistory(account)]))
    expect(state.peak).toBeLessThan(7)
    expect([lane.active, lane.waiting]).toEqual([0, 0])
  })

  // A read started ahead of the step that uses it fails the page exactly as the step
  // itself would, and one nobody comes to await is not an unhandled rejection.
  it.each([
    ['the balances', 'account_asset_latest_balances'],
    ['the lending positions', 'SELECT pool AS pool_address'],
    ['the liquidity positions', 'nft_owner_events_by_account'],
    ['the trading volume', 'account_trade_volume'],
  ])('fails the page when %s cannot be read', async (_name, read) => {
    chain(query => query.includes(read) ? new Error('unavailable') : undefined)
    await expect(getAddress(nextAccount())).rejects.toThrow(/^unavailable$/)
    await tick()
  })

  it('names the first failing step when several reads fail', async () => {
    chain(query => query.includes('account_asset_latest_balances') || query.includes('account_trade_volume')
      ? new Error(query.includes('account_trade_volume') ? 'volume' : 'balances') : undefined)
    await expect(getAddress(nextAccount())).rejects.toThrow('balances')
    await tick()
  })
})

// Until the account-value snapshot is up, the page reads the newest stored position per
// market itself. The account-first history it reads carries no time.
describe('the stored lending positions of one account page', () => {
  beforeEach(() => { resetCacheForTests() })
  const position = {
    pool_address: '0x1b02e051683b5cfac5929c25e84adb26ecf87b38', lb: 14_000_123, total_collateral_base: '5000000000', total_debt_base: '1000000000',
    available_borrows_base: '2000000000', current_liquidation_threshold: '8000', ltv: '7500', health_factor: '4000000000000000000',
  }

  it('are read account-first and dated by the winning block', async () => {
    const asked: string[] = []
    chain(query => {
      asked.push(query)
      if (query.includes('argMax(health_factor')) return [position]
      if (query.includes('FROM price_data.raw_blocks WHERE block_height IN')) return [{ block_height: 14_000_123, ts: '2026-08-30 10:11:12' }]
      return undefined
    })
    const page = await getAddress(nextAccount())
    expect(page?.moneyMarket).toMatchObject([{ marketKey: 'core', blockHeight: 14_000_123, timestamp: '2026-08-30 10:11:12', totalDebtBase: '1000000000', healthFactor: '4000000000000000000' }])
    const read = asked.find(q => q.includes('argMax(health_factor'))
    expect(read).toContain('FROM price_data.account_money_market_position_history')
    expect(read).toMatch(/WHERE account_id IN \('0x45544800[0-9a-f]{56}'\)/)
  })

  it('ask for no block time when nothing is stored', async () => {
    const asked: string[] = []
    chain(query => { asked.push(query); return undefined })
    await getAddress(nextAccount())
    expect(asked.some(q => q.includes('argMax(health_factor'))).toBe(true)
    expect(asked.some(q => q.includes('FROM price_data.raw_blocks'))).toBe(false)
  })
})

describe('a cap on the reads in flight', () => {
  const lane = createLimiter(5, 1_000, 10)
  it('holds, takes its slots from the caller\'s lane and gives them back when one is refused', async () => {
    await inQueryLane(lane, () => withReadsCapped(2, async () => {
      const limiter = currentRequestLimiter()!
      const first = await limiter.acquire()
      const second = await limiter.acquire()
      const third = limiter.acquire()
      await tick()
      expect([lane.active, limiter.waiting]).toEqual([2, 1])
      first()
      const releaseThird = await third
      second()
      releaseThird()
      expect(lane.active).toBe(0)
    }))
    const full = createLimiter(1, 5, 0)
    const held = await full.acquire()
    await inQueryLane(full, () => withReadsCapped(1, async () => {
      const limiter = currentRequestLimiter()!
      await expect(limiter.acquire()).rejects.toMatchObject({ code: 'API_BUSY' })
      held()
      ;(await limiter.acquire())()
    }))
    expect(full.active).toBe(0)
  })
})

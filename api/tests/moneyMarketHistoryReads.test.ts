import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { drainQueryResponses } from '../src/db/client.ts'
import { resetCacheForTests } from '../src/services/cache.ts'
import { queryTag } from '../src/services/queryTag.ts'
import { MM_HISTORY_READS, loadMoneyMarketHistory } from '../src/services/moneyMarketHistory.ts'
import { testBucketing } from './support/bucketing.ts'

// How one money-market history reads: the reserve reads wait for the account's scaled
// series alone, never more than MM_HISTORY_READS statements run side by side, and one
// that fails refuses the whole history without a rejection nobody handles.

const H160 = `0x${'4a'.repeat(20)}`
const CORE = `0x${'1b'.repeat(20)}`
const DOT = '0x0000000000000000000000000000000100000005'
const ATOKEN = `0x${'a5'.repeat(20)}`
const VDEBT = `0x${'d5'.repeat(20)}`
const RAY = String(10n ** 27n)
const B0 = 200_050

const ROWS: Record<string, unknown[]> = {
  'mm:reserve-map': [{ asset_address: DOT, atoken: ATOKEN, vdebt: VDEBT, pool_proxy: CORE, market_key: 'core' }],
  'mm:anchor-block': [{ b0: B0 }],
  'mm:scaled-anchor': [{ holder: H160, contract: ATOKEN, scaled: '1000000000000' }],
  'mm:reserve-indices': [{ pool: CORE, reserve: DOT, b: -1, liq: RAY, vbi: RAY, blk: 199_000, ev: 1, ts: 1_000 }],
  'mm:reserve-rates': [{ pool: CORE, reserve: DOT, b: -1, liq_rate: '0', vb_rate: '0', blk: 199_000, ev: 1 }],
  'mm:reserve-update-phase': [{ block_height: 199_000, event_index: 1, init: 0 }],
  'mm:incentive-anchor-blocks': [{ b0: B0, s0: B0 }],
  'mm:incentive-programmes': [{ asset: ATOKEN, reward: DOT }],
}

interface Fake { answer?: (tag: string) => Promise<void> | undefined; fail?: string }
/** The api's own client over canned rows, each statement taking one turn of the event loop. */
function apiClient({ answer, fail }: Fake = {}) {
  const asked: string[] = []
  const load = { now: 0, peak: 0 }
  const client = drainQueryResponses({
    query: async ({ query }: { query: string }) => {
      const tag = queryTag(query) ?? 'untagged'
      asked.push(tag)
      load.peak = Math.max(load.peak, ++load.now)
      const text = async () => {
        await (answer?.(tag) ?? new Promise(resolve => setTimeout(resolve, 1)))
        load.now--
        if (tag === fail) throw new Error(`${tag} failed`)
        return (ROWS[tag] ?? []).map(r => `${JSON.stringify(r)}\n`).join('')
      }
      return { text, query_id: '', response_headers: {} }
    },
  } as never)
  return { client, asked, load }
}
const history = (client: ReturnType<typeof apiClient>['client']) =>
  loadMoneyMarketHistory(client, { h160s: [H160] }, testBucketing(200_000, 100, 3), { grain: '1d' })

const unhandled: unknown[] = []
const note = (reason: unknown) => { unhandled.push(reason) }
beforeEach(() => { resetCacheForTests(); unhandled.length = 0; process.on('unhandledRejection', note) })
afterEach(() => { process.off('unhandledRejection', note) })

describe('the reads of one money-market history', () => {
  it('starts the reserve reads while the observations are still being read', async () => {
    let observed = () => {}
    const observing = new Promise<void>(resolve => { observed = resolve })
    const { client, asked } = apiClient({
      // The observations answer only once the principal moves are asked for.
      answer: tag => {
        if (tag === 'mm:scaled-flows') observed()
        return tag === 'mm:observations' ? observing : undefined
      },
    })
    expect((await history(client)).markets.map(m => m.marketKey)).toEqual(['core'])
    expect(asked).toContain('mm:observations')
  })

  it('never has more than MM_HISTORY_READS statements side by side', async () => {
    const { client, asked, load } = apiClient()
    await history(client)
    expect(asked.length).toBeGreaterThan(MM_HISTORY_READS * 2)
    expect(load.peak).toBe(MM_HISTORY_READS)
    expect(MM_HISTORY_READS).toBe(6)
  })

  it.each(['mm:observations', 'mm:collateral-flags', 'mm:emode', 'mm:scaled-anchor', 'mm:scaled-deltas', 'mm:scaled-flows', 'mm:reserve-rates', 'mm:block-times', 'mm:incentive-accruals'])(
    'refuses the history when %s fails, and leaves no rejection unhandled', async tag => {
      const { client, load } = apiClient({ fail: tag })
      await expect(history(client)).rejects.toThrow(`${tag} failed`)
      while (load.now > 0) await new Promise(resolve => setTimeout(resolve, 5))
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(unhandled).toEqual([])
    })
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClickHouseClient } from '../src/db/client.ts'
import { getAddressActivityMark, initExplorerService } from '../src/services/explorerService.ts'
import { loadV3AccountHistory } from '../src/services/uniswapV3Positions.ts'
import { VenueParticipants } from '../src/services/venueParticipants.ts'

const h160 = (byte: string) => `0x${byte.repeat(20)}`
const holder = h160('a1')
const stranger = h160('b2')
const vault = h160('c3')
const ZERO = h160('00')

describe('the addresses a small venue names', () => {
  it('excludes an address only at the mark its set was read for', async () => {
    const participants = new VenueParticipants()
    let parties = [holder]
    const load = vi.fn(async () => parties)
    expect(await participants.mayName('1', [stranger], load)).toBe(false)
    expect(await participants.mayName('1', [stranger, holder], load)).toBe(true)
    expect(load).toHaveBeenCalledTimes(1)
    parties = [holder, stranger]
    expect(await participants.mayName('2', [stranger], load)).toBe(true)
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('excludes nobody when the mark or the set cannot be read, and reads the set again next time', async () => {
    const participants = new VenueParticipants()
    expect(await participants.mayName(undefined, [stranger], async () => [])).toBe(true)
    expect(await participants.mayName('1', [stranger], async () => { throw new Error('unreachable') })).toBe(true)
    expect(await participants.mayName('1', [stranger], async () => [holder])).toBe(false)
  })

  it('shares one read among questions at one mark and never lends it to a later mark', async () => {
    const participants = new VenueParticipants()
    const answers: Array<(parties: string[]) => void> = []
    const load = vi.fn(() => new Promise<string[]>(resolve => answers.push(resolve)))
    const first = participants.mayName('1', [stranger], load)
    const same = participants.mayName('1', [stranger], load)
    const later = participants.mayName('2', [stranger], load)
    expect(load).toHaveBeenCalledTimes(2)
    answers[0]([holder])
    answers[1]([holder, stranger])
    expect(await Promise.all([first, same, later])).toEqual([false, false, true])
  })
})

describe('the Uniswap v3 history of an account', () => {
  interface Share { src: string; dst: string; b: number }
  function venue(shares: Share[], broken: { mark?: boolean; parties?: boolean } = {}) {
    const asked: string[] = []
    const client = {
      query: async ({ query, query_params }: { query: string; query_params: { accounts?: string[] } }) => {
        const tag = /-- (lp:[a-z0-9-]+)/.exec(query)![1]
        asked.push(tag)
        if (tag === 'lp:v3-venue-mark' && broken.mark) throw new Error('unreachable')
        if (tag === 'lp:v3-venue-parties' && broken.parties) throw new Error('unreachable')
        const of = (s: Share) => query_params.accounts!.some(a => a === s.src || a === s.dst)
        const rows = tag === 'lp:v3-venue-mark' ? [{ m: `${shares.length}:now` }]
          : tag === 'lp:v3-venue-parties' ? [...new Set(shares.flatMap(s => [s.src, s.dst]))].map(who => ({ who }))
            : tag === 'lp:v3-vault-share-history' ? shares.filter(of).map((s, i) => ({ vault, b: s.b, i, src: s.src, dst: s.dst, value: '1' })) : []
        return { json: async () => rows }
      },
    } as unknown as ClickHouseClient
    return { client, asked }
  }

  it('reads no history for an account the venue never named', async () => {
    const { client, asked } = venue([{ src: ZERO, dst: holder, b: 1 }])
    expect(await loadV3AccountHistory(client, [stranger])).toEqual({
      accounts: [stranger], managerEvents: [], ranges: [], shareEvents: [], vaultFlows: [], vaults: [], tokenAssets: new Map(),
    })
    expect(asked).toEqual(['lp:v3-venue-mark', 'lp:v3-venue-parties'])
  })

  it('shows a new participant on the very next read', async () => {
    const shares = [{ src: ZERO, dst: holder, b: 1 }]
    const { client } = venue(shares)
    expect((await loadV3AccountHistory(client, [stranger])).shareEvents).toEqual([])
    shares.push({ src: holder, dst: stranger, b: 2 })
    expect((await loadV3AccountHistory(client, [stranger])).shareEvents).toEqual([
      { vault, block: 2, index: 0, from: holder, to: stranger, value: '1' },
    ])
  })

  it.each([{ mark: true }, { parties: true }])('reads the history itself when %o cannot be read', async broken => {
    const { client, asked } = venue([{ src: ZERO, dst: holder, b: 1 }], broken)
    expect((await loadV3AccountHistory(client, [holder])).shareEvents).toHaveLength(1)
    expect(asked).toContain('lp:v3-manager-history')
  })
})

describe('the activity mark of an account and the strategy logs', () => {
  afterEach(() => { vi.useRealTimers() })

  // The account's own rows stand at block 10; the strategy logs are asked only for a
  // party of theirs, and a scope they come to name is asked for at its next read.
  function chain(broken: { venues?: boolean; parties?: boolean } = {}) {
    const logs: Record<'juicer' | 'bil', { party: string; b: number }[]> = { juicer: [{ party: holder, b: 20 }], bil: [] }
    const asked: string[] = []
    const client = {
      query: async ({ query, query_params }: { query: string; query_params?: { h160s?: string[] } }) => {
        const family = query.includes('juicer_logs') ? 'juicer' : 'bil'
        const rows = (): unknown[] => {
          if (query.includes('raw_ingestion_state')) return [{ head: 100 }]
          // No swap waits to be filed, which would hold the mark half a block under it.
          if (query.includes('account_swap_activity_queue')) return [{ n: 0 }]
          if (query.includes('account_activity_bounds')) {
            return [{ w: 10, venues: broken.venues ? undefined : [logs.juicer, logs.bil].map(l => `${l.length}:now`) }]
          }
          if (query.includes('SELECT DISTINCT') && query.includes('_logs')) {
            if (broken.parties) throw new Error('unreachable')
            return logs[family].map(l => ({ who: l.party }))
          }
          if (query.includes('SELECT max(block_height) AS w FROM price_data.') && query.includes('_logs')) {
            asked.push(family)
            return [{ w: Math.max(0, ...logs[family].filter(l => query_params!.h160s!.includes(l.party)).map(l => l.b)) }]
          }
          return []
        }
        const answer = rows()
        return { json: async () => answer }
      },
    } as unknown as ClickHouseClient
    initExplorerService(client)
    return { logs, asked }
  }

  it('moves for a new party on the very next read', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 })
    const { logs, asked } = chain()
    const account = h160('d4')
    expect(await getAddressActivityMark(account)).toBe(10)
    expect(asked).toEqual([])
    logs.bil.push({ party: account, b: 30 })
    vi.setSystemTime(1_010_000)
    expect(await getAddressActivityMark(account)).toBe(30)
    expect(asked).toEqual(['bil'])
  })

  it.each([{ venues: true }, { parties: true }])('asks the logs themselves when %o cannot be read', async broken => {
    vi.useFakeTimers({ toFake: ['Date'], now: broken.venues ? 2_000_000 : 3_000_000 })
    const { logs, asked } = chain(broken)
    logs.juicer.push({ party: h160(broken.venues ? 'e5' : 'e6'), b: 40 })
    expect(await getAddressActivityMark(h160(broken.venues ? 'e5' : 'e6'))).toBe(40)
    expect(asked.sort()).toEqual(['bil', 'juicer'])
  })
})

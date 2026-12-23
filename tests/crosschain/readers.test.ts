import { describe, expect, it, vi } from 'vitest'
import { dateWindows } from '../../src/crosschain/backfill.js'
import { JourneyBook } from '../../src/crosschain/book.js'
import { parseRpcUrls } from '../../src/crosschain/config.js'
import { EvmFollower } from '../../src/crosschain/followEvm.js'
import { UnreadableBlocks } from '../../src/crosschain/followSubstrate.js'
import { BlockClock, ChainHistory, mergeWindows } from '../../src/crosschain/history.js'
import { RpcPool, RpcUnavailable } from '../../src/crosschain/rpc.js'
import { CrosschainStore, observationRow } from '../../src/crosschain/store.js'
import { TentativeFacts } from '../../src/crosschain/tentative.js'
import { receiptFacts } from '../../src/crosschain/substrate.js'
import { Transceivers } from '../../src/crosschain/transceivers.js'
import { observation, observationVersion, type Observation } from '../../src/crosschain/types.js'
import { GuardianWatch, MissedReceipts } from '../../src/crosschain/watch.js'

const sent = (over: Partial<Observation> = {}): Observation =>
  observation({ journeyId: '0xaa', stage: 'sent', chain: 'polkadot:1000', protocol: 'xcm', originChain: 'polkadot:1000', destChain: 'polkadot:2034', blockTimeMs: 1_000, blockHeight: 10, blockHash: '0x10', ...over })
const received = (over: Partial<Observation> = {}): Observation =>
  observation({ journeyId: '0xaa', stage: 'received', chain: 'polkadot:2034', protocol: 'xcm', blockTimeMs: 2_000, finalized: true, ...over })

describe('the endpoint map', () => {
  it('reads lists and single endpoints and skips what it cannot use, never naming a URL', () => {
    const warnings: string[] = []
    const urls = parseRpcUrls('{"polkadot:1000":["https://a","ftp://b"],"ethereum:1":"https://c","solana:101":"https://d?key=s3cret","ethereum:8453":[]}', m => warnings.push(m))
    expect([...urls]).toEqual([['polkadot:1000', ['https://a']], ['ethereum:1', ['https://c']]])
    expect(warnings).toHaveLength(2)
    expect(warnings.join()).not.toContain('s3cret')
    expect(parseRpcUrls('').size).toBe(0)
    expect(parseRpcUrls('{broken').size).toBe(0)
    expect(parseRpcUrls('[1]').size).toBe(0)
  })
})

describe('RpcPool', () => {
  const answer = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status })

  it('moves to the next endpoint on failure and prefers the first again after its cooldown', async () => {
    let now = 0
    const asked: string[] = []
    let firstIsDown = true
    const fetchImpl = vi.fn(async (url: unknown, init: unknown) => {
      asked.push(String(url))
      const { id } = JSON.parse(String((init as RequestInit).body)) as { id: number }
      return String(url) === 'https://one' && firstIsDown ? answer({}, 429) : answer({ id, result: 'ok' })
    }) as unknown as typeof fetch
    const pool = new RpcPool(['https://one', 'https://two'], { fetchImpl, now: () => now })
    expect(await pool.call('m')).toBe('ok')
    expect(await pool.call('m')).toBe('ok')
    expect(asked).toEqual(['https://one', 'https://two', 'https://two'])
    firstIsDown = false
    now = 10 * 60_000
    await pool.call('m')
    expect(asked.at(-1)).toBe('https://one')
  })

  it('matches batch answers by id and falls back to single calls where batches are refused', async () => {
    const reversed = vi.fn(async (_: unknown, init: unknown) => {
      const calls = JSON.parse(String((init as RequestInit).body)) as { id: number; method: string }[]
      return answer(calls.map(c => ({ id: c.id, result: c.method })).reverse())
    }) as unknown as typeof fetch
    expect(await new RpcPool(['https://one'], { fetchImpl: reversed }).batch([['a', []], ['b', []]])).toEqual(['a', 'b'])
    const single = vi.fn(async (_: unknown, init: unknown) => {
      const body = JSON.parse(String((init as RequestInit).body)) as { id: number; method: string }
      return Array.isArray(body) ? answer({ error: { message: 'no batches' } }) : answer({ id: body.id, result: body.method })
    }) as unknown as typeof fetch
    expect(await new RpcPool(['https://one'], { fetchImpl: single }).batch([['a', []], ['b', []]])).toEqual(['a', 'b'])
  })

  it('reports an outage without naming the endpoint', async () => {
    const fetchImpl = vi.fn(async () => answer({}, 500)) as unknown as typeof fetch
    await expect(new RpcPool(['https://host/key-123'], { fetchImpl }).call('m')).rejects.toThrow(/^all 1 endpoints failed: HTTP 500$/)
  })
})

describe('facts read from unfinalized heads', () => {
  it('are written once per block, restated by finality, and withdrawn when finality passes them by', () => {
    const facts = new TentativeFacts(5)
    expect(facts.accept([sent()])).toHaveLength(1)
    expect(facts.accept([sent()])).toHaveLength(0)
    expect(facts.accept([sent({ blockHash: '0x10b' })])).toHaveLength(1)
    expect(facts.settle(14)).toHaveLength(0)
    expect(facts.settle(15)).toEqual([sent({ blockHash: '0x10b', dropped: true })])
    facts.accept([sent()])
    expect(facts.accept([sent({ finalized: true })])).toHaveLength(1)
    expect(facts.settle(1_000)).toHaveLength(0)
  })

  it('never outrank a finalized reading, however late they are written', () => {
    expect(observationVersion(true, 1_000)).toBeGreaterThan(observationVersion(false, Date.parse('2200-01-01')))
    expect(observationVersion(true, 2_000)).toBeGreaterThan(observationVersion(true, 1_000))
    expect(Number.isSafeInteger(observationVersion(true, Date.parse('2100-01-01')))).toBe(true)
  })
})

describe('JourneyBook', () => {
  it('awaits a message where it goes and where it passes through, until finalized receipts', () => {
    const book = new JourneyBook()
    book.note([sent({ chain: 'polkadot:2034', originChain: 'polkadot:2034', destChain: 'ethereum:1', detail: { via: 'polkadot:1000' } })])
    expect([...book.awaitedOn('polkadot:1000').keys()]).toEqual(['0xaa'])
    expect([...book.awaitedOn('ethereum:1').keys()]).toEqual(['0xaa'])
    book.note([received({ chain: 'polkadot:1000', finalized: false })])
    expect(book.awaitedOn('polkadot:1000').size).toBe(1)
    book.note([received({ chain: 'polkadot:1000' })])
    expect(book.awaitedOn('polkadot:1000').size).toBe(0)
    expect(book.awaitedOn('ethereum:1').size).toBe(1)
  })

  it('knows a message by its hash as well, on the chain that gets it as sent', () => {
    const book = new JourneyBook()
    book.note([sent({ chain: 'polkadot:2034', originChain: 'polkadot:2034', destChain: 'polkadot:2094', detail: { messageHash: '0xcc' } })])
    const awaited = book.awaitedOn('polkadot:2094')
    expect([...awaited]).toEqual([['0xaa', '0xaa'], ['0xcc', '0xaa']])
    const processed = { name: 'MessageQueue.Processed', args: { id: '0xcc', success: true }, extrinsicIndex: null, index: 7 }
    expect(receiptFacts({ height: 5, hash: '0x5', timeMs: 9, events: [processed] }, 'polkadot:2094', awaited, true))
      .toMatchObject([{ journeyId: '0xaa', stage: 'received', chain: 'polkadot:2094', eventIndex: 7, ok: true }])

    book.note([sent({ journeyId: '0xbb', chain: 'polkadot:2034', originChain: 'polkadot:2034', destChain: 'ethereum:1', detail: { via: 'polkadot:1000', messageHash: '0xdd' } })])
    expect(book.awaitedOn('polkadot:1000').get('0xdd')).toBe('0xbb')
    expect(book.awaitedOn('ethereum:1').has('0xdd')).toBe(false)
  })

  it('keeps the earliest start, forgets a dropped one and stops waiting eventually', () => {
    const book = new JourneyBook()
    book.note([sent({ blockTimeMs: 5_000 }), sent({ chain: 'ethereum:1', originChain: 'ethereum:1', protocol: 'snowbridge', blockTimeMs: 1_000 })])
    expect(book.journeys()[0].originChain).toBe('ethereum:1')
    book.prune(1_000 + 4 * 86_400_000)
    expect(book.journeys()).toHaveLength(0)
    book.note([sent(), sent({ dropped: true })])
    expect(book.journeys()).toHaveLength(0)
  })
})

describe('GuardianWatch', () => {
  it('polls until the message is attested and the late signers are in, then stops', async () => {
    let now = 1_000_000
    const book = new JourneyBook()
    book.note([sent({ journeyId: '2/ab/1', protocol: 'wormhole', originChain: 'ethereum:1', blockTimeMs: now })])
    let signers = 0
    const scan = {
      signatures: vi.fn(async () => Array.from({ length: signers }, (_, i) => observation({ journeyId: '2/ab/1', stage: 'signature', chain: 'ethereum:1', protocol: 'wormhole', blockTimeMs: now, sub: `0x${i}` }))),
      vaa: vi.fn(async () => signers >= 13 ? observation({ journeyId: '2/ab/1', stage: 'vaa', chain: 'ethereum:1', protocol: 'wormhole', blockTimeMs: now }) : null),
    }
    const guardians = new GuardianWatch(scan, book, () => now)
    expect(await guardians.tick()).toHaveLength(0)
    await guardians.tick()
    expect(scan.signatures).toHaveBeenCalledTimes(1)
    now += 60_000; signers = 13
    expect((await guardians.tick()).filter(f => f.stage === 'vaa')).toHaveLength(1)
    now += 60_000; signers = 19
    expect(await guardians.tick()).toHaveLength(19)
    now += 60_000
    expect(await guardians.tick()).toHaveLength(0)
    expect(scan.vaa).toHaveBeenCalledTimes(2)
  })
})

describe('reading a chain\'s past', () => {
  it('finds a height by time in few reads, across a change of block time', async () => {
    // 12-second blocks up to 1,000,000, then 6-second blocks.
    const timeOf = (h: number): number => h <= 1_000_000 ? h * 12_000 : 1_000_000 * 12_000 + (h - 1_000_000) * 6_000
    let reads = 0
    const clock = new BlockClock(async h => { reads++; return timeOf(h) })
    await clock.sample(3_000_000)
    await clock.sample(1)
    const target = timeOf(1_234_567) + 2_000
    const height = await clock.heightAt(target)
    expect(timeOf(height)).toBeLessThanOrEqual(target)
    expect(target - timeOf(height)).toBeLessThanOrEqual(15_000)
    expect(reads).toBeLessThan(25)
    const before = reads
    await clock.heightAt(target + 1_000)
    expect(reads - before).toBeLessThanOrEqual(2)
    expect(await clock.heightAt(0)).toBe(1)
    expect(await clock.heightAt(timeOf(3_000_000) + 1e9)).toBe(3_000_000)
  })

  it('reads every block up to the asked moment, though the clock may answer early', async () => {
    const timeOf = (h: number): number => h * 6_000
    const rpc = { batch: async (calls: [string, number[]][]) => calls.map(([, [h]]) => `0x${h}`) }
    const history = new ChainHistory('polkadot:2030', rpc as unknown as RpcPool)
    const clock = new BlockClock(async h => timeOf(h))
    for (const h of [1, 9_990, 9_998, 20_000]) await clock.sample(h)
    Object.assign(history, { clock, keys: { outbound: '', upward: '', events: '', now: '' } })
    const read: number[] = []
    const { blocks } = history as unknown as { blocks: (w: { fromMs: number; toMs: number }[], batch: number) => AsyncGenerator<{ height: number }[]> }
    for await (const part of blocks.call(history, [{ fromMs: timeOf(9_990), toMs: timeOf(10_000) }], 5)) read.push(...part.map(b => b.height))
    expect(read).toEqual(expect.arrayContaining([9_999, 10_000]))
    expect(new Set(read).size).toBe(read.length)
  })

  it('reads the blocks shared by neighbouring transfers once', () => {
    expect(mergeWindows([{ fromMs: 50, toMs: 90 }, { fromMs: 0, toMs: 60 }, { fromMs: 200, toMs: 210 }])).toEqual([{ fromMs: 0, toMs: 90 }, { fromMs: 200, toMs: 210 }])
  })
})

describe('CrosschainStore', () => {
  it('writes a repeated fact once, a changed one again, and keeps a failed batch', async () => {
    const inserted: Record<string, unknown>[][] = []
    let fail = false
    const client = { insert: vi.fn(async ({ values }: { values: Record<string, unknown>[] }) => { if (fail) throw new Error('down'); inserted.push(values) }) }
    const store = new CrosschainStore(client as never, () => 5_000)
    store.add([sent()]); store.add([sent()])
    await store.flush()
    store.add([sent()])
    await store.flush()
    expect(inserted).toHaveLength(1)
    fail = true
    store.add([sent({ finalized: true })])
    await expect(store.flush()).rejects.toThrow('down')
    fail = false
    await store.flush()
    expect(inserted[1]).toEqual([observationRow(sent({ finalized: true }), 5_000)])
    expect(inserted[1][0]).toMatchObject({ block_time: '1970-01-01 00:00:01.000', finalized: 1, assets: '[]' })
  })
})

describe('what the store cannot take', () => {
  const row = (id: string): Observation => sent({ journeyId: id })
  const storeWith = (insert: (values: { journey_id: string }[]) => void) => {
    const written: string[] = []
    const said: string[] = []
    const client = { insert: async ({ values }: { values: { journey_id: string }[] }) => { insert(values); written.push(...values.map(v => v.journey_id)) } }
    return { store: new CrosschainStore(client as never, () => 5_000, m => said.push(m)), written, said }
  }

  it('leaves out a fact with an impossible time and keeps its neighbours', async () => {
    const { store, written, said } = storeWith(() => {})
    store.add([row('0x1'), sent({ journeyId: '0x2', blockTimeMs: Number.NaN }), sent({ journeyId: '0x3', blockTimeMs: Date.parse('2290-01-01') }), row('0x4')])
    await store.flush()
    expect(written).toEqual(['0x1', '0x4'])
    expect(said).toHaveLength(2)
  })

  it('leaves out only the row the server refuses', async () => {
    const { store, written, said } = storeWith(values => {
      if (values.some(v => v.journey_id === '0x5')) throw Object.assign(new Error('no'), { type: 'INCORRECT_DATA' })
    })
    store.add(Array.from({ length: 9 }, (_, i) => row(`0x${i}`)))
    await store.flush()
    expect(written).toEqual(['0x0', '0x1', '0x2', '0x3', '0x4', '0x6', '0x7', '0x8'])
    expect(said).toHaveLength(1)
  })

  it('waits for the facts queued while another insert runs', async () => {
    let open = (): void => {}
    const written: string[] = []
    const client = { insert: async ({ values }: { values: { journey_id: string }[] }) => {
      if (!written.length) await new Promise<void>(resolve => { open = resolve })
      written.push(...values.map(v => v.journey_id))
    } }
    const store = new CrosschainStore(client as never, () => 5_000)
    store.add([row('0x1')])
    const first = store.flush()
    await Promise.resolve(); await Promise.resolve()
    store.add([row('0x2')])
    const second = store.flush()
    open()
    await Promise.all([first, second])
    expect(written).toEqual(['0x1', '0x2'])
  })
})

describe('an EVM reader over endpoints that disagree', () => {
  const block = (n: number) => ({ number: '0x' + n.toString(16), timestamp: '0x1' })
  const reader = (heads: Record<string, () => { latest: number; final: number; own: number }>) => {
    const reads: string[] = []
    const answer = (url: string, method: string, params: unknown[]): unknown => {
      const h = heads[url]()
      if (method === 'eth_getBlockByNumber') return block(params[0] === 'latest' ? h.latest : h.final)
      if (method === 'eth_blockNumber') return '0x' + h.own.toString(16)
      if (method === 'eth_getLogs') { reads.push(`${url} ${Number((params[0] as { toBlock: string }).toBlock)}`); return [] }
      return null
    }
    const fetchImpl = (async (url: unknown, init: unknown) => {
      const body = JSON.parse(String((init as RequestInit).body)) as { id: number; method: string; params: unknown[] } | { id: number; method: string; params: unknown[] }[]
      const one = (c: { id: number; method: string; params: unknown[] }) => ({ id: c.id, result: answer(String(url), c.method, c.params) })
      return new Response(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)))
    }) as unknown as typeof fetch
    const follower = new EvmFollower({
      chain: 'ethereum:1', rpc: new RpcPool(Object.keys(heads), { fetchImpl }), cursor: 90, range: 1_000, maxCatchUp: 100_000, transceivers: new Transceivers(),
      ctx: { book: new JourneyBook(), emit: () => {}, now: () => 0, log: () => {}, stopped: () => false },
    })
    return { follower, reads }
  }

  it('takes a final range only from an endpoint that has it', async () => {
    const { follower, reads } = reader({
      'https://behind': () => ({ latest: 100, final: 100, own: 95 }), 'https://current': () => ({ latest: 100, final: 100, own: 100 }),
    })
    await follower.tick()
    expect(reads).toEqual(['https://behind 100', 'https://current 100'])
    expect(follower.status.height).toBe(100)
  })

  it('does not follow one endpoint to a head no chain could have reached', async () => {
    let head = 100
    const { follower } = reader({ 'https://one': () => ({ latest: head, final: head, own: head }) })
    await follower.tick()
    head = 50_000_000
    await expect(follower.tick()).rejects.toThrow('implausible head')
    head = 101
    await follower.tick()
    expect(follower.status.height).toBe(101)
  })
})

describe('a block that cannot be read', () => {
  it('is passed after a few tries, but never because the chain did not answer', async () => {
    const said: string[] = []
    const blocks = new UnreadableBlocks(m => said.push(m))
    const bad = () => blocks.read('polkadot:1000', 7, '0x7', async () => { throw new Error('unknown type') })
    await expect(bad()).rejects.toThrow('unknown type')
    await expect(bad()).rejects.toThrow('unknown type')
    expect(await bad()).toBeNull()
    expect(said).toEqual(['polkadot:1000: block 7 cannot be read, going on without it: unknown type'])
    for (let i = 0; i < 5; i++) {
      await expect(blocks.read('polkadot:1000', 8, '0x8', async () => { throw new RpcUnavailable('down') })).rejects.toThrow('down')
    }
  })
})

describe('MissedReceipts', () => {
  it('spends an attempt only on a message it could look for', async () => {
    const book = new JourneyBook()
    book.note([sent({ blockTimeMs: 0 })])
    let asked = 0
    const down = { call: async () => { asked++; throw new RpcUnavailable('down') } } as unknown as RpcPool
    const missed = new MissedReceipts(new Map([['polkadot:2034', down]]), book, () => 40 * 60_000)
    for (let i = 0; i < 4; i++) expect(await missed.tick()).toEqual([])
    expect(asked).toBe(4)
  })
})

describe('the Wormhole history walk', () => {
  it('covers the whole span in windows no longer than the service answers, newest first', () => {
    const windows = dateWindows(Date.parse('2026-07-01T00:00:00Z'), Date.parse('2026-07-16T00:00:00Z'), 7 * 86_400_000)
    expect(windows.map(w => `${w.from.slice(0, 10)}/${w.to.slice(0, 10)}`)).toEqual(['2026-07-09/2026-07-16', '2026-07-02/2026-07-09', '2026-07-01/2026-07-02'])
  })
})

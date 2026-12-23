import { describe, expect, it } from 'vitest'
import { namedSends, runBackfill, type BackfillOptions } from '../../src/crosschain/backfill.js'
import { JourneyBook } from '../../src/crosschain/book.js'
import { TOPIC, WORMHOLE_CORE, type EvmLog } from '../../src/crosschain/evm.js'
import { EvmFollower } from '../../src/crosschain/followEvm.js'
import type { RpcCall, RpcPool } from '../../src/crosschain/rpc.js'
import { helperCaller, sendHelpers } from '../../src/crosschain/sendHelpers.js'
import { CrosschainStore, observationRow } from '../../src/crosschain/store.js'
import { outboundFacts, type SubstrateBlock } from '../../src/crosschain/substrate.js'
import { Transceivers } from '../../src/crosschain/transceivers.js'
import { observationVersion, type Observation } from '../../src/crosschain/types.js'
import { operationFacts } from '../../src/crosschain/wormholescan.js'

const HELPER = sendHelpers().find(h => h.chain === 'ethereum:1')!.address
const PERSON = `0x${'a1'.repeat(20)}`
const WALLET = `0x${'5a'.repeat(20)}` // a contract, or a delegated account: either way somebody's
const RELAYER = `0x${'0e'.repeat(20)}`
const EMITTER = `${'0'.repeat(24)}${'ee'.repeat(20)}`
const TX = `0x${'7a'.repeat(32)}`
const BLOCK = `0x${'b0'.repeat(32)}`
const SENT_AT = 1_797_934_000

const word = (h: string | number): string => (typeof h === 'number' ? h.toString(16) : h.replace(/^0x/, '')).padStart(64, '0')
const ntt = (sender: string): string => ['9945ff10', word('aa'), word('bb'), '0091', word(7), word(sender), '004f', '994e5454', '06', (5_000_000).toString(16).padStart(16, '0'), word('cc'), word(PERSON), '0049'].join('')
const published = (sender: string, height = 100): EvmLog => {
  const payload = ntt(sender)
  return {
    address: WORMHOLE_CORE['ethereum:1'], topics: [TOPIC.wormholePublished, `0x${EMITTER}`],
    data: `0x${word(9)}${word(0)}${word(128)}${word(1)}${word(payload.length / 2)}${payload}${'0'.repeat(64 - payload.length % 64)}`,
    blockNumber: `0x${height.toString(16)}`, blockHash: BLOCK, transactionHash: TX, logIndex: '0x3',
  }
}
const paid = (from: string, to: string): EvmLog => ({ ...published(from), topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', `0x${word(from)}`, `0x${word(to)}`], data: `0x${word(5)}` })
const peers = new Transceivers(new Map([[2, [EMITTER]]]))
const ID = `2/${EMITTER}/9`

/** A signed message as Wormholescan lists it: one guardian's signature, then the body. */
const operation = (sender: string, from: string): unknown => {
  const body = [SENT_AT.toString(16).padStart(8, '0'), '00000000', '0002', EMITTER, (9).toString(16).padStart(16, '0'), '01', ntt(sender)].join('')
  return { id: ID, vaa: { raw: Buffer.from(`010000000801${'00'.repeat(66)}${body}`, 'hex').toString('base64') }, sourceChain: { timestamp: new Date(SENT_AT * 1000).toISOString(), from, transaction: { txHash: TX } } }
}

describe('who called a send helper', () => {
  it('is the signer who called it, and else the one account it took the tokens from', () => {
    expect(helperCaller({ from: PERSON.toUpperCase().replace('0X', '0x'), to: HELPER, logs: [] }, HELPER)).toBe(PERSON)
    // A smart wallet called it: its owner or relayer signed, but the tokens were the wallet's.
    const bySafe = { from: RELAYER, to: WALLET, logs: [paid(WALLET, HELPER), paid(HELPER, `0x${'cd'.repeat(20)}`)] }
    expect(helperCaller(bySafe, HELPER)).toBe(WALLET)
    expect(helperCaller({ ...bySafe, logs: [] }, HELPER)).toBe('')
    expect(helperCaller({ ...bySafe, logs: [paid(WALLET, HELPER), paid(PERSON, HELPER)] }, HELPER)).toBe('')
  })
})

describe('the sender Wormholescan states', () => {
  const sentBy = (sender: string, from: string): Observation => operationFacts(operation(sender, from), peers)[0]

  it('is the signer behind a helper, and nobody where the signer is not named', () => {
    expect(sentBy(HELPER, PERSON)).toMatchObject({ journeyId: ID, sender: PERSON, detail: { helper: HELPER, senderNative: PERSON } })
    expect(sentBy(HELPER, '').sender).toBe('')
  })
  it('stays the message\'s own for a smart wallet, an ordinary one and a relay contract', () => {
    for (const sender of [WALLET, PERSON, '0xa72e2bf29c840eb93adbb9ee1aa41580f01c9944']) {
      expect(sentBy(sender, RELAYER).sender).toBe(sender)
      expect(sentBy(sender, RELAYER).detail).not.toHaveProperty('helper')
    }
  })
})

describe('a chain\'s own reader', () => {
  function chain(o: { log: EvmLog; receipt: () => unknown }) {
    const state = { head: 100, final: 90, now: SENT_AT * 1000 + 20_000 }
    const asked: string[] = []
    const answer = ([method, params]: RpcCall): unknown => {
      asked.push(method)
      const [first] = params as [{ fromBlock: string; toBlock: string } & string]
      if (method === 'eth_getBlockByNumber') return { number: `0x${(first === 'latest' ? state.head : state.final).toString(16)}` }
      if (method === 'eth_getBlockByHash') return { timestamp: `0x${SENT_AT.toString(16)}` }
      if (method === 'eth_blockNumber') return `0x${state.head.toString(16)}`
      if (method === 'eth_getLogs') return Number(first.fromBlock) <= 100 && Number(first.toBlock) >= 100 ? [o.log] : []
      return o.receipt()
    }
    const rpc = { batch: async (calls: readonly RpcCall[]) => calls.map(answer), call: async (m: string, p: unknown[]) => answer([m, p]) } as unknown as RpcPool
    const written: Observation[] = []
    const follower = new EvmFollower({
      chain: 'ethereum:1', rpc, cursor: 90, range: 1_000, maxCatchUp: 1_000, transceivers: peers,
      ctx: { book: new JourneyBook(), emit: facts => { written.push(...facts) }, now: () => state.now, log: () => {}, stopped: () => false },
    })
    return { state, asked, written, follower }
  }

  it('shows the transfer before it asks who called the helper, then names them', async () => {
    const c = chain({ log: published(HELPER), receipt: () => { expect(c.written.map(f => f.sender)).toEqual(['']); return { from: PERSON, to: HELPER, logs: [] } } })
    await c.follower.tick()
    expect(c.written.map(f => [f.sender, f.finalized])).toEqual([['', false], [PERSON, false]])
    // Once final it is stated again, by the same name and without another question.
    c.state.head = c.state.final = 110
    await c.follower.tick()
    expect(c.written.at(-1)).toMatchObject({ sender: PERSON, finalized: true, detail: { helper: HELPER } })
    expect(c.asked.filter(m => m === 'eth_getTransactionReceipt')).toHaveLength(1)
  })

  it('goes on when the receipt cannot be read, and asks again at the next tick', async () => {
    let up = false
    const c = chain({ log: published(HELPER), receipt: () => { if (!up) throw new Error('down'); return { from: PERSON, to: HELPER, logs: [] } } })
    await c.follower.tick()
    expect(c.written.map(f => f.sender)).toEqual([''])
    up = true
    await c.follower.tick()
    expect(c.written.map(f => f.sender)).toEqual(['', PERSON])
    await c.follower.tick()
    expect(c.written).toHaveLength(2)
  })

  it('takes any other sender as the message has it, without asking', async () => {
    const c = chain({ log: published(WALLET), receipt: () => { throw new Error('not asked for') } })
    await c.follower.tick()
    expect(c.written.map(f => f.sender)).toEqual([WALLET])
    expect(c.asked).not.toContain('eth_getTransactionReceipt')
  })
})

describe('the backfill of helped transfers', () => {
  const stored = (over: Partial<Observation> = {}): Observation => ({
    ...operationFacts(operation(HELPER, PERSON), peers)[0], sender: HELPER, detail: { nttMessageId: '0x07', senderNative: PERSON }, ...over,
  })

  it('names the stored sends and adds the chain\'s own reading where there is none', () => {
    const receipt = { from: PERSON, to: HELPER, logs: [published(HELPER)] }
    const [named, own, ...rest] = namedSends([stored()], receipt, peers)
    expect(rest).toEqual([])
    expect(named).toMatchObject({ sub: 'wormholescan', sender: PERSON, detail: { helper: HELPER, senderNative: PERSON } })
    expect(own).toMatchObject({ journeyId: ID, sub: '', sender: PERSON, blockHeight: 100, blockTimeMs: SENT_AT * 1000, finalized: true })
    expect(namedSends([stored(), stored({ sub: '' })], receipt, peers).map(f => f.sub)).toEqual(['wormholescan', ''])
  })
  it('takes Wormholescan\'s signer without a receipt, and leaves alone what nobody names', () => {
    expect(namedSends([stored({ sub: '', detail: {} }), stored()], null, peers).map(f => f.sender)).toEqual([PERSON, PERSON])
    expect(namedSends([stored({ detail: {} })], null, peers)).toEqual([])
  })

  it('finds nothing left to do on a second run, and writes nothing when dry', async () => {
    const table = new Map<string, Record<string, unknown>>()
    const put = (row: Record<string, unknown>): void => {
      const key = [row.journey_id, row.stage, row.chain, row.sub].join('|')
      if (Number(table.get(key)?.version ?? 0) <= Number(row.version)) table.set(key, row)
    }
    put(observationRow(stored(), 1))
    let inserts = 0
    const client = {
      query: async ({ query }: { query: string }) => ({ json: async () => {
        if (query.includes('wormhole_ntt_logs')) return [{ chain: 2, emitter: EMITTER }]
        if (!query.includes('AS h')) return []
        return [...table.values()].filter(r => r.sender === HELPER || (r.sender === '' && String(r.detail).includes('"helper"'))).map(r => ({ ...r, t: SENT_AT * 1000 }))
      } }),
      insert: async ({ values }: { values: Record<string, unknown>[] }) => { inserts++; values.forEach(put) },
    }
    const said: string[] = []
    const run = (dryRun: boolean): Promise<void> => runBackfill('senders', {
      client, urls: new Map(), hydrationUrl: 'http://192.0.2.1', wormholescanUrl: '', log: (m: string) => said.push(m), signal: new AbortController().signal,
      dryRun, fromBlock: 0, toBlock: 0, since: '', until: '', chain: '', paceMs: 0,
    } as unknown as BackfillOptions)
    await run(true)
    expect(inserts).toBe(0)
    expect(said).toEqual(['ethereum:1: 0 senders from the chain, 1 from Wormholescan, 0 still unknown', 'backfill senders: 1 facts (dry run, nothing written)'])
    await run(false)
    const once = JSON.stringify([...table.values()])
    expect([...table.values()].map(r => r.sender)).toEqual([PERSON])
    await run(false)
    expect(inserts).toBe(1)
    expect(JSON.stringify([...table.values()])).toBe(once)
  })
})

describe('the store', () => {
  it('writes only the last of two readings of one fact queued together', async () => {
    const rows: Record<string, unknown>[] = []
    const store = new CrosschainStore({ insert: async ({ values }: { values: Record<string, unknown>[] }) => { rows.push(...values) } } as never, () => SENT_AT * 1000)
    const [unnamed] = operationFacts(operation(HELPER, ''), peers)
    store.add([unnamed, { ...unnamed, sender: PERSON }, { ...unnamed, finalized: false }])
    await store.flush()
    expect(rows.map(r => [r.sender, r.version])).toEqual([[PERSON, observationVersion(true, SENT_AT * 1000)], ['', SENT_AT * 1000]])
  })
})

describe('a message BridgeHub delivered', () => {
  it('is not sent by the relayer who signed its transaction', () => {
    const signed = { decodeExtrinsic: () => ({ signature: { address: { value: `0x${'1e'.repeat(32)}` } } }) } as never
    const message = { recipient: 2034, hash: '0xaa', message: { __kind: 'V4', value: [] } }
    const block: SubstrateBlock = {
      height: 5, hash: '0x05', timeMs: 1, extrinsics: ['0x00'],
      events: [{ name: 'XcmpQueue.XcmpMessageSent', args: { messageHash: '0xaa' }, extrinsicIndex: 0, index: 1 }],
    }
    const senderOn = (chain: string): string[] => outboundFacts(signed, block, chain, [message], true).map(f => f.sender)
    expect(senderOn('polkadot:1002')).toEqual([''])
    expect(senderOn('polkadot:2030')).toEqual([`0x${'1e'.repeat(32)}`])
  })
})

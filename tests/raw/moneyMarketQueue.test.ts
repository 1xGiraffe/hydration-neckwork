import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { RpcClient } from '@subsquid/rpc-client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  moneyMarketEthCallBatch,
  readMoneyMarketThrough,
  snapshotMoneyMarketPositions,
} from '../../src/raw/moneyMarket.ts'
import { MoneyMarketQueue } from '../../src/raw/moneyMarketQueue.ts'

interface Call { id: number | string; method: string; params: Array<{ to?: string; data?: string }> }
type Member = Record<string, unknown>

const word = (n: number) => n.toString(16).padStart(64, '0')
const POSITION = `0x${[1000, 200, 800, 7000, 4000, 3].map(word).join('')}`
const user = (n: number) => `0x${n.toString(16).padStart(40, '0')}`
const isMoneyMarket = (body: Call | Call[]) => (Array.isArray(body) ? body[0] : body).method === 'eth_call'

// A node that takes `slots` requests at once and refuses the next one with 429.
class FakeNode {
  server!: Server
  url = ''
  open = 0
  openMoneyMarket = 0
  maxOpen = 0
  maxMoneyMarket = 0
  refused = 0
  readonly order: string[] = []
  slots = 4
  private heldMethod: string | null = null
  private held: Promise<void> | null = null
  answer: (call: Call) => Member | null = call => ({ result: call.method === 'eth_call' ? POSITION : '0x00' })
  intercept: ((body: Call | Call[], res: ServerResponse) => boolean) | null = null

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      let text = ''
      req.on('data', part => { text += part })
      req.on('end', () => {
        const body = JSON.parse(text) as Call | Call[]
        if (this.open >= this.slots) {
          this.refused++
          res.writeHead(429, { 'content-type': 'text/html' }).end('<html>')
          return
        }
        const moneyMarket = isMoneyMarket(body)
        this.order.push(Array.isArray(body) ? body[0].method : body.method)
        this.open++
        if (moneyMarket) this.openMoneyMarket++
        this.maxOpen = Math.max(this.maxOpen, this.open)
        this.maxMoneyMarket = Math.max(this.maxMoneyMarket, this.openMoneyMarket)
        setTimeout(async () => {
          if ((Array.isArray(body) ? body[0] : body).method === this.heldMethod) await this.held
          this.open--
          if (moneyMarket) this.openMoneyMarket--
          if (this.intercept?.(body, res)) return
          const members = (Array.isArray(body) ? body : [body]).flatMap(call => {
            const member = this.answer(call)
            return member == null ? [] : [{ jsonrpc: '2.0', id: call.id, ...member }]
          })
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify(Array.isArray(body) ? members : members[0] ?? {}))
        }, 5)
      })
    })
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve))
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  /** Leaves every request of a method unanswered until the returned function is called. */
  hold(method: string): () => void {
    let answerAll = () => {}
    this.heldMethod = method
    this.held = new Promise(resolve => { answerAll = resolve })
    return answerAll
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections()
    await new Promise(resolve => this.server.close(resolve))
  }
}

const ENV = ['RPC_URL', 'RAW_MONEY_MARKET_ETH_CALL_TIMEOUT_MS', 'RAW_MONEY_MARKET_BATCH_SIZE']
const savedEnv = Object.fromEntries(ENV.map(key => [key, process.env[key]]))
let node: FakeNode
let client: RpcClient

beforeEach(async () => {
  node = new FakeNode()
  await node.start()
  process.env.RPC_URL = node.url
  client = new RpcClient({ url: node.url, capacity: 4, maxBatchCallSize: 100, retryAttempts: Number.MAX_SAFE_INTEGER, log: null })
})

afterEach(async () => {
  readMoneyMarketThrough(null)
  client.close()
  await node.stop()
  for (const key of ENV) {
    if (savedEnv[key] == null) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
})

/** A client like the follower's, and what it logs when it pauses. */
function loggingClient(): { logged: RpcClient; warnings: string[] } {
  const warnings: string[] = []
  const log = { isDebug: () => false, isWarn: () => true, debug: () => {}, warn: (message: unknown) => { warnings.push(String(message)) } }
  const logged = new RpcClient({ url: node.url, capacity: 4, retryAttempts: Number.MAX_SAFE_INTEGER, log: log as never })
  return { logged, warnings }
}

function positionsOf(users: string[]) {
  return snapshotMoneyMarketPositions(users, 15_000_000, '2026-10-10 10:00:00', 'rpc', {
    evidenceFor: () => ({ trigger: 'cadence' }), warningSourceKind: 'trigger_snapshot',
  })
}

describe('the live follower\'s one RPC queue', () => {
  it('stays within four open requests, three of them money-market reads, with every reader busy', async () => {
    process.env.RAW_MONEY_MARKET_BATCH_SIZE = '2'
    readMoneyMarketThrough(new MoneyMarketQueue(client, 4))
    const users = Array.from({ length: 24 }, (_, i) => user(i + 1))
    const reads = [
      positionsOf(users),
      positionsOf(users),
      ...Array.from({ length: 10 }, () => moneyMarketEthCallBatch([{ to: user(1), data: '0x01' }], 15_000_000)),
      ...Array.from({ length: 20 }, () => client.call('state_getStorageAt', ['0x00'])),
    ]
    await Promise.all(reads)
    expect(node.refused).toBe(0)
    expect(node.maxOpen).toBe(4)
    expect(node.maxMoneyMarket).toBe(3)
  })

  it('answers the finality poll while money-market reads fill every slot they may have', async () => {
    process.env.RAW_MONEY_MARKET_BATCH_SIZE = '1'
    const answerAll = node.hold('eth_call')
    readMoneyMarketThrough(new MoneyMarketQueue(client, 4))
    const users = Array.from({ length: 12 }, (_, i) => user(i + 1))
    const reads = Promise.all([positionsOf(users), positionsOf(users)])
    await vi.waitFor(() => expect(node.openMoneyMarket).toBeGreaterThanOrEqual(3))
    await client.call('chain_getFinalizedHead')
    expect(node.openMoneyMarket).toBe(3)
    answerAll()
    expect((await reads).flatMap(read => read.warnings)).toEqual([])
  })

  it('serves the poll and block reads ahead of queued money-market reads', async () => {
    const single = new RpcClient({ url: node.url, capacity: 1, log: null })
    readMoneyMarketThrough(new MoneyMarketQueue(single, 1))
    const answerRunning = node.hold('state_getStorageAt')
    const running = single.call('state_getStorageAt', ['0x00'])
    await vi.waitFor(() => expect(node.open).toBe(1))
    const reads = moneyMarketEthCallBatch([{ to: user(1), data: '0x01' }], 15_000_000)
    // The read is in the client's queue before the others are asked for.
    await new Promise(resolve => setImmediate(resolve))
    const block = single.batchCall([{ method: 'chain_getBlock' }, { method: 'chain_getBlock' }], { priority: 15_000_000 })
    const poll = single.call('chain_getFinalizedHead')
    answerRunning()
    await Promise.all([running, reads, block, poll])
    expect(node.order).toEqual(['state_getStorageAt', 'chain_getFinalizedHead', 'chain_getBlock', 'eth_call'])
    single.close()
  })

  it.each([
    ['refused', '20000', (res: ServerResponse) => { res.writeHead(429).end() }],
    ['unanswered', '30', () => {}],
  ])('keeps polling without a pause while every money-market read is %s', async (_name, timeoutMs, reject) => {
    process.env.RAW_MONEY_MARKET_ETH_CALL_TIMEOUT_MS = timeoutMs
    let rejected = 0
    node.intercept = (body, res) => {
      if (!isMoneyMarket(body) || rejected >= 9) return false
      rejected++
      reject(res)
      return true
    }
    const { logged, warnings } = loggingClient()
    readMoneyMarketThrough(new MoneyMarketQueue(logged, 4))
    let reading = true
    const reads = Promise.allSettled(Array.from({ length: 9 }, (_, i) =>
      moneyMarketEthCallBatch([{ to: user(i + 1), data: '0x01' }], 15_000_000))).finally(() => { reading = false })
    while (reading) await logged.call('chain_getFinalizedHead')
    await reads
    expect(rejected).toBe(9)
    expect(warnings).toEqual([])
    logged.close()
  })

  it('still pauses the client when the node refuses the poll itself', async () => {
    let refusals = 0
    node.intercept = (_body, res) => {
      if (refusals >= 2) return false
      refusals++
      res.writeHead(429).end()
      return true
    }
    const { logged, warnings } = loggingClient()
    new MoneyMarketQueue(logged, 4)
    await logged.call('chain_getFinalizedHead')
    expect(warnings).toContain('will pause new requests for 10ms')
    expect(warnings).toContain('will pause new requests for 100ms')
    logged.close()
  })

  it('does not hold a slot while a refused read waits to ask again', async () => {
    let refusals = 0
    node.intercept = (body, res) => {
      if (!isMoneyMarket(body) || refusals >= 1) return false
      refusals++
      res.writeHead(429).end()
      return true
    }
    // One money-market slot: the second read can only pass if the first gave its slot back.
    readMoneyMarketThrough(new MoneyMarketQueue(client, 2))
    const done: string[] = []
    const first = moneyMarketEthCallBatch([{ to: user(1), data: '0x01' }], 1).then(() => done.push('first'))
    const second = moneyMarketEthCallBatch([{ to: user(2), data: '0x02' }], 1).then(() => done.push('second'))
    await Promise.all([first, second])
    expect(done).toEqual(['second', 'first'])
  })
})

// The processor's own block source and client, with the endpoint the live follower gives them.
describe('the finality poll of the raw follower beside its money-market reads', () => {
  it('asks once for a head that stands still, with every money-market slot taken', async () => {
    process.env.RAW_MONEY_MARKET_BATCH_SIZE = '1'
    const head = `0x${'ab'.repeat(32)}`
    node.answer = call => ({
      result: call.method === 'eth_call' ? POSITION : call.method === 'chain_getHeader' ? { number: '0x64' } : head,
    })
    const { rawProcessor } = await import('../../src/raw/processor.ts')
    const { config } = await import('../../src/config.ts')
    rawProcessor.setRpcEndpoint({ url: node.url, capacity: 4 })
    const internals = rawProcessor as unknown as {
      getChain(): { rpc: RpcClient }
      getRpcDataSource(): { getFinalizedHeight(): Promise<number> }
    }
    const { rpc } = internals.getChain()
    const answerAll = node.hold('eth_call')
    readMoneyMarketThrough(new MoneyMarketQueue(rpc, 4))
    const users = Array.from({ length: 12 }, (_, i) => user(i + 1))
    const reads = Promise.all([positionsOf(users), positionsOf(users)])
    await vi.waitFor(() => expect(node.openMoneyMarket).toBe(3))

    const source = internals.getRpcDataSource()
    for (let poll = 0; poll < 3; poll++) {
      // Asked again within the poll interval, the follower answers itself (rpc/finalityBeat.ts).
      if (poll > 0) await new Promise(resolve => setTimeout(resolve, config.RPC_HEAD_POLL_MS))
      expect(await source.getFinalizedHeight()).toBe(100)
    }
    expect(node.order.filter(method => method !== 'eth_call')).toEqual([
      'chain_getFinalizedHead', 'chain_getHeader', 'chain_getFinalizedHead', 'chain_getFinalizedHead',
    ])
    expect(node.openMoneyMarket).toBe(3)
    answerAll()
    await reads
    expect(node.refused).toBe(0)
    rpc.close()
  })
})

const refuse = (status: number, times: number) => () => {
  let left = times
  return (_body: unknown, res: ServerResponse): boolean => {
    if (left-- <= 0) return false
    res.writeHead(status, { 'content-type': 'text/html' }).end('<html>')
    return true
  }
}
const about = (n: number) => (call: Call) => String(call.params[0].data).includes(user(n).slice(2))
const answering = (n: number, member: Member | null) => (call: Call): Member | null =>
  about(n)(call) ? member : { result: POSITION }

const CASES: Array<[string, { answer?: (call: Call) => Member | null; intercept?: () => (body: Call | Call[], res: ServerResponse) => boolean; timeoutMs?: string }]> = [
  ['every read answered', {}],
  ['one call reverts', { answer: answering(2, { error: { code: 3, message: 'execution reverted' } }) }],
  ['one call errors as a busy node would', { answer: answering(2, { error: { code: 429, message: 'rate limit exceeded' } }) }],
  ['one contract not deployed', { answer: answering(2, { result: '0x' }) }],
  ['one member null', { answer: answering(2, { result: null }) }],
  ['one member missing', { answer: answering(2, null) }],
  ['no member answered', { answer: () => null }],
  ['server error', { intercept: refuse(500, 1_000) }],
  ['bad gateway', { intercept: refuse(502, 1_000) }],
  ['busy, then answered', { intercept: refuse(429, 2) }],
  ['connection dropped', { intercept: () => (_body, res) => { res.destroy(); return true } }],
  ['no answer in time', { intercept: () => () => true, timeoutMs: '60' }],
]

// The reads of a bounded worker go out directly; the rows and warnings of the live follower
// must not differ from them, whatever the node answers.
describe('money-market reads give the same rows and warnings directly and through the queue', () => {
  async function outcome(users: string[]) {
    const { positions, warnings } = await positionsOf(users)
    const batch = await moneyMarketEthCallBatch(users.map(u => ({ to: u, data: `0x01${u.slice(2)}` })), 15_000_000)
      .catch((error: Error) => error.message)
    const sorted = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).sort()
    return { positions: sorted(positions), warnings: sorted(warnings), batch }
  }

  it.each(CASES.flatMap(([name, config]) => [[name, 3, config], [name, 1, config]] as const))('%s (%i holders)', async (_name, holders, config) => {
    // The lone holder is the one the odd answer is about.
    const users = holders === 1 ? [user(2)] : [user(1), user(2), user(3)]
    if (config.answer != null) node.answer = config.answer
    if (config.timeoutMs != null) process.env.RAW_MONEY_MARKET_ETH_CALL_TIMEOUT_MS = config.timeoutMs

    node.intercept = config.intercept?.() ?? null
    const direct = await outcome(users)
    node.intercept = config.intercept?.() ?? null
    readMoneyMarketThrough(new MoneyMarketQueue(client, 4))
    expect(await outcome(users)).toEqual(direct)
    expect(direct.positions.length + direct.warnings.length).toBeGreaterThan(0)
  }, 20_000)
})

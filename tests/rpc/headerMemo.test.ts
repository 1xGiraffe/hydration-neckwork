import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { SubstrateBatchProcessor } from '@subsquid/substrate-processor'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { withRememberedHeaders } from '../../src/rpc/headerMemo.ts'

// Runs the library's own processor, block source and HTTP client against a local
// node stand-in, so a library version that no longer takes the hook fails here.

const hashOf = (height: number) => `0x${height.toString(16).padStart(64, '0')}`

let server: Server
let url: string
let calls: string[]
let finalized: number
let best: number
let unknown: Set<string>

function answer(method: string, params: unknown[]): unknown {
  if (method === 'chain_getFinalizedHead') return hashOf(finalized)
  if (method !== 'chain_getHeader') throw new Error(`unexpected ${method}`)
  if (params[0] == null) return { number: `0x${best.toString(16)}` }
  return unknown.has(params[0] as string) ? null : { number: `0x${BigInt(params[0] as string).toString(16)}` }
}

beforeEach(async () => {
  calls = []
  finalized = 100
  best = 110
  unknown = new Set()
  server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const payload = JSON.parse(body)
    const reply = [payload].flat().map(({ id, method, params }) => {
      calls.push(method)
      return { jsonrpc: '2.0', id, result: answer(method, params ?? []) }
    })
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(Array.isArray(payload) ? reply : reply[0]))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
  vi.unstubAllEnvs()
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
})

function follower() {
  const processor = withRememberedHeaders(new SubstrateBatchProcessor()).setRpcEndpoint({ url }) as any
  return { source: processor.getRpcDataSource(), client: processor.getChainRpcClient() }
}

describe('headers remembered by hash', () => {
  it('costs one request while the finalized head stands still and two when it moves', async () => {
    const { source } = follower()

    expect(await source.getFinalizedHeight()).toBe(100)
    expect(calls).toEqual(['chain_getFinalizedHead', 'chain_getHeader'])

    calls = []
    expect(await source.getFinalizedHeight()).toBe(100)
    expect(calls).toEqual(['chain_getFinalizedHead'])

    calls = []
    finalized = 101
    expect(await source.getFinalizedHeight()).toBe(101)
    expect(calls).toEqual(['chain_getFinalizedHead', 'chain_getHeader'])
  })

  it('always asks the node for the best block and for a block it did not know', async () => {
    const { client } = follower()

    expect(await client.call('chain_getHeader')).toEqual({ number: '0x6e' })
    best = 111
    expect(await client.call('chain_getHeader')).toEqual({ number: '0x6f' })

    unknown.add(hashOf(105))
    expect(await client.call('chain_getHeader', [hashOf(105)])).toBeNull()
    unknown.clear()
    expect(await client.call('chain_getHeader', [hashOf(105)])).toEqual({ number: '0x69' })
    expect(calls).toHaveLength(4)
  })

  it('forgets the oldest header rather than growing', async () => {
    const { client } = follower()
    for (let height = 1; height <= 200; height++) await client.call('chain_getHeader', [hashOf(height)])

    calls = []
    await client.call('chain_getHeader', [hashOf(200)])
    expect(calls).toEqual([])
    await client.call('chain_getHeader', [hashOf(1)])
    expect(calls).toEqual(['chain_getHeader'])
  })

  it('is how the price processor follows the head', async () => {
    vi.stubEnv('RPC_URL', url)
    const { processor } = await import('../../src/processor.ts')
    const source = (processor as any).getRpcDataSource()

    expect(await source.getFinalizedHeight()).toBe(100)
    expect(await source.getFinalizedHeight()).toBe(100)
    expect(calls).toEqual(['chain_getFinalizedHead', 'chain_getHeader', 'chain_getFinalizedHead'])
  })
})

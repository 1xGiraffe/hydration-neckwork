import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildMcpApp } from '../../src/mcp/app.ts'
import type { UpstreamClient } from '../../src/mcp/upstream.ts'

// One client must not take every upstream permit: its messages are bounded per
// minute and in flight, and both refusals are JSON-RPC errors with a 429.

const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' }
const call = (id: number) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'get_network_status', arguments: {} } })

let app: FastifyInstance | undefined
afterEach(async () => { await app?.close(); app = undefined; vi.unstubAllEnvs() })

describe('per-client limits on /mcp', () => {
  it('refuses a call past the in-flight bound until one finishes', async () => {
    vi.stubEnv('MCP_PER_CLIENT_IN_FLIGHT', '2')
    const held: Array<() => void> = []
    const upstream: UpstreamClient = { get: () => new Promise((_resolve, reject) => { held.push(() => reject(new Error('released'))) }) }
    app = await buildMcpApp({ logger: false, upstream })
    // inject() starts only once awaited, so each is chained to start it now.
    const a = app.inject({ method: 'POST', url: '/mcp', headers, payload: call(1) }).then(r => r)
    const b = app.inject({ method: 'POST', url: '/mcp', headers, payload: call(2) }).then(r => r)
    await vi.waitFor(() => expect(held.length).toBe(6))
    const refused = await app.inject({ method: 'POST', url: '/mcp', headers, payload: call(3) })
    expect(refused.statusCode).toBe(429)
    expect(refused.json()).toMatchObject({ jsonrpc: '2.0', error: { code: -32000 } })
    while (held.length) held.shift()!()
    expect((await a).statusCode).toBe(200)
    expect((await b).statusCode).toBe(200)
    const next = app.inject({ method: 'POST', url: '/mcp', headers, payload: call(4) }).then(r => r)
    await vi.waitFor(() => expect(held.length).toBe(3))
    while (held.length) held.shift()!()
    expect((await next).statusCode).toBe(200)
  })

  it('refuses messages past the per-minute bound with a JSON-RPC error', async () => {
    vi.stubEnv('MCP_PER_CLIENT_PER_MINUTE', '2')
    const upstream: UpstreamClient = { get: async () => { throw new Error('unused') } }
    app = await buildMcpApp({ logger: false, upstream })
    const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }
    expect((await app.inject({ method: 'POST', url: '/mcp', headers, payload: init })).statusCode).toBe(200)
    expect((await app.inject({ method: 'POST', url: '/mcp', headers, payload: init })).statusCode).toBe(200)
    const third = await app.inject({ method: 'POST', url: '/mcp', headers, payload: init })
    expect(third.statusCode).toBe(429)
    expect(third.json()).toMatchObject({ jsonrpc: '2.0', error: { code: -32000 } })
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).not.toBe(429)
  })
})

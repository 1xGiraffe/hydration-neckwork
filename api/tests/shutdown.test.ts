import { afterEach, describe, expect, it, vi } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { liveRoutes } from '../src/routes/live.ts'
import { liveHeadClientCount } from '../src/services/liveHeadService.ts'
import { closeApp } from '../src/shutdown.ts'

// Over real sockets: what holds a server open is its connections, which inject has none of.

const agents: http.Agent[] = []
const apps: FastifyInstance[] = []
afterEach(async () => {
  for (const agent of agents.splice(0)) agent.destroy()
  for (const app of apps.splice(0)) { app.server.closeAllConnections(); await app.close() }
})

async function start(answerAfterMs: number) {
  const app = Fastify()
  apps.push(app)
  await app.register(liveRoutes)
  const begun = { slow: 0 }
  app.get('/slow', async () => {
    begun.slow += 1
    await new Promise(resolve => setTimeout(resolve, answerAfterMs))
    return { done: true }
  })
  const hook = vi.fn(async () => {})
  app.addHook('onClose', hook)
  await app.listen({ port: 0, host: '127.0.0.1' })
  const agent = new http.Agent({ keepAlive: true })
  agents.push(agent)
  const get = (path: string) => {
    let body = ''
    let opened = () => {}
    const open = new Promise<void>(resolve => { opened = resolve })
    const end = new Promise<{ body: string; error: string | null }>(resolve => {
      http.get({ host: '127.0.0.1', port: (app.server.address() as AddressInfo).port, path, agent }, res => {
        res.setEncoding('utf8').on('data', chunk => { body += chunk; opened() })
        res.on('end', () => resolve({ body, error: null })).on('error', err => resolve({ body, error: err.message }))
      }).on('error', err => resolve({ body, error: err.message }))
    })
    return { open, end }
  }
  return { app, hook, begun, get }
}
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 5))
  expect(check()).toBe(true)
}

describe('stopping a server', () => {
  it('ends the live streams at once, whole, and runs the close hooks', async () => {
    const { app, hook, get } = await start(0)
    const stream = get('/explorer/live')
    await stream.open
    const at = performance.now()
    expect(await closeApp(app, { drainMs: 4_000, limitMs: 4_500 })).toBe(0)
    expect(performance.now() - at).toBeLessThan(2_000)
    expect(await stream.end).toEqual({ body: 'retry: 3000\n\n', error: null })
    expect(liveHeadClientCount()).toBe(0)
    expect(hook).toHaveBeenCalledTimes(1)
  })

  it('answers the requests that run, and does not wait for their connections after that', async () => {
    const { app, hook, begun, get } = await start(400)
    const slow = get('/slow')
    await until(() => begun.slow === 1)
    const at = performance.now()
    const closed = closeApp(app, { drainMs: 4_000, limitMs: 4_500 })
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(hook).not.toHaveBeenCalled()
    expect(await slow.end).toEqual({ body: '{"done":true}', error: null })
    expect(await closed).toBe(0)
    expect(performance.now() - at).toBeLessThan(2_000)
  })

  it('cuts a request that outlasts its time, and still runs the close hooks', async () => {
    const { app, hook, begun, get } = await start(3_000)
    const slow = get('/slow')
    await until(() => begun.slow === 1)
    expect(await closeApp(app, { drainMs: 200, limitMs: 4_500 })).toBe(0)
    expect((await slow.end).error).not.toBeNull()
    expect(hook).toHaveBeenCalledTimes(1)
  })

  it('gives up at the limit when a close hook does not return', async () => {
    let release = () => {}
    const stuck = Fastify()
    stuck.addHook('onClose', () => new Promise<void>(resolve => { release = resolve }))
    await stuck.listen({ port: 0, host: '127.0.0.1' })
    expect(await closeApp(stuck, { drainMs: 50, limitMs: 200 })).toBe(1)
    release()
  })
})

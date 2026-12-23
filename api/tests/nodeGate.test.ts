import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The gate's pace and pauses are per process, so every case starts from a fresh import.
async function freshGate() {
  vi.resetModules()
  return await import('../src/services/nodeGate.ts')
}
const batch = (n: number, method = 'state_getStorage') => ({ body: JSON.stringify(Array.from({ length: n }, (_, id) => ({ jsonrpc: '2.0', id, method, params: [] }))) })
const answer = (value: unknown) => new Response(JSON.stringify(value), { status: 200 })
const busy = () => new Response('<html>429</html>', { status: 429, statusText: 'Too Many Requests' })

beforeEach(() => { vi.useFakeTimers({ now: Date.parse('2026-12-23T00:45:00Z') }) })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('requests to the node', () => {
  it('never has more than three open, however many are asked for at once', async () => {
    let open = 0, most = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      most = Math.max(most, ++open)
      await new Promise(resolve => setTimeout(resolve, 30))
      open -= 1
      return answer(1)
    }))
    const { nodeFetch } = await freshGate()
    const all = Promise.all(Array.from({ length: 20 }, () => nodeFetch('http://node', batch(1))))
    await vi.runAllTimersAsync()
    expect((await all).every(r => r.ok)).toBe(true)
    expect(most).toBe(3)
  })

  it('spreads a long read out, and lets a single call through meanwhile', async () => {
    const sent: { at: number; calls: number }[] = []
    const start = Date.now()
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      sent.push({ at: Date.now() - start, calls: (JSON.parse(String(init.body)) as unknown[]).length })
      return answer([])
    }))
    const { nodeFetch } = await freshGate()
    const long = (async () => { for (let i = 0; i < 50; i++) await nodeFetch('http://node', batch(80)) })()
    await vi.advanceTimersByTimeAsync(1_000)
    const page = nodeFetch('http://node', batch(1))
    await vi.advanceTimersByTimeAsync(0)
    expect(sent.at(-1)).toEqual({ at: 1_000, calls: 1 })
    await vi.runAllTimersAsync()
    await Promise.all([long, page])
    // 4,000 values at 800 a second.
    expect(sent.at(-1)!.at).toBeGreaterThanOrEqual(4_800)
  })

  it('asks again when refused instead of handing the refusal on', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(busy()).mockResolvedValueOnce(busy()).mockResolvedValueOnce(answer({ result: '0x01' }))
    vi.stubGlobal('fetch', fetch)
    const { nodeFetch } = await freshGate()
    const asked = nodeFetch('http://node', batch(1))
    await vi.runAllTimersAsync()
    const res = await asked
    expect(res.ok).toBe(true)
    expect(await res.json()).toEqual({ result: '0x01' })
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('gives a node that keeps refusing up after a while, as an answer that is not one', async () => {
    const fetch = vi.fn(async () => busy())
    vi.stubGlobal('fetch', fetch)
    const { nodeFetch } = await freshGate()
    const asked = nodeFetch('http://node', batch(1))
    await vi.runAllTimersAsync()
    const res = await asked
    expect(res).toMatchObject({ ok: false, status: 429 })
    await expect(res.json()).rejects.toThrow('429')
    expect(fetch.mock.calls.length).toBeLessThan(15)
  })

  it('starts a request\'s time limit when it is sent', async () => {
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise((_, reject) => {
      init.signal!.addEventListener('abort', () => reject(new Error('aborted')))
    })))
    const { nodeFetch } = await freshGate()
    const start = Date.now()
    const ended = Promise.all(Array.from({ length: 4 }, () => nodeFetch('http://node', batch(1), 1_000).catch(() => Date.now() - start)))
    await vi.runAllTimersAsync()
    expect(await ended).toEqual([1_000, 1_000, 1_000, 2_000])
  })
})

describe('the wall clock', () => {
  it('may be set back without holding anything up', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => answer(1)))
    const { nodeFetch } = await freshGate()
    await nodeFetch('http://node', batch(80))
    vi.setSystemTime(Date.parse('2026-08-01T00:00:00Z'))
    const asked = nodeFetch('http://node', batch(80))
    await vi.advanceTimersByTimeAsync(200)
    expect((await asked).ok).toBe(true)
  })
})

describe('polkadot.js over the gate', () => {
  it('asks the node again after a refusal, which its cache would otherwise repeat for half a minute', async () => {
    const { NodeProvider } = await freshGate()
    const { HttpProvider } = await import('@polkadot/api')
    const send = vi.spyOn(HttpProvider.prototype, 'send')
      .mockRejectedValueOnce(new Error('[429]: Too Many Requests\nFailed HTTP Request: {}')).mockResolvedValue('0x2a')
    const asked = new NodeProvider('http://node').send<string>('state_getRuntimeVersion', ['0x01'], true)
    await vi.runAllTimersAsync()
    expect(await asked).toBe('0x2a')
    expect(send.mock.calls.map(c => c[2])).toEqual([true, false])
  })
})

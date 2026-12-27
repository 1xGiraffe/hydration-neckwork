import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The live reads carry the pushed head (`h=`) or price generation (`pg=`), both
// empty until the stream's first frame. A read sent before that frame goes out
// untagged and is then cancelled and sent again by the frame's own refetch, so
// the reads hold their URL for that frame — but never past a stream error, a
// missing stream, or HEAD_TAG_WAIT_MS after connecting.

type Listener = (event: { data?: string }) => void
class FakeEventSource {
  static last: FakeEventSource | null = null
  listeners = new Map<string, Listener[]>()
  constructor(public url: string) { FakeEventSource.last = this }
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }
  close() {}
  emit(type: string, data?: string) {
    for (const listener of this.listeners.get(type) ?? []) listener({ data })
  }
}

const FRAME = '{"head":100,"best":101,"pool":3,"price":7}'
let urls: string[] = []

async function load() {
  vi.resetModules()
  const live = await import('../src/live')
  const { api } = await import('../src/api/explorer')
  const { oraclesApi } = await import('../src/api/oracles')
  return { live, api, oraclesApi }
}

beforeEach(() => {
  vi.useFakeTimers()
  urls = []
  FakeEventSource.last = null
  vi.stubGlobal('EventSource', FakeEventSource)
  vi.stubGlobal('fetch', vi.fn((url: string | URL | Request) => {
    urls.push(String(url))
    return Promise.resolve(new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } }))
  }))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('live reads and the first head frame', () => {
  it('build their URL at once when no stream was ever opened', async () => {
    const { live, api } = await load()
    expect(live.headTagWait()).toBeNull()
    void api.assets()
    expect(urls).toEqual(['/api/explorer/assets'])
  })

  it('wait for the first frame and go out once, tagged', async () => {
    const { live, api, oraclesApi } = await load()
    live.subscribeHead(() => {})
    const es = FakeEventSource.last!
    es.emit('open')

    const reads = [api.assets(), api.blocks(), oraclesApi.overview()]
    await vi.advanceTimersByTimeAsync(0)
    expect(urls).toEqual([])

    es.emit('head', FRAME)
    await Promise.all(reads)
    expect(urls).toEqual(['/api/explorer/assets?pg=7', '/api/explorer/blocks?limit=25&offset=0&h=100-101.p3', '/api/explorer/oracles?pg=7'])
    expect(live.headTagWait()).toBeNull()
  })

  // What react-query does on that frame: the invalidation aborts the waiting read
  // and starts it again. Only the second one may reach the network.
  it('never send a read the first frame replaced', async () => {
    const { live, api } = await load()
    let replacement: Promise<unknown> | null = null
    const first = new AbortController()
    live.subscribeHead(() => {
      first.abort()
      replacement = api.address('15abc')
    })
    const es = FakeEventSource.last!
    es.emit('open')

    const original = api.address('15abc', first.signal)
    es.emit('head', FRAME)
    await expect(original).rejects.toMatchObject({ name: 'AbortError' })
    await replacement
    expect(urls).toEqual(['/api/explorer/address/15abc?pg=7&h=100'])
  })

  it('are sent once on that frame when a push would leave a running read to finish', async () => {
    const { live, api } = await load()
    const { QueryClient, QueryObserver } = await import('@tanstack/react-query')
    const { pushed, pushRefetch } = await import('../src/pushRefetch')
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    live.subscribeHead(push => pushRefetch(client, live.pushedKeys(push)))
    const observer = new QueryObserver(client, { queryKey: ['address', '15abc'], queryFn: pushed(({ signal }) => api.address('15abc', signal)) })
    const close = observer.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(0)
    FakeEventSource.last!.emit('head', FRAME)
    await vi.advanceTimersByTimeAsync(0)
    expect(urls).toEqual(['/api/explorer/address/15abc?pg=7&h=100'])
    expect(observer.getCurrentResult().data).toEqual([])
    close()
  })

  it('stop waiting on a stream error', async () => {
    const { live, api } = await load()
    live.subscribeHead(() => {})
    const read = api.stats()
    FakeEventSource.last!.emit('error')
    await read
    expect(urls).toEqual(['/api/explorer/stats'])
  })

  it('never wait more than HEAD_TAG_WAIT_MS after connecting', async () => {
    const { live, api } = await load()
    expect(live.HEAD_TAG_WAIT_MS).toBe(150)
    live.subscribeHead(() => {})
    void api.assets()
    await vi.advanceTimersByTimeAsync(live.HEAD_TAG_WAIT_MS - 1)
    expect(urls).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(urls).toEqual(['/api/explorer/assets'])
    // Settled for good: a later read is built at once.
    void api.assets()
    expect(urls).toHaveLength(2)
  })

  it('do not wait when the browser has no EventSource', async () => {
    vi.stubGlobal('EventSource', undefined)
    const { live, api } = await load()
    live.subscribeHead(() => {})
    expect(live.headTagWait()).toBeNull()
    void api.stats()
    expect(urls).toEqual(['/api/explorer/stats'])
  })
})

// A tab shown again after its stream had gone silent: what it shows may be an hour old, so
// it reads at once, but each feed once and no more, whatever the new stream says first.
describe('a feed shown again behind a silent stream', () => {
  const STATS = '/api/explorer/stats'
  async function shownAgain(firstFrame: string | null) {
    const doc = Object.assign(new EventTarget(), { hidden: false })
    vi.stubGlobal('document', doc)
    const { live, api } = await load()
    const { QueryClient, QueryObserver } = await import('@tanstack/react-query')
    const { pushed, pushRefetch } = await import('../src/pushRefetch')
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    live.subscribeHead(push => pushRefetch(client, live.pushedKeys(push)))
    const observer = new QueryObserver(client, { queryKey: ['stats'], queryFn: pushed(({ signal }) => api.stats(signal)) })
    const close = observer.subscribe(() => {})
    FakeEventSource.last!.emit('head', FRAME)
    await vi.advanceTimersByTimeAsync(1_000)
    doc.hidden = true
    // Held back for the reader, then silence while the machine sleeps.
    FakeEventSource.last!.emit('head', FRAME.replace('100', '101'))
    vi.setSystemTime(Date.now() + 3_600_000)
    urls = []
    const old = FakeEventSource.last!
    doc.hidden = false
    doc.dispatchEvent(new Event('visibilitychange'))
    expect(FakeEventSource.last).not.toBe(old)
    await vi.advanceTimersByTimeAsync(50)
    if (firstFrame) FakeEventSource.last!.emit('head', firstFrame)
    await vi.advanceTimersByTimeAsync(live.HEAD_TAG_WAIT_MS)
    close()
    return urls
  }

  it('reads once, at the head the new stream brings', async () => {
    expect(await shownAgain('{"head":700,"best":701,"pool":9,"price":8}')).toEqual([`${STATS}?h=700-701.p9`])
  })
  it('reads once when the chain has not moved', async () => {
    expect(await shownAgain(FRAME.replace('100', '101'))).toEqual([`${STATS}?h=101.p3`])
  })
  it('reads once when the stream does not answer', async () => {
    expect(await shownAgain(null)).toEqual([STATS])
  })
})

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider, type Query, type QueryObserverOptions } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { userApi } from '../src/api/explorer'
import { useTagMapSync } from '../src/hooks/useUser'
import { getSession, setSession } from '../src/session'

const A = { token: 'a'.repeat(64), accountId: '0x' + 'aa'.repeat(32), address: '15A' }
const B = { token: 'b'.repeat(64), accountId: '0x' + 'bb'.repeat(32), address: '15B' }
const mapOf = (name: string) => ({ lists: [{ listId: 'l', name, tags: [] }] })

function memoryStorage(): Storage {
  const store = new Map<string, string>()
  return { getItem: k => store.get(k) ?? null, setItem: (k, v) => { store.set(k, v) }, removeItem: k => { store.delete(k) }, clear: () => store.clear(), key: () => null, length: 0 }
}

// Cache Storage as far as the copy uses it.
let kept: Map<string, Response>
function memoryCaches(fail: Partial<Record<'open' | 'put', boolean>> = {}) {
  kept = new Map()
  return {
    open: async () => {
      if (fail.open) throw new DOMException('blocked', 'SecurityError')
      return {
        match: async (key: string) => kept.get(key)?.clone(),
        put: async (key: string, r: Response) => { if (fail.put) throw new DOMException('full', 'QuotaExceededError'); kept.set(key, r) },
      }
    },
    delete: async () => { const had = kept.size > 0; kept.clear(); return had },
  }
}

// The api: each account's current map, under a tag of the account and the map.
let server: Record<string, string>
let sent: (string | null)[]
let status = 200
const settle = () => new Promise(r => setTimeout(r, 5))

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage())
  vi.stubGlobal('caches', memoryCaches())
  server = { [A.token]: 'one', [B.token]: 'two' }
  sent = []
  status = 200
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const headers = new Headers(init.headers), token = headers.get('authorization')!.slice(7), named = headers.get('if-none-match')
    sent.push(named)
    expect(init.cache).toBe('no-store')
    if (status !== 200) return new Response('{}', { status })
    const etag = `W/"${token[0]}-${server[token]}"`
    return named === etag ? new Response(null, { status: 304, headers: { etag } }) : new Response(JSON.stringify(mapOf(server[token])), { headers: { etag } })
  }))
  setSession(A)
})
afterEach(() => { setSession(null); vi.unstubAllGlobals() })

describe('the kept tag map', () => {
  it('is handed out on a 304 and replaced by a newer answer', async () => {
    expect(await userApi.tagMap()).toEqual(mapOf('one'))
    await settle()
    expect(await userApi.tagMap()).toEqual(mapOf('one'))
    server[A.token] = 'renamed'
    expect(await userApi.tagMap()).toEqual(mapOf('renamed'))
    await settle()
    expect(await userApi.tagMap()).toEqual(mapOf('renamed'))
    expect(sent).toEqual([null, 'W/"a-one"', 'W/"a-one"', 'W/"a-renamed"'])
  })

  it('is never handed out when the api does not confirm it', async () => {
    await userApi.tagMap(); await settle()
    status = 503
    await expect(userApi.tagMap()).rejects.toMatchObject({ status: 503 })
  })

  it('goes at sign-out, on a 401 and when another account signs in', async () => {
    await userApi.tagMap(); await settle()
    expect(kept.size).toBe(1)
    setSession({ ...A, token: 'a' + 'c'.repeat(63) })
    await settle()
    expect(kept.size).toBe(1)
    setSession(null); await settle()
    expect(kept.size).toBe(0)

    setSession(A); await userApi.tagMap(); await settle()
    status = 401
    await expect(userApi.tagMap()).rejects.toMatchObject({ status: 401 })
    await settle()
    expect(getSession()).toBeNull()
    expect(kept.size).toBe(0)

    status = 200
    setSession(A); await userApi.tagMap(); await settle()
    setSession(B); await settle()
    expect(kept.size).toBe(0)
    expect(await userApi.tagMap()).toEqual(mapOf('two'))
    expect(sent.at(-1)).toBeNull()
  })

  it('is not used for another account even if one was left behind', async () => {
    await userApi.tagMap(); await settle()
    const left = kept.get('/user-tag-map')!
    setSession(B); await settle()
    kept.set('/user-tag-map', left)
    expect(await userApi.tagMap()).toEqual(mapOf('two'))
    expect(sent.at(-1)).toBeNull()
  })

  it('is not written by a read whose session ended meanwhile', async () => {
    const read = userApi.tagMap()
    setSession(null)
    await read.catch(() => {})
    await settle()
    expect(kept.size).toBe(0)
  })

  it('leaves the full read when storage is missing, blocked or full, or the copy is unreadable', async () => {
    for (const broken of [undefined, memoryCaches({ open: true }), memoryCaches({ put: true })]) {
      vi.stubGlobal('caches', broken)
      expect(await userApi.tagMap()).toEqual(mapOf('one')); await settle()
      expect(await userApi.tagMap()).toEqual(mapOf('one')); await settle()
    }
    expect(sent).toEqual([null, null, null, null, null, null])

    vi.stubGlobal('caches', memoryCaches())
    kept.set('/user-tag-map', new Response('{"lists":[', { headers: { etag: 'W/"a-one"', 'x-account': A.accountId } }))
    sent = []
    expect(await userApi.tagMap()).toEqual(mapOf('one'))
    expect(sent).toEqual(['W/"a-one"', null])
  })
})

describe('an open tab', () => {
  it('asks for the map again every five minutes while visible, every ten seconds after a failure', () => {
    const client = new QueryClient()
    const Probe = () => { useTagMapSync(); return null }
    renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)))
    const query = client.getQueryCache().getAll().find(q => q.queryKey[1] === 'tag-map')!
    const options = query.options as QueryObserverOptions
    const interval = options.refetchInterval as (q: Query) => number
    expect(options.refetchIntervalInBackground).toBeFalsy()
    expect(interval(query)).toBe(300_000)
    expect(interval({ ...query, state: { ...query.state, status: 'error' } } as Query)).toBe(10_000)
  })
})

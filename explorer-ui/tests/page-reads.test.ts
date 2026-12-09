import { beforeEach, describe, expect, it, vi } from 'vitest'
import { pageApiReads } from '../../api/src/routes/pageReads'
import { api, govApi, positionsApi } from '../src/api/explorer'
import { volumeApi } from '../src/api/volume'
import { REFERENDUM_TOP_VOTERS } from '../src/hooks/useExplorerData'
import { DISCUSSIONS_PAGE, THREAD_PAGE } from '../src/hooks/useGovernance'
import { DISCUSSIONS_SORT } from '../src/pages/Discussions'
import { LPS_PAGE, POOL_ACTIVITY_ROWS } from '../src/pages/PoolDetail'

// The api's head renderer preloads a page's path-determined api reads
// (api/src/routes/pageReads.ts: the api image cannot import the UI). A preload is
// handed to the app only when the app's request has the same URL, mode and
// credentials, so each URL is rebuilt here with the explorer's own api client and
// the arguments its page passes on a fresh load, and every request must be a plain
// GET the `crossorigin="anonymous"` preload matches.

const requests: { url: string; init: RequestInit | undefined }[] = []
vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
  requests.push({ url: String(url), init })
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
}))

async function requested(reads: (() => Promise<unknown>)[]): Promise<string[]> {
  requests.length = 0
  for (const read of reads) await read()
  return requests.map(r => r.url)
}

const thread = (key: string) => () => govApi.thread(key, { sort: 'old', filter: null, cursor: null, limit: THREAD_PAGE })

// Path -> what its page asks first, in the order the head names it.
const PAGES: Record<string, (() => Promise<unknown>)[]> = {
  '/omnipool': [() => api.omnipool(), () => volumeApi.omnipool(), () => positionsApi.yields()],
  '/liquidity': [() => api.pools(), () => positionsApi.yields()],
  '/governance': [() => api.governance()],
  '/discussions': [() => govApi.discussions({ sort: DISCUSSIONS_SORT, cursor: null, limit: DISCUSSIONS_PAGE })],
  '/extrinsics': [() => api.daily('extrinsics'), () => api.counts(), () => api.filterNames()],
  '/blocks': [() => api.counts()],
  '/referendum/opengov/475': [
    () => api.referendum('opengov', 475, undefined, REFERENDUM_TOP_VOTERS), () => govApi.post('opengov:475'), thread('opengov:475'),
    () => govApi.clock(), () => govApi.convictions(), () => govApi.tallyHistory('opengov', 475),
  ],
  '/referendum/democracy/0': [
    () => api.referendum('democracy', 0, undefined, REFERENDUM_TOP_VOTERS), () => govApi.post('democracy:0'), thread('democracy:0'),
    () => govApi.clock(), () => govApi.convictions(),
  ],
  '/discussions/s366': [() => govApi.post('s366'), thread('s366')],
  '/discussions/42': [() => govApi.post('42'), thread('42')],
  '/pool/102': [
    () => api.poolDetail(102), () => volumeApi.pool(102), () => positionsApi.yields(),
    () => api.poolLps(102, 0, LPS_PAGE), () => api.poolActivity(102, POOL_ACTIVITY_ROWS),
  ],
  '/asset/5': [() => volumeApi.asset(5)],
  '/holders/0': [() => volumeApi.asset(0)],
  '/block/17929000': [() => api.block(17929000), () => api.blockActivity(17929000)],
  '/extrinsic/17929867-1': [() => api.extrinsicAt(17929867, 1), () => api.extrinsicAtActivity(17929867, 1)],
}

describe('the head preloads exactly the api reads a page makes', () => {
  beforeEach(() => { requests.length = 0 })

  for (const [path, reads] of Object.entries(PAGES)) {
    it(path, async () => {
      const urls = await requested(reads)
      expect(pageApiReads(path)).toEqual(urls)
      // Default mode and credentials, no headers: what the preload's request was.
      for (const r of requests) expect(Object.keys(r.init ?? {}).filter(k => k !== 'signal'), r.url).toEqual([])
    })
  }

  it('never preloads a live read, whose URL carries the pushed head or price generation', async () => {
    const live = await requested([() => api.asset(5), () => api.blocks(60), () => api.stats(), () => api.extrinsics(25, true)])
    const all = Object.keys(PAGES).flatMap(pageApiReads)
    for (const url of live) expect(all.some(u => u.split('?')[0] === url.split('?')[0]), url).toBe(false)
    expect(all.filter(u => /[?&](h|pg)=/.test(u))).toEqual([])
  })

  it('names nothing for a path whose ids the page would rewrite', () => {
    for (const path of ['/block/01', '/extrinsic/17929867-01', '/pool/0x0000000000000000000000000000000000000001', '/asset/xc/polkadot',
      '/referendum/opengov/0450', '/discussions/new', '/block/1/x', '/account/0x1234', '/activity']) {
      expect(pageApiReads(path), path).toEqual([])
    }
  })
})

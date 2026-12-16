import type { Page } from '@playwright/test'
import { encodeAddress } from 'dedot/utils'
import { expect, test } from './fixtures/test'
import { mockSync } from '../tests/fixtures/mockApi'
import type { AddressDetail } from '../src/types'

// What an account page asks the api for on a load. The page's four first reads
// (tab counts, the two badge totals, positions-presence) are ONE overview request;
// the secondary reads (value-chart markers, strategies, forum count) start only
// after the detail is in; and a URL in another spelling of the account never makes
// a request twice — a spelling the string decides is redirected before anything is
// read, and an EVM spelling's detail is reused under the form it redirects to.

const hex = (bytes: Uint8Array): string => '0x' + [...bytes].map(b => b.toString(16).padStart(2, '0')).join('')
const ACCOUNT = Uint8Array.from({ length: 32 }, (_, i) => (i * 37 + 11) & 0xff)
const CANONICAL = encodeAddress(ACCOUNT, 0)
const H160 = '0x' + '5a'.repeat(20)
const EVM_ACCOUNT = Uint8Array.from([0x45, 0x54, 0x48, 0, ...Array.from({ length: 20 }, () => 0x5a), ...new Array<number>(8).fill(0)])

// The mock's fox, re-dressed as one consistent account: every spelling answers the
// same detail, as the api does (it caches the detail by account id).
function detailFor(accountId: Uint8Array, evmAddress: string | null): AddressDetail {
  const fox = mockSync<AddressDetail>('/explorer/address/1L53bUTBopXqDXSXjBdQXFV7jZ8FtdRZS5JoMjGq5z3Cv2zr')!
  const ss58Polkadot = encodeAddress(accountId, 0)
  return { ...fox, accountId: hex(accountId), evmAddress, ss58Polkadot, ss58: encodeAddress(accountId, 63), input: evmAddress ?? ss58Polkadot, activityMark: 18_000_000 }
}

interface Seen { path: string; start: number; end?: number; failed?: boolean }

async function record(page: Page, detail: AddressDetail): Promise<Seen[]> {
  const seen: Seen[] = []
  const t0 = Date.now()
  // Registered after the fixture's handler, so it answers the detail reads.
  await page.route(/^https?:\/\/[^/]+\/api\/explorer\/address\/[^/?]+(\?.*)?$/, route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify(detail),
  }))
  page.on('request', req => {
    const url = new URL(req.url())
    if (url.pathname.startsWith('/api/') && url.pathname !== '/api/explorer/live') seen.push({ path: `${url.pathname.slice(4)}${url.search}`, start: Date.now() - t0 })
  })
  const done = (failed: boolean) => (req: import('@playwright/test').Request) => {
    const url = new URL(req.url())
    const entry = seen.find(s => s.end == null && s.path === `${url.pathname.slice(4)}${url.search}`)
    if (entry) { entry.end = Date.now() - t0; if (failed) entry.failed = true }
  }
  page.on('requestfinished', done(false))
  page.on('requestfailed', done(true))
  return seen
}

const SECONDARY = /\/(value-events|juicer|bil|bonds|forum)(\?|$)/
const PARTS = /\/(counts|list-count|positions-presence)(\?|$)/

async function settle(page: Page, seen: Seen[], address: string): Promise<void> {
  await expect(page.locator('.pf-card svg').first()).toBeVisible()
  // The secondary reads arrive once the browser is idle after the detail.
  await expect.poll(() => served(seen).filter(s => SECONDARY.test(s.path)).length).toBe(5)
  await expect.poll(() => seen.every(s => s.end != null), { message: JSON.stringify(seen) }).toBe(true)
  expect(page.url()).toContain(`/account/${address}`)
}

// The dev server runs the app under React's StrictMode, which mounts every
// component twice in development: a query started on the first mount is aborted
// and sent again on the second. Those aborted requests never reach a production
// build (no double mount), so the counts below are of the requests that were
// answered.
const served = (seen: Seen[]): Seen[] => seen.filter(s => !s.failed)

function duplicates(seen: Seen[]): string[] {
  const count = new Map<string, number>()
  for (const s of seen) count.set(s.path, (count.get(s.path) ?? 0) + 1)
  return [...count].filter(([, n]) => n > 1).map(([path]) => path)
}

test.describe('account page — what a load asks for', () => {
  test('a canonical URL: the overview instead of four reads, the secondaries after the detail', async ({ page }) => {
    const all = await record(page, detailFor(ACCOUNT, null))
    await page.goto(`/account/${CANONICAL}`)
    await settle(page, all, CANONICAL)
    const seen = served(all)

    const base = `/explorer/address/${CANONICAL}`
    const detail = seen.filter(s => s.path === base)
    expect(detail).toHaveLength(1)
    expect(seen.filter(s => s.path === `${base}/overview`)).toHaveLength(1)
    expect(seen.filter(s => PARTS.test(s.path))).toEqual([])
    // Nothing secondary is asked for before the detail has answered.
    for (const s of seen.filter(s => SECONDARY.test(s.path))) expect(s.start, s.path).toBeGreaterThanOrEqual(detail[0].end!)
    // The first wave, beside the detail: what the page draws first.
    const firstWave = seen.filter(s => s.start < detail[0].end!).map(s => s.path.replace(base, '')).sort()
    expect(firstWave).toEqual(['', '/history?series=1', '/lists', '/overview', '/tagged-in'])
    expect(duplicates(seen)).toEqual([])
    // Every read is keyed on the canonical spelling.
    expect(seen.filter(s => s.path.startsWith('/explorer/address/') && !s.path.startsWith(base))).toEqual([])
    console.log(`[fanout] canonical load: ${seen.length} requests, ${firstWave.length} beside the detail: ${seen.map(s => `${s.start}ms ${s.path.replace(base, "")}`).join(" | ")}`)
  })

  for (const [name, alias] of [
    ['a Hydration-prefix SS58', encodeAddress(ACCOUNT, 63)],
    ['a raw account id', hex(ACCOUNT)],
  ] as const) {
    test(`${name}: redirected before anything is read, every read once`, async ({ page }) => {
      const all = await record(page, detailFor(ACCOUNT, null))
      await page.goto(`/account/${alias}`)
      await settle(page, all, CANONICAL)
      // Not even an aborted one carries the alias.
      expect(all.filter(s => s.path.includes(alias))).toEqual([])
      const seen = served(all)
      expect(seen.filter(s => s.path.includes(alias))).toEqual([])
      expect(seen.filter(s => s.path === `/explorer/address/${CANONICAL}`)).toHaveLength(1)
      expect(duplicates(seen)).toEqual([])
    })
  }

  test('an EVM account\'s SS58: one detail read, reused under the H160 it redirects to', async ({ page }) => {
    const alias = encodeAddress(EVM_ACCOUNT, 0)
    const all = await record(page, detailFor(EVM_ACCOUNT, H160))
    await page.goto(`/account/${alias}`)
    await settle(page, all, H160)
    const seen = served(all)
    const details = seen.filter(s => /^\/explorer\/address\/[^/?]+(\?|$)/.test(s.path))
    expect(details.map(s => s.path)).toEqual([`/explorer/address/${alias}`])
    // Every other read is the H160's, once.
    expect(seen.filter(s => s.path.includes(alias) && s !== details[0])).toEqual([])
    expect(duplicates(seen)).toEqual([])
  })
})

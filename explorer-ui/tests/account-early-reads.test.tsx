import { describe, expect, it } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { encodeAddress } from 'dedot/utils'
import { Account } from '../src/pages/Account'
import type { AddressDetail } from '../src/types'

// The account page's per-account reads (value chart, tab badges and the raw counts
// behind two of them, position presence, the lists the account owns and the
// public lists tagging it) are keyed on the canonical address. When the URL
// already IS that address they start with the detail instead of after it; a
// spelling whose canonical form the string decides is redirected before anything
// is read; any other (an EVM spelling) waits for the detail, because the page
// redirects it and an early wave would be read twice. Either way the reads that
// run once the detail is in are exactly the ones that would have run without the
// early start. The secondary reads (markers, strategies, forum) wait for an idle
// moment after the detail (useIdleGate), so no first render enables them.

const WAVE = new Set(['address-history', 'account-list-count', 'positions-presence',
  'account-activity-counts', 'address-lists', 'address-tagged-in'])
const WAVE_READS = 7
const DEFERRED = new Set(['address-value-events', 'account-juicer', 'account-bil', 'account-bonds', 'forum-account-count'])

const pad = (head: number[]): Uint8Array => { const out = new Uint8Array(32); out.set(head); return out }
const ascii = (s: string): number[] => [...s].map(c => c.charCodeAt(0))
const hex = (bytes: Uint8Array): string => '0x' + [...bytes].map(b => b.toString(16).padStart(2, '0')).join('')

// A protocol account (the Omnipool's pallet account) and a neutral EVM account.
const OMNIPOOL = pad(ascii('modlomnipool'))
const H160 = '0x' + '11'.repeat(20)
const EVM = pad([...ascii('ETH'), 0, ...Array.from({ length: 20 }, () => 0x11)])

function detailOf(accountId: Uint8Array, evmAddress: string | null): AddressDetail {
  const ss58Polkadot = encodeAddress(accountId, 0)
  return {
    input: ss58Polkadot, kind: evmAddress ? 'evm' : 'substrate', accountId: hex(accountId), emoji: '🦊',
    evmAddress, ss58: encodeAddress(accountId, 63), ss58Polkadot, tag: null, identity: null,
    relatedAccountIds: [], aliases: [], balances: [], topAssets: [], portfolioUsd: 0, moneyMarket: [],
  }
}

type Cached = [queryKey: unknown[], detail: AddressDetail]

/**
 * The enabled wave reads (their query hashes) a render of `/account/<address>`
 * starts, with its own detail (if given) and any other responses already cached.
 */
function render(address: string, detail?: AddressDetail, cached: Cached[] = []): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  for (const [key, value] of cached) client.setQueryData(key, value)
  if (detail) client.setQueryData(['address', address], detail)
  renderToStaticMarkup(<QueryClientProvider client={client}><Account address={address} /></QueryClientProvider>)
  return client
}
const enabledOf = (client: QueryClient, names: Set<string>): string[] => client.getQueryCache().getAll()
  .filter(q => names.has(String(q.queryKey[0])) && q.options.enabled !== false)
  .map(q => q.queryHash)
  .sort()
function waveReads(address: string, detail?: AddressDetail, cached: Cached[] = []): string[] {
  return enabledOf(render(address, detail, cached), WAVE)
}

describe('account page early reads', () => {
  it('starts the wave from a canonical SS58 URL without waiting for the detail', () => {
    const url = encodeAddress(OMNIPOOL, 0)
    const early = waveReads(url)
    expect(early).toHaveLength(WAVE_READS)
    expect(early.every(h => h.includes(url))).toBe(true)
    // Once the detail is in, the page reads the same keys: no second wave.
    expect(waveReads(url, detailOf(OMNIPOOL, null))).toEqual(early)
  })

  it('starts none of the secondary reads beside the detail', () => {
    const url = encodeAddress(OMNIPOOL, 0)
    expect(enabledOf(render(url), DEFERRED)).toEqual([])
    expect(enabledOf(render(url, detailOf(OMNIPOOL, null)), DEFERRED)).toEqual([])
  })

  it.each([
    ['a Hydration-prefix SS58', encodeAddress(OMNIPOOL, 63)],
    ['a raw account id', hex(OMNIPOOL)],
  ])('redirects %s before reading anything, not even its detail', (_, url) => {
    const client = render(url)
    expect(enabledOf(client, WAVE)).toEqual([])
    expect(client.getQueryCache().getAll().filter(q => q.queryKey[0] === 'address' && q.options.enabled !== false)).toEqual([])
  })

  it.each([
    ['the SS58 of an EVM-derived account', encodeAddress(EVM, 0), detailOf(EVM, H160)],
    ['a mixed-case H160', '0x' + 'aB'.repeat(20), detailOf(pad([...ascii('ETH'), 0, ...Array.from({ length: 20 }, () => 0xab)]), '0x' + 'ab'.repeat(20))],
    ['a lowercase H160 (a binding may re-anchor it)', H160, detailOf(EVM, H160)],
  ])('waits for the detail on %s', (_, url, detail) => {
    expect(waveReads(url)).toEqual([])
    // With the detail in, the wave reads the canonical spelling, as before.
    const canonical = detail.evmAddress ?? detail.ss58Polkadot
    const late = waveReads(url, detail)
    expect(late).toHaveLength(WAVE_READS)
    expect(late.every(h => h.includes(canonical))).toBe(true)
  })

  // A spelling the page redirects to an H160 (or anything else it cannot prove
  // from the string) used to drop the wave's keys while the target's own detail
  // loaded and then read the wave again. The detail it redirected from already
  // named the target canonical, so the target keeps the wave it started.
  it('carries a canonical the detail named across the redirect: one wave, no gap', () => {
    const alias = encodeAddress(EVM, 0)
    const aliasDetail: Cached = [['address', alias], detailOf(EVM, H160)]
    const underAlias = waveReads(alias, aliasDetail[1])
    expect(underAlias).toHaveLength(WAVE_READS)
    expect(underAlias.every(h => h.includes(H160))).toBe(true)
    // Redirected: the H160's own detail has not arrived, and the keys stay put.
    expect(waveReads(H160, undefined, [aliasDetail])).toEqual(underAlias)
    // Its detail in, still the same reads.
    expect(waveReads(H160, detailOf(EVM, H160), [aliasDetail])).toEqual(underAlias)
  })

  it('waits on an H160 no detail has named canonical', () => {
    // A detail of another account, and a hover summary (not the full detail)
    // naming this H160, prove nothing about it.
    expect(waveReads(H160, undefined, [
      [['address', encodeAddress(OMNIPOOL, 0)], detailOf(OMNIPOOL, null)],
      [['address-summary', encodeAddress(EVM, 0)], detailOf(EVM, H160)],
    ])).toEqual([])
  })
})

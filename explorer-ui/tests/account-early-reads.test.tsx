import { describe, expect, it } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { encodeAddress } from 'dedot/utils'
import { Account } from '../src/pages/Account'
import type { AddressDetail } from '../src/types'

// The account page's per-account reads (value chart, markers, strategies, tab
// badges, forum, position presence) are keyed on the canonical address. When the
// URL already IS that address they start with the detail instead of after it;
// any other spelling waits for the detail as before, because the page redirects
// it and an early wave would be read twice. Either way the reads that run once the
// detail is in are exactly the ones that would have run without the early start.

const WAVE = new Set(['address-history', 'address-value-events', 'account-juicer', 'account-bil', 'account-bonds',
  'account-list-count', 'forum-account-count', 'positions-presence'])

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

/** The enabled wave reads (their query hashes) a render of `/account/<address>` starts. */
function waveReads(address: string, detail?: AddressDetail): string[] {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  if (detail) client.setQueryData(['address', address], detail)
  renderToStaticMarkup(<QueryClientProvider client={client}><Account address={address} /></QueryClientProvider>)
  return client.getQueryCache().getAll()
    .filter(q => WAVE.has(String(q.queryKey[0])) && q.options.enabled !== false)
    .map(q => q.queryHash)
    .sort()
}

describe('account page early reads', () => {
  it('starts the wave from a canonical SS58 URL without waiting for the detail', () => {
    const url = encodeAddress(OMNIPOOL, 0)
    const early = waveReads(url)
    expect(early).toHaveLength(9)
    expect(early.every(h => h.includes(url))).toBe(true)
    // Once the detail is in, the page reads the same keys: no second wave.
    expect(waveReads(url, detailOf(OMNIPOOL, null))).toEqual(early)
  })

  it.each([
    ['the SS58 of an EVM-derived account', encodeAddress(EVM, 0), detailOf(EVM, H160)],
    ['a Hydration-prefix SS58', encodeAddress(OMNIPOOL, 63), detailOf(OMNIPOOL, null)],
    ['a raw account id', hex(OMNIPOOL), detailOf(OMNIPOOL, null)],
    ['a mixed-case H160', '0x' + 'aB'.repeat(20), detailOf(pad([...ascii('ETH'), 0, ...Array.from({ length: 20 }, () => 0xab)]), '0x' + 'ab'.repeat(20))],
    ['a lowercase H160 (a binding may re-anchor it)', H160, detailOf(EVM, H160)],
  ])('waits for the detail on %s', (_, url, detail) => {
    expect(waveReads(url)).toEqual([])
    // With the detail in, the wave reads the canonical spelling, as before.
    const canonical = detail.evmAddress ?? detail.ss58Polkadot
    const late = waveReads(url, detail)
    expect(late).toHaveLength(9)
    expect(late.every(h => h.includes(canonical))).toBe(true)
  })
})

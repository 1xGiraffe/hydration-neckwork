import { describe, it, expect, beforeEach } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ExternalAccountPill, swapRecipient } from '../src/components/ActivityTable'
import { setTagMap } from '../src/userTags'
import type { ActivityRow } from '../src/types'

// A cross-chain row for an account that is a bound-EVM signer on Hydration: the
// wire `raw`/`address` carry the bare H160, but the server resolves it to the
// substrate account it is bound to (see explorerService.ts's externalAccountRef —
// `resolved`/`accountId`), the exact id user tags/pills key their members on.
const RESOLVED_ACCOUNT_ID = '0x' + 'bb'.repeat(32)
const RAW_H160 = '0x' + '11'.repeat(20)

const account: NonNullable<ActivityRow['destAccount']> = {
  kind: 'AccountKey20', accountId: RESOLVED_ACCOUNT_ID, address: RAW_H160, raw: RAW_H160, subscanUrl: null,
  tag: null, identity: null,
}

describe('ExternalAccountPill keys the viewer tag lookup on the resolved accountId, not the raw H160', () => {
  beforeEach(() => setTagMap({
    lists: [{
      listId: 'lib1', name: 'Mine',
      tags: [{ tagId: 't1', name: 'My Bound Wallet', color: '#0f0', icon: '🐳', members: [RESOLVED_ACCOUNT_ID] }],
    }],
  }))

  it('shows the viewer tag for a bound-EVM external account, matched by its resolved accountId', () => {
    const html = renderToStaticMarkup(<ExternalAccountPill account={account} />)
    expect(html).toContain('My Bound Wallet')
  })

  it('falls back to raw/address (and so misses the tag) for a legacy payload with no accountId field', () => {
    const legacy = { ...account, accountId: undefined }
    const html = renderToStaticMarkup(<ExternalAccountPill account={legacy} />)
    expect(html).not.toContain('My Bound Wallet')
  })
})

describe('ExternalAccountPill on another chain', () => {
  const KEY = 'solana:So11111111111111111111111111111111111111112'
  const solana = { ...account, kind: 'AccountId32' as const, accountId: '0x' + 'cc'.repeat(32), address: KEY.slice(7), tagKey: KEY }
  const tagWith = (member: string) => setTagMap({ lists: [{ listId: 'l', name: 'Mine', tags: [{ tagId: 't', name: 'Bridge desk', color: '#0f0', icon: '🐳', members: [member] }] }] })

  it('wears the tag that holds its address on that chain', () => {
    tagWith(KEY)
    expect(renderToStaticMarkup(<ExternalAccountPill account={solana} />)).toContain('Bridge desk')
  })

  it('wears it on the recipient of a swap, and shows a short NEAR name whole', () => {
    const swap = { xcswapRecipient: 'alice.near', xcswapRecipientTagKey: 'near:alice.near', xcswapRecipientUrl: 'https://nearblocks.io/address/alice.near' } as ActivityRow
    setTagMap({ lists: [] })
    expect(renderToStaticMarkup(<>{swapRecipient(swap)}</>)).toContain('>alice.near<')
    tagWith('near:alice.near')
    expect(renderToStaticMarkup(<>{swapRecipient(swap)}</>)).toContain('Bridge desk')
  })

  it('does not take a tag that holds the same text on a different chain', () => {
    tagWith(KEY.replace('solana:', 'sui:'))
    expect(renderToStaticMarkup(<ExternalAccountPill account={solana} />)).not.toContain('Bridge desk')
  })
})

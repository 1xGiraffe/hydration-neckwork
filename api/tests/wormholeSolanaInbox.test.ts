import { describe, expect, it } from 'vitest'
import { deTrim, displayChainAddress, solanaInboxMatcher, type SolanaInboxCandidate } from '../src/services/wormholeNtt.ts'

interface Item { recipient: string; amount: bigint }

// The rule itself, stated as a search: the first send of the item's recipient and amount
// that is not taken yet.
function bySearch(candidates: readonly SolanaInboxCandidate[], peerDecimals: number | null): (item: Item) => SolanaInboxCandidate | null {
  const claimed = new Set<string>()
  return item => {
    const send = candidates.find(s => !claimed.has(s.digest)
      && displayChainAddress('solana', s.recipient) === item.recipient
      && deTrim(s.trimmedAmount, s.trimmedDecimals, peerDecimals ?? s.trimmedDecimals) === item.amount)
    if (!send || send.amount == null) return null
    claimed.add(send.digest)
    return send
  }
}

function seeded(seed: number): (below: number) => number {
  let state = seed
  return below => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff
    return Math.floor(state / 0x80000000 * below)
  }
}

describe('solanaInboxMatcher', () => {
  it('pairs every item with the send a search finds, whatever repeats', () => {
    let matched = 0, unmatched = 0, contested = 0
    for (let seed = 1; seed <= 400; seed += 1) {
      const below = seeded(seed)
      // Few recipients, amounts, scales and times, so that most of them collide.
      const recipients = Array.from({ length: 1 + below(4) }, (_, i) => '0x' + String(i + 1).repeat(64))
      const peerDecimals = [null, 6, 8, 9][below(4)]
      const sends = Array.from({ length: below(60) }, (_, i) => ({
        digest: `d${below(12) ? i : below(i + 1)}`,
        recipient: recipients[below(recipients.length)],
        trimmedAmount: BigInt(1 + below(3)) * [1n, 10n, 100n][below(3)],
        trimmedDecimals: 6 + below(3),
        amount: below(25) ? 1n : null,
        timestampMs: 1_000 * below(5),
      })).sort((a, b) => a.timestampMs - b.timestampMs)
      const items: Item[] = Array.from({ length: below(90) }, () => {
        const send = sends[below(sends.length)]
        if (!send || !below(10)) return { recipient: displayChainAddress('solana', recipients[0]), amount: BigInt(below(500)) }
        return { recipient: displayChainAddress('solana', send.recipient), amount: deTrim(send.trimmedAmount, send.trimmedDecimals, peerDecimals ?? send.trimmedDecimals) }
      })
      const search = bySearch(sends, peerDecimals)
      const match = solanaInboxMatcher(sends, peerDecimals)
      for (const item of items) {
        const expected = search(item)
        expect(match(item)).toBe(expected)
        if (expected) matched += 1; else unmatched += 1
      }
      if (items.length > new Set(items.map(i => `${i.recipient}:${i.amount}`)).size) contested += 1
    }
    // The generated inboxes do hold the cases the rule is about.
    expect(matched).toBeGreaterThan(2_000)
    expect(unmatched).toBeGreaterThan(2_000)
    expect(contested).toBeGreaterThan(300)
  })

  it('takes equal sends in their order, each once', () => {
    const send = (digest: string) => ({ digest, recipient: '0x' + '1'.repeat(64), trimmedAmount: 5n, trimmedDecimals: 8, amount: 5n })
    const match = solanaInboxMatcher([send('a'), send('b')], 8)
    const item = { recipient: displayChainAddress('solana', '0x' + '1'.repeat(64)), amount: 5n }
    expect([match(item)?.digest, match(item)?.digest, match(item)]).toEqual(['a', 'b', null])
  })
})

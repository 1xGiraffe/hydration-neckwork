import { describe, expect, it, vi } from 'vitest'
import { initExplorerService } from '../src/services/explorerService.ts'
import {
  convictionName,
  convictionTenths,
  decodeVoteByte,
  getReferenda,
  getReferendum,
  indirectTallyFrom,
  initGovernanceService,
  isAfter,
  isConcludingEvent,
  latestVotePerAccount,
  onChainTallyFrom,
  opengovPhase,
  parseReferendumPallet,
  referendumEnactmentTaskId,
  referendumStatusFrom,
  tallyFromArgs,
  tallyVoters,
  toVoter,
  unexplainedVoteKeys,
  weightedVotePower,
  type OnChainTally,
  type ReferendumVoter,
  type VoteEventRow,
  type VotePosition,
} from '../src/services/governanceService.ts'

// A Standard AccountVote packs the side into the high bit and the conviction class
// into the low 7 bits of a single byte. Verified against live rows: byte 129 is an
// Aye at Locked1x, 134 an Aye at Locked6x, 0 a Nay with no lock.
describe('vote byte decoding', () => {
  it('splits the side from the conviction class', () => {
    expect(decodeVoteByte(128)).toEqual({ side: 'Aye', convictionIndex: 0 })
    expect(decodeVoteByte(129)).toEqual({ side: 'Aye', convictionIndex: 1 })
    expect(decodeVoteByte(134)).toEqual({ side: 'Aye', convictionIndex: 6 })
    expect(decodeVoteByte(0)).toEqual({ side: 'Nay', convictionIndex: 0 })
    expect(decodeVoteByte(3)).toEqual({ side: 'Nay', convictionIndex: 3 })
  })

  it('names each conviction class', () => {
    expect([0, 1, 6].map(convictionName)).toEqual(['None', 'Locked1x', 'Locked6x'])
    expect(convictionName(9)).toBe('Conviction 9')
  })
})

// Conviction multipliers are 0.1x with no lock and 1x..6x locked. 0.1 has no exact
// binary representation and vote weight is a financial quantity, so the multiplier
// is carried in TENTHS as integers and divided once.
describe('conviction weighting', () => {
  it('uses tenths so 0.1x needs no float', () => {
    expect([0, 1, 2, 3, 4, 5, 6].map(convictionTenths)).toEqual([1n, 10n, 20n, 30n, 40n, 50n, 60n])
  })

  it('weights a balance by its class', () => {
    const balance = 1_000_000_000_000n   // 1 HDX at 12 decimals

    expect(weightedVotePower(balance, 0)).toBe(100_000_000_000n)     // 0.1x
    expect(weightedVotePower(balance, 1)).toBe(1_000_000_000_000n)   // 1x
    expect(weightedVotePower(balance, 6)).toBe(6_000_000_000_000n)   // 6x
  })

  // The live top voter on OpenGov 368: 64944092053624824131 planck at Locked5x
  // weighed 324720460268124120655 — a 21-digit product that a double would round.
  it('stays exact on values past 2^53', () => {
    const exact = weightedVotePower(64_944_092_053_624_824_131n, 5)

    expect(exact).toBe(324_720_460_268_124_120_655n)
    // The same arithmetic in doubles loses the low digits outright, which is why
    // these weights never leave BigInt/string form.
    expect(String(exact)).toBe('324720460268124120655')
    expect(String(64_944_092_053_624_824_131 * 5)).not.toBe('324720460268124120655')
  })

  it('floors rather than drifting on a 0.1x dust vote', () => {
    expect(weightedVotePower(9n, 0)).toBe(0n)
    expect(weightedVotePower(10n, 0)).toBe(1n)
  })
})

describe('referendum identity', () => {
  // Hydration voted through both pallets and both index from 0 (Democracy 0-206,
  // OpenGov 0-369), so pallet is part of the identity, not decoration.
  it('accepts only the two known pallets', () => {
    expect(parseReferendumPallet('opengov')).toBe('opengov')
    expect(parseReferendumPallet('democracy')).toBe('democracy')
    for (const bad of ['Referenda', 'og', '', null, undefined, 7]) expect(parseReferendumPallet(bad)).toBeNull()
  })
})

describe('referendumStatusFrom', () => {
  it('reports the most final outcome reached', () => {
    expect(referendumStatusFrom('opengov', ['Referenda.Submitted'])).toBe('submitted')
    expect(referendumStatusFrom('opengov', ['Referenda.Submitted', 'Referenda.DecisionStarted'])).toBe('deciding')
    expect(referendumStatusFrom('opengov', ['Referenda.Submitted', 'Referenda.ConfirmStarted'])).toBe('confirming')
    expect(referendumStatusFrom('opengov', ['Referenda.Submitted', 'Referenda.Rejected'])).toBe('rejected')
  })

  // A referendum that was confirmed and later had its deposit refunded must not
  // regress to "deciding" because a later event happens to be less final.
  it('is not confused by trailing housekeeping events', () => {
    expect(referendumStatusFrom('opengov', [
      'Referenda.Submitted', 'Referenda.DecisionStarted', 'Referenda.ConfirmStarted',
      'Referenda.Confirmed', 'Referenda.DecisionDepositRefunded',
    ])).toBe('approved')
  })

  it('handles the Democracy lifecycle separately', () => {
    expect(referendumStatusFrom('democracy', ['Democracy.Started'])).toBe('started')
    expect(referendumStatusFrom('democracy', ['Democracy.Started', 'Democracy.Passed'])).toBe('passed')
    expect(referendumStatusFrom('democracy', ['Democracy.Started', 'Democracy.NotPassed'])).toBe('not passed')
    // OpenGov events must not resolve a Democracy referendum, or vice versa.
    expect(referendumStatusFrom('democracy', ['Referenda.Confirmed'])).toBe('unknown')
  })

  it('says unknown rather than guessing', () => {
    expect(referendumStatusFrom('opengov', [])).toBe('unknown')
    // Nothing in OPENGOV_STATUS may name a running event: a running word that
    // could be read out of a flat table is a second interpretation of the
    // lifecycle, and it is the one that drifted from opengovPhase.
    expect(referendumStatusFrom('opengov', ['Referenda.DecisionDepositPlaced'])).toBe('unknown')
  })

  // The directory word and the detail page's phase are one reading of one
  // lifecycle. Confirmation can abort and begin again, so only the LAST
  // ConfirmStarted counts — a flat "any ConfirmStarted means confirming" table
  // read `confirming` while the page correctly said `deciding`.
  it('agrees with the phase the detail page computes, abort included', () => {
    const lifecycles: string[][] = [
      ['Referenda.Submitted'],
      ['Referenda.Submitted', 'Referenda.DecisionDepositPlaced'],
      ['Referenda.Submitted', 'Referenda.DecisionStarted'],
      ['Referenda.Submitted', 'Referenda.DecisionStarted', 'Referenda.ConfirmStarted'],
      ['Referenda.Submitted', 'Referenda.DecisionStarted', 'Referenda.ConfirmStarted', 'Referenda.ConfirmAborted'],
      ['Referenda.Submitted', 'Referenda.DecisionStarted', 'Referenda.ConfirmStarted', 'Referenda.ConfirmAborted', 'Referenda.ConfirmStarted'],
    ]
    const expected = ['submitted', 'submitted', 'deciding', 'confirming', 'deciding', 'confirming']
    lifecycles.forEach((events, i) => {
      const rows = events.map((event_name, n) => ({ event_name, block_height: 1000 + n }))
      const phase = opengovPhase(rows)
      const status = referendumStatusFrom('opengov', events)
      expect(status, events.join(' ')).toBe(expected[i])
      // 'preparing' is the phase word for a referendum that has only been
      // submitted; the directory spells that state 'submitted'.
      expect(phase?.phase === 'preparing' ? 'submitted' : phase?.phase, events.join(' ')).toBe(status)
    })
  })

  // A concluded referendum has an outcome, not a phase — and the outcome wins
  // however the running events read.
  it('reports the outcome once the referendum concludes, never a phase', () => {
    const events = ['Referenda.Submitted', 'Referenda.DecisionStarted', 'Referenda.ConfirmStarted', 'Referenda.Rejected']
    expect(opengovPhase(events.map((event_name, n) => ({ event_name, block_height: 1000 + n })))).toBeNull()
    expect(referendumStatusFrom('opengov', events)).toBe('rejected')
  })
})

// 26 of 179 accounts changed their vote on Democracy 206, and only the last one
// counts — so the tally is per ACCOUNT, not per event.
describe('latestVotePerAccount', () => {
  const row = (who: string, block_height: number, event_index: number) =>
    ({ who, block_height, event_index }) as never

  it('keeps the newest vote per account', () => {
    const kept = latestVotePerAccount([
      row('0xaa', 100, 1), row('0xaa', 200, 1), row('0xbb', 150, 1),
    ])

    expect(kept).toHaveLength(2)
    expect(kept.find(r => (r as { who: string }).who === '0xaa')).toMatchObject({ block_height: 200 })
  })

  it('breaks a same-block tie on event index', () => {
    const kept = latestVotePerAccount([row('0xaa', 100, 5), row('0xaa', 100, 9)])

    expect(kept).toHaveLength(1)
    expect(kept[0]).toMatchObject({ event_index: 9 })
  })

  it('is case-insensitive on the account and drops empty voters', () => {
    expect(latestVotePerAccount([row('0xAA', 100, 1), row('0xaa', 200, 1)])).toHaveLength(1)
    expect(latestVotePerAccount([row('', 100, 1)])).toHaveLength(0)
  })
})

const voter = (over: Partial<ReferendumVoter>): ReferendumVoter => ({
  account: null, kind: 'Standard', side: 'Aye', conviction: 'Locked1x', convictionIndex: 1,
  balance: '0', ayeBalance: '0', nayBalance: '0', abstainBalance: '0',
  weightedAye: '0', weightedNay: '0', weighted: '0', valueUsd: null,
  blockHeight: 1, eventIndex: 0, extrinsicIndex: 0, timestamp: '', removed: false, ...over,
})

describe('tallyVoters', () => {
  it('sums weighted power per side and counts voters', () => {
    const tally = tallyVoters([
      voter({ side: 'Aye', balance: '100', weightedAye: '100', weighted: '100' }),
      voter({ side: 'Nay', balance: '50', weightedNay: '300', weighted: '300' }),
    ])

    expect(tally).toMatchObject({ ayes: '100', nays: '300', rawAyes: '100', rawNays: '50', ayeVoters: 1, nayVoters: 1, voters: 2 })
  })

  // A withdrawn vote backs nothing, so it is listed on the page but not tallied.
  it('excludes a withdrawn vote from every total', () => {
    const tally = tallyVoters([
      voter({ side: 'Aye', balance: '100', weightedAye: '100', weighted: '100' }),
      voter({ side: 'Aye', balance: '999', weightedAye: '999', weighted: '999', removed: true }),
    ])

    expect(tally).toMatchObject({ ayes: '100', rawAyes: '100', ayeVoters: 1, voters: 1 })
  })

  // A Split vote backs both sides at once and has no conviction, so it must not be
  // forced onto one side.
  it('puts a split vote on both sides and counts it once', () => {
    const tally = tallyVoters([
      voter({ kind: 'Split', side: 'Split', conviction: null, convictionIndex: null, balance: '30', ayeBalance: '10', nayBalance: '20', weightedAye: '10', weightedNay: '20', weighted: '30' }),
    ])

    expect(tally).toMatchObject({ ayes: '10', nays: '20', rawAyes: '10', rawNays: '20', ayeVoters: 0, nayVoters: 0, splitVoters: 1, voters: 1 })
  })

  it('adds exactly on 21-digit values', () => {
    const tally = tallyVoters([
      voter({ weightedAye: '324720460268124120655', weighted: '324720460268124120655' }),
      voter({ weightedAye: '1', weighted: '1' }),
    ])

    expect(tally.ayes).toBe('324720460268124120656')
  })

  // Support is the pre-conviction CAPITAL behind a referendum, and the pallet counts
  // only the capital that is not a nay: `Tally::add` moves aye capital and abstain
  // capital into `support` and leaves nay capital out entirely.
  //
  // Verified against the chain on every OpenGov referendum whose direct votes match
  // the chain tally exactly (so no delegation can hide a difference): 61 of them, and
  // this formula reproduces the chain's own support to the planck on all 61. OpenGov
  // 368 pins the nay exclusion — its counted nay capital is 26555471605027219227 and
  // the chain's support is 414293233712084572090, exactly the aye capital. OpenGov 60
  // pins the abstain inclusion: aye capital alone falls 425128000000000000 short of
  // its 440789637360488662047, which is precisely its abstain leg.
  describe('support', () => {
    it('counts aye capital and leaves nay capital out', () => {
      const tally = tallyVoters([
        voter({ side: 'Aye', balance: '100', weightedAye: '600', weighted: '600' }),
        voter({ side: 'Nay', balance: '50', weightedNay: '50', weighted: '50' }),
      ])

      expect(tally.support).toBe('100')
    })

    // A split vote's aye and abstain legs are capital behind the referendum; its nay
    // leg is not. Conviction never enters support — it is the raw balance either way.
    it('counts a split vote by its aye and abstain legs only', () => {
      const tally = tallyVoters([
        voter({
          kind: 'SplitAbstain', side: 'SplitAbstain', conviction: null, convictionIndex: null,
          balance: '60', ayeBalance: '10', nayBalance: '20', abstainBalance: '30',
          weightedAye: '1', weightedNay: '2', weighted: '3',
        }),
      ])

      expect(tally.support).toBe('40')
    })

    it('excludes a withdrawn vote', () => {
      const tally = tallyVoters([
        voter({ side: 'Aye', balance: '100', weightedAye: '100', weighted: '100' }),
        voter({ side: 'Aye', balance: '999', weightedAye: '999', weighted: '999', removed: true }),
      ])

      expect(tally.support).toBe('100')
    })

    it('adds exactly on 21-digit capital', () => {
      const tally = tallyVoters([
        voter({ side: 'Aye', balance: '414293233712084572090', weightedAye: '1', weighted: '1' }),
        voter({ side: 'Aye', balance: '1', weightedAye: '1', weighted: '1' }),
      ])

      expect(tally.support).toBe('414293233712084572091')
    })
  })
})

// Only a CONCLUDING event's tally is the referendum's last word. While a referendum
// is still running the sole tally-bearing event is Referenda.DecisionStarted, whose
// figure is a snapshot taken as the decision period opened — OpenGov 370 published
// 19211236354479984589 ayes there at block 13342550, eleven minutes after submission,
// and the votes indexed since add up to 789522038578859970114. The pallet keeps the
// live tally in Referenda.ReferendumInfoFor storage, which is not indexed, so a
// running referendum has no current chain tally to show at all.
describe('onChainTallyFrom', () => {
  const row = (event_name: string, block_height: number, tally?: { ayes: string; nays: string; support?: string }) => ({
    event_name,
    block_height,
    ts: '2026-07-27 11:38:03',
    args_json: JSON.stringify(tally ? { index: 370, tally } : { index: 370 }),
  })

  it('marks a concluding event tally as final', () => {
    const tally = onChainTallyFrom([
      row('Referenda.Submitted', 100),
      row('Referenda.DecisionStarted', 200, { ayes: '10', nays: '0', support: '5' }),
      row('Referenda.Confirmed', 900, { ayes: '990', nays: '7', support: '400' }),
    ])

    expect(tally).toEqual({ ayes: '990', nays: '7', support: '400', final: true, blockHeight: 900, timestamp: '2026-07-27 11:38:03' })
  })

  // The bug this guards: a running referendum's only tally is the decision-start
  // snapshot, and presenting it as the tally showed OpenGov 370 as 19.2M AYE while
  // thirty indexed votes already stood at 789.5M.
  it('marks a decision-start tally as not final', () => {
    const tally = onChainTallyFrom([
      row('Referenda.Submitted', 13_342_450),
      row('Referenda.DecisionStarted', 13_342_550, { ayes: '19211236354479984589', nays: '0', support: '4924401572117738847' }),
    ])

    expect(tally).toMatchObject({ ayes: '19211236354479984589', final: false, blockHeight: 13_342_550 })
  })

  // ConfirmStarted carries no tally on this chain (355 DecisionStarted and 333
  // Confirmed events carry one; all 337 ConfirmStarted carry none), so a referendum
  // deep into confirmation still has only its decision-start snapshot.
  it('ignores lifecycle events that carry no tally', () => {
    const tally = onChainTallyFrom([
      row('Referenda.DecisionStarted', 200, { ayes: '10', nays: '0', support: '5' }),
      row('Referenda.ConfirmStarted', 800),
      row('Referenda.DecisionDepositRefunded', 950),
    ])

    expect(tally).toMatchObject({ ayes: '10', final: false, blockHeight: 200 })
  })

  it('is null when no event carried a tally', () => {
    expect(onChainTallyFrom([row('Democracy.Started', 10), row('Democracy.Passed', 20)])).toBeNull()
  })
})

// The chain's tally includes delegated power, which emits no Voted event, so direct
// votes can only ever sum to at most the on-chain figure. Live check on OpenGov 39:
// on-chain ayes 1374035885979727209137 against 1371548208681485335833 direct.
describe('indirectTallyFrom', () => {
  const final = (ayes: string, nays: string): OnChainTally =>
    ({ ayes, nays, support: null, final: true, blockHeight: 1, timestamp: '' })
  it('reports the residual instead of hiding it', () => {
    const direct = tallyVoters([voter({ weightedAye: '1371548208681485335833', weighted: '1371548208681485335833' })])

    expect(indirectTallyFrom(final('1374035885979727209137', '0'), direct))
      .toEqual({ ayes: '2487677298241873304', nays: '0', support: null })
  })

  it('is null when the direct votes account for everything', () => {
    const direct = tallyVoters([voter({ weightedAye: '100', weighted: '100' })])

    expect(indirectTallyFrom(final('100', '0'), direct)).toBeNull()
  })

  // A direct sum above the on-chain figure would mean over-counting; clamp at zero
  // rather than rendering a negative "delegated" figure.
  it('never reports a negative residual', () => {
    const direct = tallyVoters([voter({ weightedAye: '500', weighted: '500' })])

    expect(indirectTallyFrom(final('100', '0'), direct)).toBeNull()
  })

  it('is null without an on-chain tally to compare against', () => {
    expect(indirectTallyFrom(null, tallyVoters([]))).toBeNull()
  })

  // A decision-start snapshot and the votes indexed since belong to different
  // moments, so their difference is not delegated power — it is just elapsed time.
  // OpenGov 370 would otherwise have reported the whole 770M gap as "delegated".
  it('is null when the chain tally is only a snapshot', () => {
    const direct = tallyVoters([voter({ weightedAye: '789522038578859970114', weighted: '789522038578859970114' })])
    const snapshot: OnChainTally =
      { ayes: '19211236354479984589', nays: '0', support: '4924401572117738847', final: false, blockHeight: 13_342_550, timestamp: '' }

    expect(indirectTallyFrom(snapshot, direct)).toBeNull()
  })
})

// A Split/SplitAbstain vote carries no conviction, and in both pallets "no conviction"
// means Conviction::None — the 0.1x class, not an unweighted balance. `Tally::add` runs
// each leg through `Conviction::None.votes(balance)` (capital / 10).
//
// Checked against the chain: Democracy 151's split voter put 150000000000000000 on each
// side, and the chain's nay tally at block 5270399 (the last block before the close) is
// 794600000000000000 — reachable only with the nay leg at 15000000000000000.
describe('split vote weighting', () => {
  const row = (over: Partial<VoteEventRow>): VoteEventRow => ({
    block_height: 5_270_300, event_index: 4, extrinsic_index: 2, ts: '2024-01-01 00:00:00',
    who: '0x'.padEnd(66, 'a'), kind: 'Standard', vote_byte: 129,
    balance: '0', aye: '0', nay: '0', abstain: '0', removed: 0, ...over,
  })
  const none = new Map<string, VotePosition>()

  it('weights each leg at 0.1x', () => {
    const split = toVoter(row({ kind: 'Split', aye: '150000000000000000', nay: '150000000000000000' }), none, null, 12)

    expect(split.weightedAye).toBe('15000000000000000')
    expect(split.weightedNay).toBe('15000000000000000')
    // The capital behind the vote is the full balance either way — only the VOTES scale.
    expect(split.balance).toBe('300000000000000000')
    expect(split.conviction).toBeNull()
  })

  it('leaves the abstain leg backing neither side but inside the capital', () => {
    const vote = toVoter(row({ kind: 'SplitAbstain', aye: '10000000000000', nay: '0', abstain: '990000000000000' }), none, null, 12)

    expect(vote.weightedAye).toBe('1000000000000')
    expect(vote.weightedNay).toBe('0')
    expect(vote.balance).toBe('1000000000000000')
  })

  it('is the same arithmetic weightedVotePower does for the None class', () => {
    const split = toVoter(row({ kind: 'Split', aye: '1000000000000000000', nay: '7' }), none, null, 12)

    expect(split.weightedAye).toBe(weightedVotePower(1_000_000_000_000_000_000n, 0).toString())
    // Floors, like every other 0.1x vote: 7 planck at 0.1x is 0, not 0.7.
    expect(split.weightedNay).toBe('0')
  })

  it('still weights a Standard vote by its own conviction class', () => {
    const aye = toVoter(row({ vote_byte: 134, balance: '222222000000000000' }), none, null, 12)

    expect(aye.side).toBe('Aye')
    expect(aye.conviction).toBe('Locked6x')
    expect(aye.weightedAye).toBe('1333332000000000000')
  })
})

// A withdrawal only cancels a vote cast BEFORE it. Democracy 206 has an account that
// removed its vote at block 7435528 and voted again at 7435531; the chain counted that
// second vote, and a set of "accounts that ever removed" would have dropped it. Six of the
// seven removers on that referendum did not come back, and excluding exactly those six
// reproduces the chain's tally at block 7451999 to the planck.
describe('withdrawal ordering', () => {
  const at = (blockHeight: number, extrinsicIndex: number | null): VotePosition => ({ blockHeight, extrinsicIndex })

  it('orders by block first, then by extrinsic within the block', () => {
    expect(isAfter(at(7_435_531, 1), at(7_435_528, 9))).toBe(true)
    expect(isAfter(at(7_435_528, 9), at(7_435_531, 1))).toBe(false)
    expect(isAfter(at(100, 4), at(100, 2))).toBe(true)
    expect(isAfter(at(100, 2), at(100, 4))).toBe(false)
    // The same extrinsic is not "after" itself, so a vote is never withdrawn by its own.
    expect(isAfter(at(100, 2), at(100, 2))).toBe(false)
  })

  it('treats a missing extrinsic index as earliest rather than as zero', () => {
    expect(isAfter(at(100, 0), at(100, null))).toBe(true)
    expect(isAfter(at(100, null), at(100, 0))).toBe(false)
  })

  const voteRow: VoteEventRow = {
    block_height: 7_435_531, event_index: 12, extrinsic_index: 2, ts: '2025-01-01 00:00:00',
    who: '0x5a1f7c909eadcc9eb86038d95f2317201198fc55298f4ef3a26b09e46fb09c4a',
    kind: 'Standard', vote_byte: 129, balance: '1000000000000000', aye: '0', nay: '0', abstain: '0', removed: 0,
  }

  it('keeps a vote recast after the removal', () => {
    const withdrawals = new Map([[voteRow.who, at(7_435_528, 2)]])

    expect(toVoter(voteRow, withdrawals, null, 12).removed).toBe(false)
  })

  it('drops a vote whose removal came later', () => {
    const withdrawals = new Map([[voteRow.who, at(7_437_561, 2)]])

    expect(toVoter(voteRow, withdrawals, null, 12).removed).toBe(true)
    // ...and a withdrawn vote is listed but not tallied.
    expect(tallyVoters([toVoter(voteRow, withdrawals, null, 12)]).ayes).toBe('0')
  })

  it('orders a removal and a vote in one extrinsic by their events, where both have one', () => {
    const same = (eventIndex: number | null): VotePosition => ({ blockHeight: voteRow.block_height, extrinsicIndex: 2, eventIndex })
    // remove_vote then vote in one batch: the vote (event 12) stands.
    expect(toVoter(voteRow, new Map([[voteRow.who, same(10)]]), null, 12).removed).toBe(false)
    // vote then remove_vote: withdrawn.
    expect(toVoter(voteRow, new Map([[voteRow.who, same(14)]]), null, 12).removed).toBe(true)
    // A removal known only by its call leaves the vote of its extrinsic standing.
    expect(toVoter(voteRow, new Map([[voteRow.who, same(null)]]), null, 12).removed).toBe(false)
    expect(isAfter(same(14), same(12))).toBe(true)
    expect(isAfter(same(12), same(12))).toBe(false)
  })

  it('ignores a removal by some other account', () => {
    const withdrawals = new Map([['0x'.padEnd(66, 'b'), at(9_999_999, 0)]])

    expect(toVoter(voteRow, withdrawals, null, 12).removed).toBe(false)
  })
})

// Democracy.Executed is the ENACTMENT, `delay` blocks after Democracy.Passed (600 for
// referendum 0). Counting it as the conclusion dated the referendum to its enactment and
// stretched the withdrawal window past the close, where a remove_vote is only an unlock.
describe('democracy lifecycle', () => {
  it('reads the most final status, enactment included', () => {
    expect(referendumStatusFrom('democracy', ['Democracy.Started', 'Democracy.Passed', 'Democracy.Executed'])).toBe('executed')
    expect(referendumStatusFrom('democracy', ['Democracy.Started', 'Democracy.NotPassed'])).toBe('not passed')
    expect(referendumStatusFrom('democracy', ['Democracy.Started', 'Democracy.Cancelled'])).toBe('cancelled')
    expect(referendumStatusFrom('democracy', ['Democracy.Started'])).toBe('started')
  })

  it('does not treat the enactment as the end of the vote', () => {
    expect(isConcludingEvent('Democracy.Passed')).toBe(true)
    expect(isConcludingEvent('Democracy.NotPassed')).toBe(true)
    expect(isConcludingEvent('Democracy.Cancelled')).toBe(true)
    expect(isConcludingEvent('Democracy.Executed')).toBe(false)
  })
})

// No Democracy event carries a tally. Started is {refIndex, threshold}, Passed/NotPassed/
// Cancelled are {refIndex}, Executed is {refIndex, result} — the pallet keeps its Tally
// inside Democracy::ReferendumInfoOf while Ongoing and replaces it with Finished at the
// close. OpenGov's Referenda.* events carry one, which is why only OpenGov has an
// authoritative figure to show.
describe('on-chain tally extraction', () => {
  it('reads the tally OpenGov puts on its lifecycle events', () => {
    expect(tallyFromArgs(JSON.stringify({
      index: 368, tally: { ayes: '1779098767527936185457', nays: '102519899710184616184', support: '414293233712084572090' },
    }))).toEqual({ ayes: '1779098767527936185457', nays: '102519899710184616184', support: '414293233712084572090' })
  })

  it('finds none on any Democracy event', () => {
    for (const args of [
      { refIndex: 206, threshold: { __kind: 'SuperMajorityApprove' } },
      { refIndex: 206 },
      { refIndex: 0, result: { __kind: 'Ok' } },
    ]) expect(tallyFromArgs(JSON.stringify(args))).toBeNull()
  })

  it('rejects a malformed tally rather than coercing it', () => {
    expect(tallyFromArgs('{"tally":{"ayes":"1e21","nays":"0"}}')).toBeNull()
    expect(tallyFromArgs('{"tally":{"ayes":12,"nays":0}}')).toBeNull()
    expect(tallyFromArgs('not json')).toBeNull()
  })
})

// The referendum index lives on the vote CALL, and resolving it out of
// price_data.raw_calls.args_json means reading a ~11 KB-per-row JSON column across
// every call in the referendum's window. That is what took referenda 21, 113 and 204
// to 2.5 GiB and 3.66 GiB of peak memory, over the 3.73 GiB request ceiling, and
// answered HTTP 500. The index now comes from the referendum-first
// governance_vote_calls projection, so raw_calls is only ever touched for the handful
// of wrapper extrinsics whose payload has to be decoded — by exact block, never by
// range.
// The directory's status word follows the call, not just the vote: an approved
// referendum whose scheduled enactment has dispatched reads 'executed', and a
// dispatch that errored still reads 'executed' but carries the fault for the
// badge to color. A CallUnavailable is not an execution and stays 'approved'.
describe('directory enactment upgrade', () => {
  const directoryRow = (index: number, events: string[]) => ({
    pallet: 'opengov', ref_index: index, events, block_height: 9_000_000 + index,
    ts: '2026-08-01 00:00:00', track_id: 5, submit_block: 8_000_000, submit_ext: -1,
  })
  const APPROVED = ['Referenda.Submitted', 'Referenda.Approved', 'Referenda.Confirmed']

  it('upgrades approved to executed on dispatch, red-flags a failed call, skips CallUnavailable', async () => {
    const query = vi.fn(async ({ query }: { query: string }) => ({
      json: async () => {
        if (query.includes('scheduler_named_dispatches')) {
          return [
            { task_id: referendumEnactmentTaskId(40), event_name: 'Scheduler.Dispatched', args_json: '{"result":{"__kind":"Ok"}}' },
            { task_id: referendumEnactmentTaskId(41), event_name: 'Scheduler.Dispatched', args_json: '{"result":{"__kind":"Err"}}' },
            { task_id: referendumEnactmentTaskId(42), event_name: 'Scheduler.CallUnavailable', args_json: '{}' },
            // A named scheduler task that is no referendum's enactment.
            { task_id: '0x' + 'de'.repeat(32), event_name: 'Scheduler.Dispatched', args_json: '{"result":{"__kind":"Ok"}}' },
          ]
        }
        if (query.includes('referendum_lifecycle_events')) {
          return [
            directoryRow(40, APPROVED), directoryRow(41, APPROVED), directoryRow(42, APPROVED),
            directoryRow(43, ['Referenda.Submitted', 'Referenda.Rejected']),
          ]
        }
        return []
      },
    }))
    initGovernanceService({ query } as never)
    initExplorerService({ query } as never)

    const byIndex = new Map((await getReferenda(123, 0)).map(row => [row.index, row]))
    expect(byIndex.get(40)).toMatchObject({ status: 'executed', enactment: 'ok' })
    expect(byIndex.get(41)).toMatchObject({ status: 'executed', enactment: 'failed' })
    expect(byIndex.get(42)).toMatchObject({ status: 'approved', enactment: 'unavailable' })
    expect(byIndex.get(43)).toMatchObject({ status: 'rejected', enactment: null })
  })
})

// The detail page's status word follows the call the same way the directory's does.
describe('detail page enactment upgrade', () => {
  it('reads an approved referendum whose call errored as executed, carrying the fault', async () => {
    const query = vi.fn(async ({ query }: { query: string }) => ({
      json: async () => {
        if (query.includes('scheduler_named_dispatches')) {
          return [{
            event_name: 'Scheduler.Dispatched', block_height: 9_930_000, event_index: 2,
            extrinsic_index: null, ts: '2025-10-16 00:00:00', args_json: '{"result":{"__kind":"Err"}}',
          }]
        }
        if (query.includes('referendum_lifecycle_events')) {
          return [
            { event_name: 'Referenda.Submitted', block_height: 9_900_000, extrinsic_index: 3, ts: '2025-10-14 00:00:00', args_json: '{"index":230,"track":1}' },
            { event_name: 'Referenda.Confirmed', block_height: 9_920_000, extrinsic_index: null, ts: '2025-10-15 00:00:00', args_json: '{"index":230,"tally":{"ayes":"10","nays":"0","support":"5"}}' },
          ]
        }
        return []
      },
    }))
    initGovernanceService({ query } as never)
    initExplorerService({ query } as never)

    const detail = await getReferendum('opengov', 230, 7)
    expect(detail).toMatchObject({ status: 'executed', enactment: 'failed' })
    // The history keeps the enactment as its own entry; refunds etc stay untouched.
    expect(detail!.timeline.some(entry => entry.outcome === 'failed')).toBe(true)
  })
})

// The proposer is the account the submit ran as, never an outer signer acting for it.
describe('referendum proposer', () => {
  const SIGNER = `0x${'51'.repeat(32)}`
  const REAL = `0x${'50'.repeat(32)}`
  const setup = (proxied: boolean) => {
    const query = vi.fn(async ({ query }: { query: string }) => ({
      json: async () => {
        if (query.includes('referendum_lifecycle_events')) {
          return [
            { event_name: 'Referenda.Submitted', block_height: 9_900_000, extrinsic_index: 3, ts: '2025-10-14 00:00:00', args_json: '{"index":231,"track":1}' },
            { event_name: 'Referenda.Rejected', block_height: 9_920_000, extrinsic_index: null, ts: '2025-10-15 00:00:00', args_json: '{"index":231,"tally":{"ayes":"0","nays":"10","support":"5"}}' },
          ]
        }
        if (query.includes('FROM price_data.raw_extrinsics')) return [{ block_height: 9_900_000, extrinsic_index: 3, who: SIGNER }]
        if (query.includes('proxy_call_activity')) return proxied ? [{ block_height: 9_900_000, extrinsic_index: 3, call_address: 'root', real_account: REAL }] : []
        return []
      },
    }))
    initGovernanceService({ query } as never)
    initExplorerService({ query } as never)
  }

  it('is the proxied account for a submit dispatched through a proxy, and the signer otherwise', async () => {
    setup(true)
    expect((await getReferendum('opengov', 231, 7))?.proposer?.accountId).toBe(REAL)
    setup(false)
    expect((await getReferendum('opengov', 231, 8))?.proposer?.accountId).toBe(SIGNER)
  })
})

// A voter's USD figure is the CAPITAL behind the vote (its locked balance), never the
// conviction-weighted votes — 6x is voting power, not value — and it is valued at the
// HDX close the vote was cast under, like every other historical flow.
describe('referendum voter value', () => {
  const row = (over: Partial<VoteEventRow>): VoteEventRow => ({
    block_height: 9_800_000, event_index: 7, extrinsic_index: 2, ts: '2025-10-05 00:00:00',
    who: `0x${'11'.repeat(32)}`, kind: 'Standard', vote_byte: 134,
    balance: '0', aye: '0', nay: '0', abstain: '0', removed: 0, ...over,
  })
  const none = new Map<string, VotePosition>()
  const BALANCE = '69986329297353987554'

  it('values the balance, whatever the conviction', () => {
    const price = 0.004612
    const values = [128, 129, 131, 134].map(vote_byte => toVoter(row({ vote_byte, balance: BALANCE }), none, price, 12))
    // 0.1x and 6x weigh 60:1 in votes but stand on the same capital.
    expect(new Set(values.map(v => v.weighted)).size).toBe(4)
    for (const v of values) {
      expect(v.valueUsd).toBe(values[0].valueUsd)
      expect(v.valueUsd! / price).toBeCloseTo(Number(BALANCE) / 1e12, 6)
    }
  })

  it('values a split vote on all of its capital, the abstain leg included', () => {
    const v = toVoter(row({ kind: 'SplitAbstain', aye: '1000000000000', nay: '2000000000000', abstain: '3000000000000' }), none, 2, 12)
    expect(v.valueUsd).toBeCloseTo(12, 9)
  })

  // Two voters with the same capital at different convictions, voting in different hours
  // whose HDX closes differ: each is the balance at ITS hour's close — not the votes, and
  // not today's price.
  it('prices each voter at the close of the hour it voted in', async () => {
    const A = `0x${'21'.repeat(32)}`
    const B = `0x${'22'.repeat(32)}`
    // Hours used only here, so the process-wide close cache cannot answer from another test.
    const closes: Record<string, string> = { '2025-03-07 09:00:00': '0.010000000000', '2025-03-08 14:00:00': '0.020000000000' }
    const seen: string[] = []
    const rowsFor = (query: string): unknown[] => {
      if (query.includes('price_data.ohlc_1h')) {
        return [...query.matchAll(/\((\d+),'([^']+)'\)/g)]
          .map(([, id, ts]) => ({ asset_id: Number(id), ts, close: Number(id) === 0 ? closes[ts] : undefined }))
          .filter(r => r.close != null)
      }
      if (query.includes('price_data.referendum_lifecycle_events')) {
        return [
          { event_name: 'Democracy.Started', block_height: 9_700_000, extrinsic_index: null, ts: '2025-03-01 00:00:00', args_json: '{"refIndex":3205}' },
          { event_name: 'Democracy.NotPassed', block_height: 9_900_000, extrinsic_index: null, ts: '2025-03-20 00:00:00', args_json: '{"refIndex":3205}' },
        ]
      }
      if (query.includes("event_name = 'Democracy.Voted'")) {
        return [
          { ...row({ who: A, vote_byte: 128, balance: BALANCE, ts: '2025-03-07 09:41:00' }), block_height: 9_750_000, event_index: 4 },
          { ...row({ who: B, vote_byte: 134, balance: BALANCE, ts: '2025-03-08 14:05:00' }), block_height: 9_760_000, event_index: 5 },
        ]
      }
      return []
    }
    const query = vi.fn(async ({ query }: { query: string }) => {
      seen.push(query)
      return { json: async () => rowsFor(query) }
    })
    initGovernanceService({ query } as never)
    initExplorerService({ query } as never)

    const detail = await getReferendum('democracy', 3205, 10)
    const byWho = new Map(detail!.voters.map(v => [v.account!.accountId, v]))
    const capital = Number(BALANCE) / 1e12
    expect(byWho.get(A)!.valueUsd).toBeCloseTo(capital * 0.01, 6)
    expect(byWho.get(B)!.valueUsd).toBeCloseTo(capital * 0.02, 6)
    expect(seen.some(sql => sql.includes("(0,'2025-03-07 09:00:00')") && sql.includes("(0,'2025-03-08 14:00:00')"))).toBe(true)

    // A tallies-only read (the turnout stats) neither values nor reads a price.
    seen.length = 0
    const bare = await getReferendum('democracy', 3205, 10, { valued: false })
    expect(bare!.voters.every(v => v.valueUsd === null)).toBe(true)
    expect(bare!.directTally).toEqual(detail!.directTally)
    expect(seen.some(sql => sql.includes('ohlc_1h'))).toBe(false)
  })
})

describe('referendum page read bounds', () => {
  const rowsFor = (query: string): unknown[] => {
    if (query.includes('price_data.referendum_lifecycle_events')) {
      return [
        { event_name: 'Referenda.Submitted', block_height: 9_721_074, extrinsic_index: 3, ts: '2025-10-01 00:00:00', args_json: '{"index":204,"track":1}' },
        { event_name: 'Referenda.TimedOut', block_height: 9_922_674, extrinsic_index: null, ts: '2025-10-15 00:00:00', args_json: '{"index":204,"tally":{"ayes":"10","nays":"0","support":"5"}}' },
      ]
    }
    if (query.includes('price_data.governance_vote_calls') && query.includes('vote_kind')) {
      return [{
        block_height: 9_800_000, extrinsic_index: 2, ts: '2025-10-05 00:00:00',
        who: `0x${'11'.repeat(32)}`, kind: 'Standard', vote_byte: 129, balance: '1000', aye: '', nay: '', abstain: '',
      }]
    }
    if (query.includes('price_data.governance_vote_calls')) return [{ block_height: 9_800_000, extrinsic_index: 2, n: 1 }]
    if (query.includes("event_name = 'ConvictionVoting.Voted'") && query.includes('count()')) {
      return [{ block_height: 9_800_000, extrinsic_index: 2, n: 1 }, { block_height: 9_810_000, extrinsic_index: 4, n: 1 }]
    }
    if (query.includes("event_name = 'ConvictionVoting.Voted'")) {
      return [{
        block_height: 9_800_000, event_index: 7, extrinsic_index: 2, ts: '2025-10-05 00:00:00',
        who: `0x${'11'.repeat(32)}`, kind: 'Standard', vote_byte: 129, balance: '1000', aye: '', nay: '', abstain: '', removed: 0,
      }]
    }
    return []
  }

  it('never resolves a referendum index out of raw_calls JSON, and reads raw_calls by key only', async () => {
    const seen: string[] = []
    const query = vi.fn(async ({ query }: { query: string }) => {
      seen.push(query)
      return { json: async () => rowsFor(query) }
    })
    initGovernanceService({ query } as never)
    initExplorerService({ query } as never)

    const detail = await getReferendum('opengov', 204, 7)
    expect(detail?.votesTotal).toBe(1)

    const rawCallReads = seen.filter(sql => sql.includes('price_data.raw_calls'))
    expect(rawCallReads.length).toBeGreaterThan(0)
    for (const sql of rawCallReads) {
      expect(sql).not.toMatch(/JSONExtract\w*\(args_json, '(pollIndex|refIndex|index)'\)/)
      expect(sql).not.toMatch(/block_height >=/)
      expect(sql).toMatch(/block_height IN \{blocks:Array\(UInt32\)\}/)
    }
    // And the index really is resolved from the projection, keyed by (pallet, ref_index).
    expect(seen.some(sql => /price_data\.governance_vote_calls[\s\S]*pallet = \{pallet:String\} AND ref_index = \{idx:UInt32\}/.test(sql))).toBe(true)
  })
})

// A wrapper payload only has to be decoded for a vote no direct ConvictionVoting.vote
// call explains. Counting per extrinsic is what makes that set small: a batch of five
// votes is five call rows, and an extrinsic that voted on some OTHER referendum is
// explained by its own call — the earlier "not one of THIS referendum's calls" test
// dragged 2,705 such extrinsics into the decode pass on referendum 204 alone.
describe('unexplained vote extrinsics', () => {
  it('keeps only extrinsics with more Voted events than direct vote calls', () => {
    const keys = unexplainedVoteKeys(
      [
        { block_height: 100, extrinsic_index: 2, n: 1 }, // direct vote on another referendum
        { block_height: 101, extrinsic_index: 3, n: 5 }, // batch of five, all direct
        { block_height: 102, extrinsic_index: 2, n: 1 }, // gasless permit vote, no call row
        { block_height: 103, extrinsic_index: 4, n: 3 }, // batch of three, one wrapped
      ],
      [
        { block_height: 100, extrinsic_index: 2, n: 1 },
        { block_height: 101, extrinsic_index: 3, n: 5 },
        { block_height: 103, extrinsic_index: 4, n: 2 },
      ],
    )
    expect([...keys].sort()).toEqual(['102:2', '103:4'])
  })

  it('treats a failed vote call as no explanation at all', () => {
    // Only successful calls are counted, so an extrinsic whose vote call failed and
    // whose permit vote succeeded still has to be decoded.
    expect([...unexplainedVoteKeys([{ block_height: 200, extrinsic_index: 1, n: 1 }], [])]).toEqual(['200:1'])
  })
})

// No Democracy event names a proposal, so the hash comes from the enactment:
// `do_enact_proposal` reads the preimage and dispatches it in one block, emitting
// Democracy.PreimageUsed{proposalHash} before the Democracy.Executed{refIndex} that
// reports the outcome. Each of the 49 enactment blocks in Hydration's history holds
// exactly one of each, and anything else must resolve to nothing rather than a guess —
// a wrong proposal on a referendum page is worse than none.
describe('democracy proposal hash from the enactment block', () => {
  const HASH = `0x${'ab'.repeat(32)}`
  const answer = (rows: unknown[]) => vi.fn(async ({ query }: { query: string }) => ({
    json: async () => {
      if (query.includes('price_data.referendum_lifecycle_events')) {
        return [
          { event_name: 'Democracy.Started', block_height: 793_680, extrinsic_index: null, ts: '2022-01-01 00:00:00', args_json: '{"refIndex":7}' },
          { event_name: 'Democracy.Passed', block_height: 794_580, extrinsic_index: null, ts: '2022-01-02 00:00:00', args_json: '{"refIndex":7}' },
          { event_name: 'Democracy.Executed', block_height: 795_180, extrinsic_index: null, ts: '2022-01-03 00:00:00', args_json: '{"refIndex":7}' },
        ]
      }
      if (query.includes('Democracy.PreimageUsed')) return rows
      if (query.includes('price_data.referendum_proposals')) {
        return [{ pallet: 'ParachainSystem', call_name: 'authorize_upgrade', args_json: '{}', encoded: '0x00', byte_length: 34, decode_error: '' }]
      }
      return []
    },
  }))

  const detailWith = async (rows: unknown[], index: number) => {
    const query = answer(rows)
    initGovernanceService({ query } as never)
    initExplorerService({ query } as never)
    return getReferendum('democracy', index, 10)
  }

  it('pairs the one PreimageUsed with the one Executed in the block', async () => {
    const detail = await detailWith([
      { event_name: 'Democracy.PreimageUsed', event_index: 1, args_json: `{"proposalHash":"${HASH}","provider":"0x00"}` },
      { event_name: 'Democracy.Executed', event_index: 3, args_json: '{"refIndex":7,"result":{"__kind":"Ok"}}' },
    ], 7)
    expect(detail?.proposalHash).toBe(HASH)
    expect(detail?.proposalCall?.callName).toBe('authorize_upgrade')
  })

  it('refuses to guess when the block enacted more than one referendum', async () => {
    const detail = await detailWith([
      { event_name: 'Democracy.PreimageUsed', event_index: 1, args_json: `{"proposalHash":"${HASH}"}` },
      { event_name: 'Democracy.Executed', event_index: 2, args_json: '{"refIndex":7}' },
      { event_name: 'Democracy.PreimageUsed', event_index: 3, args_json: `{"proposalHash":"0x${'cd'.repeat(32)}"}` },
      { event_name: 'Democracy.Executed', event_index: 4, args_json: '{"refIndex":8}' },
    ], 8)
    expect(detail?.proposalHash).toBeNull()
    expect(detail?.proposalCall).toBeNull()
  })

  it('refuses a block whose Executed names another referendum', async () => {
    const detail = await detailWith([
      { event_name: 'Democracy.PreimageUsed', event_index: 1, args_json: `{"proposalHash":"${HASH}"}` },
      { event_name: 'Democracy.Executed', event_index: 3, args_json: '{"refIndex":9}' },
    ], 9)
    expect(detail?.proposalHash).toBe(HASH)
    const other = await detailWith([
      { event_name: 'Democracy.PreimageUsed', event_index: 1, args_json: `{"proposalHash":"${HASH}"}` },
      { event_name: 'Democracy.Executed', event_index: 3, args_json: '{"refIndex":11}' },
    ], 10)
    expect(other?.proposalHash).toBeNull()
  })

  it('leaves a referendum that emitted no PreimageUsed without a proposal', async () => {
    const detail = await detailWith([
      { event_name: 'Democracy.Executed', event_index: 3, args_json: '{"refIndex":12}' },
    ], 12)
    expect(detail?.proposalHash).toBeNull()
    expect(detail?.proposalCall).toBeNull()
  })
})

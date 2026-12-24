import { describe, expect, it, vi } from 'vitest'
import { foldAccountVotes, getAccountReferendumVotes, initAccountReferendumVotes, type ReferendumWindow, type RemovalSourceRow, type VoteSourceRow } from '../src/services/accountReferendumVotes.ts'
import { CONVICTION_VOTED_FIRST_BLOCK, initGovernanceService } from '../src/services/governanceService.ts'
import { CONVICTION_STATE_FROM_BLOCK, initConvictionState } from '../src/services/convictionState.ts'
import { initExplorerService } from '../src/services/explorerService.ts'
import { resetCacheForTests } from '../src/services/cache.ts'

// An account's votes as they stood: the last vote per referendum, unless withdrawn while
// the referendum was open — the referendum page's own rules, applied account-first.
const ALICE = `0x${'a1'.repeat(32)}`
const E = CONVICTION_VOTED_FIRST_BLOCK // the event era starts here

const vote = (over: Partial<VoteSourceRow>): VoteSourceRow => ({
  who: ALICE, ref: 1, blockHeight: E + 100, extrinsicIndex: 2, eventIndex: null, callAddress: '', kind: 'Standard',
  voteByte: 0x80 | 3, balance: '1000', aye: '', nay: '', abstain: '', timestamp: '2026-01-01 00:00:00', ...over,
})
const removal = (over: Partial<RemovalSourceRow>): RemovalSourceRow => ({
  who: ALICE, ref: 1, blockHeight: E + 200, extrinsicIndex: 3, eventIndex: null, confirmed: true, ...over,
})
const windows = (entries: Array<[number, number | null]>): Map<number, ReferendumWindow> =>
  new Map(entries.map(([ref, concluded]) => [ref, { submittedBlock: 0, concludedAt: concluded == null ? null : { blockHeight: concluded, extrinsicIndex: null } }]))

describe('account vote fold', () => {
  it('keeps the last vote per referendum and decodes a standard vote', () => {
    const out = foldAccountVotes([vote({ blockHeight: E + 100, voteByte: 0 }), vote({ blockHeight: E + 150, voteByte: 0x80 | 6, balance: '7' })], [], windows([[1, E + 500]]))
    expect(out).toEqual([{
      account: ALICE, referendumIndex: 1, kind: 'Standard', aye: true, conviction: 6,
      balance: '7', ayeBalance: '7', nayBalance: '0', abstainBalance: '0',
      votedAt: { blockHeight: E + 150, extrinsicIndex: 2, timestamp: '2026-01-01 00:00:00' },
    }])
  })

  it('states a split vote by its legs, with no conviction', () => {
    const [split] = foldAccountVotes([vote({ kind: 'Split', aye: '30', nay: '20' })], [], windows([[1, null]]))
    expect(split).toMatchObject({ kind: 'Split', aye: null, conviction: 0, balance: '50', ayeBalance: '30', nayBalance: '20', abstainBalance: '0' })
    const [abstain] = foldAccountVotes([vote({ kind: 'SplitAbstain', aye: '1', nay: '2', abstain: '3' })], [], windows([[1, null]]))
    expect(abstain).toMatchObject({ kind: 'SplitAbstain', balance: '6', abstainBalance: '3' })
  })

  it('drops a vote withdrawn while the poll was open, and keeps one removed after it closed', () => {
    const v = vote({})
    // Withdrawn while running (VoteRemoved confirmed, before the conclusion).
    expect(foldAccountVotes([v], [removal({ blockHeight: E + 200 })], windows([[1, E + 500]]))).toEqual([])
    // Removed after the close: the vote counted and still stands.
    expect(foldAccountVotes([v], [removal({ blockHeight: E + 600, confirmed: false })], windows([[1, E + 500]]))).toHaveLength(1)
    // A removal the pallet did not confirm with VoteRemoved is not a withdrawal.
    expect(foldAccountVotes([v], [removal({ blockHeight: E + 200, confirmed: false })], windows([[1, E + 500]]))).toHaveLength(1)
    // A running referendum: a confirmed removal withdraws.
    expect(foldAccountVotes([v], [removal({})], windows([[1, null]]))).toEqual([])
  })

  it('a vote recast after a withdrawal stands', () => {
    const out = foldAccountVotes([vote({ blockHeight: E + 100 }), vote({ blockHeight: E + 300, balance: '5' })], [removal({ blockHeight: E + 200 })], windows([[1, E + 500]]))
    expect(out).toHaveLength(1)
    expect(out[0].balance).toBe('5')
  })

  it('before the event era, a removal is a withdrawal exactly when it precedes the conclusion', () => {
    const early = vote({ blockHeight: 1_000, ref: 2 })
    expect(foldAccountVotes([early], [removal({ ref: 2, blockHeight: 1_500, confirmed: false })], windows([[2, 2_000]]))).toEqual([])
    expect(foldAccountVotes([early], [removal({ ref: 2, blockHeight: 2_500, confirmed: false })], windows([[2, 2_000]]))).toHaveLength(1)
  })

  it('ignores votes after the close and referenda it does not know', () => {
    expect(foldAccountVotes([vote({ blockHeight: E + 900 })], [], windows([[1, E + 500]]))).toEqual([])
    expect(foldAccountVotes([vote({ ref: 99 })], [], windows([[1, null]]))).toEqual([])
  })

  it('lists newest referendum first, one row per voting account', () => {
    const bob = `0x${'b2'.repeat(32)}`
    const out = foldAccountVotes([vote({ ref: 1 }), vote({ ref: 3 }), vote({ ref: 3, who: bob })], [], windows([[1, null], [3, null]]))
    expect(out.map(v => [v.referendumIndex, v.account])).toEqual([[3, ALICE], [3, bob], [1, ALICE]])
  })
})

// The account-first read end to end over a fake ClickHouse: a direct call, a gasless
// permit vote, a proxied vote and a batched (wrapped) removal, each decoded the way the
// referendum page decodes them.
describe('account vote reconstruction', () => {
  const VOTER = `0x${'c3'.repeat(32)}`
  const permitData = (ref: number, voteByte: number, balance: bigint): string => {
    const bytes = [0x24, 0x00, ref << 2, 0x00, voteByte]
    for (let i = 0; i < 16; i++) bytes.push(Number((balance >> BigInt(8 * i)) & 0xffn))
    return `0x${Buffer.from(bytes).toString('hex')}`
  }
  const lifecycle = (ref: number, concluded: number | null) => [
    { ref_index: ref, event_name: 'Referenda.Submitted', block_height: E + 10, extrinsic_index: 1, ts: '2026-01-01 00:00:00', args_json: JSON.stringify({ index: ref, track: 0 }) },
    ...(concluded ? [{ ref_index: ref, event_name: 'Referenda.Confirmed', block_height: concluded, extrinsic_index: null, ts: '2026-01-02 00:00:00', args_json: '{}' }] : []),
  ]
  const tables: Array<[string, Record<string, unknown>[]]> = [
    ['referendum_lifecycle_events', [...lifecycle(1, E + 500), ...lifecycle(2, E + 500), ...lifecycle(3, null)]],
    ['governance_vote_calls_by_voter', [
      { who: VOTER, ref_index: 1, block_height: E + 100, extrinsic_index: 2, call_address: '1', call_name: 'ConvictionVoting.vote', vote_kind: 'Standard', vote_byte: 0x82, balance: '100', aye: '', nay: '', abstain: '', ts: '2026-01-01 01:00:00' },
    ]],
    ['account_activity_v3', [
      { account: VOTER, block_height: E + 100, event_index: 5, extrinsic_index: 2, event_name: 'ConvictionVoting.Voted' },
      { account: VOTER, block_height: E + 200, event_index: 7, extrinsic_index: 3, event_name: 'ConvictionVoting.Voted' },
      { account: VOTER, block_height: E + 210, event_index: 3, extrinsic_index: 4, event_name: 'ConvictionVoting.Voted' },
      { account: VOTER, block_height: E + 300, event_index: 9, extrinsic_index: 6, event_name: 'ConvictionVoting.VoteRemoved' },
    ]],
    ['raw_calls', [
      { block_height: E + 200, extrinsic_index: 3, args_json: JSON.stringify({ data: permitData(2, 0x81, 250n) }) },
      { block_height: E + 210, extrinsic_index: 4, args_json: JSON.stringify({ real: VOTER, call: { __kind: 'ConvictionVoting', value: { __kind: 'vote', pollIndex: 3, vote: { __kind: 'Standard', vote: 0x03, balance: '70' } } } }) },
      { block_height: E + 300, extrinsic_index: 6, args_json: JSON.stringify({ calls: [{ __kind: 'ConvictionVoting', value: { __kind: 'remove_vote', class: 0, index: 2 } }] }) },
    ]],
    ['vote_activity', [
      { block_height: E + 200, event_index: 7, who: VOTER, kind: 'Standard', vote_byte: 0x81, balance: '250', aye: '', nay: '', abstain: '', ts: '2026-01-01 02:00:00' },
      { block_height: E + 210, event_index: 3, who: VOTER, kind: 'Standard', vote_byte: 0x03, balance: '70', aye: '', nay: '', abstain: '', ts: '2026-01-01 03:00:00' },
    ]],
  ]
  const client = { query: vi.fn(async ({ query }: { query: string }) => {
    const hit = tables.find(([table]) => query.includes(`price_data.${table}`))
    return { json: async () => (hit ? hit[1] : []) }
  }) }

  it('lists the direct and the wrapped votes and drops the one a wrapped removal withdrew', async () => {
    resetCacheForTests()
    initExplorerService(client as never)
    initGovernanceService(client as never)
    initAccountReferendumVotes(client as never)
    const out = await getAccountReferendumVotes(VOTER)
    expect(out?.votes.map(v => [v.referendumIndex, v.aye, v.conviction, v.balance, v.votedAt.blockHeight])).toEqual([
      [3, false, 3, '70', E + 210],
      [1, true, 2, '100', E + 100],
    ])
  })

  it('keeps the permit vote when nothing withdrew it', async () => {
    resetCacheForTests()
    tables[1][1] = [...tables[1][1]]
    tables[2][1] = tables[2][1].filter(row => row.event_name !== 'ConvictionVoting.VoteRemoved')
    const out = await getAccountReferendumVotes(VOTER)
    expect(out?.votes.find(v => v.referendumIndex === 2)).toMatchObject({ aye: true, conviction: 1, balance: '250', votedAt: { blockHeight: E + 200 } })
  })
  // OpenGov 480: a liquidation removed a standing vote; no remove_vote call or wrapper names it.
  it('drops a vote the runtime itself removed, by the voting state around the block', async () => {
    resetCacheForTests()
    const S = CONVICTION_STATE_FROM_BLOCK
    const state = (polls: number[]) => JSON.stringify({ 0: { __kind: 'Casting', value: { delegations: { capital: '0', votes: '0' }, prior: [0, '0'], votes: polls.map(p => [p, { __kind: 'Standard', balance: '100', vote: 0x82 }]) } } })
    const call = (ref: number, block: number) => ({ ...tables[1][1][0], ref_index: ref, block_height: block })
    const rows: Record<string, Record<string, unknown>[]> = {
      referendum_lifecycle_events: [...lifecycle(1, S + 900), ...lifecycle(2, S + 900)],
      governance_vote_calls_by_voter: [call(1, S + 100), call(2, S + 110)],
      account_activity_v3: [
        { account: VOTER, block_height: S + 100, event_index: 5, extrinsic_index: 2, event_name: 'ConvictionVoting.Voted' },
        { account: VOTER, block_height: S + 110, event_index: 5, extrinsic_index: 2, event_name: 'ConvictionVoting.Voted' },
        { account: VOTER, block_height: S + 300, event_index: 19, extrinsic_index: 2, event_name: 'ConvictionVoting.VoteRemoved' },
      ],
      conviction_voting_state: [{ account_id: VOTER, b: S + 110, v: state([1, 2]) }, { account_id: VOTER, b: S + 300, v: state([1]) }],
    }
    const own = { query: vi.fn(async ({ query }: { query: string }) => ({ json: async () => rows[Object.keys(rows).find(t => new RegExp(`price_data\\.${t}\\b`).test(query)) ?? ''] ?? [] })) }
    initExplorerService(own as never)
    initGovernanceService(own as never)
    initConvictionState(own as never)
    initAccountReferendumVotes(own as never)
    const out = await getAccountReferendumVotes(VOTER)
    expect(out?.votes.map(v => v.referendumIndex)).toEqual([1])
  })
})

import { beforeEach, describe, expect, it } from 'vitest'
import { initExplorerService } from '../src/services/explorerService.ts'
import { getReferendum, getReferendumTurnout, hiddenActsOfAllHistory, initGovernanceService } from '../src/services/governanceService.ts'

// The turnout statistics and the referendum page state one tally, and a walk over many
// referenda reads the acts a wrapper hides once for all of them. Both must hold for every
// way a vote can be cast, changed and withdrawn.

const who = (n: number) => `0x${n.toString(16).padStart(64, '0')}`
interface Payload { kind?: string; vote_byte?: number; balance?: string; aye?: string; nay?: string; abstain?: string }
interface Act extends Payload { block: number; ext: number; who: string; name: string }
const AYE_1X = 129, NAY_1X = 1

// Referendum A ran over blocks 9,000,000-9,100,000, B runs since 9,050,000; every block
// lies in the event era.
function chain(a: number, b: number) {
  const calls: (Act & { ref: number; success: number })[] = []
  const events: (Act & { index: number })[] = []
  const wrappers: { block_height: number; extrinsic_index: number; args_json: string }[] = []
  let index = 0
  const payload = (p: Payload) => ({ kind: 'Standard', vote_byte: 0, balance: '', aye: '', nay: '', abstain: '', ...p })
  const direct = (name: string, event: string | null, block: number, ext: number, voter: string, ref: number, p: Payload = {}, success = 1) => {
    calls.push({ block, ext, who: voter, name, ref, success, ...payload(p) })
    if (event && success) events.push({ block, ext, who: voter, name: event, index: ++index, ...payload(p) })
  }
  const vote = (block: number, ext: number, voter: string, ref: number, p: Payload, success = 1) => direct('ConvictionVoting.vote', 'ConvictionVoting.Voted', block, ext, voter, ref, p, success)
  // A removal after the close emits no event: it only unlocks the balance.
  const remove = (block: number, ext: number, voter: string, ref: number, open = true) => direct('ConvictionVoting.remove_vote', open ? 'ConvictionVoting.VoteRemoved' : null, block, ext, voter, ref)
  const wrapped = (block: number, ext: number, voter: string, ref: number, p: Payload | 'removal') => {
    const call = p === 'removal' ? { __kind: 'remove_vote', index: ref } : { __kind: 'vote', pollIndex: ref, vote: { __kind: 'Standard', ...p } }
    wrappers.push({ block_height: block, extrinsic_index: ext, args_json: JSON.stringify({ calls: [{ __kind: 'ConvictionVoting', value: call }] }) })
    events.push({ block, ext, who: voter, name: p === 'removal' ? 'ConvictionVoting.VoteRemoved' : 'ConvictionVoting.Voted', index: ++index, ...payload(p === 'removal' ? {} : p) })
  }
  const lifecycle: Record<number, { event_name: string; block_height: number; extrinsic_index: number | null; ts: string; args_json: string }[]> = {
    [a]: [
      { event_name: 'Referenda.Submitted', block_height: 9_000_000, extrinsic_index: 2, ts: '2025-08-01 00:00:00', args_json: `{"index":${a},"track":1}` },
      { event_name: 'Referenda.Confirmed', block_height: 9_100_000, extrinsic_index: null, ts: '2025-08-08 00:00:00', args_json: `{"index":${a},"tally":{"ayes":"1000000","nays":"0","support":"5"}}` },
      { event_name: 'Referenda.DecisionDepositRefunded', block_height: 9_200_000, extrinsic_index: 2, ts: '2025-08-15 00:00:00', args_json: `{"index":${a}}` },
    ],
    [b]: [{ event_name: 'Referenda.Submitted', block_height: 9_050_000, extrinsic_index: 2, ts: '2025-08-04 00:00:00', args_json: `{"index":${b},"track":1}` }],
  }
  const seen: string[] = []
  const answer = (q: string, p: Record<string, never>): unknown[] => {
    const { idx, from, to, blocks } = p as unknown as { idx: number; from: number; to: number; blocks: number[] }
    const inWindow = (x: Act) => x.block >= from && x.block <= to
    const at = (x: Act) => ({ block_height: x.block, extrinsic_index: x.ext })
    if (q.includes('referendum_lifecycle_events')) return lifecycle[idx] ?? []
    if (q.includes('scheduler_named_dispatches')) return [{ event_name: 'Scheduler.Dispatched', block_height: 9_110_000, event_index: 1, extrinsic_index: null, ts: '2025-08-09 00:00:00', args_json: '{"result":{"__kind":"Ok"}}' }]
    if (q.includes('max(block_height) AS h')) return [{ h: 9_300_000 }]
    if (q.includes('explained')) {
      const { event, calls: names } = p as unknown as { event: string; calls: string[] }
      const count = new Map<string, { block_height: number; extrinsic_index: number; n: number; explained: number }>()
      const bump = (x: Act, key: 'n' | 'explained') => {
        const id = `${x.block}:${x.ext}`
        const held = count.get(id) ?? { ...at(x), n: 0, explained: 0 }
        held[key]++
        count.set(id, held)
      }
      for (const e of events) if (e.name === event && inWindow(e)) bump(e, 'n')
      for (const c of calls) if (names.includes(c.name) && c.success && inWindow(c)) bump(c, 'explained')
      return [...count.values()].filter(x => x.n !== x.explained)
    }
    if (q.includes('vote_kind AS kind')) return calls.filter(c => c.name === 'ConvictionVoting.vote' && c.ref === idx && c.success && inWindow(c)).map(c => ({ ...at(c), ts: '2025-08-05 00:00:00', who: c.who, kind: c.kind, vote_byte: c.vote_byte, balance: c.balance, aye: c.aye, nay: c.nay, abstain: c.abstain }))
    if (q.includes('call_name IN {calls:Array(String)}')) return calls.filter(c => c.name !== 'ConvictionVoting.vote' && c.ref === idx && c.success && inWindow(c)).map(c => ({ ...at(c), who: c.who }))
    if (q.includes("event_name = 'ConvictionVoting.Voted'")) return events.filter(e => e.name === 'ConvictionVoting.Voted' && blocks.includes(e.block)).map(e => ({ ...at(e), ...e, event_index: e.index, ts: '2025-08-05 00:00:00', removed: 0 }))
    if (q.includes("event_name = 'ConvictionVoting.VoteRemoved'")) return events.filter(e => e.name === 'ConvictionVoting.VoteRemoved' && q.includes(`(${e.block},${e.ext})`)).map(e => ({ ...at(e), who: e.who, event_index: e.index }))
    if (q.includes('price_data.raw_calls')) return wrappers.filter(w => blocks.includes(w.block_height))
    return []
  }
  const client = { query: async ({ query, query_params = {} }: { query: string; query_params?: Record<string, never> }) => { seen.push(query); return { json: async () => answer(query, query_params) } } }
  initGovernanceService(client as never)
  initExplorerService(client as never)
  return { vote, remove, wrapped, seen }
}

let next = 90_000   // answers are cached per referendum
const std = (vote_byte: number, balance: string): Payload => ({ kind: 'Standard', vote_byte, balance })

describe('a referendum’s turnout', () => {
  let a = 0, b = 0, c: ReturnType<typeof chain>
  beforeEach(() => { a = next++; b = next++; c = chain(a, b) })

  // The turnout, read with its own window and with the shared one, beside the page's tally.
  const read = async (ref: number) => {
    const page = await getReferendum('opengov', ref)
    const shared = await getReferendumTurnout(ref, hiddenActsOfAllHistory())
    expect(shared).toEqual({ status: page!.status, directTally: page!.directTally })
    expect(await getReferendumTurnout(ref)).toEqual(shared)
    return { page: page!, tally: shared!.directTally, status: shared!.status }
  }

  it('counts capital per side, a split vote once and its abstain leg as support', async () => {
    c.vote(9_010_000, 2, who(1), a, std(AYE_1X, '100'))
    c.vote(9_010_001, 2, who(2), a, std(NAY_1X, '40'))
    c.vote(9_010_002, 2, who(3), a, { kind: 'Split', aye: '30', nay: '20' })
    c.vote(9_010_003, 2, who(4), a, { kind: 'SplitAbstain', aye: '5', nay: '6', abstain: '70' })
    expect((await read(a)).tally).toMatchObject({ voters: 4, ayeVoters: 1, nayVoters: 1, splitVoters: 2, rawAyes: '135', rawNays: '66', support: '205' })
  })

  it('leaves delegated power out, as the residual to the chain’s own tally', async () => {
    c.vote(9_010_000, 2, who(1), a, std(AYE_1X, '100'))
    const { page, tally } = await read(a)
    expect(tally).toMatchObject({ voters: 1, ayes: '100', rawAyes: '100' })
    expect(page.indirectTally).toMatchObject({ ayes: '999900' })
  })

  it('counts an account’s newest vote only', async () => {
    c.vote(9_010_000, 2, who(1), a, std(AYE_1X, '100'))
    c.vote(9_020_000, 2, who(1), a, std(NAY_1X, '30'))
    expect((await read(a)).tally).toMatchObject({ voters: 1, ayeVoters: 0, nayVoters: 1, rawAyes: '0', rawNays: '30' })
  })

  it('drops a withdrawn vote, keeps one cast again or removed after the close', async () => {
    c.vote(9_010_000, 2, who(1), a, std(AYE_1X, '1'))
    c.remove(9_020_000, 2, who(1), a)
    c.vote(9_010_001, 2, who(2), a, std(AYE_1X, '10'))
    c.remove(9_020_001, 2, who(2), a)
    c.vote(9_030_000, 2, who(2), a, std(AYE_1X, '20'))
    c.vote(9_010_002, 2, who(3), a, std(AYE_1X, '300'))
    c.remove(9_150_000, 2, who(3), a, false)
    expect((await read(a)).tally).toMatchObject({ voters: 2, rawAyes: '320', support: '320' })
  })

  it('finds a vote and a removal inside a wrapper, each for its own referendum', async () => {
    c.wrapped(9_060_000, 2, who(1), a, { vote_byte: AYE_1X, balance: '7' })
    c.wrapped(9_060_001, 2, who(2), b, { vote_byte: AYE_1X, balance: '9' })
    c.vote(9_060_002, 2, who(3), a, std(AYE_1X, '50'))
    c.vote(9_060_003, 2, who(3), b, std(AYE_1X, '60'))
    c.wrapped(9_070_000, 2, who(3), a, 'removal')
    // A vote call that failed explains nothing and counts for nothing.
    c.vote(9_060_004, 2, who(4), a, std(AYE_1X, '1000'), 0)
    expect((await read(a)).tally).toMatchObject({ voters: 1, rawAyes: '7' })
    expect((await read(b)).tally).toMatchObject({ voters: 2, rawAyes: '69' })
  })

  it('ends a finished referendum at its close and a running one at the head', async () => {
    c.vote(9_060_000, 2, who(1), b, std(AYE_1X, '5'))
    c.vote(9_290_000, 2, who(2), b, std(NAY_1X, '6'))
    c.wrapped(9_290_001, 2, who(3), b, { vote_byte: AYE_1X, balance: '8' })
    c.vote(9_010_000, 2, who(1), a, std(AYE_1X, '100'))
    expect(await read(a)).toMatchObject({ status: 'executed', tally: { voters: 1, rawAyes: '100' } })
    const running = await read(b)
    expect(running.tally).toMatchObject({ voters: 3, rawAyes: '13', rawNays: '6' })
    expect(running.status).not.toBe('executed')
  })

  it('has nothing for a referendum that never was', async () => {
    expect(await getReferendumTurnout(next + 5_000)).toBeNull()
  })

  it('reads the hidden acts once for a walk, and nothing only the page shows', async () => {
    c.vote(9_060_000, 2, who(1), a, std(AYE_1X, '5'))
    const acts = hiddenActsOfAllHistory()
    await Promise.all([a, b].map(ref => getReferendumTurnout(ref, acts)))
    expect(c.seen.filter(q => q.includes('explained'))).toHaveLength(2)   // votes, removals
    expect(c.seen.filter(q => /referendum_proposals|raw_extrinsics|multisig|proxy_call|ohlc_1h/.test(q))).toEqual([])
  })
})

import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import {
  MM_LOGS_FROM, SEL, ZeroAnswers, anchorForContract, anchorKeysToRead, anchorRowsForKeys, blockTag, isZeroAnswer, makeEthCallBatch, parseUint, scaledCall, unionCandidates, verificationSample, verifyAnchors,
  type AnchorMode, type AnchorRow, type EthCall, type EthCallRequest,
} from '../../src/scripts/atokenAnchor.ts'

// The aToken / variable-debt anchor must be the chain's own scaled balance at B0,
// read with scaledBalanceOf / scaledTotalSupply — never balanceOf · RAY / index,
// which is not an inverse of balanceOf's half-up rayMul.

const B0 = 8_200_000
const ADOT = '0x02639ec01313c8775fae74f2dad1118c8a8a86da'
const VDEBT = '0x02759d14d0d4f452b9c76f5a230750e8857d36f2'
const HOLDER = '0xba189d4f166ad6e387dd42c40f60fdd49ed7bec1'
const OTHER = '0x1111111111111111111111111111111111111111'

const word = (v: bigint) => '0x' + v.toString(16).padStart(64, '0')

/** A fake archive node: scaled balances per (contract, holder|'') per block; '0x' for no code. */
function fakeChain(state: Record<number, Record<string, Record<string, bigint>>>) {
  const seen: { calls: EthCallRequest[]; block: string }[] = []
  const ethCall: EthCall = async (calls, block) => {
    seen.push({ calls, block })
    const height = parseInt(block, 16)
    return calls.map(c => {
      const contract = state[height]?.[c.to]
      if (!contract) return '0x'
      if (c.data === `0x${SEL.scaledTotalSupply}`) return word(contract[''] ?? 0n)
      expect(c.data.startsWith(`0x${SEL.scaledBalanceOf}`)).toBe(true)
      const holder = '0x' + c.data.slice(10 + 24)
      return word(contract[holder] ?? 0n)
    })
  }
  return { ethCall, seen }
}

describe('scaled reads', () => {
  it('uses scaledTotalSupply for the total row and scaledBalanceOf for a holder', () => {
    expect(SEL.scaledBalanceOf).toBe('1da24f3e')
    expect(SEL.scaledTotalSupply).toBe('b1bf962d')
    expect(scaledCall(ADOT, '')).toEqual({ to: ADOT, data: '0xb1bf962d' })
    expect(scaledCall(ADOT, HOLDER.toUpperCase().replace('0X', '0x'))).toEqual({ to: ADOT, data: `0x1da24f3e000000000000000000000000${HOLDER.slice(2)}` })
  })

  it('treats an empty return as no answer, not zero', () => {
    expect(parseUint('0x')).toBeNull()
    expect(parseUint(word(0n))).toBe(0n)
    expect(parseUint('0x63a12edc1759')).toBe(109543927060313n)
  })

  it('never reads balanceOf or divides by an index', () => {
    const source = readFileSync(new URL('../../src/scripts/snapshot-atoken-anchors.ts', import.meta.url), 'utf8')
      + readFileSync(new URL('../../src/scripts/atokenAnchor.ts', import.meta.url), 'utf8')
    expect(source).not.toContain('70a08231')   // balanceOf
    expect(source).not.toContain('18160ddd')   // totalSupply
    expect(source).not.toMatch(/\*\s*RAY\)\s*\/\s*index/)
  })
})

describe('anchorForContract', () => {
  it('stores the chain scaled values at B0 verbatim and skips zero/empty', async () => {
    const { ethCall, seen } = fakeChain({ [B0]: { [ADOT]: { '': 147187126603907355n, [HOLDER]: 109543927060313n, [OTHER]: 0n } } })
    const rows = await anchorForContract(ADOT, [HOLDER, OTHER], B0, ethCall)
    expect(rows).toEqual([
      { contract_address: ADOT, holder: '', scaled_balance: '147187126603907355', anchor_block: B0 },
      { contract_address: ADOT, holder: HOLDER, scaled_balance: '109543927060313', anchor_block: B0 },
    ])
    expect(seen.map(s => s.block)).toEqual([blockTag(B0)])
  })

  it('yields nothing for a contract with no code at B0', async () => {
    const { ethCall } = fakeChain({ [B0]: {} })
    expect(await anchorForContract(VDEBT, [HOLDER], B0, ethCall)).toEqual([])
  })
})

// A holder no source named at the first capture — one who received before B0
// inside a gap of the pre-B0 log coverage and never moved (79 on live data, all of
// them the whole of their contract's total-minus-holders gap) — is anchored by the
// cycle after a source names it: the top-up reads exactly the keys without a row.
describe('anchorKeysToRead', () => {
  const anchored = new Set(['', HOLDER])
  it('a full capture reads the total and every candidate', () => {
    expect(anchorKeysToRead([HOLDER, OTHER], anchored, 'full')).toEqual(['', HOLDER, OTHER])
  })
  it('a top-up reads only the keys the table lacks — the total too, when a contract had no code at B0', () => {
    expect(anchorKeysToRead([HOLDER, OTHER], anchored, 'top-up')).toEqual([OTHER])
    expect(anchorKeysToRead([HOLDER, OTHER], new Set([HOLDER]), 'top-up')).toEqual(['', OTHER])
    expect(anchorKeysToRead([HOLDER], anchored, 'top-up')).toEqual([])
  })
  it('a top-up reads a newly named pre-B0 holder at B0 and makes no call for an empty key list', async () => {
    const { ethCall, seen } = fakeChain({ [B0]: { [ADOT]: { '': 147187126603907355n, [HOLDER]: 109543927060313n, [OTHER]: 5n } } })
    expect(await anchorRowsForKeys(ADOT, anchorKeysToRead([HOLDER, OTHER], anchored, 'top-up'), B0, ethCall)).toEqual([
      { contract_address: ADOT, holder: OTHER, scaled_balance: '5', anchor_block: B0 },
    ])
    expect(seen).toHaveLength(1)
    expect(seen[0].calls).toEqual([scaledCall(ADOT, OTHER)])
    expect(await anchorRowsForKeys(ADOT, [], B0, ethCall)).toEqual([])
    expect(seen).toHaveLength(1)
  })
})

// Most candidates never held the token at B0. Its state there is final, so a zero
// answer is asked for once per process and not again every cycle.
describe('remembered zero answers', () => {
  const NEW = '0x2222222222222222222222222222222222222222'
  const state = { [B0]: { [ADOT]: { '': 9n, [HOLDER]: 9n, [OTHER]: 0n, [NEW]: 4n } } }
  /** One top-up cycle of a contract, as captureAnchor runs it. */
  const cycle = async (zeros: ZeroAnswers, ethCall: EthCall, candidates: string[], { contract = ADOT, block = B0, mode = 'top-up' }: { contract?: string; block?: number; mode?: AnchorMode } = {}) => {
    const keys = anchorKeysToRead(candidates, new Set(['', HOLDER]), mode, zeros.of(contract, block))
    return { keys, rows: await anchorRowsForKeys(contract, keys, block, ethCall, zeros) }
  }

  it('asks once, and still reads a newly named candidate in the next cycle', async () => {
    const { ethCall, seen } = fakeChain(state)
    const zeros = new ZeroAnswers()
    expect((await cycle(zeros, ethCall, [HOLDER, OTHER])).keys).toEqual([OTHER])
    expect((await cycle(zeros, ethCall, [HOLDER, OTHER])).keys).toEqual([])
    expect(seen).toHaveLength(1)
    const next = await cycle(zeros, ethCall, [HOLDER, OTHER, NEW])
    expect(next.keys).toEqual([NEW])
    expect(next.rows).toEqual([{ contract_address: ADOT, holder: NEW, scaled_balance: '4', anchor_block: B0 }])
    // A value is never remembered as a zero: until its row is stored it is read again.
    expect((await cycle(zeros, ethCall, [HOLDER, OTHER, NEW])).keys).toEqual([NEW])
  })

  it('holds an answer for its own contract only', async () => {
    const { ethCall } = fakeChain({ [B0]: { ...state[B0], [VDEBT]: { [OTHER]: 0n } } })
    const zeros = new ZeroAnswers()
    await cycle(zeros, ethCall, [OTHER])
    expect((await cycle(zeros, ethCall, [OTHER], { contract: VDEBT })).keys).toEqual([OTHER])
  })

  it('is emptied by another anchor block, and not refilled by going back', async () => {
    const { ethCall } = fakeChain({ ...state, [B0 + 1]: state[B0] })
    const zeros = new ZeroAnswers()
    await cycle(zeros, ethCall, [OTHER])
    expect(zeros.size).toBe(1)
    expect((await cycle(zeros, ethCall, [OTHER], { block: B0 + 1 })).keys).toEqual([OTHER])
    expect(zeros.size).toBe(1)
    expect((await cycle(zeros, ethCall, [OTHER])).keys).toEqual([OTHER])
  })

  it('reads every candidate in a full capture, whatever it remembers', async () => {
    const { ethCall } = fakeChain(state)
    const zeros = new ZeroAnswers()
    await cycle(zeros, ethCall, [HOLDER, OTHER])
    expect((await cycle(zeros, ethCall, [HOLDER, OTHER], { mode: 'full' })).keys).toEqual(['', HOLDER, OTHER])
  })

  it('takes a complete zero for one, and nothing empty or cut off', () => {
    expect(isZeroAnswer(word(0n))).toBe(true)
    expect(isZeroAnswer(word(1n))).toBe(false)
    for (const partial of ['', '0x', '0x0', '0x00', word(0n).slice(0, -1), `${word(0n)}00`]) expect(isZeroAnswer(partial)).toBe(false)
  })

  it('remembers nothing of an empty answer', async () => {
    const zeros = new ZeroAnswers()
    const { ethCall } = fakeChain({ [B0]: {} })
    await cycle(zeros, ethCall, [OTHER])
    expect(zeros.size).toBe(0)
    expect((await cycle(zeros, ethCall, [OTHER])).keys).toEqual([OTHER])
  })

  it.each([
    ['fails', () => { throw new Error('down') }],
    ['answers a call with an error', (ids: number[]) => ids.map(id => ({ id, error: { message: 'busy' } }))],
    ['answers a call with null', (ids: number[]) => ids.map(id => ({ id, result: null }))],
    ['leaves a call out', (ids: number[]) => ids.slice(1).map(id => ({ id, result: word(0n) }))],
  ])('remembers nothing when a later batch %s', async (_, answer) => {
    let batch = 0
    const fetchImpl = (async (_url: string, init: { body: string }) => {
      const ids = (JSON.parse(init.body) as { id: number }[]).map(r => r.id)
      return { ok: true, json: async () => batch++ === 0 ? ids.map(id => ({ id, result: word(0n) })) : answer(ids) }
    }) as unknown as typeof fetch
    const zeros = new ZeroAnswers()
    // Two batches: the first is answered with zeros in full.
    const ethCall = makeEthCallBatch('http://node', fetchImpl, { chunk: 1, attempts: 1 })
    await expect(cycle(zeros, ethCall, [OTHER, NEW])).rejects.toThrow()
    expect(batch).toBe(2)
    expect(zeros.size).toBe(0)
  })

  it('stops taking keys at its limit; the rest are read again', async () => {
    const { ethCall } = fakeChain({ [B0]: { [ADOT]: {} } })
    const zeros = new ZeroAnswers(1)
    await cycle(zeros, ethCall, [OTHER, NEW])
    await cycle(zeros, ethCall, [OTHER, NEW])
    expect(zeros.size).toBe(1)
    expect((await cycle(zeros, ethCall, [OTHER, NEW])).keys).toEqual([NEW])
  })

  it('outlives the cycle in the service, for both anchors', () => {
    const script = readFileSync(new URL('../../src/scripts/snapshot-atoken-anchors.ts', import.meta.url), 'utf8')
    expect(script).toMatch(/^const atokenZeros = new ZeroAnswers\(\)$/m)
    expect(script).toMatch(/^const incentiveZeros = new ZeroAnswers\(\)$/m)
    expect(script).toContain('mode, atokenZeros.of(contract, B0))')
    expect(script).toContain('anchorRowsForKeys(contract, keys, B0, ethCall, atokenZeros)')
    expect(script).toMatch(/createIncentiveAnchorJob\(\{[^}]*zeros: incentiveZeros \}\)/)
  })
})

describe('verification', () => {
  const rows: AnchorRow[] = [
    { contract_address: VDEBT, holder: '', scaled_balance: '5', anchor_block: B0 },
    ...Array.from({ length: 10 }, (_, i) => ({ contract_address: ADOT, holder: '0x' + String(i).repeat(40), scaled_balance: String(i + 1), anchor_block: B0 })),
    { contract_address: ADOT, holder: '', scaled_balance: '55', anchor_block: B0 },
  ]

  it('samples every total row plus an even spread of holder rows', () => {
    const s = verificationSample(rows, 3)
    expect(s.filter(r => r.holder === '')).toHaveLength(2)
    expect(s.filter(r => r.holder !== '').map(r => r.scaled_balance)).toEqual(['1', '4', '7'])
    expect(verificationSample(rows, 100)).toHaveLength(12)
    expect(verificationSample(rows, 0)).toHaveLength(2)
  })

  it('flags anchors that differ from the chain and passes equal ones', async () => {
    const state: Record<string, bigint> = { '': 55n }
    rows.filter(r => r.contract_address === ADOT && r.holder).forEach(r => { state[r.holder] = BigInt(r.scaled_balance) })
    state['0x' + '3'.repeat(40)] = 999n
    const { ethCall } = fakeChain({ [B0]: { [ADOT]: state, [VDEBT]: { '': 5n } } })
    const v = await verifyAnchors(rows, ethCall)
    expect(v.checked).toBe(12)
    expect(v.matched).toBe(11)
    expect(v.mismatches).toEqual([{ contract_address: ADOT, holder: '0x' + '3'.repeat(40), anchor: '4', chain: '999', anchor_block: B0 }])
  })
})

// A missing balance is indistinguishable from a zero one. A reader that returned
// null for a dropped chunk or a per-item JSON-RPC error would skip a holder and
// publish a short anchor — after which the table is non-empty, so no later cycle
// recomputes it. It has to be all or nothing.
describe('makeEthCallBatch', () => {
  const noSleep = async () => {}
  function rpc(handler: (body: { id: number; params: [EthCallRequest, string] }[]) => unknown) {
    return vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      const out = handler(body)
      return { ok: true, status: 200, json: async () => out } as Response
    }) as unknown as typeof fetch & ReturnType<typeof vi.fn>
  }

  it('chunks, maps results back by id and passes the block through', async () => {
    const f = rpc(body => body.map(b => ({ id: b.id, result: word(BigInt(parseInt(b.params[0].data.slice(2), 16))) })).reverse())
    const call = makeEthCallBatch('http://node', f, { chunk: 2, sleep: noSleep })
    const calls = [1, 2, 3, 4, 5].map(i => ({ to: ADOT, data: '0x' + i.toString(16) }))
    const out = await call(calls, blockTag(B0))
    expect(out.map(h => BigInt(h))).toEqual([1n, 2n, 3n, 4n, 5n])
    expect((f as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(3)
    const firstBody = JSON.parse(String((f as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1].body))
    expect(firstBody[0].params[1]).toBe('0x7d1f40')
  })

  it('keeps an empty return as a result', async () => {
    const call = makeEthCallBatch('http://node', rpc(body => body.map(b => ({ id: b.id, result: '0x' }))), { sleep: noSleep })
    expect(await call([{ to: ADOT, data: '0x' }], 'latest')).toEqual(['0x'])
  })

  it('throws on a per-item JSON-RPC error after retrying', async () => {
    const f = rpc(body => body.map(b => (b.id === 0 ? { id: 0, error: { message: 'boom' } } : { id: b.id, result: '0x1' })))
    const call = makeEthCallBatch('http://node', f, { attempts: 3, sleep: noSleep })
    await expect(call([{ to: ADOT, data: '0x' }, { to: ADOT, data: '0x' }], 'latest')).rejects.toThrow(/failed after retries: 1\/2 calls errored, first: boom/)
    expect((f as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(3)
  })

  it('throws instead of leaving a slot unfilled', async () => {
    const call = makeEthCallBatch('http://node', rpc(() => [{ id: 0, result: '0x1' }]), { sleep: noSleep })
    await expect(call([{ to: ADOT, data: '0x' }, { to: ADOT, data: '0x' }], 'latest')).rejects.toThrow(/returned no result for request 1/)
  })

  it('throws on HTTP failure', async () => {
    const f = vi.fn(async () => ({ ok: false, status: 502, json: async () => [] }) as unknown as Response) as unknown as typeof fetch
    const call = makeEthCallBatch('http://node', f, { attempts: 2, sleep: noSleep })
    await expect(call([{ to: ADOT, data: '0x' }], 'latest')).rejects.toThrow(/HTTP 502/)
  })
})

describe('candidate holders', () => {
  it('unions every source, normalised, without the zero address, counting each', () => {
    const u = unionCandidates({
      logs: [HOLDER.toUpperCase().replace('0X', '0x'), '0x0000000000000000000000000000000000000000', 'bogus'],
      accruals: [OTHER, HOLDER],
      incentive: [],
    })
    expect(u.holders).toEqual([OTHER, HOLDER].sort())
    expect(u.counts).toEqual({ logs: 1, accruals: 2, incentive: 0 })
  })
})

describe('the capture gate', () => {
  it('waits for raw coverage from just below the first money-market log', () => {
    // The aToken implementation's Initialized is the first money-market log (6,382,885);
    // the RewardsController's logs (from 7,346,897) fall inside the same window.
    expect(MM_LOGS_FROM).toBeLessThan(6_382_885)
    expect(MM_LOGS_FROM).toBeGreaterThan(6_300_000)
    const script = readFileSync(new URL('../../src/scripts/snapshot-atoken-anchors.ts', import.meta.url), 'utf8')
    expect(script).toContain('missingRawCoverage(MM_LOGS_FROM, B0')
    // The one-shot mode goes through the same decision as the loop.
    expect(script).toMatch(/atokenAnchorDecision\(\{ anchorRowCount, logGaps \}/)
  })

  it('offers no manual patch modes: the loop itself tops the anchor up from every source', () => {
    const script = readFileSync(new URL('../../src/scripts/snapshot-atoken-anchors.ts', import.meta.url), 'utf8')
    expect(script).not.toMatch(/hasFlag\('(recapture|add-missing)'\)/)
    expect(script).toMatch(/anchorKeysToRead\(candidates\.holders, anchored\.get\(contract\)/)
    // The sources beyond the money market's own logs, which the pre-B0 log gaps
    // leave partial: the collateral anchor, every decoded pool event, and the
    // Substrate legs of the registry asset over the aToken (first 20 bytes of the
    // AccountId32, the runtime's address mapping).
    expect(script).toContain('FROM price_data.money_market_collateral_anchor')
    expect(script).toContain('FROM price_data.raw_money_market_events')
    expect(script).toContain('FROM price_data.transfer_activity WHERE asset_id IN (')
    expect(script).toContain('FROM price_data.asset_swap_activity WHERE asset_id IN (')
    expect(script).toContain("lower(substring(acc, 1, 42))")
  })
})

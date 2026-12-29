import { describe, it, expect } from 'vitest'
import {
  PERBILL, TREASURY_ACCOUNT, allocateNet, applyDecay, blockCandidates, carry, decayParts, decayedAccumulatorAt,
  decodeAssetType, feeLegs, perbillFromRational, retainFrom, stepNet, suffixFactors,
  type AttributionContext, type Candidate, type LedgerEvent, type LedgerStep,
} from '../src/services/withdrawLimitLedger.ts'
import { decayedAccumulator } from '../src/services/securityService.ts'

const HDX = 10n ** 12n
const WINDOW = 21_600_000 // six hours, the live configuration

// ── a reference pallet ────────────────────────────────────────────────────────
// pallet-circuit-breaker's accumulator, written from the Rust rather than from the
// module under test: `try_to_decay_withdraw_limit_accumulator`, `note_egress`,
// `note_deposit` and `reset_withdraw_lockdown`, with Perbill::from_rational rounding
// down and mul_floor.
class Pallet {
  value = 0n
  stamp = 0
  until: number | null = null
  constructor(readonly windowMs = WINDOW) {}
  private locked(now: number) { return this.until != null && now < this.until }
  private decay(now: number) {
    const dt = now - this.stamp
    if (dt <= 0 || this.locked(now)) return
    const parts = (BigInt(Math.min(dt, this.windowMs)) * 1_000_000_000n) / BigInt(this.windowMs)
    this.value -= (this.value * parts) / 1_000_000_000n
    this.stamp = now
  }
  egress(now: number, amount: bigint) { if (this.locked(now)) return; this.decay(now); this.value += amount; this.stamp = now }
  deposit(now: number, amount: bigint) { if (this.locked(now)) return; this.decay(now); this.value = this.value > amount ? this.value - amount : 0n; this.stamp = now }
  reset(now: number) { this.value = 0n; this.stamp = now; this.until = null }
}

// Blocks: each runs its `on_initialize` touches stamped with the parent's time, then
// the rest stamped with its own; consecutive blocks may share a timestamp.
interface Op { phase: 'init' | 'ext'; kind: 'egress' | 'deposit' | 'reset'; amount?: bigint }
function run(blocks: { ts: number; ops: Op[] }[], pallet = new Pallet()): LedgerStep[] {
  const steps: LedgerStep[] = []
  let parentTs = blocks[0].ts - 6_000
  blocks.forEach((b, i) => {
    const before = { value: pallet.value, stamp: pallet.stamp, until: pallet.until }
    for (const op of b.ops) {
      const now = op.phase === 'init' ? parentTs : b.ts
      if (op.kind === 'egress') pallet.egress(now, op.amount!)
      else if (op.kind === 'deposit') pallet.deposit(now, op.amount!)
      else pallet.reset(now)
    }
    if (pallet.value !== before.value || pallet.stamp !== before.stamp) {
      steps.push({
        block: 1000 + i, timestampMs: pallet.stamp, valueRaw: pallet.value, prevValueRaw: before.value, prevTimestampMs: before.stamp,
        blockTimestampMs: b.ts, parentTimestampMs: parentTs, initTouch: b.ops.some(o => o.phase === 'init'),
        windowMs: pallet.windowMs, lockedDown: before.until != null && pallet.stamp < before.until,
      })
    }
    parentTs = b.ts
  })
  return steps
}

// Deterministic pseudo-random blocks: 2 s apart, three to a 6 s timestamp.
function traffic(n: number, seed = 7): { ts: number; ops: Op[] }[] {
  let x = seed
  const rnd = () => { x = (x * 1_103_515_245 + 12_345) % 2_147_483_648; return x / 2_147_483_648 }
  const out: { ts: number; ops: Op[] }[] = []
  for (let i = 0; i < n; i++) {
    const ts = 1_800_000_000_000 + Math.floor(i / 3) * 6_000 + Math.floor(rnd() * 3) * 60_000 * (i % 50 === 0 ? 1 : 0)
    const ops: Op[] = []
    if (rnd() < 0.15) ops.push({ phase: 'init', kind: rnd() < 0.5 ? 'deposit' : 'egress', amount: BigInt(Math.floor(rnd() * 3_000_000)) * HDX + 123_456_789n })
    if (rnd() < 0.3) ops.push({ phase: 'ext', kind: rnd() < 0.4 ? 'deposit' : 'egress', amount: BigInt(Math.floor(rnd() * 2_000_000)) * HDX + 987_654_321n })
    out.push({ ts: Math.max(ts, out.at(-1)?.ts ?? 0), ops })
  }
  return out
}

describe('the pallet arithmetic', () => {
  it('rounds the fraction down to whole parts per billion, then the decay down', () => {
    // 6 s of a 6 h window: 277,777.77… parts → 277,777.
    expect(perbillFromRational(6_000n, BigInt(WINDOW))).toBe(277_777n)
    const v = 15_591_362_322_228_848_486n
    expect(applyDecay(v, 277_777n)).toBe(v - (v * 277_777n) / PERBILL)
    // Not v × dt / window: the two differ by the dropped fraction of a part.
    expect(applyDecay(v, 277_777n)).not.toBe(v - (v * 6_000n) / BigInt(WINDOW))
  })

  it('decays everything after a whole window, nothing without time or under a lockdown', () => {
    expect(decayParts(WINDOW * 2, WINDOW, false)).toBe(PERBILL)
    expect(applyDecay(5n * HDX, PERBILL)).toBe(0n)
    expect(decayParts(0, WINDOW, false)).toBe(0n)
    expect(decayParts(60_000, WINDOW, true)).toBe(0n)
    expect(decayParts(60_000, 0, false)).toBe(0n)
  })

  it('is the dashboard’s figure', () => {
    const v = 12_665_152_534_994_492_000n
    expect(decayedAccumulator(v, 1_000, 97_000, WINDOW, false)).toBe(decayedAccumulatorAt(v, 1_000, 97_000, WINDOW, false))
    expect(decayedAccumulator(v, 1_000, 97_000, WINDOW, true)).toBe(v)
  })
})

describe('the ledger', () => {
  it('replays to the chain’s value: every block’s net carried forward sums to it', () => {
    const pallet = new Pallet()
    const steps = run(traffic(3_000), pallet)
    const nets = steps.map(stepNet)
    const from = retainFrom(steps, nets, 0n)
    const kept = steps.slice(from), keptNets = nets.slice(from)
    const opening = from > 0 ? steps[from - 1].valueRaw : 0n
    const suffix = suffixFactors(keptNets.map(n => n.parts), 0n)
    let sum = carry(opening, suffix[0])
    keptNets.forEach((n, i) => { sum += carry(n.netRaw, suffix[i + 1]) })
    expect(kept.length).toBeGreaterThan(100)
    // The pallet floors each decay once and the carry truncates each line once: the
    // two differ by at most a couple of planck per step, never by a fraction of value.
    const diff = pallet.value - sum
    expect(diff < 0n ? -diff : diff).toBeLessThan(BigInt(2 * (kept.length + 1)))
  })

  it('makes a block’s net exactly what its operations moved', () => {
    const steps = run([
      { ts: 1_800_000_000_000, ops: [{ phase: 'ext', kind: 'egress', amount: 1_000n * HDX }] },
      { ts: 1_800_000_060_000, ops: [{ phase: 'ext', kind: 'egress', amount: 400n * HDX }, { phase: 'ext', kind: 'deposit', amount: 150n * HDX }] },
    ])
    expect(steps.map(s => stepNet(s).netRaw)).toEqual([1_000n * HDX, 250n * HDX])
  })

  it('decays twice in a block touched in on_initialize and again later', () => {
    const p = new Pallet()
    const steps = run([
      { ts: 1_800_000_000_000, ops: [{ phase: 'ext', kind: 'egress', amount: 10_000_000n * HDX }] },
      { ts: 1_800_000_600_000, ops: [] },
      // Stamped at the parent's time, then at its own 6 s later.
      { ts: 1_800_000_606_000, ops: [{ phase: 'init', kind: 'deposit', amount: 2_000n * HDX }, { phase: 'ext', kind: 'egress', amount: 3_000n * HDX }] },
    ], p)
    const last = steps[steps.length - 1]
    expect(last.timestampMs).toBe(1_800_000_606_000)
    const net = stepNet(last)
    expect(net.parts).toHaveLength(2)
    // −2,000 decayed by the block's own second step, then +3,000: exact to the planck.
    const p2 = decayParts(6_000, WINDOW, false)
    const expected = 3_000n * HDX - (2_000n * HDX - (2_000n * HDX * p2) / PERBILL)
    expect(net.netRaw - expected).toBeGreaterThanOrEqual(-1n)
    expect(net.netRaw - expected).toBeLessThanOrEqual(1n)
    // And the value the steps describe is the pallet's.
    expect(net.decayedPrevRaw + net.netRaw).toBe(p.value)
  })

  it('reads an on_initialize-only touch at the parent’s time', () => {
    const steps = run([
      { ts: 1_800_000_000_000, ops: [{ phase: 'ext', kind: 'egress', amount: 500n * HDX }] },
      { ts: 1_800_000_030_000, ops: [{ phase: 'init', kind: 'egress', amount: 100n * HDX }] },
    ])
    const last = steps[1]
    expect(last.timestampMs).toBe(1_800_000_000_000) // the parent's, and the first write's
    expect(stepNet(last)).toMatchObject({ parts: [], netRaw: 100n * HDX })
  })

  it('starts after a block that saturated the value at zero, or after a reset', () => {
    const steps = run([
      { ts: 1_800_000_000_000, ops: [{ phase: 'ext', kind: 'egress', amount: 500n * HDX }] },
      { ts: 1_800_000_060_000, ops: [{ phase: 'ext', kind: 'deposit', amount: 9_000n * HDX }] },
      { ts: 1_800_000_120_000, ops: [{ phase: 'ext', kind: 'egress', amount: 70n * HDX }] },
      { ts: 1_800_000_180_000, ops: [{ phase: 'ext', kind: 'reset' }] },
      { ts: 1_800_000_240_000, ops: [{ phase: 'ext', kind: 'egress', amount: 30n * HDX }] },
    ])
    const nets = steps.map(stepNet)
    expect(nets.map(n => n.wipe)).toEqual([false, true, false, true, false])
    expect(retainFrom(steps, nets, 0n)).toBe(4)
    expect(nets[4].netRaw).toBe(30n * HDX)
  })

  it('does not decay while a lockdown holds', () => {
    const p = new Pallet()
    p.egress(1_800_000_000_000, 1_000n * HDX)
    p.until = 1_800_000_900_000
    const step: LedgerStep = {
      block: 1, timestampMs: 1_800_000_000_000, valueRaw: p.value, prevValueRaw: 0n, prevTimestampMs: 0,
      blockTimestampMs: 1_800_000_000_000, parentTimestampMs: 1_799_999_994_000, initTouch: false, windowMs: WINDOW, lockedDown: false,
    }
    // A reset is the only write under a lockdown; anything else leaves the tuple as it was.
    p.egress(1_800_000_300_000, 5n * HDX)
    expect(p.value).toBe(1_000n * HDX)
    expect(stepNet({ ...step, prevValueRaw: 800n * HDX, prevTimestampMs: 1_799_999_000_000, valueRaw: 900n * HDX, lockedDown: true }).netRaw).toBe(100n * HDX)
  })

  it('folds contributions that kept less than RETENTION_FACTOR into the opening balance', () => {
    // A day of six-hour-window decay keeps e^-4 ≈ 1.8%; three days ≈ 6e-6.
    const blocks = Array.from({ length: 4_000 }, (_, i) => ({ ts: 1_800_000_000_000 + i * 60_000, ops: [{ phase: 'ext' as const, kind: 'egress' as const, amount: BigInt(1 + (i % 7)) * HDX }] }))
    const steps = run(blocks)
    const nets = steps.map(stepNet)
    const from = retainFrom(steps, nets, 0n)
    const suffix = suffixFactors(nets.map(n => n.parts), 0n)
    expect(from).toBeGreaterThan(0)
    // The first kept step still keeps at least the floor; the one before it does not.
    expect(suffix[from + 1] * PERBILL / 10n ** 27n).toBeGreaterThanOrEqual(100_000n)
    expect(suffix[from] * PERBILL / 10n ** 27n).toBeLessThan(100_000n)
  })
})

// ── attribution ───────────────────────────────────────────────────────────────

const USER = '0x' + 'aa'.repeat(32)
const OTHER = '0x' + 'bb'.repeat(32)
const SIBL = '0x7369626ce8030000000000000000000000000000000000000000000000000000' // AssetHub's sovereign
const CONTRACT = '0x45544800' + 'cd'.repeat(20) + '0000000000000000'
const DOT = 5, USDT = 10, ERC20_ASSET = 222, LOCAL_TOKEN = 0
const ctx: AttributionContext = {
  category: id => (id === DOT || id === USDT || id === ERC20_ASSET + 1 ? 'external' : id === LOCAL_TOKEN || id === ERC20_ASSET ? 'local' : null),
  boundErc20: id => id === ERC20_ASSET || id === ERC20_ASSET + 1,
  isEgress: a => a === SIBL,
  // One unit is worth 1 HDX per 10^6 raw, whatever the asset; HDX itself is HDX.
  valueHdx: (id, amount) => (id === 0 ? amount : amount * 10n ** 6n),
}
let idx = 0
const ev = (name: string, args: Record<string, unknown>, extrinsicIndex: number | null = 1, phase = extrinsicIndex == null ? 'Initialization' : 'ApplyExtrinsic'): LedgerEvent =>
  ({ eventIndex: idx++, extrinsicIndex, phase, name, args })
const tokens = (verb: 'Deposited' | 'Withdrawn', currencyId: number, who: string, amount: bigint, x: number | null = 1) => [
  ev(`Tokens.${verb}`, { currencyId, who, amount: amount.toString() }, x),
  ev(`Currencies.${verb}`, { currencyId, who, amount: amount.toString() }, x),
]

describe('blockCandidates', () => {
  it('nets an inbound message and names its beneficiary credit and origin', () => {
    idx = 0
    const events = [
      ...tokens('Deposited', DOT, USER, 9_000_000n, null),
      ...tokens('Deposited', DOT, TREASURY_ACCOUNT, 1_000_000n, null),
      ...tokens('Deposited', DOT, SIBL, 4_000_000n, null), // into an egress account: never compensated
      ev('MessageQueue.Processed', { id: '0x01', origin: { __kind: 'Sibling', value: 1000 }, success: true }, null),
    ]
    const [c, ...rest] = blockCandidates(events, ctx, 0)
    expect(rest).toEqual([])
    expect(c).toMatchObject({ kind: 'xcm-in', account: USER, origin: { kind: 'Sibling', paraId: 1000 }, estHdx: -10_000_000n * 10n ** 6n })
    // The feed's credit walk keeps the mirror nearest the barrier — but the walk stops
    // at the treasury and egress credits, which it skips as module/sovereign accounts.
    expect(c.creditEventIndex).toBe(1)
  })

  it('counts a transfer into an egress account, and a native one only through pallet-currencies', () => {
    idx = 0
    const viaCurrencies = [
      ev('Balances.Transfer', { from: USER, to: SIBL, amount: (7n * HDX).toString() }),
      ev('Currencies.Transferred', { currencyId: 0, from: USER, to: SIBL, amount: (7n * HDX).toString() }),
      ev('XcmpQueue.XcmpMessageSent', { messageHash: '0x02' }),
    ]
    expect(blockCandidates(viaCurrencies, ctx, 0)).toMatchObject([{ kind: 'xcm-out', account: USER, sink: SIBL, estHdx: 7n * HDX }])
    idx = 0
    expect(blockCandidates([ev('Balances.Transfer', { from: USER, to: SIBL, amount: (7n * HDX).toString() })], ctx, 0)).toEqual([])
  })

  it('takes a fee in a non-native asset as its deposits only, nested calls included', () => {
    idx = 0
    // A permit dispatching two EVM calls, each charged on its own, inside an outer fee.
    const events = [
      ev('Tokens.Withdrawn', { currencyId: DOT, who: USER, amount: '14195' }),
      ev('Tokens.Withdrawn', { currencyId: DOT, who: USER, amount: '1564' }),
      ev('Tokens.Deposited', { currencyId: DOT, who: USER, amount: '1373' }),
      ...tokens('Deposited', DOT, TREASURY_ACCOUNT, 191n),
      // The call itself: the user hands 12,000 to a bridge contract, which burns it.
      ev('Tokens.Transfer', { currencyId: USDT, from: USER, to: CONTRACT, amount: '12000' }),
      ...tokens('Withdrawn', USDT, CONTRACT, 12_000n),
      ev('Tokens.Withdrawn', { currencyId: DOT, who: USER, amount: '9379' }),
      ev('Tokens.Deposited', { currencyId: DOT, who: USER, amount: '8178' }),
      ...tokens('Deposited', DOT, TREASURY_ACCOUNT, 1_201n),
      ev('Tokens.Deposited', { currencyId: DOT, who: USER, amount: '12636' }),
      ...tokens('Deposited', DOT, TREASURY_ACCOUNT, 1_559n),
      ev('Ethereum.Executed', { from: '0x' + 'cd'.repeat(20) }),
    ]
    const ops = events.filter(e => /Tokens\.(Withdrawn|Deposited)/.test(e.name)).map(e => ({ eventIndex: e.eventIndex, op: e.name.endsWith('Withdrawn') ? 'withdraw' : 'deposit', assetId: e.args.currencyId as number, amount: BigInt(e.args.amount as string), who: e.args.who as string }))
    const legs = feeLegs(ops)
    expect(legs.withdrawals.size).toBe(3) // 14,195, 1,564 and 9,379; never the bridge burn
    const cands = blockCandidates(events, ctx, 0)
    const main = cands.find(c => c.kind !== 'fee')!
    const fee = cands.find(c => c.kind === 'fee')!
    // The burn belongs to the user who sent the tokens through the contract.
    expect(main).toMatchObject({ kind: 'evm', account: USER, estHdx: 12_000n * 10n ** 6n })
    expect(fee.account).toBe(USER)
    expect(fee.estHdx).toBe(-(14_195n + 1_564n + 9_379n) * 10n ** 6n)
  })

  it('reads a fee paid to the receiver governance set like one paid to the treasury', () => {
    const fee = (to: string) => {
      idx = 0
      return [
        ev('Tokens.Withdrawn', { currencyId: DOT, who: USER, amount: '14195' }),
        ev('Tokens.Deposited', { currencyId: DOT, who: USER, amount: '1373' }),
        ...tokens('Deposited', DOT, to, 12_822n),
      ]
    }
    const redirected = { ...ctx, feeReceivers: new Set([OTHER]) }
    const [paid] = blockCandidates(fee(TREASURY_ACCOUNT), ctx, 0)
    expect(blockCandidates(fee(OTHER), redirected, 0)).toMatchObject([{ kind: 'fee', account: USER, estHdx: paid.estHdx }])
    // The treasury stays the fallback while a receiver is set.
    expect(blockCandidates(fee(TREASURY_ACCOUNT), redirected, 0)).toMatchObject([{ kind: 'fee', account: USER }])
    expect(blockCandidates(fee(OTHER), ctx, 0)).not.toMatchObject([{ kind: 'fee' }])
  })

  it('ignores the reserve receipts of an ERC-20-bound asset and counts its pallet-currencies moves', () => {
    idx = 0
    const events = [
      ev('Tokens.Withdrawn', { currencyId: ERC20_ASSET + 1, who: USER, amount: '500' }),
      ev('Currencies.Withdrawn', { currencyId: ERC20_ASSET + 1, who: OTHER, amount: '300' }),
    ]
    expect(blockCandidates(events, ctx, 0)).toMatchObject([{ account: OTHER, estHdx: 300n * 10n ** 6n }])
  })

  it('leaves out assets the limit does not account', () => {
    idx = 0
    expect(blockCandidates(tokens('Withdrawn', 999, USER, 5n), ctx, 0)).toEqual([])
  })
})

describe('allocateNet', () => {
  const cand = (estHdx: bigint | null, kind: Candidate['kind'] = 'xcm-out'): Candidate => ({
    kind, phase: 'ApplyExtrinsic', extrinsicIndex: 1, eventIndex: 1, creditEventIndex: null, barrierEventIndex: null, origin: null,
    account: USER, sink: null, principal: null, ops: [], estHdx, contracts: [],
  })
  it('gives one candidate the whole net, exactly', () => {
    expect(allocateNet(1_234n * HDX, [cand(1_200n * HDX)])).toEqual([{ candidate: expect.anything(), shareRaw: 1_234n * HDX, exact: true }])
  })
  it('states what one candidate cannot be as unexplained', () => {
    const out = allocateNet(5_000n * HDX, [cand(100n * HDX)])
    expect(out.map(a => [a.candidate ? 'c' : 'u', a.shareRaw])).toEqual([['c', 100n * HDX], ['u', 4_900n * HDX]])
    expect(out.every(a => !a.exact)).toBe(true)
  })
  it('spreads a small gap over several candidates and keeps the sum exact', () => {
    const out = allocateNet(1_003n * HDX + 7n, [cand(800n * HDX), cand(-100n * HDX, 'xcm-in'), cand(300n * HDX)])
    expect(out.reduce((s, a) => s + a.shareRaw, 0n)).toBe(1_003n * HDX + 7n)
    expect(out.every(a => a.candidate && !a.exact)).toBe(true)
  })
  it('lets a lone unpriced candidate take what the priced ones leave', () => {
    const out = allocateNet(50n * HDX, [cand(-10n * HDX, 'fee'), cand(null)])
    expect(out.map(a => a.shareRaw)).toEqual([-10n * HDX, 60n * HDX])
  })
  it('keeps the estimates and states the rest when the candidates cannot explain the block', () => {
    const out = allocateNet(9_000n * HDX, [cand(10n * HDX), cand(20n * HDX)])
    expect(out.map(a => [a.candidate ? 'c' : 'u', a.shareRaw])).toEqual([['c', 10n * HDX], ['c', 20n * HDX], ['u', 8_970n * HDX]])
  })
  it('states a block with no candidate as unexplained, and a zero net as nothing', () => {
    expect(allocateNet(3n, [])).toEqual([{ candidate: null, shareRaw: 3n, exact: false }])
    expect(allocateNet(0n, [])).toEqual([])
  })
})

describe('decodeAssetType', () => {
  it('reads the type after an optional name', () => {
    expect(decodeAssetType('0x0004')).toBe(4) // no name, External
    expect(decodeAssetType('0x010c444f5405')).toBe(5) // "DOT", Erc20
    expect(decodeAssetType('0x')).toBeNull()
  })
})

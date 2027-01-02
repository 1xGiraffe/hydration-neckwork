import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// The security kind has TWO sources and one subscription. Indexed Hydration
// actions arrive on the row lane off the Security ledger; the states nothing on
// Hydration indexes — a backing deficit, an origin-chain rate-limiter queue, an
// origin manager's pause flag, a fuse running out — arrive here, on the snapshot
// lane, edge-triggered with persisted arm state.
//
// Every invariant below is about not paging somebody twice (the delivery matrix
// in evaluator.ts), or — for an unreadable reading — at all.

let alertState: WormholeAlertState | null = null
let generation = 0
const alertCalls: number[] = []
vi.mock('../src/services/wormholeNttService.ts', () => ({
  getWormholeAlertState: async () => { alertCalls.push(1); return alertState },
  getWormholeSnapshotGeneration: () => generation,
  getWormholeManagers: () => [],
  getWormholeSummary: async () => null,
}))
const timeline: SafetyEvent[] = []
// The global withdraw meter as the dashboard hands it over; null reads as a
// chain with no limit configured.
let withdraw: { configured: boolean; limit: number | null; used: number | null; usagePct: number | null; windowMs: number | null } | null = null
vi.mock('../src/services/securityService.ts', () => ({
  getSecurityDashboard: async () => ({ timeline: [...timeline], withdraw }),
}))
// The network fee multiplier at the finalized head; null reads as a node that did not answer.
let feeMultiplier: number | null = null
const feeReads: number[] = []
vi.mock('../src/services/feeMultiplier.ts', () => ({
  readFeeMultiplier: async () => { feeReads.push(1); return feeMultiplier },
}))
// The oracle watch's view; null while it is still replaying its history.
let oracles: OracleWatchView | null = null
const oracleReads: number[] = []
vi.mock('../src/services/oracleWatch.ts', () => ({
  currentOracleWatch: async () => { oracleReads.push(1); return oracles },
}))
// Counted, not stubbed out: the price lane's read is how a test sees whether the
// VALUE half of the snapshot lane ran on a given tick.
const priceReads: number[] = []
vi.mock('../src/services/explorerService.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/explorerService.ts')>()
  return { ...actual, ensurePrices: async () => { priceReads.push(1); return new Map() } }
})

import {
  SAFETY_ROW_LANE_KINDS, SAFETY_SNAPSHOT_KINDS, SNAPSHOT_EVERY_TICKS,
  evaluateStateFlip, evaluatorCursors, initEvaluator, renderMatch, resetEvaluatorForTests, runEvaluatorTick,
  stopNotificationEvaluator, wormholeReleaseText, type ArmState, type RuleMatch,
} from '../src/notifications/evaluator.ts'
import {
  createRule, findEquivalentRule, initNotifications, loadNotifications, type NotificationRule,
} from '../src/notifications/notificationStore.ts'
import { resetDeliveryStateForTests } from '../src/notifications/delivery.ts'
import { KIND_LABELS, NOTIFICATION_KINDS, SAFETY_KINDS, describeRule, parseRuleParams, ruleParamSchemas } from '../src/notifications/notificationRules.ts'
import { renderNotification } from '../src/notifications/render.ts'
import type { SafetyEvent } from '../src/services/securityService.ts'
import type { OracleDeviationRow, OracleJitterRow, OracleSilenceRow, OracleWatchView } from '../src/services/oracleWatch.ts'
import type { OracleSenderRow } from '../src/services/oracleSenders.ts'
import type { WormholeAlertState } from '../src/services/wormholeNttService.ts'
import { fakeClient, insertedRows, type FakeClient } from './helpers/userFakes.ts'

const OWNER = '0x' + 'bb'.repeat(32)

let client: FakeClient
let tables: { raw_ingestion_state: { head: number }[] }

const inbox = () => insertedRows(client, 'user_notification_inbox')
const setHead = (head: number) => { tables.raw_ingestion_state[0].head = head }

const fuse = (utilizationPct: number, limit = 100_000, durationSec = 86_400) =>
  ({ utilizationPct, limit, durationSec })

const asset = (over: Partial<WormholeAlertState['assets'][number]> = {}): WormholeAlertState['assets'][number] => ({
  assetId: 21,
  symbol: 'USDC',
  originChainName: 'Ethereum',
  status: 'ok',
  residualUsd: 0,
  pausedLocal: false,
  pausedOrigin: false,
  fuses: { in: fuse(0), out: fuse(0) },
  ...over,
})

const state = (over: Partial<WormholeAlertState> = {}): WormholeAlertState => ({
  assets: [asset()],
  queued: [],
  asOf: '2026-08-22T09:00:00.000Z',
  ...over,
})

// A Hydration-side ledger row, the shape securityService's timeline hands over.
const ledgerEvent = (over: Partial<SafetyEvent> = {}): SafetyEvent => ({
  kind: 'pause', label: 'Wormhole USDC manager paused',
  detail: 'Transfers of USDC over Wormhole are halted in both directions until the manager is unpaused.',
  blockHeight: 1_010, blockTimestamp: '2026-08-22 09:00:00', extrinsicIndex: 2, asset: null,
  ...over,
})

// The snapshot lane runs on every SNAPSHOT_EVERY_TICKS-th tick, so a scenario
// advances a whole rhythm at a time.
const snapshotTick = async () => { for (let i = 0; i < SNAPSHOT_EVERY_TICKS; i++) await runEvaluatorTick() }

beforeEach(async () => {
  resetEvaluatorForTests()
  resetDeliveryStateForTests()
  alertState = state()
  generation = 0
  alertCalls.length = 0
  priceReads.length = 0
  timeline.length = 0
  withdraw = null
  feeMultiplier = null
  feeReads.length = 0
  oracles = null
  oracleReads.length = 0
  tables = { raw_ingestion_state: [{ head: 1_000 }] }
  client = fakeClient(tables as unknown as Record<string, Record<string, unknown>[]>)
  initNotifications(client)
  await loadNotifications()
  initEvaluator(client)
})

afterEach(async () => { await stopNotificationEvaluator() })

describe('the unified security kind', () => {
  it('is the only security kind there is', () => {
    expect(NOTIFICATION_KINDS).not.toContain('wormhole')
    expect(ruleParamSchemas).not.toHaveProperty('wormhole')
    expect(KIND_LABELS.safety).toBe('Security')
  })

  it('keeps the event enumeration in the order the UI mirrors', () => {
    expect(SAFETY_KINDS).toEqual([
      'limit', 'pause', 'unpause', 'lockdown', 'lockdown-lifted', 'freeze', 'unfreeze',
      'deficit', 'queued', 'released', 'fuse', 'egress', 'fees', 'oracle', 'jitter', 'silent', 'gas', 'democracy',
    ])
  })

  // One event, one delivery path. An event on both lists would reach the same
  // subscriber twice under two identities that nothing downstream can collapse.
  it('splits every event between the two lanes, covering all of them', () => {
    expect([...new Set([...SAFETY_ROW_LANE_KINDS, ...SAFETY_SNAPSHOT_KINDS])].sort()).toEqual([...SAFETY_KINDS].sort())
    // The overlaps are the events split by SIDE rather than by kind: a pause and
    // a queue exist on Hydration (indexed) and on the origin chain (state only).
    const both = SAFETY_ROW_LANE_KINDS.filter(k => (SAFETY_SNAPSHOT_KINDS as readonly string[]).includes(k))
    expect(both.sort()).toEqual(['pause', 'queued', 'unpause'])
  })

  it('round-trips its parameters and defaults both floors', () => {
    const bare = parseRuleParams('safety', {})
    expect(bare).toEqual({ ok: true, params: { deficitUsd: 100, fusePct: 90, egressPct: 90, feeMultiplier: 0.1, oraclePct: 0.3, jitterPct: 0.5 } })
    const narrowed = parseRuleParams('safety', { kinds: ['deficit', 'fuse'], deficitUsd: 5_000, fusePct: 50 })
    expect(narrowed).toEqual({ ok: true, params: { kinds: ['deficit', 'fuse'], deficitUsd: 5_000, fusePct: 50, egressPct: 90, feeMultiplier: 0.1, oraclePct: 0.3, jitterPct: 0.5 } })
    // A rule written before the bridge events existed keeps validating, and
    // simply gains the defaults.
    expect(parseRuleParams('safety', { kinds: ['freeze', 'unfreeze'] }))
      .toEqual({ ok: true, params: { kinds: ['freeze', 'unfreeze'], deficitUsd: 100, fusePct: 90, egressPct: 90, feeMultiplier: 0.1, oraclePct: 0.3, jitterPct: 0.5 } })
    expect(parseRuleParams('safety', { kinds: ['nonsense'] }).ok).toBe(false)
    expect(parseRuleParams('safety', { unexpected: 1 }).ok).toBe(false)
    expect(parseRuleParams('safety', { fusePct: 101 }).ok).toBe(false)
    expect(parseRuleParams('safety', { egressPct: 101 }).ok).toBe(false)
    expect(parseRuleParams('safety', { feeMultiplier: 0.001 }).ok).toBe(false)
    expect(parseRuleParams('safety', { feeMultiplier: 321 }).ok).toBe(false)
    expect(parseRuleParams('safety', { oraclePct: 0.29 }).ok).toBe(false)
    expect(parseRuleParams('safety', { jitterPct: 0.4 }).ok).toBe(false)
  })

  // Two bells — the Security overview's and the Wormhole section's — post the
  // same `params: {}`, and a stored rule carries the defaults. They have to be
  // ONE subscription, or the second bell mints a rule beside the one it owns.
  it('treats a bare rule and its defaulted twin as one subscription', async () => {
    const bare = await createRule(OWNER, { kind: 'safety', params: {} })
    const spelled = await createRule(OWNER, { kind: 'safety', params: { deficitUsd: 100, fusePct: 90, egressPct: 90, feeMultiplier: 0.1, oraclePct: 0.3, jitterPct: 0.5 } })
    expect(spelled.ruleId).toBe(bare.ruleId)
    expect(findEquivalentRule(OWNER, 'safety', {})?.ruleId).toBe(bare.ruleId)
  })

  it('describes itself in one line, naming a floor only for an event it watches', () => {
    expect(describeRule('safety', {})).toBe('Security: everything')
    expect(describeRule('safety', { kinds: ['freeze'] })).toBe('Security: token frozen')
    expect(describeRule('safety', { kinds: ['deficit', 'fuse'] }))
      .toBe('Security: bridge backing missing ($100 or more), bridge limit almost used (90% or more)')
    expect(describeRule('safety', { kinds: ['deficit'], deficitUsd: 5_000 }))
      .toBe('Security: bridge backing missing ($5k or more)')
    expect(describeRule('safety', { kinds: ['egress'], egressPct: 80 }))
      .toBe('Security: withdraw limit almost used (80% or more)')
    expect(describeRule('safety', { kinds: ['fees'] })).toBe('Security: network fees rising (×0.1 or more)')
    expect(describeRule('safety', { kinds: ['oracle', 'jitter'], oraclePct: 2 }))
      .toBe('Security: oracle price off the market (2% or more from its usual distance), oracle price jumping back and forth (0.5% or more)')
  })
})

/* ============ the no-duplicates matrix ============ */

describe('one event, one lane', () => {
  const watch = () => createRule(OWNER, { kind: 'safety', params: {} })

  it('delivers a Hydration-side pause on the ledger lane only', async () => {
    await watch()
    await snapshotTick()                                    // seeds both lanes
    // The pause reaches the ledger as an indexed manager log AND flips the
    // snapshot's local flag — the same event seen twice. Only the row lane may
    // report it.
    timeline.push(ledgerEvent())
    alertState = state({ assets: [asset({ pausedLocal: true })] })
    setHead(1_100)
    await snapshotTick()
    expect(inbox()).toHaveLength(1)
    expect(inbox()[0].title).toBe('Wormhole USDC manager paused')
    expect(inbox()[0].block_height).toBe(1_010)
  })

  it('delivers an origin-side pause on the snapshot lane only', async () => {
    await watch()
    await snapshotTick()                                    // first sight arms
    // Nothing on Hydration indexes an Ethereum manager's pause, so the ledger
    // stays empty and the flip is all there is.
    alertState = state({ assets: [asset({ pausedOrigin: true })] })
    setHead(1_100)
    await snapshotTick()
    expect(inbox()).toHaveLength(1)
    expect(inbox()[0].title).toBe('USDC Wormhole transfers paused')
    expect(inbox()[0].block_height).toBe(0)
  })

  // A row lane that fails to write its inbox rows holds its cursor and re-reads
  // the window. An edge-triggered kind has no window: the crossing is a value
  // that has already changed, so a disarm written before the inbox row loses the
  // alert outright. The disarm must therefore wait for the write, like a cursor.
  it('stays armed when the inbox write fails, and fires on the next tick', async () => {
    let failInbox = false
    const gated = {
      ...client,
      insert: async (args: { table: string; values: Record<string, unknown>[] }) => {
        if (failInbox && args.table.endsWith('user_notification_inbox')) throw new Error('inbox is read-only')
        return client.insert(args as never)
      },
    } as unknown as FakeClient
    initNotifications(gated)
    await loadNotifications()
    initEvaluator(gated)
    await watch()
    await snapshotTick()                                    // first sight arms
    alertState = state({ assets: [asset({ pausedOrigin: true })] })
    setHead(1_100)

    failInbox = true
    await snapshotTick()
    expect(inbox()).toHaveLength(0)

    // The flag is still raised; had the lane disarmed on the failed tick, this
    // pass would see no crossing and the pause would never be reported.
    failInbox = false
    await snapshotTick()
    expect(inbox()).toHaveLength(1)
    expect(inbox()[0].title).toBe('USDC Wormhole transfers paused')
  })

  it('reports a Hydration-side queue from the ledger and an origin queue from the snapshot', async () => {
    await watch()
    await snapshotTick()
    timeline.push(ledgerEvent({
      kind: 'queued', blockHeight: 1_010,
      label: 'Wormhole USDC outbound transfer queued #7',
      detail: 'A USDC transfer leaving Hydration for Ethereum exceeded Hydration\'s rate limit.',
    }))
    alertState = state({
      queued: [{ digest: '0x' + 'ab'.repeat(32), symbol: 'sUSDS', amount: 80_000, chainName: 'Ethereum', releasableAt: null }],
    })
    setHead(1_100)
    await snapshotTick()
    expect(inbox().map(r => r.title).sort()).toEqual([
      'Wormhole USDC outbound transfer queued #7',
      "sUSDS held by Ethereum's rate limiter",
    ])
  })
})

describe('the deficit event', () => {
  const watch = (params: Record<string, unknown> = {}) => createRule(OWNER, { kind: 'safety', params })

  it('arms on first sight without firing, then fires on the crossing', async () => {
    // A rule created while an asset is already short waits for a real crossing,
    // so a fresh deployment does not page every subscriber at once.
    await watch()
    alertState = state({ assets: [asset({ residualUsd: -500, status: 'deficit' })] })
    await snapshotTick()
    expect(inbox()).toHaveLength(0)

    // Back inside the band, then out again: that is the crossing.
    alertState = state({ assets: [asset({ residualUsd: 0 })] })
    await snapshotTick()
    alertState = state({ assets: [asset({ residualUsd: -412, status: 'deficit' })] })
    await snapshotTick()
    expect(inbox()).toHaveLength(1)
    expect(inbox()[0].title).toBe('USDC backing deficit')
    expect(inbox()[0].body).toBe('$412 of USDC supply has no custody behind it on Ethereum.')
    expect(inbox()[0].url).toBe('/security/wormhole')
    expect(inbox()[0].block_height).toBe(0)
  })

  it('does not fire again while the deficit merely persists', async () => {
    await watch()
    await snapshotTick()                                   // arms at zero
    alertState = state({ assets: [asset({ residualUsd: -412, status: 'deficit' })] })
    await snapshotTick()
    expect(inbox()).toHaveLength(1)
    for (const usd of [-500, -450, -600]) {
      alertState = state({ assets: [asset({ residualUsd: usd, status: 'deficit' })] })
      await snapshotTick()
    }
    expect(inbox()).toHaveLength(1)
  })

  it('re-arms only past the hysteresis band', async () => {
    await watch()
    await snapshotTick()
    alertState = state({ assets: [asset({ residualUsd: -412, status: 'deficit' })] })
    await snapshotTick()
    expect(inbox()).toHaveLength(1)

    // $99 of confirmed shortfall grades 'attention' and is inside the 2% band
    // around the $100 threshold's re-arm line, so it does not re-arm.
    alertState = state({ assets: [asset({ residualUsd: -99, status: 'attention' })] })
    await snapshotTick()
    alertState = state({ assets: [asset({ residualUsd: -412, status: 'deficit' })] })
    await snapshotTick()
    expect(inbox()).toHaveLength(1)

    // Comfortably back inside, then out: a second alert.
    alertState = state({ assets: [asset({ residualUsd: 0 })] })
    await snapshotTick()
    alertState = state({ assets: [asset({ residualUsd: -412, status: 'deficit' })] })
    await snapshotTick()
    expect(inbox()).toHaveLength(2)
  })

  it('never pages on a shortfall the classifier has not graded', async () => {
    await watch()
    await snapshotTick()                                   // arms at zero
    // An unconfirmed first reading: the page it links to says "ok — more
    // likely a transfer caught mid-settlement", so the alert says nothing.
    alertState = state({ assets: [asset({ residualUsd: -5_900, status: 'ok' })] })
    await snapshotTick()
    // A no-scan deployment: every routine transfer opens a negative gap the
    // monitor cannot verify, so paging on it would page on ordinary traffic.
    alertState = state({ assets: [asset({ residualUsd: -5_900, status: 'unverified' })] })
    await snapshotTick()
    expect(inbox()).toHaveLength(0)
    // The graded verdict is what fires.
    alertState = state({ assets: [asset({ residualUsd: -5_900, status: 'deficit' })] })
    await snapshotTick()
    expect(inbox()).toHaveLength(1)
  })

  it('treats an unreadable residual as no news at all', async () => {
    // An unread custody balance must never read as a total deficit.
    await watch()
    await snapshotTick()
    alertState = state({ assets: [asset({ residualUsd: null, status: 'unconfigured' })] })
    await snapshotTick()
    expect(inbox()).toHaveLength(0)
    // …and it does not disarm the rule either.
    alertState = state({ assets: [asset({ residualUsd: -412, status: 'deficit' })] })
    await snapshotTick()
    expect(inbox()).toHaveLength(1)
  })

  it('arms each asset separately', async () => {
    await watch()
    alertState = state({ assets: [asset(), asset({ assetId: 1_000_745, symbol: 'sUSDS' })] })
    await snapshotTick()
    alertState = state({
      assets: [asset({ residualUsd: -412, status: 'deficit' }), asset({ assetId: 1_000_745, symbol: 'sUSDS', residualUsd: -900, status: 'deficit' })],
    })
    await snapshotTick()
    expect(inbox().map(r => r.title).sort()).toEqual(['USDC backing deficit', 'sUSDS backing deficit'])
  })

  it('honours the rule’s own floor', async () => {
    await watch({ deficitUsd: 5_000 })
    await snapshotTick()
    alertState = state({ assets: [asset({ residualUsd: -412, status: 'deficit' })] })
    await snapshotTick()
    expect(inbox()).toHaveLength(0)
    alertState = state({ assets: [asset({ residualUsd: -6_000, status: 'deficit' })] })
    await snapshotTick()
    expect(inbox()).toHaveLength(1)
  })

  it('is silent for a rule that did not ask for it', async () => {
    await watch({ kinds: ['pause'] })
    await snapshotTick()
    alertState = state({ assets: [asset({ residualUsd: -412, status: 'deficit' })] })
    await snapshotTick()
    expect(inbox()).toHaveLength(0)
  })
})

describe('the fuse event', () => {
  const watch = (params: Record<string, unknown> = {}) => createRule(OWNER, { kind: 'safety', params })

  it('fires when an origin fuse crosses the default 90%', async () => {
    await watch()
    await snapshotTick()                                   // arms at 0%
    alertState = state({ assets: [asset({ fuses: { in: fuse(93), out: fuse(4) } })] })
    await snapshotTick()
    expect(inbox()).toHaveLength(1)
    expect(inbox()[0].title).toBe('USDC entry fuse nearly spent')
    expect(inbox()[0].body).toBe('The Ethereum entry fuse for USDC is at 93% of its 100k USDC per 24h limit — beyond it, transfers are held for 24h.')
    expect(inbox()[0].url).toBe('/security/wormhole')
    expect(inbox()[0].block_height).toBe(0)
  })

  it('honours a rule’s own threshold', async () => {
    await watch({ kinds: ['fuse'], fusePct: 50 })
    await snapshotTick()
    alertState = state({ assets: [asset({ fuses: { in: fuse(61), out: fuse(0) } })] })
    await snapshotTick()
    expect(inbox()).toHaveLength(1)
    expect(inbox()[0].title).toBe('USDC entry fuse nearly spent')
  })

  it('arms the two legs separately and names the release leg as such', async () => {
    await watch()
    await snapshotTick()
    alertState = state({ assets: [asset({ fuses: { in: fuse(95), out: fuse(97) } })] })
    await snapshotTick()
    expect(inbox().map(r => r.title).sort()).toEqual([
      'USDC entry fuse nearly spent', 'USDC release fuse nearly spent',
    ])
  })

  it('does not fire again while the fuse merely stays spent', async () => {
    await watch({ kinds: ['fuse'] })
    await snapshotTick()
    alertState = state({ assets: [asset({ fuses: { in: fuse(93), out: null } })] })
    await snapshotTick()
    expect(inbox()).toHaveLength(1)
    for (const pct of [95, 99, 91]) {
      alertState = state({ assets: [asset({ fuses: { in: fuse(pct), out: null } })] })
      await snapshotTick()
    }
    expect(inbox()).toHaveLength(1)

    // Refilled well past the re-arm band, then spent again: a second alert.
    alertState = state({ assets: [asset({ fuses: { in: fuse(10), out: null } })] })
    await snapshotTick()
    alertState = state({ assets: [asset({ fuses: { in: fuse(93), out: null } })] })
    await snapshotTick()
    expect(inbox()).toHaveLength(2)
  })

  it('treats an unread origin limiter as no news, never as 0%', async () => {
    await watch({ kinds: ['fuse'] })
    alertState = state({ assets: [asset({ fuses: { in: null, out: null } })] })
    await snapshotTick()
    await snapshotTick()
    expect(inbox()).toHaveLength(0)
    // The first READABLE value only arms; nothing has crossed yet.
    alertState = state({ assets: [asset({ fuses: { in: fuse(99), out: null } })] })
    await snapshotTick()
    expect(inbox()).toHaveLength(0)
  })

  // Hydration's own legs are uncapped at the u64 trimmed ceiling, so they are
  // never evaluated — the alert state does not even carry them.
  it('never evaluates a Hydration-side fuse', async () => {
    await watch({ kinds: ['fuse'] })
    await snapshotTick()
    const [only] = state().assets
    expect(Object.keys(only.fuses).sort()).toEqual(['in', 'out'])
  })

  it('is silent for a rule that did not ask for it', async () => {
    await watch({ kinds: ['deficit'] })
    await snapshotTick()
    alertState = state({ assets: [asset({ fuses: { in: fuse(99), out: fuse(99) } })] })
    await snapshotTick()
    expect(inbox()).toHaveLength(0)
  })
})

describe('the egress event', () => {
  const watch = (params: Record<string, unknown> = {}) => createRule(OWNER, { kind: 'safety', params })
  const meter = (usagePct: number) => {
    withdraw = { configured: true, limit: 100_000_000, used: usagePct * 1_000_000, usagePct, windowMs: 6 * 3_600_000 }
  }

  it('warns when the global withdraw limit crosses the default 90%', async () => {
    await watch()
    meter(40)
    await snapshotTick()                                   // arms at 40%
    meter(92.94)
    await snapshotTick()
    expect(inbox()).toHaveLength(1)
    expect(inbox()[0].title).toBe('Chain-wide withdraw limit at 92.9%')
    expect(inbox()[0].body).toBe('92.9M HDX of the 100M HDX per 6h budget is used — a withdrawal or outbound transfer that would reach the limit is refused.')
    expect(inbox()[0].url).toBe('/security/cross-chain')
  })

  it('alerts again when the limit is full, and not while it merely stays high', async () => {
    await watch({ kinds: ['egress'] })
    meter(10)
    await snapshotTick()
    meter(91)
    await snapshotTick()
    meter(95)
    await snapshotTick()
    expect(inbox()).toHaveLength(1)
    meter(99.4)
    await snapshotTick()
    expect(inbox().map(r => r.title)).toEqual([
      'Chain-wide withdraw limit at 91%', 'Chain-wide withdraw limit full (99.4%)',
    ])
  })

  it('sends only the full alert when one jump crosses both levels', async () => {
    await watch()
    meter(31)
    await snapshotTick()
    meter(99.5)
    await snapshotTick()
    expect(inbox().map(r => r.title)).toEqual(['Chain-wide withdraw limit full (99.5%)'])
    // The warning was disarmed by the same jump, so decaying through 90% says nothing.
    meter(93)
    await snapshotTick()
    expect(inbox()).toHaveLength(1)
  })

  it('re-arms once the budget has decayed past the hysteresis band', async () => {
    await watch({ kinds: ['egress'] })
    meter(50)
    await snapshotTick()
    meter(91)
    await snapshotTick()
    meter(89)                                              // inside the band: still disarmed
    await snapshotTick()
    meter(91)
    await snapshotTick()
    expect(inbox()).toHaveLength(1)
    meter(60)
    await snapshotTick()
    meter(91)
    await snapshotTick()
    expect(inbox()).toHaveLength(2)
  })

  it('honours the rule’s own threshold', async () => {
    await watch({ kinds: ['egress'], egressPct: 70 })
    meter(10)
    await snapshotTick()
    meter(75)
    await snapshotTick()
    expect(inbox().map(r => r.title)).toEqual(['Chain-wide withdraw limit at 75%'])
  })

  it('arms on first sight, so a rule made while the budget is full stays quiet', async () => {
    await watch()
    meter(97)
    await snapshotTick()
    meter(98)
    await snapshotTick()
    expect(inbox()).toHaveLength(0)
  })

  it('treats an unconfigured or unreadable limit as no news, never as 0%', async () => {
    await watch({ kinds: ['egress'] })
    meter(95)
    await snapshotTick()                                   // arms disarmed at 95%
    withdraw = { configured: false, limit: null, used: null, usagePct: null, windowMs: null }
    await snapshotTick()
    meter(95)
    await snapshotTick()
    expect(inbox()).toHaveLength(0)
  })

  it('works without a Wormhole snapshot', async () => {
    await watch({ kinds: ['egress'] })
    alertState = null
    meter(10)
    await snapshotTick()
    meter(92)
    await snapshotTick()
    expect(inbox()).toHaveLength(1)
  })

  it('is silent for a rule that did not ask for it', async () => {
    await watch({ kinds: ['deficit'] })
    meter(10)
    await snapshotTick()
    meter(99)
    await snapshotTick()
    expect(inbox()).toHaveLength(0)
  })
})

describe('the rate-limiter queue events', () => {
  const held = {
    digest: '0x319c998f9e8ab534fb886dbfc4db6fccf0d10101cdb687f1a6657f79cb83d41c',
    symbol: 'sUSDS',
    amount: 79_998.96642431,
    chainName: 'Ethereum',
    releasableAt: '2026-08-23T09:00:00.000Z',
  }

  it('reports a held transfer once, keyed by its digest', async () => {
    vi.setSystemTime(Date.parse('2026-08-22T09:00:00Z'))
    await createRule(OWNER, { kind: 'safety', params: {} })
    alertState = state({ queued: [held] })
    await snapshotTick()
    expect(inbox()).toHaveLength(1)
    expect(inbox()[0].title).toBe("sUSDS held by Ethereum's rate limiter")
    expect(inbox()[0].body).toContain('80k sUSDS')
    expect(inbox()[0].body).toContain('releasable in 24h')
    // Still held on the next pass: the identity is the digest, so it is the
    // same notification rather than a second one.
    await snapshotTick()
    expect(inbox()).toHaveLength(1)
    vi.useRealTimers()
  })

  it('announces a digest once per process, not once per dedup window', async () => {
    vi.setSystemTime(Date.parse('2026-08-22T09:00:00Z'))
    await createRule(OWNER, { kind: 'safety', params: {} })
    alertState = state({ queued: [held] })
    await snapshotTick()
    expect(inbox()).toHaveLength(1)

    // Eight days on, the transfer is still held and the inbox dedup entry has
    // aged out (an unrelated alert triggers the prune). The lane must not have
    // kept re-emitting the digest, or a long-held transfer would page again
    // every time it outlives the dedup window.
    vi.setSystemTime(Date.parse('2026-08-30T09:00:00Z'))
    alertState = state({ queued: [held], assets: [asset({ pausedOrigin: true })] })
    await snapshotTick()                                   // the prune-triggering alert
    alertState = state({ queued: [held], assets: [asset({ pausedOrigin: true })] })
    await snapshotTick()
    expect(inbox().map(r => r.title)).toEqual([
      "sUSDS held by Ethereum's rate limiter", 'USDC Wormhole transfers paused',
    ])
    vi.useRealTimers()
  })

  it('reports the release once the digest leaves the snapshot', async () => {
    await createRule(OWNER, { kind: 'safety', params: ({ kinds: ['released'] }) })
    alertState = state({ queued: [held] })
    await snapshotTick()
    expect(inbox()).toHaveLength(0)
    alertState = state({ queued: [] })
    await snapshotTick()
    expect(inbox()).toHaveLength(1)
    expect(inbox()[0].title).toBe("sUSDS released by Ethereum's rate limiter")
    // Not again on the next pass — the digest is forgotten once reported.
    await snapshotTick()
    expect(inbox()).toHaveLength(1)
  })

  // The queue memo is a disarm like any other: it is what stops a digest being
  // announced twice, so keeping it before the inbox row has landed loses the
  // alert outright — the next tick skips a digest the subscriber was never told
  // about, and nothing ever says the transfer is held.
  it('re-announces a held digest when the inbox write failed', async () => {
    let failInbox = false
    const gated = {
      ...client,
      insert: async (args: { table: string; values: Record<string, unknown>[] }) => {
        if (failInbox && args.table.endsWith('user_notification_inbox')) throw new Error('inbox is read-only')
        return client.insert(args as never)
      },
    } as unknown as FakeClient
    initNotifications(gated)
    await loadNotifications()
    initEvaluator(gated)
    await createRule(OWNER, { kind: 'safety', params: {} })

    failInbox = true
    alertState = state({ queued: [held] })
    await snapshotTick()
    expect(inbox()).toHaveLength(0)

    failInbox = false
    await snapshotTick()
    expect(inbox()).toHaveLength(1)
    expect(inbox()[0].title).toBe("sUSDS held by Ethereum's rate limiter")
  })

  // The mirror: a release the inbox refused must still be reported, so the
  // digest may not be forgotten until the row is durable.
  it('re-announces a release when the inbox write failed', async () => {
    let failInbox = false
    const gated = {
      ...client,
      insert: async (args: { table: string; values: Record<string, unknown>[] }) => {
        if (failInbox && args.table.endsWith('user_notification_inbox')) throw new Error('inbox is read-only')
        return client.insert(args as never)
      },
    } as unknown as FakeClient
    initNotifications(gated)
    await loadNotifications()
    initEvaluator(gated)
    await createRule(OWNER, { kind: 'safety', params: { kinds: ['released'] } })
    alertState = state({ queued: [held] })
    await snapshotTick()                                   // seen held

    failInbox = true
    alertState = state({ queued: [] })
    await snapshotTick()
    expect(inbox()).toHaveLength(0)

    failInbox = false
    await snapshotTick()
    expect(inbox().map(r => r.title)).toEqual(["sUSDS released by Ethereum's rate limiter"])
  })

  it('never invents a release for a digest it did not see held', async () => {
    await createRule(OWNER, { kind: 'safety', params: { kinds: ['released'] } })
    alertState = state({ queued: [] })
    await snapshotTick()
    await snapshotTick()
    expect(inbox()).toHaveLength(0)
  })
})

describe('the origin pause flip', () => {
  it('records the first reading and fires on the change', async () => {
    await createRule(OWNER, { kind: 'safety', params: {} })
    alertState = state({ assets: [asset({ pausedOrigin: true })] })
    await snapshotTick()
    expect(inbox()).toHaveLength(0)                        // first sight arms only

    alertState = state({ assets: [asset({ pausedOrigin: false })] })
    await snapshotTick()
    expect(inbox()).toHaveLength(1)
    expect(inbox()[0].title).toBe('USDC Wormhole transfers resumed')

    alertState = state({ assets: [asset({ pausedOrigin: true })] })
    await snapshotTick()
    expect(inbox()).toHaveLength(2)
    expect(inbox()[1].title).toBe('USDC Wormhole transfers paused')
    expect(inbox()[1].body).toContain('on Ethereum')
  })

  // The v4 double-delivery this lane had to lose: the snapshot carries BOTH
  // flags, and the local one is already an indexed ledger row.
  it('ignores the Hydration-side flag entirely', async () => {
    await createRule(OWNER, { kind: 'safety', params: {} })
    await snapshotTick()
    alertState = state({ assets: [asset({ pausedLocal: true })] })
    await snapshotTick()
    expect(inbox()).toHaveLength(0)
  })

  it('says nothing about a flag it cannot read', async () => {
    await createRule(OWNER, { kind: 'safety', params: {} })
    await snapshotTick()
    alertState = state({ assets: [asset({ pausedOrigin: null })] })
    await snapshotTick()
    expect(inbox()).toHaveLength(0)
  })
})

/* ============ when the lane runs ============ */

// The monitor publishes in steps, and the step is observable for free, so the
// security half of the snapshot lane does not have to wait out its 30s rhythm to
// notice one. The value triggers describe a continuous level and keep the rhythm
// exactly.
describe('the snapshot lane’s cadence', () => {
  const priceRule = () => createRule(OWNER, { kind: 'price', params: { assetId: 21, direction: 'above', price: 1 } })

  it('runs the security lane off-rhythm when the monitor published a new snapshot', async () => {
    expect(SNAPSHOT_EVERY_TICKS).toBeGreaterThan(1)
    await createRule(OWNER, { kind: 'safety', params: {} })
    await runEvaluatorTick()                                // tick 1: on rhythm, arms
    alertCalls.length = 0
    await runEvaluatorTick()                                // tick 2: off rhythm, no news
    expect(alertCalls).toHaveLength(0)
    // Up to the tick before the next on-rhythm one.
    for (let i = 2; i < SNAPSHOT_EVERY_TICKS; i++) await runEvaluatorTick()
    await runEvaluatorTick()                                // on rhythm again
    alertCalls.length = 0

    // A new snapshot lands between two ticks.
    alertState = state({ assets: [asset({ residualUsd: -412, status: 'deficit' })] })
    generation += 1
    await runEvaluatorTick()                                // off rhythm, but stepped
    expect(alertCalls).toHaveLength(1)
    expect(inbox()).toHaveLength(1)
    expect(inbox()[0].title).toBe('USDC backing deficit')

    // The same generation on the next tick is not news again: no read off the
    // rhythm, and no second notification on it.
    await runEvaluatorTick()
    expect(alertCalls).toHaveLength(SNAPSHOT_EVERY_TICKS > 2 ? 1 : 2)
    expect(inbox()).toHaveLength(1)
  })

  it('keeps the rhythm when the generation holds', async () => {
    await createRule(OWNER, { kind: 'safety', params: {} })
    for (let i = 0; i < SNAPSHOT_EVERY_TICKS; i++) await runEvaluatorTick()
    expect(alertCalls).toHaveLength(1)                      // tick 1 only
    await runEvaluatorTick()                                // back on rhythm
    expect(alertCalls).toHaveLength(2)
  })

  it('leaves the value triggers on the rhythm a generation bump does not touch', async () => {
    await priceRule()
    await runEvaluatorTick()                                // tick 1: on rhythm
    expect(priceReads).toHaveLength(1)
    // Every off-rhythm tick, each with a fresh bridge snapshot: the price lane
    // must not be dragged along by the bridge's clock.
    for (let i = 1; i < SNAPSHOT_EVERY_TICKS; i++) { generation += 1; await runEvaluatorTick() }
    expect(priceReads).toHaveLength(1)
    await runEvaluatorTick()                                // its own rhythm
    expect(priceReads).toHaveLength(2)
  })
})

describe('the lane’s source', () => {
  it('says nothing at all before the monitor has measured anything', async () => {
    await createRule(OWNER, { kind: 'safety', params: {} })
    alertState = null
    await snapshotTick()
    await snapshotTick()
    expect(inbox()).toHaveLength(0)
  })

  it('is not read at all when nobody subscribes', async () => {
    await snapshotTick()
    expect(alertCalls).toHaveLength(0)
  })

  it('takes no row-lane cursor of its own — the safety cursor is the ledger’s', async () => {
    await createRule(OWNER, { kind: 'safety', params: {} })
    await snapshotTick()
    expect(evaluatorCursors()).not.toHaveProperty('safety-state')
  })
})

describe('evaluateStateFlip', () => {
  const prev = (value: boolean, epoch = 0): ReadonlyMap<string, ArmState> =>
    new Map([['k', { armed: true, lastValue: value ? 1 : 0, epoch }]])

  it('records a first reading without firing', () => {
    const { fired, next } = evaluateStateFlip([{ key: 'k', value: true }], new Map())
    expect(fired).toEqual([])
    expect(next.get('k')).toEqual({ armed: true, lastValue: 1, epoch: 0 })
  })

  it('fires on a change and increments the epoch', () => {
    const { fired, next } = evaluateStateFlip([{ key: 'k', value: false }], prev(true, 3))
    expect(fired).toEqual([{ key: 'k', value: false, epoch: 4 }])
    expect(next.get('k')).toEqual({ armed: true, lastValue: 0, epoch: 4 })
  })

  it('writes nothing when the state holds', () => {
    const { fired, next } = evaluateStateFlip([{ key: 'k', value: true }], prev(true))
    expect(fired).toEqual([])
    expect(next.size).toBe(0)
  })

  it('ignores an unreadable flag', () => {
    const { fired, next } = evaluateStateFlip([{ key: 'k', value: null }], prev(true))
    expect(fired).toEqual([])
    expect(next.size).toBe(0)
  })
})

describe('the rendered messages', () => {
  const rule = { ruleId: 'r', accountId: OWNER, kind: 'safety', params: {} } as unknown as NotificationRule
  const render = (payload: RuleMatch['payload']) =>
    renderNotification(renderMatch({ ruleId: 'r', accountId: OWNER, kind: 'safety', identity: 'i', blockHeight: 0, payload }, rule, () => null))

  it('states a deficit through the shared USD scale', () => {
    const out = render({ lane: 'safety-state', event: 'deficit', symbol: 'USDC', chainName: 'Ethereum', deficitUsd: 412.4 })
    expect(out.title).toBe('USDC backing deficit')
    expect(out.body).toBe('$412 of USDC supply has no custody behind it on Ethereum.')
    expect(out.path).toBe('/security/wormhole')
  })

  it('states a fuse through the shared amount scale and the window it read', () => {
    const out = render({
      lane: 'safety-state', event: 'fuse', symbol: 'sUSDS', chainName: 'Ethereum',
      direction: 'out', utilizationPct: 93.4, limit: 100_000, durationSec: 86_400,
    })
    expect(out.title).toBe('sUSDS release fuse nearly spent')
    expect(out.body).toBe('The Ethereum release fuse for sUSDS is at 93.4% of its 100k sUSDS per 24h limit — beyond it, transfers are held for 24h.')
    expect(out.path).toBe('/security/wormhole')
  })

  it('shortens the digest the way a hash is shortened everywhere else', () => {
    const out = render({
      lane: 'safety-state', event: 'queued', symbol: 'sUSDS', chainName: 'Ethereum',
      digest: '0x319c998f9e8ab534fb886dbfc4db6fccf0d10101cdb687f1a6657f79cb83d41c',
      amount: 79_998.96642431, releasableAt: null,
    })
    expect(out.body).toContain('0x319c99…83d41c')
    expect(out.body).toContain('80k sUSDS')
  })

  it('says how long is left, or that the release is open now', () => {
    const now = Date.parse('2026-08-22T09:00:00Z')
    expect(wormholeReleaseText('2026-08-23T09:00:00Z', now)).toBe('releasable in 24h')
    expect(wormholeReleaseText('2026-08-22T08:00:00Z', now)).toBe('releasable now')
    expect(wormholeReleaseText(null, now)).toBe('held until the limiter releases it')
  })
})

describe('the network fee event', () => {
  const watch = (params: Record<string, unknown> = {}) => createRule(OWNER, { kind: 'safety', params })
  const tickAt = async (multiplier: number | null) => { feeMultiplier = multiplier; await snapshotTick() }

  it('alerts once as the multiplier climbs through the default ×0.1', async () => {
    await watch()
    await tickAt(0.001)
    await tickAt(0.003)
    expect(inbox()).toHaveLength(0)
    await tickAt(0.1234)
    await tickAt(5)
    await tickAt(320)
    expect(inbox()).toHaveLength(1)
    expect(inbox()[0].title).toBe('Network fees are rising (×0.123)')
    expect(inbox()[0].body).toBe('The fee multiplier normally rests near ×0.001. While blocks stay this full it keeps climbing, and every transaction costs more.')
    expect(inbox()[0].url).toBe('/extrinsics')
  })

  it('says nothing on the way down, and alerts again on the next climb', async () => {
    await watch({ kinds: ['fees'] })
    await tickAt(0.001)
    await tickAt(12)
    await tickAt(0.099)                                    // inside the band: still disarmed
    await tickAt(0.11)
    await tickAt(0.05)
    await tickAt(0.001)
    expect(inbox()).toHaveLength(1)
    await tickAt(0.2)
    expect(inbox()).toHaveLength(2)
  })

  it('honours the rule’s own threshold', async () => {
    await watch({ kinds: ['fees'], feeMultiplier: 1.5 })
    await tickAt(0.001)
    await tickAt(1.4)
    expect(inbox()).toHaveLength(0)
    await tickAt(1.6)
    expect(inbox().map(r => r.title)).toEqual(['Network fees are rising (×1.6)'])
  })

  it('arms on first sight, so a rule made during a spike waits for the next one', async () => {
    await watch()
    await tickAt(300)
    await tickAt(320)
    expect(inbox()).toHaveLength(0)
  })

  it('treats an unanswered read as no news, never as the floor', async () => {
    await watch({ kinds: ['fees'] })
    await tickAt(0.001)
    await tickAt(3)
    await tickAt(null)
    await tickAt(4)
    expect(inbox()).toHaveLength(1)
  })

  it('works without a Wormhole snapshot', async () => {
    await watch({ kinds: ['fees'] })
    alertState = null
    await tickAt(0.001)
    await tickAt(0.5)
    expect(inbox()).toHaveLength(1)
  })

  it('neither reads the node nor alerts for a rule that did not ask for it', async () => {
    await watch({ kinds: ['deficit'] })
    await tickAt(0.001)
    await tickAt(50)
    expect(feeReads).toHaveLength(0)
    expect(inbox()).toHaveLength(0)
  })
})

describe('the oracle price events', () => {
  const watch = (params: Record<string, unknown> = {}) => createRule(OWNER, { kind: 'safety', params })
  const PRIME = { assetId: 43, symbol: 'PRIME', name: 'PRIME', decimals: 6, parachainId: null } as OracleDeviationRow['asset']
  const row = (over: Partial<OracleDeviationRow> = {}): OracleDeviationRow => ({
    id: 'core:43', market: 'core', asset: PRIME, name: 'PRIME', feedId: '0xfeed', oraclePrice: 1.0421, marketPrice: 1.0429,
    totalPct: -0.08, deviationPct: -0.08, base: null, comparedWith: null, usualPct: -0.06, bandPct: 0.3, episode: null, ...over,
  })
  const out = (side: 'above' | 'below', peakDistancePct: number): OracleDeviationRow => {
    const deviationPct = -0.06 + (side === 'above' ? 1 : -1) * peakDistancePct
    return row({
      oraclePrice: 1.0109, deviationPct, totalPct: deviationPct,
      episode: { side, startedAt: '2026-08-22T09:00:00.000Z', peakPct: deviationPct, peakDistancePct },
    })
  }
  const feed = (peakPct: number | null): OracleJitterRow => {
    const now = { pathPct: 2.4, netPct: -0.1, jitterPct: 2.3, turns: 7 }
    return { feedId: 'dia:0xabc:EURC/USD', label: 'EUR/USD', assets: [], now, episode: peakPct == null ? null : { startedAt: '2026-08-22T09:00:00.000Z', peakPct, peak: now } }
  }
  const silence = (silent: boolean, usedBy = [PRIME]): OracleSilenceRow => ({ feedId: '0xfeed', label: 'PRIME/USD', usedBy, updatedAt: '2026-08-20T07:38:12.000Z', longestGapSec: 6840, silent })
  const view = (deviations: OracleDeviationRow[], jitter: OracleJitterRow[] = [], quiet: OracleSilenceRow[] = [], senders: OracleSenderRow[] = []): OracleWatchView => ({
    asOf: '2026-08-22T09:00:00.000Z', block: 1, deviations, jitter, silence: quiet, senders, unchecked: [], recent: [],
    rules: { minBandPct: 0.3, holdMinutes: 5, rangeDays: 7, jitterPct: 0.5, jitterHours: 3, jitterTurns: 4, gasDays: 2 },
  })
  const tickAt = async (next: OracleWatchView | null) => { oracles = next; await snapshotTick() }

  it('alerts once per crossing, however far the price moves before it calms down', async () => {
    await watch()
    await tickAt(view([row()]))
    await tickAt(view([out('below', 3.01)]))
    await tickAt(view([out('below', 8)]))
    expect(inbox()).toHaveLength(1)
    expect(inbox()[0].title).toBe('PRIME oracle price 3.07% below the market')
    expect(inbox()[0].body).toBe('Oracle $1.0109, market $1.0429.\nUsually −0.06%, give or take 0.30%.')
    expect(inbox()[0].url).toBe('/oracles')
    await tickAt(view([row()]))                            // back in range: no message
    expect(inbox()).toHaveLength(1)
    await tickAt(view([out('below', 1)]))
    expect(inbox()).toHaveLength(2)
  })

  it('reports both directions, a swing from one to the other as a second crossing', async () => {
    await watch({ kinds: ['oracle'] })
    await tickAt(view([row()]))
    await tickAt(view([out('above', 1.06)]))
    await tickAt(view([out('below', 1)]))
    expect(inbox().map(r => r.title)).toEqual(['PRIME oracle price 1.00% above the market', 'PRIME oracle price 1.06% below the market'])
  })

  it('names the asset whose own difference was taken out', async () => {
    await watch({ kinds: ['oracle'] })
    await tickAt(view([row()]))
    await tickAt(view([{ ...out('above', 1), base: { ...PRIME, symbol: 'DOT' } }]))
    expect(inbox()[0].body).toContain("DOT's own difference is not counted.")
  })

  it('names the asset whose market price stood in', async () => {
    await watch({ kinds: ['oracle'] })
    await tickAt(view([row()]))
    await tickAt(view([{ ...out('above', 1), comparedWith: { ...PRIME, symbol: 'tBTC' } }]))
    expect(inbox()[0].body).toContain('Oracle $1.0109, tBTC market $1.0429.')
  })

  it('alerts once on a feed that goes silent, again after it came back, and never on one found silent', async () => {
    await watch({ kinds: ['silent'] })
    await tickAt(view([], [], [silence(true)]))
    expect(inbox()).toHaveLength(0)
    await tickAt(view([], [], [silence(false)]))
    await tickAt(view([], [], [silence(true)]))
    await tickAt(view([], [], [silence(true)]))
    expect(inbox()).toHaveLength(1)
    expect(inbox()[0].title).toBe('PRIME/USD oracle has stopped updating')
    expect(inbox()[0].body).toBe('Last update 2026-08-20 07:38 UTC. Its longest wait in the month before was 2h.\nUsed for PRIME. The last price stays in use until a new one arrives.')
    expect(inbox()[0].url).toBe('/oracle/0xfeed')
    await tickAt(view([], [], [silence(false)]))
    await tickAt(view([], [], [silence(true, ['A', 'B', 'C', 'D', 'E'].map(symbol => ({ ...PRIME, symbol })))]))
    expect(inbox()).toHaveLength(2)
    expect(inbox().map(r => r.body).join()).toContain('Used for A, B, C and 2 more.')
  })

  it('alerts once when a sender’s gas runs low, again after a top-up, and never on one found low or not judged yet', async () => {
    const WETH = { ...PRIME, assetId: 20, symbol: 'WETH' }
    const sender = (n: number, daysLeft: number | null, feeds = ['DOT/USD'], spend = 0.000532): OracleSenderRow => ({
      account: { accountId: `0x${String(n).repeat(64)}`, address: `0x${String(n).repeat(40)}`, emoji: null, tag: null, identity: null, profile: null } as unknown as OracleSenderRow['account'],
      feeds, asset: WETH, balance: daysLeft == null ? null : daysLeft * spend, dailySpend: daysLeft == null ? null : spend, daysLeft, low: daysLeft != null && daysLeft <= 2,
    })
    await watch({ kinds: ['gas'] })
    await tickAt(view([], [], [], [sender(1, 13), sender(2, 1), sender(3, null)]))
    await tickAt(view([], [], [], [sender(1, 1.02, ['DOT/USD', 'ETH/USD', 'SOL/USD', 'NEAR/USD', 'ZEC/USD']), sender(2, 0.9), sender(3, 1)]))
    await tickAt(view([], [], [], [sender(1, 0.5), sender(2, 0.1), sender(3, 0.9)]))
    expect(inbox()).toHaveLength(1)
    expect(inbox()[0].title).toBe('An oracle sender is running out of gas')
    expect(inbox()[0].body).toContain('has 0.000543 WETH left, enough for about 24 hours.')
    expect(inbox()[0].body).toContain('It sends DOT/USD, ETH/USD, SOL/USD and 2 more. Without gas these prices stop updating. Anyone can send it WETH on Hydration.')
    expect(inbox()[0].url).toBe(`/account/0x${'1'.repeat(40)}`)
    // Cheaper days stretch the same gas past the limit and dearer ones shrink it again: still one low balance.
    await tickAt(view([], [], [], [sender(1, 2.4, undefined, 0.0001)]))
    await tickAt(view([], [], [], [sender(1, 0.4)]))
    expect(inbox()).toHaveLength(1)
    await tickAt(view([], [], [], [sender(1, 40)]))
    await tickAt(view([], [], [], [sender(1, 0.0009)]))
    expect(inbox()).toHaveLength(2)
    expect(inbox().map(r => r.body).join()).toContain('has almost no WETH left, enough for an hour at most.')
  })

  it('honours a higher threshold, reached later in the same episode', async () => {
    await watch({ kinds: ['oracle'], oraclePct: 2 })
    await tickAt(view([row()]))
    await tickAt(view([out('above', 1)]))
    expect(inbox()).toHaveLength(0)
    await tickAt(view([out('above', 2.5)]))
    expect(inbox()).toHaveLength(1)
  })

  it('only arms on what it sees first: a rule made during an episode, or an asset not judged yet', async () => {
    await watch({ kinds: ['oracle'] })
    await tickAt(view([row({ usualPct: null, bandPct: null })]))
    await tickAt(view([out('below', 3)]))
    await tickAt(view([out('below', 4)]))
    expect(inbox()).toHaveLength(0)
  })

  it('treats a watch that is still replaying as no news', async () => {
    await watch({ kinds: ['oracle', 'jitter'] })
    await tickAt(view([row()], [feed(null)]))
    await tickAt(view([out('below', 3)], [feed(2.3)]))
    await tickAt(null)
    await tickAt(view([out('below', 3)], [feed(2.3)]))
    expect(inbox()).toHaveLength(2)
  })

  it('alerts once on a feed that jumps back and forth, and links to it', async () => {
    await watch({ kinds: ['jitter'] })
    await tickAt(view([out('below', 3)], [feed(null)]))
    await tickAt(view([out('below', 3)], [feed(0.6)]))
    await tickAt(view([out('below', 3)], [feed(2.3)]))
    expect(inbox()).toHaveLength(1)
    expect(inbox()[0].title).toBe('EUR/USD oracle price is jumping back and forth')
    expect(inbox()[0].body).toBe('It moved 2.40% in 3 hours and turned 7 times, but ended only 0.10% away.\nPools that follow this price can lose value to traders while it lasts.')
    expect(inbox()[0].url).toBe('/oracle/dia:0xabc:EURC%2FUSD')
  })

  it('is not read for a rule that did not ask for it', async () => {
    await watch({ kinds: ['deficit'] })
    await tickAt(view([out('below', 3)]))
    expect(oracleReads).toHaveLength(0)
    expect(inbox()).toHaveLength(0)
  })
})

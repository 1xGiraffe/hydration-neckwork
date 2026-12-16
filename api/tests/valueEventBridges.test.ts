import { describe, expect, it, vi } from 'vitest'
import { bridgeExtrinsics, resolveBridgeMarkers } from '../src/services/valueEventBridges.ts'
import type { ActivityRow, AssetRef, ValueEvent } from '../src/services/explorerService.ts'

// The value chart's bridge resolution reads only each marker EXTRINSIC's activity, not
// the marker BLOCK's (every extrinsic of the block plus its hook rows, ~14 statements an
// extrinsic). This pins that the markers come out identical: the block-wide
// resolution is reproduced below verbatim over the block's rows as the block page
// assembles them (its extrinsics' rows and its hook rows, ordered by extrinsic then
// event index with a stable sort), against the new one over the extrinsics alone.

const asset = (assetId: number): AssetRef => ({ assetId, symbol: `A${assetId}`, name: `A${assetId}`, decimals: 12 } as AssetRef)
const ref = (address: string) => ({ accountId: address, address, subscanUrl: `https://example.test/${address}` })

function row(r: Partial<ActivityRow> & { type: ActivityRow['type']; blockHeight: number; extrinsicIndex: number | null }): ActivityRow {
  return { timestamp: '2026-01-01 00:00:00', who: null, to: null, asset: null, assetIn: null, assetOut: null, amount: null, amountIn: null, amountOut: null, valueUsd: null, ...r } as ActivityRow
}

function marker(m: Partial<ValueEvent> & { blockHeight: number; extrinsicIndex: number | null; kind: ValueEvent['kind'] }): ValueEvent {
  return { eventIndex: 1, timestamp: '2026-01-01 00:00:00', valueUsd: 1_000, asset: asset(5), counterparty: null, ...m } as ValueEvent
}

// The extrinsics' own rows, in the order the extrinsic builder emits them (not sorted).
const EXTRINSIC_ROWS: Record<string, ActivityRow[]> = {
  '100:1': [
    // A send's two legs, the later event emitted first by the builder.
    row({ type: 'xcm', blockHeight: 100, extrinsicIndex: 1, eventIndex: 9, asset: asset(5), xcmDir: 'out', destChain: 'Interlay', destAccount: ref('dest-b') as ActivityRow['destAccount'] }),
    row({ type: 'xcm', blockHeight: 100, extrinsicIndex: 1, eventIndex: 4, asset: asset(5), xcmDir: 'out', destChain: 'Interlay', destAccount: ref('dest-a') as ActivityRow['destAccount'], bridge: 'xcm' }),
    row({ type: 'transfer', blockHeight: 100, extrinsicIndex: 1, eventIndex: 3, asset: asset(5) }),
  ],
  '100:2': [
    row({ type: 'trade', blockHeight: 100, extrinsicIndex: 2, eventIndex: 12, assetIn: asset(5), assetOut: asset(6) }),
  ],
  '100:3': [
    // A Wormhole arrival: the receive side.
    row({ type: 'xcm', blockHeight: 100, extrinsicIndex: 3, eventIndex: 20, asset: asset(7), xcmDir: 'in', fromChain: 'Solana', fromAccount: ref('sol-src') as ActivityRow['fromAccount'], bridge: 'wormhole' }),
  ],
  '200:0': [
    row({ type: 'xcm', blockHeight: 200, extrinsicIndex: 0, eventIndex: 2, asset: asset(8), xcmDir: 'out', destChain: 'AssetHub', destAccount: ref('ah') as ActivityRow['destAccount'] }),
  ],
}
// Hook rows: the block page's inbound credits and remote pulls, never extrinsic-keyed.
const HOOK_ROWS: Record<number, ActivityRow[]> = {
  100: [row({ type: 'xcm', blockHeight: 100, extrinsicIndex: null, eventIndex: 1, asset: asset(5), xcmDir: 'out', destChain: 'Hook' })],
  200: [row({ type: 'xcm', blockHeight: 200, extrinsicIndex: null, eventIndex: 0, asset: asset(8), xcmDir: 'in', fromChain: 'Hook' })],
}

// getBlockActivity's assembly of a block: the extrinsics' rows and the hook rows,
// ordered by (extrinsic, event) with a stable sort.
function blockRows(height: number): ActivityRow[] {
  const ext = Object.entries(EXTRINSIC_ROWS).filter(([k]) => k.startsWith(`${height}:`)).flatMap(([, rows]) => rows)
  return [...ext, ...(HOOK_ROWS[height] ?? [])].sort((a, b) => {
    const ax = a.extrinsicIndex ?? Number.MAX_SAFE_INTEGER
    const bx = b.extrinsicIndex ?? Number.MAX_SAFE_INTEGER
    if (ax !== bx) return ax - bx
    return (a.eventIndex ?? 0) - (b.eventIndex ?? 0)
  })
}

// The resolution as it was, reading block activity (copied from getAccountValueEvents).
async function oldResolve(chosen: ValueEvent[], maxBlocks: number, getBlockActivity: (h: number) => Promise<ActivityRow[]>): Promise<void> {
  const bridgeMarkers = chosen.filter(e => e.extrinsicIndex != null && e.asset != null
    && (e.kind === 'transfer-out' || e.kind === 'transfer-in' || e.kind === 'cross-chain'))
  const bridgeBlocks = [...new Set(bridgeMarkers.map(e => e.blockHeight))].slice(0, maxBlocks)
  const blockRowsByHeight = new Map<number, ActivityRow[]>()
  await Promise.all(bridgeBlocks.map(async height => {
    blockRowsByHeight.set(height, await getBlockActivity(height).catch(() => [] as ActivityRow[]))
  }))
  for (const e of bridgeMarkers) {
    const out = e.kind === 'transfer-out' || (e.kind === 'cross-chain' && e.direction === 'out')
    const r = (blockRowsByHeight.get(e.blockHeight) ?? []).find(x => x.type === 'xcm' && x.extrinsicIndex === e.extrinsicIndex
      && x.asset?.assetId === e.asset!.assetId && x.xcmDir === (out ? 'out' : 'in'))
    if (!r) continue
    e.kind = 'cross-chain'
    e.direction = r.xcmDir
    e.eventIndex = r.eventIndex ?? e.eventIndex
    e.linkable = true
    const account = out ? r.destAccount : r.fromAccount
    e.remote = {
      chain: (out ? r.destChain : r.fromChain) ?? null,
      address: account?.address ?? null,
      url: account?.subscanUrl ?? null,
      bridge: r.bridge ?? null,
    }
    e.counterparty = null
  }
}

function fixtureMarkers(): ValueEvent[] {
  return [
    // A transfer into the sovereign account that IS the extrinsic's send.
    marker({ blockHeight: 100, extrinsicIndex: 1, eventIndex: 3, kind: 'transfer-out', counterparty: ref('sibl') as unknown as ValueEvent['counterparty'] }),
    // An inbound transfer whose extrinsic's row is a Wormhole arrival.
    marker({ blockHeight: 100, extrinsicIndex: 3, eventIndex: 19, kind: 'transfer-in', asset: asset(7) }),
    // Same block, an extrinsic with no bridge row: unchanged.
    marker({ blockHeight: 100, extrinsicIndex: 2, eventIndex: 11, kind: 'transfer-out' }),
    // An already cross-chain marker re-pointed at the feed's row.
    marker({ blockHeight: 200, extrinsicIndex: 0, eventIndex: 1, kind: 'cross-chain', direction: 'out', asset: asset(8) }),
    // Direction mismatch: an inbound marker never takes the send.
    marker({ blockHeight: 200, extrinsicIndex: 0, eventIndex: 5, kind: 'transfer-in', asset: asset(8) }),
    // Not a bridge candidate at all.
    marker({ blockHeight: 100, extrinsicIndex: 1, eventIndex: 7, kind: 'swap' }),
    // Hook context (no extrinsic): never resolved, by either path.
    marker({ blockHeight: 100, extrinsicIndex: null, eventIndex: 1, kind: 'cross-chain', direction: 'out' }),
  ]
}

describe('value-event bridge resolution', () => {
  it('re-classifies exactly the markers the block-wide read did, the same way', async () => {
    const before = fixtureMarkers()
    const after = fixtureMarkers()
    await oldResolve(before, 24, async h => blockRows(h))
    const reads: string[] = []
    await resolveBridgeMarkers(after, async (h, i) => { reads.push(`${h}:${i}`); return EXTRINSIC_ROWS[`${h}:${i}`] ?? [] }, 24)
    expect(after).toEqual(before)
    // The first send leg by event index wins, as on the block page.
    expect(after[0]).toMatchObject({ kind: 'cross-chain', direction: 'out', eventIndex: 4, remote: { chain: 'Interlay', address: 'dest-a', bridge: 'xcm' }, counterparty: null })
    expect(after[1]).toMatchObject({ kind: 'cross-chain', direction: 'in', remote: { chain: 'Solana', address: 'sol-src', bridge: 'wormhole' } })
    expect(after[2].kind).toBe('transfer-out')
    expect(after[4].kind).toBe('transfer-in')
    // One read per marker extrinsic, none for the block's other extrinsics or hooks.
    expect(reads.sort()).toEqual(['100:1', '100:2', '100:3', '200:0'])
  })

  it('keeps the block cap: markers past the first blocks resolve nothing, as before', async () => {
    const before = fixtureMarkers()
    const after = fixtureMarkers()
    await oldResolve(before, 1, async h => blockRows(h))
    const rowsOf = vi.fn(async (h: number, i: number) => EXTRINSIC_ROWS[`${h}:${i}`] ?? [])
    await resolveBridgeMarkers(after, rowsOf, 1)
    expect(after).toEqual(before)
    expect(after[3].eventIndex).toBe(1)
    expect(rowsOf.mock.calls.every(([h]) => h === 100)).toBe(true)
    expect(bridgeExtrinsics(fixtureMarkers().filter(m => m.extrinsicIndex != null), 1).map(p => p.join(':'))).toEqual(['100:1', '100:3', '100:2'])
  })

  it('a failed read resolves nothing for that extrinsic only, like a failed block read did for its block', async () => {
    const after = fixtureMarkers()
    await resolveBridgeMarkers(after, async (h, i) => {
      if (h === 100 && i === 1) throw new Error('boom')
      return EXTRINSIC_ROWS[`${h}:${i}`] ?? null
    }, 24)
    expect(after[0].kind).toBe('transfer-out')
    expect(after[1].kind).toBe('cross-chain')
    expect(after[3].kind).toBe('cross-chain')
  })
})

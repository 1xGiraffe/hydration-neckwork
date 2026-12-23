// Bridge resolution for the value chart's markers (getAccountValueEvents): a marker
// in an extrinsic whose activity row is a cross-chain send or receive of the same
// asset IS that row — its kind, its event, its other end.
//
// The row is the activity feed's own classification, which only the extrinsic
// builder states. Read through the BLOCK's activity — every extrinsic's activity plus
// the block's hook rows — a marker in a busy block pays for each of its neighbours
// (measured: ~14 statements per extrinsic, 336 statements for one account's markers,
// 456 single-extrinsic signer reads for one tag's). Only the marker's own extrinsic
// can hold the row it matches, so that extrinsic's activity is read alone.
//
// The row found is the same one:
//   - every row the match accepts carries the marker's extrinsic index, and the
//     block's hook rows (xcmInRowsForBlocks, xcmOutRemoteRowsForBlocks,
//     xcmOutSendRowsForBlocks, the DCA failures) carry none, so they never matched;
//   - the block page's second plumbing pass (suppressActivityPlumbing over the whole
//     block) decides an extrinsic's xcm row only from rows of that same extrinsic
//     (xcswap legs, fee purchases, executed sends), which the extrinsic builder has
//     already applied to exactly those rows;
//   - the block orders its rows by (extrinsic, event) with a stable sort, so within
//     one extrinsic the first match is the first by event index, ties in the
//     builder's order — the order `orderedLikeTheBlock` restores here.
// The block cap stays: markers are resolved in at most `maxBlocks` distinct blocks,
// the same first blocks as before.

import type { ActivityRow, ValueEvent } from './explorerService.ts'

/** The chosen markers a bridge row could re-classify. */
export function bridgeCandidates(chosen: ValueEvent[]): ValueEvent[] {
  return chosen.filter(e => e.extrinsicIndex != null && e.asset != null
    && (e.kind === 'transfer-out' || e.kind === 'transfer-in' || e.kind === 'cross-chain'))
}

const extrinsicKey = (blockHeight: number, extrinsicIndex: number) => `${blockHeight}:${extrinsicIndex}`

/**
 * The (block, extrinsic) pairs to read, one per distinct extrinsic, limited to the
 * markers in the first `maxBlocks` distinct blocks (marker order).
 */
export function bridgeExtrinsics(markers: ValueEvent[], maxBlocks: number): [number, number][] {
  const blocks = new Set([...new Set(markers.map(e => e.blockHeight))].slice(0, maxBlocks))
  const seen = new Set<string>()
  const out: [number, number][] = []
  for (const e of markers) {
    if (!blocks.has(e.blockHeight) || e.extrinsicIndex == null) continue
    const key = extrinsicKey(e.blockHeight, e.extrinsicIndex)
    if (seen.has(key)) continue
    seen.add(key)
    out.push([e.blockHeight, e.extrinsicIndex])
  }
  return out
}

/** One extrinsic's rows in the order the block page lists them. */
export function orderedLikeTheBlock(rows: readonly ActivityRow[]): ActivityRow[] {
  return [...rows].sort((a, b) => (a.eventIndex ?? 0) - (b.eventIndex ?? 0))
}

/** The bridge row a marker is, from its extrinsic's rows, or undefined. */
export function bridgeRowFor(marker: ValueEvent, rows: readonly ActivityRow[]): ActivityRow | undefined {
  const out = marker.kind === 'transfer-out' || (marker.kind === 'cross-chain' && marker.direction === 'out')
  return rows.find(r => r.type === 'xcm' && r.extrinsicIndex === marker.extrinsicIndex
    && r.asset?.assetId === marker.asset!.assetId && r.xcmDir === (out ? 'out' : 'in'))
}

/** Re-classifies a marker as the bridge row it is (in place). */
export function applyBridgeRow(marker: ValueEvent, row: ActivityRow): void {
  const out = marker.kind === 'transfer-out' || (marker.kind === 'cross-chain' && marker.direction === 'out')
  marker.kind = 'cross-chain'
  marker.direction = row.xcmDir
  marker.eventIndex = row.eventIndex ?? marker.eventIndex
  marker.linkable = true
  // A send a contract passes on is marked with the place its sender asked for.
  const onward = out && row.onward?.chain ? row.onward : null
  const account = onward ? onward.account : out ? row.destAccount : row.fromAccount
  marker.remote = {
    chain: onward?.chain ?? (out ? row.destChain : row.fromChain) ?? null,
    address: account?.address ?? null,
    url: account?.subscanUrl ?? null,
    bridge: row.bridge ?? null,
  }
  marker.counterparty = null
}

/**
 * Resolves every bridge marker among `chosen` against its own extrinsic's activity
 * (`rowsOfExtrinsic`, read once per extrinsic, concurrently; a failed read resolves
 * nothing for that extrinsic, as a failed block read did for its block).
 */
export async function resolveBridgeMarkers(
  chosen: ValueEvent[],
  rowsOfExtrinsic: (blockHeight: number, extrinsicIndex: number) => Promise<ActivityRow[] | null>,
  maxBlocks: number,
): Promise<void> {
  const markers = bridgeCandidates(chosen)
  const pairs = bridgeExtrinsics(markers, maxBlocks)
  const rowsByExtrinsic = new Map<string, ActivityRow[]>()
  await Promise.all(pairs.map(async ([height, index]) => {
    const rows = await rowsOfExtrinsic(height, index).catch(() => null)
    rowsByExtrinsic.set(extrinsicKey(height, index), orderedLikeTheBlock(rows ?? []))
  }))
  for (const e of markers) {
    const row = bridgeRowFor(e, rowsByExtrinsic.get(extrinsicKey(e.blockHeight, e.extrinsicIndex!)) ?? [])
    if (row) applyBridgeRow(e, row)
  }
}

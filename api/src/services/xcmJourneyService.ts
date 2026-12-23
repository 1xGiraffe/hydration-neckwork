// Remote-side context for cross-chain rows.
//
// Hydration's own chain data cannot see past its own hop: inbound programs open with
// ClearOrigin (no sending account, only origin chain + message topic id), and outbound
// junctions name only the first hop (a Wormhole transfer to Solana looks like a Moonbeam
// transfer to the forwarding contract). Two stores answer what lies beyond it:
//
//  * our own readers of the other chains (crosschainJourneys.ts), asked first: they win
//    wherever they saw the send;
//  * `price_data.xcm_journey_ends`, both ends of the journeys from before those readers
//    ran. Nothing writes it any more; it is history, read by primary key.
//
// Inbound rows are matched by the message topic id their instructions carry, outbound
// rows by it too or by our own extrinsic hash (= the journey's origin tx). A row neither
// store knows keeps its local hop display.

import type { ClickHouseClient } from '../db/client.ts'
import { journeyBridge, journeysFor, type Journey } from './crosschainJourneys.ts'

const HYDRATION = 'polkadot:2034'
const JOURNEY_ENDS_TABLE = 'price_data.xcm_journey_ends'

let client: ClickHouseClient | undefined

export function initXcmJourneyService(c: ClickHouseClient): void {
  client = c
}

export interface XcmJourneySource {
  from: string               // raw source account (0x 32- or 20-byte hex), '' if none
  to: string                 // raw destination account (may be empty for remote-exec)
  // Each account in the encoding its own chain uses — base58 for Solana, hex for EVM,
  // SS58 for substrate. Preferred over re-encoding `from`/`to` here: it is the only way
  // an address on a chain we do not model reads correctly.
  fromFormatted: string
  toFormatted: string
  origin: string             // journey origin chain (<consensus>:<chainId>) — either end
                             // may differ from the hop our chain saw
                             // (e.g. Solana → Wormhole → Moonbeam → Hydration)
  destination: string        // journey destination chain
  originTx: string | null    // extrinsic hash on the origin chain
  destTx: string | null      // transaction on the destination chain, once it lands
  // How the journey travelled at each end: 'snowbridge', 'wh_ntt', 'wh_portal',
  // 'basejump', 'hyperbridge' or 'xcm'. A bridge shows up on the side it acts: inbound
  // on origin, outbound on destination.
  originProtocol: string
  destProtocol: string
}

// The bridges by the words a reader knows them by. A journey that merely crossed
// consensus systems by XCM is not "bridged" in this sense and gets no label. An unlisted
// protocol falls back to its raw name rather than being dropped.
const BRIDGE_LABELS: Record<string, string> = {
  snowbridge: 'Snowbridge',
  // Wormhole reaches Hydration two ways and a reader knows both as Wormhole: the
  // Portal token bridge (via Moonbeam, the old MRL route) and Native Token Transfers,
  // which burns and mints directly with no intermediary parachain.
  wh: 'Wormhole',
  wh_portal: 'Wormhole',
  wh_ntt: 'Wormhole',
  basejump: 'Basejump',
  hyperbridge: 'Hyperbridge',
}
export function bridgeLabel(originProtocol: string, destinationProtocol?: string): string | null {
  for (const p of [originProtocol, destinationProtocol]) {
    if (!p || p === 'xcm') continue
    return BRIDGE_LABELS[p] ?? p
  }
  return null
}

interface JourneyEndsRow {
  message_id: string
  from_hex: string; origin_chain: string; origin_tx: string; origin_protocol: string; from_formatted: string
  to_hex: string; dest_chain: string; dest_tx: string; dest_protocol: string; to_formatted: string
}

// A row is useful if EITHER end is known: an inbound lookup needs the origin, an
// outbound one the destination, and an outbound journey often has no source account.
function sourceOfEnds(row: JourneyEndsRow): XcmJourneySource | null {
  if (!row.origin_chain && !row.dest_chain) return null
  return {
    from: row.from_hex, to: row.to_hex,
    fromFormatted: row.from_formatted, toFormatted: row.to_formatted,
    origin: row.origin_chain, destination: row.dest_chain,
    originTx: row.origin_tx || null, destTx: row.dest_tx || null,
    originProtocol: row.origin_protocol, destProtocol: row.dest_protocol,
  }
}

async function fetchJourneyEnds(messageIds: readonly string[]): Promise<Map<string, XcmJourneySource>> {
  const out = new Map<string, XcmJourneySource>()
  if (!client || !messageIds.length) return out
  try {
    const res = await client.query({
      query: `SELECT message_id, from_hex, origin_chain, origin_tx, origin_protocol, from_formatted,
                     to_hex, dest_chain, dest_tx, dest_protocol, to_formatted
              FROM ${JOURNEY_ENDS_TABLE} FINAL WHERE message_id IN ({ids:Array(String)})`,
      query_params: { ids: [...messageIds] },
      format: 'JSONEachRow',
    })
    for (const row of await res.json<JourneyEndsRow>()) {
      const source = sourceOfEnds(row)
      if (source) out.set(row.message_id, source)
    }
  } catch (err) {
    console.error('[Explorer] XCM journey ends lookup failed:', err instanceof Error ? err.message : err)
  }
  return out
}

/** The far ends of the journeys behind these message ids; an unknown one is absent. */
export async function xcmJourneySourcesFor(messageIds: readonly string[]): Promise<Map<string, XcmJourneySource>> {
  const out = new Map<string, XcmJourneySource>()
  const ids = [...new Set(messageIds)]
  if (!ids.length) return out
  const own = await journeysFor(ids)
  const kept = await fetchJourneyEnds(ids.map(id => id.toLowerCase()).filter(id => !isWholeSource(sourceOfJourney(own.get(id)))))
  for (const id of ids) {
    const source = joinSources(sourceOfJourney(own.get(id.toLowerCase())), kept.get(id.toLowerCase()) ?? null)
    if (source) out.set(id, source)
  }
  return out
}

const isWholeSource = (s: XcmJourneySource | null): boolean => !!s && !!s.from && !!s.originTx
  // An AssetHub send can be the middle of a transfer that began on Ethereum or further
  // out, which the kept ends may say.
  && s.origin !== 'polkadot:1000'

/** Our own reading of a journey in the shape the rows are completed from. */
export function sourceOfJourney(j: Journey | undefined): XcmJourneySource | null {
  // A hop names the chain it had the message from, even when that chain's own send is unread.
  if (!j || (!j.sent && !j.origin)) return null
  const bridge = journeyBridge(j)
  const inbound = j.dest === HYDRATION
  const protocol = bridge === 'Snowbridge' ? 'snowbridge' : bridge === 'Wormhole' ? 'wh_ntt' : 'xcm'
  return {
    from: j.sender, to: j.recipient, fromFormatted: j.senderNative, toFormatted: '',
    origin: j.origin, destination: j.dest,
    originTx: j.sent?.txHash || null, destTx: j.received?.txHash || null,
    originProtocol: inbound ? protocol : 'xcm', destProtocol: inbound ? 'xcm' : protocol,
  }
}

/**
 * One source from both stores. Ours is what the origin chain itself said; the kept one
 * fills what it left open, and replaces an end only where it reaches past ours: a
 * transfer we saw leave AssetHub that is known to have begun on Solana.
 */
export function joinSources(own: XcmJourneySource | null, kept: XcmJourneySource | null): XcmJourneySource | null {
  if (!own || !kept) return own ?? kept
  const beyond = (mine: string, other: string): boolean => mine !== HYDRATION && mine.startsWith('polkadot:') && !!other && !other.startsWith('polkadot:')
  const start = beyond(own.origin, kept.origin) ? kept : own
  const end = beyond(own.destination, kept.destination) ? kept : own
  const fill = <K extends 'from' | 'fromFormatted' | 'originTx'>(key: K): XcmJourneySource[K] =>
    start[key] || (kept.origin === start.origin ? kept[key] : start[key])
  const fillEnd = <K extends 'to' | 'toFormatted' | 'destTx'>(key: K): XcmJourneySource[K] =>
    end[key] || (kept.destination === end.destination ? kept[key] : end[key])
  return {
    from: fill('from'), fromFormatted: fill('fromFormatted'), originTx: fill('originTx'), origin: start.origin, originProtocol: start.originProtocol,
    to: fillEnd('to'), toFormatted: fillEnd('toFormatted'), destTx: fillEnd('destTx'), destination: end.destination, destProtocol: end.destProtocol,
  }
}

/** One transfer is kept under each id its messages had on the way, all naming one far end. */
const sameEnd = (a: XcmJourneySource, b: XcmJourneySource): boolean =>
  a.destination === b.destination && a.to === b.to && a.destTx === b.destTx

/**
 * The kept journeys these transactions began, for outbound sends their message id could
 * not answer. One extrinsic can start several journeys, so a hash maps to a list, and the
 * caller keeps only an unambiguous single match.
 *
 * `origin_tx` is not the table's sort key, so this reads that one column across the whole
 * table: ask it only for what the lookup by message id left over.
 */
export async function xcmJourneysByOriginTx(txHashes: readonly string[]): Promise<Map<string, XcmJourneySource[]>> {
  const out = new Map<string, XcmJourneySource[]>()
  if (!client || !txHashes.length) return out
  try {
    const res = await client.query({
      query: `SELECT DISTINCT message_id FROM ${JOURNEY_ENDS_TABLE} WHERE lower(origin_tx) IN ({txs:Array(String)})`,
      query_params: { txs: [...new Set(txHashes.map(hash => hash.toLowerCase()))] },
      format: 'JSONEachRow',
    })
    const messageIds = (await res.json<{ message_id: string }>()).map(r => r.message_id)
    for (const source of (await fetchJourneyEnds(messageIds)).values()) {
      if (!source.originTx) continue
      const key = source.originTx.toLowerCase()
      const pooled = out.get(key)
      if (!pooled) out.set(key, [source])
      else if (!pooled.some(other => sameEnd(other, source))) pooled.push(source)
    }
  } catch (err) {
    console.error('[Explorer] XCM journey origin-tx lookup failed:', err instanceof Error ? err.message : err)
  }
  return out
}

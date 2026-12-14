// Minimal substrate JSON-RPC helpers shared by services that read chain state
// live (money market, LP positions, proxy/multisig). One full Hydration node
// serves both eth_* and state_* calls, so this is the same RPC_URL every other
// service in the stack reads.
export const SUBSTRATE_RPC_URL = process.env.RPC_URL?.trim() || 'https://hydration-rpc.neckwork.net'

// Nodes cap JSON-RPC batch size (node-full rejects >100 with -32010), so large
// reads are split into conservative chunks.
const MAX_BATCH = 80

const RPC_TIMEOUT_MS = 8_000

// One JSON-RPC call. Null covers every way the node can fail to answer — a
// non-200, a JSON-RPC error, a timeout, a transport fault — because every caller
// here degrades the same way: the affordance simply does not appear, rather than
// showing a value that is absent or wrong.
export async function rpc<T>(method: string, params: unknown[]): Promise<T | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), RPC_TIMEOUT_MS)
  try {
    const res = await fetch(SUBSTRATE_RPC_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
    if (!res.ok) return null
    const body = await res.json() as { result?: T; error?: unknown }
    return body.error != null ? null : (body.result ?? null)
  } catch { return null } finally { clearTimeout(timer) }
}

// Batched state_getStorage — chunked JSON-RPC batches, position-mapped results
// (null for missing storage or transport errors). `at` pins every key to one
// block hash, so a set of values read together describes a single chain state
// rather than several consecutive ones; omitted, the node answers at its head.
export async function substrateStorageBatch(keys: string[], at?: string | null): Promise<(string | null)[]> {
  return (await substrateStorageBatchResults(keys, at)).map(v => v ?? null)
}

// As substrateStorageBatch, but tells a failed read (undefined: the chunk's request
// failed, or the node answered that key with an error or not at all) from an
// absent value (null), for callers that must not take "unanswered" as "empty".
export async function substrateStorageBatchResults(keys: string[], at?: string | null): Promise<(string | null | undefined)[]> {
  if (!keys.length) return []
  const out: (string | null | undefined)[] = keys.map(() => undefined)
  for (let start = 0; start < keys.length; start += MAX_BATCH) {
    const chunk = keys.slice(start, start + MAX_BATCH)
    const body = chunk.map((k, i) => ({ jsonrpc: '2.0', id: i, method: 'state_getStorage', params: at ? [k, at] : [k] }))
    const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), 6000)
    try {
      const res = await fetch(SUBSTRATE_RPC_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: ctrl.signal, body: JSON.stringify(body) })
      if (!res.ok) continue
      const json = await res.json() as unknown
      for (const item of Array.isArray(json) ? json : []) {
        if (!item || typeof item !== 'object') continue
        const { id, result, error } = item as { id?: unknown; result?: unknown; error?: unknown }
        if (!Number.isInteger(id) || (id as number) < 0 || (id as number) >= chunk.length) continue
        if (error !== undefined || !('result' in item)) continue
        out[start + (id as number)] = typeof result === 'string' ? result : null
      }
    } catch { /* chunk stays unanswered */ } finally { clearTimeout(timer) }
  }
  return out
}

// As substrateStorageBatchResults, but each read names its own block: one key's
// history over a few blocks in one round trip. Needs an archive node for blocks
// below the pruning depth; a pruned block answers with an error, which reads as
// undefined like any other unanswered key.
export async function substrateStorageAtBlocks(reads: readonly { key: string; at: string }[]): Promise<(string | null | undefined)[]> {
  const out: (string | null | undefined)[] = reads.map(() => undefined)
  for (let start = 0; start < reads.length; start += MAX_BATCH) {
    const chunk = reads.slice(start, start + MAX_BATCH)
    const body = chunk.map((r, i) => ({ jsonrpc: '2.0', id: i, method: 'state_getStorage', params: [r.key, r.at] }))
    const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), 6000)
    try {
      const res = await fetch(SUBSTRATE_RPC_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: ctrl.signal, body: JSON.stringify(body) })
      if (!res.ok) continue
      const json = await res.json() as unknown
      for (const item of Array.isArray(json) ? json : []) {
        if (!item || typeof item !== 'object') continue
        const { id, result, error } = item as { id?: unknown; result?: unknown; error?: unknown }
        if (!Number.isInteger(id) || (id as number) < 0 || (id as number) >= chunk.length) continue
        if (error !== undefined || !('result' in item)) continue
        out[start + (id as number)] = typeof result === 'string' ? result : null
      }
    } catch { /* chunk stays unanswered */ } finally { clearTimeout(timer) }
  }
  return out
}

// One page of storage keys under `prefix` (state_getKeysPaged). null distinguishes
// a failed read from a genuinely empty page, which the paged enumeration below needs
// in order to tell "no more keys" from "the node stopped answering". `at` pins the
// page to one block hash, as for substrateStorageBatch.
export async function substrateKeysPaged(prefix: string, count: number, startKey: string | null, at?: string | null): Promise<string[] | null> {
  if (!Number.isSafeInteger(count) || count <= 0) return []
  const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), 6000)
  try {
    const params = at ? [prefix, count, startKey, at] : startKey ? [prefix, count, startKey] : [prefix, count]
    const res = await fetch(SUBSTRATE_RPC_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: ctrl.signal, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'state_getKeysPaged', params }) })
    if (!res.ok) return null
    const json = await res.json() as { result?: unknown }
    return Array.isArray(json.result) ? json.result.filter((key): key is string => typeof key === 'string') : null
  } catch { return null } finally { clearTimeout(timer) }
}

// Every key under `prefix` (paged enumeration, bounded; `at` pins every page to one
// block hash so the set is one chain state). Throws rather than
// returning a short list when the enumeration did not provably reach the end: a
// truncated key set is indistinguishable from a smaller map, and callers publish it
// as current state — a half-read Balances.Locks would report accounts as unlocked.
// Every caller already keeps its previous snapshot when a refresh throws. The page
// bound leaves headroom above the largest live map (Balances.Locks, ~18k keys) so
// growth raises the error rather than quietly cutting the tail off.
export async function substrateAllKeys(prefix: string, maxPages = 200, pageSize = 1000, at?: string | null): Promise<string[]> {
  const all: string[] = []
  const seen = new Set<string>()
  let startKey: string | null = null
  for (let page = 0; page < maxPages; page++) {
    const keys = await substrateKeysPaged(prefix, pageSize, startKey, at)
    if (keys == null) throw new Error(`state_getKeysPaged failed for ${prefix} at page ${page}`)
    if (!keys.length) return all
    for (const key of keys) {
      if (!seen.has(key)) {
        seen.add(key)
        all.push(key)
      }
    }
    if (keys.length < pageSize) return all
    const nextStartKey = keys[keys.length - 1]
    if (nextStartKey === startKey) return all
    startKey = nextStartKey
  }
  // Ran out of pages on a full page: there are more keys than this bound can read.
  throw new Error(`state_getKeysPaged exceeded ${maxPages} pages for ${prefix}; raise the page bound`)
}

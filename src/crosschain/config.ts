import { HYDRATION } from './types.js'

// Which chains this deployment reads. Every endpoint is optional: a chain without one is
// simply not followed, and what it alone could tell (an origin transaction, a head still
// being built) is missing from its journeys rather than guessed.
//
// CROSSCHAIN_RPC_URLS is a JSON object of chain → endpoint or list of endpoints, tried in
// order: {"polkadot:1000": ["https://…"], "ethereum:1": "https://…"}. Chains are named by
// their OCN urn suffix; polkadot:0 is the relay chain, whose channel queues stand in for
// every sibling that has no endpoint of its own.

export type RpcUrls = Map<string, string[]>

const CHAIN = /^(polkadot|ethereum):\d{1,10}$/

/** A malformed value names no chains; one malformed entry costs only itself. */
export function parseRpcUrls(raw: string | undefined, warn: (message: string) => void = () => {}): RpcUrls {
  const out: RpcUrls = new Map()
  if (!raw?.trim()) return out
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { warn('CROSSCHAIN_RPC_URLS is not valid JSON; no chain is followed'); return out }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { warn('CROSSCHAIN_RPC_URLS must be a JSON object'); return out }
  for (const [chain, value] of Object.entries(parsed)) {
    // Never the URL itself in a log line: it may carry a key.
    if (!CHAIN.test(chain)) { warn(`CROSSCHAIN_RPC_URLS: unknown chain name ${JSON.stringify(chain.slice(0, 40))}`); continue }
    const urls = (Array.isArray(value) ? value : [value]).filter((u): u is string => typeof u === 'string' && /^https?:\/\/\S+$/.test(u.trim())).map(u => u.trim())
    if (urls.length) out.set(chain, urls)
    else warn(`CROSSCHAIN_RPC_URLS: ${chain} has no usable http(s) endpoint`)
  }
  return out
}

export interface EvmChainSettings {
  /** Blocks one eth_getLogs may span on the chain's public endpoints. */
  range: number
  pollMs: number
  /** How far back a restart reads before leaving the gap to the backfill. */
  maxCatchUp: number
  minIntervalMs: number
}

const EVM: Readonly<Record<string, EvmChainSettings>> = {
  'ethereum:1': { range: 1_500, pollMs: 12_000, maxCatchUp: 14_400, minIntervalMs: 150 },
  'ethereum:8453': { range: 1_000, pollMs: 8_000, maxCatchUp: 86_400, minIntervalMs: 200 },
  'ethereum:999': { range: 50, pollMs: 25_000, maxCatchUp: 3_600, minIntervalMs: 700 },
  'ethereum:4663': { range: 5_000, pollMs: 15_000, maxCatchUp: 1_000_000, minIntervalMs: 500 },
  [HYDRATION]: { range: 500, pollMs: 6_000, maxCatchUp: 28_800, minIntervalMs: 0 },
}
export const evmSettings = (chain: string): EvmChainSettings => EVM[chain] ?? { range: 500, pollMs: 15_000, maxCatchUp: 10_000, minIntervalMs: 500 }

export const SUBSTRATE_POLL_MS = 5_000
/** Two days of 6-second blocks. */
export const SUBSTRATE_MAX_CATCH_UP = 28_800
export const SUBSTRATE_MIN_INTERVAL_MS = 80

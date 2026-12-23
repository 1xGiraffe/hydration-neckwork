// One immutable fact about one cross-chain journey; see clickhouse/schema/028_crosschain.sql.

export type Stage = 'sent' | 'forwarded' | 'signature' | 'vaa' | 'received'
export type Protocol = 'xcm' | 'snowbridge' | 'wormhole' | 'basejump'

export interface JourneyAsset { id: string; amount: string; decimals?: number }

export interface Observation {
  journeyId: string
  stage: Stage
  chain: string
  sub: string
  protocol: Protocol
  originChain: string
  destChain: string
  blockHeight: number
  blockHash: string
  blockTimeMs: number
  eventIndex: number
  txHash: string
  sender: string
  recipient: string
  assets: JourneyAsset[]
  ok: boolean
  detail: Record<string, unknown>
  finalized: boolean
  dropped: boolean
}

export const HYDRATION = 'polkadot:2034'
export const HYDRATION_PARA_ID = 2034

export function observation(o: Partial<Observation> & Pick<Observation, 'journeyId' | 'stage' | 'chain' | 'protocol' | 'blockTimeMs'>): Observation {
  return {
    sub: '', originChain: '', destChain: '', blockHeight: 0, blockHash: '', eventIndex: 0, txHash: '',
    sender: '', recipient: '', assets: [], ok: true, detail: {}, finalized: false, dropped: false, ...o,
  }
}

/** The replacement key of one fact, as the table's ORDER BY states it. */
export const factKey = (o: Observation): string => `${o.journeyId}|${o.stage}|${o.chain}|${o.sub}`

// A finalized reading outranks every unfinalized one whatever the clocks say: the rank
// sits above any millisecond timestamp (2^43 ms is the year 2248).
const FINALIZED_RANK = 2 ** 43

export const observationVersion = (finalized: boolean, observedAtMs: number): number =>
  (finalized ? FINALIZED_RANK : 0) + observedAtMs

// Wormhole numbers chains itself; journeys name every chain <consensus>:<chain id>.
const WORMHOLE_CHAINS: Readonly<Record<number, string>> = {
  1: 'solana:101', 2: 'ethereum:1', 6: 'ethereum:43114', 15: 'near:397', 21: 'sui:0x35834a8a',
  30: 'ethereum:8453', 47: 'ethereum:999', 72: 'ethereum:4663', 73: HYDRATION,
}
export const HYDRATION_WORMHOLE_ID = 73
export const wormholeChain = (id: number): string => WORMHOLE_CHAINS[id] ?? `wormhole:${id}`
export function wormholeIdOf(chain: string): number | null {
  for (const [id, name] of Object.entries(WORMHOLE_CHAINS)) if (name === chain) return Number(id)
  return null
}

import { decodeNttPayload, nttSentFields } from './evm.js'
import type { Transceivers } from './transceivers.js'
import { HYDRATION_WORMHOLE_ID, observation, wormholeChain, wormholeIdOf, type Observation } from './types.js'

// Wormholescan as a reader: the guardians' signatures as they are gossiped, the signed
// VAA once there is one, and the transfers of chains this deployment has no endpoint for
// (Solana, Sui, NEAR). Its answers are parsed as untrusted input.

export interface Guardian { setIndex: number; index: number; address: string; name: string }

interface Operation {
  id?: unknown; emitterChain?: unknown; sequence?: unknown
  vaa?: { raw?: unknown; guardianSetIndex?: unknown }
  sourceChain?: { timestamp?: unknown; from?: unknown; status?: unknown; transaction?: { txHash?: unknown } }
  targetChain?: { timestamp?: unknown; status?: unknown; transaction?: { txHash?: unknown } }
}

const NATIVE_ACCOUNT = /^[\w.:-]{1,128}$/
const EVM_ACCOUNT = /^0x[0-9a-f]{40}$/i
const VAA_ID = /^\d{1,5}\/[0-9a-f]{64}\/\d{1,20}$/
const str = (v: unknown): string => typeof v === 'string' ? v : ''
const time = (v: unknown): number => { const t = Date.parse(str(v)); return Number.isFinite(t) ? t : 0 }

export interface SignedVaa { guardianSet: number; signers: number[]; payload: string; emitterChain: number; emitter: string; sequence: string; timestampMs: number }

/** A signed VAA's header and body; the signatures are listed by guardian index. */
export function parseSignedVaa(base64: string): SignedVaa | null {
  const b = Buffer.from(base64, 'base64')
  if (b.length < 6 || b[0] !== 1) return null
  const count = b[5]
  const body = 6 + count * 66
  if (b.length < body + 51) return null
  return {
    guardianSet: b.readUInt32BE(1),
    signers: Array.from({ length: count }, (_, i) => b[6 + i * 66]),
    timestampMs: b.readUInt32BE(body) * 1000,
    emitterChain: b.readUInt16BE(body + 8),
    emitter: b.subarray(body + 10, body + 42).toString('hex'),
    sequence: b.readBigUInt64BE(body + 42).toString(),
    payload: b.subarray(body + 51).toString('hex'),
  }
}

export const vaaFact = (journeyId: string, vaa: SignedVaa, chain: string, atMs: number): Observation => observation({
  journeyId, stage: 'vaa', chain, protocol: 'wormhole', blockTimeMs: atMs,
  detail: { guardianSet: vaa.guardianSet, signers: vaa.signers }, finalized: true,
})

// A source's own time is taken only near the one the guardians signed.
const NEAR_MS = 86_400_000

/** Everything one operation states about a transfer to or from Hydration. */
export function operationFacts(raw: unknown, transceivers: Pick<Transceivers, 'has'>): Observation[] {
  const op = raw as Operation
  const id = str(op.id).toLowerCase()
  const vaa = parseSignedVaa(str(op.vaa?.raw))
  if (!VAA_ID.test(id) || !vaa || id !== `${vaa.emitterChain}/${vaa.emitter}/${vaa.sequence}` || !transceivers.has(vaa.emitterChain, vaa.emitter)) return []
  const ntt = decodeNttPayload(vaa.payload)
  if (!ntt || (vaa.emitterChain !== HYDRATION_WORMHOLE_ID && ntt.toChain !== HYDRATION_WORMHOLE_ID)) return []
  const chain = wormholeChain(vaa.emitterChain)
  const from = str(op.sourceChain?.from)
  const fields = nttSentFields(ntt, vaa.emitterChain, EVM_ACCOUNT.test(from) ? from.toLowerCase() : '')
  const stated = time(op.sourceChain?.timestamp)
  const sentAt = Math.abs(stated - vaa.timestampMs) < NEAR_MS ? stated : vaa.timestampMs
  const out = [
    observation({
      ...fields, journeyId: id, stage: 'sent', chain, sub: 'wormholescan', blockTimeMs: sentAt,
      txHash: txHash(op.sourceChain?.transaction?.txHash, vaa.emitterChain),
      // Wormholescan names the source account in its chain's own notation (a base58 Solana
      // address), which the 32-byte payload field cannot be turned back into for every chain.
      detail: { ...fields.detail, ...(NATIVE_ACCOUNT.test(from) ? { senderNative: from } : {}) },
      finalized: true,
    }),
    vaaFact(id, vaa, chain, vaa.timestampMs),
  ]
  const target = op.targetChain
  const delivered = txHash(target?.transaction?.txHash, ntt.toChain)
  // Hydration's own receipt is read from Hydration.
  if (delivered && str(target?.status) === 'completed' && ntt.toChain !== HYDRATION_WORMHOLE_ID) {
    out.push(observation({
      journeyId: id, stage: 'received', chain: wormholeChain(ntt.toChain), sub: 'wormholescan', protocol: 'wormhole',
      originChain: chain, destChain: fields.destChain, blockTimeMs: time(target?.timestamp) || sentAt, txHash: delivered, finalized: true,
    }))
  }
  return out
}

/** One signed message listed by its emitter, as the operation it would be. */
export function messageFacts(raw: unknown, transceivers: Pick<Transceivers, 'has'>): Observation[] {
  const m = raw as { id?: unknown; vaa?: unknown; timestamp?: unknown; txHash?: unknown }
  return operationFacts({ id: m.id, vaa: { raw: m.vaa }, sourceChain: { timestamp: m.timestamp, transaction: { txHash: m.txHash } } }, transceivers)
}

/**
 * Chains whose transfers Wormholescan does not list by destination, because it does not
 * read what their messages carry. Their transceivers are asked for by name instead.
 */
export const LISTED_BY_EMITTER: readonly number[] = [15]

// EVM hashes are hex and arrive with or without 0x; Solana, Sui and NEAR ids are base58
// and case-sensitive. Anything else is not a transaction id.
function txHash(v: unknown, wormholeChainId: number): string {
  const s = str(v)
  const bare = s.replace(/^0x/, '')
  if (/^[0-9a-fA-F]{64}$/.test(bare) && ![1, 15, 21].includes(wormholeChainId)) return '0x' + bare.toLowerCase()
  return /^[1-9A-HJ-NP-Za-km-z]{32,90}$/.test(s) ? s : ''
}

export const GUARDIANS = 19

export function signatureFacts(journeyId: string, raw: unknown, sentAtMs: number): Observation[] {
  if (!Array.isArray(raw)) return []
  const chain = wormholeChain(Number(journeyId.split('/')[0]))
  const signed = new Set<string>()
  return raw.flatMap(o => {
    const guardian = str((o as { guardianAddr?: unknown }).guardianAddr).toLowerCase()
    if (!/^0x[0-9a-f]{40}$/.test(guardian) || signed.has(guardian) || signed.size === GUARDIANS) return []
    signed.add(guardian)
    return [observation({
      journeyId, stage: 'signature', chain, sub: guardian, protocol: 'wormhole',
      blockTimeMs: time((o as { indexedAt?: unknown }).indexedAt) || time((o as { updatedAt?: unknown }).updatedAt) || sentAtMs,
      finalized: true,
    })]
  })
}

export class Wormholescan {
  private readonly base: string
  private readonly fetchImpl: typeof fetch
  constructor(base: string, fetchImpl: typeof fetch = fetch) { this.base = base.replace(/\/+$/, ''); this.fetchImpl = fetchImpl }

  private async get(path: string): Promise<unknown> {
    const res = await this.fetchImpl(`${this.base}${path}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) })
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`wormholescan HTTP ${res.status}`)
    return res.json()
  }

  async operations(query: string): Promise<unknown[]> {
    const body = await this.get(`/api/v1/operations?${query}`) as { operations?: unknown } | null
    return Array.isArray(body?.operations) ? body.operations : []
  }

  async messagesOf(chain: number, emitter: string, page: number, pageSize: number): Promise<unknown[]> {
    const body = await this.get(`/api/v1/vaas/${chain}/${emitter}?page=${page}&pageSize=${pageSize}`) as { data?: unknown } | null
    return Array.isArray(body?.data) ? body.data : []
  }

  async signatures(journeyId: string, sentAtMs: number): Promise<Observation[]> {
    return signatureFacts(journeyId, await this.get(`/api/v1/observations/${journeyId}?pageSize=50`), sentAtMs)
  }

  async vaa(journeyId: string): Promise<Observation | null> {
    const body = await this.get(`/api/v1/vaas/${journeyId}`) as { data?: { vaa?: unknown; timestamp?: unknown } | { vaa?: unknown }[] } | null
    const data = Array.isArray(body?.data) ? body.data[0] : body?.data
    const vaa = parseSignedVaa(str(data?.vaa))
    if (!vaa || journeyId !== `${vaa.emitterChain}/${vaa.emitter}/${vaa.sequence}`) return null
    return vaaFact(journeyId, vaa, wormholeChain(vaa.emitterChain), vaa.timestampMs)
  }

  async guardians(): Promise<Guardian[]> {
    const [set, beats] = await Promise.all([this.get('/v1/guardianset/current'), this.get('/v1/heartbeats')])
    const guardianSet = (set as { guardianSet?: { index?: unknown; addresses?: unknown } } | null)?.guardianSet
    if (!Array.isArray(guardianSet?.addresses)) return []
    const names = new Map<string, string>()
    for (const e of ((beats as { entries?: unknown } | null)?.entries ?? []) as { verifiedGuardianAddr?: unknown; rawHeartbeat?: { nodeName?: unknown } }[]) {
      names.set(str(e.verifiedGuardianAddr).toLowerCase(), str(e.rawHeartbeat?.nodeName).slice(0, 60))
    }
    return (guardianSet.addresses as unknown[]).map((a, index) => {
      const address = str(a).toLowerCase()
      return { setIndex: Number(guardianSet.index), index, address, name: names.get(address) ?? '' }
    })
  }
}

export const isWormholeChain = (chain: string): boolean => wormholeIdOf(chain) != null

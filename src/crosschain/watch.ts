import type { ClickHouseClient } from '../db/client.js'
import { JourneyBook, type OpenJourney } from './book.js'
import { evmSettings, SUBSTRATE_MAX_CATCH_UP, SUBSTRATE_MIN_INTERVAL_MS, SUBSTRATE_POLL_MS, type RpcUrls } from './config.js'
import { EvmFollower, fromBridgeLocation, type SnowbridgeResolver } from './followEvm.js'
import { RelayFollower, SubstrateFollower, type FollowerContext, type FollowerStatus } from './followSubstrate.js'
import { ChainHistory } from './history.js'
import { RpcPool, RpcUnavailable } from './rpc.js'
import { CrosschainStore } from './store.js'
import { decodeVersionedXcm, SubstrateRuntimes } from './substrate.js'
import { Transceivers } from './transceivers.js'
import { HYDRATION, type Observation } from './types.js'
import { GUARDIANS, LISTED_BY_EMITTER, messageFacts, operationFacts, Wormholescan } from './wormholescan.js'

// The cross-chain watcher: one loop per chain, each failing on its own. A chain whose
// endpoints are down stops telling its part; every other journey goes on.

export interface WatchOptions {
  client: ClickHouseClient
  urls: RpcUrls
  hydrationUrl: string
  wormholescanUrl: string
  log?: (message: string) => void
  signal?: AbortSignal
}

const isSubstrate = (chain: string): boolean => chain.startsWith('polkadot:') && chain !== 'polkadot:0'

export function createPools(urls: RpcUrls, hydrationUrl: string, paceMs = 0): Map<string, RpcPool> {
  const pools = new Map<string, RpcPool>()
  for (const [chain, list] of urls) {
    const spacing = chain.startsWith('polkadot:') ? SUBSTRATE_MIN_INTERVAL_MS : evmSettings(chain).minIntervalMs
    pools.set(chain, new RpcPool(list, { minIntervalMs: Math.max(spacing, paceMs) }))
  }
  pools.set(HYDRATION, new RpcPool(urls.get(HYDRATION) ?? [hydrationUrl]))
  return pools
}

/** Decoding what the Ethereum side only names: programs with AssetHub's types, tokens with BridgeHub's registry. */
export function snowbridgeResolver(pools: ReadonlyMap<string, RpcPool>): SnowbridgeResolver | null {
  const assetHub = pools.get('polkadot:1000')
  if (!assetHub) return null
  const assetHubRuntimes = new SubstrateRuntimes(assetHub)
  const bridgeHub = pools.get('polkadot:1002')
  const bridgeHubRuntimes = bridgeHub ? new SubstrateRuntimes(bridgeHub) : null
  const tokens = new Map<string, string | null>()
  return {
    async decodeAssetHubXcm(bytes) {
      const runtime = await assetHubRuntimes.at(await assetHub.call<string>('chain_getFinalizedHead'))
      try { return decodeVersionedXcm(runtime, bytes) } catch { return null }
    },
    async foreignToken(tokenId) {
      if (tokens.has(tokenId) || !bridgeHub || !bridgeHubRuntimes) return tokens.get(tokenId) ?? null
      const hash = await bridgeHub.call<string>('chain_getFinalizedHead')
      const runtime = await bridgeHubRuntimes.at(hash)
      const item = 'EthereumSystem.ForeignToNativeId'
      const raw = await bridgeHub.call<string | null>('state_getStorage', [runtime.encodeStorageKey(item, tokenId), hash])
      const location = raw ? fromBridgeLocation(runtime.decodeStorageValue(item, raw)) : null
      tokens.set(tokenId, location)
      return location
    },
  }
}

export async function watch(options: WatchOptions): Promise<void> {
  const log = options.log ?? (m => console.log(`[crosschain] ${m}`))
  const stopped = (): boolean => options.signal?.aborted ?? false
  const now = Date.now
  const store = new CrosschainStore(options.client, now, log)
  const book = new JourneyBook()
  const [recent, cursors, peers] = await Promise.all([store.recentJourneys(8), store.cursors(), store.knownTransceivers()])
  const transceivers = new Transceivers(peers)
  book.note(recent)
  book.prune(now())
  log(`resuming with ${book.journeys().length} recent journeys`)

  const pools = createPools(options.urls, options.hydrationUrl)
  const ctx: FollowerContext = { book, now, log, stopped, emit: store.add }
  const errors = new Map<string, string>()
  const statuses = new Map<string, () => FollowerStatus>()
  const loops: Promise<void>[] = []

  const pause = (ms: number): Promise<void> => new Promise(resolve => {
    const done = (): void => { clearTimeout(timer); options.signal?.removeEventListener('abort', done); resolve() }
    const timer = setTimeout(done, ms)
    options.signal?.addEventListener('abort', done, { once: true })
  })
  const loop = (name: string, everyMs: number, tick: () => Promise<void>): void => {
    loops.push((async () => {
      let failures = 0
      while (!stopped()) {
        const started = now()
        try {
          await tick()
          if (failures >= 5) log(`${name}: recovered`)
          failures = 0
          errors.delete(name)
        } catch (error) {
          failures++
          const message = error instanceof Error ? error.message : String(error)
          errors.set(name, message)
          // Said once per outage, not once per tick.
          if (failures === 5) log(`${name}: failing: ${message}`)
        }
        await pause(Math.max(1_000, everyMs * Math.min(8, 2 ** Math.max(0, failures - 1)) - (now() - started)))
      }
    })())
  }

  for (const [chain, rpc] of pools) {
    if (isSubstrate(chain) && chain !== 'polkadot:1002') {
      const follower = new SubstrateFollower({ chain, rpc, ctx, cursor: cursors.get(chain) ?? 0, maxCatchUp: SUBSTRATE_MAX_CATCH_UP })
      statuses.set(chain, () => follower.status)
      loop(chain, SUBSTRATE_POLL_MS, () => follower.tick())
    }
    if (chain === 'polkadot:0') {
      const relay = new RelayFollower({ rpc, ctx, cursor: cursors.get(chain) ?? 0, maxCatchUp: SUBSTRATE_MAX_CATCH_UP })
      statuses.set(chain, () => relay.status)
      loop(chain, SUBSTRATE_POLL_MS, () => relay.tick())
    }
    if (chain.startsWith('ethereum:') || chain === HYDRATION) {
      const settings = evmSettings(chain)
      const evm = new EvmFollower({
        chain, rpc, ctx, cursor: cursors.get(chain === HYDRATION ? `${HYDRATION}:evm` : chain) ?? 0,
        range: settings.range, maxCatchUp: settings.maxCatchUp, transceivers,
        snowbridge: chain === 'ethereum:1' ? snowbridgeResolver(pools) : null,
      })
      statuses.set(evm.readerName, () => evm.status)
      loop(evm.readerName, settings.pollMs, () => evm.tick())
    }
  }

  if (options.wormholescanUrl) {
    const scan = new Wormholescan(options.wormholescanUrl)
    const guardians = new GuardianWatch(scan, book, now)
    const status = { reader: 'wormholescan', height: 0, head: 0, headTimeMs: 0 }
    statuses.set('wormholescan', () => status)
    let turn = 0
    const operations = async (side: string): Promise<Observation[]> => (await scan.operations(`${side}=73&pageSize=50`)).flatMap(o => operationFacts(o, transceivers))
    // One listing a tick: to Hydration, from it, and each emitter those two leave out.
    const listings = (): (() => Promise<Observation[]>)[] => [
      () => operations('targetChain'),
      () => operations('sourceChain'),
      ...LISTED_BY_EMITTER.flatMap(chain => transceivers.on(chain).map(emitter =>
        async () => (await scan.messagesOf(chain, emitter, 0, 20)).flatMap(m => messageFacts(m, transceivers)))),
    ]
    loop('wormholescan', 15_000, async () => {
      const each = listings()
      const facts = await each[turn++ % each.length]()
      book.note(facts)
      store.add(facts)
      const signed = await guardians.tick()
      store.add(signed)
      status.headTimeMs = now()
    })
    loop('guardians', 6 * 3_600_000, async () => store.saveGuardians(await scan.guardians()))
  }

  const missed = new MissedReceipts(pools, book, now)
  loop('receipts', 60_000, async () => {
    const facts = await missed.tick()
    book.note(facts)
    store.add(facts)
  })
  loop('store', 1_000, () => store.flush())
  loop('transceivers', 10 * 60_000, async () => transceivers.update(await store.knownTransceivers()))
  loop('cursors', 15_000, async () => {
    book.prune(now())
    // A reader that has not answered since the start says nothing new: its last run's row stands.
    const read = [...statuses].map(([name, status]) => ({ ...status(), error: errors.get(name) ?? '' })).filter(s => s.headTimeMs > 0)
    // A cursor says its blocks are done and a restart never reads them again, so their facts go first.
    await store.flush()
    await store.saveCursors(read)
  })
  log(`following ${[...statuses.keys()].join(', ')}`)
  await Promise.all(loops)
  await store.flush()
}

/** All guardians that will sign usually have within minutes of quorum; after this the list is final. */
const LATE_SIGNERS_MS = 15 * 60_000

/** Polls the guardians' signatures of every Wormhole message still being attested. */
export class GuardianWatch {
  private readonly state = new Map<string, { signers: number; attestedAtMs: number; nextAtMs: number }>()
  private readonly scan: Pick<Wormholescan, 'signatures' | 'vaa'>
  private readonly book: JourneyBook
  private readonly now: () => number
  constructor(scan: Pick<Wormholescan, 'signatures' | 'vaa'>, book: JourneyBook, now: () => number) { this.scan = scan; this.book = book; this.now = now }

  async tick(): Promise<Observation[]> {
    const out: Observation[] = []
    const at = this.now()
    const due = this.book.journeys()
      .filter(j => (j.protocol === 'wormhole' || j.protocol === 'basejump') && at - j.sentAtMs < 86_400_000)
      .filter(j => {
        const s = this.state.get(j.journeyId)
        return !s || (s.nextAtMs <= at && !(s.attestedAtMs && (s.signers >= GUARDIANS || at - s.attestedAtMs > LATE_SIGNERS_MS)))
      })
      .sort((a, b) => b.sentAtMs - a.sentAtMs)
      .slice(0, 8)
    for (const j of due) {
      const s = this.state.get(j.journeyId) ?? { signers: 0, attestedAtMs: 0, nextAtMs: 0 }
      const signatures = await this.scan.signatures(j.journeyId, j.sentAtMs)
      out.push(...signatures)
      s.signers = signatures.length
      if (!s.attestedAtMs) {
        const vaa = await this.scan.vaa(j.journeyId)
        if (vaa) { out.push(vaa); s.attestedAtMs = at }
      }
      // Guardians wait for the source chain's finality, so an unsigned message is asked about
      // less often the longer it has been waiting for it.
      s.nextAtMs = at + (s.signers ? 15_000 : Math.min(60_000, 15_000 + (at - j.sentAtMs) / 10))
      this.state.set(j.journeyId, s)
    }
    for (const [id, s] of this.state) if (at - s.nextAtMs > 86_400_000) this.state.delete(id)
    return out
  }
}

/** Looks once more, then once later, for receipts the live readers did not see pass. */
export class MissedReceipts {
  private readonly tried = new Map<string, number>()
  private readonly histories = new Map<string, ChainHistory>()
  private readonly pools: ReadonlyMap<string, RpcPool>
  private readonly book: JourneyBook
  private readonly now: () => number
  constructor(pools: ReadonlyMap<string, RpcPool>, book: JourneyBook, now: () => number) { this.pools = pools; this.book = book; this.now = now }

  async tick(): Promise<Observation[]> {
    const at = this.now()
    const byChain = new Map<string, OpenJourney[]>()
    for (const j of this.book.journeys()) {
      if (j.protocol !== 'xcm') continue
      for (const chain of new Set([j.destChain, ...(j.via ? [j.via] : [])])) {
        if (j.receivedOn.has(chain) || !isSubstrate(chain) || !this.pools.has(chain)) continue
        const key = `${j.journeyId}|${chain}`
        const attempts = this.tried.get(key) ?? 0
        if (attempts >= 2 || at - j.sentAtMs < (attempts ? 30 : 4) * 60_000) continue
        byChain.set(chain, [...(byChain.get(chain) ?? []), j])
      }
    }
    const out: Observation[] = []
    for (const [chain, journeys] of byChain) {
      const history = this.histories.get(chain) ?? new ChainHistory(chain, this.pools.get(chain)!)
      this.histories.set(chain, history)
      // The longest waiting first; the rest have their turn a minute later.
      for (const j of journeys.sort((a, b) => a.sentAtMs - b.sentAtMs).slice(0, 20)) {
        try {
          const names = new Map([...this.book.awaitedOn(chain)].filter(([, id]) => id === j.journeyId))
          out.push(...await history.receipts(names, [{ fromMs: j.sentAtMs - 12_000, toMs: Math.min(at, j.sentAtMs + 10 * 60_000) }]))
        } catch (error) {
          // Not looked at, so not an attempt: a chain that does not answer waits for the next round.
          if (error instanceof RpcUnavailable) break
        }
        const key = `${j.journeyId}|${chain}`
        this.tried.set(key, (this.tried.get(key) ?? 0) + 1)
      }
    }
    if (this.tried.size > 5_000) this.tried.clear()
    return out
  }
}

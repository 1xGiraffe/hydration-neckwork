import { randomUUID } from 'node:crypto'
import type { ClickHouseClient } from '../db/client.ts'
import { cached } from './cache.ts'
import { contractByH160, proxyOf } from './contractRegistryService.ts'
import { fetchDeployedBytecode, resolveCreationTransaction, verifyStandardJson, type CreationTransaction, type MatchType } from './verifierClient.ts'
import { createSerialQueue } from './verifierQueue.ts'
import { nameRank } from './searchNames.ts'
import { chDateTime as toClickHouseDateTime } from './clickhouseTime.ts'

// Contract verification: owns the job lifecycle and the three ClickHouse tables
// in `005_contracts.sql`, plus the in-memory verified-contract map that feeds
// registry display (directory chip, AddressDetail.verification, search) without
// a per-request query.
//
// Sourcify's model is a job ticket: submit returns an id immediately and the
// client polls. We honour that rather than compiling inside the request, because
// a large project can take longer than a client is willing to hold a connection.

let client: ClickHouseClient

export function initContractVerificationService(c: ClickHouseClient) {
  client = c
}

// One chain forever; the Sourcify path chainId is deliberately not validated
// against this (an unconfigured forge sends 1), it is only ever echoed back.
export const CHAIN_ID = process.env.EVM_CHAIN_ID?.trim() || '222222'

// Sourcify V2's match vocabulary. `exact_match` is a metadata-exact match,
// `match` is a match with differing metadata (what Blockscout calls PARTIAL),
// and `null` means not verified at all.
export type MatchLevel = 'exact_match' | 'match' | null

export function toMatchLevel(matchType: MatchType | '' | undefined): MatchLevel {
  if (matchType === 'FULL') return 'exact_match'
  if (matchType === 'PARTIAL') return 'match'
  return null
}

// Sourcify's overall `match`: the better of the runtime and creation matches.
// A contract only counts as verified here once its RUNTIME code matched (that is
// the code the explorer attributes the sources to), so the overall level is
// null without one, and a creation match can only raise it.
export function overallMatchLevel(runtime: MatchType | '' | undefined, creation: MatchType | '' | undefined): MatchLevel {
  const r = toMatchLevel(runtime)
  if (!r) return null
  return r === 'exact_match' || toMatchLevel(creation) === 'exact_match' ? 'exact_match' : 'match'
}

function verifiedLevel(contract: VerifiedContract): MatchLevel {
  return overallMatchLevel(contract.matchType, contract.creationMatchType)
}

function parseMatchType(raw: string | undefined): MatchType | '' {
  return raw === 'FULL' ? 'FULL' : raw === 'PARTIAL' ? 'PARTIAL' : ''
}

export type JobState = {
  verificationId: string
  address: string
  chainId: string
  status: 'pending' | 'verified' | 'failed'
  // The runtime (deployed bytecode) match; `creationMatchType` is the creation
  // transaction's, '' when no creation transaction was submitted, its init code
  // could not be read, or it did not match.
  matchType: MatchType | ''
  creationMatchType: MatchType | ''
  creationTxHash: string
  contractIdentifier: string
  compilerVersion: string
  errorCode: string
  errorMessage: string
  // Cached at submit time so the read paths never call eth_getCode. Carried on
  // every write: `contract_verifications` is a ReplacingMergeTree keyed by
  // verification_id, so a later row that omitted this column would win and
  // silently blank it.
  deployedBytecode: string
  submittedAt: Date
  completedAt: Date | null
}

// In-process view of jobs. Every transition is also written to ClickHouse, so a
// poll that arrives after a redeploy still resolves (see `getJob`) instead of
// telling the client its verification vanished.
const jobs = new Map<string, JobState>()

export function normalizeAddressParam(address: string): string {
  return address.trim().toLowerCase()
}

export function isH160(address: string): boolean {
  return /^0x[0-9a-f]{40}$/.test(address)
}

// --- verified-contract map ------------------------------------------------
//
// One bounded load (a few hundred rows) into memory, refreshed after every
// successful verification and on a slow timer (external writers: the ad-hoc
// Blockscout seed). Feeds the directory `verified` chip, the AddressDetail
// `verification` card, verified-name search, and the Sourcify probe.

export interface VerifiedContractInfo {
  address: string
  name: string
  compilerVersion: string
  matchType: MatchType | ''
  creationMatchType: MatchType | ''
  source: string          // 'verified' | 'import:blockscout' | 'manual'
  verifiedAt: string
  abiPresent: boolean
  sourceFileCount: number
  codeHash: string        // registry code hash at verification time
  inheritedFrom?: InheritedVerification
}
// A contract nobody submitted a source for, whose code is a verified contract's all the
// same — a statement about bytes, never about who deployed it or what it is called:
//  - `clone`: an EIP-1167 minimal proxy. Its code is the standard's fixed forwarder and
//    one address, which it can never change, so what it runs is that contract's source;
//  - `same-code`: its runtime code hashes to the code of a contract verified here.
export interface InheritedVerification { address: string; kind: 'clone' | 'same-code' }

let verifiedByAddress = new Map<string, VerifiedContractInfo>()
let verifiedByCode = new Map<string, VerifiedContractInfo>()

// One verified contract per code hash, for the contracts sharing its code: a full match
// before a partial one, then the first verified, so the answer never depends on row order.
// Only sources compiled and compared here count; an imported ABI proves no bytecode.
export function verifiedCodeIndex(infos: Iterable<VerifiedContractInfo>): Map<string, VerifiedContractInfo> {
  const rank = (i: VerifiedContractInfo) => `${i.matchType === 'FULL' ? 0 : 1}:${i.verifiedAt}:${i.address}`
  const out = new Map<string, VerifiedContractInfo>()
  for (const info of infos) {
    if (info.source !== 'verified' || !info.codeHash) continue
    const held = out.get(info.codeHash)
    if (!held || rank(info) < rank(held)) out.set(info.codeHash, info)
  }
  return out
}

async function loadVerifiedUncached(): Promise<void> {
  const [abiRows, countRows] = await Promise.all([
    client
      .query({
        query: `
          SELECT address, contract_name, compiler_version, match_type, creation_match_type, source, code_hash,
                 toString(updated_at) AS verified_at, abi_json != '' AS abi_present
          FROM price_data.contract_abis FINAL
          WHERE deleted = 0`,
        format: 'JSONEachRow',
      })
      .then(r => r.json<{ address: string; contract_name: string; compiler_version: string; match_type: string; creation_match_type: string; source: string; code_hash: string; verified_at: string; abi_present: number }>()),
    client
      .query({
        query: `
          SELECT address, toUInt32(count()) AS c
          FROM price_data.contract_sources FINAL
          WHERE deleted = 0
          GROUP BY address`,
        format: 'JSONEachRow',
      })
      .then(r => r.json<{ address: string; c: number }>()),
  ])
  const counts = new Map(countRows.map(r => [r.address.toLowerCase(), Number(r.c) || 0]))
  const next = new Map<string, VerifiedContractInfo>()
  for (const row of abiRows) {
    const address = row.address.toLowerCase()
    next.set(address, {
      address,
      name: row.contract_name,
      compilerVersion: row.compiler_version,
      matchType: parseMatchType(row.match_type),
      creationMatchType: parseMatchType(row.creation_match_type),
      source: row.source,
      verifiedAt: row.verified_at,
      abiPresent: !!Number(row.abi_present),
      sourceFileCount: counts.get(address) ?? 0,
      codeHash: row.code_hash,
    })
  }
  verifiedByAddress = next
  verifiedByCode = verifiedCodeIndex(next.values())
}

let loadInflight: Promise<void> | null = null
export function loadVerifiedContracts(): Promise<void> {
  if (loadInflight) return loadInflight
  const request = loadVerifiedUncached().finally(() => {
    if (loadInflight === request) loadInflight = null
  })
  loadInflight = request
  return request
}

let refreshTimer: ReturnType<typeof setInterval> | null = null
export function startVerifiedContractsRefresh(intervalMs = 10 * 60_000): void {
  if (refreshTimer) return
  refreshTimer = setInterval(() => { void loadVerifiedContracts().catch(() => {}) }, intervalMs)
  refreshTimer.unref()
}
export function stopVerifiedContractsRefresh(): void {
  if (!refreshTimer) return
  clearInterval(refreshTimer)
  refreshTimer = null
}

/** A contract's verification: its own, else the one its code inherits (InheritedVerification). */
export function verifiedContractInfo(address: string): VerifiedContractInfo | null {
  const addr = address.toLowerCase()
  return verifiedByAddress.get(addr) ?? inheritedVerification(addr)
}
function inheritedVerification(addr: string): VerifiedContractInfo | null {
  const entry = contractByH160(addr)
  if (!entry) return null
  const from = (info: VerifiedContractInfo, address: string, kind: InheritedVerification['kind']): VerifiedContractInfo =>
    // The creation was never compared, and the hash is this contract's own.
    ({ ...info, address: addr, creationMatchType: '', codeHash: entry.codeHash, inheritedFrom: { address, kind } })
  const same = verifiedByCode.get(entry.codeHash)
  if (same) return from(same, same.address, 'same-code')
  const proxy = proxyOf(addr)
  if (proxy?.kind !== 'eip1167' || !proxy.implementation) return null
  // The implementation's current code must be the code its source was verified for.
  const code = contractByH160(proxy.implementation)?.codeHash
  const target = verifiedByAddress.get(proxy.implementation)
  const running = target && target.source === 'verified' && target.codeHash === code ? target : code ? verifiedByCode.get(code) : undefined
  return running ? from(running, proxy.implementation, 'clone') : null
}
/** Where a contract's verified artifacts are filed: its own address, or the one it inherits them from. */
const artifactAddress = (info: VerifiedContractInfo): string => {
  if (!info.inheritedFrom) return info.address
  const { address } = info.inheritedFrom
  return verifiedByAddress.has(address) ? address : verifiedByCode.get(contractByH160(address)?.codeHash ?? '')?.address ?? address
}
/** The contracts verified in their own name. */
export function allVerifiedContracts(): Map<string, VerifiedContractInfo> {
  return verifiedByAddress
}

// --- display shapes ---------------------------------------------------------

// AddressDetail/directory `verification` object (§5.2). An unverified contract
// gets an explicit status rather than a null, so the UI can label the state
// without inferring it from absence.
export interface VerificationDisplay {
  status: 'verified' | 'unverified'
  name?: string
  compilerVersion?: string
  matchType?: string
  source?: string
  verifiedAt?: string
  abiPresent?: boolean
  sourceFileCount?: number
  supersededBytecode?: boolean
  inheritedFrom?: InheritedVerification
}

export function verificationDisplay(info: VerifiedContractInfo | null, currentCodeHash: string): VerificationDisplay {
  if (!info) return { status: 'unverified' }
  return {
    status: 'verified',
    name: info.name,
    compilerVersion: info.compilerVersion,
    matchType: toMatchLevel(info.matchType) ?? '',
    source: info.source,
    verifiedAt: info.verifiedAt,
    abiPresent: info.abiPresent,
    sourceFileCount: info.sourceFileCount,
    // A CREATE2 redeploy moved the code out from under the verification. Only
    // claimed when both hashes are known — never inferred from absence.
    supersededBytecode: !!info.codeHash && !!currentCodeHash && info.codeHash !== currentCodeHash,
    ...(info.inheritedFrom ? { inheritedFrom: info.inheritedFrom } : {}),
  }
}

// Verified contract names for /explorer/search.
export function searchVerifiedNames(q: string, entries: Map<string, VerifiedContractInfo>): { address: string; name: string }[] {
  if (!/\p{L}/u.test(q)) return []
  return [...entries.values()]
    .flatMap(({ address, name }) => { const rank = name ? nameRank(name, q) : null; return rank == null ? [] : [{ address, name, rank }] })
    .sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name) || a.address.localeCompare(b.address))
    .map(({ address, name }) => ({ address, name }))
}

// --- lookups -------------------------------------------------------------

export type VerifiedContract = {
  address: string
  matchType: MatchType
  creationMatchType: MatchType | ''
  contractName: string
  compilerVersion: string
}

// The Sourcify probe / submit guard. Only `source='verified'` counts: an
// imported ABI is externally attested, not bytecode-matched here, so a real
// verification is still allowed to land and replace it.
export async function getVerifiedContract(address: string): Promise<VerifiedContract | null> {
  const info = verifiedByAddress.get(address.toLowerCase())
  if (!info || info.source !== 'verified') return null
  return {
    address: info.address,
    matchType: info.matchType === 'FULL' ? 'FULL' : 'PARTIAL',
    creationMatchType: info.creationMatchType,
    contractName: info.name,
    compilerVersion: info.compilerVersion,
  }
}

// --- lazy explorer payloads (§5.3) ----------------------------------------
//
// Primary-key SELECTs behind `cached`. The cache key carries `verifiedAt`, so a
// re-verification rotates the key instead of needing eviction — stale entries
// simply age out.

export async function getContractAbiPayload(address: string): Promise<{ address: string; abi: unknown; source: string; contractName: string } | null> {
  const addr = normalizeAddressParam(address)
  const info = verifiedContractInfo(addr)
  if (!info?.abiPresent) return null
  const filedAt = artifactAddress(info)
  return cached(`contract:abi:${addr}:${filedAt}:${info.verifiedAt}`, 3_600_000, async () => {
    const rows = await client
      .query({
        query: `SELECT abi_json, contract_name, source FROM price_data.contract_abis FINAL WHERE address = {address:String} AND deleted = 0 LIMIT 1`,
        query_params: { address: filedAt },
        format: 'JSONEachRow',
      })
      .then(r => r.json<{ abi_json: string; contract_name: string; source: string }>())
    const row = rows[0]
    if (!row?.abi_json) return null
    let abi: unknown
    try {
      abi = JSON.parse(row.abi_json)
    } catch {
      return null
    }
    return { address: addr, abi, source: row.source, contractName: row.contract_name }
  })
}

// keccak('Upgraded(address)') — the upgrade event the ERC1967/UUPS/OZ/Aave
// proxy families all emit, including from the constructor, so a proxy's
// implementation history is already in indexed logs and needs no RPC storage
// read (contrast the UI's proxyDetect.ts, which reads the EIP-1967 slot live).
const UPGRADED_TOPIC0 = '0xbc7cd75a20ee27fd9adebab32041f755214dbc6bffa90cc0225b39da2e5c2d3b'

// The implementation addresses a proxy has pointed to, newest upgrade first,
// deduplicated. Read via the contract-first log index and a primary-key IN on
// raw_evm_logs (the data-API page pattern), so the scan stays bounded even for
// a chatty contract. Bounded to the 8 newest implementations: Upgraded is an
// ordinary event any contract can fake-emit, so the list must not be allowed
// to grow with emissions. Empty for non-proxies; the empty result is cached
// too, so a page of logs costs at most one scan per emitter per TTL.
export async function getProxyImplementations(address: string): Promise<string[]> {
  const addr = normalizeAddressParam(address)
  return cached(`contract:proxy-impls:${addr}`, 600_000, async () => {
    const rows = await client
      .query({
        query: `
          SELECT topics
          FROM price_data.raw_evm_logs
          WHERE (block_height, event_index) IN (
            SELECT block_height, event_index
            FROM price_data.evm_logs_by_contract
            WHERE contract_address = {address:String} AND topic0 = {topic0:String}
            ORDER BY block_height DESC, event_index DESC
            LIMIT 24)
            AND contract_address = {address:String} AND topic0 = {topic0:String}
          ORDER BY block_height DESC, event_index DESC`,
        query_params: { address: addr, topic0: UPGRADED_TOPIC0 },
        format: 'JSONEachRow',
      })
      .then(r => r.json<{ topics: string[] }>())
    const impls: string[] = []
    for (const row of rows) {
      if (!Array.isArray(row.topics) || row.topics.length !== 2) continue
      // The implementation is the indexed arg: a left-padded 20-byte address.
      const m = String(row.topics[1]).toLowerCase().match(/^0x0{24}([0-9a-f]{40})$/)
      if (!m || /^0{40}$/.test(m[1])) continue
      const impl = `0x${m[1]}`
      if (impl === addr || impls.includes(impl)) continue
      impls.push(impl)
      if (impls.length >= 8) break
    }
    return impls
  })
}

export interface ContractSourcesPayload {
  address: string
  files: { path: string; content: string }[]
  compiler: {
    version: string
    evmVersion: string
    optimizerEnabled: boolean
    optimizerRuns: number
    constructorArguments: string
    settings: unknown
  }
}

export async function getContractSourcesPayload(address: string): Promise<ContractSourcesPayload | null> {
  const addr = normalizeAddressParam(address)
  const info = verifiedContractInfo(addr)
  if (!info) return null
  const filedAt = artifactAddress(info)
  return cached(`contract:sources:${addr}:${filedAt}:${info.verifiedAt}`, 3_600_000, async () => {
    const rows = await client
      .query({
        query: `
          SELECT path, content, evm_version, toUInt8(optimizer_enabled) AS optimizer_enabled,
                 toUInt32(optimizer_runs) AS optimizer_runs, constructor_arguments, compiler_settings
          FROM price_data.contract_sources FINAL
          WHERE address = {address:String} AND deleted = 0
          ORDER BY path`,
        query_params: { address: filedAt },
        format: 'JSONEachRow',
      })
      .then(r => r.json<{ path: string; content: string; evm_version: string; optimizer_enabled: number; optimizer_runs: number; constructor_arguments: string; compiler_settings: string }>())
    if (!rows.length) return null
    const head = rows[0]
    let settings: unknown = null
    try {
      settings = head.compiler_settings ? JSON.parse(head.compiler_settings) : null
    } catch {
      settings = head.compiler_settings
    }
    return {
      address: addr,
      files: rows.map(r => ({ path: r.path, content: r.content })),
      compiler: {
        version: info.compilerVersion,
        evmVersion: head.evm_version,
        optimizerEnabled: !!Number(head.optimizer_enabled),
        optimizerRuns: Number(head.optimizer_runs) || 0,
        // Another deployment's arguments say nothing about this one's.
        constructorArguments: info.inheritedFrom ? '' : head.constructor_arguments,
        settings,
      },
    }
  })
}

// --- artifact rows ----------------------------------------------------------

// What a successful compile-and-compare (or an import) yields, shaped for
// storage. Kept structural so the Blockscout import reuses it.
export interface VerifiedArtifacts {
  matchType: MatchType
  contractName: string
  abi: string
  compilerVersion: string
  compilerSettings: string
  constructorArguments: string
  sourceFiles: Record<string, string>
}

// Pure: the exact rows a verification writes. Idempotent under the tables'
// replacement keys — (address) for the ABI, (address, path) for sources — and
// paths present before but absent now become tombstones, so a re-verification
// with a smaller file set cannot leave stale files live.
export function verifiedArtifactRows(args: {
  address: string
  result: VerifiedArtifacts
  codeHash: string
  previousPaths: string[]
  source?: string
  creationMatchType?: MatchType | ''
}): { abiRow: Record<string, unknown>; sourceRows: Record<string, unknown>[] } {
  const { address, result, codeHash, previousPaths } = args
  const settings = parseSettings(result.compilerSettings)
  const abiRow: Record<string, unknown> = {
    address,
    abi_json: result.abi,
    contract_name: result.contractName,
    compiler_version: result.compilerVersion,
    source: args.source ?? 'verified',
    match_type: result.matchType,
    creation_match_type: args.creationMatchType ?? '',
    code_hash: codeHash,
    deleted: 0,
  }
  const sourceRows: Record<string, unknown>[] = Object.entries(result.sourceFiles).map(([path, content]) => ({
    address,
    path,
    content,
    evm_version: settings.evmVersion,
    optimizer_enabled: settings.optimizerEnabled ? 1 : 0,
    optimizer_runs: settings.optimizerRuns,
    constructor_arguments: result.constructorArguments,
    compiler_settings: result.compilerSettings,
    deleted: 0,
  }))
  const kept = new Set(Object.keys(result.sourceFiles))
  for (const path of previousPaths) {
    if (kept.has(path)) continue
    sourceRows.push({
      address,
      path,
      content: '',
      evm_version: '',
      optimizer_enabled: 0,
      optimizer_runs: 0,
      constructor_arguments: '',
      compiler_settings: '',
      deleted: 1,
    })
  }
  return { abiRow, sourceRows }
}

export function parseSettings(raw: string): { evmVersion: string; optimizerEnabled: boolean; optimizerRuns: number } {
  try {
    const s = JSON.parse(raw) as { evmVersion?: unknown; optimizer?: { enabled?: unknown; runs?: unknown } }
    return {
      evmVersion: typeof s.evmVersion === 'string' ? s.evmVersion : '',
      optimizerEnabled: s.optimizer?.enabled === true,
      optimizerRuns: typeof s.optimizer?.runs === 'number' ? s.optimizer.runs : 0,
    }
  } catch {
    return { evmVersion: '', optimizerEnabled: false, optimizerRuns: 0 }
  }
}

// --- submit --------------------------------------------------------------

export type SubmitInput = {
  address: string
  chainId: string
  compilerVersion: string
  contractIdentifier: string
  stdJsonInput: unknown
  creationTransactionHash?: string
}

export type SubmitOutcome =
  | { ok: true; verificationId: string }
  | { ok: false; code: 'already_verified' | 'cannot_fetch_bytecode' | 'invalid_parameter' | 'internal_error' | 'verifier_busy'; message: string }

// The verifier compiles everything in a project and holds the whole compiler output
// in memory while it compares: a 0.9 MB, 232-file project emits 68 MB and the job
// peaks near 1.8 GB. Its own compiler limit queues only solc, not that comparison,
// so concurrent jobs add up past its container's memory. Jobs therefore reach it one
// at a time, and a bounded number wait; a submit beyond that is refused as busy.
export const MAX_WAITING_VERIFICATIONS = 8
const verifierQueue = createSerialQueue(MAX_WAITING_VERIFICATIONS)
const BUSY_MESSAGE = 'The verifier is busy with other verifications; retry in a minute'

// What reaches the verifier, and through it solc, is narrowed here first:
//   - the compiler version is a release or prerelease build id and nothing else
//     (`0.8.20+commit.a1b79de6`, `v0.9.0-pre.1+commit.91c99213`) — the verifier
//     resolves it to a compiler on disk, so no path, URL or shell text gets that far;
//   - the language is one solc compiles here (Vyper is off in the verifier);
//   - every source carries its text inline: `urls` would ask solc to read files;
//   - `settings.modelChecker` is dropped: the SMT checker can start external solver
//     programs and runs until the timeout, and it never changes the bytecode.
// Everything else in the settings shapes the bytecode and passes unchanged.
const COMPILER_VERSION = /^v?\d{1,3}\.\d{1,3}\.\d{1,3}(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?\+commit\.[0-9a-f]{8}$/
const LANGUAGES = new Set(['Solidity', 'Yul'])

export type NormalizedVerificationInput =
  | { ok: true; compilerVersion: string; stdJsonInput: Record<string, unknown> }
  | { ok: false; message: string }

export function normalizeVerificationInput(compilerVersion: string, stdJsonInput: unknown): NormalizedVerificationInput {
  if (!COMPILER_VERSION.test(compilerVersion)) {
    return { ok: false, message: 'compilerVersion must be a solc build id such as 0.8.20+commit.a1b79de6' }
  }
  if (typeof stdJsonInput !== 'object' || stdJsonInput === null || Array.isArray(stdJsonInput)) {
    return { ok: false, message: 'stdJsonInput must be a standard-json object' }
  }
  const input = stdJsonInput as Record<string, unknown>
  if (typeof input.language !== 'string' || !LANGUAGES.has(input.language)) {
    return { ok: false, message: 'stdJsonInput.language must be Solidity or Yul' }
  }
  const sources = input.sources
  if (typeof sources !== 'object' || sources === null || Array.isArray(sources) || Object.keys(sources).length === 0) {
    return { ok: false, message: 'stdJsonInput.sources must name at least one source' }
  }
  const inline: Record<string, { content: string }> = {}
  for (const [path, source] of Object.entries(sources as Record<string, unknown>)) {
    const content = typeof source === 'object' && source !== null ? (source as Record<string, unknown>).content : undefined
    if (typeof content !== 'string') {
      return { ok: false, message: `Source ${path} must carry its content inline (urls are not read)` }
    }
    inline[path] = { content }
  }
  const settings = input.settings
  if (settings !== undefined && (typeof settings !== 'object' || settings === null || Array.isArray(settings))) {
    return { ok: false, message: 'stdJsonInput.settings must be an object' }
  }
  const { modelChecker: _dropped, ...kept } = (settings ?? {}) as Record<string, unknown>
  return {
    ok: true,
    compilerVersion,
    stdJsonInput: { language: input.language, sources: inline, ...(settings !== undefined ? { settings: kept } : {}) },
  }
}

export async function submitVerification(input: SubmitInput): Promise<SubmitOutcome> {
  const normalized = normalizeVerificationInput(input.compilerVersion, input.stdJsonInput)
  if (!normalized.ok) return { ok: false, code: 'invalid_parameter', message: normalized.message }
  input = { ...input, compilerVersion: normalized.compilerVersion, stdJsonInput: normalized.stdJsonInput }

  if (verifierQueue.full) return { ok: false, code: 'verifier_busy', message: BUSY_MESSAGE }

  // Only an exact match is final. A partial match takes a resubmission, as on
  // Sourcify, and the job replaces it only with an exact match (`runVerification`).
  const existing = await getVerifiedContract(input.address)
  if (existing && verifiedLevel(existing) === 'exact_match') {
    return { ok: false, code: 'already_verified', message: `Contract ${input.address} is already verified` }
  }

  const bytecode = await fetchDeployedBytecode(input.address)
  if (!bytecode) {
    return {
      ok: false,
      code: 'cannot_fetch_bytecode',
      message: `No contract code found at ${input.address}`,
    }
  }

  // Checked before the job exists, so a hash that did not create this address is
  // a clean 4xx on submit instead of being carried silently into the job.
  let creation: CreationTransaction | null = null
  if (input.creationTransactionHash != null) {
    const resolved = await resolveCreationTransaction(input.creationTransactionHash, input.address)
    if (!resolved.ok) return { ok: false, code: resolved.code, message: resolved.message }
    creation = resolved.creation
  }

  const verificationId = randomUUID()
  const job: JobState = {
    verificationId,
    address: input.address,
    chainId: input.chainId,
    status: 'pending',
    matchType: '',
    creationMatchType: '',
    creationTxHash: creation?.txHash ?? '',
    contractIdentifier: input.contractIdentifier,
    compilerVersion: input.compilerVersion,
    errorCode: '',
    errorMessage: '',
    deployedBytecode: bytecode,
    submittedAt: new Date(),
    completedAt: null,
  }
  // Admitted before the job exists: the awaits above may have let other submits
  // fill the queue since the check at the top. The task waits for the pending row,
  // so a fast failure can never be overwritten by it, and runs only if it was stored.
  let stored!: (ok: boolean) => void
  const persisted = new Promise<boolean>(resolve => { stored = resolve })
  const run = verifierQueue.tryRun(async () => {
    if (await persisted) await runVerification(job, input, creation?.initCode ?? null)
  })
  if (!run) return { ok: false, code: 'verifier_busy', message: BUSY_MESSAGE }

  jobs.set(verificationId, job)
  try {
    await persistJob(job)
    stored(true)
  } catch (err) {
    stored(false)
    jobs.delete(verificationId)
    throw err
  }

  // Fire and forget: the client polls. Any throw is captured onto the job so a
  // failure surfaces as a clean verification failure rather than a hung poll.
  void run.catch(async err => {
    job.status = 'failed'
    job.errorCode = 'internal_error'
    job.errorMessage = err instanceof Error ? err.message : String(err)
    job.completedAt = new Date()
    await persistJob(job).catch(() => {})
  })

  return { ok: true, verificationId }
}

// The runtime and creation comparisons are two verifier calls (its standard-json
// route compares one bytecode per request), one after the other: side by side they
// would be two full compiles of the same project in the verifier at once. The
// creation comparison only adds to a runtime match, so a runtime failure skips it.
async function runVerification(job: JobState, input: SubmitInput, initCode: string | null): Promise<void> {
  const result = await verifyStandardJson({
    // `deployedBytecode` stays the verbatim eth_getCode answer wherever it is
    // stored or read back; passing the address is what lets the client zero a
    // library's call protection on the way out to the verifier.
    address: job.address,
    bytecode: job.deployedBytecode,
    compilerVersion: input.compilerVersion,
    stdJsonInput: input.stdJsonInput,
  })
  const creationResult = result.ok && initCode
    ? await verifyStandardJson({
        address: job.address,
        bytecode: initCode,
        bytecodeType: 'CREATION_INPUT',
        compilerVersion: input.compilerVersion,
        stdJsonInput: input.stdJsonInput,
      })
    : null

  if (!result.ok) {
    job.status = 'failed'
    job.errorCode = result.code
    job.errorMessage = result.message
    job.completedAt = new Date()
    await persistJob(job)
    return
  }

  const creationMatchType = creationResult?.ok ? creationResult.matchType : ''
  if (creationResult && !creationResult.ok) {
    console.warn(`[verification] ${job.address}: runtime matched, creation transaction ${job.creationTxHash} did not (${creationResult.code}: ${creationResult.message})`)
  }

  // A verified record only moves up, from a partial to an exact match. Read when
  // the job ends, not at submit: a job ahead in the queue may have upgraded it.
  const current = await getVerifiedContract(job.address)
  if (current && !(verifiedLevel(current) === 'match' && overallMatchLevel(result.matchType, creationMatchType) === 'exact_match')) {
    job.status = 'failed'
    job.errorCode = 'already_verified'
    job.errorMessage = verifiedLevel(current) === 'exact_match'
      ? `Contract ${job.address} is already verified`
      : `Contract ${job.address} is already verified with a partial match, and this submission is not an exact match, so the verified sources stay as they are`
    job.completedAt = new Date()
    await persistJob(job)
    return
  }

  job.status = 'verified'
  job.matchType = result.matchType
  job.creationMatchType = creationMatchType
  job.completedAt = new Date()
  // A creation match is what proves the constructor arguments: they are the
  // creation input's remainder after the compiled init code, which a runtime
  // comparison never sees.
  const artifacts = creationResult?.ok ? { ...result, constructorArguments: creationResult.constructorArguments } : result
  await Promise.all([persistJob(job), persistVerified(job.address, artifacts, job.creationMatchType)])
  // Flip the in-memory map so the probe, directory chip and account card render
  // verified immediately, not on the next timer pass.
  await loadVerifiedContracts().catch(() => {})
}

async function persistJob(job: JobState): Promise<void> {
  await client.insert({
    table: 'price_data.contract_verifications',
    values: [
      {
        verification_id: job.verificationId,
        address: job.address,
        status: job.status,
        match_type: job.matchType,
        creation_match_type: job.creationMatchType,
        creation_tx_hash: job.creationTxHash,
        contract_identifier: job.contractIdentifier,
        compiler_version: job.compilerVersion,
        error_code: job.errorCode,
        error_message: job.errorMessage,
        deployed_bytecode: job.deployedBytecode,
        submitted_at: toClickHouseDateTime(job.submittedAt),
        completed_at: job.completedAt ? toClickHouseDateTime(job.completedAt) : null,
      },
    ],
    format: 'JSONEachRow',
  })
}

async function persistVerified(address: string, result: VerifiedArtifacts, creationMatchType: MatchType | ''): Promise<void> {
  const previousPaths = await client
    .query({
      query: `SELECT path FROM price_data.contract_sources FINAL WHERE address = {address:String} AND deleted = 0`,
      query_params: { address },
      format: 'JSONEachRow',
    })
    .then(r => r.json<{ path: string }>())
    .then(rows => rows.map(r => r.path))
  const { abiRow, sourceRows } = verifiedArtifactRows({
    address,
    result,
    codeHash: contractByH160(address)?.codeHash ?? '',
    previousPaths,
    creationMatchType,
  })
  await Promise.all([
    client.insert({ table: 'price_data.contract_abis', values: [abiRow], format: 'JSONEachRow' }),
    sourceRows.length
      ? client.insert({ table: 'price_data.contract_sources', values: sourceRows, format: 'JSONEachRow' })
      : Promise.resolve(),
  ])
}

// --- poll ----------------------------------------------------------------

export async function getJob(verificationId: string): Promise<JobState | null> {
  const inProcess = jobs.get(verificationId)
  if (inProcess) return inProcess

  const rows = await client
    .query({
      query: `
        SELECT verification_id, address, status, match_type, creation_match_type, creation_tx_hash, contract_identifier,
               compiler_version, error_code, error_message, deployed_bytecode,
               toUnixTimestamp(submitted_at) AS submitted_ts,
               toUnixTimestamp(ifNull(completed_at, toDateTime(0))) AS completed_ts
        FROM price_data.contract_verifications FINAL
        WHERE verification_id = {id:String}
        LIMIT 1`,
      query_params: { id: verificationId },
      format: 'JSONEachRow',
    })
    .then(r =>
      r.json<{
        verification_id: string
        address: string
        status: string
        match_type: string
        creation_match_type: string
        creation_tx_hash: string
        contract_identifier: string
        compiler_version: string
        error_code: string
        error_message: string
        deployed_bytecode: string
        submitted_ts: number
        completed_ts: number
      }>(),
    )

  const row = rows[0]
  if (!row) return null
  return {
    verificationId: row.verification_id,
    address: row.address,
    chainId: CHAIN_ID,
    status: row.status === 'verified' ? 'verified' : row.status === 'failed' ? 'failed' : 'pending',
    matchType: parseMatchType(row.match_type),
    creationMatchType: parseMatchType(row.creation_match_type),
    creationTxHash: row.creation_tx_hash,
    contractIdentifier: row.contract_identifier,
    compilerVersion: row.compiler_version,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    deployedBytecode: row.deployed_bytecode,
    submittedAt: new Date(Number(row.submitted_ts) * 1000),
    // A pending job has no completion time; the query floors it to the epoch.
    completedAt: Number(row.completed_ts) > 0 ? new Date(Number(row.completed_ts) * 1000) : null,
  }
}


import { describe, expect, it, vi } from 'vitest'
import { u8aToHex } from '@polkadot/util'
import type { ClickHouseClient } from '../src/db/client.ts'
import { storagePrefix } from '../src/services/chainPrimitives.ts'

// The HDX dashboard's supply: `totalHdx` is every account's HDX summed, exact in raw
// planck until it is rendered once; `issuanceHdx` is the chain's Balances.TotalIssuance
// counter, read at the chain snapshot's pinned block — never per request.
const PIN = { block: 17_934_992, blockHash: '0x' + 'ab'.repeat(32), indexedHead: 17_934_995, finalizedHead: 17_934_992 }
const TOTAL_ISSUANCE = storagePrefix('Balances', 'TotalIssuance')
const RELAY = storagePrefix('ParachainSystem', 'LastRelayChainBlockNumber')
const GIGA_LOCKED = storagePrefix('GigaHdx', 'TotalLocked')
const TOKENS_ISSUANCE = storagePrefix('Tokens', 'TotalIssuance')
const le = (v: bigint, bytes: number) => { const b = new Uint8Array(bytes); for (let i = 0; i < bytes; i++) b[i] = Number((v >> BigInt(8 * i)) & 0xffn); return u8aToHex(b).slice(2) }

// The u128 the node answers for Balances.TotalIssuance; a test sets it per cycle.
let issuanceAnswer: bigint | null = null
const issuanceReadsAt: (string | null | undefined)[] = []

vi.mock('../src/services/substrateRpc.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/substrateRpc.ts')>()),
  substrateAllKeys: async () => [],
  substrateStorageBatch: async (keys: string[], at?: string | null) => keys.map(k => {
    if (k === TOTAL_ISSUANCE) { issuanceReadsAt.push(at); return issuanceAnswer == null ? null : '0x' + le(issuanceAnswer, 16) }
    if (k === RELAY) return '0x' + le(30_000_000n, 4)
    if (k === GIGA_LOCKED) return '0x' + le(1_100n, 16)
    if (k.startsWith(TOKENS_ISSUANCE)) return '0x' + le(1_000n, 16)
    return null
  }),
}))
vi.mock('../src/services/pinnedBlock.ts', () => ({ loadPinnedSubstrateBlock: async () => PIN }))
vi.mock('../src/services/blockTime.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/blockTime.ts')>()),
  paraBlockMs: async () => 2_000,
}))
vi.mock('../src/services/lockBreakdownService.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/lockBreakdownService.ts')>()),
  persistLockSnapshot: async () => 'republished',
}))

const {
  initHdxService, refreshHdxSnapshot, loadSupplyCohorts, currentHdxIssuance, hdxSupplyFromRow, cohortBands,
  COHORT_SHARE_DENOMINATOR, hdxNumberFromRaw,
} = await import('../src/services/hdxService.ts')

// 2^128 − 1 and other values far past a double's 53-bit mantissa.
const U128_MAX = (1n << 128n) - 1n

function fakeClient(supplyRow: Record<string, string | number>, seen: string[] = []): ClickHouseClient {
  return {
    query: async ({ query }: { query: string }) => ({
      json: async () => {
        seen.push(query)
        if (query.includes('FROM price_data.blocks WHERE block_height')) return [{ t: 1_790_000_000, n: 1 }]
        if (query.includes('AS total_supply')) return [supplyRow]
        return []
      },
    }),
  } as unknown as ClickHouseClient
}

describe('HDX supply cohorts', () => {
  it('bands every positive non-protocol balance into exactly one cohort', () => {
    const bands = cohortBands()
    expect(bands[0].hi).toBeNull()
    for (let i = 1; i < bands.length; i++) expect(bands[i].hi).toBe(bands[i - 1].lo)
    expect(bands[bands.length - 1].lo).toBe(0n)
    // The same integer test the SQL states, over balances of every scale: each lands
    // in one band, so the cohorts sum to the holders' sum exactly.
    const total = 6_423_147_860_937_832_612_614n
    const balances = [1n, 10n ** 12n, total / 100_000_000n, total / 100_000_000n + 1n, total / 10_000n, total / 1_000n,
      total / 1_000n + 1n, total / 3n, 123_456_789_012_345_678_901n]
    const sums = new Map<string, bigint>()
    for (const bal of balances) {
      const hits = bands.filter(b => bal * COHORT_SHARE_DENOMINATOR > total * b.lo
        && (b.hi == null || bal * COHORT_SHARE_DENOMINATOR <= total * b.hi))
      expect(hits).toHaveLength(1)
      sums.set(hits[0].key, (sums.get(hits[0].key) ?? 0n) + bal)
    }
    expect([...sums.values()].reduce((a, b) => a + b, 0n)).toBe(balances.reduce((a, b) => a + b, 0n))
  })

  it('sums raw planck as integers in the query and converts once', async () => {
    const seen: string[] = []
    const protocol = U128_MAX / 3n
    const bandRaw = [U128_MAX / 5n, U128_MAX / 7n, U128_MAX / 11n]
    const shrimp = U128_MAX - protocol - bandRaw.reduce((a, b) => a + b, 0n)
    initHdxService(fakeClient({
      holders: 61_292, total_supply: U128_MAX.toString(), protocol: protocol.toString(),
      whale_n: 1, whale_s: bandRaw[0].toString(), dolphin_n: 2, dolphin_s: bandRaw[1].toString(),
      fish_n: 3, fish_s: bandRaw[2].toString(), shrimp_n: 4, shrimp_s: shrimp.toString(),
    }, seen))
    const s = await loadSupplyCohorts()
    const sql = seen.find(q => q.includes('AS total_supply'))!
    expect(sql).not.toMatch(/toFloat64|\/\s*1e12/)
    expect(sql).toContain('sum(l.bal) AS bal')
    expect(sql).toContain(`bal * ${COHORT_SHARE_DENOMINATOR} > total * `)
    // Exact to the last planck, and the figures are the raw values rendered once.
    expect(s.totalRaw).toBe(U128_MAX.toString())
    expect(s.totalHdx).toBe(hdxNumberFromRaw(U128_MAX))
    expect(s.protocolHdx).toBe(hdxNumberFromRaw(protocol))
    expect(s.userHdx).toBe(hdxNumberFromRaw(U128_MAX - protocol))
    expect(s.cohorts.map(c => c.totalHdx)).toEqual([...bandRaw, shrimp].map(hdxNumberFromRaw))
    // The thresholds are the total's exact shares, not a float product.
    expect(s.cohorts[0].minHdx).toBe(hdxNumberFromRaw(U128_MAX / 1_000n))
  })

  it('states user-held HDX as total less protocol, which the cohorts partition', () => {
    const s = hdxSupplyFromRow({ total_supply: '1000000000000000', protocol: '400000000000000',
      whale_s: '300000000000000', dolphin_s: '200000000000000', fish_s: '99999999999999', shrimp_s: '1' }, null)
    expect(s.userHdx).toBe(600)
    expect(s.issuanceHdx).toBeNull()
    expect(s.issuanceRaw).toBeNull()
  })
})

describe('HDX issuance', () => {
  it('is Balances.TotalIssuance read at the snapshot\'s pinned block, published exactly', async () => {
    issuanceAnswer = U128_MAX - 1n
    issuanceReadsAt.length = 0
    initHdxService(fakeClient({ total_supply: '6423147860937832612614', protocol: '0' }))
    await refreshHdxSnapshot()
    expect(issuanceReadsAt).toEqual([PIN.blockHash])
    expect(currentHdxIssuance()).toEqual({ raw: U128_MAX - 1n, block: PIN.block })
    const s = await loadSupplyCohorts()
    // The supply names its source: the issuance is that read, the total is the accounts' sum.
    expect(s.issuanceRaw).toBe((U128_MAX - 1n).toString())
    expect(s.issuanceHdx).toBe(hdxNumberFromRaw(U128_MAX - 1n))
    expect(s.issuanceBlock).toBe(PIN.block)
    expect(s.totalRaw).toBe('6423147860937832612614')
  })

  it('keeps the previous read when the counter cannot be read', async () => {
    issuanceAnswer = 6_423_143_800_096_829_574_099n
    initHdxService(fakeClient({ total_supply: '0', protocol: '0' }))
    await refreshHdxSnapshot()
    expect(currentHdxIssuance()?.raw).toBe(6_423_143_800_096_829_574_099n)
    issuanceAnswer = null
    await refreshHdxSnapshot()
    expect(currentHdxIssuance()).toEqual({ raw: 6_423_143_800_096_829_574_099n, block: PIN.block })
  })
})

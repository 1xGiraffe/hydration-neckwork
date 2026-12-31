import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetCacheForTests } from '../src/services/cache.ts'
import { contractSends, swapSend } from '../src/services/contractSends.ts'
import { flightRow } from '../src/services/crosschainFlights.ts'
import { foldJourney } from '../src/services/crosschainJourneys.ts'
import {
  XCSWAP_EMITTER_ACCOUNT, accountRef, decodeNttExtrinsicLogs, getAddressActivity, getAddressListTotal, getRecentActivity, initExplorerService, nttSendRow, suppressSubordinateActivityRows,
  type ActivityRow, type AssetRef, type NttLeg,
} from '../src/services/explorerService.ts'
import { initTagService } from '../src/services/tagService.ts'
import { applyBridgeRow } from '../src/services/valueEventBridges.ts'
import { setWormholeBridges } from '../src/services/wormholeRemoteTokens.ts'
import { ZEC_GATEWAY, ZEC_WITHDRAW_TOPIC, ZecGatewayStore, decodeZecWithdrawal, type ZecGatewaySend } from '../src/services/zecGateway.ts'
import { activityDetail, activityLine } from '../src/mcp/format/activity.ts'

// The cross-chain logs of extrinsic 18448204-2: the core bridge's message, the ZEC manager's
// TransferSent and the gateway's WithdrawRequested.
const LOGS = [
  { event: 27, contract: '0x3792a6d63c31941b2805181771795d9176fa82a1', topics: ['0x6eb224fb001ed210e379b335e35efe88672a8ce935d981a6896b27ffdf52a3b2', '0x0000000000000000000000000dd43a80c6f96019b8f5699df1890dfa33bdde85'],
    data: '0x00000000000000000000000000000000000000000000000000000000000000780000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000008000000000000000000000000000000000000000000000000000000000000000ca00000000000000000000000000000000000000000000000000000000000000d99945ff10000000000000000000000000e20ced5f5798cd4febc7ae182309b9f51345e0ccca4092420316d55cfbb9a479ca23fdf0f5a0864a80c755b46e071c834fbf397600910000000000000000000000000000000000000000000000000000000000000076000000000000000000000000b3e365a6241683d5d4ef2701de6bedc16dcc259e004f994e54540800000000090f9d2500000000000000000000000000000000000000000000000000000001000f478dcd3ba66cdc0b403238d4a883dae129d7c30f1ba881876d2a500f71695c3a14d8000f000000000000000000' },
  { event: 30, contract: '0xe20ced5f5798cd4febc7ae182309b9f51345e0cc', topics: ['0xe54e51e42099622516fa3b48e9733581c9dbdcb771cafb093f745a0532a35982', '0xcd3ba66cdc0b403238d4a883dae129d7c30f1ba881876d2a500f71695c3a14d8', '0xcd3ba66cdc0b403238d4a883dae129d7c30f1ba881876d2a500f71695c3a14d8'],
    data: '0x00000000000000000000000000000000000000000000000000000000090f9d250000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000f0000000000000000000000000000000000000000000000000000000000000076' },
  { event: 32, contract: '0xb3e365a6241683d5d4ef2701de6bedc16dcc259e', topics: ['0x5c24001d3f35377b28232176749a61f8e348ea1b13e9f163f8883fa015632868', '0x0000000000000000000000000000000000000000000000000000000000000076', '0x4f12d969a84594530581a01f9621cfb3e7eba995907b403e13ac3c501cf720a0', '0x00000000000000000000000018dd76b30fd412257c4cd3ca0e4dc2fadb70f3c0'],
    data: '0x00000000000000000000000000000000000000000000000000000000090f9d250000000000000000000000000000000000000000000000000000000000002710000000000000000000000000000000000000000000000000000000000000006000000000000000000000000000000000000000000000000000000000000000161cb8f37c3f0d0cfb12a9c39e09f2c9ee2998b06f79ad00000000000000000000' },
]
const PERSON = '0x18dd76b30fd412257c4cd3ca0e4dc2fadb70f3c0'
const PERSON_ACCOUNT = `${PERSON}8f3edfc005d8aba477492510`
const GATEWAY_ACCOUNT = `0x45544800${ZEC_GATEWAY.slice(2)}${'0'.repeat(16)}`
const MANAGER = '0xe20ced5f5798cd4febc7ae182309b9f51345e0cc'
const MANAGER_ACCOUNT = `0x45544800${MANAGER.slice(2)}${'0'.repeat(16)}`
const NEAR_ACCOUNT = '4f12d969a84594530581a01f9621cfb3e7eba995907b403e13ac3c501cf720a0'
const ZCASH = 't1g533jXuj5sGT2uELzSuufB4L2zdpS3znF'
const JOURNEY = '73/0000000000000000000000000dd43a80c6f96019b8f5699df1890dfa33bdde85/120'
const HEIGHT = 18_448_204
const withdraw = LOGS.at(-1)!
const leg: NttLeg = { block_height: HEIGHT, ts: '2026-12-22 22:19:36', event_index: 19, extrinsic_index: 2, who: GATEWAY_ACCOUNT, amount: '152018213', asset_id: 1001357, manager: MANAGER }

describe('the gateway\'s log', () => {
  const decode = (over: Partial<typeof withdraw> = {}) => { const l = { ...withdraw, ...over }; return decodeZecWithdrawal(l.contract, l.topics, l.data) }

  it('names the caller, the amounts and the t1 address with its checksum', () => {
    expect(decode()).toEqual({ managerSequence: '118', nearAccount: NEAR_ACCOUNT, caller: PERSON, amount: '152018213', fee: '10000', zcashAddress: ZCASH })
  })
  it('spells a script address as t3', () => {
    expect(decode({ data: withdraw.data.replace('1cb8f37c3f0d0cfb12a9c39e09f2c9ee2998b06f79ad', '1cbd7d46a730d31f97b1930d3368a967c309bd4d136a') })!.zcashAddress)
      .toBe('t3Vz22vK5z2LcKEdg16Yv4FFneEL1zg9ojd')
  })
  it('is believed from the one contract only', () => {
    expect(decode({ contract: `0x${'ab'.repeat(20)}` })).toBeNull()
    expect(decode({ contract: ZEC_GATEWAY.toUpperCase().replace('0X', '0x') })).not.toBeNull()
  })
  it('is nothing when its shape is not the one known', () => {
    const word = (i: number, value: string) => `0x${withdraw.data.slice(2, 2 + i * 64)}${value.padStart(64, '0')}${withdraw.data.slice(2 + (i + 1) * 64)}`
    for (const over of [
      { data: '0x' }, { data: withdraw.data.slice(0, -64) }, { data: withdraw.data.replace('1cb8', 'zz') },
      { data: withdraw.data.replace('1cb8', '1c9a') }, { data: word(2, '80') }, { data: word(3, '15') }, { data: word(3, 'ffffffff') },
      { topics: withdraw.topics.slice(0, 3) }, { topics: [`0x${'11'.repeat(32)}`, ...withdraw.topics.slice(1)] },
      { topics: [...withdraw.topics.slice(0, 3), `0x01${'0'.repeat(22)}${PERSON.slice(2)}`] },
    ]) expect(decode(over)).toBeNull()
  })
  it('belongs to the send of the same number, amount and NEAR account', () => {
    expect(decodeNttExtrinsicLogs(LOGS).sent).toMatchObject([{ manager: MANAGER, journeyId: JOURNEY, withdrawal: { zcashAddress: ZCASH } }])
    const other = (topics: string[], data = withdraw.data) => decodeNttExtrinsicLogs([...LOGS.slice(0, -1), { ...withdraw, topics, data }]).sent[0].withdrawal
    expect(other([withdraw.topics[0], withdraw.topics[1].replace(/76$/, '77'), ...withdraw.topics.slice(2)])).toBeUndefined()
    expect(other([...withdraw.topics.slice(0, 2), `0x${'11'.repeat(32)}`, withdraw.topics[3]])).toBeUndefined()
    expect(other(withdraw.topics, withdraw.data.replace('90f9d25', '90f9d26'))).toBeUndefined()
  })
})

describe('a send through the gateway', () => {
  const row = nttSendRow(leg, decodeNttExtrinsicLogs(LOGS), new Map(), () => PERSON_ACCOUNT)

  it('is the caller\'s, headed for Zcash, and delivered to NEAR', () => {
    expect(row).toMatchObject({
      type: 'xcm', who: { accountId: PERSON_ACCOUNT }, amount: '152018213', messageId: JOURNEY, destChain: 'NEAR', bridge: 'Wormhole',
      onward: { contract: { accountId: GATEWAY_ACCOUNT }, chain: 'Zcash', account: { address: ZCASH, subscanUrl: `https://blockchair.com/zcash/address/${ZCASH}` } },
      xcmFees: [{ kind: 'gateway', amount: '10000' }],
    })
  })
  it('stays the contract\'s when no log of the gateway names a caller', () => {
    const plain = nttSendRow(leg, decodeNttExtrinsicLogs(LOGS.slice(0, -1)), new Map())
    expect(plain.who!.accountId).toBe(GATEWAY_ACCOUNT)
    expect(plain.onward).toBeUndefined()
    expect(plain.xcmFees).toBeUndefined()
  })
  it('folds the caller\'s transfer into the contract, and keeps the trade that bought the ZEC', () => {
    const plain = { blockHeight: HEIGHT, timestamp: leg.ts, extrinsicIndex: 2, to: null, asset: null, assetIn: null, assetOut: null, amount: null, amountIn: null, amountOut: null, valueUsd: null }
    const person = accountRef(PERSON_ACCOUNT)
    const transfer: ActivityRow = { ...plain, type: 'transfer', eventIndex: 16, who: person, to: accountRef(GATEWAY_ACCOUNT), asset: row.asset, amount: '152028213' }
    const trade: ActivityRow = { ...plain, type: 'trade', eventIndex: 12, who: person, assetIn: { ...row.asset!, assetId: 222 } as AssetRef, assetOut: row.asset, amountIn: '5', amountOut: '152028213' }
    const out = suppressSubordinateActivityRows([row, transfer, trade])
    expect(out.map(r => r.type)).toEqual(['xcm', 'trade'])
    expect(out[0].xcmFees).toEqual(row.xcmFees)
  })
  it('marks the caller\'s value chart with Zcash', () => {
    const marker = { kind: 'transfer-out', blockHeight: HEIGHT, eventIndex: 16, extrinsicIndex: 2 } as Parameters<typeof applyBridgeRow>[0]
    applyBridgeRow(marker, row)
    expect(marker.remote).toMatchObject({ chain: 'Zcash', address: ZCASH, bridge: 'Wormhole' })
  })
  it('reads the same way to an agent, with the end nobody saw named as such', () => {
    const line = activityLine(row, 'https://explorer.test')
    expect(line).toContain('out to Zcash via NEAR')
    expect(line).toContain('payout on Zcash not tracked')
    const detail = activityDetail(row, 'https://explorer.test')
    expect(detail).toContain(`${ZCASH} on Zcash`)
    expect(detail).toContain('gateway fee')
  })
})

// Only what these reads need; every other table is empty.
const statements: string[] = []
let client: never
function mockClickHouse(): void {
  const legRow = { block_height: HEIGHT, ts: leg.ts, event_index: 19, extrinsic_index: 2, from_acc: GATEWAY_ACCOUNT, to_acc: MANAGER_ACCOUNT, amount: leg.amount, asset_id: leg.asset_id }
  const answer = (q: string): unknown[] => {
    if (q.includes('raw_ingestion_state')) return [{ head: HEIGHT + 50 }]
    if (q.includes('system.parts')) return [{ p: '202612', sig: '1' }]
    if (q.includes('EVMAccounts.NttMinterSet')) return [{ p: '202612', block_height: 1, event_index: 0, asset_id: leg.asset_id, minter: MANAGER }]
    if (q.includes('evm_logs_by_contract') && q.includes(ZEC_WITHDRAW_TOPIC)) return [{ block_height: HEIGHT, event_index: 32 }]
    if (q.includes('FROM price_data.raw_evm_logs') && q.includes('AND extrinsic_index IS NOT NULL')) return [{ block_height: HEIGHT, event_index: 32, extrinsic_index: 2, contract_address: withdraw.contract, topics: withdraw.topics, data: withdraw.data }]
    if (q.includes('FROM price_data.raw_evm_logs') && q.includes(`(${HEIGHT},2)`)) return LOGS.map(l => ({ block_height: HEIGHT, event_index: l.event, extrinsic_index: 2, contract: l.contract, topics: l.topics, data: l.data }))
    if (q.includes('AS signer FROM price_data.raw_extrinsics')) return [{ block_height: HEIGHT, extrinsic_index: 2, signer: PERSON_ACCOUNT }]
    // The send's leg is held under the gateway and the manager, never under the caller.
    if (q.includes('FROM price_data.account_transfer_activity') && q.includes('lower(to_account)) IN') && q.includes('ORDER BY block_height DESC, event_index DESC LIMIT')
      && (q.includes(`account = '${GATEWAY_ACCOUNT}' AND (block_height, extrinsic_index) IN ((${HEIGHT},2))`) || q.includes(`account IN ('${MANAGER_ACCOUNT}')`) || q.includes(`account IN ('${GATEWAY_ACCOUNT}')`))) return [legRow]
    // The exact count's per-block arm, as the enumerated blocks (delta-coded) and their row counts.
    const pairs = q.includes('per_block') && /arrayCumSum\(\[([\d,-]*)\]\), \[([\d,]*)\]/.exec(q)
    if (pairs) {
      const rows = pairs[2].split(',').map(Number)
      let block = 0
      let cum = 0
      const total = String(rows.reduce((a, b) => a + b, 0))
      if (!q.includes('AS cum_rows')) return [{ total }]
      return pairs[1].split(',').map((d, i) => ({ block_height: block += Number(d), block_rows: rows[i], cum_rows: String(cum += rows[i]), total_rows: total }))
    }
    return []
  }
  resetCacheForTests()
  statements.length = 0
  client = { query: async ({ query }: { query: string }) => { statements.push(query); return { json: async () => answer(query) } } } as never
  initTagService(client)
  initExplorerService(client)
}

describe('the pages of its two parties', () => {
  beforeEach(mockClickHouse)
  it.each([['the caller', PERSON_ACCOUNT], ['the contract', GATEWAY_ACCOUNT]])('hold the send once: %s', async (_, account) => {
    const rows = (await getAddressActivity(account, 'xcm', 10, 0))!
    expect(rows.map(r => [r.type, r.eventIndex, r.who?.accountId, r.onward?.account?.address])).toEqual([['xcm', 19, PERSON_ACCOUNT, ZCASH]])
    expect((await getAddressListTotal(account, { tab: 'activity', type: 'xcm' }))!.total).toBe(rows.length)
  })
  it('leaves it off everybody else\'s', async () => {
    expect(await getAddressActivity(`0x${'33'.repeat(32)}`, 'xcm', 10, 0)).toEqual([])
    expect(statements.some(q => q.includes(`account = '${GATEWAY_ACCOUNT}'`))).toBe(false)
  })
  it('is the caller\'s on the general feed too', async () => {
    const rows = await getRecentActivity(10, undefined, undefined, 0, 'xcm')
    expect(rows.map(r => [r.type, r.who?.accountId])).toEqual([['xcm', PERSON_ACCOUNT]])
  })
})

// The bridge's peers are read a little after start; a page built before then is held longer.
describe('the far token of a row built before the bridge\'s peers were read', () => {
  const peer = { chainId: 15, chainName: 'NEAR', address: 'zec.example', name: 'Zcash', symbol: 'ZEC', decimals: 8, role: 'lockbox' as const, explorerUrl: null, layer: 'l1' as const, riskNote: null, primary: true }
  const bridge = (address: string | null) => ({ assetId: leg.asset_id, hydrationRole: 'spoke' as const, primaryChainId: 15, primaryChainName: 'NEAR', manager: MANAGER, peers: [{ ...peer, address }] })
  beforeEach(mockClickHouse)
  afterEach(() => setWormholeBridges([]))

  it.each([
    ['the feed', () => getRecentActivity(10, undefined, undefined, 0, 'xcm')],
    ['the caller\'s page', () => getAddressActivity(PERSON_ACCOUNT, 'xcm', 10, 0)],
  ])('is filled in when %s is next served', async (_, serve) => {
    const before = JSON.parse(JSON.stringify(await serve())) as ActivityRow[]
    expect(before.map(r => r.remoteToken)).toEqual([undefined])
    // A peer whose token is not read yet names nothing.
    setWormholeBridges([bridge(null)])
    expect((await serve())!.map(r => r.remoteToken)).toEqual([undefined])
    setWormholeBridges([bridge('zec.example')])
    const reads = statements.length
    const after = (await serve())!
    expect(after.map(r => r.remoteToken)).toEqual([peer])
    expect(statements.slice(reads).filter(q => q.includes('raw_evm_logs'))).toEqual([]) // the held rows, not a rebuild
    // Only the token is new on the wire.
    expect(JSON.parse(JSON.stringify(after))).toEqual([{ ...before[0], remoteToken: peer }])
  })

  it('is on the row from the start once they are known', () => {
    setWormholeBridges([bridge('zec.example')])
    expect(nttSendRow(leg, decodeNttExtrinsicLogs(LOGS), new Map()).remoteToken).toEqual(peer)
  })
})

describe('the list of the gateway\'s sends', () => {
  const send = (block: number): ZecGatewaySend => ({ block, event: 1, extrinsic: 2, caller: PERSON, account: PERSON_ACCOUNT, zcashAddress: ZCASH, journeyId: null })
  it('reads only the blocks near the head again, and everything after a while', async () => {
    let now = 0
    const asked: (number | null)[] = []
    const store = new ZecGatewayStore({ marginBlocks: 100, reanchorMs: 1_000, now: () => now })
    const read = (all: ZecGatewaySend[]) => async (after: number | null) => { asked.push(after); return all.filter(s => s.block > (after ?? 0)) }
    expect((await store.sends(1_000, read([send(500), send(950)]))).map(s => s.block)).toEqual([500, 950])
    expect((await store.sends(1_010, read([send(500), send(950), send(1_005)]))).map(s => s.block)).toEqual([500, 950, 1_005])
    now = 2_000
    expect((await store.sends(1_020, read([send(400), send(500), send(950)]))).map(s => s.block)).toEqual([400, 500, 950])
    expect(asked).toEqual([null, 900, null])
  })
  it('keeps the last list through a failed read, and fails without one', async () => {
    const store = new ZecGatewayStore({ marginBlocks: 100, reanchorMs: 1_000 })
    const fail = async () => { throw new Error('down') }
    await expect(store.sends(1_000, fail)).rejects.toThrow('down')
    await store.sends(1_000, async () => [send(950)])
    expect((await store.sends(1_001, fail)).map(s => s.block)).toEqual([950])
  })
})

describe('a contract\'s message under way', () => {
  const fact = {
    journeyId: JOURNEY, stage: 'sent', chain: 'polkadot:2034', sub: '', protocol: 'wormhole', origin: 'polkadot:2034', dest: 'near:mainnet',
    height: HEIGHT, timeMs: Date.parse('2026-12-22T22:19:36Z'), eventIndex: 27, txHash: '', sender: ZEC_GATEWAY, recipient: `0x${'cd'.repeat(32)}`,
    assets: [{ id: '0/GeneralIndex(1001357)', amount: '152018213' }], ok: true, detail: {}, finalized: true, dropped: false,
  } as unknown as Parameters<typeof foldJourney>[1][number]
  const journey = foldJourney(JOURNEY, [{ ...fact, assets: [{ id: '1/Parachain(2034)/GeneralIndex(0)', amount: '152018213' }] }])!

  it('is the person\'s, and says where it goes after the end it is delivered to', () => {
    const who = accountRef(PERSON_ACCOUNT)
    const onward = { contract: accountRef(GATEWAY_ACCOUNT), chain: 'Zcash', account: null }
    expect(flightRow(journey, new Map(), undefined, { who, onward })).toMatchObject({ who: { accountId: PERSON_ACCOUNT }, destChain: 'NEAR', onward: { chain: 'Zcash' } })
    expect(flightRow(journey, new Map())!.who!.accountId).toBe(GATEWAY_ACCOUNT)
  })
  // The block that holds a fresh send is not final yet, so nothing of it is indexed.
  describe('before its block is indexed', () => {
    beforeEach(mockClickHouse)
    const request = { nttMessageId: `0x${'76'.padStart(64, '0')}`, request: { contract: withdraw.contract, topics: withdraw.topics, data: withdraw.data } }
    const fresh = (over: Record<string, unknown> = {}) => foldJourney(`${JOURNEY}9`, [{
      ...fact, journeyId: `${JOURNEY}9`, dest: 'near:397', height: HEIGHT + 60, recipient: `0x${createHash('sha256').update(NEAR_ACCOUNT).digest('hex')}`, detail: request, ...over,
    } as typeof fact])!
    const sendOf = async (j: ReturnType<typeof fresh>) => (await contractSends(client, [j])).get(j.id)

    it('is the caller\'s from the log kept with the send', async () => {
      expect(await sendOf(fresh())).toMatchObject({ who: { accountId: accountRef(`0x45544800${PERSON.slice(2)}${'0'.repeat(16)}`).accountId }, onward: { contract: { accountId: GATEWAY_ACCOUNT }, chain: 'Zcash', account: { address: ZCASH } } })
    })
    it('names nobody, and not the contract, when no log says who asked', async () => {
      const swap = `0x${XCSWAP_EMITTER_ACCOUNT.slice(10, 50)}`
      for (const over of [{ detail: {} }, { assets: [{ id: 'x', amount: '1' }] }, { recipient: `0x${'cd'.repeat(32)}` }, { sender: swap }]) {
        const j = fresh(over)
        const send = await sendOf(j)
        expect(send).toMatchObject({ who: null, onward: { chain: null, account: null } })
        const row = flightRow({ ...j, assets: journey.assets }, new Map(), undefined, send)!
        expect(row.who).toBeNull()
      }
    })
    it('is the contract\'s once the block is indexed and still names nobody', async () => {
      expect(await sendOf(fresh({ detail: {}, height: HEIGHT }))).toBeUndefined()
    })
    it('leaves a person\'s own send alone', async () => {
      expect(await sendOf(fresh({ sender: PERSON }))).toBeUndefined()
    })
  })
  it('of a swap names the swap\'s recipient, and only the caller while that is unknown', () => {
    const contract = `0x45544800${'2c'.repeat(20)}${'0'.repeat(16)}`
    const swap = { type: 'xcswap', who: accountRef(PERSON_ACCOUNT), xcswapDestChainName: 'Bitcoin', xcswapRecipient: 'bc1qexample', xcswapRecipientUrl: 'https://mempool.space/address/bc1qexample', xcswapStatus: 'SUCCESS' } as ActivityRow
    expect(swapSend(swap, contract)).toMatchObject({ who: { accountId: PERSON_ACCOUNT }, onward: { contract: { accountId: contract }, chain: 'Bitcoin', account: { address: 'bc1qexample' }, status: 'SUCCESS' } })
    expect(swapSend({ ...swap, xcswapDestChainName: null, xcswapRecipient: null }, contract)!.onward).toMatchObject({ chain: null, account: null })
    expect(swapSend({ ...swap, type: 'xcm' }, contract)).toBeNull()
  })
})

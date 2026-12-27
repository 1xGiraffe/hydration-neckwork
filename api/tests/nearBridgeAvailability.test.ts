import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The backing monitor names a NEAR peer (Wormhole carries it as sha256 of the
// manager account) through `nearManagerNames`. On 2026-11-07 a restarted api
// asked FastNear to discover the managers, got 429s, and read NEAR as
// unreadable; these pin that the known managers never depend on FastNear and
// that a rate-limited FastNear is left alone until it says it is ready.

// The peer handles the live ZEC and wNEAR assets register for NEAR.
const ZEC_PEER = 'ca4092420316d55cfbb9a479ca23fdf0f5a0864a80c755b46e071c834fbf3976'
const WNEAR_PEER = 'd473056b88c2062503ea1425bdea8e87609e3d499b3b4d1809e440df2d7cb9e3'

const tooMany = (retryAfter?: string) => new Response('rate limited', {
  status: 429,
  headers: retryAfter ? { 'retry-after': retryAfter } : {},
})

// Module state (the manager index, the backoff) is per process, so every case
// starts from a fresh import, the way a restarted api does.
async function freshBridge() {
  vi.resetModules()
  return await import('../src/services/nearBridge.ts')
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('nearManagerNames without FastNear', () => {
  it('names the pinned ZEC and wNEAR managers in a fresh process whose discovery is rate-limited', async () => {
    const fetch = vi.fn(async () => tooMany())
    vi.stubGlobal('fetch', fetch)
    const { nearManagerNames } = await freshBridge()
    const names = await nearManagerNames()
    expect(names.get(ZEC_PEER)).toBe('ntt-zec.hydration-whm.near')
    expect(names.get(WNEAR_PEER)).toBe('ntt-near.hydration-whm.near')
    expect(fetch).toHaveBeenCalled()
  })
})

describe('FastNear backoff', () => {
  it('sends nothing to FastNear again until its Retry-After has passed', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-07T13:24:00Z') })
    const fetch = vi.fn(async () => tooMany('120'))
    vi.stubGlobal('fetch', fetch)
    const { nearManagerNames } = await freshBridge()
    await nearManagerNames()
    const afterFirst = fetch.mock.calls.length
    expect(afterFirst).toBe(1)

    // Every backing cycle asks again; none of them may reach FastNear inside the window.
    vi.setSystemTime(Date.parse('2026-11-07T13:25:59Z'))
    await nearManagerNames()
    expect(fetch.mock.calls.length).toBe(afterFirst)

    vi.setSystemTime(Date.parse('2026-11-07T13:26:01Z'))
    await nearManagerNames()
    expect(fetch.mock.calls.length).toBe(afterFirst + 1)
  })

  it('backs off on its own when a 429 names no Retry-After, longer each time', async () => {
    const start = Date.parse('2026-11-07T13:24:00Z')
    vi.useFakeTimers({ now: start })
    const fetch = vi.fn(async () => tooMany())
    vi.stubGlobal('fetch', fetch)
    const { nearManagerNames } = await freshBridge()
    await nearManagerNames()
    expect(fetch.mock.calls.length).toBe(1)

    // Inside the first window: nothing sent.
    vi.setSystemTime(start + 29_000)
    await nearManagerNames()
    expect(fetch.mock.calls.length).toBe(1)

    // After it: one more try, which is refused again and doubles the wait.
    vi.setSystemTime(start + 31_000)
    await nearManagerNames()
    expect(fetch.mock.calls.length).toBe(2)
    vi.setSystemTime(start + 31_000 + 59_000)
    await nearManagerNames()
    expect(fetch.mock.calls.length).toBe(2)
    vi.setSystemTime(start + 31_000 + 61_000)
    await nearManagerNames()
    expect(fetch.mock.calls.length).toBe(3)
  })
})

describe('a first read FastNear refuses halfway', () => {
  const ZEC = 'ntt-zec.hydration-whm.near'
  const start = Date.parse('2026-12-23T00:12:00Z')
  const credit = (n: number) => ({
    transaction: { hash: `Tx${n}`, signer_id: 'relayer.near', receiver_id: ZEC, actions: [] },
    receipts: [{ execution_outcome: { block_height: n, block_timestamp: start * 1e6, outcome: { executor_id: ZEC,
      logs: [`EVENT_JSON:{"standard":"whm-ntt","version":"1.0.0","event":"transfer_received","data":[{"account":"c${n}.near","amount":"${n}","source_chain":73,"wormhole_sequence":${n}}]}`] } } }],
  })
  const paid = (bridge: { nearSendDestination: (r: string, a: string, id: string) => { payout?: { txHash: string } | null } | null }, n: number) =>
    bridge.nearSendDestination(createHash('sha256').update(`c${n}.near`).digest('hex'), String(n), `73/${'0'.repeat(64)}/${n}`)?.payout?.txHash

  it('keeps what was answered, waits although the refusal says 0, and goes on from there', async () => {
    vi.useFakeTimers({ now: start, toFake: ['Date'] })
    const all = Array.from({ length: 30 }, (_, i) => i + 1), asked: string[][] = []
    let refuse = true
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as { account_id?: string; desc?: boolean; tx_hashes?: string[] }
      if (body.tx_hashes) {
        asked.push(body.tx_hashes)
        if (asked.length === 2 && refuse) return tooMany('0')
        return Response.json({ transactions: body.tx_hashes.map(h => credit(Number(h.slice(2)))) })
      }
      const list = (body.desc ? [...all].reverse() : all).map(n => ({ transaction_hash: `Tx${n}`, tx_block_height: n }))
      return Response.json({ account_txs: body.account_id === ZEC ? list : [] })
    }))
    const bridge = await freshBridge()
    paid(bridge, 1)
    await vi.waitFor(() => expect(paid(bridge, 20)).toBe('Tx20'))
    await vi.waitFor(() => expect(asked).toHaveLength(2)) // the refused read comes after the answered one is shown
    await new Promise(r => setTimeout(r, 20)) // and its refusal is taken in before the clock moves
    expect(paid(bridge, 21)).toBeUndefined()

    refuse = false
    vi.setSystemTime(start + 25_000) // another sync is due, but the refusal still holds
    paid(bridge, 21)
    await new Promise(r => setTimeout(r, 20))
    expect(asked).toHaveLength(2)

    vi.setSystemTime(start + 60_000)
    await vi.waitFor(() => expect(paid(bridge, 30)).toBe('Tx30'))
    expect(asked[2]).toEqual(all.slice(20).map(n => `Tx${n}`))
  })
})

describe('a payout FastNear does not flag as an event log', () => {
  it('is read all the same, and names the send it settles', async () => {
    const credit = {
      transaction: { hash: 'PayoutHash', signer_id: 'relayer.near', receiver_id: 'ntt-near.hydration-whm.near', actions: [] },
      receipts: [{ execution_outcome: { block_height: 100, block_timestamp: 1_797_643_943_952_321_800, outcome: {
        executor_id: 'ntt-near.hydration-whm.near',
        logs: ['EVENT_JSON:{"standard":"whm-ntt","version":"1.0.0","event":"transfer_received","data":[{"account":"a.near","amount":"1500000","source_chain":73,"wormhole_sequence":138}]}'],
      } } }],
    }
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as { account_id?: string; is_event_log?: boolean }
      if (url.endsWith('/v0/transactions')) return Response.json({ transactions: [credit] })
      const listed = body.account_id === 'ntt-near.hydration-whm.near' && !body.is_event_log
      return Response.json({ account_txs: listed ? [{ transaction_hash: 'PayoutHash', tx_block_height: 99 }] : [] })
    }))
    const { nearAccountOfHash, nearSendDestination } = await freshBridge()
    const recipient = createHash('sha256').update('a.near').digest('hex')
    const id = `73/${'0'.repeat(64)}/138`
    // The first ask is a miss that starts the read.
    expect(nearSendDestination(recipient, '15', id)).toBeNull()
    expect(nearAccountOfHash(recipient)).toMatchObject({ url: null, label: expect.stringMatching(/^account hash /) })
    await vi.waitFor(() => expect(nearSendDestination(recipient, '15', id)?.payout).toEqual({ txHash: 'PayoutHash', height: 100, atMs: 1_797_643_943_952 }))
    // The next transfer of that account is named from the start.
    expect(nearAccountOfHash(`0x${recipient}`)).toMatchObject({ address: 'a.near' })
    expect(nearAccountOfHash(createHash('sha256').update('zcash-connector.bridge.near').digest('hex'))).toBeNull()
  })
})

describe('a payout FastNear serves before all of its receipts have run', () => {
  const ZEC = 'ntt-zec.hydration-whm.near'
  const event = 'EVENT_JSON:{"standard":"whm-ntt","version":"1.0.0","event":"transfer_received","data":[{"account":"b.near","amount":"152018213","source_chain":73,"wormhole_sequence":120}]}'
  const recipient = createHash('sha256').update('b.near').digest('hex')
  const id = `73/${'0'.repeat(64)}/120`
  const start = Date.parse('2026-12-22T22:20:26Z')
  const receipt = (receiptId: string, next: string[], logs: string[] = []) => ({
    receipt: { receipt_id: receiptId },
    execution_outcome: { block_height: 143, block_timestamp: start * 1e6, outcome: { executor_id: ZEC, logs, receipt_ids: next } },
  })
  const tx = (receipts: unknown[]) => ({
    transaction: { hash: 'PayoutHash', signer_id: 'relayer.near', receiver_id: ZEC, actions: [] },
    execution_outcome: { block_height: 140, block_timestamp: start * 1e6, outcome: { receipt_ids: ['r1'] } },
    receipts,
  })
  const early = tx([receipt('r1', ['r2'])])
  const whole = tx([receipt('r1', ['r2']), receipt('r2', [], [event])])
  const answering = (answers: unknown[][]) => {
    let asked = 0
    const fetch = vi.fn(async (url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as { account_id?: string }
      if (url.endsWith('/v0/transactions')) return Response.json({ transactions: answers[Math.min(asked++, answers.length - 1)] })
      return Response.json({ account_txs: body.account_id === ZEC ? [{ transaction_hash: 'PayoutHash', tx_block_height: 140 }] : [] })
    })
    vi.stubGlobal('fetch', fetch)
    return () => asked
  }

  it('asks for it again until the credit is there', async () => {
    vi.useFakeTimers({ now: start, toFake: ['Date'] })
    const asked = answering([[early], [whole]])
    const { nearSendDestination } = await freshBridge()
    expect(nearSendDestination(recipient, '152018213', id)).toBeNull()
    await vi.waitFor(() => expect(asked()).toBe(1))
    await new Promise(r => setTimeout(r, 20))
    expect(nearSendDestination(recipient, '152018213', id)).toBeNull()
    vi.setSystemTime(start + 25_000)
    await vi.waitFor(() => expect(nearSendDestination(recipient, '152018213', id)?.payout?.txHash).toBe('PayoutHash'))
  })

  it('counts one credit when an answer holds the transaction twice', async () => {
    vi.useFakeTimers({ now: start, toFake: ['Date'] })
    // The copies differ in how far the transaction had run, the credit being in both.
    const later = tx([receipt('r1', ['r2']), receipt('r2', ['r3'], [event])])
    answering([[later, tx([receipt('r1', ['r2']), receipt('r2', ['r3'], [event]), receipt('r3', [])])]])
    const { nearSendDestination } = await freshBridge()
    expect(nearSendDestination(recipient, '152018213', id)).toBeNull()
    await vi.waitFor(() => expect(nearSendDestination(recipient, '152018213', id)?.payout?.txHash).toBe('PayoutHash'))
  })

  it('takes a transaction as it stands once no more of it will come', async () => {
    const { wholeTransactions } = await freshBridge()
    expect(wholeTransactions([early as never], start + 60_000)).toEqual([])
    expect(wholeTransactions([early as never], start + 11 * 60_000)).toEqual([early])
  })
})

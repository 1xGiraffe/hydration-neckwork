import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import type { ClickHouseClient } from '../src/db/client.ts'
import { initExplorerService, routedV3Swappers, v3RoutedKey } from '../src/services/explorerService.ts'
import type { V3Activity } from '../src/services/uniswapV3Service.ts'

const src = readFileSync(new URL('../src/services/explorerService.ts', import.meta.url), 'utf8')

// A v3 Swap log inside a Router route is that route's hop, not a second trade. The
// route already renders one row (swap_activity's Router.Executed), so admitting the
// log too shows one fill twice — and it did, for every route executed from a block
// HOOK rather than an extrinsic.
//
// Runtime 443's DCA intents settle in a hook: their events carry a null
// extrinsic_index, and so does the pool log. The suppression keyed on
// (block, extrinsic) and skipped any act without an extrinsic, so those hops were
// never even tested — the global feed showed the hop beside the route while the
// block page, which filters differently, showed only the route. That is the
// classification asymmetry AGENTS.md forbids across surfaces.
describe('v3 routed-hop suppression is null-safe', () => {
  it('keys a hookless act on a sentinel rather than dropping it', () => {
    expect(v3RoutedKey(14912059, 2)).toBe('14912059:2')
    // Null collapses onto the sentinel uniswap_v3_legs already uses, on BOTH sides
    // of the join: SQL's null never equals null, so an un-sentinelled tuple matches
    // nothing at all and every hop survives.
    expect(v3RoutedKey(14912059, null)).toBe('14912059:4294967295')
  })

  it('tests every swap act for being routed, not only the extrinsic-indexed ones', () => {
    // The bug was a filter, not a query: acts without an extrinsic never reached
    // the lookup, so no amount of fixing the SQL alone would have helped.
    expect(src).toContain("routedV3SwapExtrinsics(acts.filter(a => a.kind === 'swap').map(a => [a.blockHeight, a.extrinsicIndex]))")
    expect(src).not.toContain("a.kind === 'swap' && a.extrinsicIndex != null")
  })

  it('collapses null on the SQL side too, so the tuple can match a hookless route', () => {
    expect(src).toContain('(block_height, ifNull(extrinsic_index, ${NO_EXTRINSIC})) IN (${tuples})')
    expect(src).toContain('const NO_EXTRINSIC = 4294967295')
  })

  it('suppresses by the shared key on both sides of the comparison', () => {
    expect(src).toContain("if (a.kind === 'swap' && routed.has(v3RoutedKey(a.blockHeight, a.extrinsicIndex))) continue")
  })

  // The pool's own reading is the one where a routed hop is NOT plumbing: it is a
  // swap in that pool whatever routed it, and the route's own row belongs to the
  // swapper, whom a pool scope never holds. Suppressing it there emptied the page
  // of the only live v3 pool entirely. That reading is the pool contract's scoped
  // feed, which the pool page reads through — so hops are kept exactly where the
  // scope holds a pool, and stay suppressed on every other scope and on the
  // global, asset and account feeds.
  it('keeps routed hops for a scoped pool, and only there', () => {
    expect(src).toContain('v3ActivityRows(acts, prices, venues != null && venues.pools.length > 0)')
    // The pool page is that scope, not a reading of its own.
    expect(src).toContain("getRecentV3Rows('all', limit, undefined, undefined, 0, {}, { accounts: [poolAccount] })")
    expect(src).toContain('keepRoutedHops ? new Set<string>() : routedV3SwapExtrinsics(')
  })
})

// Where a routed hop is kept it must name the account whose route it was. The
// pool's Swap log names only contracts — its recipient on a routed hop is the
// router's own account — so a row built from the log alone credited every swap in
// the pool to "Pallet Pot" (all 25 rows of it).
describe('a kept routed hop names its owner, not the router', () => {
  it('matches the owner off the Swapped3 leg the same hop emitted', () => {
    expect(src).toContain("JSONExtractString(args_json, 'swapper') AS swapper")
    expect(src).toContain("JSONExtractString(args_json, 'fillerType', '__kind') = 'UniswapV3'")
  })

  // Block + extrinsic is not enough: these routes run in a hook, so several share
  // one block with a null extrinsic. The input amount is what tells them apart —
  // the same key uniswap_v3_legs already matches on.
  it('keys on the input amount, not the block alone', () => {
    expect(src).toContain('out.set(`${v3RoutedKey(r.block_height, r.extrinsic_index)}:${r.amount_in}`, r.swapper)')
    expect(src).toContain('routedSwappers.get(`${v3RoutedKey(a.blockHeight, a.extrinsicIndex)}:${a.amountIn}`)')
  })

  it('prefers the route owner over the log recipient', () => {
    expect(src).toContain('const who = routedWho ?? a.whoAccountId ??')
  })

  // Everywhere else the hop is suppressed, so the lookup is wasted.
  it('only runs the lookup where routed hops are kept', () => {
    expect(src).toContain('keepRoutedHops ? routedV3Swappers(acts) : Promise.resolve(new Map<string, string>())')
  })
})

describe('the owner of a kept hop is read from its leg, and from raw_events until the leg has it', () => {
  const POOL = `0x${'5c'.repeat(20)}`
  const ROUTER = `0x${'c0'.repeat(32)}`
  const [ALICE, BOB] = ['a1', 'b0'].map(b => `0x${b.repeat(32)}`)
  interface Leg { block: number; ext: number | null; amount: string; swapper: string; opKey: string }
  const swap = (blockHeight: number, extrinsicIndex: number | null, amountIn: string) => (
    { kind: 'swap', blockHeight, extrinsicIndex, amountIn, pool: POOL, timestamp: '2026-12-01 10:00:00' }) as V3Activity
  // Answers the two reads from their own tables, the leg read under the filter it states.
  const read = async (acts: V3Activity[], legs: Leg[], events: Omit<Leg, 'opKey'>[]) => {
    const asked: number[][] = []
    initExplorerService({
      query: async ({ query, query_params }: { query: string; query_params: { blocks: number[] } }) => ({
        json: async () => {
          if (query.includes('price_data.pool_swap_legs')) {
            expect(query).toContain("AND leg_kind = 'in' AND NOT startsWith(op_key, 'evm:')")
            return legs.filter(l => !l.opKey.startsWith('evm:')).map(l => ({ block_height: l.block, extrinsic_index: l.ext, swapper: l.swapper, amount_in: l.amount }))
          }
          asked.push(query_params.blocks)
          return events.filter(e => query_params.blocks.includes(e.block)).map(e => ({ block_height: e.block, extrinsic_index: e.ext, swapper: e.swapper, amount_in: e.amount }))
        },
      }),
    } as unknown as ClickHouseClient)
    return { owners: await routedV3Swappers(acts), asked: asked.flat() }
  }

  it('asks raw_events for nothing the legs answer, two routes of one hook block included', async () => {
    const { owners, asked } = await read([swap(100, null, '7'), swap(100, null, '9')], [
      { block: 100, ext: null, amount: '7', swapper: ALICE, opKey: '11' },
      { block: 100, ext: null, amount: '9', swapper: BOB, opKey: '12' },
    ], [])
    expect([...owners]).toEqual([[`${v3RoutedKey(100, null)}:7`, ALICE], [`${v3RoutedKey(100, null)}:9`, BOB]])
    expect(asked).toEqual([])
  })

  it('names the owner of a hop whose leg is not written, or was written before the hop event', async () => {
    const { owners, asked } = await read([swap(103, 2, '5'), swap(102, 2, '5'), swap(101, 2, '5')], [
      { block: 101, ext: 2, amount: '5', swapper: ALICE, opKey: '11' },
      { block: 102, ext: 2, amount: '5', swapper: ROUTER, opKey: 'evm:102:34' },
    ], [{ block: 102, ext: 2, amount: '5', swapper: BOB }, { block: 103, ext: 2, amount: '5', swapper: ALICE }])
    expect([101, 102, 103].map(h => owners.get(`${v3RoutedKey(h, 2)}:5`))).toEqual([ALICE, BOB, ALICE])
    expect(asked).toEqual([103, 102])
  })

  it('reads a block again when only one of its hops has a leg', async () => {
    const { owners, asked } = await read([swap(100, null, '7'), swap(100, null, '9')],
      [{ block: 100, ext: null, amount: '7', swapper: ALICE, opKey: '11' }],
      [{ block: 100, ext: null, amount: '7', swapper: ALICE }, { block: 100, ext: null, amount: '9', swapper: BOB }])
    expect(owners.get(`${v3RoutedKey(100, null)}:9`)).toBe(BOB)
    expect(asked).toEqual([100])
  })

  it('leaves a direct swap to the account its log names', async () => {
    const { owners } = await read([swap(100, 4, '7')], [{ block: 100, ext: 4, amount: '7', swapper: ALICE, opKey: 'evm:100:34' }], [])
    expect(owners.size).toBe(0)
  })
})

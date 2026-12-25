import { describe, expect, it } from 'vitest'
import {
  accountBorrowInterestSql,
  assetReserveMintsSql,
  distributeUsd1e12,
  externalBorrowWeights,
  loadBorrowWeights,
  loadWindowBorrowWeights,
} from '../src/services/borrowAttribution.ts'
import { HOLLAR_RESERVE_ADDRESS, attributablePayerSql, internalPayerFlagSql } from '../src/services/revenueStreams.ts'

describe('accountBorrowInterestSql', () => {
  const sql = accountBorrowInterestSql()

  it('uses RAY in string form and FINAL on every ReplacingMergeTree source', () => {
    expect(sql).toContain("toUInt256('1000000000000000000000000000')")
    expect(sql).not.toMatch(/1e27|10 \*\* 27/)
    // A table alias may sit between the name and FINAL, but FINAL may not go
    // missing: without it a replayed range double-counts every delta.
    expect(sql).toMatch(/atoken_scaled_deltas_by_contract(\s+AS\s+\w+)?\s+FINAL/)
    expect(sql).toMatch(/atoken_reserve_map(\s+AS\s+\w+)?\s+FINAL/)
    expect(sql).toMatch(/atoken_scaled_anchor(\s+AS\s+\w+)?\s+FINAL/)
  })

  it('scopes to the reserve debt-token set from atoken_reserve_map', () => {
    // 38 contracts emit Mint chain-wide; an unscoped read would count random
    // ERC-20s as debt.
    expect(sql).toContain("vdebt != ''")
    expect(sql).toContain('lower(asset_address) IN {reserves:Array(String)}')
    expect(sql).toMatch(/IN \(SELECT contract FROM vdebts\)/)
  })

  it('applies the anchor only to windows that start after it', () => {
    // Pre-B0 windows reconstruct from deltas alone (the measured-fidelity
    // recipe); adding the B0 anchor to them would double the opening balance.
    expect(sql).toContain('< w.s AS anchored')
    expect(sql).toContain('WHERE m.anchored')
    expect(sql).toContain('block_height > (SELECT b FROM b0)')
  })

  it('books principal flows with the exact atoken_scaled_deltas event semantics', () => {
    // Mint.value INCLUDES balanceIncrease, Burn.value EXCLUDES it — the same
    // convention the atoken_scaled_deltas MVs in
    // clickhouse/schema/003_materialized_views.sql apply; mixing them up
    // misattributes every repayment's realized interest as principal.
    expect(sql).toMatch(/Mint',[\s\S]*value[\s\S]*-[\s\S]*balanceIncrease/)
    expect(sql).toMatch(/value[\s\S]*\+[\s\S]*balanceIncrease/)
  })

  it('maps holders to the ETH-mapped substrate account form and clamps dust negatives', () => {
    expect(sql).toContain("concat('0x45544800', substring(lower(holder), 3), '0000000000000000')")
    expect(sql).toContain('greatest(')
  })

  it('blanks protocol-internal holders through the shared payer predicate', () => {
    // The revenue streams and this surface must recognise the SAME protocol
    // actors — pallet accounts (here in their ETH-mapped form, since a pallet
    // holding debt does so through its truncated H160) and the runtime
    // executor. They still weigh (conservation), but never appear as payers.
    // Restating the rule here is how the two silently drifted apart before.
    expect(sql).toContain(attributablePayerSql('mapped'))
    expect(sql).toContain("startsWith(mapped, '0x455448006d6f646c')")
    // The executor's H160 mapped back is exactly the account the streams list.
    expect(sql).toContain('0x45544800000000000000000000000000000000000000090a0000000000000000')
  })
})

describe('loadBorrowWeights', () => {
  const RAY = 10n ** 27n
  const E18 = 10n ** 18n
  const VDEBT = '0x342923782ccaebf9c38dd9cb40436e82c42c73b5'
  const mapped = (h160: string) => `0x45544800${h160.slice(2)}0000000000000000`
  const LOOP = `0x${'b0'.repeat(20)}`
  const BORROWER = `0x${'c0'.repeat(20)}`
  const START = 1_000_000
  const log = (over: Record<string, string>) => ({ c: VDEBT, h: LOOP, b: '10', e: '0', ts: String(START - 60), k: 'Mint', v: '0', bi: '0', i: '0', po: '0', pn: '0', ...over })
  const client = {
    query: async ({ query }: { query: string }) => ({
      json: async () => {
        if (query.includes('rev:borrow-weights:index-bounds')) return [{ contract: VDEBT, idx0: RAY.toString(), idx1: (RAY * 11n / 10n).toString() }]
        // 1,000 HOLLAR of debt each, over a 10 % index move.
        if (query.includes('-- rev:borrow-weights')) return [
          { w: 1, account: '', internal: 1, interest: (100n * E18).toString() },
          { w: 1, account: mapped(LOOP), internal: 0, interest: (100n * E18).toString() },
          { w: 1, account: mapped(BORROWER), internal: 0, interest: (100n * E18).toString() },
        ]
        if (query.includes('-- hollar:discounts')) return [
          log({ k: 'DiscountPercentUpdated', pn: '9000' }),
          log({ e: '1', v: (1000n * E18).toString(), i: RAY.toString() }),
        ]
        return []
      },
    }),
  } as never

  it('weighs a discounted HOLLAR borrower by the interest they pay, not the full rate', async () => {
    const w = await loadBorrowWeights(client, HOLLAR_RESERVE_ADDRESS, START, START + 3_600)
    expect(w.map(x => x.weight)).toEqual([100n * E18, 10n * E18, 100n * E18])
    // Another reserve has no discount.
    const other = await loadBorrowWeights(client, '0xother', START, START + 3_600)
    expect(other.map(x => x.weight)).toEqual([100n * E18, 100n * E18, 100n * E18])
  })

  it('leaves the Treasury out of an external split though its name is blanked', async () => {
    const w = await externalBorrowWeights(client, HOLLAR_RESERVE_ADDRESS, START, START + 3_600)
    expect(w.map(x => x.account)).toEqual([mapped(LOOP), mapped(BORROWER)])
    // The flag is read off the holder itself, not off the blanked name.
    expect(accountBorrowInterestSql()).toContain(`${internalPayerFlagSql('mapped')} AS internal`)
  })
})

describe('loadWindowBorrowWeights', () => {
  it('reads every window in one statement and hands each its own rows', async () => {
    const seen: Array<Record<string, unknown>> = []
    const client = {
      query: async ({ query_params }: { query_params: Record<string, unknown> }) => {
        seen.push(query_params)
        return { json: async () => [
          { w: 1, account: 'a', internal: 0, interest: '1' },
          { w: 3, account: 'a', internal: 1, interest: '2' },
          { w: 3, account: 'b', internal: 0, interest: '3' },
        ] }
      },
    } as never
    const windows = [{ reserve: '0x1', start: 0, end: 60 }, { reserve: '0x1', start: 60, end: 120 }, { reserve: '0x2', start: 0, end: 120 }]
    expect(await loadWindowBorrowWeights(client, windows)).toEqual([
      [{ account: 'a', internal: false, weight: 1n }],
      [],
      [{ account: 'a', internal: true, weight: 2n }, { account: 'b', internal: false, weight: 3n }],
    ])
    expect(seen).toEqual([{
      reserves: ['0x1', '0x1', '0x2'],
      starts: ['1970-01-01 00:00:00', '1970-01-01 00:01:00', '1970-01-01 00:00:00'],
      ends: ['1970-01-01 00:01:00', '1970-01-01 00:02:00', '1970-01-01 00:02:00'],
    }])
    expect(await loadWindowBorrowWeights(client, [])).toEqual([])
    expect(seen).toHaveLength(1)
  })

  it('bounds each window by its own times, not by the range the windows share', () => {
    const sql = accountBorrowInterestSql()
    expect(sql).toContain('WHERE d.block_timestamp < m.e')
    expect(sql).toContain('WHERE f.ts >= m.s AND f.ts < m.e')
    expect(sql).toContain('i.block_timestamp <= m.e')
  })
})

describe('assetReserveMintsSql', () => {
  it('windows each mint against the previous mint on the same reserve', () => {
    const sql = assetReserveMintsSql()
    expect(sql).toContain("event_name = 'MintedToTreasury'")
    expect(sql).toContain('lagInFrame')
    expect(sql).toContain('PARTITION BY reserve')
    // Epoch default: a reserve's first mint attributes over its whole history.
    expect(sql).toContain('toDateTime(0)')
  })
})

describe('distributeUsd1e12', () => {
  it('conserves the total exactly under floor rounding', () => {
    const total = 1_000_000_000_001n // an amount no 3-way split divides evenly
    const shares = distributeUsd1e12(total, [
      { account: 'a', weight: 1n },
      { account: 'b', weight: 1n },
      { account: 'c', weight: 1n },
    ])
    const sum = [...shares.values()].reduce((x, y) => x + y, 0n)
    expect(sum).toBe(total)
    expect(shares.size).toBe(3)
  })

  it('is proportional to the weights', () => {
    const shares = distributeUsd1e12(100n, [
      { account: 'a', weight: 3n },
      { account: 'b', weight: 1n },
    ])
    expect(shares.get('a')).toBe(75n)
    expect(shares.get('b')).toBe(25n)
  })

  it('attributes a weightless total to the empty account, never scaling it onto payers', () => {
    const shares = distributeUsd1e12(500n, [])
    expect(shares.get('')).toBe(500n)
    const zeroWeights = distributeUsd1e12(500n, [{ account: 'a', weight: 0n }])
    expect(zeroWeights.get('')).toBe(500n)
    expect(zeroWeights.has('a')).toBe(false)
  })

  it('accumulates repeated accounts and drops non-positive totals', () => {
    const shares = distributeUsd1e12(10n, [
      { account: 'a', weight: 1n },
      { account: 'a', weight: 1n },
    ])
    expect(shares.get('a')).toBe(10n)
    expect(distributeUsd1e12(0n, [{ account: 'a', weight: 1n }]).size).toBe(0)
  })
})

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const explorerService = readFileSync(new URL('../src/services/explorerService.ts', import.meta.url), 'utf8')

const fn = (name: string) => {
  const at = explorerService.search(new RegExp(`(export )?async function ${name}\\(`))
  expect(at, name).toBeGreaterThan(-1)
  return explorerService.slice(at, explorerService.indexOf('\n}\n', at))
}

// ClickHouse resolves a name in WHERE to a SELECT alias before the column it
// shadows. Aliasing `coalesce(signer, effective_signer) AS signer` in the select
// that filters `signer IN (…)` turned the account's signer test into a test on
// the coalesce, which the signers' bloom-filter index cannot answer: an account's
// extrinsics page read the whole raw_extrinsics table (42M rows, 1 GiB) for its
// 25 rows, against 0.7M rows and 20 MiB with the column read as itself. Same rows.
describe('the extrinsic lists filter the signer columns, not an alias over them', () => {
  for (const name of ['getAccountExtrinsics', 'getRecentExtrinsics']) {
    it(name, () => {
      const body = fn(name)
      expect(body).not.toMatch(/coalesce\(signer, effective_signer\) AS signer\b/)
      expect(body).toContain('coalesce(signer, effective_signer) AS coalesced_signer')
      expect(body).toContain('.map(({ coalesced_signer, ...row }) => ({ ...row, signer: coalesced_signer }))')
    })
  }

  it('a filter on raw_extrinsics names both raw columns', () => {
    expect(explorerService).toContain('return `AND (signer IN (${list}) OR effective_signer IN (${list})) ${extrinsicCallResultSql(filters)}`')
  })
})

// raw_extrinsics is ordered by block, so an account's extrinsics are ranked and counted
// over the account-first extrinsics_by_signer; only the page's own rows are then read by
// their (block, extrinsic) key. One predicate serves both, so the pager's total and its
// pages cannot read a filter two ways.
describe('an account\'s signed extrinsics are found account-first', () => {
  it('the keys carry the account, the window and the call/result filters', () => {
    const at = explorerService.indexOf('function signedExtrinsicKeysSql(')
    const keys = explorerService.slice(at, explorerService.indexOf('\n}\n', at))
    expect(keys).toContain('FROM price_data.extrinsics_by_signer')
    expect(keys).toContain('WHERE account IN (${list}) AND ${bound} ${extrinsicCallResultSql(filters)}')
  })

  it('the page pages the deduplicated keys, and the raw read is by those keys alone', () => {
    const body = fn('getAccountExtrinsics')
    const query = body.slice(body.indexOf('FROM price_data.raw_extrinsics'), body.indexOf('query_params: {'))
    const inner = query.slice(query.indexOf('IN ('), query.indexOf('OFFSET {branchOffset:UInt32})'))
    expect(query).toMatch(/^FROM price_data\.raw_extrinsics\s+WHERE \(block_height, extrinsic_index\) IN \(\s+SELECT block_height, extrinsic_index \$\{signedExtrinsicKeysSql\(list, bound, filters\)\}/)
    expect(inner).toMatch(/ORDER BY block_height DESC, extrinsic_index DESC\s+LIMIT 1 BY block_height, extrinsic_index\s+LIMIT \{branchLimit:UInt32\}/)
    // A row window outside the keys would cut the page a second time.
    expect(query.match(/\bOFFSET\b/g)).toHaveLength(1)
  })

  it('the total counts distinct extrinsics over the same keys', () => {
    expect(fn('countAccountExtrinsics')).toContain('`SELECT uniqExact((block_height, extrinsic_index)) AS c ${signedExtrinsicKeysSql(list, bound, filters)}`')
  })
})

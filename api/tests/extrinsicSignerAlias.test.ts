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

  it('the account list still filters both raw columns', () => {
    expect(explorerService).toContain('return `AND (signer IN (${list}) OR effective_signer IN (${list})) ${call} ${result}`')
  })
})

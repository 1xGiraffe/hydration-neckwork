import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { attachBlockSpecVersions } from '../src/services/explorerService.ts'

const explorerService = readFileSync(new URL('../src/services/explorerService.ts', import.meta.url), 'utf8')

const fn = (name: string) => {
  const at = explorerService.search(new RegExp(`(export )?async function ${name}[<(]`))
  expect(at, name).toBeGreaterThan(-1)
  return explorerService.slice(at, explorerService.indexOf('\n}\n', at))
}

// A failed extrinsic's error is named by its block's runtime, so every extrinsic
// list carries the block's spec_version. Joined inside the page's statement, the
// block table was the hash join's right side and nothing in the page's WHERE
// narrows it: every account page read all of it (18.7M rows, ~90 MiB) for 25
// rows. The lists read the page alone, then the spec versions of the page's own
// blocks by key.
describe('the extrinsic lists read their spec versions for the page\'s own blocks', () => {
  for (const name of ['getAccountExtrinsics', 'getRecentExtrinsics']) {
    it(name, () => {
      const body = fn(name)
      expect(body).not.toMatch(/JOIN price_data\.blocks/)
      expect(body).toContain('return withBlockSpecVersions(page)')
    })
  }

  it('reads them by the page\'s heights', () => {
    const body = fn('withBlockSpecVersions')
    expect(body).toContain('WHERE block_height IN {heights:Array(UInt32)} GROUP BY block_height')
  })

  // The LEFT JOIN it replaces gave a row whose block is missing spec version 0.
  it('attaches each row its block\'s version, 0 where the block is missing', () => {
    const rows = [{ block_height: 10, extrinsic_index: 1 }, { block_height: 11, extrinsic_index: 0 }, { block_height: 10, extrinsic_index: 0 }]
    expect(attachBlockSpecVersions(rows, [{ block_height: '10', spec_version: '305' }])).toEqual([
      { block_height: 10, extrinsic_index: 1, spec_version: 305 },
      { block_height: 11, extrinsic_index: 0, spec_version: 0 },
      { block_height: 10, extrinsic_index: 0, spec_version: 305 },
    ])
  })
})

import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { OmnipoolHeader } from '../src/pages/Omnipool'

type Data = Parameters<typeof OmnipoolHeader>[0]['data']
const account = { accountId: '0x' + '6d'.repeat(32), address: '7L53', tag: null } as unknown as NonNullable<Data>['account']
const html = (data: Data, volumePending = true) => renderToStaticMarkup(<OmnipoolHeader data={data} volume={undefined} volumePending={volumePending} />)
const labels = (markup: string) => [...markup.matchAll(/<div class="dt">([^<]*)<\/div>/g)].map(m => m[1])

describe('the Omnipool page\'s first card', () => {
  it('shows the same rows before and after its answer, also with figures missing', () => {
    const waiting = html(undefined)
    expect(labels(waiting)).toEqual(['TVL', 'Assets', 'H2O in the pool', 'H2O price', 'Pool account', 'Volume', 'Fees to LPs', 'Volume / TVL'])
    expect(waiting).toContain('aria-busy="true"')
    for (const data of [
      { tvlUsd: 6_420_000, assetCount: 21, hubReserveTotal: '123456789000000000000', lrnaPrice: 0.02, account },
      { tvlUsd: null, assetCount: 0, hubReserveTotal: '0', lrnaPrice: null, account },
    ]) {
      expect(labels(html(data))).toEqual(labels(waiting))
      expect(html(data)).not.toContain('aria-busy')
    }
  })

  it('keeps no volume rows for a pool whose volume read failed', () => {
    expect(labels(html(undefined, false))).toHaveLength(5)
  })
})

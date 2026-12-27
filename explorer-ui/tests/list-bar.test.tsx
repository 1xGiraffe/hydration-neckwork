import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { FilterZone } from '../src/components/Filters'
import { ActivityChips } from '../src/components/ui'

const zone = (props: Partial<Parameters<typeof FilterZone>[0]>) => renderToStaticMarkup(
  <FilterZone fields={[{ kind: 'text', key: 'call', placeholder: 'Call name' }]} values={{}} onChange={() => {}} onClear={() => {}} {...props} />,
)

describe('the bar over a list', () => {
  it('holds the tabs, then Filters, then the list’s own controls', () => {
    const html = zone({ tabs: <ActivityChips value="trade" onChange={() => {}} />, extra: <span className="filter-extra">smol</span> })
    expect(html.startsWith('<div class="list-bar">')).toBe(true)
    const at = ['class="seg-bar"', 'class="filter-toggle', 'class="filter-extra"', 'class="filters hidden"'].map(part => html.indexOf(part))
    expect(at.every(i => i > 0)).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
  })

  it('shrinks to its controls where the list has no tabs', () => {
    const html = zone({})
    expect(html).toContain('class="list-bar solo"')
    expect(html).not.toContain('seg-bar')
  })
})

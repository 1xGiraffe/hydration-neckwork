import { describe, it, expect } from 'vitest'
import { pendingPageInterval } from '../src/hooks/useExplorerData'

// A directory page served before its rows' sparklines and icons were ready says so
// (`pending`); the server rebuilds it within seconds, so the page re-reads it until it
// is complete instead of keeping the partial rows until its own next poll (or forever,
// for the member lists, which do not poll).
describe('a pending directory page is re-read until complete', () => {
  const query = (data?: { pending?: boolean }) => ({ state: { data } })

  it('polls a pending page quickly, whatever the query\'s own cadence', () => {
    expect(pendingPageInterval(false)(query({ pending: true }))).toBe(4_000)
    expect(pendingPageInterval(60_000)(query({ pending: true }))).toBe(4_000)
  })

  it('falls back to the query\'s own cadence once complete, or before any data', () => {
    expect(pendingPageInterval(false)(query({}))).toBe(false)
    expect(pendingPageInterval(60_000)(query({ pending: false }))).toBe(60_000)
    expect(pendingPageInterval(60_000)(query())).toBe(60_000)
  })
})

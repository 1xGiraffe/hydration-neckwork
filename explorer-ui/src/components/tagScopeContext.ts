import { createContext, useContext } from 'react'

// The tags the reader is already inside: the tag page they are on, or every tag
// of the account whose page they are on. A tagged account's pill normally opens
// its tag's combined view, but inside that same tag the group is where the reader
// already is — so there the pill opens the member's own page (AddrPill).
// Provided by TagScope (./tagScope).
export const TagScopeContext = createContext<ReadonlySet<string>>(new Set())

export function useTagScope(): ReadonlySet<string> {
  return useContext(TagScopeContext)
}

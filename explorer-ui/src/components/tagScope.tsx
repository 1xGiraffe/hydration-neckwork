import { useMemo, type ReactNode } from 'react'
import { TagScopeContext } from './tagScopeContext'

// Marks the tags a page is inside (see tagScopeContext).
export function TagScope({ tagIds, children }: { tagIds: readonly string[]; children: ReactNode }) {
  // Keyed by the ids' content, so a fresh array of the same tags keeps the value.
  const key = tagIds.join('\0')
  const value = useMemo(() => new Set(key ? key.split('\0') : []), [key])
  return <TagScopeContext.Provider value={value}>{children}</TagScopeContext.Provider>
}

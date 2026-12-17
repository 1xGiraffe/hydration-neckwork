import type { ContractInfo } from '../tools/shared.ts'
import { accountLabel } from './refs.ts'

// Contract provenance lines shared by the account and entity readings.

/** A factory child's creator rows: the factory its creating call entered, and who signed that call. */
export function contractFactoryRows(info: ContractInfo): [string, string | null][] {
  const c = info.creation
  if (c?.method !== 'factory' || !c.factory) return []
  return [
    [c.attribution === 'new-account' ? 'Created by factory' : 'Deployed by factory (first-log attribution)', accountLabel(c.factory, { withAddress: true })],
    ['Factory called by', c.caller ? accountLabel(c.caller, { withAddress: true }) : null],
  ]
}
/** `EIP-1167 clone of X` / `ERC-1967 proxy of X`, or null for a contract that delegates nothing. */
export function contractProxyLine(info: ContractInfo): string | null {
  const p = info.proxy
  if (!p) return null
  const kind = p.kind === 'eip1167' ? 'EIP-1167 clone' : 'ERC-1967 proxy'
  return p.implementation ? `${kind} of ${accountLabel(p.implementation, { withAddress: true })}` : `${kind}, implementation unknown`
}

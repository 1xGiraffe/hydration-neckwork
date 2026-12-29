import type { ClickHouseClient } from '../../db/client.ts'
import { heldLoopers, looperHoldings, type LooperHolding } from '../../services/looper.ts'
import { h160For, type ParsedAddress } from './address.ts'

// The Looper positions of an address (services/looper.ts): leveraged positions, each a
// contract of its own under which it holds, owes, trades and earns. An address's money
// includes theirs — now for the positions it holds, in history for the blocks it held them.
// A position asked for by its contract's own address holds no other, so it states itself.

/** The position a row belongs to, as published. */
export interface LooperRef { id: string; contract: string }

export const looperRef = (h: LooperRef): LooperRef => ({ id: h.id, contract: h.contract })

/** Every stretch in which the address held a position. */
export function accountLoopers(client: ClickHouseClient, parsed: ParsedAddress): Promise<LooperHolding[]> {
  return looperHoldings(client, new Set([h160For(parsed)]))
}

/** One account whose holdings are read: the address itself (`looper` null) or a position it holds now. */
export interface Holder { accountId: string; h160: string; looper: LooperRef | null }

export async function currentHolders(client: ClickHouseClient, parsed: ParsedAddress): Promise<Holder[]> {
  const held = heldLoopers(await accountLoopers(client, parsed))
  return [
    { accountId: parsed.accountId, h160: h160For(parsed), looper: null },
    ...held.map(h => ({ accountId: h.account, h160: h.contract, looper: looperRef(h) })),
  ]
}

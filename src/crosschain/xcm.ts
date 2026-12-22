import { accountOf, junctionsOf, locationKey, parachainOf, parentsOf, reanchor } from './location.js'
import { HYDRATION_PARA_ID, type JourneyAsset } from './types.js'

// What a decoded XCM program says about the transfer it carries. Messages are decoded
// with the sending chain's own metadata, so instruction names are the runtime's and an
// instruction this reader does not know is simply not read.

export interface Instruction { __kind: string; value?: unknown; [k: string]: unknown }

export interface MessageFacts {
  /** The topic the message travels under, when it sets one. */
  topic: string | null
  assets: JourneyAsset[]
  recipient: string | null
  /** The account the message says it acts for, when the sending chain kept it. */
  sender: string | null
}

export function instructionsOf(versioned: unknown): Instruction[] {
  const v = (versioned as { value?: unknown } | null)?.value
  return Array.isArray(v) ? v as Instruction[] : []
}

export function topicOf(instructions: readonly Instruction[]): string | null {
  const last = instructions.at(-1)
  return last?.__kind === 'SetTopic' && typeof last.value === 'string' ? last.value.toLowerCase() : null
}

interface RawAsset { id?: { __kind?: string; value?: unknown }; fun?: { __kind?: string; value?: unknown } }

function assetsFrom(value: unknown, name: (location: unknown) => string): JourneyAsset[] {
  if (!Array.isArray(value)) return []
  const out: JourneyAsset[] = []
  for (const a of value as RawAsset[]) {
    if (a?.fun?.__kind !== 'Fungible') continue
    // V3 wraps the id as Concrete(location); later versions state the location itself.
    const id: unknown = a.id?.__kind === 'Concrete' ? a.id.value : a.id
    if (!id || typeof id !== 'object') continue
    out.push({ id: name(id), amount: String(a.fun.value) })
  }
  return out
}

const HOLDING = new Set(['ReserveAssetDeposited', 'WithdrawAsset', 'ReceiveTeleportedAsset'])
// What a program takes in on the sending chain's own word. A program an account wrote
// itself runs under that account (the chain puts DescendOrigin in front of it), and what
// it claims to bring after that is nobody's statement.
function fundsOf(instructions: readonly Instruction[], name: (location: unknown) => string): JourneyAsset[] {
  const own = instructions.findIndex(i => i.__kind === 'DescendOrigin')
  return (own < 0 ? instructions : instructions.slice(0, own)).filter(i => HOLDING.has(i.__kind)).flatMap(i => assetsFrom(i.value, name))
}
// Programs an instruction carries for another chain.
const NESTED = ['xcm', 'remoteXcm'] as const

const nestedProgram = (i: Instruction): Instruction[] | null => {
  for (const field of NESTED) if (Array.isArray(i[field])) return i[field] as Instruction[]
  return null
}

function recipientOf(instructions: readonly Instruction[]): string | null {
  // The deposit the holding ends in. SetAppendix / SetErrorHandler refund the sender,
  // so they name a recipient only when the program deposits nowhere else.
  let fallback: string | null = null
  for (const i of instructions) {
    if (i.__kind === 'DepositAsset') {
      const account = accountOf(i.beneficiary)
      if (account) return account
    }
    if (i.__kind === 'SetAppendix' && Array.isArray(i.value)) fallback ??= recipientOf(i.value as Instruction[])
    const program = nestedProgram(i)
    const account = program && recipientOf(program)
    if (account) return account
  }
  return fallback
}

function senderOf(instructions: readonly Instruction[]): string | null {
  for (const i of instructions) {
    const account = i.__kind === 'AliasOrigin' ? accountOf(i.value)
      : i.__kind === 'DescendOrigin' ? accountOf({ parents: 0, interior: i.value }) : null
    if (account) return account
  }
  return null
}

/** A message sent straight to Hydration: its assets are already named from here. */
export function readMessage(versioned: unknown): MessageFacts {
  const instructions = instructionsOf(versioned)
  return {
    topic: topicOf(instructions),
    assets: fundsOf(instructions, locationKey),
    recipient: recipientOf(instructions),
    sender: senderOf(instructions),
  }
}

// Hydration is a sibling to a parachain and a child to the relay chain; no parachain has children.
const isHydration = (location: unknown): boolean => parentsOf(location) <= 1 && parachainOf(location) === HYDRATION_PARA_ID

function findOnward(instructions: readonly Instruction[]): Instruction[] | null {
  for (const i of instructions) {
    const program = nestedProgram(i)
    if (!program) continue
    if (isHydration(i.dest ?? i.destination ?? i.reserve)) return program
    const inner = findOnward(program)
    if (inner) return inner
  }
  return null
}

/**
 * A program that runs on `viaPara` (0: the relay chain) and sends its holding on to
 * Hydration, or null when it goes somewhere else. This is how a transfer routed through
 * AssetHub is recognised on the chain it starts from, one hop before Hydration is its neighbour. The assets are
 * what the via chain takes in; its own fee comes off before Hydration sees them.
 */
export function readOnwardMessage(instructions: readonly Instruction[], viaPara: number): MessageFacts | null {
  const onward = findOnward(instructions)
  if (!onward) return null
  const renamed = (location: unknown): string => locationKey(reanchor(location, viaPara, HYDRATION_PARA_ID))
  return {
    topic: topicOf(instructions),
    assets: fundsOf(instructions, renamed),
    recipient: recipientOf(onward),
    sender: senderOf(instructions),
  }
}

/**
 * Where a message Hydration sent to `firstHop` finally delivers: the innermost chain its
 * nested programs address. `ethereum:1` for a transfer AssetHub hands to Snowbridge.
 */
export function finalDestination(instructions: readonly Instruction[], firstHop: number): string {
  for (const i of instructions) {
    const program = nestedProgram(i)
    const dest = i.dest ?? i.destination ?? i.reserve
    if (!program || !dest) continue
    const [first] = junctionsOf(dest)
    if (parentsOf(dest) === 2 && first?.__kind === 'GlobalConsensus') {
      const network = first.value as { __kind?: string; chainId?: unknown } | undefined
      return network?.__kind === 'Ethereum' ? `ethereum:${String(network.chainId)}` : String(network?.__kind ?? 'unknown').toLowerCase()
    }
    const para = parentsOf(dest) === 1 ? parachainOf(dest) ?? 0 : null
    // `{parents: 1, Here}` seen from a parachain is the relay chain itself.
    return finalDestination(program, para ?? firstHop)
  }
  return `polkadot:${firstHop}`
}

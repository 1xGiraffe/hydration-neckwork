// Canonical text for an XCM location, so the asset a message names and the location the
// asset registry holds compare as strings: `parents/Junction(value)/…`. Networks are
// kept only where they are the identity (GlobalConsensus); the `network` field of an
// account junction is a hint the two sides fill differently.
//
// api/src/services/crosschainJourneys.ts holds the reading half of this rule; both are
// pinned to the same examples by their tests.

export interface Kinded { __kind: string; value?: unknown; [k: string]: unknown }
export interface Location { parents: number; interior: Kinded }

const text = (v: unknown): string => typeof v === 'string' ? v.toLowerCase() : String(v)

function networkText(v: unknown): string {
  const n = v as Kinded | undefined
  if (!n || typeof n !== 'object') return text(v)
  const chainId = n.chainId ?? (n.value as { chainId?: unknown } | undefined)?.chainId
  return chainId == null ? n.__kind : `${n.__kind}:${text(chainId)}`
}

function junctionText(junction: Kinded): string {
  switch (junction.__kind) {
    case 'AccountId32': return `AccountId32(${text(junction.id)})`
    case 'AccountKey20': return `AccountKey20(${text(junction.key)})`
    case 'AccountIndex64': return `AccountIndex64(${text(junction.index)})`
    case 'GlobalConsensus': return `GlobalConsensus(${networkText(junction.value)})`
    case 'GeneralKey': return `GeneralKey(${text(junction.data ?? junction.value)})`
    case 'OnlyChild': return 'OnlyChild'
    default: return `${junction.__kind}(${text(junction.value)})`
  }
}

/** A location's junctions, outermost first; every XCM version's X1 shape is accepted. */
export function junctionsOf(location: unknown): Kinded[] {
  const interior = (location as { interior?: Kinded } | null)?.interior
  if (!interior || interior.__kind === 'Here') return []
  const v = interior.value
  return (Array.isArray(v) ? v : [v]).filter((j): j is Kinded => Boolean(j) && typeof j === 'object')
}

export const parentsOf = (location: unknown): number => Number((location as { parents?: unknown } | null)?.parents ?? 0)

export function locationKey(location: unknown): string {
  return [String(parentsOf(location)), ...junctionsOf(location).map(junctionText)].join('/')
}

/** The account a beneficiary location ends in: 0x + 64 hex, or 0x + 40 hex, or null. */
export function accountOf(location: unknown): string | null {
  const last = junctionsOf(location).at(-1)
  if (last?.__kind === 'AccountId32') return text(last.id)
  if (last?.__kind === 'AccountKey20') return text(last.key)
  return null
}

/** The parachain a location starts at, when it is a sibling's: `{parents: 1, X1(Parachain)}`. */
export function parachainOf(location: unknown): number | null {
  const first = junctionsOf(location)[0]
  return first?.__kind === 'Parachain' ? Number(first.value) : null
}

const build = (parents: number, junctions: Kinded[]): Location =>
  ({ parents, interior: junctions.length ? { __kind: `X${junctions.length}`, value: junctions } : { __kind: 'Here' } })

/** A location as `fromPara` (0: the relay chain) states it, restated the way `toPara` would. */
export function reanchor(location: unknown, fromPara: number, toPara: number): Location {
  const parents = parentsOf(location)
  const junctions = junctionsOf(location)
  if (fromPara === 0) {
    const own = parents === 0 && junctions[0]?.__kind === 'Parachain' && Number(junctions[0].value) === toPara
    return own ? build(0, junctions.slice(1)) : build(parents + 1, junctions)
  }
  if (parents === 0) return build(1, [{ __kind: 'Parachain', value: fromPara }, ...junctions])
  if (parents === 1 && junctions[0]?.__kind === 'Parachain' && Number(junctions[0].value) === toPara) return build(0, junctions.slice(1))
  return build(parents, junctions)
}

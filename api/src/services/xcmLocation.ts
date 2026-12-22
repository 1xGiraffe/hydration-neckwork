// Canonical text of an XCM location, so an asset named by a message and one registered
// here compare as strings. The writing half is src/crosschain/location.ts; the tests of
// both hold the same examples.

interface Kinded { __kind: string; value?: unknown; [k: string]: unknown }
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

export function locationKey(location: unknown): string {
  const l = location as { parents?: unknown; interior?: Kinded } | null
  const v = l?.interior && l.interior.__kind !== 'Here' ? l.interior.value : []
  const junctions = (Array.isArray(v) ? v : [v]).filter((junction): junction is Kinded => Boolean(junction) && typeof junction === 'object')
  return [String(Number(l?.parents ?? 0)), ...junctions.map(junctionText)].join('/')
}

const OWN = /^(?:0|1\/Parachain\(2034\))\/GeneralIndex\((\d{1,10})\)$/

/**
 * What an asset of a message can be registered as here: a number is one of our own asset
 * ids, a string a registered location. `frame` is the parachain the message states its
 * locations for, null when that is Hydration itself.
 */
export function xcmAssetCandidate(key: string, frame: number | null): string | number {
  const own = OWN.exec(key)
  // `0/GeneralIndex(n)` is ours only where the message speaks as Hydration does.
  if (own && (frame == null || key.startsWith('1/'))) return Number(own[1])
  if (frame != null && (key === '0' || key.startsWith('0/'))) return `1/Parachain(${frame})${key.slice(1)}`
  return key
}

import { assetProductOf, type AssetProduct } from '../routes/assetProducts.ts'
import { BOND_FAMILIES, bondFamilyPath } from './bonds.ts'
import {
  allExplorerAssets, ATOKEN_RESERVE_ID, BOND_TERMS, bondRoundOf, displayDescriptor, isStableswapShareToken, knownExplorerAsset, shareWrapperOf,
  type ExplorerAsset,
} from './explorerAssets.ts'

// ─── Asset families ───────────────────────────────────────────────────────────
// One economic asset can be several registry entries and several pages: GDOT is a token
// (69), the pool whose share it wraps (690) and a money-market supply; HDX is also stHDX
// and GIGAHDX. A family is that whole, with ONE page: every entry's /asset, /holders and
// /pool URL leads to it, and each entry stays selectable there.
//
// Membership is presentation only — it prices, folds and sums nothing. It is derived:
//   1. a product table entry (assetProducts.ts) belongs to its product;
//   2. a bond belongs to its bond family's page;
//   3. a pool share belongs to the money-market wrapper minted over it when the wrapper
//      has a name of its own (HUSDC over 2-Pool-HUSDC), and otherwise leads its own
//      family (3-Pool, with a3-Pool in it). Unlike the share/wrapper IDENTITY
//      (isNamedShareWrapper) this does not ask the symbol to be unique: two HUSDC pools
//      are two families, each led by its own HUSDC;
//   4. any other aToken belongs to its reserve (aDOT to DOT).
// So a pool, reserve or bond round opened tomorrow joins with no code change.

export interface AssetFamilyMember { asset: ExplorerAsset; label: string }
export interface AssetFamily {
  /** The family's one page; unique, so it identifies the family too. */
  path: string
  title: string
  /** The dashboard its page opens on; null for a family without one. */
  product: string | null
  /** The member the page itself stands for; null where the page is a product, not an asset. */
  leadId: number | null
  /** The stableswap pool in the family, by its share id. */
  poolId: number | null
  members: AssetFamilyMember[]
  /** Pages about the same asset that are families of their own (HDX and the HDX bonds). */
  related: { title: string; path: string }[]
}

/** The named wrapper leading pool share `shareId`'s family, if one does. */
function leadingWrapper(shareId: number): number | null {
  const w = shareWrapperOf(shareId)
  if (!w || !knownExplorerAsset(w.aTokenId)) return null
  // `a3-Pool`, `a2-Pool-PRIME`: the receipt is only the share's name with an `a` before it.
  return w.named || !displayDescriptor(w.aTokenId).symbol.includes('-Pool') ? w.aTokenId : null
}

type Root = { kind: 'product'; product: AssetProduct } | { kind: 'bonds'; family: string } | { kind: 'asset'; id: number }
function rootOf(assetId: number): Root {
  let id = assetId
  // Pairings can chain (an aToken over a share); the bound keeps a bad one finite.
  for (let hop = 0; hop < 4; hop++) {
    const product = assetProductOf(id)
    if (product) return { kind: 'product', product }
    const round = bondRoundOf(id)
    if (round) return { kind: 'bonds', family: round.family }
    const next = isStableswapShareToken(id) ? leadingWrapper(id) : ATOKEN_RESERVE_ID[id] ?? null
    if (next == null || next === id || !knownExplorerAsset(next)) break
    // The wrapper that leads its share is the top: its reserve is the share below it.
    if (isStableswapShareToken(next) && leadingWrapper(next) === id) break
    id = next
  }
  return { kind: 'asset', id }
}

function rootPath(root: Root): string {
  if (root.kind === 'product') return root.product.path
  if (root.kind === 'bonds') return bondFamilyPath(root.family)
  return isStableswapShareToken(root.id) ? `/pool/${root.id}` : `/asset/${root.id}`
}

/** The one page that covers `assetId`, whichever entry of its family it is. */
export const assetPagePath = (assetId: number): string => rootPath(rootOf(assetId))

const roundOf = (id: number): number => bondRoundOf(id)?.round ?? 0
function memberLabel(id: number, root: Root): string {
  const own = root.kind === 'product' ? root.product.members.find(m => m.assetId === id)?.label : undefined
  if (own) return own
  if (isStableswapShareToken(id)) return 'Pool share'
  if (root.kind === 'bonds') return `Round ${roundOf(id)}`
  return root.kind === 'asset' && root.id === id ? 'Token' : 'Money-market supply'
}

// Reading order. A product keeps its table's; a bond family leads with its newest round,
// the one its page opens on; any other family with its lead, then the pool share, then
// the receipts by id.
function memberOrder(root: Root): (a: number, b: number) => number {
  if (root.kind === 'bonds') return (a, b) => roundOf(b) - roundOf(a)
  const table = root.kind === 'product' ? root.product.members.map(m => m.assetId) : [root.id]
  const rank = (id: number) => {
    const i = table.indexOf(id)
    return i >= 0 ? i : table.length + (isStableswapShareToken(id) ? 0 : 1)
  }
  return (a, b) => rank(a) - rank(b) || a - b
}

function relatedPages(root: Root): AssetFamily['related'] {
  if (root.kind === 'bonds') {
    const f = BOND_FAMILIES.find(x => bondFamilyPath(x.key) === rootPath(root))
    const p = f && assetProductOf(f.underlyingId)
    return p ? [{ title: p.title, path: p.path }] : []
  }
  if (root.kind !== 'product' || !root.product.isAsset) return []
  // Only a bond family with an issued round has anything on its page.
  const issued = new Set([...BOND_TERMS.keys()].map(id => bondRoundOf(id)?.family))
  return BOND_FAMILIES.filter(f => f.underlyingId === root.product.members[0].assetId && issued.has(f.key))
    .map(f => ({ title: f.title, path: bondFamilyPath(f.key) }))
}

/** Every family with more than one side to show; an asset in none is only itself, at /asset/<id>. */
export function assetFamilies(): AssetFamily[] {
  const groups = new Map<string, { root: Root; ids: number[] }>()
  for (const { assetId } of allExplorerAssets()) {
    const root = rootOf(assetId)
    const group = groups.get(rootPath(root))
    if (group) group.ids.push(assetId)
    else groups.set(rootPath(root), { root, ids: [assetId] })
  }
  return [...groups]
    .filter(([, g]) => g.root.kind !== 'asset' || g.ids.length > 1 || g.ids.some(isStableswapShareToken))
    .map(([path, { root, ids }]) => ({
      path,
      title: root.kind === 'product' ? root.product.title
        : root.kind === 'bonds' ? BOND_FAMILIES.find(f => bondFamilyPath(f.key) === path)?.title ?? 'Bonds'
          : displayDescriptor(root.id).symbol,
      product: root.kind === 'product' ? root.product.id : root.kind === 'bonds' ? 'bonds' : null,
      leadId: root.kind === 'asset' ? root.id : root.kind === 'product' && root.product.isAsset ? root.product.members[0].assetId : null,
      poolId: ids.find(isStableswapShareToken) ?? null,
      members: [...ids].sort(memberOrder(root)).map(id => ({ asset: displayDescriptor(id), label: memberLabel(id, root) })),
      related: relatedPages(root),
    }))
}

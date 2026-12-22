// The assets that have a page of their own (/hdx, /hollar, /bil, /juicer): which registry
// assets each page covers. An asset listed here has no page at /asset/<id>; its views are
// tabs of the product's page, and /asset/<id> leads there.
//
// Two byte-identical copies, because each image builds from its own directory:
// api/src/routes/assetProducts.ts (families, head, sitemap) and
// explorer-ui/src/assetProducts.ts (the router, which must know before any api answer).
// api/tests/assetFamilies.test.ts pins them equal — change both or neither.
// No imports. Only relations no index states belong here: an aToken joins its reserve,
// a pool share its wrapper and a bond its family by rule (services/assetFamilies.ts).

export interface AssetProductMember {
  assetId: number
  /** What this token is within the product, in the words its switcher shows. */
  label: string
}
export interface AssetProduct {
  id: string
  path: string
  title: string
  /** True when the first member IS the product (HDX on /hdx): its bare asset link opens the page itself. */
  isAsset: boolean
  members: readonly AssetProductMember[]
}

export const ASSET_PRODUCTS: readonly AssetProduct[] = [
  { id: 'hdx', path: '/hdx', title: 'HDX', isAsset: true, members: [
    { assetId: 0, label: 'Token' },
    { assetId: 670, label: 'Staked HDX' },
    { assetId: 67, label: 'Money-market supply' },
  ] },
  { id: 'hollar', path: '/hollar', title: 'HOLLAR', isAsset: true, members: [{ assetId: 222, label: 'Token' }] },
  { id: 'bil', path: '/bil', title: 'Brazilian Invoice Loans', isAsset: true, members: [
    { assetId: 55, label: 'Token' },
    { assetId: 550, label: 'Vault share' },
  ] },
  { id: 'juicer', path: '/juicer', title: 'Juicer', isAsset: false, members: [
    { assetId: 5551, label: 'Vault share' },
    { assetId: 5552, label: 'Vault share' },
    { assetId: 5550, label: 'Synthetic collateral' },
  ] },
]

/** The product a bare /asset/<id> link opens: the one whose own token this is. */
export function productOfToken(assetId: number): AssetProduct | undefined {
  return ASSET_PRODUCTS.find(p => p.isAsset && p.members[0].assetId === assetId)
}

export function assetProductOf(assetId: number): AssetProduct | undefined {
  return ASSET_PRODUCTS.find(p => p.members.some(m => m.assetId === assetId))
}

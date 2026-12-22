/* eslint-disable react-refresh/only-export-components -- the context and its reader belong with the nav */
import { createContext, useContext } from 'react'
import { familyHref, familyTabs, homeView, type FamilyPage } from '../assetFamilies'
import { Link, paths, useQuery } from '../router'
import { Crumbs } from './ui'

// The family page the current view is part of (App.tsx resolves it); null on a page
// that is only itself. The views read it here, so none of them knows the others.
export const FamilyPageContext = createContext<FamilyPage | null>(null)
export const useFamilyPage = (): FamilyPage | null => useContext(FamilyPageContext)

/** The tabs between everything one asset is: dashboard, token, pool, its other tokens. */
export function AssetFamilyNav() {
  const page = useFamilyPage()
  const query = useQuery()
  if (!page) return null
  return (
    <nav className="link-tabs fam-nav" aria-label={`${page.family.title} views`}>
      <div className="tabs">
        {familyTabs(page, query).map(t => page.pending && t.id !== 'overview'
          // The product table knows how many tokens there are, not their symbols.
          ? <span key={t.id} className="fam-pending" aria-hidden="true"><span className="skeleton sk-bar" style={{ width: 96 }} /></span>
          : (
            <Link key={t.id} to={t.to} className={t.active ? 'active' : ''} data={t.active ? { 'aria-current': 'page' } : undefined}>
              {t.label}{t.note && <span className="cnt">{t.note}</span>}
            </Link>
          ))}
        {page.family.related.map(r => <Link key={r.path} to={r.path} className="fam-related">{r.title} →</Link>)}
      </div>
    </nav>
  )
}

/** Home / Assets / <label>, with the family before it on any view but the one its page opens on. */
export function AssetCrumbs({ label }: { label: string }) {
  const page = useFamilyPage()
  const family = page?.family
  const home = !family || (page.view === homeView(family) && (page.view !== 'token' || page.memberId === family.leadId))
  // A member whose symbol is the family's name, or another member's, is told apart by what it is.
  const member = page?.view === 'token' ? family?.members.find(m => m.asset.assetId === page.memberId) : undefined
  const ambiguous = !!family && (label === family.title || family.members.filter(m => m.asset.symbol === label).length > 1)
  return (
    <Crumbs items={[
      { label: 'Home', to: paths.dashboard() },
      { label: 'Assets', to: paths.assets() },
      ...(home ? [] : [{ label: family.title, to: familyHref(family, homeView(family), family.leadId) }]),
      { label: home ? label : page?.view === 'pool' ? 'Pool' : (ambiguous && member?.label) || label },
    ]} />
  )
}

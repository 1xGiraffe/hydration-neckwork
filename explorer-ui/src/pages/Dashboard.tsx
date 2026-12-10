import { SearchBar } from '../components/SearchBar'
import { useDocumentTitle } from '../hooks/useDocumentTitle'
import { PAGE_TITLES } from '../pageTitles'

// Search-first start page; navigation remains in the top bar.
export function Dashboard() {
  useDocumentTitle(PAGE_TITLES['/'])
  return (
    <section className="hero hero-search start">
      <div className="wrap">
        <h1 className="sr-only">Hydration explorer</h1>
        <SearchBar variant="hero" />
      </div>
    </section>
  )
}

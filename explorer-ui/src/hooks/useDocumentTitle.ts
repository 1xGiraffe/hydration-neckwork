import { useEffect } from 'react'
import { documentTitle } from '../pageTitles'

// The document title, in the head renderer's own words (pageTitles.ts, shared with
// api/src/routes/seo.ts): the page's title with the site name after it. A search
// engine indexes the title the app leaves, so it must be the one the server sent.
//
// Pass nothing (or null) while the page's data is loading: the title stays what it
// was — the server's, on a first load — until the data names the page. It is never
// reset to a bare default, on loading or on leaving: the next page sets its own.
export function useDocumentTitle(title?: string | null) {
  useEffect(() => {
    if (title) document.title = documentTitle(title)
  }, [title])
}

// Keeps a page that turned out to name nothing out of the search index.
//
// A single-page app cannot answer 404: nginx has already sent 200 with the shell
// by the time the router knows the id is unresolvable, and Google counts such a
// page as a soft 404 against the whole site. A robots meta tag added after the
// fact is the documented remedy — Google renders every 200 it fetches, so it
// reads a tag JavaScript wrote.
//
// Most unresolvable ids are already caught server-side (api/src/routes/seo.ts
// marks them before the HTML is sent); this covers what that cannot see — the
// router's own "not found" state, and a detail page whose entity the API
// reports missing only after the request completes.
//
// Removed on unmount, so navigating on from a missing page does not leave the
// next one silently unindexable.
export function useNoindex(active: boolean) {
  useEffect(() => {
    if (!active) return
    const existing = document.querySelector('meta[name="robots"]')
    if (existing) return   // the server already said it; leave its wording alone
    const tag = document.createElement('meta')
    tag.name = 'robots'
    tag.content = 'noindex'
    document.head.appendChild(tag)
    return () => { tag.remove() }
  }, [active])
}

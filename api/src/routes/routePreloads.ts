// The <link> a page's head names one of its route chunks with (seo.ts
// renderPreloads; the files come from the UI build's route-chunks.json).
//
// A preload is handed to the request it anticipates only when both have the same
// URL, destination, mode and credentials mode; otherwise the browser downloads the
// file a second time and warns that the preload went unused. The app loads a route's
// chunks through Vite's preload helper, which inserts `<link rel="modulepreload">`
// for a script and `<link rel="stylesheet">` for a stylesheet, both with
// `crossOrigin = ''` (a CORS request, same-origin credentials), so both links here
// carry a bare `crossorigin` too. A stylesheet preload without one is a no-CORS
// request the app's stylesheet never uses.
//
// It imports nothing so the explorer's own tests can load it:
// explorer-ui/tests/route-preloads.test.ts builds a small app with the explorer's
// Vite, runs the helper it emits, and checks each link's CORS mode against the
// links that helper inserts.

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
const esc = (s: string): string => s.replace(/[&<>"']/g, c => ESCAPES[c])

/** The head link that preloads one route chunk (`assets/<name>.js` or `.css`). */
export function chunkPreloadLink(file: string): string {
  return file.endsWith('.css')
    ? `<link rel="preload" as="style" crossorigin href="/${esc(file)}" data-route />`
    : `<link rel="modulepreload" crossorigin href="/${esc(file)}" data-route />`
}

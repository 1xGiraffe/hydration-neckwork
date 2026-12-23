import type { Canvas } from '@napi-rs/canvas'
import type { Site } from './kit/draw.ts'
import { accountRoutes } from './cards/accounts.ts'
import { activityRoutes } from './cards/activity.ts'
import { assetRoutes } from './cards/assets.ts'
import { governanceRoutes } from './cards/governance.ts'
import { hubRoutes } from './cards/hubs.ts'
import { preisRoutes } from './cards/preis.ts'

export interface Route {
  site: Site
  /** The page's path, as the site routes it; its groups are the parameters. */
  path: RegExp
  /** What the page is in words, from the path alone: the card drawn when its data is late or missing. */
  label: (p: string[]) => { title: string; sub?: string }
  /** The card. A NotFound from the api means the page names nothing, and gets the site's own card. */
  draw: (p: string[], now: Date) => Promise<Canvas>
  /** How long our own copy is kept, when shorter than the usual 30 days: text a moderator can hide. */
  keepMs?: number
}
export const ROUTES: readonly Route[] = [...preisRoutes, ...accountRoutes, ...assetRoutes, ...governanceRoutes, ...hubRoutes, ...activityRoutes]

export function routeFor(host: 'explorer' | 'preis', path: string): { route: Route; params: string[] } | null {
  for (const route of ROUTES) {
    if ((route.site === 'preis') !== (host === 'preis')) continue
    const m = route.path.exec(path); if (m) return { route, params: m.slice(1).map(s => s ?? '') }
  }
  return null
}
